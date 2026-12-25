/**
 * 把选中的文章块排版成 A4 页面图（canvas 绘制，交给 main.js 拼成 PDF）。
 *
 * 为什么不直接打印网页：客户端给插件的窗口没有开放 printToPDF，
 * 自己排版反而更可控：固定版心、图片不超出页面、每页页脚页码。
 */

(function (root) {
  'use strict';

  const PAGE_W = 794;   // A4 @96dpi
  const PAGE_H = 1123;
  const MARGIN_TOP = 54;
  const MARGIN_BOTTOM = 54;
  const MARGIN_X = 60;
  const CONTENT_W = PAGE_W - MARGIN_X * 2;

  const BODY_SIZE = 16.5;
  const BODY_LINE = 1.9;
  const PARAGRAPH_GAP = 15;
  const IMAGE_GAP = 16;
  const HEADING_SIZE = { 1: 24, 2: 21, 3: 19, 4: 18, 5: 17, 6: 16.5 };

  function fontOf(size, bold, italic) {
    return `${italic ? 'italic ' : ''}${bold ? '600 ' : ''}${size}px "PingFang SC","Microsoft YaHei","Segoe UI",sans-serif`;
  }

  function colorOf(value) {
    const text = String(value || '').trim();
    if (!text || text === 'transparent' || text === 'rgba(0, 0, 0, 0)') return '#2b2b2b';
    return text;
  }

  const CJK = /[\u2E80-\u9FFF\uAC00-\uD7AF\u3040-\u30FF\uF900-\uFAFF]/;

  /** 中文按字断行、英文按词断行 */
  function tokenize(text) {
    const tokens = [];
    let buf = '';
    for (const ch of String(text || '')) {
      if (ch === '\n') {
        if (buf) { tokens.push(buf); buf = ''; }
        tokens.push('\n');
        continue;
      }
      if (/\s/.test(ch)) {
        if (buf) { tokens.push(buf); buf = ''; }
        tokens.push(' ');
        continue;
      }
      if (CJK.test(ch) || /[\uFF00-\uFFEF\u3000-\u303F]/.test(ch)) {
        if (buf) { tokens.push(buf); buf = ''; }
        tokens.push(ch);
        continue;
      }
      buf += ch;
    }
    if (buf) tokens.push(buf);
    return tokens;
  }

  function blockTokens(block) {
    const tokens = [];
    const runs = (block.runs && block.runs.length)
      ? block.runs
      : [{ text: block.plain || '', size: BODY_SIZE }];
    for (const run of runs) {
      const size = Number(run.size) || BODY_SIZE;
      for (const token of tokenize(run.text)) {
        tokens.push({
          text: token,
          size,
          bold: !!run.bold,
          italic: !!run.italic,
          underline: !!run.underline,
          strike: !!run.strike,
          color: run.color || ''
        });
      }
    }
    return tokens;
  }

  /** 预加载图片：url -> HTMLImageElement */
  async function loadImages(map) {
    const out = new Map();
    const jobs = [];
    for (const [key, dataUrl] of map || []) {
      if (!dataUrl) continue;
      jobs.push(new Promise((resolve) => {
        const img = new Image();
        img.onload = () => { out.set(key, img); resolve(); };
        img.onerror = () => resolve();
        img.src = dataUrl;
      }));
    }
    await Promise.all(jobs);
    return out;
  }

  function normalizeText(value) {
    return String(value || '').replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ').trim();
  }

  /**
   * @param {object} opts { article, blocks, images: Map<url, dataUrl>, scale, footer }
   * @returns {Promise<string[]>} 每页的 JPEG dataUrl
   */
  async function renderPages(opts) {
    const o = opts || {};
    const article = o.article || {};
    const blocks = (o.blocks || []).filter((b) => b && b.selected !== false);
    const scale = Math.max(1, Math.min(3, Number(o.scale) || 2));
    const images = await loadImages(o.images);

    const pages = [];
    let canvas = null;
    let ctx = null;
    let y = 0;
    let pageIndex = 0;

    function beginPage() {
      pageIndex++;
      canvas = document.createElement('canvas');
      canvas.width = Math.round(PAGE_W * scale);
      canvas.height = Math.round(PAGE_H * scale);
      ctx = canvas.getContext('2d');
      ctx.scale(scale, scale);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, PAGE_W, PAGE_H);
      ctx.textBaseline = 'top';
      y = MARGIN_TOP;
    }

    function commitPage() {
      if (!canvas) return;
      pages.push(canvas.toDataURL('image/jpeg', 0.92));
      canvas.width = 0;
      canvas.height = 0;
      canvas = null;
      ctx = null;
    }

    function ensureSpace(height) {
      if (!ctx) beginPage();
      if (y + height <= PAGE_H - MARGIN_BOTTOM) return;
      commitPage();
      beginPage();
    }

    function measure(text, token) {
      ctx.font = fontOf(token.size, token.bold, token.italic);
      return ctx.measureText(text).width;
    }

    function drawLine(tokens, x, baselineY, maxWidth) {
      let cursor = x;
      for (const token of tokens) {
        if (token.text === ' ') { cursor += measure(' ', token); continue; }
        ctx.font = fontOf(token.size, token.bold, token.italic);
        ctx.fillStyle = colorOf(token.color);
        ctx.fillText(token.text, cursor, baselineY);
        const width = ctx.measureText(token.text).width;
        if (token.underline) {
          ctx.strokeStyle = colorOf(token.color);
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(cursor, baselineY + token.size * 1.02);
          ctx.lineTo(cursor + width, baselineY + token.size * 1.02);
          ctx.stroke();
        }
        if (token.strike) {
          ctx.strokeStyle = colorOf(token.color);
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(cursor, baselineY + token.size * 0.52);
          ctx.lineTo(cursor + width, baselineY + token.size * 0.52);
          ctx.stroke();
        }
        cursor += width;
      }
      return cursor;
    }

    function lineHeightOf(tokens) {
      let size = BODY_SIZE;
      for (const token of tokens) size = Math.max(size, token.size);
      return Math.max(20, size * BODY_LINE);
    }

    /** 把 token 流断成行；每行是 token 数组 */
    function wrap(tokens, maxWidth) {
      const lines = [[]];
      let width = 0;
      for (const token of tokens) {
        if (token.text === '\n') {
          lines.push([]);
          width = 0;
          continue;
        }
        if (token.text === ' ' && width === 0) continue;
        const w = measure(token.text, token);
        if (width + w > maxWidth && lines[lines.length - 1].length) {
          lines.push([]);
          width = 0;
          if (token.text === ' ') continue;
        }
        lines[lines.length - 1].push(token);
        width += w;
      }
      return lines.filter((line, index) => line.length || index < lines.length - 1);
    }

    function drawParagraphBlock(block) {
      let tokens = blockTokens(block);
      if (!tokens.length) return;

      const quote = !!block.quote;
      const indent = quote ? 16 : 0;
      const maxWidth = CONTENT_W - indent;
      const align = block.align || '';

      if (quote) {
        // 引用块：先算总高度，再画左侧竖线
        const lines = wrap(tokens, maxWidth);
        let height = 0;
        for (const line of lines) height += lineHeightOf(line);
        ensureSpace(height + 12);
        const top = y;
        y += 6;
        for (const line of lines) {
          const lh = lineHeightOf(line);
          const size = line.reduce((s, t) => Math.max(s, t.size), BODY_SIZE);
          const pad = (lh - size * 1.35) / 2;
          let x = MARGIN_X + indent;
          if (align === 'center') {
            const lineWidth = line.reduce((s, t) => s + measure(t.text, t), 0);
            x = MARGIN_X + indent + Math.max(0, (maxWidth - lineWidth) / 2);
          }
          drawLine(line, x, y + pad, maxWidth);
          y += lh;
        }
        y += 6;
        ctx.fillStyle = '#d6dbe4';
        ctx.fillRect(MARGIN_X + 4, top, 3, Math.max(12, y - top));
        y += PARAGRAPH_GAP * 0.6;
        return;
      }

      const lines = wrap(tokens, maxWidth);
      for (const line of lines) {
        const lh = lineHeightOf(line);
        ensureSpace(lh);
        const size = line.reduce((s, t) => Math.max(s, t.size), BODY_SIZE);
        const pad = (lh - size * 1.35) / 2;
        let x = MARGIN_X;
        if (align === 'center') {
          const lineWidth = line.reduce((s, t) => s + measure(t.text, t), 0);
          x = MARGIN_X + Math.max(0, (CONTENT_W - lineWidth) / 2);
        } else if (align === 'right') {
          const lineWidth = line.reduce((s, t) => s + measure(t.text, t), 0);
          x = MARGIN_X + Math.max(0, CONTENT_W - lineWidth);
        }
        drawLine(line, x, y + pad, CONTENT_W);
        y += lh;
      }
      y += PARAGRAPH_GAP * (block.heading ? 1.1 : 0.75);
    }

    function drawImageBlock(block, caption) {
      const src = block.mediaKey || block.url || block.cover || '';
      const img = images.get(src);
      let naturalW = block.width || (img ? img.naturalWidth : 0) || CONTENT_W;
      let naturalH = block.height || (img ? img.naturalHeight : 0) || Math.round(naturalW * 0.66);
      const maxHeight = PAGE_H - MARGIN_TOP - MARGIN_BOTTOM - 40;

      let width = Math.min(CONTENT_W, naturalW);
      let height = width * (naturalH / Math.max(1, naturalW));
      if (height > maxHeight) {
        height = maxHeight;
        width = height * (naturalW / Math.max(1, naturalH));
      }
      const captionHeight = caption ? 26 : 0;
      if (y + height + captionHeight > PAGE_H - MARGIN_BOTTOM && height + captionHeight <= PAGE_H - MARGIN_TOP - MARGIN_BOTTOM) {
        commitPage();
        beginPage();
      } else if (!ctx) {
        beginPage();
      }
      y += IMAGE_GAP * 0.4;
      const x = MARGIN_X + (CONTENT_W - width) / 2;
      if (img) {
        ctx.drawImage(img, x, y, width, height);
      } else {
        ctx.fillStyle = '#f1f3f7';
        ctx.fillRect(x, y, width, height);
        ctx.fillStyle = '#9aa3b2';
        ctx.font = fontOf(13, false, false);
        ctx.fillText('图片加载失败', x + 12, y + 12);
      }
      y += height;

      if (caption) {
        ctx.fillStyle = '#8a8f99';
        ctx.font = fontOf(12.5, false, false);
        const text = caption.length > 60 ? caption.slice(0, 60) + '…' : caption;
        const width2 = Math.min(CONTENT_W, ctx.measureText(text).width);
        ctx.fillText(text, MARGIN_X + (CONTENT_W - width2) / 2, y + 8);
        y += captionHeight;
      }
      y += IMAGE_GAP;
    }

    function drawDivider() {
      ensureSpace(30);
      ctx.strokeStyle = '#e2e6ee';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(MARGIN_X, y + 10);
      ctx.lineTo(PAGE_W - MARGIN_X, y + 10);
      ctx.stroke();
      y += 22;
    }

    function drawHeader() {
      beginPage();
      const title = normalizeText(article.title) || '未命名文章';
      ctx.fillStyle = '#151a23';
      ctx.font = fontOf(27, true, false);
      const titleLines = wrapTitle(title, CONTENT_W, ctx, 27);
      for (const line of titleLines) {
        ctx.fillText(line, MARGIN_X, y);
        y += 38;
      }
      y += 2;

      const meta = [article.account, article.author, article.publishTime].filter(Boolean).join(' · ');
      if (meta) {
        ctx.fillStyle = '#8a8f99';
        ctx.font = fontOf(12.5, false, false);
        ctx.fillText(meta, MARGIN_X, y);
        y += 20;
      }
      y += 8;
      ctx.strokeStyle = '#e6e9f0';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(MARGIN_X, y);
      ctx.lineTo(PAGE_W - MARGIN_X, y);
      ctx.stroke();
      y += 22;
    }

    /** 标题按宽度折行（用 canvas 字号固定 27px） */
    function wrapTitle(text, maxWidth, context, size) {
      context.font = fontOf(size, true, false);
      const lines = [];
      let line = '';
      for (const ch of text) {
        const next = line + ch;
        if (context.measureText(next).width > maxWidth && line) {
          lines.push(line);
          line = ch;
        } else {
          line = next;
        }
      }
      if (line) lines.push(line);
      return lines.slice(0, 5);
    }

    drawHeader();

    for (const block of blocks) {
      if (block.type === 'text') drawParagraphBlock(block);
      else if (block.type === 'image') drawImageBlock(block, '');
      else if (block.type === 'videoCover') drawImageBlock(block, block.caption ? `▶ ${block.caption}` : '▶ 视频');
      else if (block.type === 'video') {
        const caption = `▶ 视频：${block.title || '未命名视频'}`;
        ctx.fillStyle = '#4f46e5';
        ctx.font = fontOf(13, false, false);
        ensureSpace(30);
        ctx.fillText(caption.length > 56 ? caption.slice(0, 56) + '…' : caption, MARGIN_X, y + 6);
        y += 26;
      } else if (block.type === 'link') {
        const text = `链接：${block.title || block.url || ''}`;
        ctx.fillStyle = '#4f46e5';
        ctx.font = fontOf(13, false, false);
        ensureSpace(30);
        ctx.fillText(text.length > 70 ? text.slice(0, 70) + '…' : text, MARGIN_X, y + 6);
        y += 26;
      } else if (block.type === 'divider') {
        drawDivider();
      }
    }

    // 文末原文链接
    if (article.url && o.includeSource !== false) {
      ctx.fillStyle = '#8a8f99';
      ctx.font = fontOf(11, false, false);
      ensureSpace(40);
      y += 10;
      const text = `原文链接：${article.url}`;
      ctx.fillText(text.length > 90 ? text.slice(0, 90) + '…' : text, MARGIN_X, y);
      y += 18;
    }

    if (!ctx) beginPage();
    commitPage();

    // 页脚：页码 + 来源
    const total = pages.length;
    const footers = [];
    for (let index = 0; index < pages.length; index++) {
      const c = document.createElement('canvas');
      c.width = Math.round(PAGE_W * scale);
      c.height = Math.round(PAGE_H * scale);
      const g = c.getContext('2d');
      g.drawImage(await loadImage(pages[index]), 0, 0, c.width, c.height);
      g.scale(scale, scale);
      g.fillStyle = '#a3a9b5';
      g.font = fontOf(10, false, false);
      g.textBaseline = 'top';
      const label = `第 ${index + 1} / ${total} 页`;
      const width = g.measureText(label).width;
      g.fillText(label, (PAGE_W - width) / 2, PAGE_H - 36);
      if (article.account) {
        g.fillText(article.account, MARGIN_X, PAGE_H - 36);
      }
      const result = c.toDataURL('image/jpeg', 0.92);
      c.width = 0;
      c.height = 0;
      footers.push(result);
    }

    return footers;
  }

  function loadImage(dataUrl) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => resolve(img);
      img.src = dataUrl;
    });
  }

  root.GzhRender = { renderPages, PAGE_W, PAGE_H };
})(window);
