/**
 * 公众号文章解析（在插件窗口里用浏览器自带的 DOMParser 跑，所以能容忍微信那堆不规范的 HTML）。
 *
 * 产出「块」列表：文字段落 / 图片 / 视频 / 链接 / 分隔线，界面按块勾选，
 * 导出 PDF、Word 和下载图片视频都以这份列表为准。
 */

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.GzhParse = api;
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict';

  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'LINK', 'META',
    'MP-STYLE-TYPE', 'MP-COMMON-PROFILE', 'MP-PROFILE', 'MP-MINIPROGRAM',
    'MP-COMMON-MPAUDIO', 'MP-COMMON-MPVOICE', 'MPCOMMONMUSIC', 'QQMUSIC'
  ]);

  const BLOCK_TAGS = new Set([
    'SECTION', 'P', 'DIV', 'ARTICLE', 'HEADER', 'FOOTER', 'MAIN', 'ASIDE', 'CENTER',
    'BLOCKQUOTE', 'FIGURE', 'FIGCAPTION', 'PRE', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TD', 'TH',
    'UL', 'OL', 'LI', 'DL', 'DT', 'DD', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'ADDRESS'
  ]);

  const DEFAULT_SIZE = 17;
  const HEADING_SIZE = { H1: 24, H2: 22, H3: 20, H4: 19, H5: 18, H6: 17 };

  const ERROR_HINTS = [
    ['该内容已被发布者删除', '这篇文章已经被作者删除'],
    ['此内容因违规无法查看', '这篇文章被微信屏蔽了，无法查看'],
    ['该公众号已迁移', '这个公众号已经迁移，原链接失效'],
    ['该链接已过期', '链接已过期，请在微信里重新打开文章后再复制链接'],
    ['参数错误', '链接参数不完整，请在微信里点右上角「复制链接」后粘贴完整链接'],
    ['环境异常', '微信要求先做安全验证：请先在手机微信里打开这篇公众号文章，再复制链接回来解析'],
    ['请在微信客户端打开链接', '这个链接只能在微信里打开，请用手机微信打开后复制链接再试'],
    ['系统繁忙', '微信系统繁忙，请稍后再试']
  ];

  function clean(text) {
    return String(text || '')
      .replace(/\u00a0/g, ' ')
      .replace(/\u200b/g, '')
      .replace(/[\t\r]+/g, ' ')
      .replace(/ {2,}/g, ' ');
  }

  /** 去掉标题里常被包进来的零宽字符、多余的空白 */
  function tidyText(text) {
    return clean(text).replace(/\s+/g, ' ').trim();
  }

  function firstText(doc, selectors) {
    for (const selector of selectors) {
      const el = doc.querySelector(selector);
      if (el) {
        const text = tidyText(el.textContent);
        if (text) return text;
      }
    }
    return '';
  }

  function metaContent(doc, property) {
    const el = doc.querySelector(`meta[property="${property}"]`) || doc.querySelector(`meta[name="${property}"]`);
    return el ? tidyText(el.getAttribute('content')) : '';
  }

  function jsVar(html, name) {
    const patterns = [
      new RegExp(`var\\s+${name}\\s*=\\s*"([^"]*)"`, 'i'),
      new RegExp(`var\\s+${name}\\s*=\\s*'([^']*)'`, 'i')
    ];
    for (const re of patterns) {
      const m = String(html || '').match(re);
      if (m) return m[1];
    }
    return '';
  }

  function decodeEntities(text) {
    return String(text || '')
      .replace(/&quot;/g, '"')
      .replace(/&nbsp;/g, ' ')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&');
  }

  function formatTime(value) {
    const raw = String(value || '').trim();
    if (!raw) return '';
    if (/^\d{9,13}$/.test(raw)) {
      const ms = raw.length >= 13 ? Number(raw) : Number(raw) * 1000;
      const d = new Date(ms);
      if (!Number.isNaN(d.getTime())) {
        const pad = (n) => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      }
    }
    return tidyText(raw);
  }

  function cssSize(value) {
    const m = String(value || '').match(/(\d+(?:\.\d+)?)px/i);
    return m ? Number(m[1]) : 0;
  }

  function styleOf(el, inherited) {
    const style = Object.assign({}, inherited);
    const inline = el.style || {};
    if (inline.color) style.color = inline.color;
    if (inline.fontWeight) {
      const weight = String(inline.fontWeight).toLowerCase();
      if (/bold/.test(weight)) style.bold = true;
      else if (/^[1-9]00$/.test(weight)) style.bold = Number(weight) >= 600;
    }
    if (/italic|oblique/.test(String(inline.fontStyle || ''))) style.italic = true;
    const decoration = String(inline.textDecoration || '') + ' ' + String(inline.textDecorationLine || '');
    if (/underline/.test(decoration)) style.underline = true;
    if (/line-through/.test(decoration)) style.strike = true;
    const size = cssSize(inline.fontSize);
    if (size) style.size = size;

    const tag = el.tagName;
    if (tag === 'STRONG' || tag === 'B') style.bold = true;
    if (tag === 'EM' || tag === 'I') style.italic = true;
    if (tag === 'U') style.underline = true;
    if (tag === 'S' || tag === 'DEL' || tag === 'STRIKE') style.strike = true;
    if (tag === 'CODE' || tag === 'PRE') style.mono = true;
    if (HEADING_SIZE[tag]) {
      style.italic = false;
      style.bold = true;
      style.size = HEADING_SIZE[tag];
      style.heading = Number(tag.slice(1));
    }
    return style;
  }

  function blockAlign(el) {
    const align = String((el.style && el.style.textAlign) || el.getAttribute('align') || '').toLowerCase();
    if (align === 'center') return 'center';
    if (align === 'right') return 'right';
    return '';
  }

  function isHidden(el) {
    if (el.hasAttribute && el.hasAttribute('hidden')) return true;
    const style = el.style || {};
    if (String(style.display || '') === 'none') return true;
    if (String(style.visibility || '') === 'hidden') return true;
    if (String(el.getAttribute('aria-hidden') || '') === 'true') return true;
    return false;
  }

  function backgroundUrl(el) {
    const style = String((el.getAttribute && el.getAttribute('style')) || '');
    const m = style.match(/background(?:-image)?\s*:[^;]*url\(\s*['"]?([^'")]+)/i);
    return m ? decodeEntities(m[1]) : '';
  }

  function decodeCoverUrl(raw) {
    let value = String(raw || '').trim();
    if (!value) return '';
    if (/^https?%3A/i.test(value)) {
      try { value = decodeURIComponent(value); } catch (e) { /* 保留原值 */ }
    }
    return decodeEntities(value).replace(/^http:\/\//i, 'https://');
  }

  function cleanVideoStreamUrl(raw) {
    let text = String(raw || '').trim();
    if (!text) return '';
    const wrapped = text.match(/^\(\s*(['"])((?:\\.|[^\\])*?)\1\s*\)/);
    if (wrapped) text = unescapeJs(wrapped[2]);
    const url = decodeHtmlDeep(text).trim();
    if (!/^https?:\/\//i.test(url)) return '';
    if (/^https?:\/\/mp\.weixin\.qq\.com\/mp\/readtemplate\b/i.test(url)) return '';
    return url.replace(/^http:\/\//i, 'https://');
  }

  function readTransInfoList(listText) {
    const text = String(listText || '');
    const items = [];
    for (let i = 0; i < text.length; i++) {
      if (text[i] !== '{') continue;
      const obj = scanBalanced(text, i);
      if (!obj) break;
      const fields = directFields(obj.inner);
      const url = cleanVideoStreamUrl(fields.url);
      if (url) {
        const width = numberIn(fields.width);
        const height = numberIn(fields.height);
        const durationMs = numberIn(fields.duration_ms);
        const duration = durationMs ? Math.round(durationMs / 1000) : numberIn(fields.duration);
        items.push({
          url,
          width,
          height,
          duration,
          size: numberIn(fields.filesize),
          formatId: numberIn(fields.format_id),
          qualityLevel: numberIn(fields.video_quality_level)
        });
      }
      i = obj.end;
    }
    if (!items.length) return null;
    items.sort((a, b) => {
      const areaDiff = (b.width * b.height) - (a.width * a.height);
      if (areaDiff) return areaDiff;
      const qDiff = b.qualityLevel - a.qualityLevel;
      if (qDiff) return qDiff;
      return b.size - a.size;
    });
    return items[0];
  }

  /**
   * 从文章源码的 videoPageInfos / video_page_infos 里提取公众号原生视频（wxv_...）直链与元数据。
   * 新版文章页面里 /mp/videoplayer 常不再返回 url_info，但源码里已带签名的 mpvideo.qpic.cn 地址。
   */
  function readVideoPageInfos(source) {
    const text = String(source || '');
    const out = Object.create(null);
    if (text.indexOf('videoPageInfos') < 0 && text.indexOf('video_page_infos') < 0) return out;

    const markers = [
      /(?:var|let|const)\s+videoPageInfos\s*=\s*\[/g,
      /window\.videoPageInfos\s*=\s*\[/g,
      /["']?\bvideo_page_infos["']?\s*:\s*\[/g
    ];
    for (const re of markers) {
      let m;
      while ((m = re.exec(text))) {
        const bracket = text.indexOf('[', m.index);
        if (bracket < 0) continue;
        const arr = scanBalanced(text, bracket);
        if (!arr) continue;
        re.lastIndex = Math.max(re.lastIndex, arr.end + 1);
        const body = arr.inner;
        for (let i = 0; i < body.length; i++) {
          if (body[i] !== '{') continue;
          const obj = scanBalanced(body, i);
          if (!obj) break;
          const fields = directFields(obj.inner);
          const vid = String(fields.video_id || fields.vid || '').trim();
          if (vid) {
            const best = fields.mp_video_trans_info ? readTransInfoList(fields.mp_video_trans_info) : null;
            const cover = decodeCoverUrl(fields.cover_url || fields.cover_url_16_9 || fields.cover_url_1_1 || '');
            const title = tidyText(fields.title || '');
            const prev = out[vid] || { vid, url: '', cover: '', title: '', duration: 0, size: 0, width: 0, height: 0 };
            if (!prev.url && best && best.url) {
              prev.url = best.url;
              prev.duration = best.duration || prev.duration;
              prev.size = best.size || prev.size;
              prev.width = best.width || prev.width;
              prev.height = best.height || prev.height;
            }
            if (!prev.cover && cover) prev.cover = cover;
            if (!prev.title && title) prev.title = title;
            out[vid] = prev;
          }
          i = obj.end;
        }
      }
    }
    return out;
  }

  function videoInfo(el, url, videoMetaMap) {
    const tag = el.tagName;
    const get = (name) => el.getAttribute ? el.getAttribute(name) || '' : '';
    const iframeSrc = decodeEntities(get('data-src') || get('src'));
    const attrVid = get('data-mpvid') || get('data-vid') || '';
    const isTencent = /v\.qq\.com/i.test(iframeSrc);
    const tencentMatch = isTencent ? iframeSrc.match(/[?&]vid=([A-Za-z0-9]+)/) : null;
    const wxMatch = (attrVid || iframeSrc).match(/wxv_[A-Za-z0-9_-]+/);
    const platform = isTencent ? 'tencent' : wxMatch ? 'wx' : 'other';
    const vid = tencentMatch ? tencentMatch[1] : wxMatch ? wxMatch[0] : attrVid;
    const meta = (vid && videoMetaMap && videoMetaMap[vid]) || null;

    let cover = decodeCoverUrl(get('data-cover') || get('data-cover_url') || get('data-cover-url') || get('poster'));
    if (!cover) {
      const bg = el.querySelector ? el.querySelector('[style*="background"]') : null;
      if (bg) cover = decodeCoverUrl(backgroundUrl(bg));
    }
    if (!cover && meta && meta.cover) cover = meta.cover;
    let title = tidyText(get('data-title') || get('data-video-title') || '');
    if (!title && el.querySelector) {
      const label = el.querySelector('[class*="title"], [class*="name"]');
      if (label) title = tidyText(label.textContent).slice(0, 120);
    }
    if (!title && meta && meta.title) title = meta.title;
    const duration = Number(get('data-duration') || get('data-video-duration') || 0) || (meta && meta.duration) || 0;

    const info = {
      type: 'video',
      platform,
      vid: vid || '',
      iframeSrc,
      cover,
      title,
      duration,
      articleUrl: url,
      tag
    };
    if (meta && meta.url) {
      info.url = meta.url;
      if (meta.size) info.size = meta.size;
      if (meta.width) info.width = meta.width;
      if (meta.height) info.height = meta.height;
    }
    return info;
  }

  function isVideoElement(el) {
    const tag = el.tagName;
    if (tag === 'MPVIDEO' || tag === 'MP-COMMON-VIDEOSNAP' || tag === 'MP-COMMON-VIDEO') return true;
    if (tag === 'VIDEO') return !!el.getAttribute('src');
    if (tag !== 'IFRAME') return false;
    const sig = [el.getAttribute('class'), el.getAttribute('src'), el.getAttribute('data-src')].join(' ');
    return /video_iframe|videoplayer|v\.qq\.com\/.*vid=|mp\.weixin\.qq\.com\/mp\/video/i.test(sig);
  }

  function imageInfo(el) {
    const get = (name) => el.getAttribute ? el.getAttribute(name) || '' : '';
    const src = decodeEntities(get('data-src') || get('src'));
    const width = Number(get('data-w')) || Number(get('width')) || 0;
    const ratio = Number(get('data-ratio')) || 0;
    return {
      type: 'image',
      url: src,
      alt: tidyText(get('alt') || ''),
      width,
      height: width && ratio > 0 ? Math.round(width * ratio) : Number(get('height')) || 0
    };
  }

  function extractUrl(text) {
    const raw = String(text || '');
    let m = raw.match(/https?:\/\/mp\.weixin\.qq\.com\/[^\s"'<>，。；、）)】]+/i);
    if (!m) m = raw.match(/mp\.weixin\.qq\.com\/[^\s"'<>，。；、）)】]+/i);
    if (!m) return '';
    let url = m[0];
    if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
    return url;
  }

  /** 一段文字里所有公众号链接（一行一个、或者整段分享文案都行），去重后按出现顺序返回 */
  function extractUrls(text) {
    const raw = String(text || '');
    const out = [];
    const seen = new Set();
    const re = /(?:https?:\/\/)?mp\.weixin\.qq\.com\/[^\s"'<>，。；、）)】]+/gi;
    let m;
    while ((m = re.exec(raw))) {
      let url = m[0].replace(/[.,;:!?]+$/, '');
      if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
      if (seen.has(url)) continue;
      seen.add(url);
      out.push(url);
    }
    return out;
  }

  // 图片直链：文件后缀 / 微信的 wx_fmt 参数 / 常见的图片 CDN 域名
  const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|avif|svg)$/i;
  const IMAGE_HOST_RE = /(?:^|\.)(?:qpic\.cn|qlogo\.cn|gtimg\.cn|sinaimg\.cn|hdslb\.com|douyinpic\.com|byteimg\.com|alicdn\.com|zhimg\.com|pstatp\.com)$/i;

  /** 图片直链（贴图链接）：文章里的图、图床 / CDN 上的图，粘进来就能下载 */
  function isImageUrl(url) {
    let u;
    try { u = new URL(String(url || '')); } catch (e) { return false; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    // 公众号文章 / 主页链接不是图片
    if (/(?:^|\.)mp\.weixin\.qq\.com$/.test(host)) return false;
    if (IMAGE_EXT_RE.test(u.pathname)) return true;
    const fmt = u.searchParams.get('wx_fmt') || '';
    if (/^(?:png|jpe?g|gif|webp|bmp|avif)$/i.test(fmt)) return true;
    return IMAGE_HOST_RE.test(host);
  }

  /** 去掉 &amp;、末尾标点，补上协议，返回规范地址（无效返回空串） */
  function normalizeImageUrl(raw) {
    let url = String(raw || '').trim().replace(/&amp;/g, '&');
    url = url.replace(/[.,;:!?）)\]】]+$/, '');
    if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
    try { return new URL(url).href; } catch (e) { return ''; }
  }

  /**
   * 输入框里的图片直链（一行一个，或者整段文字里混着都行），去重后按出现顺序返回。
   * 微信文章图片的地址常是 mmbiz.qpic.cn/…/0?wx_fmt=jpeg，没有扩展名，靠域名和参数认。
   */
  function extractImageUrls(text) {
    const raw = String(text || '');
    const out = [];
    const seen = new Set();
    // 已知图片域名（可以不带协议） + 带协议的任意地址（靠 isImageUrl 过滤）；端口号（:8080）也算地址的一部分
    const re = /(?:https?:\/\/)?(?:mmbiz\.qpic\.cn|mmbiz\.qlogo\.cn|wx\d*\.qlogo\.cn|[a-z0-9-]+(?:\.[a-z0-9-]+)+)(?::\d+)?\/[^\s"'<>，。；、）)】]+/gi;
    let m;
    while ((m = re.exec(raw))) {
      const url = normalizeImageUrl(m[0]);
      if (!url || seen.has(url) || !isImageUrl(url)) continue;
      seen.add(url);
      out.push(url);
    }
    return out;
  }

  /** 公众号「主页模板」链接：/mp/homepage?__biz=…&hid=…（只有这种能公开读文章列表） */
  function isHomepageUrl(url) {
    return /^https?:\/\/mp\.weixin\.qq\.com\/mp\/homepage\?/i.test(String(url || ''));
  }

  /** 微信里的「公众号主页 / 历史消息」和「合集」链接：都要微信客户端会话，插件读不了 */
  function isUnreadableWechatPage(url) {
    return /\/mp\/(?:profile_ext|appmsgalbum)\b/i.test(String(url || ''));
  }


  // ---------------- 「贴图」文章（微信的图片消息） ----------------
  // 整篇文章就是一组图，页面里没有 #js_content，图片只在脚本的
  // window.cgiDataNew.picture_page_info_list 里（客户端渲染），所以直接在源码上取值，不用 eval。

  /** 解 JS 字符串里的转义：微信常把 & 写成 \x26，引号写成 \' */
  function unescapeJs(text) {
    return String(text || '').replace(/\\(?:x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|([nrt])|([\s\S]))/g,
      (m, hex, uni, simple, other) => {
        if (hex) return String.fromCharCode(parseInt(hex, 16));
        if (uni) return String.fromCharCode(parseInt(uni, 16));
        if (simple === 'n') return '\n';
        if (simple === 'r') return '\r';
        if (simple === 't') return '\t';
        return other;
      });
  }

  /** 反复解 HTML 实体（微信会套两层：&amp;lt;） */
  function decodeHtmlDeep(text) {
    let out = String(text || '');
    for (let i = 0; i < 3; i++) {
      const next = out
        .replace(/&#x([0-9a-fA-F]+);/g, (m, h) => String.fromCharCode(parseInt(h, 16)))
        .replace(/&#(\d+);/g, (m, d) => String.fromCharCode(Number(d)))
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&nbsp;/g, ' ')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
      if (next === out) break;
      out = next;
    }
    return out;
  }

  /** 从 start（指向 [ { (）扫到配对的右括号，返回中间内容和右括号位置 */
  function scanBalanced(source, start) {
    const stack = [];
    for (let i = start; i < source.length; i++) {
      const ch = source[i];
      if (ch === "'" || ch === '"') {
        const quote = ch;
        for (i++; i < source.length; i++) {
          if (source[i] === '\\') i++;
          else if (source[i] === quote) break;
        }
        continue;
      }
      if (ch === '[' || ch === '{' || ch === '(') {
        stack.push(ch);
      } else if (ch === ']' || ch === '}' || ch === ')') {
        stack.pop();
        if (!stack.length) return { inner: source.slice(start + 1, i), end: i };
      }
    }
    return null;
  }

  /** 每个字符处在几层括号里、是不是在字符串里（字符串里的 "title:" 不能当键） */
  function depthInfo(text) {
    const depths = new Int32Array(text.length + 1);
    const inString = new Uint8Array(text.length + 1);
    let depth = 0;
    let quote = '';
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      depths[i] = depth;
      if (quote) {
        inString[i] = 1;
        if (ch === '\\') {
          inString[i + 1] = 1;
          i++;
        } else if (ch === quote) {
          quote = '';
        }
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        inString[i] = 1;
      } else if (ch === '[' || ch === '{' || ch === '(') {
        depth++;
      } else if (ch === ']' || ch === '}' || ch === ')') {
        depth--;
      }
    }
    depths[text.length] = depth;
    return { depths, inString };
  }

  /** 读一个值：带引号的按字符串读（保留转义），其它字面量读到同级逗号 / 右括号 */
  function readValueAt(text, index) {
    let i = index;
    while (i < text.length && /\s/.test(text[i])) i++;
    const ch = text[i];
    if (ch === "'" || ch === '"') {
      let out = '';
      for (i++; i < text.length; i++) {
        if (text[i] === '\\') {
          out += text[i] + (text[i + 1] || '');
          i++;
          continue;
        }
        if (text[i] === ch) return { value: unescapeJs(out), end: i + 1 };
        out += text[i];
      }
      return { value: unescapeJs(out), end: text.length };
    }
    let depth = 0;
    let quote = '';
    for (let j = i; j < text.length; j++) {
      const c = text[j];
      if (quote) {
        if (c === '\\') j++;
        else if (c === quote) quote = '';
        continue;
      }
      if (c === "'" || c === '"') quote = c;
      else if (c === '[' || c === '{' || c === '(') depth++;
      else if (c === ']' || c === '}' || c === ')') {
        if (!depth) return { value: text.slice(i, j).trim(), end: j };
        depth--;
      } else if (c === ',' && !depth) {
        return { value: text.slice(i, j).trim(), end: j };
      }
    }
    return { value: text.slice(i).trim(), end: text.length };
  }

  /** 一个 JS 对象文本里直接挂在这一层的键值（嵌套对象 / 数组里的同名键不要） */
  function directFields(text) {
    const out = {};
    const info = depthInfo(text);
    const re = /([A-Za-z_$][\w$]*)\s*:\s*/g;
    let m;
    while ((m = re.exec(text))) {
      if (info.inString[m.index] || info.depths[m.index] !== 0) continue;
      const prev = text[m.index - 1];
      if (prev && /[\w$]/.test(prev)) continue;
      const name = m[1];
      if (Object.prototype.hasOwnProperty.call(out, name)) continue;
      const value = readValueAt(text, m.index + m[0].length);
      out[name] = value.value;
      re.lastIndex = Math.max(value.end, m.index + m[0].length);
    }
    return out;
  }

  /** 从 markdown 不友好的自由文本里取数字（'900' * 1 这种也认） */
  function numberIn(value) {
    const m = String(value || '').match(/\d+(?:\.\d+)?/);
    return m ? Math.round(Number(m[0])) : 0;
  }

  /** 读源码里 window.xxx = { … } 这一层的键值 */
  function readAssignObject(text, marker) {
    const at = text.indexOf(marker);
    if (at < 0) return null;
    const brace = text.indexOf('{', at);
    if (brace < 0) return null;
    const obj = scanBalanced(text, brace);
    return obj ? directFields(obj.inner) : null;
  }

  /** 读一组图片条目（每个 { cdn_url, width, height }），去重后返回 */
  function readPictureItems(listText) {
    const out = [];
    const seen = new Set();
    for (let i = 0; i < listText.length; i++) {
      if (listText[i] !== '{') continue;
      const obj = scanBalanced(listText, i);
      if (!obj) break;
      const item = directFields(obj.inner);
      const url = normalizeImageUrl(item.cdn_url || item.cdnUrl || '');
      if (url && !seen.has(url)) {
        seen.add(url);
        out.push({ url, width: numberIn(item.width), height: numberIn(item.height) });
      }
      i = obj.end;
    }
    return out;
  }

  function readAssignString(text, name) {
    const m = text.match(new RegExp(`(?:window\\.)?${name}\\s*=\\s*(['"])((?:[^\\\\]|\\\\.)*?)\\1`));
    return m ? unescapeJs(m[2]) : '';
  }

  /** 从源码里读 meta（贴图页面客户端渲染，标题只能靠 og:*） */
  function sourceMeta(text, property) {
    const re = new RegExp(`<meta[^>]+(?:property|name)=["']${property}["'][^>]*content=["']([^"']*)["']`, 'i');
    const alt = new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name)=["']${property}["']`, 'i');
    const m = text.match(re) || text.match(alt);
    return m ? decodeHtmlDeep(m[1]) : '';
  }

  /** 贴图文章：返回图片列表和描述文字；不是贴图文章返回 null */
  function readPicturePost(source) {
    const text = String(source || '');
    if (text.indexOf('picture_page_info_list') < 0
      && text.indexOf('share_imageinfo') < 0
      && text.indexOf('content_noencode') < 0) return null;

    // 微信不同版本把数据放在 window.cgiDataNew / window.cgiData 里；老页面是单独的数组
    const fields = readAssignObject(text, 'window.cgiDataNew')
      || readAssignObject(text, 'window.cgiData')
      || {};

    const pictures = [];
    const seen = new Set();
    const addPictures = (list) => {
      for (const picture of list) {
        if (seen.has(picture.url)) continue;
        seen.add(picture.url);
        pictures.push(picture);
      }
    };

    if (fields.picture_page_info_list) addPictures(readPictureItems(fields.picture_page_info_list));
    if (!pictures.length) {
      const at = text.indexOf('picture_page_info_list');
      const bracket = at >= 0 ? text.indexOf('[', at) : -1;
      const arr = bracket >= 0 ? scanBalanced(text, bracket) : null;
      if (arr) addPictures(readPictureItems(arr.inner));
    }
    if (!pictures.length) {
      const share = text.indexOf('share_imageinfo');
      const bracket = share >= 0 ? text.indexOf('[', share) : -1;
      const arr = bracket >= 0 ? scanBalanced(text, bracket) : null;
      if (arr) addPictures(readPictureItems(arr.inner));
    }

    // content_noencode 里也可能直接塞了 <img>（图片消息的另一种形态）
    let contentHtml = String(fields.content_noencode || fields.desc || '');
    if (!contentHtml && fields.text_page_info) {
      // 纯文字分享（文本消息）：正文在 text_page_info.content_noencode 里
      const brace = String(fields.text_page_info).indexOf('{');
      const info = brace >= 0 ? scanBalanced(String(fields.text_page_info), brace) : null;
      if (info) {
        const inner = directFields(info.inner);
        contentHtml = String(inner.content_noencode || inner.desc || '');
      }
    }
    const embedded = [];
    const imgRe = /<img[^>]+(?:data-src|src)\s*=\s*["']([^"']+)["'][^>]*>/gi;
    let im = imgRe.exec(contentHtml);
    while (im) {
      const url = normalizeImageUrl(im[1]);
      if (url) embedded.push({ url, width: 0, height: 0 });
      im = imgRe.exec(contentHtml);
    }
    addPictures(embedded);

    const desc = decodeHtmlDeep(contentHtml.replace(/<br\s*\/?>/gi, '\n'))
      .replace(/<[^>]+>/g, '')
      .replace(/\r/g, '')
      .trim();

    if (!pictures.length && !desc) return null;

    return {
      title: decodeHtmlDeep(fields.title || readAssignString(text, 'msg_title') || sourceMeta(text, 'og:title')),
      account: decodeHtmlDeep(fields.nick_name || readAssignString(text, 'nickname') || sourceMeta(text, 'og:article:author')),
      publishTime: fields.create_time || fields.ori_create_time || readAssignString(text, 'ct'),
      content: desc,
      pictures
    };
  }

  /** 把贴图文章拼成和普通文章一样的结构（先描述文字，再按顺序放图片） */
  function pictureArticle(source, pageUrl) {
    const post = readPicturePost(source);
    if (!post) return null;

    const blocks = [];
    let counter = 0;
    const nextId = () => 'b' + (++counter);
    if (post.content) {
      blocks.push({
        id: nextId(),
        type: 'text',
        runs: [{ text: post.content, bold: false, italic: false, underline: false, strike: false, color: '', size: DEFAULT_SIZE }],
        plain: post.content,
        align: '',
        quote: false,
        heading: 0
      });
    }
    for (const picture of post.pictures) {
      blocks.push({
        id: nextId(),
        type: 'image',
        url: picture.url,
        alt: '',
        width: picture.width,
        height: picture.height
      });
    }

    return {
      ok: true,
      url: String(pageUrl || ''),
      title: post.title || '未命名文章',
      account: post.account || '',
      author: '',
      publishTime: (formatTime(post.publishTime) || '').slice(0, 10),
      cover: post.pictures.length ? post.pictures[0].url : '',
      biz: '',
      mid: '',
      idx: '',
      sn: '',
      blocks,
      stats: { text: post.content ? 1 : 0, images: post.pictures.length, videos: 0, chars: post.content.length }
    };
  }

  /** 在页面纯文本里找微信的固定提示，返回中文解释；找不到返回空串 */
  function hintOf(text) {
    const body = String(text || '');
    for (const [needle, message] of ERROR_HINTS) {
      if (body.indexOf(needle) >= 0) return message;
    }
    return '';
  }

  /**
   * @param {string} html 文章页 HTML
   * @param {string} pageUrl 文章地址
   * @returns {object} { ok, code, message } 或完整文章对象
   */
  function parseArticle(html, pageUrl) {
    const source = String(html || '');
    const url = String(pageUrl || '');
    if (!source) {
      return { ok: false, code: 'EMPTY', message: '没有拿到文章内容，请检查网络后重试' };
    }
    if (source.length < 200) {
      // 很短的页面基本是微信的错误页，能认出提示就按提示解释
      const message = hintOf(source);
      return message
        ? { ok: false, code: 'BLOCKED', message }
        : { ok: false, code: 'EMPTY', message: '没有拿到文章内容，请检查网络后重试' };
    }
    if (typeof DOMParser === 'undefined') {
      return { ok: false, code: 'NO_DOM', message: '当前环境不支持解析网页' };
    }

    const doc = new DOMParser().parseFromString(source, 'text/html');
    const content = doc.getElementById('js_content');

    if (!content) {
      // 「贴图」文章（图片消息）没有正文区，图片都在脚本的 picture_page_info_list 里
      const picture = pictureArticle(source, url);
      if (picture) return picture;
      const bodyText = tidyText((doc.body && doc.body.textContent) || '').slice(0, 4000);
      const message = hintOf(bodyText);
      if (message) return { ok: false, code: 'BLOCKED', message };
      return {
        ok: false,
        code: 'NO_CONTENT',
        message: '这个页面里没有找到文章正文：请确认链接是公众号文章的完整链接（mp.weixin.qq.com/s/... 或带 __biz 参数的那种）'
      };
    }

    const title = firstText(doc, ['#activity-name']) || metaContent(doc, 'og:title') || tidyText((doc.title || '').replace(/微信公众平台$/, ''));
    const account = firstText(doc, ['#js_name']) || decodeEntities(jsVar(source, 'nickname')) || metaContent(doc, 'author');
    const author = firstText(doc, ['#js_author_name']) || '';
    const publishTime = formatTime(
      firstText(doc, ['#publish_time']) ||
      firstText(doc, ['em#post-date']) ||
      metaContent(doc, 'og:release_date') ||
      jsVar(source, 'ct') ||
      jsVar(source, 'create_time')
    );
    const cover = metaContent(doc, 'og:image');
    const biz = decodeEntities(jsVar(source, 'biz'));
    const mid = decodeEntities(jsVar(source, 'mid'));
    const idx = decodeEntities(jsVar(source, 'idx'));
    const sn = decodeEntities(jsVar(source, 'sn'));

    const blocks = [];
    const usedImages = new Set();
    let videoMetaMap = null;
    let runs = [];
    let counter = 0;

    const nextId = () => 'b' + (++counter);

    function addText(text, style) {
      const value = clean(text);
      if (!value) return;
      const last = runs[runs.length - 1];
      if (last && sameStyle(last, style)) {
        last.text += value;
        return;
      }
      runs.push({
        text: value,
        bold: !!style.bold,
        italic: !!style.italic,
        underline: !!style.underline,
        strike: !!style.strike,
        color: style.color && style.color !== 'transparent' ? String(style.color) : '',
        size: Number(style.size) || DEFAULT_SIZE
      });
    }

    function sameStyle(run, style) {
      return run.bold === !!style.bold
        && run.italic === !!style.italic
        && run.underline === !!style.underline
        && run.strike === !!style.strike
        && run.color === (style.color && style.color !== 'transparent' ? String(style.color) : '')
        && run.size === (Number(style.size) || DEFAULT_SIZE);
    }

    function flush(ctx) {
      if (!runs.length) return;
      const merged = mergeRuns(runs);
      runs = [];
      if (!merged.length) return;
      const plain = merged.map((r) => r.text).join('').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
      if (!plain || !/[\p{L}\p{N}]/u.test(plain)) return;
      blocks.push({
        id: nextId(),
        type: 'text',
        runs: trimRuns(merged),
        plain,
        align: (ctx && ctx.align) || '',
        quote: !!(ctx && ctx.quote),
        heading: (ctx && ctx.heading) || 0
      });
    }

    function addImage(el) {
      const info = imageInfo(el);
      if (!info.url || info.url.indexOf('data:') === 0) return;
      if (usedImages.has(info.url)) return;
      usedImages.add(info.url);
      flush(null);
      blocks.push(Object.assign({ id: nextId() }, info));
    }

    function walk(node, style, ctx) {
      for (let i = 0; i < node.childNodes.length; i++) {
        const child = node.childNodes[i];
        if (child.nodeType === 3) {
          addText(child.nodeValue, style);
          continue;
        }
        if (child.nodeType !== 1) continue;
        const tag = child.tagName;
        if (SKIP_TAGS.has(tag)) continue;
        if (isHidden(child)) continue;

        if (tag === 'BR') {
          addText('\n', style);
          continue;
        }
        if (tag === 'IMG') {
          const cls = String(child.getAttribute('class') || '');
          const alt = tidyText(child.getAttribute('alt') || '');
          if (/we-emoji|emoji/.test(cls) || (alt && alt.length <= 8 && !child.getAttribute('data-src'))) {
            if (alt) addText(alt, style);
            continue;
          }
          addImage(child);
          continue;
        }
        if (isVideoElement(child)) {
          flush(ctx);
          if (!videoMetaMap) videoMetaMap = readVideoPageInfos(source);
          blocks.push(Object.assign({ id: nextId() }, videoInfo(child, url, videoMetaMap)));
          continue;
        }
        if (tag === 'IFRAME') continue; // 地图、音频外链这类，导出时没有意义
        if (tag === 'HR') {
          flush(ctx);
          blocks.push({ id: nextId(), type: 'divider' });
          continue;
        }
        if (tag === 'MPVOICE') {
          flush(ctx);
          blocks.push({
            id: nextId(),
            type: 'link',
            title: '语音消息',
            url,
            note: '语音需要在原文里收听'
          });
          continue;
        }
        if (tag === 'A') {
          walk(child, styleOf(child, style), ctx);
          continue;
        }
        if (tag === 'TABLE') {
          flush(ctx);
          const rows = [];
          const trs = child.querySelectorAll('tr');
          for (const tr of trs) {
            const cells = [];
            for (const cell of tr.querySelectorAll('td,th')) {
              const value = tidyText(cell.textContent);
              if (value) cells.push(value);
            }
            if (cells.length) rows.push(cells.join(' | '));
          }
          if (rows.length) {
            blocks.push({
              id: nextId(),
              type: 'text',
              runs: [{ text: rows.join('\n'), bold: false, italic: false, underline: false, strike: false, color: '', size: DEFAULT_SIZE }],
              plain: rows.join('\n'),
              align: '',
              quote: true,
              heading: 0
            });
          }
          continue;
        }

        const childStyle = styleOf(child, style);
        const isBlock = BLOCK_TAGS.has(tag);
        const childCtx = Object.assign({}, ctx);
        if (isBlock) {
          const align = blockAlign(child);
          if (align) childCtx.align = align;
          if (tag === 'BLOCKQUOTE') childCtx.quote = true;
          if (childStyle.heading) childCtx.heading = childStyle.heading;
          flush(ctx);
        }
        walk(child, childStyle, childCtx);
        if (isBlock) flush(childCtx);
      }
    }

    walk(content, { size: DEFAULT_SIZE }, { align: '', quote: false, heading: 0 });
    flush(null);

    // 新版贴图页面会留一个空的 #js_content 壳，真正的内容同样在 picture_page_info_list 里
    if (!blocks.length) {
      const picture = pictureArticle(source, url);
      if (picture) return picture;
    }

    const stats = { text: 0, images: 0, videos: 0, chars: 0 };
    for (const block of blocks) {
      if (block.type === 'text') {
        stats.text++;
        stats.chars += block.plain.length;
      } else if (block.type === 'image') stats.images++;
      else if (block.type === 'video') stats.videos++;
    }

    // 贴图文章有的会把图片留给客户端渲染：#js_content 里只有文字，图全在 picture_page_info_list
    if (!stats.images) {
      const picture = pictureArticle(source, url);
      if (picture && picture.stats.images) return picture;
    }

    return {
      ok: true,
      url,
      title: title || '未命名文章',
      account: account || '',
      author: author || '',
      publishTime: publishTime || '',
      cover: cover || '',
      biz, mid, idx, sn,
      blocks,
      stats
    };
  }

  /** 合并样式相同、被内联标签切碎的相邻片段 */
  function mergeRuns(list) {
    const out = [];
    for (const run of list) {
      const value = String(run.text || '');
      if (!value) continue;
      const last = out[out.length - 1];
      if (last && last.bold === run.bold && last.italic === run.italic && last.underline === run.underline
        && last.strike === run.strike && last.color === run.color && last.size === run.size) {
        last.text += value;
      } else {
        out.push(Object.assign({}, run));
      }
    }
    return out;
  }

  /** 去掉每行首尾空白；整块只有换行时返回空数组 */
  function trimRuns(list) {
    return list.map((run) => Object.assign({}, run, {
      text: String(run.text).replace(/[ \t]*\n[ \t]*/g, '\n').replace(/^[ \t]+|[ \t]+$/g, '')
    })).filter((run) => run.text.length > 0);
  }

  return {
    parseArticle,
    extractUrl,
    extractUrls,
    extractImageUrls,
    isImageUrl,
    isHomepageUrl,
    isUnreadableWechatPage,
    readVideoPageInfos,
    cleanVideoStreamUrl,
    tidyText,
    formatTime
  };
});
