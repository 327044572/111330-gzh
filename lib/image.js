/**
 * 图片格式与尺寸识别（只读文件头，不解码像素）。
 *
 * 导出 Word 时要把图片按原始比例缩到版心宽度，所以需要知道宽高；
 * 顺带从文件头判断真实格式，避免把 webp 当成 jpeg 塞进 docx。
 */

'use strict';

function jpegSize(buf) {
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

function webpSize(buf) {
  const kind = buf.toString('ascii', 12, 16);
  if (kind === 'VP8 ') {
    // 有损：帧头 0x9d 0x01 0x2a 之后是 14 位宽高
    for (let i = 20; i + 9 < buf.length && i < 40; i++) {
      if (buf[i] === 0x9d && buf[i + 1] === 0x01 && buf[i + 2] === 0x2a) {
        return { width: buf.readUInt16LE(i + 3) & 0x3fff, height: buf.readUInt16LE(i + 5) & 0x3fff };
      }
    }
    return null;
  }
  if (kind === 'VP8L') {
    const b = buf.readUInt32LE(21);
    return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 };
  }
  if (kind === 'VP8X') {
    return { width: buf.readUIntLE(24, 3) + 1, height: buf.readUIntLE(27, 3) + 1 };
  }
  return null;
}

/**
 * @param {Buffer} buf
 * @returns {{mime: string, ext: string, width: number, height: number}|null}
 *   width/height 可能为 0（格式认识但拿不到尺寸，例如 svg）。
 */
function sniffImage(buf) {
  if (!buf || buf.length < 12) return null;
  const head = buf;

  if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) {
    return {
      mime: 'image/png', ext: 'png',
      width: head.readUInt32BE(16), height: head.readUInt32BE(20)
    };
  }
  if (head[0] === 0xff && head[1] === 0xd8) {
    const size = jpegSize(head);
    return { mime: 'image/jpeg', ext: 'jpg', width: size ? size.width : 0, height: size ? size.height : 0 };
  }
  if (head.toString('ascii', 0, 3) === 'GIF') {
    return { mime: 'image/gif', ext: 'gif', width: head.readUInt16LE(6), height: head.readUInt16LE(8) };
  }
  if (head.toString('ascii', 0, 4) === 'RIFF' && head.toString('ascii', 8, 12) === 'WEBP') {
    const size = webpSize(head);
    return { mime: 'image/webp', ext: 'webp', width: size ? size.width : 0, height: size ? size.height : 0 };
  }
  if (head.toString('ascii', 0, 2) === 'BM') {
    return { mime: 'image/bmp', ext: 'bmp', width: head.readInt32LE(18), height: Math.abs(head.readInt32LE(22)) };
  }
  const text = head.toString('utf8', 0, Math.min(head.length, 512));
  if (/^\s*<(\?xml|svg)/i.test(text) && /<svg[\s>]/i.test(text)) {
    const w = (text.match(/<svg[^>]*\bwidth=["']?([\d.]+)/i) || [])[1];
    const h = (text.match(/<svg[^>]*\bheight=["']?([\d.]+)/i) || [])[1];
    return { mime: 'image/svg+xml', ext: 'svg', width: w ? Math.round(Number(w)) : 0, height: h ? Math.round(Number(h)) : 0 };
  }
  return null;
}

module.exports = { sniffImage };
