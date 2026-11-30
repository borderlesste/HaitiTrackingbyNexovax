type EvidenceType = "image/png" | "image/jpeg" | "application/pdf";

const pngSignature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const pngDepths: Record<number, number[]> = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
const crcTable = new Uint32Array(256);
for (let i = 0; i < crcTable.length; i++) {
  let crc = i;
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  crcTable[i] = crc;
}

function imageSize(width: number, height: number) {
  return width > 0 && height > 0 && width <= 32768 && height <= 32768 && width * height <= 64_000_000;
}

function validPng(bytes: Uint8Array, view: DataView) {
  let color = -1;
  let depth = 0;
  let palette = false;
  let idatLength = 0;
  let idatStarted = false;
  let idatEnded = false;
  let zlibHeader = 0;

  for (let offset = 8; offset + 12 <= bytes.length;) {
    const size = view.getUint32(offset);
    const end = offset + 8 + size;
    if (end + 4 > bytes.length) return false;
    const name = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    if (!/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(name) || (offset === 8 && name !== "IHDR")) return false;

    let crc = 0xffffffff;
    for (let i = offset + 4; i < end; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[i]) & 0xff];
    if (((crc ^ 0xffffffff) >>> 0) !== view.getUint32(end)) return false;

    const data = offset + 8;
    if (idatStarted && name !== "IDAT") idatEnded = true;
    if (name === "IHDR") {
      if (offset !== 8 || size !== 13 || !imageSize(view.getUint32(data), view.getUint32(data + 4))) return false;
      color = bytes[data + 9];
      depth = bytes[data + 8];
      if (!pngDepths[color]?.includes(depth) || bytes[data + 10] !== 0 ||
          bytes[data + 11] !== 0 || bytes[data + 12] > 1) return false;
    } else if (name === "PLTE") {
      if (palette || idatStarted || color === 0 || color === 4 || size === 0 || size % 3 ||
          size > 768 || (color === 3 && size / 3 > 2 ** depth)) return false;
      palette = true;
    } else if (name === "IDAT") {
      if (idatEnded || (color === 3 && !palette)) return false;
      idatStarted = true;
      for (let i = 0; i < size && idatLength + i < 2; i++) zlibHeader = (zlibHeader << 8) | bytes[data + i];
      idatLength += size;
    } else if (name === "IEND") {
      return size === 0 && end + 4 === bytes.length && idatLength >= 8 &&
        (zlibHeader >>> 12) <= 7 && ((zlibHeader >>> 8) & 0x0f) === 8 &&
        (zlibHeader & 0x20) === 0 && zlibHeader % 31 === 0;
    } else if ((bytes[offset + 4] & 0x20) === 0) {
      return false;
    }
    offset = end + 4;
  }
  return false;
}

function validJpeg(bytes: Uint8Array, view: DataView) {
  let offset = 2;
  let frame: Uint8Array | undefined;
  let quantization = false;
  let huffman = false;
  let scan = false;
  let scanData = false;
  let sawScan = false;

  while (offset < bytes.length) {
    if (scan) {
      const next = bytes.indexOf(0xff, offset);
      if (next < 0) return false;
      scanData ||= next > offset;
      offset = next;
    } else if (bytes[offset] !== 0xff) {
      return false;
    }
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (scan && marker === 0) {
      scanData = true;
      continue;
    }
    if (scan && marker >= 0xd0 && marker <= 0xd7) continue;
    if (scan && !scanData) return false;
    scan = false;

    if (marker === 0xd9) return sawScan && offset === bytes.length;
    if (offset + 2 > bytes.length) return false;
    const size = view.getUint16(offset);
    if (size < 2 || offset + size > bytes.length) return false;

    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (frame || size < 11 || bytes[offset + 2] !== 8 ||
          !imageSize(view.getUint16(offset + 5), view.getUint16(offset + 3))) return false;
      const count = bytes[offset + 7];
      if (count < 1 || count > 4 || size !== 8 + count * 3) return false;
      frame = bytes.subarray(offset + 8, offset + size);
    } else if (marker === 0xdb) {
      if (size < 67) return false;
      quantization = true;
    } else if (marker === 0xc4) {
      if (size < 20) return false;
      huffman = true;
    } else if (marker === 0xda) {
      if (!frame || !quantization || !huffman || size < 8) return false;
      const count = bytes[offset + 2];
      if (count < 1 || count > frame.length / 3 || size !== 6 + count * 2) return false;
      for (let i = 0; i < count; i++) {
        if (!frame.some((id, index) => index % 3 === 0 && id === bytes[offset + 3 + i * 2])) return false;
      }
      scan = true;
      scanData = false;
      sawScan = true;
    } else if (marker === 0xdd) {
      if (size !== 4) return false;
    } else if (!(marker >= 0xe0 && marker <= 0xef) && marker !== 0xfe) {
      return false;
    }
    offset += size;
  }
  return false;
}

