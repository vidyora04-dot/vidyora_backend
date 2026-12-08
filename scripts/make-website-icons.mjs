#!/usr/bin/env node
// Generates the website PWA icons (PNG) with Node built-ins only (zlib + a minimal PNG encoder).
//   node scripts/make-website-icons.mjs
// Output: website/assets/img/icon-192.png, icon-512.png, apple-touch-icon.png (180x180)
// Design: full-bleed navy #17344A square (safe for "maskable"), bold teal #1A8C86 "V"
// with a light-teal dot — the VIDYORA brand mark, kept inside the central 60 % safe zone.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const OUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../website/assets/img');

const NAVY = [0x17, 0x34, 0x4a];
const TEAL = [0x1a, 0x8c, 0x86];
const DOT = [0x3f, 0xc1, 0xb7];

// --- PNG encoder -----------------------------------------------------------
const CRC_TABLE = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function encodePNG(size, rgb) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0; // 8-bit RGB, no alpha
  const raw = Buffer.alloc(size * (size * 3 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 3 + 1)] = 0; // filter: none
    rgb.copy(raw, y * (size * 3 + 1) + 1, y * size * 3, (y + 1) * size * 3);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// --- shapes in a 64x64 design space ----------------------------------------
function distSeg(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
// Centred "V": two thick round-capped strokes, plus a dot above the middle.
function colourAt(x, y) {
  const half = 4.2; // stroke half-width
  const inV = distSeg(x, y, 19, 24, 32, 46) <= half || distSeg(x, y, 45, 24, 32, 46) <= half;
  if (inV) return TEAL;
  if (Math.hypot(x - 32, y - 17) <= 3.4) return DOT;
  return NAVY;
}

function render(size) {
  const SS = 4; // 4x4 supersampling for anti-aliasing
  const buf = Buffer.alloc(size * size * 3);
  const scale = 64 / size;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0, g = 0, b = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const c = colourAt((px + (sx + 0.5) / SS) * scale, (py + (sy + 0.5) / SS) * scale);
          r += c[0]; g += c[1]; b += c[2];
        }
      }
      const i = (py * size + px) * 3;
      const n = SS * SS;
      buf[i] = Math.round(r / n); buf[i + 1] = Math.round(g / n); buf[i + 2] = Math.round(b / n);
    }
  }
  return encodePNG(size, buf);
}

fs.mkdirSync(OUT, { recursive: true });
for (const [name, size] of [['icon-192.png', 192], ['icon-512.png', 512], ['apple-touch-icon.png', 180]]) {
  fs.writeFileSync(path.join(OUT, name), render(size));
  console.log(`wrote ${path.join(OUT, name)} (${size}x${size})`);
}
