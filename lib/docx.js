/**
 * 把解析出来的文章块写成 .docx（Office Open XML）。
 *
 * 不依赖任何第三方库：正文、样式、图片、关系、内容类型这几部分手写，
 * 再用 lib/zip.js 打包。图片按版心宽度等比缩放。
 */

'use strict';

const { zip } = require('./zip');

const FONT = '微软雅黑';
const CONTENT_WIDTH_PX = 600; // A4 去掉 1 英寸页边距后的版心宽度（96dpi）
const EMU_PER_PX = 9525;
const MAX_IMAGE_HEIGHT_PX = 760;

function esc(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** 把 CSS 颜色写法转成 Word 的 RRGGBB；不认识的返回空字符串 */
function colorHex(value) {
  const text = String(value || '').trim().toLowerCase();
  if (!text) return '';
  let m = text.match(/^#([0-9a-f]{3})$/);
  if (m) return m[1].split('').map((c) => c + c).join('').toUpperCase();
  m = text.match(/^#([0-9a-f]{6})$/);
  if (m) return m[1].toUpperCase();
  m = text.match(/^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/);
  if (m) {
    return [m[1], m[2], m[3]].map((n) => {
      const v = Math.max(0, Math.min(255, parseInt(n, 10) || 0));
      return v.toString(16).padStart(2, '0').toUpperCase();
    }).join('');
  }
  const named = { black: '000000', white: 'FFFFFF', red: 'FF0000', gray: '808080', grey: '808080' };
  return named[text] || '';
}

function halfPoints(px) {
  const n = Number(px);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(Math.max(12, Math.min(72, n * 1.5)));
}

function runXml(run) {
  const text = String(run.text === undefined || run.text === null ? '' : run.text);
  if (!text) return '';
  const props = [];
  if (run.bold) props.push('<w:b/>');
  if (run.italic) props.push('<w:i/>');
  if (run.underline) props.push('<w:u w:val="single"/>');
  if (run.strike) props.push('<w:strike/>');
  const color = colorHex(run.color);
  if (color && color !== '000000') props.push(`<w:color w:val="${color}"/>`);
  const size = halfPoints(run.size || run.sizePx);
  if (size && size !== halfPoints(17)) props.push(`<w:sz w:val="${size}"/><w:szCs w:val="${size}"/>`);
  const rPr = props.length ? `<w:rPr>${props.join('')}</w:rPr>` : '';

  const pieces = text.split(/\r?\n/);
  const body = pieces.map((piece, index) => {
    const head = index > 0 ? '<w:br/>' : '';
    if (!piece) return head;
    return `${head}<w:t xml:space="preserve">${esc(piece)}</w:t>`;
  }).join('');
  return `<w:r>${rPr}${body}</w:r>`;
}

function paragraph(content, opts) {
  const o = opts || {};
  const pr = [];
  pr.push('<w:spacing w:before="0" w:after="140" w:line="330" w:lineRule="auto"/>');
  pr.push(`<w:jc w:val="${o.align || 'both'}"/>`);
  if (o.indent && o.indent.left) pr.push(`<w:ind w:left="${o.indent.left}" w:right="${o.indent.left}"/>`);
  if (o.border) pr.push('<w:pBdr><w:left w:val="single" w:sz="18" w:space="8" w:color="D0D7E2"/></w:pBdr>');
  if (o.keepNext) pr.push('<w:keepNext/>');
  return `<w:p><w:pPr>${pr.join('')}</w:pPr>${content}</w:p>`;
}

function imageXml(relId, id, width, height) {
  const cx = Math.round(width * EMU_PER_PX);
  const cy = Math.round(height * EMU_PER_PX);
  return '<w:r><w:drawing>'
    + '<wp:inline distT="0" distB="0" distL="0" distR="0">'
    + `<wp:extent cx="${cx}" cy="${cy}"/>`
    + `<wp:docPr id="${id}" name="图片 ${id}"/>`
    + '<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">'
    + '<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">'
    + '<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">'
    + `<pic:nvPicPr><pic:cNvPr id="${id}" name="image${id}"/><pic:cNvPicPr/></pic:nvPicPr>`
    + `<pic:blipFill><a:blip r:embed="${relId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>`
    + `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>`
    + '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>'
    + '</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>';
}

function fitImage(media) {
  const naturalW = media.width || CONTENT_WIDTH_PX;
  const naturalH = media.height || Math.round(naturalW * 0.66);
  const scale = Math.min(1, CONTENT_WIDTH_PX / naturalW, MAX_IMAGE_HEIGHT_PX / naturalH);
  return {
    width: Math.max(24, Math.round(naturalW * scale)),
    height: Math.max(24, Math.round(naturalH * scale))
  };
}

/**
 * @param {object} article
 *   { title, account, author, publishTime, sourceUrl, blocks }
 * @param {Map<string, {buffer: Buffer, width: number, height: number, ext: string}>} images
 *   以块的媒体 url（或 mediaKey）为键
 * @param {object} [options] { includeSource }
 * @returns {Buffer}
 */
function buildDocx(article, images, options) {
  const data = article || {};
  const media = images || new Map();
  const opts = options || {};
  const parts = [];
  const rels = ['<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'];
  const mediaFiles = [];
  const usedMedia = new Map(); // url -> {relId, name}
  let mediaIndex = 0;
  let drawingId = 0;

  function relFor(key) {
    if (!key) return null;
    if (usedMedia.has(key)) return usedMedia.get(key);
    const item = media.get(key);
    if (!item || !item.buffer) return null;
    mediaIndex++;
    const ext = String(item.ext || 'jpg').replace(/[^a-z0-9]/gi, '') || 'jpg';
    const name = `image${mediaIndex}.${ext}`;
    const relId = `rId${mediaIndex + 1}`;
    rels.push(`<Relationship Id="${relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${name}"/>`);
    mediaFiles.push({ name: `word/media/${name}`, data: item.buffer });
    const record = { relId, name, item };
    usedMedia.set(key, record);
    return record;
  }

  // 标题
  parts.push(paragraph(`<w:r><w:rPr><w:b/><w:sz w:val="44"/><w:szCs w:val="44"/><w:color w:val="1A1A1A"/></w:rPr><w:t xml:space="preserve">${esc(data.title || '未命名文章')}</w:t></w:r>`, { align: 'left' }));

  const metaBits = [data.account, data.author, data.publishTime].filter(Boolean);
  if (metaBits.length) {
    parts.push(paragraph(`<w:r><w:rPr><w:sz w:val="18"/><w:szCs w:val="18"/><w:color w:val="8A8F99"/></w:rPr><w:t xml:space="preserve">${esc(metaBits.join(' · '))}</w:t></w:r>`, { align: 'left' }));
  }

  const blocks = Array.isArray(data.blocks) ? data.blocks : [];
  for (const block of blocks) {
    if (!block || block.selected === false) continue;
    if (block.type === 'text') {
      const runs = (block.runs || []).map(runXml).join('');
      if (!runs) continue;
      parts.push(paragraph(runs, {
        align: block.align === 'center' ? 'center' : block.align === 'right' ? 'right' : 'both',
        indent: block.quote ? { left: 360 } : null,
        border: !!block.quote
      }));
    } else if (block.type === 'image' || block.type === 'videoCover') {
      const rel = relFor(block.mediaKey || block.url);
      if (!rel) continue;
      const size = fitImage(rel.item);
      drawingId++;
      parts.push(paragraph(imageXml(rel.relId, drawingId, size.width, size.height), { align: 'center', keepNext: true }));
    } else if (block.type === 'video' || block.type === 'link') {
      const label = block.type === 'video'
        ? `▶ 视频：${block.title || '无标题视频'}${block.downloaded ? '（已保存到本地）' : '（请在原文中观看）'}`
        : `${block.title || '链接'}：${block.url || ''}`;
      parts.push(paragraph(`<w:r><w:rPr><w:sz w:val="20"/><w:szCs w:val="20"/><w:color w:val="4F46E5"/></w:rPr><w:t xml:space="preserve">${esc(label)}</w:t></w:r>`, { align: 'left' }));
    } else if (block.type === 'divider') {
      parts.push(paragraph('<w:r><w:rPr><w:sz w:val="8"/><w:color w:val="FFFFFF"/></w:rPr><w:t xml:space="preserve"> </w:t></w:r>', { border: true }));
    }
  }

  if (opts.includeSource !== false && data.sourceUrl) {
    parts.push(paragraph(`<w:r><w:rPr><w:sz w:val="16"/><w:szCs w:val="16"/><w:color w:val="8A8F99"/></w:rPr><w:t xml:space="preserve">原文链接：${esc(data.sourceUrl)}</w:t></w:r>`, { align: 'left' }));
  }

  const documentXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
    + ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
    + ' xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"'
    + ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"'
    + ' xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">'
    + '<w:body>' + parts.join('')
    + '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>'
    + '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="851" w:footer="992" w:gutter="0"/>'
    + '</w:sectPr></w:body></w:document>';

  const stylesXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
    + '<w:docDefaults><w:rPrDefault><w:rPr>'
    + `<w:rFonts w:ascii="${esc(FONT)}" w:eastAsia="${esc(FONT)}" w:hAnsi="${esc(FONT)}" w:cs="${esc(FONT)}"/>`
    + '<w:color w:val="333333"/><w:sz w:val="24"/><w:szCs w:val="24"/>'
    + '</w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:line="330" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>'
    + '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>'
    + '</w:styles>';

  const contentTypes = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Default Extension="png" ContentType="image/png"/>'
    + '<Default Extension="jpg" ContentType="image/jpeg"/>'
    + '<Default Extension="gif" ContentType="image/gif"/>'
    + '<Default Extension="webp" ContentType="image/webp"/>'
    + '<Default Extension="bmp" ContentType="image/bmp"/>'
    + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
    + '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
    + '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>'
    + '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>'
    + '</Types>';

  const rootRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
    + '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>'
    + '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>'
    + '</Relationships>';

  const docRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + rels.join('') + '</Relationships>';

  const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const coreXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"'
    + ' xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/"'
    + ' xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">'
    + `<dc:title>${esc(data.title || '')}</dc:title><dc:creator>${esc(data.account || '')}</dc:creator>`
    + `<cp:lastModifiedBy>${esc(data.account || '')}</cp:lastModifiedBy>`
    + `<dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created>`
    + `<dcterms:modified xsi:type="dcterms:W3CDTF">${now}</dcterms:modified>`
    + '</cp:coreProperties>';

  const appXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">'
    + '<Application>111330 公众号下载器</Application></Properties>';

  return zip([
    { name: '[Content_Types].xml', data: contentTypes },
    { name: '_rels/.rels', data: rootRels },
    { name: 'word/document.xml', data: documentXml },
    { name: 'word/styles.xml', data: stylesXml },
    { name: 'word/_rels/document.xml.rels', data: docRels },
    { name: 'docProps/core.xml', data: coreXml },
    { name: 'docProps/app.xml', data: appXml },
    ...mediaFiles
  ]);
}

module.exports = { buildDocx, colorHex, esc };
