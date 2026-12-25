'use strict';

/**
 * 公众号「主页模板」链接（mp.weixin.qq.com/mp/homepage?__biz=…&hid=…）的解析与清洗。
 *
 * 只有这种主页有公开的文章列表接口（action=appmsg_list），不用登录也能按页读完；
 * 微信里点进公众号看到的 /mp/profile_ext「主页 / 历史消息」、以及 /mp/appmsgalbum「合集」
 * 都要求微信客户端会话，公开访问只会拿到「请在微信客户端打开链接」或 no session，所以这里只认 homepage。
 */

const HOMEPAGE_RE = /(?:https?:\/\/)?mp\.weixin\.qq\.com\/mp\/homepage\?[^\s"'<>，。；、）)】]+/i;

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(text) {
  return String(text || '')
    .replace(/&#(\d+);/g, (all, code) => {
      const value = Number(code);
      return value > 0 && value < 0x110000 ? String.fromCodePoint(value) : all;
    })
    .replace(/&#x([0-9a-f]+);/gi, (all, code) => {
      const value = parseInt(code, 16);
      return value > 0 && value < 0x110000 ? String.fromCodePoint(value) : all;
    })
    .replace(/&([a-z]+);/gi, (all, name) => {
      const value = ENTITIES[name.toLowerCase()];
      return value === undefined ? all : value;
    });
}

function stripTags(html) {
  return String(html || '').replace(/<[^>]*>/g, '');
}

function tidy(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

/**
 * 认主页链接，返回 { url, biz, hid, cid }。
 * 不是 homepage 链接返回 null；是 homepage 但缺 __biz / hid 时也返回对象，由调用方给出具体提示。
 */
function parseHomepageUrl(input) {
  const text = String(input || '').replace(/&amp;/g, '&').trim();
  const found = text.match(HOMEPAGE_RE);
  if (!found) return null;
  let raw = found[0];
  if (!/^https?:\/\//i.test(raw)) raw = 'https://' + raw;
  let u;
  try {
    u = new URL(raw);
  } catch (e) {
    return null;
  }
  if (!/^mp\.weixin\.qq\.com$/i.test(u.hostname)) return null;
  if (!/^\/mp\/homepage$/i.test(u.pathname)) return null;
  const biz = u.searchParams.get('__biz') || '';
  const hid = u.searchParams.get('hid') || '';
  const cid = u.searchParams.get('cid') || '';
  return { url: u.origin + u.pathname, biz, hid, cid };
}

function baseQuery(info) {
  const item = info || {};
  const parts = [`__biz=${encodeURIComponent(item.biz || '')}`];
  if (item.hid) parts.push(`hid=${encodeURIComponent(item.hid)}`);
  if (item.cid) parts.push(`cid=${encodeURIComponent(item.cid)}`);
  return parts.join('&');
}

/** 拼文章列表接口：action=appmsg_list 用 POST，begin/count 翻页 */
function buildListUrl(info, begin, count) {
  const start = Math.max(0, Math.floor(Number(begin) || 0));
  const size = Math.max(1, Math.min(50, Math.floor(Number(count) || 20)));
  return `https://mp.weixin.qq.com/mp/homepage?${baseQuery(info)}&begin=${start}&count=${size}&action=appmsg_list`;
}

/** 主页 HTML 地址（只用来读主页名称，列表走 buildListUrl） */
function homepagePageUrl(info) {
  return `https://mp.weixin.qq.com/mp/homepage?${baseQuery(info)}`;
}

/** 文章链接只留 mp.weixin.qq.com/s…，http 换成 https，去掉 #wechat_redirect */
function cleanArticleLink(link) {
  let url = String(link || '').replace(/&amp;/g, '&').trim();
  if (!url) return '';
  url = url.replace(/^http:\/\//i, 'https://');
  const hash = url.indexOf('#');
  if (hash >= 0) url = url.slice(0, hash);
  if (!/^https:\/\/mp\.weixin\.qq\.com\/s(?:\?|\/)/i.test(url)) return '';
  return url;
}

function cleanCoverUrl(cover) {
  const url = String(cover || '').replace(/&amp;/g, '&').trim();
  if (!/^https?:\/\//i.test(url)) return '';
  return url.replace(/^http:\/\//i, 'https://');
}

/** appmsg_list 里的一项 → 界面要的 { url, title, digest, cover, time } */
function normalizeArticleItem(item) {
  const it = item || {};
  const url = cleanArticleLink(it.link);
  if (!url) return null;
  return {
    url,
    title: tidy(decodeEntities(stripTags(it.title))) || '未命名文章',
    digest: tidy(decodeEntities(stripTags(it.digest))),
    cover: cleanCoverUrl(it.cover),
    time: Number(it.sendtime) > 0 ? Number(it.sendtime) : 0
  };
}

/** 主页页面里的名称：先看 articles_header 里的 h2，再看 <title> */
function pickHomepageTitle(html) {
  const source = String(html || '');
  const h2 = source.match(/<h2[^>]*class="[^"]*rich_media_title[^"]*"[^>]*>([\s\S]{0,300}?)<\/h2>/i);
  if (h2) {
    const title = tidy(decodeEntities(stripTags(h2[1])));
    if (title) return title;
  }
  const tag = source.match(/<title>([\s\S]{0,200}?)<\/title>/i);
  if (tag) {
    const title = tidy(decodeEntities(stripTags(tag[1])));
    if (title) return title;
  }
  return '';
}

/** base_resp.ret → 中文说明 */
function homepageFailureMessage(ret) {
  const code = Number(ret);
  if (!code) return '';
  if (code === 5) return '这个公众号没有配置「主页模板」，或链接里的 hid 不对，所以没有公开的文章列表';
  return `微信返回错误 ${ret}`;
}

module.exports = {
  parseHomepageUrl,
  buildListUrl,
  homepagePageUrl,
  cleanArticleLink,
  cleanCoverUrl,
  normalizeArticleItem,
  pickHomepageTitle,
  homepageFailureMessage,
  decodeEntities      // 导出给单元测试复用
};
