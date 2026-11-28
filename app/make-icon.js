'use strict';
/**
 * 生成 chorus 的应用图标（无第三方依赖）。
 * 设计：品牌绿圆角方块 + 三个向右上抬升的白点，表示多个声部并进。
 * 输出：app/chorus.ico（多尺寸）、app/chorus.png（256px，备用）
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const CRC_TABLE = (() => {
  const t = new Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])));
  return Buffer.concat([len, t, data, crc]);
}

function encodePng(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;   // bit depth
  ihdr[9] = 6;   // RGBA
  const stride = size * 4;
  const raw = Buffer.alloc(size * (stride + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

function inRoundRect(px, py, x0, y0, w, h, r) {
  if (px < x0 || px > x0 + w || py < y0 || py > y0 + h) return false;
  const cx = Math.min(Math.max(px, x0 + r), x0 + w - r);
  const cy = Math.min(Math.max(py, y0 + r), y0 + h - r);
  const dx = px - cx;
  const dy = py - cy;
  return dx * dx + dy * dy <= r * r;
}

const BG = [0x1f, 0x6f, 0x4a];
const DOTS = [
  { x: 0.305, y: 0.665, r: 0.087 },
  { x: 0.500, y: 0.485, r: 0.087 },
  { x: 0.695, y: 0.305, r: 0.087 }
];

function render(size) {
  const SS = 3;
  const out = Buffer.alloc(size * size * 4);
  const radius = Math.round(size * 0.235) / size;
  const margin = size <= 32 ? 0 : 0.02;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let ar = 0;
      let ag = 0;
      let ab = 0;
      let hits = 0;

      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const px = (x + (sx + 0.5) / SS) / size;
          const py = (y + (sy + 0.5) / SS) / size;
          if (!inRoundRect(px, py, margin, margin, 1 - margin * 2, 1 - margin * 2, radius)) continue;

          let hitDot = false;
          for (const d of DOTS) {
            const dx = px - d.x;
            const dy = py - d.y;
            if (dx * dx + dy * dy <= d.r * d.r) { hitDot = true; break; }
          }
          const col = hitDot ? [255, 255, 255] : BG;
          ar += col[0]; ag += col[1]; ab += col[2]; hits++;
        }
      }

      const i = (y * size + x) * 4;
      const total = SS * SS;
      if (hits === 0) { out[i + 3] = 0; continue; }
      out[i] = Math.round(ar / hits);
      out[i + 1] = Math.round(ag / hits);
      out[i + 2] = Math.round(ab / hits);
      out[i + 3] = Math.round((hits / total) * 255);
    }
  }
  return out;
}

const sizes = [16, 24, 32, 48, 64, 128, 256];
const pngs = sizes.map((s) => encodePng(s, render(s)));

const header = Buffer.alloc(6);
header.writeUInt16LE(0, 0);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(sizes.length, 4);

let offset = 6 + 16 * sizes.length;
const entries = sizes.map((s, i) => {
  const e = Buffer.alloc(16);
  e[0] = s >= 256 ? 0 : s;
  e[1] = s >= 256 ? 0 : s;
  e[2] = 0;
  e[3] = 0;
  e.writeUInt16LE(1, 4);
  e.writeUInt16LE(32, 6);
  e.writeUInt32LE(pngs[i].length, 8);
  e.writeUInt32LE(offset, 12);
  offset += pngs[i].length;
  return e;
});

const dir = __dirname;
fs.writeFileSync(path.join(dir, 'chorus.ico'), Buffer.concat([header, ...entries, ...pngs]));
fs.writeFileSync(path.join(dir, 'chorus.png'), pngs[sizes.length - 1]);

console.log(`chorus.ico  ${sizes.join('/')}  共 ${(fs.statSync(path.join(dir, 'chorus.ico')).size / 1024).toFixed(1)} KB`);
console.log(`chorus.png  256x256`);
