/**
 * 把一叠 JPEG 页面图组装成 PDF。
 *
 * 页面图在界面里用 canvas 按 A4 比例排好（中文字体由 Chromium 渲染），
 * 这里只做 PDF 容器：每页一张 DCTDecode 图片。这样中文、图片、样式都不依赖字体嵌入。
 */

'use strict';

const A4_WIDTH = 595.28;
const A4_HEIGHT = 841.89;

function jpegInfo(buf) {
  if (!buf || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) { i++; continue; }
    const marker = buf[i + 1];
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      i += 2;
      continue;
    }
    const len = buf.readUInt16BE(i + 2);
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      return {
        height: buf.readUInt16BE(i + 5),
        width: buf.readUInt16BE(i + 7),
        components: buf[i + 9] || 3
      };
    }
    i += 2 + len;
  }
  return null;
}

function padded(num) {
  return String(num).padStart(10, '0');
}

/**
 * @param {Array<{jpeg: Buffer}>} pages
 * @param {object} [info] { title }
 * @returns {Buffer}
 */
function buildPdf(pages, info) {
  const list = (pages || []).filter((p) => p && p.jpeg && p.jpeg.length);
  if (!list.length) throw new Error('没有可写入 PDF 的页面');

  // 对象编号：1 目录、2 页树、3 信息，之后每页 3 个（页、内容流、图片）
  const firstPageId = 4;
  const pageIds = list.map((_, i) => firstPageId + i * 3);

  const chunks = [];
  let length = 0;
  const offsets = {};
  const push = (buf) => {
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'latin1');
    chunks.push(b);
    length += b.length;
  };
  const startObj = (id) => { offsets[id] = length; push(`${id} 0 obj\n`); };
  const endObj = () => push('\nendobj\n');

  push('%PDF-1.4\n');
  push(Buffer.from([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

  startObj(1);
  push('<< /Type /Catalog /Pages 2 0 R >>');
  endObj();

  startObj(2);
  push(`<< /Type /Pages /Count ${list.length} /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] >>`);
  endObj();

  const title = String((info && info.title) || '');
  startObj(3);
  push(`<< /Title <FEFF${Buffer.from(title, 'utf16le').swap16().toString('hex').toUpperCase()}> /Producer (111330 gzh downloader) >>`);
  endObj();

  list.forEach((page, index) => {
    const infoJpeg = jpegInfo(page.jpeg) || { width: 1240, height: 1754, components: 3 };
    const pageId = pageIds[index];
    const contentId = pageId + 1;
    const imageId = pageId + 2;
    const colorSpace = infoJpeg.components === 1 ? '/DeviceGray' : infoJpeg.components === 4 ? '/DeviceCMYK' : '/DeviceRGB';

    startObj(pageId);
    push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${A4_WIDTH} ${A4_HEIGHT}] `
      + `/Resources << /XObject << /Im0 ${imageId} 0 R >> >> /Contents ${contentId} 0 R >>`);
    endObj();

    const content = `q\n${A4_WIDTH} 0 0 ${A4_HEIGHT} 0 0 cm\n/Im0 Do\nQ\n`;
    startObj(contentId);
    push(`<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}endstream`);
    endObj();

    startObj(imageId);
    push(`<< /Type /XObject /Subtype /Image /Width ${infoJpeg.width} /Height ${infoJpeg.height} `
      + `/ColorSpace ${colorSpace} /BitsPerComponent 8 /Filter /DCTDecode /Length ${page.jpeg.length} >>\nstream\n`);
    push(page.jpeg);
    push('\nendstream');
    endObj();
  });

  const xrefOffset = length;
  const maxId = 3 + list.length * 3;
  let xref = `xref\n0 ${maxId + 1}\n0000000000 65535 f \n`;
  for (let id = 1; id <= maxId; id++) xref += `${padded(offsets[id] || 0)} 00000 n \n`;
  push(xref);
  push(`trailer\n<< /Size ${maxId + 1} /Root 1 0 R /Info 3 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);

  return Buffer.concat(chunks, length);
}

module.exports = { buildPdf, jpegInfo, A4_WIDTH, A4_HEIGHT };
