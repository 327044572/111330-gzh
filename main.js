'use strict';

const fs = require('fs');
const path = require('path');
const { dialog, nativeImage } = require('electron');
const { createApp } = require('./kit/main/app');
const { UA } = require('./kit/main/http');
const { sanitizeFilename, uniquePath } = require('./kit/main/util');
const { sniffImage } = require('./lib/image');
const { buildDocx } = require('./lib/docx');
const { buildPdf } = require('./lib/pdf');
const {
  parseHomepageUrl,
  buildListUrl,
  homepagePageUrl,
  normalizeArticleItem,
  pickHomepageTitle,
  homepageFailureMessage
} = require('./lib/homepage');

const ARTICLE_UA = UA.desktop;
const MEDIA_CACHE_LIMIT = 256 * 1024 * 1024;
const WECHAT_REFERER = 'https://mp.weixin.qq.com/';

/** 图片 / 封面缓存：url -> { buffer, mime, ext, width, height } */
const mediaCache = new Map();
let mediaCacheBytes = 0;

function cacheSet(url, item) {
  const key = String(url || '');
  if (!key || !item || !item.buffer) return item;
  const old = mediaCache.get(key);
  if (old) mediaCacheBytes -= old.buffer.length;
  mediaCache.set(key, item);
  mediaCacheBytes += item.buffer.length;
  while (mediaCacheBytes > MEDIA_CACHE_LIMIT && mediaCache.size > 1) {
    const first = mediaCache.keys().next().value;
    const evicted = mediaCache.get(first);
    mediaCache.delete(first);
    mediaCacheBytes -= evicted ? evicted.buffer.length : 0;
  }
  return item;
}

function clearCache() {
  mediaCache.clear();
  mediaCacheBytes = 0;
}

function toDataUrl(item) {
  if (!item || !item.buffer) return '';
  return `data:${item.mime || 'image/jpeg'};base64,${item.buffer.toString('base64')}`;
}

function mediaOf(buf, fallbackMime) {
  const sniffed = sniffImage(buf);
  const mime = String(fallbackMime || '').split(';')[0].trim().toLowerCase();
  const guess = !sniffed && /^image\/(png|jpeg|gif|webp|bmp|svg\+xml|avif)$/.test(mime)
    ? { png: 'png', jpeg: 'jpg', gif: 'gif', webp: 'webp', bmp: 'bmp', 'svg+xml': 'svg', avif: 'avif' }[mime.slice(6)]
    : '';
  const info = sniffed || { mime: mime || 'image/jpeg', ext: guess || 'jpg', width: 0, height: 0 };
  let buffer = buf;
  let ext = info.ext;
  let mimeOut = info.mime;
  let width = info.width;
  let height = info.height;

  // Word 对 webp / bmp / svg / avif 支持不好：能转就转成 png
  // 注意：独立插件跑在子进程里，nativeImage 是兼容层，toPNG() 会返回空 Buffer，
  // 所以必须确认转出来的东西非空，否则宁可保留原图（界面和 PDF 由 Chromium 解码 webp 没问题）。
  if (['webp', 'bmp', 'svg', 'avif'].includes(ext)) {
    try {
      const image = nativeImage.createFromBuffer(buf);
      const png = image && !image.isEmpty() ? image.toPNG() : null;
      if (png && png.length) {
        const size = image.getSize();
        buffer = png;
        ext = 'png';
        mimeOut = 'image/png';
        width = size.width || width;
        height = size.height || height;
      }
    } catch (e) { /* 保留原图 */ }
  }
  return { buffer, mime: mimeOut, ext, width, height };
}

function safeName(value, fallback) {
  return sanitizeFilename(String(value || '').trim(), fallback || '公众号文章');
}

/** 抓一张图片：先认文件头，认不出时参考响应头，避免把防盗链页面当成图片存下来 */
async function fetchImageItem(url, referer) {
  const res = await app.http.request(url, {
    ua: 'desktop',
    referer: referer || WECHAT_REFERER,
    timeout: 30000,
    maxBytes: 24 * 1024 * 1024,
    responseType: 'buffer'
  });
  const contentType = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const sniffed = sniffImage(res.data);
  if (!sniffed && contentType && !/^image\//.test(contentType)) {
    throw new Error(`返回的不是图片（${contentType || '未知类型'}）`);
  }
  return mediaOf(res.data, contentType);
}

