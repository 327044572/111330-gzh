(async () => {
  'use strict';

  const info = await Kit.init();
  const $ = (id) => document.getElementById(id);

  const state = {
    article: null,
    selected: new Set(),
    media: new Map(),          // url -> { dataUrl, ext, width, height }
    pending: new Map(),        // url -> Promise
    videoInfo: new Map(),      // blockId -> 解析结果
    savedPath: '',
    saveParent: '',            // 用户选的保存位置（空 = 默认下载目录）
    dlRows: [],                // 下载管理：进行中 + 历史
    homeTitle: '',             // 主页名称（/mp/homepage 链接读到的主页标题）
    homeSeen: new Set(),       // 主页文章去重
    working: false
  };

  const blocksEl = $('blocks');
  const resultEl = $('result');

  // ---------------- 小工具 ----------------

  function setProgress(text, percent) {
    const box = $('progress');
    box.classList.remove('kit-hidden');
    $('progress-text').textContent = text || '';
    $('progress-bar').style.width = Math.max(0, Math.min(100, Number(percent) || 0)) + '%';
  }

  function hideProgress() {
    $('progress').classList.add('kit-hidden');
    $('progress-bar').style.width = '0%';
  }

  function safeFileName(value, fallback) {
    return String(value || fallback || '公众号文章')
      .replace(/[\\/:*?"<>|\r\n\t]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80) || '公众号文章';
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function create(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined && text !== null) el.textContent = String(text);
    return el;
  }

  function showSaveResult(message, filePath) {
    const box = $('save-result');
    box.classList.remove('kit-hidden');
    $('save-text').textContent = message;
    state.savedPath = filePath || '';
    $('open-saved').disabled = !filePath;
    $('reveal-saved').disabled = !filePath;
  }

  function selectableBlocks() {
    return state.article ? state.article.blocks.filter((b) => state.selected.has(b.id)) : [];
  }

  function updateSelectionCount() {
    const list = selectableBlocks();
    const text = list.filter((b) => b.type === 'text').length;
    const image = list.filter((b) => b.type === 'image').length;
    const video = list.filter((b) => b.type === 'video').length;
    $('selected-count').textContent = list.length
      ? `已选 ${list.length} 项（文字 ${text} · 图片 ${image} · 视频 ${video}）`
      : '还没有勾选内容';
  }

  function setSelected(blockId, on) {
    if (on) state.selected.add(blockId);
    else state.selected.delete(blockId);
    const row = blocksEl.querySelector(`[data-id="${blockId}"]`);
    if (row) row.classList.toggle('is-off', !on);
    updateSelectionCount();
  }

  // ---------------- 图片 / 视频 ----------------

  function getMedia(url) {
    if (!url) return Promise.resolve(null);
    if (state.media.has(url)) return Promise.resolve(state.media.get(url));
    if (state.pending.has(url)) return state.pending.get(url);
    const referer = state.article ? state.article.url : '';
    const job = Kit.invoke('media.image', { url, referer })
      .then((data) => {
        state.pending.delete(url);
        state.media.set(url, data);
        return data;
      })
      .catch((err) => {
        state.pending.delete(url);
        throw err;
      });
    state.pending.set(url, job);
    return job;
  }

  // 缩略图排队加载，避免一次并发十几张
  const thumbQueue = [];
  let thumbActive = 0;
  function queueThumb(url, imgEl) {
    thumbQueue.push({ url, imgEl });
    pumpThumbs();
  }
  function pumpThumbs() {
    while (thumbActive < 3 && thumbQueue.length) {
      const job = thumbQueue.shift();
      thumbActive++;
      getMedia(job.url)
        .then((data) => {
          if (data && job.imgEl.isConnected) job.imgEl.src = data.dataUrl;
        })
        .catch(() => { /* 缩略图失败就留占位 */ })
        .finally(() => {
          thumbActive--;
          pumpThumbs();
        });
    }
  }

  async function resolveVideo(block) {
    if (state.videoInfo.has(block.id)) return state.videoInfo.get(block.id);
    const info2 = await Kit.invoke('media.video', { video: block, article: state.article || {} });
    state.videoInfo.set(block.id, info2 || { ok: false, message: '视频解析失败' });
    return state.videoInfo.get(block.id);
  }

  /** 腾讯视频没封面时会给一张 120×120 的「暂时无法查看」占位图，别拿它当封面 */
  function usableCover(media) {
    if (!media) return false;
    const w = Number(media.width) || 0;
    const h = Number(media.height) || 0;
    if (!w || !h) return true;
    return w >= 200 && h >= 100;
  }

  function videoOpenUrl(block) {
    if (block.platform === 'tencent' && block.vid) return `https://v.qq.com/x/page/${block.vid}.html`;
    if (block.platform === 'wx') return (state.article && state.article.url) || '';
    if (block.iframeSrc && /^https?:/i.test(block.iframeSrc)) return block.iframeSrc.replace(/&amp;/g, '&');
    return (state.article && state.article.url) || '';
  }

  // ---------------- 渲染文章 ----------------

  function renderArticle() {
    const article = state.article;
    resultEl.classList.remove('kit-hidden');
    $('save-result').classList.add('kit-hidden');

    $('title').textContent = article.title || '未命名文章';
    const metaBits = [article.account, article.author, article.publishTime].filter(Boolean);
    $('meta').textContent = metaBits.join(' · ') || '（没有读到公众号 / 作者 / 时间）';
    $('count-text').textContent = article.stats.text;
    $('count-image').textContent = article.stats.images;
    $('count-video').textContent = article.stats.videos;
    $('bytes').textContent = article.bytes ? `页面 ${Kit.formatBytes(article.bytes)}` : '';
    $('filename').value = article.title || '公众号文章';
    updateSaveDirUI();

    const coverBox = $('cover-box');
    coverBox.textContent = '';
    const coverUrl = article.cover;
    if (coverUrl) {
      const img = create('img');
      img.alt = '';
      coverBox.append(img);
      queueThumb(coverUrl, img);
    } else {
      coverBox.append(create('span', 'kit-muted', '无封面'));
    }

    blocksEl.textContent = '';
    for (const block of article.blocks) {
      blocksEl.append(buildBlockRow(block));
    }

    updateSelectionCount();
    $('footer-tip').textContent = '勾选要保留的文字、图片、视频，点「导出并保存」一次搞定';
  }

  function buildBlockRow(block) {
    const row = create('div', 'gzh-block' + (state.selected.has(block.id) ? '' : ' is-off'));
    row.dataset.id = block.id;

    const checkWrap = create('label', 'gzh-block-check');
    const check = create('input');
    check.type = 'checkbox';
    check.checked = state.selected.has(block.id);
    check.addEventListener('change', () => setSelected(block.id, check.checked));
    checkWrap.append(check);

    const main = create('div', 'gzh-block-main');
    main.append(buildBlockHead(block));
    main.append(buildBlockBody(block));

    row.append(checkWrap, main);
    row.addEventListener('click', (event) => {
      if (event.target.closest('button') || event.target.closest('.gzh-block-check')) return;
      check.checked = !check.checked;
      setSelected(block.id, check.checked);
    });
    return row;
  }

  function typeTag(block) {
    if (block.type === 'text') return { label: block.heading ? `标题 H${block.heading}` : block.quote ? '引用' : '文字', cls: '' };
    if (block.type === 'image') return { label: '图片', cls: 'image' };
    if (block.type === 'video') return { label: block.platform === 'tencent' ? '腾讯视频' : '视频', cls: 'video' };
    if (block.type === 'link') return { label: '链接', cls: 'link' };
    return { label: '分隔线', cls: '' };
  }

  function buildBlockHead(block) {
    const head = create('div', 'gzh-block-head');
    const tag = typeTag(block);
    head.append(create('span', 'gzh-tag ' + tag.cls, tag.label));
    if (block.type === 'text') {
      head.append(create('span', null, `${block.plain.length} 字`));
    }
    return head;
  }

  function buildBlockBody(block) {
    if (block.type === 'text') {
      const p = create('div', 'gzh-text' + (block.quote ? ' is-quote' : ''));
      for (const run of block.runs || []) {
        const span = create('span', null, run.text);
        if (run.bold) span.style.fontWeight = '700';
        if (run.italic) span.style.fontStyle = 'italic';
        if (run.underline) span.style.textDecoration = 'underline';
        if (run.strike) span.style.textDecoration = 'line-through';
        if (run.color && run.color !== 'transparent') span.style.color = run.color;
        if (run.heading || (block.heading && run.size)) span.style.fontSize = Math.min(20, Math.max(13.5, Number(run.size) * 0.86)) + 'px';
        p.append(span);
      }
      return p;
    }

    if (block.type === 'image') {
      const wrap = create('div', 'gzh-thumb-row');
      const thumb = create('div', 'gzh-thumb');
      const img = create('img');
      img.alt = block.alt || '';
      thumb.append(img);
      const meta = create('div', 'gzh-thumb-meta');
      const name = create('div', 'name', block.alt || '文章图片');
      const size = create('div', 'tip', block.width && block.height
        ? `${block.width}×${block.height}`
        : '正在读取尺寸…');
      meta.append(name, size);
      wrap.append(thumb, meta);
      queueThumb(block.url, img);
      if (block.width && block.height) {
        size.textContent = `${block.width}×${block.height}`;
      } else {
        getMedia(block.url).then((data) => {
          if (data && data.width) size.textContent = `${data.width}×${data.height} · ${data.ext.toUpperCase()}`;
        }).catch(() => { size.textContent = '图片读取失败'; });
      }
      return wrap;
    }

    if (block.type === 'video') {
      const wrap = create('div', 'gzh-thumb-row');
      const thumb = create('div', 'gzh-thumb video');
      // 腾讯 / 公众号经常不给封面（只给 120×120 的占位图），直接在缩略图里用 <video> 显示第一帧
      const vid = create('video');
      vid.muted = true;
      vid.playsInline = true;
      vid.preload = 'metadata';
      vid.setAttribute('muted', '');
      vid.setAttribute('playsinline', '');
      thumb.append(vid);
      const meta = create('div', 'gzh-thumb-meta');
      const name = create('div', 'name', block.title || '文章视频');
      const tip = create('div', 'tip', block.platform === 'tencent' ? '腾讯视频 · 点「解析地址」获取清晰度' : '公众号视频');
      meta.append(name, tip);

      const infoText = (data) => [data.platform === 'tencent' ? '腾讯视频' : '公众号视频',
        data.height ? `${data.height}P` : '',
        data.duration ? Kit.formatDuration(data.duration) : '',
        data.size ? Kit.formatBytes(data.size) : ''].filter(Boolean).join(' · ');

      const applyCover = (coverUrl) => {
        if (!coverUrl) return;
        getMedia(coverUrl).then((media) => {
          if (media && usableCover(media) && thumb.isConnected && media.dataUrl) vid.poster = media.dataUrl;
        }).catch(() => {});
      };
      const applyVideo = (data) => {
        if (!data || !data.ok || !data.url) return;
        tip.textContent = infoText(data) || tip.textContent;
        if (data.title && (!block.title || block.title.length < 4)) name.textContent = data.title;
        if (data.cover) {
          block.cover = data.cover;
          applyCover(data.cover);
        }
        vid.addEventListener('loadedmetadata', () => {
          // 停在第一帧：拖到 0.1 秒，Chromium 会解出这一帧画出来
          try { vid.currentTime = Math.min(0.1, (vid.duration || 1) / 10); } catch (e) { /* ignore */ }
        }, { once: true });
        vid.src = data.url;
      };

      const actions = create('div', 'gzh-video-actions');
      const resolveBtn = create('button', 'kit-btn sm ghost', '解析地址');
      resolveBtn.type = 'button';
      resolveBtn.addEventListener('click', async () => {
        resolveBtn.disabled = true;
        resolveBtn.textContent = '解析中…';
        try {
          const data = await resolveVideo(block);
          if (data && data.ok) {
            applyVideo(data);
            Kit.toast('视频地址已解析，可以下载了', 'success');
          } else {
            tip.textContent = (data && data.message) || '解析失败，可以打开原视频观看';
          }
        } catch (err) {
          Kit.handleError(err);
        } finally {
          resolveBtn.disabled = false;
          resolveBtn.textContent = '解析地址';
        }
      });
      actions.append(resolveBtn);

      const openBtn = create('button', 'kit-btn sm ghost', '打开原视频');
      openBtn.type = 'button';
      openBtn.addEventListener('click', () => {
        const url = videoOpenUrl(block);
        if (!url) return Kit.toast('没有可打开的地址', 'danger');
        Kit.invoke('media.openExternal', { url }).catch(Kit.handleError);
      });
      actions.append(openBtn);
      meta.append(actions);

      wrap.append(thumb, meta);
      if (block.cover) applyCover(block.cover);
      // 文章里没给封面：顺手解析一次，首帧直接显示出来（解析结果会缓存，「解析地址」按钮直接复用）
      resolveVideo(block).then(applyVideo).catch(() => { /* 解不出来就留黑底占位 */ });
      return wrap;
    }

    if (block.type === 'link') {
      const p = create('div', 'gzh-text', block.note || block.title || block.url || '');
      return p;
    }

    return create('div', 'gzh-text', '——— 分隔线 ———');
  }

  // ---------------- 解析文章 ----------------

  async function runParse(rawInput) {
    const text = String(rawInput || $('url').value || '').trim();
    if (!text) {
      Kit.toast('先粘贴公众号文章链接', 'danger');
      return;
    }
    if (state.working) return;
    const many = GzhParse.extractUrls(text);
    // 公众号主页（主页模板链接）：先读文章列表，勾选后再批量下载
    const homeLinks = many.filter((url) => GzhParse.isHomepageUrl(url));
    if (homeLinks.length) {
      await runHomepage(homeLinks, many.filter((url) => !GzhParse.isHomepageUrl(url)));
      return;
    }
    // 微信里的「公众号主页 / 历史消息」和「合集」需要微信登录，插件读不了，直接说明
    if (many.some((url) => GzhParse.isUnreadableWechatPage(url))) {
      showHomeError('这个链接是微信里的「公众号主页 / 历史消息」或「合集」，需要微信客户端登录才能读，插件读不到文章列表。'
        + '批量下载请改用「主页模板」链接（mp.weixin.qq.com/mp/homepage?__biz=…&hid=…），或者一行一个粘文章链接。');
      return;
    }
    // 图片直链（贴图链接）：不解析文章，直接按地址下载原图
    const images = GzhParse.extractImageUrls(text);
    if (images.length) {
      if (many.length) {
        Kit.toast('文章链接和贴图链接请分两次粘：这次先处理文章链接', 'info');
      } else {
        await runImageLinks(images);
        return;
      }
    }
    // 多行 / 多个链接：直接走批量下载（每篇一个文件夹）
    if (many.length > 1) {
      await runBatch(many);
      return;
    }
    const raw = many[0] || text;
    state.working = true;
    $('parse').disabled = true;
    setProgress('正在抓取文章页面…', 12);
    try {
      const fetched = await Kit.invoke('article.fetch', { url: raw });
      setProgress('正在解析正文、图片和视频…', 55);
      const article = GzhParse.parseArticle(fetched.html, fetched.url);
      if (!article.ok) throw new Error(article.message || '解析失败');
      article.bytes = fetched.bytes;
      state.article = article;
      state.selected = new Set(article.blocks.map((b) => b.id));
      state.media.clear();
      state.pending.clear();
      state.videoInfo.clear();
      thumbQueue.length = 0;
      renderArticle();
      setProgress('解析完成', 100);
      setTimeout(hideProgress, 500);
    } catch (err) {
      hideProgress();
      Kit.handleError(err);
    } finally {
      state.working = false;
      $('parse').disabled = false;
    }
  }

  // ---------------- 导出 ----------------

  async function buildExportBlocks(blocks, needImageData) {
    const out = [];
    const images = new Map();
    let imageFailed = 0;

    for (const block of blocks) {
      if (!block) continue;
      if (block.type === 'image') {
        out.push(block);
        if (needImageData) {
          try {
            const data = await getMedia(block.url);
            if (data && data.dataUrl) images.set(block.url, data.dataUrl);
            else imageFailed++;
          } catch (e) { imageFailed++; }
        }
      } else if (block.type === 'video') {
        const data = await resolveVideo(block);
        const title = (data && data.title) || block.title || '文章视频';
        const cover = (data && data.cover) || block.cover || '';
        if (cover) {
          let media = null;
          try {
            media = await getMedia(cover);
          } catch (e) { media = null; }
          if (media && media.dataUrl && usableCover(media)) {
            if (needImageData) images.set(cover, media.dataUrl);
            out.push({ type: 'videoCover', mediaKey: cover, url: cover, caption: title });
            // PDF 里封面下面已经带标题，不再重复一行；Word 里留一行说明视频位置
            if (needImageData) continue;
          }
        }
        out.push({ type: 'video', title, downloaded: false });
      } else {
        out.push(block);
      }
    }
    return { blocks: out, images, imageFailed };
  }

  async function exportPdf(blocks, filename, dir) {
    setProgress('正在准备图片…', 12);
    const prepared = await buildExportBlocks(blocks, true);
    if (!prepared.blocks.length) throw new Error('没有可导出的内容');

    setProgress('正在排版（A4 页面）…', 25);
    const pages = await GzhRender.renderPages({
      article: state.article,
      blocks: prepared.blocks,
      images: prepared.images,
      scale: 2,
      includeSource: $('include-source').checked
    });

    await Kit.invoke('pdf.reset');
    for (let i = 0; i < pages.length; i++) {
      setProgress(`正在写入 PDF（${i + 1}/${pages.length} 页）…`, 25 + Math.round(((i + 1) / pages.length) * 25));
      await Kit.invoke('pdf.addPage', { jpeg: pages[i], index: i });
    }

    const result = await Kit.invoke('pdf.save', { filename, title: state.article.title, dir });
    if (!result || result.canceled) return null;
    return { kind: 'pdf', pages: pages.length, imageFailed: prepared.imageFailed, path: result.path, bytes: result.bytes };
  }

  /** Word 认不出 webp / avif：用界面里的 canvas 转成 png 再交给主进程 */
  async function toPngDataUrl(dataUrl) {
    if (!/^data:image\/(webp|avif)/i.test(dataUrl)) return dataUrl;
    const img = new Image();
    await new Promise((resolve) => {
      img.onload = resolve;
      img.onerror = resolve;
      img.src = dataUrl;
    });
    if (!img.naturalWidth || !img.naturalHeight) return dataUrl;
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) return dataUrl;
    ctx.drawImage(img, 0, 0);
    return canvas.toDataURL('image/png');
  }

  async function exportDocx(blocks, filename, dir) {
    setProgress('正在准备图片，生成 Word…', 15);
    const prepared = await buildExportBlocks(blocks, true);
    if (!prepared.blocks.length) throw new Error('没有可导出的内容');
    // Map 过不了 IPC，转成普通对象；顺手把 webp 转 png
    const images = {};
    for (const [key, dataUrl] of prepared.images) {
      try {
        images[key] = await toPngDataUrl(dataUrl);
      } catch (e) {
        images[key] = dataUrl;
      }
    }
    const result = await Kit.invoke('export.docx', {
      article: state.article,
      blocks: prepared.blocks,
      filename,
      images,
      dir,
      includeSource: $('include-source').checked
    });
    if (!result || result.canceled) return null;
    return { kind: 'docx', images: result.images || 0, imageFailed: prepared.imageFailed, path: result.path, bytes: result.bytes };
  }

  /** 勾选的图片 / 视频整理成下载项（和文档放同一个文件夹） */
  async function collectMediaItems(blocks) {
    const items = [];
    const problems = [];
    let imageIndex = 0;
    let videoIndex = 0;
    for (const block of blocks) {
      if (block.type === 'image') {
        imageIndex++;
        let ext = 'jpg';
        const cached = state.media.get(block.url);
        if (cached && cached.ext) ext = cached.ext;
        else {
          try {
            const data = await getMedia(block.url);
            if (data && data.ext) ext = data.ext;
          } catch (e) { /* 用默认扩展名 */ }
        }
        items.push({ url: block.url, filename: `图片${pad2(imageIndex)}.${ext}` });
      } else if (block.type === 'video') {
        videoIndex++;
        setProgress('正在解析视频地址…', 60);
        const data = await resolveVideo(block);
        if (data && data.ok && data.url) {
          const fallback = `视频${pad2(videoIndex)}`;
          const rawTitle = String(data.title || block.title || '').trim();
          const name = (rawTitle ? safeFileName(rawTitle, fallback) : fallback) + '.mp4';
          items.push({ url: data.url, filename: name });
        } else {
          problems.push((data && data.message) || '视频地址解析失败');
        }
      }
    }
    return { items, problems };
  }

  async function runExport() {
    if (!state.article) return;
    if (state.working) return;
    const blocks = selectableBlocks();
    if (!blocks.length) {
      Kit.toast('先勾选要保存的文字、图片或视频', 'danger');
      return;
    }
    const format = $('format').value;
    const folder = safeFileName($('filename').value, state.article.title);
    state.working = true;
    $('export').disabled = true;
    $('save-result').classList.add('kit-hidden');
    try {
      setProgress('准备保存…', 4);
      const target = await Kit.invoke('export.target', { folder, parent: state.saveParent });
      const dir = (target && target.dir) || '';
      state.savedDir = dir;

      // 1) 文档：文字 + 图片（视频放封面和标题）
      const doc = format === 'docx'
        ? await exportDocx(blocks, folder, dir)
        : await exportPdf(blocks, folder, dir);
      if (!doc) {
        showSaveResult('已取消保存');
        Kit.toast('已取消保存', 'info');
        return;
      }

      // 2) 勾选的图片原图、视频原文件，存进同一个文件夹
      const collected = await collectMediaItems(blocks);
      let media = null;
      if (collected.items.length) {
        setProgress('正在下载图片 / 视频…', 55);
        media = await Kit.invoke('media.download', {
          items: collected.items,
          folder,
          dir: dir || '',
          referer: state.article.url,
          article: state.article
        });
      }

      const lines = [doc.kind === 'pdf'
        ? `PDF：${doc.pages} 页（${Kit.formatBytes(doc.bytes || 0)}）`
        : `Word：${doc.images} 张图片（${Kit.formatBytes(doc.bytes || 0)}）`];
      if (doc.imageFailed) lines.push(`文档里有 ${doc.imageFailed} 张图片没取到`);
      if (media) {
        const savedCount = (media.saved || []).length;
        const failedList = media.failed || [];
        if (savedCount) lines.push(`另外保存了 ${savedCount} 个图片 / 视频文件`);
        if (failedList.length) lines.push(`失败 ${failedList.length} 个：${failedList.map((f) => f.name || f.reason).slice(0, 3).join('、')}`);
        if (media.dir) state.savedDir = media.dir;
      }
      if (collected.problems.length) lines.push(collected.problems.join('；'));
      lines.push(`文件夹：${state.savedDir || dir}`);
      showSaveResult(lines.join('\n'), doc.path);
      Kit.toast(`已导出并保存到「${folder}」`, 'success');
      refreshDownloads().catch(() => {});
    } catch (err) {
      Kit.handleError(err);
    } finally {
      state.working = false;
      $('export').disabled = false;
      setTimeout(hideProgress, 900);
    }
  }

  // ---------------- 主页批量下载（/mp/homepage 主页模板链接） ----------------

  function formatDay(seconds) {
    const value = Number(seconds) || 0;
    if (!value) return '';
    const date = new Date(value * 1000);
    if (Number.isNaN(date.getTime())) return '';
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  }

  function homeRows() {
    return Array.from(document.querySelectorAll('#home-list .gzh-home-row'));
  }

  function homeRowChecked(row) {
    const box = row.querySelector('input[type="checkbox"]');
    return !!(box && box.checked);
  }

  function collectHomeLinks() {
    return homeRows().filter(homeRowChecked).map((row) => row.dataset.url).filter(Boolean);
  }

  function updateHomeSummary() {
    const rows = homeRows();
    const picked = rows.filter(homeRowChecked).length;
    const name = state.homeTitle ? `「${state.homeTitle}」` : '';
    $('home-summary').textContent = rows.length ? `${name}共 ${rows.length} 篇，已选 ${picked} 篇` : '还没有读到文章';
    const start = $('home-start');
    start.textContent = `下载选中的 ${picked} 篇`;
    start.disabled = !picked || state.working;
    $('home-all').disabled = !rows.length || state.working;
    $('home-none').disabled = !rows.length || state.working;
  }

  function addHomeRow(item) {
    const url = String((item && item.url) || '');
    if (!url || state.homeSeen.has(url)) return false;
    state.homeSeen.add(url);
    const row = create('label', 'gzh-home-row');
    row.dataset.url = url;
    const check = create('input');
    check.type = 'checkbox';
    check.checked = item.checked !== false;
    check.addEventListener('change', updateHomeSummary);
    const title = create('span', 'gzh-home-title', item.title || url);
    title.title = item.title || url;
    row.append(check, title);
    const day = formatDay(item.time);
    if (day) row.append(create('span', 'gzh-home-time kit-muted', day));
    $('home-list').append(row);
    return true;
  }

  /** 主页读失败 / 链接不支持：在面板里说清楚，别只弹一个一闪而过的提示 */
  function showHomeError(message) {
    $('home').classList.remove('kit-hidden');
    const list = $('home-list');
    list.textContent = '';
    list.append(create('div', 'gzh-home-error', message));
    state.homeTitle = '';
    state.homeSeen = new Set();
    $('home-summary').textContent = '没有读到文章';
    $('home-start').textContent = '下载选中的 0 篇';
    $('home-start').disabled = true;
    $('home-all').disabled = true;
    $('home-none').disabled = true;
    $('footer-tip').textContent = '主页链接读不了时，请改用文章链接（一行一个）批量下载';
  }

  /**
   * 读主页文章列表：main.js 每次返回 20 篇（begin 翻页），这里逐页拉完再让用户勾选。
   * 只支持 /mp/homepage?__biz=…&hid=… 这种主页模板链接，其它主页链接读不到。
   */
  async function runHomepage(homeLinks, articleLinks) {
    if (state.working) return;
    state.working = true;
    $('parse').disabled = true;
    $('home').classList.remove('kit-hidden');
    $('home-list').textContent = '';
    state.homeTitle = '';
    state.homeSeen = new Set();
    for (const link of articleLinks || []) addHomeRow({ url: link, title: link });
    updateHomeSummary();

    let loaded = 0;
    try {
      for (let h = 0; h < homeLinks.length; h++) {
        let begin = 0;
        let page = 0;
        while (page < 50) {
          const label = homeLinks.length > 1 ? ` ${h + 1}/${homeLinks.length}` : '';
          setProgress(`正在读取主页${label} 第 ${page + 1} 页…`, Math.min(92, 8 + page * 10));
          const data = await Kit.invoke('homepage.page', { url: homeLinks[h], begin });
          if (data && data.title && !state.homeTitle) state.homeTitle = data.title;
          let added = 0;
          for (const item of (data && data.list) || []) {
            if (addHomeRow(item)) { added++; loaded++; }
          }
          page++;
          begin = Number(data && data.next) || (begin + 20);
          updateHomeSummary();
          if (!data || !data.hasMore || !added) break;
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
      }
      setProgress(`已读到 ${loaded} 篇文章`, 100);
      setTimeout(hideProgress, 700);
      if (!loaded) {
        showHomeError('这个主页里没有读到文章：可能链接里的 hid 不对，或者这个公众号没有公开的文章列表。');
        return;
      }
      $('footer-tip').textContent = '勾选要下载的文章，点「下载选中的」；每篇自己一个文件夹';
      Kit.toast(`读到 ${loaded} 篇文章，勾选后点「下载选中的」`, 'success');
    } catch (err) {
      hideProgress();
      showHomeError(String((err && err.message) || err || '主页读取失败'));
    } finally {
      state.working = false;
      $('parse').disabled = false;
      updateHomeSummary();
    }
  }

  // ---------------- 批量下载（一行一个链接） ----------------

  function linksInInput() {
    return GzhParse.extractUrls($('url').value || '');
  }

  function autoGrowInput() {
    const el = $('url');
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 132) + 'px';
  }

  function syncParseButton() {
    const links = linksInInput();
    const homes = links.filter((url) => GzhParse.isHomepageUrl(url));
    const images = GzhParse.extractImageUrls($('url').value || '');
    if (homes.length) {
      $('parse').textContent = links.length > 1 ? `读取主页文章（${links.length} 个链接）` : '读取主页文章';
    } else if (!links.length && images.length) {
      $('parse').textContent = `下载贴图（${images.length} 张）`;
    } else {
      $('parse').textContent = links.length > 1 ? `批量下载（${links.length} 篇）` : '解析文章';
    }
    autoGrowInput();
  }

  function batchRowEls(index) {
    return document.querySelector(`#batch-list .gzh-batch-row[data-index="${index}"]`);
  }

  function renderBatch(links, format) {
    const box = $('batch');
    box.classList.remove('kit-hidden');
    const list = $('batch-list');
    list.textContent = '';
    $('batch-summary').textContent = `共 ${links.length} 篇`;
    if ($('batch-format')) $('batch-format').value = format;
    links.forEach((link, index) => {
      const row = create('div', 'gzh-batch-row');
      row.dataset.index = String(index);

      const no = create('span', 'gzh-batch-no', String(index + 1));
      const main = create('div', 'gzh-batch-main');
      const name = create('div', 'gzh-batch-title', link);
      const status = create('div', 'gzh-batch-status kit-muted', '排队中');
      main.append(name, status);
      const action = create('div', 'gzh-batch-action');

      row.append(no, main, action);
      list.append(row);
    });
  }

  function setBatchRow(index, patch) {
    const row = batchRowEls(index);
    if (!row) return;
    if (patch.title) row.querySelector('.gzh-batch-title').textContent = patch.title;
    const status = row.querySelector('.gzh-batch-status');
    if (patch.status) status.textContent = patch.status;
    status.classList.toggle('is-bad', patch.state === 'bad');
    status.classList.toggle('is-ok', patch.state === 'ok');
    const action = row.querySelector('.gzh-batch-action');
    if (patch.dir) {
      action.textContent = '';
      const btn = create('button', 'kit-btn sm ghost', '打开文件夹');
      btn.type = 'button';
      btn.addEventListener('click', () => {
        Kit.invoke('kit:open.path', { path: patch.dir }).catch(Kit.handleError);
      });
      action.append(btn);
    }
  }

  /** 逐篇：解析 → 导出文档 → 下载图片 / 视频，每篇一个文件夹 */
  async function runBatch(links, options) {
    if (state.working) return;
    if (!Array.isArray(links) || !links.length) {
      Kit.toast('先粘贴公众号文章链接，一行一个', 'danger');
      return;
    }
    const format = (options && options.format)
      || ($('batch-format') && $('batch-format').value)
      || $('format').value
      || 'pdf';
    state.working = true;
    $('parse').disabled = true;
    $('batch-start').disabled = true;
    $('batch-start').textContent = '下载中…';
    $('home-start').disabled = true;
    renderBatch(links, format);

    let okCount = 0;
    try {
      for (let i = 0; i < links.length; i++) {
        const base = Math.round((i / links.length) * 100);
        setBatchRow(i, { status: '正在解析…' });
        setProgress(`批量下载 ${i + 1}/${links.length}：正在解析…`, base + 2);
        try {
          const fetched = await Kit.invoke('article.fetch', { url: links[i] });
          const article = GzhParse.parseArticle(fetched.html, fetched.url);
          if (!article.ok) throw new Error(article.message || '解析失败');
          article.bytes = fetched.bytes;

          state.article = article;
          state.media.clear();
          state.pending.clear();
          state.videoInfo.clear();
          thumbQueue.length = 0;
          $('filename').value = article.title || '公众号文章';
          updateSaveDirUI();

          const blocks = article.blocks.slice();
          const folder = safeFileName(article.title, '公众号文章');
          setBatchRow(i, {
            title: `${article.title}（${article.stats.text} 段文字 · ${article.stats.images} 图 · ${article.stats.videos} 视频）`,
            status: format === 'docx' ? '正在导出 Word…' : '正在导出 PDF…'
          });
          setProgress(`批量下载 ${i + 1}/${links.length}：导出文档…`, base + 8);

          const target = await Kit.invoke('export.target', { folder, parent: state.saveParent });
          const dir = (target && target.dir) || '';
          const doc = format === 'docx'
            ? await exportDocx(blocks, folder, dir)
            : await exportPdf(blocks, folder, dir);
          if (!doc) throw new Error('保存被取消');

          const collected = await collectMediaItems(blocks);
          let media = null;
          if (collected.items.length) {
            setBatchRow(i, { status: `正在下载 ${collected.items.length} 个图片 / 视频…` });
            setProgress(`批量下载 ${i + 1}/${links.length}：下载素材…`, base + 55);
            media = await Kit.invoke('media.download', {
              items: collected.items,
              folder,
              dir,
              referer: article.url,
              article
            });
          }

          const savedCount = media ? (media.saved || []).length : 0;
          const failedCount = media ? (media.failed || []).length : 0;
          const bits = [doc.kind === 'pdf' ? `PDF ${doc.pages} 页` : 'Word'];
          if (savedCount) bits.push(`${savedCount} 个素材`);
          if (failedCount) bits.push(`${failedCount} 个素材失败`);
          if (collected.problems.length) bits.push(collected.problems[0]);
          setBatchRow(i, { status: `完成：${bits.join('，')}`, state: 'ok', dir });
          okCount++;
        } catch (err) {
          const message = String((err && err.message) || err || '失败').replace(/^Error:\s*/, '');
          setBatchRow(i, { status: `失败：${message}`, state: 'bad' });
        }
        setProgress(`批量下载：已完成 ${i + 1}/${links.length}`, Math.round(((i + 1) / links.length) * 100));
        refreshDownloads().catch(() => {});
      }
      Kit.toast(`批量下载完成：成功 ${okCount}/${links.length} 篇`, okCount === links.length ? 'success' : 'info');
    } finally {
      state.working = false;
      $('parse').disabled = false;
      $('batch-start').disabled = false;
      $('batch-start').textContent = '重新批量下载';
      updateHomeSummary();
      setTimeout(hideProgress, 1200);
    }
  }

  // ---------------- 贴图链接（图片直链） ----------------

  /** 粘一堆图片地址 → 直接下载原图，存到「保存到」位置下的「贴图」文件夹 */
  async function runImageLinks(links) {
    if (state.working) return;
    if (!Array.isArray(links) || !links.length) {
      Kit.toast('先粘贴图片链接，一行一个', 'danger');
      return;
    }
    state.working = true;
    $('parse').disabled = true;
    const box = $('image-result');
    if (box) {
      box.classList.add('kit-hidden');
      box.textContent = '';
    }
    setProgress(`正在下载贴图 0/${links.length}…`, 2);
    try {
      const res = await Kit.invoke('media.imageLinks', { urls: links, parent: state.saveParent });
      const saved = (res && res.saved) || [];
      const failed = (res && res.failed) || [];
      const dir = (res && res.dir) || '';
      const bits = [`已保存 ${saved.length} 张图片`];
      if (failed.length) bits.push(`${failed.length} 张失败`);
      if (dir) bits.push(`位置：${dir}`);
      if (box) {
        box.textContent = bits.join('；');
        box.classList.remove('kit-hidden');
      }
      setProgress(`贴图下载完成：成功 ${saved.length}，失败 ${failed.length}`, 100);
      if (saved.length) {
        Kit.toast(`已下载 ${saved.length} 张图片${failed.length ? `，${failed.length} 张失败` : ''}`, failed.length ? 'info' : 'success');
      } else {
        Kit.toast(`下载失败：${(failed[0] && failed[0].reason) || '没有拿到图片'}`, 'danger');
      }
      setTimeout(hideProgress, 1000);
      await refreshDownloads();
    } catch (err) {
      hideProgress();
      Kit.handleError(err);
    } finally {
      state.working = false;
      $('parse').disabled = false;
    }
  }

  // ---------------- 下载管理 ----------------

  const DOWNLOAD_STATES = {
    queued: '排队中',
    running: '下载中',
    done: '已完成',
    error: '失败',
    canceled: '已取消'
  };

  function jobRow(job) {
    return {
      key: 'job:' + job.id,
      id: job.id,
      fromHistory: false,
      title: job.title || '未命名文件',
      state: job.state,
      percent: Number(job.percent) || 0,
      text: job.text || '',
      speed: Number(job.speed) || 0,
      received: Number(job.received) || 0,
      total: Number(job.total) || 0,
      error: job.error || '',
      path: (job.result && job.result.path) || '',
      size: Number((job.result && job.result.size) || 0) || Number(job.total) || 0,
      createdAt: job.createdAt || 0
    };
  }

  function historyRow(entry) {
    return {
      key: 'history:' + entry.id,
      id: entry.id,
      fromHistory: true,
      title: entry.title || '文件',
      state: 'done',
      percent: 100,
      text: '',
      speed: 0,
      received: 0,
      total: Number(entry.size) || 0,
      error: '',
      path: entry.path || '',
      size: Number(entry.size) || 0,
      createdAt: entry.time || 0
    };
  }

  function mergeDownloadRows(jobs, history) {
    const rows = (jobs || []).map(jobRow);
    const known = new Set(rows.map((r) => r.path).filter(Boolean));
    for (const entry of history || []) {
      if (!entry || (entry.kind && entry.kind !== 'download')) continue;
      if (entry.path && known.has(entry.path)) continue;
      rows.push(historyRow(entry));
    }
    rows.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return rows;
  }

  function stateLabel(row) {
    if (row.state === 'done') return row.total ? `已完成 · ${Kit.formatBytes(row.size || row.total)}` : '已完成';
    if (row.state === 'error') return '失败：' + (row.error || '未知原因');
    if (row.state === 'canceled') return '已取消';
    const bits = [DOWNLOAD_STATES[row.state] || row.state];
    if (row.percent) bits.push(Math.round(row.percent) + '%');
    if (row.speed) bits.push(Kit.formatBytes(row.speed) + '/s');
    if (row.total) bits.push(`${Kit.formatBytes(row.received || 0)} / ${Kit.formatBytes(row.total)}`);
    return bits.join(' · ');
  }

  function renderDownloads() {
    const list = $('dl-list');
    const rows = state.dlRows;
    list.textContent = '';
    $('dl-badge').textContent = String(rows.filter((r) => r.state === 'queued' || r.state === 'running').length || rows.length);
    $('dl-empty').classList.toggle('kit-hidden', rows.length > 0);

    for (const row of rows) {
      const item = create('div', 'gzh-dl-row is-' + row.state);

      const main = create('div', 'gzh-dl-main');
      const head = create('div', 'gzh-dl-title');
      head.append(create('span', 'name', row.title));
      const percent = row.state === 'done' ? 100 : Math.max(0, Math.min(100, row.percent));
      if (row.state === 'queued' || row.state === 'running' || row.state === 'done') {
        const bar = create('div', 'gzh-dl-bar');
        const fill = create('i');
        fill.style.width = percent + '%';
        bar.append(fill);
        main.append(head, bar);
      } else {
        main.append(head);
      }
      main.append(create('div', 'gzh-dl-meta', stateLabel(row)));

      const actions = create('div', 'gzh-dl-actions');
      if (row.state === 'queued' || row.state === 'running') {
        const cancel = create('button', 'kit-btn sm ghost', '取消');
        cancel.type = 'button';
        cancel.addEventListener('click', () => {
          Kit.invoke('kit:jobs.cancel', { id: row.id }).then(refreshDownloads).catch(Kit.handleError);
        });
        actions.append(cancel);
      }
      if (row.path && (row.state === 'done' || row.state === 'error')) {
        const open = create('button', 'kit-btn sm ghost', '打开文件');
        open.type = 'button';
        open.addEventListener('click', () => {
          Kit.invoke('kit:open.path', { path: row.path }).catch(Kit.handleError);
        });
        const reveal = create('button', 'kit-btn sm ghost', '定位');
        reveal.type = 'button';
        reveal.addEventListener('click', () => {
          Kit.invoke('kit:reveal', { path: row.path }).catch(Kit.handleError);
        });
        actions.append(open, reveal);
      }
      if (row.state !== 'queued' && row.state !== 'running') {
        const remove = create('button', 'kit-btn sm ghost', '移除');
        remove.type = 'button';
        remove.addEventListener('click', async () => {
          try {
            if (row.fromHistory) await Kit.invoke('kit:history.remove', { id: row.id });
            else await Kit.invoke('kit:jobs.remove', { id: row.id });
          } catch (err) {
            Kit.handleError(err);
          }
          refreshDownloads();
        });
        actions.append(remove);
      }
      item.append(main, actions);
      list.append(item);
    }
  }

  async function refreshDownloads() {
    const [jobs, history] = await Promise.all([
      Kit.invoke('kit:jobs.list').catch(() => []),
      Kit.invoke('kit:history.list', { limit: 100 }).catch(() => [])
    ]);
    state.dlRows = mergeDownloadRows(jobs, history);
    renderDownloads();
    return state.dlRows;
  }

  function upsertJob(job) {
    if (!job || !job.id) return;
    const row = jobRow(job);
    const index = state.dlRows.findIndex((r) => r.key === row.key);
    if (index >= 0) state.dlRows[index] = row;
    else state.dlRows.unshift(row);
    renderDownloads();
  }

  // ---------------- 事件绑定 ----------------

  $('parse').addEventListener('click', () => runParse());
  $('url').addEventListener('input', syncParseButton);
  $('url').addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) runParse();
  });
  $('paste').addEventListener('click', async () => {
    try {
      const text = await Kit.invoke('kit:clipboard.read');
      if (!text) return Kit.toast('剪贴板里没有文字', 'info');
      $('url').value = text;
      syncParseButton();
      const links = GzhParse.extractUrls(text);
      if (links.length) runParse(text);
      else Kit.toast('剪贴板里没有找到公众号链接', 'danger');
    } catch (err) {
      Kit.handleError(err);
    }
  });
  function exportFolderName() {
    return safeFileName($('filename').value, (state.article && state.article.title) || '公众号文章');
  }

  /** 界面上显示的最终文件夹：保存位置 + 文件名 */
  function saveDirText() {
    const base = state.saveParent || info.downloadDir || '';
    if (!base) return '';
    const backslash = String.fromCharCode(92);
    const sep = base.indexOf(backslash) >= 0 ? backslash : '/';
    const trimmed = base.replace(/[\\/]+$/, '');
    return trimmed + sep + exportFolderName();
  }

  function updateSaveDirUI() {
    const text = saveDirText();
    $('save-dir').value = text;
    $('save-dir').title = text;
    $('reset-dir').classList.toggle('kit-hidden', !state.saveParent);
    $('footer-dir').textContent = text ? `保存到：${text}` : '';
    const base = state.saveParent || info.downloadDir || '';
    $('batch-dir').textContent = base ? `保存到：${base}（每篇自己一个文件夹）` : '';
    $('home-dir').textContent = base ? `保存到：${base}（每篇自己一个文件夹）` : '';
  }

  async function pickSaveDir() {
    try {
      const picked = await Kit.invoke('export.pickDir', { current: state.saveParent || info.downloadDir || '' });
      if (!picked || picked.canceled || !picked.dir) return;
      state.saveParent = picked.dir;
      try { localStorage.setItem('gzh.saveParent', picked.dir); } catch (e) { /* 记不住也不影响 */ }
      updateSaveDirUI();
    } catch (err) {
      Kit.handleError(err);
    }
  }

  $('pick-dir').addEventListener('click', pickSaveDir);
  $('batch-pick-dir').addEventListener('click', pickSaveDir);
  $('batch-start').addEventListener('click', () => runBatch(linksInInput()));

  $('home-pick-dir').addEventListener('click', pickSaveDir);
  $('home-all').addEventListener('click', () => {
    for (const row of homeRows()) {
      const box = row.querySelector('input[type="checkbox"]');
      if (box) box.checked = true;
    }
    updateHomeSummary();
  });
  $('home-none').addEventListener('click', () => {
    for (const row of homeRows()) {
      const box = row.querySelector('input[type="checkbox"]');
      if (box) box.checked = false;
    }
    updateHomeSummary();
  });
  $('home-start').addEventListener('click', () => {
    const links = collectHomeLinks();
    if (!links.length) return Kit.toast('先勾选要下载的文章', 'danger');
    runBatch(links, { format: $('home-format').value });
  });

  $('reset-dir').addEventListener('click', () => {
    state.saveParent = '';
    try { localStorage.removeItem('gzh.saveParent'); } catch (e) { /* 忽略 */ }
    updateSaveDirUI();
  });

  $('filename').addEventListener('input', updateSaveDirUI);
  $('export').addEventListener('click', runExport);
  $('open-article').addEventListener('click', () => {
    if (!state.article) return;
    Kit.invoke('media.openExternal', { url: state.article.url }).catch(Kit.handleError);
  });
  $('open-dir').addEventListener('click', () => {
    const target = state.saveParent;
    const call = target
      ? Kit.invoke('kit:open.path', { path: target })
      : Kit.invoke('kit:open.dir');
    call.catch(Kit.handleError);
  });
  $('open-saved').addEventListener('click', () => {
    if (state.savedPath) Kit.invoke('kit:open.path', { path: state.savedPath }).catch(Kit.handleError);
  });
  $('reveal-saved').addEventListener('click', () => {
    if (state.savedPath) Kit.invoke('kit:reveal', { path: state.savedPath }).catch(Kit.handleError);
  });

  for (const btn of document.querySelectorAll('[data-select]')) {
    btn.addEventListener('click', () => {
      if (!state.article) return;
      const mode = btn.dataset.select;
      state.selected.clear();
      for (const block of state.article.blocks) {
        const isText = block.type === 'text';
        const isImage = block.type === 'image';
        const isVideo = block.type === 'video';
        if (mode === 'all') state.selected.add(block.id);
        else if (mode === 'text' && isText) state.selected.add(block.id);
        else if (mode === 'image' && isImage) state.selected.add(block.id);
        else if (mode === 'video' && isVideo) state.selected.add(block.id);
      }
      for (const row of blocksEl.querySelectorAll('.gzh-block')) {
        const on = state.selected.has(row.dataset.id);
        row.classList.toggle('is-off', !on);
        const check = row.querySelector('input[type="checkbox"]');
        if (check) check.checked = on;
      }
      updateSelectionCount();
    });
  }

  // ---------------- 右键菜单：输入框里能剪切 / 复制 / 粘贴 / 全选 ----------------
  // 插件窗口是独立的 Electron 窗口，系统不会给输入框弹默认右键菜单，这里自己画一个。
  let ctxMenu = null;

  function closeCtxMenu() {
    if (ctxMenu) {
      ctxMenu.remove();
      ctxMenu = null;
    }
  }

  function insertAtCaret(field, text) {
    const value = field.id === 'url' || field.id === 'filename'
      ? String(text).replace(/\s+/g, ' ').trim()
      : String(text);
    field.focus();
    if (typeof field.selectionStart === 'number') {
      field.setRangeText(value, field.selectionStart, field.selectionEnd, 'end');
    } else {
      field.value += value;
    }
    field.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function showCtxMenu(x, y, items) {
    closeCtxMenu();
    const box = create('div', 'gzh-ctxmenu');
    for (const item of items) {
      const btn = create('button');
      btn.type = 'button';
      btn.textContent = item.label;
      btn.addEventListener('click', () => {
        closeCtxMenu();
        try {
          item.run();
        } catch (err) {
          Kit.handleError(err);
        }
      });
      box.append(btn);
    }
    document.body.append(box);
    const rect = box.getBoundingClientRect();
    const left = Math.min(x, Math.max(4, window.innerWidth - rect.width - 6));
    const top = Math.min(y, Math.max(4, window.innerHeight - rect.height - 6));
    box.style.left = left + 'px';
    box.style.top = top + 'px';
    ctxMenu = box;
  }

  document.addEventListener('contextmenu', (event) => {
    const target = event.target;
    const field = target && target.closest
      ? target.closest('input[type="text"], input[type="search"], textarea')
      : null;
    const editable = !!(field && !field.disabled && !field.readOnly);
    const picked = editable
      ? String(field.value || '').slice(field.selectionStart || 0, field.selectionEnd || 0)
      : (window.getSelection ? String(window.getSelection()) : '');
    if (!editable && !picked) {
      closeCtxMenu();
      return;
    }
    event.preventDefault();
    const items = [];
    if (editable) {
      items.push({ label: '剪切', run: () => { field.focus(); document.execCommand('cut'); } });
    }
    items.push({ label: '复制', run: () => { if (editable) field.focus(); document.execCommand('copy'); } });
    if (editable) {
      items.push({
        label: '粘贴',
        run: async () => {
          const text = await Kit.invoke('kit:clipboard.read');
          if (!text) return Kit.toast('剪贴板里没有文字', 'info');
          insertAtCaret(field, text);
        }
      });
      items.push({ label: '全选', run: () => { field.focus(); field.select(); } });
    }
    showCtxMenu(event.clientX, event.clientY, items);
  });

  document.addEventListener('click', (event) => {
    if (ctxMenu && !ctxMenu.contains(event.target)) closeCtxMenu();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeCtxMenu();
  });
  window.addEventListener('blur', closeCtxMenu);
  blocksEl.addEventListener('scroll', closeCtxMenu, true);
  window.addEventListener('resize', closeCtxMenu);

  Kit.on('download.progress', (data) => {
    const d = data || {};
    if (d.stage === 'download') {
      const name = d.name ? `：${d.name}` : '';
      setProgress(`正在下载（${d.index || 0}/${d.total || 0}）${name}`, d.percent || 0);
    } else if (d.stage === 'done') {
      setProgress(`下载完成：成功 ${d.saved || 0}，失败 ${d.failed || 0}`, 100);
    }
  });

  Kit.on('job', (job) => {
    if (!job || (job.kind && job.kind !== 'download')) return;
    upsertJob(job);
  });

  $('dl-clear').addEventListener('click', async () => {
    try {
      await Kit.invoke('kit:jobs.clear');
      await Kit.invoke('kit:history.clear');
    } catch (err) {
      Kit.handleError(err);
    }
    await refreshDownloads();
  });

  $('filename').value = '';
  try { state.saveParent = localStorage.getItem('gzh.saveParent') || ''; } catch (e) { state.saveParent = ''; }
  updateSaveDirUI();
  syncParseButton();
  refreshDownloads().catch(() => {});

  window.__gzh = {
    state,
    runParse,
    getMedia,
    resolveVideo,
    renderArticle,
    runBatch,
    runHomepage,
    runImageLinks,
    collectHomeLinks,
    linksInInput,
    refreshDownloads,
    renderDownloads
  };
  window.__appReady = true;
})();
