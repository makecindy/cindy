#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const resourcesDir = path.join(__dirname, '..', 'resources');
const defaultOutPath = path.join(resourcesDir, 'icon.ico');
const defaultPngPath = path.join(resourcesDir, 'icon.png');
const updaterIconsDir = path.join(__dirname, '..', 'cindy-updater', 'src-tauri', 'icons');

const masterPath = process.argv[2] ?? path.join(resourcesDir, 'icon-master-1024.png');
const outPath = process.argv[3] ?? defaultOutPath;

const CANVAS = 1024;
const RADIUS = 230.4;

const SIZES = [16, 24, 32, 48, 64, 128, 256];

function encodeBmpEntry(rgba, size) {
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(size, 4);
  header.writeInt32LE(size * 2, 8);
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(32, 14);

  const xor = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    const srcRow = size - 1 - y;
    for (let x = 0; x < size; x++) {
      const s = (srcRow * size + x) * 4;
      const d = (y * size + x) * 4;
      xor[d] = rgba[s + 2];
      xor[d + 1] = rgba[s + 1];
      xor[d + 2] = rgba[s];
      xor[d + 3] = rgba[s + 3];
    }
  }

  const maskRowBytes = Math.ceil(size / 32) * 4;
  const and = Buffer.alloc(maskRowBytes * size);
  for (let y = 0; y < size; y++) {
    const srcRow = size - 1 - y;
    for (let x = 0; x < size; x++) {
      const alpha = rgba[(srcRow * size + x) * 4 + 3];
      if (alpha < 128) {
        and[y * maskRowBytes + Math.floor(x / 8)] |= 1 << (7 - (x % 8));
      }
    }
  }

  return Buffer.concat([header, xor, and]);
}

async function createRoundedMaster() {
  const roundedMask = Buffer.from(
    `<svg width="${CANVAS}" height="${CANVAS}"><rect width="${CANVAS}" height="${CANVAS}" rx="${RADIUS}" ry="${RADIUS}" fill="#fff"/></svg>`,
  );
  return sharp(masterPath)
    .resize(CANVAS, CANVAS, { fit: 'cover' })
    .ensureAlpha()
    .composite([{ input: roundedMask, blend: 'dest-in' }])
    .png()
    .toBuffer();
}

async function syncDefaultCompanionIcons(roundedMaster) {
  const png = await sharp(roundedMaster).resize(512, 512).png().toBuffer();
  const updaterIcoPath = path.join(updaterIconsDir, 'icon.ico');
  const updaterPngPath = path.join(updaterIconsDir, 'icon.png');

  fs.mkdirSync(updaterIconsDir, { recursive: true });
  fs.writeFileSync(defaultPngPath, png);
  fs.copyFileSync(outPath, updaterIcoPath);
  fs.writeFileSync(updaterPngPath, png);

  console.log(`[generate-win-ico] wrote ${defaultPngPath}`);
  console.log(`[generate-win-ico] wrote ${updaterIcoPath}`);
  console.log(`[generate-win-ico] wrote ${updaterPngPath}`);
}

async function main() {
  if (!fs.existsSync(masterPath)) {
    console.error(`[generate-win-ico] master image missing: ${masterPath}`);
    process.exit(1);
  }

  const roundedMaster = await createRoundedMaster();
  const entries = [];
  for (const size of SIZES) {
    const rgba = await sharp(roundedMaster)
      .resize(size, size, { fit: 'cover' })
      .ensureAlpha()
      .raw()
      .toBuffer();
    entries.push({ size, data: encodeBmpEntry(rgba, size) });
  }

  const dir = Buffer.alloc(6);
  dir.writeUInt16LE(0, 0);
  dir.writeUInt16LE(1, 2);
  dir.writeUInt16LE(entries.length, 4);

  const dirEntries = [];
  let offset = 6 + entries.length * 16;
  for (const { size, data } of entries) {
    const e = Buffer.alloc(16);
    e[0] = size === 256 ? 0 : size;
    e[1] = size === 256 ? 0 : size;
    e.writeUInt16LE(1, 4);
    e.writeUInt16LE(32, 6);
    e.writeUInt32LE(data.length, 8);
    e.writeUInt32LE(offset, 12);
    dirEntries.push(e);
    offset += data.length;
  }

  fs.writeFileSync(outPath, Buffer.concat([dir, ...dirEntries, ...entries.map((e) => e.data)]));

  const sizeKb = (fs.statSync(outPath).size / 1024).toFixed(0);
  console.log(`[generate-win-ico] wrote ${outPath} (${sizeKb} KB, ${entries.length} entries)`);

  if (path.resolve(outPath) === path.resolve(defaultOutPath)) {
    await syncDefaultCompanionIcons(roundedMaster);
  }
}

main().catch((err) => {
  console.error('[generate-win-ico] failed:', err);
  process.exit(1);
});