/**
 * 下载用的 Referer 只留站点根地址。
 * 微信、腾讯 CDN 的防盗链只认域名；而 Chromium 会直接拦掉「Referer 是别的站点、还带完整路径」的请求
 * （net::ERR_BLOCKED_BY_CLIENT，几百毫秒内就失败，根本没发出网络），界面传过来的正是
 * https://mp.weixin.qq.com/s/xxxx 这种完整文章地址。
 */
function originReferer(referer) {
  try {
    const u = new URL(String(referer || ''));
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return WECHAT_REFERER;
    return u.origin + '/';
  } catch (e) {
    return WECHAT_REFERER;
  }
}

/**
 * 每个文件按顺序试几种请求：https 地址 → 带站点 Referer → 不带 Referer；
 * 原地址是 http 的再多试一轮（老客户端会把 https 来源降成 http）。
 * 只在这几种「客户端拦截 / 连接失败」时才换下一个，其它错误（404、磁盘满）直接报。
 */
function downloadAttempts(url, referer) {
  const ref = originReferer(referer);
  const list = [];
  const push = (u, r) => {
    if (!list.some((x) => x.url === u && x.referer === r)) list.push({ url: u, referer: r });
  };
  const https = String(url).replace(/^http:\/\//i, 'https://');
  push(https, ref);
  push(https, '');
  push(url, ref);
  push(url, '');
  return list;
}

/** 贴图链接：先带自己的站点 Referer（图床常按域名防盗链），不行再不带 Referer 试一次 */
function imageLinkAttempts(url) {
  const list = [];
  const push = (u, r) => {
    if (u && !list.some((x) => x.url === u && x.referer === r)) list.push({ url: u, referer: r });
  };
  const https = String(url).replace(/^http:\/\//i, 'https://');
  push(https, originReferer(url));
  push(https, '');
  push(String(url), '');
  return list;
}

/** 贴图重试：只有「换 Referer / 换协议」可能管用的错误才重试 */
function isRetryableImageError(err) {
  if (!err || err.code === 'ABORTED') return false;
  const msg = String(err.message || err);
  if (/^返回的不是图片/.test(msg)) return false;
  return /服务器返回 (403|405|5\d\d)|网络请求失败|请求超时/i.test(msg);
}

/** 贴图文件名：地址最后一段像名字就用（photo-2024），纯数字（微信的 0 / 640）就按序号 */
function imageFileStem(url, index) {
  const fallback = `贴图-${String(index + 1).padStart(2, '0')}`;
  try {
    const base = decodeURIComponent(new URL(String(url)).pathname.split('/').pop() || '');
    const stem = base.replace(/\.[A-Za-z0-9]{2,5}$/, '').trim();
    if (stem.length >= 3 && !/^\d+$/.test(stem)) return sanitizeFilename(stem, fallback);
  } catch (e) { /* 用序号 */ }
  return fallback;
}

/** 这几种错误换个地址 / 去掉 Referer 再试一次往往就好了 */
function isRetryableDownloadError(err) {
  if (!err || err.code === 'ABORTED') return false;
  const msg = String(err.message || err);
  // 代理 / 网关偶尔会直接回 502、503：换个地址（https ↔ http、去掉 Referer）再试一次
  if (/^HTTP\s+(5\d\d|408|429)/i.test(msg)) return true;
  return /ERR_BLOCKED_BY_CLIENT|ERR_UNSAFE_REDIRECT|ERR_FAILED|ERR_EMPTY_RESPONSE|net::ERR_/i.test(msg);
}

/** 把 net::ERR_xxx 翻成人话，别让下载管理里出现看不懂的英文 */
function friendlyDownloadError(err) {
  const msg = String((err && err.message) || err || '');
  if (/ERR_BLOCKED_BY_CLIENT/i.test(msg)) return '下载被拦截了（地址和来源协议不匹配），换地址重试仍失败';
  if (/^HTTP\s+5\d\d/i.test(msg)) return '服务器或代理暂时不可用（' + msg.trim() + '），换地址重试仍失败';
  if (/ERR_(INTERNET_DISCONNECTED|NAME_NOT_RESOLVED|NETWORK_CHANGED|ADDRESS_UNREACHABLE)/i.test(msg)) {
    return '网络断开或域名解析失败，请检查网络后重试';
  }
  if (/ERR_(CONNECTION|TIMED_OUT|SSL|CERT)/i.test(msg)) return '连接失败或超时，请稍后重试';
  if (/ENOSPC/i.test(msg)) return '磁盘空间不足';
  if (/EACCES|EPERM/i.test(msg)) return '没有写入权限（换个下载目录或关掉占用该文件的程序）';
  return msg;
}

function normalizeArticleUrl(input) {
  let url = String(input || '').trim();
  const found = url.match(/https?:\/\/mp\.weixin\.qq\.com\/[^\s"'<>，。；、）)】]+/i)
    || url.match(/mp\.weixin\.qq\.com\/[^\s"'<>，。；、）)】]+/i);
  if (found) url = found[0];
  if (!url) return '';
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
  try {
    return new URL(url).href;
  } catch (e) {
    return '';
  }
}

async function saveWithDialog(defaultPath, buffer, filters) {
  const res = await dialog.showSaveDialog({
    title: '保存文件',
    defaultPath,
    filters
  });
  if (!res || res.canceled || !res.filePath) return { canceled: true };
  fs.writeFileSync(res.filePath, buffer);
  return { canceled: false, path: res.filePath, size: buffer.length };
}

/** 导出目录：下载/保持器/后台插件/公众号下载器/<文章标题>/，文档和素材放一起 */
function articleDir(folder) {
  const dir = path.join(app.downloadDir(), safeName(folder, '公众号文章'));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function saveToDir(dir, name, buffer) {
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, name);
  fs.writeFileSync(target, buffer);
  return { canceled: false, path: target, size: buffer.length };
}

function parseJsonLoose(text) {
  const raw = String(text || '').trim();
  const candidates = [
    raw,
    raw.replace(/^[^{[]*/, ''),
    raw.replace(/^QZOutputJson=/, '').replace(/;?\s*$/, '')
  ];
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch (e) { /* 试下一种 */ }
  }
  return null;
}

/**
 * 腾讯视频：从 vid 拿真实 mp4 地址、标题、时长、封面。
 * platform=11 是移动端预览参数，拿到的地址会被 CDN 限速到约 1 KB/s（50MB 的视频等于下不完）；
 * 换成播放器用的 platform=101001 + guid，才是正常速度的地址。
 */
async function resolveTencentVideo(video) {
  const vid = String(video.vid || '');
  if (!/^[A-Za-z0-9]{6,}$/.test(vid)) return null;
  const guid = String(Math.floor(1e9 + Math.random() * 9e9));
  const api = `https://vv.video.qq.com/getinfo?vids=${encodeURIComponent(vid)}`
    + `&charge=0&otype=json&defn=shd&platform=101001&sdtfrom=v1010&fmt=auto&guid=${guid}`;
  const text = await app.http.text(api, { ua: 'desktop', referer: 'https://v.qq.com/' });
  const json = parseJsonLoose(text);
  const info = json && json.vl && json.vl.vi && json.vl.vi[0];
  if (!info) return null;
  const hosts = (info.ul && info.ul.ui) || [];
  const host = hosts.map((u) => u.url).find((u) => u && /^https?:\/\//i.test(u));
  if (!host || !info.fn || !info.fvkey) return null;
  const url = host.replace(/^http:/i, 'https:') + info.fn + '?vkey=' + info.fvkey;
  return {
    ok: true,
    url,
    platform: 'tencent',
    title: String(info.ti || video.title || ''),
    duration: Number(info.td || 0) || 0,
    size: Number(info.fs || 0) || 0,
    width: Number(info.vw || 0) || 0,
    height: Number(info.vh || 0) || 0,
    cover: video.cover || `https://puui.qpic.cn/qqvideo_ori/0/${vid}_496_280/0`,
    fileName: `${vid}.mp4`
  };
}

/** 公众号原生视频（wxv_…）：走 videoplayer 接口拿 url_info */
async function resolveWxVideo(video, article) {
  const vid = String(video.vid || '');
  if (!/^wxv_/.test(vid)) return null;
  const params = new URLSearchParams({
    action: 'get_mp_video_play_url',
    preview: '0',
    __biz: article.biz || '',
    mid: article.mid || '',
    idx: article.idx || '',
    vid,
    f: 'json',
    x5: '0'
  });
  const api = `https://mp.weixin.qq.com/mp/videoplayer?${params.toString()}`;
  const text = await app.http.text(api, {
    ua: 'desktop',
    referer: article.url || WECHAT_REFERER
  });
  const json = parseJsonLoose(text);
  const list = (json && json.url_info) || [];
  if (!list.length) return null;
  const sorted = list.slice().sort((a, b) => (Number(b.filesize) || 0) - (Number(a.filesize) || 0));
  const best = sorted[0];
  const url = String(best.url || '').replace(/&amp;/g, '&');
  if (!/^https?:\/\//i.test(url)) return null;
  const cover = String(best.cover_url || video.cover || '');
  return {
    ok: true,
    url,
    platform: 'wx',
    title: String(json.title || video.title || ''),
    duration: Number(json.duration || best.duration || 0) || 0,
    size: Number(best.filesize || 0) || 0,
    width: Number(best.width || 0) || 0,
    height: Number(best.height || 0) || 0,
    cover,
    fileName: `${vid}.mp4`
  };
}

let app = null;

module.exports = createApp({
  title: '公众号下载器',
  page: 'ui/index.html',
  width: 1120,
  height: 760,
  minWidth: 900,
  minHeight: 600,
  tools: [],
  setup(instance) {
    app = instance;

    // ---------------- 抓文章 ----------------
    instance.handle('article.fetch', async (payload) => {
      const url = normalizeArticleUrl(payload && payload.url);
      if (!url) throw Object.assign(new Error('请粘贴公众号文章链接（mp.weixin.qq.com/s/...）'), { code: 'BAD_URL' });
      const host = new URL(url).hostname.replace(/^www\./i, '');
      if (host !== 'mp.weixin.qq.com') {
        throw Object.assign(new Error(
          '只支持微信公众号文章链接（mp.weixin.qq.com）；要下载图片就粘贴图片直链（…/xxx.jpg、mmbiz.qpic.cn/…）'
        ), { code: 'BAD_URL' });
      }
      clearCache();
      let res;
      try {
        res = await app.http.request(url, {
          ua: 'desktop',
          referer: WECHAT_REFERER,
          timeout: 30000,
          maxBytes: 32 * 1024 * 1024,
          headers: {
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'zh-CN,zh;q=0.9'
          }
        });
      } catch (err) {
        throw Object.assign(new Error(`抓取文章失败：${(err && err.message) || err}`), { code: 'FETCH_FAILED' });
      }
      if (!res.ok) {
        throw Object.assign(new Error(`微信返回了 ${res.status}，可能链接失效或被限制访问`), { code: 'FETCH_FAILED' });
      }
      return { url: res.url || url, html: res.data, bytes: Buffer.byteLength(res.data, 'utf8') };
    });

    // ---------------- 公众号主页：公开的文章列表（一页一页读） ----------------
    // 只支持 /mp/homepage?__biz=…&hid=… 这种「主页模板」链接：微信里点进公众号看到的
    // /mp/profile_ext 主页和 /mp/appmsgalbum 合集都要微信客户端会话，公开访问拿不到列表。
    instance.handle('homepage.page', async (payload) => {
      const data = payload || {};
      const info = parseHomepageUrl(data.url);
      if (!info) {
        throw Object.assign(new Error(
          '这不是公众号主页链接：需要 mp.weixin.qq.com/mp/homepage?__biz=…&hid=… 这种「主页模板」链接'
        ), { code: 'BAD_URL' });
      }
      if (!info.biz) {
        throw Object.assign(new Error('主页链接里没有 __biz，请重新复制完整链接'), { code: 'BAD_URL' });
      }
      if (!info.hid) {
        throw Object.assign(new Error('主页链接里没有 hid，请重新复制完整链接（…&hid=1…）'), { code: 'BAD_URL' });
      }

      const begin = Math.max(0, Math.floor(Number(data.begin) || 0));
      const count = 20;
      let res;
      try {
        res = await app.http.request(buildListUrl(info, begin, count), {
          method: 'POST',
          ua: 'desktop',
          referer: WECHAT_REFERER,
          timeout: 30000,
          maxBytes: 8 * 1024 * 1024
        });
      } catch (err) {
        throw Object.assign(new Error(`读取主页失败：${(err && err.message) || err}`), { code: 'FETCH_FAILED' });
      }

      const json = parseJsonLoose(res.data);
      if (!json || typeof json !== 'object') {
        throw Object.assign(new Error('主页返回的不是文章列表：这个链接可能不是「主页模板」'), { code: 'HOMEPAGE_INVALID' });
      }
      const ret = json.base_resp && json.base_resp.ret;
      if (ret) {
        throw Object.assign(new Error(homepageFailureMessage(ret)), { code: 'HOMEPAGE_INVALID' });
      }

      const raw = Array.isArray(json.appmsg_list) ? json.appmsg_list : [];
      const list = raw.map(normalizeArticleItem).filter(Boolean);

      // 主页名称只在第一页读一次（读不到就不显示，不影响下载）
      let title = '';
      if (begin === 0) {
        try {
          const html = await app.http.text(homepagePageUrl(info), {
            ua: 'desktop',
            referer: WECHAT_REFERER,
            timeout: 20000,
            maxBytes: 4 * 1024 * 1024
          });
          title = pickHomepageTitle(html);
        } catch (e) { /* 只是标题，失败就算了 */ }
      }

      return {
        title,
        begin,
        count: raw.length,
        next: begin + raw.length,
        hasMore: !!json.has_more && raw.length > 0,
        list
      };
    });

    // ---------------- 图片：取回给界面预览 / 导出 PDF ----------------
    instance.handle('media.image', async (payload) => {
      const url = String((payload && payload.url) || '');
      const referer = String((payload && payload.referer) || WECHAT_REFERER);
      if (!/^https?:\/\//i.test(url)) throw Object.assign(new Error('图片地址无效'), { code: 'BAD_MEDIA' });
      let item = mediaCache.get(url);
      if (!item) {
        item = cacheSet(url, await fetchImageItem(url, referer));
      }
      return {
        url,
        dataUrl: toDataUrl(item),
        width: item.width,
        height: item.height,
        ext: item.ext,
        mime: item.mime,
        size: item.buffer.length
      };
    });

    // ---------------- 视频：解析真实地址 ----------------
    instance.handle('media.video', async (payload) => {
      const video = (payload && payload.video) || {};
      const article = (payload && payload.article) || {};
      if (video.url && /^https?:\/\//i.test(video.url)) {
        return {
          ok: true,
          url: video.url,
          platform: video.platform || 'other',
          title: video.title || '',
          duration: Number(video.duration) || 0,
          size: Number(video.size) || 0,
          width: Number(video.width) || 0,
          height: Number(video.height) || 0,
          cover: video.cover || '',
          fileName: `${video.vid || 'video'}.mp4`
        };
      }
      try {
        let info = null;
        if (video.platform === 'tencent') info = await resolveTencentVideo(video);
        else if (video.platform === 'wx') info = await resolveWxVideo(video, article);
        if (!info && video.iframeSrc && /videoplayer/i.test(video.iframeSrc)) {
          const text = await app.http.text(video.iframeSrc.replace(/&amp;/g, '&'), {
            ua: 'desktop', referer: article.url || WECHAT_REFERER
          });
          const json = parseJsonLoose(text);
          const first = json && json.url_info && json.url_info[0];
          if (first && first.url) {
            info = {
              ok: true,
              url: String(first.url).replace(/&amp;/g, '&'),
              platform: 'wx',
              title: String(json.title || video.title || ''),
              duration: Number(json.duration || 0) || 0,
              size: Number(first.filesize || 0) || 0,
              width: Number(first.width || 0) || 0,
              height: Number(first.height || 0) || 0,
              cover: String(first.cover_url || video.cover || ''),
              fileName: `${video.vid || 'video'}.mp4`
            };
          }
        }
        if (!info) {
          return {
            ok: false,
            message: video.platform === 'tencent'
              ? '没能拿到这个腾讯视频的地址，可以点「打开原视频」在浏览器里观看'
              : '这个视频解析不了，可以点「打开原视频」在浏览器里观看',
            openUrl: video.iframeSrc || article.url || ''
          };
        }
        return info;
      } catch (err) {
        return {
          ok: false,
          message: `视频地址解析失败：${(err && err.message) || err}`,
          openUrl: video.iframeSrc || article.url || ''
        };
      }
    });

    instance.handle('media.openExternal', async (payload) => {
      const url = String((payload && payload.url) || '');
      if (!/^https?:\/\//i.test(url)) throw Object.assign(new Error('链接无效'), { code: 'BAD_URL' });
      await app.openExternal(url);
      return { ok: true };
    });

    // ---------------- 下载选中的图片 / 视频 ----------------
    // 每个文件一个任务（界面「下载管理」一行）：可看进度、可取消、完成后能打开 / 定位，
    // 成功的任务会进 kit 的历史记录，关窗再打开也能看到。
    instance.handle('media.download', async (payload) => {
      const data = payload || {};
      const items = Array.isArray(data.items) ? data.items : [];
      if (!items.length) throw Object.assign(new Error('没有勾选要下载的内容'), { code: 'NOTHING' });
      const referer = String(data.referer || WECHAT_REFERER);
      const folder = safeName(data.folder || (data.article && data.article.title) || '公众号文章', '公众号文章');
      const dir = data.dir ? String(data.dir) : path.join(app.downloadDir(), folder);
      fs.mkdirSync(dir, { recursive: true });
      const articleTitle = String((data.article && data.article.title) || folder);

      const saved = [];
      const failed = [];
      const jobs = [];
      for (let i = 0; i < items.length; i++) {
        const item = items[i] || {};
        const name = item.filename || `文件${i + 1}`;
        if (!/^https?:\/\//i.test(String(item.url || ''))) {
          failed.push({ name, reason: '地址无效' });
          continue;
        }
        const job = app.jobs.create({
          title: name,
          kind: 'download',
          source: 'gzh',
          meta: { url: item.url, dir, article: articleTitle }
        });
        jobs.push(job.id);
        app.emit('download.progress', {
          stage: 'download',
          index: i + 1,
          total: items.length,
          name,
          percent: Math.round((i / items.length) * 100)
        });
        job.update({ text: '开始下载', percent: 0 });
        let filePath = '';
        let failure = null;
        const attempts = downloadAttempts(String(item.url), referer);
        for (let a = 0; a < attempts.length; a++) {
          const attempt = attempts[a];
          const headers = { 'User-Agent': ARTICLE_UA };
          if (attempt.referer) headers.Referer = attempt.referer;
          try {
            const paths = await app.downloadAll(job, [{
              url: attempt.url,
              filename: safeName(name, 'download'),
              dir,
              headers
            }], { text: a === 0 ? '下载中' : '换个地址重试…' });
            filePath = paths && paths[0] ? paths[0] : '';
            failure = null;
            break;
          } catch (err) {
            failure = err;
            if (!isRetryableDownloadError(err) || a === attempts.length - 1) break;
            job.update({ text: '换个地址重试…', percent: 0 });
          }
        }
        if (!failure) {
          const size = filePath && fs.existsSync(filePath) ? fs.statSync(filePath).size : 0;
          job.done({ path: filePath, size, dir, url: item.url });
          saved.push({ name, path: filePath, jobId: job.id, size });
        } else {
          const reason = Object.assign(
            new Error(friendlyDownloadError(failure)),
            { code: (failure && failure.code) || 'DOWNLOAD_FAILED' }
          );
          job.fail(reason);
          if (!failure || failure.code !== 'ABORTED') {
            failed.push({ name, reason: reason.message, jobId: job.id });
          }
        }
        if (job.state === 'canceled') break; // 用户点了取消：后面的不再开始
      }
      app.emit('download.progress', { stage: 'done', percent: 100, saved: saved.length, failed: failed.length });
      return { dir, saved, failed, jobs };
    });

    // ---------------- 贴图链接：按图片地址直接下载（不解析文章） ----------------
    // 用户常把文章里的图 / 图床的图直接复制链接过来，一行一个。这里只认图片：
    // 返回的是网页（防盗链页、404 页）就当失败，不会存成假图。
    instance.handle('media.imageLinks', async (payload) => {
      const data = payload || {};
      const list = [];
      const seen = new Set();
      for (const raw of (Array.isArray(data.urls) ? data.urls : [])) {
        const url = String(raw || '').trim();
        if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
        seen.add(url);
        list.push(url);
      }
      if (!list.length) throw Object.assign(new Error('没有可下载的图片链接'), { code: 'BAD_URL' });

      const folder = safeName(data.folder || '贴图', '贴图');
      const parent = String(data.parent || '').trim();
      const dir = parent ? path.join(parent, folder) : path.join(app.downloadDir(), folder);
      fs.mkdirSync(dir, { recursive: true });

      const saved = [];
      const failed = [];
      const jobs = [];
      for (let i = 0; i < list.length; i++) {
        const url = list[i];
        const stem = imageFileStem(url, i);
        const job = app.jobs.create({
          title: `${stem}（${i + 1}/${list.length}）`,
          kind: 'download',
          source: 'gzh',
          meta: { url, dir }
        });
        jobs.push(job.id);
        app.emit('download.progress', {
          stage: 'download',
          index: i + 1,
          total: list.length,
          name: stem,
          percent: Math.round((i / list.length) * 100)
        });
        job.update({ text: '下载中', percent: 10 });

        let item = null;
        let failure = null;
        const attempts = imageLinkAttempts(url);
        for (let a = 0; a < attempts.length; a++) {
          try {
            item = await fetchImageItem(attempts[a].url, attempts[a].referer);
            failure = null;
            break;
          } catch (err) {
            failure = err;
            if (!isRetryableImageError(err) || a === attempts.length - 1) break;
            job.update({ text: '换个方式重试…', percent: 10 });
          }
        }

        if (item) {
          const target = uniquePath(dir, `${stem}.${item.ext || 'jpg'}`);
          const name = path.basename(target);
          try {
            fs.writeFileSync(target, item.buffer);
            job.update({ title: name, percent: 100 });
            job.done({ path: target, size: item.buffer.length, dir, url });
            saved.push({ name, path: target, size: item.buffer.length, jobId: job.id });
            continue;
          } catch (err) {
            failure = err;
          }
        }

        const reason = Object.assign(
          new Error(friendlyDownloadError(failure)),
          { code: (failure && failure.code) || 'DOWNLOAD_FAILED' }
        );
        job.fail(reason);
        failed.push({ name: stem, reason: reason.message, jobId: job.id });
      }
      app.emit('download.progress', { stage: 'done', percent: 100, saved: saved.length, failed: failed.length });
      return { dir, saved, failed, jobs };
    });

    // ---------------- 导出 Word ----------------
    instance.handle('export.docx', async (payload) => {
      const data = payload || {};
      const article = data.article || {};
      const blocks = Array.isArray(data.blocks) ? data.blocks : [];
      if (!blocks.length) throw Object.assign(new Error('没有勾选要导出的内容'), { code: 'NOTHING' });

      const images = new Map();
      const keys = new Set();
      for (const block of blocks) {
        if (block && (block.type === 'image' || block.type === 'videoCover')) keys.add(block.mediaKey || block.url);
      }
      // 界面会把 webp 之类的图片先转成 png 发过来（子进程里的 nativeImage 转不了）
      const provided = data.images && typeof data.images === 'object' ? data.images : {};
      for (const key of keys) {
        const inline = provided[key] ? String(provided[key]) : '';
        const m = inline.match(/^data:([^;,]+);base64,([\s\S]+)$/);
        if (m) {
          try {
            images.set(key, mediaOf(Buffer.from(m[2], 'base64'), m[1]));
            continue;
          } catch (e) { /* 退回自己抓 */ }
        }
        if (!key || !/^https?:\/\//i.test(key)) continue;
        try {
          let item = mediaCache.get(key);
          if (!item) {
            item = cacheSet(key, await fetchImageItem(key, article.url));
          }
          images.set(key, item);
        } catch (e) { /* 单张图片失败不影响整体导出 */ }
      }

      const buffer = buildDocx({
        title: article.title,
        account: article.account,
        author: article.author,
        publishTime: article.publishTime,
        sourceUrl: article.url,
        blocks
      }, images, { includeSource: data.includeSource !== false });

      const name = safeName(data.filename || article.title, '公众号文章') + '.docx';
      const result = data.dir
        ? saveToDir(String(data.dir), name, buffer)
        : await saveWithDialog(path.join(app.downloadDir(), name), buffer, [{ name: 'Word 文档', extensions: ['docx'] }]);
      return Object.assign({ images: images.size, bytes: buffer.length }, result);
    });

    /** 导出目标目录（界面「导出并保存」：文档和图片 / 视频放同一个文件夹） */
    instance.handle('export.target', async (payload) => {
      const folder = safeName((payload && (payload.folder || payload.title)) || '公众号文章', '公众号文章');
      const parent = String((payload && payload.parent) || '').trim();
      if (!parent) return { dir: articleDir(folder), parent: app.downloadDir() };
      const dir = path.join(parent, folder);
      fs.mkdirSync(dir, { recursive: true });
      return { dir, parent };
    });

    /** 让用户挑保存位置（文件夹选择框），选完的路径记在界面上 */
    instance.handle('export.pickDir', async (payload) => {
      const current = String((payload && payload.current) || '') || app.downloadDir();
      const res = await dialog.showOpenDialog({
        title: '选择保存位置',
        defaultPath: fs.existsSync(current) ? current : app.downloadDir(),
        buttonLabel: '保存到这里',
        properties: ['openDirectory', 'createDirectory']
      });
      if (!res || res.canceled || !res.filePaths || !res.filePaths[0]) return { canceled: true };
      return { canceled: false, dir: res.filePaths[0] };
    });

    // ---------------- 导出 PDF（页面图在界面里生成，这里只负责拼装保存） ----------------
    let pdfPages = [];
    instance.handle('pdf.reset', async () => {
      pdfPages = [];
      return { pages: 0 };
    });
    instance.handle('pdf.addPage', async (payload) => {
      const dataUrl = String((payload && payload.jpeg) || '');
      const m = dataUrl.match(/^data:image\/jpeg;base64,(.+)$/);
      if (!m) throw Object.assign(new Error('页面图像格式不对'), { code: 'BAD_PAGE' });
      const index = Number(payload.index);
      const buffer = Buffer.from(m[1], 'base64');
      if (Number.isInteger(index) && index >= 0) pdfPages[index] = buffer;
      else pdfPages.push(buffer);
      return { pages: pdfPages.filter(Boolean).length, bytes: buffer.length };
    });
    instance.handle('pdf.save', async (payload) => {
      const data = payload || {};
      const pages = pdfPages.filter(Boolean).map((jpeg) => ({ jpeg }));
      if (!pages.length) throw Object.assign(new Error('没有生成任何页面'), { code: 'NOTHING' });
      const buffer = buildPdf(pages, { title: data.title || '' });
      const name = safeName(data.filename || data.title, '公众号文章') + '.pdf';
      const result = data.dir
        ? saveToDir(String(data.dir), name, buffer)
        : await saveWithDialog(path.join(app.downloadDir(), name), buffer, [{ name: 'PDF 文件', extensions: ['pdf'] }]);
      const count = pages.length;
      pdfPages = [];
      return Object.assign({ pages: count, bytes: buffer.length }, result);
    });

    instance.onDispose(() => {
      clearCache();
      pdfPages = [];
    });
  }
});
