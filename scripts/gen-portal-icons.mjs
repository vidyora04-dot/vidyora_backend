#!/usr/bin/env node
// Generates the portal PWA PNG icons (navy background, teal "V") with Node built-ins only.
// Usage: node scripts/gen-portal-icons.mjs   → portal/assets/icons/*.png
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const OUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'portal', 'assets', 'icons');
const NAVY = [0x17, 0x34, 0x4a];
const TEAL = [0x1a, 0x8c, 0x86];

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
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
function encodePng(size, rgb) {
  const raw = Buffer.alloc((size * 3 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 3 + 1)] = 0; // filter: none
    rgb.copy(raw, y * (size * 3 + 1) + 1, y * size * 3, (y + 1) * size * 3);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0; // 8-bit RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}

// Distance from point p to segment a-b.
function segDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax; const dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/** scale: fraction of the canvas the "V" occupies (smaller for maskable safe zone). */
function drawIcon(size, scale) {
  const rgb = Buffer.alloc(size * size * 3);
  const s = size * scale;
  const cx = size / 2; const cy = size / 2;
  const top = cy - s * 0.42; const bottom = cy + s * 0.42;
  const half = s * 0.36;
  const stroke = s * 0.11; // half-width of each arm
  const A = [cx - half, top]; const B = [cx, bottom]; const C = [cx + half, top];
  const SS = 4; // 4x4 supersampling for anti-aliasing
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let hit = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const px = x + (sx + 0.5) / SS; const py = y + (sy + 0.5) / SS;
          if (py < top || py > bottom + stroke * 0.2) continue; // flat top, slightly rounded point
          const d = Math.min(segDist(px, py, ...A, ...B), segDist(px, py, ...C, ...B));
          if (d <= stroke) hit++;
        }
      }
      const a = hit / (SS * SS);
      const i = (y * size + x) * 3;
      for (let k = 0; k < 3; k++) rgb[i + k] = Math.round(NAVY[k] * (1 - a) + TEAL[k] * a);
    }
  }
  return encodePng(size, rgb);
}

fs.mkdirSync(OUT, { recursive: true });
const jobs = [
  ['icon-192.png', 192, 0.7],
  ['icon-512.png', 512, 0.7],
  ['maskable-512.png', 512, 0.5],
  ['apple-touch-icon-180.png', 180, 0.66],
];
for (const [name, size, scale] of jobs) {
  fs.writeFileSync(path.join(OUT, name), drawIcon(size, scale));
  console.log(`wrote ${path.join(OUT, name)}`);
}
