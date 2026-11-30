import assert from "node:assert/strict";
import test from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { detectEvidenceType } from "../functions/upload-evidence/evidence.ts";

// The JPEG fixtures are the same synthetic 2 × 2 image written in baseline and progressive modes.
const baseline = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAACAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAQX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCIAEN//9k=",
  "base64",
);
const progressive = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wgARCAACAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAT/xAAVAQEBAAAAAAAAAAAAAAAAAAABBP/aAAwDAQACEAMQAAABhBD/AP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAQUCf//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQMBAT8Bf//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQIBAT8Bf//EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEABj8Cf//EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAT8hf//aAAwDAQACAAMAAAAQ+//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQMBAT8Qf//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQIBAT8Qf//EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAT8Qf//Z",
  "base64",
);

function pngChunk(name, data = Buffer.alloc(0)) {
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(name, 4, "ascii");
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, chunk.length - 4)), chunk.length - 4);
  return chunk;
}

function makePng({ width = 1, height = 1, separateImageData = false } = {}) {
  const header = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 8, 2, 0, 0, 0]);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  const pixels = deflateSync(Buffer.from([0, 120, 40, 31]));
  const metadata = pngChunk("tEXt", Buffer.from("Comment\0synthetic"));
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    pngChunk("IHDR", header),
    pngChunk("IDAT", pixels.subarray(0, 1)),
    ...(separateImageData ? [metadata] : []),
    pngChunk("IDAT", pixels.subarray(1)),
    pngChunk("IEND"),
  ]);
}

function makePdf(xrefStream) {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>",
  ];
  const offsets = [];
  let pdf = "%PDF-1.7\n";
  for (const object of objects) {
    offsets.push(pdf.length);
    pdf += `${offsets.length} 0 obj\n${object}\nendobj\n`;
  }
  const xref = pdf.length;
  const footer = `startxref\n${xref}\n%%EOF\n`;
  if (!xrefStream) {
    const entries = offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
    return Buffer.from(pdf + "xref\n0 4\n0000000000 65535 f \n" + entries +
      "trailer\n<< /Size 4 /Root 1 0 R >>\n" + footer);
  }
  offsets.push(xref);
  const entries = Buffer.alloc(35);
  entries.writeUInt16BE(65535, 5);
  for (const [index, offset] of offsets.entries()) {
    const start = (index + 1) * 7;
    entries[start] = 1;
    entries.writeUInt32BE(offset, start + 1);
  }
  return Buffer.concat([
    Buffer.from(pdf + "4 0 obj\n<< /Type /XRef /W [1 4 2] /Size 5 /Root 1 0 R /Length 35 >>\nstream\n"),
    entries,
    Buffer.from("\nendstream\nendobj\n" + footer),
  ]);
}

test("PNG valida CRC, orden, cabecera zlib y dimensiones", () => {
  const png = makePng();
  assert.equal(detectEvidenceType(png), "image/png");
  const damagedCrc = Buffer.from(png);
  damagedCrc[29] ^= 1;
  assert.equal(detectEvidenceType(damagedCrc), null);
  assert.equal(detectEvidenceType(makePng({ separateImageData: true })), null);
  assert.equal(detectEvidenceType(makePng({ width: 9000, height: 9000 })), null);
});

test("JPEG admite cámara y carga progresiva y requiere una trama y escaneo completos", () => {
  for (const sample of [baseline, progressive]) {
    assert.equal(detectEvidenceType(sample), "image/jpeg");
    assert.equal(detectEvidenceType(sample.subarray(0, 24)), null);
  }
  const badFrame = Buffer.from(baseline);
  const frame = badFrame.indexOf(Buffer.from([0xff, 0xc0]));
  badFrame.writeUInt16BE(0, frame + 5);
  assert.equal(detectEvidenceType(badFrame), null);
});

test("PDF admite tabla clásica, stream de referencias y una revisión incremental", () => {
  const classic = makePdf(false);
  const stream = makePdf(true);
  assert.equal(detectEvidenceType(classic), "application/pdf");
  assert.equal(detectEvidenceType(stream), "application/pdf");
  const previous = classic.indexOf("\nxref\n") + 1;
  const info = "4 0 obj\n<< /Author (Fixture) >>\nendobj\n";
  const entry = String(classic.length).padStart(10, "0");
  const revision = Buffer.from(info + `xref\n4 1\n${entry} 00000 n \n` +
    `trailer\n<< /Size 5 /Root 1 0 R /Info 4 0 R /Prev ${previous} >>\n` +
    `startxref\n${classic.length + info.length}\n%%EOF\n`);
  assert.equal(detectEvidenceType(Buffer.concat([classic, revision])), "application/pdf");
  const badOffset = Buffer.from(classic.toString().replace(/startxref\n\d+/, "startxref\n9"));
  assert.equal(detectEvidenceType(badOffset), null);
  const badLength = Buffer.from(stream.toString("latin1").replace("/Length 35", "/Length 37"), "latin1");
  assert.equal(detectEvidenceType(badLength), null);
});

test("firmas sueltas, cortes y texto después del cierre se rechazan", () => {
  assert.equal(detectEvidenceType(Buffer.from("%PDF-1.7\n")), null);
  assert.equal(detectEvidenceType(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>")), null);
  for (const sample of [makePng(), baseline, makePdf(false), makePdf(true)]) {
    const wrapped = Buffer.concat([Buffer.alloc(3), sample, Buffer.alloc(2)]);
    assert.equal(detectEvidenceType(wrapped.subarray(3, wrapped.length - 2)), detectEvidenceType(sample));
    assert.equal(detectEvidenceType(sample.subarray(0, sample.length - 3)), null);
    assert.equal(detectEvidenceType(Buffer.concat([sample, Buffer.from("epilogue")])), null);
  }
});