const pdfDecoder = new TextDecoder("latin1");
const pdfSpace = [0, 9, 10, 12, 13, 32];
const pdfSize = /\/Size[\x00\t\n\f\r ]+[1-9]\d*(?=[\x00\t\n\f\r /<>]|$)/;

function validPdf(bytes: Uint8Array) {
  const text = (from: number, to: number) => pdfDecoder.decode(bytes.subarray(from, to));
  if (!/^%PDF-(?:1\.[0-7]|2\.0)[\r\n]/.test(text(0, 10))) return false;
  let end = bytes.length;
  while (end > 0 && pdfSpace.includes(bytes[end - 1])) end--;
  const tail = Math.max(0, end - 1024);
  const footer = /(?:^|[\r\n])startxref[ \t]*(?:\r\n|\r|\n)[ \t]*(\d{1,10})[ \t]*(?:\r\n|\r|\n)%%EOF$/.exec(text(tail, end));
  if (!footer) return false;
  const xref = Number(footer[1]);
  const beforeFooter = tail + footer.index;
  if (xref < 9 || xref >= beforeFooter) return false;

  const section = text(xref, Math.min(xref + 65536, beforeFooter));
  if (/^xref[\r\n]/.test(section)) {
    const firstEntry = /^xref(?:\r\n|\r|\n)[ \t]*\d+[ \t]+[1-9]\d*[ \t]*(?:\r\n|\r|\n)\d{10} \d{5} [nf][ \t]*(?:\r\n|\r|\n)/;
    if (!firstEntry.test(section)) return false;
    const trailerSection = text(Math.max(xref, beforeFooter - 65536), beforeFooter);
    let trailerStart = -1;
    for (const match of trailerSection.matchAll(/(?:^|[\r\n])[ \t]*trailer[\x00\t\n\f\r ]*<</g)) {
      trailerStart = match.index + match[0].length;
    }
    if (trailerStart < 0) return false;
    const trailer = trailerSection.slice(trailerStart).trimEnd();
    return trailer.endsWith(">>") && pdfSize.test(trailer);
  }

  if (!/^\d{1,10}[ \t]+\d{1,5}[ \t]+obj[\x00\t\n\f\r ]*<</.test(section)) return false;
  const stream = />>[\x00\t\n\f\r ]*stream[ \t]*(?:\r\n|\r|\n)/.exec(section);
  if (!stream) return false;
  const dictionary = section.slice(0, stream.index);
  const size = /\/Length[\x00\t\n\f\r ]+(\d{1,8})(?=[\x00\t\n\f\r /<>]|$)(?![\x00\t\n\f\r ]+\d+[\x00\t\n\f\r ]+R\b)/.exec(dictionary);
  if (!/\/Type[\x00\t\n\f\r ]*\/XRef(?=[\x00\t\n\f\r /<>]|$)/.test(dictionary) ||
      !pdfSize.test(dictionary) || !/\/W[\x00\t\n\f\r ]*\[/.test(dictionary) || !size) return false;
  const streamEnd = xref + stream.index + stream[0].length + Number(size[1]);
  return streamEnd < beforeFooter && /^[\x00\t\n\f\r ]*endstream[\x00\t\n\f\r ]+endobj\b/
    .test(text(streamEnd, Math.min(streamEnd + 128, beforeFooter)));
}

// shortcut: container checks do not decode image data or interpret PDF objects, use isolated content scanning for that.
export function detectEvidenceType(bytes: Uint8Array): EvidenceType | null {
  if (bytes.length < 12) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (pngSignature.every((byte, index) => bytes[index] === byte)) return validPng(bytes, view) ? "image/png" : null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return validJpeg(bytes, view) ? "image/jpeg" : null;
  if (bytes[0] === 0x25 && validPdf(bytes)) return "application/pdf";
  return null;
}
