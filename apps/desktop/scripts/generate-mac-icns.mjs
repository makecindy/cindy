#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const resourcesDir = path.join(__dirname, '..', 'resources');

const masterPath = process.argv[2] ?? path.join(resourcesDir, 'icon-master-1024.png');
const outPath = process.argv[3] ?? path.join(resourcesDir, 'icon.icns');

const CANVAS = 1024;
const CONTENT = 824;
const RADIUS = 185.4;
const MARGIN = (CANVAS - CONTENT) / 2;

function icnsRleEncode(channel) {
  const out = [];
  let i = 0;
  while (i < channel.length) {
    let runLen = 1;
    while (
      runLen < 130 &&
      i + runLen < channel.length &&
      channel[i + runLen] === channel[i]
    ) {
      runLen++;
    }
    if (runLen >= 3) {
      out.push(0x80 + runLen - 3, channel[i]);
      i += runLen;
      continue;
    }
    const litStart = i;
    let litLen = 0;
    while (litLen < 128 && i < channel.length) {
      let nextRun = 1;
      while (
        nextRun < 3 &&
        i + nextRun < channel.length &&
        channel[i + nextRun] === channel[i]
      ) {
        nextRun++;
      }
      if (nextRun >= 3 && i + nextRun < channel.length && channel[i + nextRun] === channel[i]) break;
      i++;
      litLen++;
    }
    out.push(litLen - 1, ...channel.subarray(litStart, litStart + litLen));
  }
  return Buffer.from(out);
}

function encodeArgbChunkData(rgba, size) {
  const n = size * size;
  const a = Buffer.alloc(n);
  const r = Buffer.alloc(n);
  const g = Buffer.alloc(n);
  const b = Buffer.alloc(n);
  for (let i = 0; i < n; i++) {
    r[i] = rgba[i * 4];
    g[i] = rgba[i * 4 + 1];
    b[i] = rgba[i * 4 + 2];
    a[i] = rgba[i * 4 + 3];
  }
  return Buffer.concat([
    Buffer.from('ARGB', 'ascii'),
    icnsRleEncode(a),
    icnsRleEncode(r),
    icnsRleEncode(g),
    icnsRleEncode(b),
  ]);
}

function chunk(type, data) {
  const header = Buffer.alloc(8);
  header.write(type, 0, 'ascii');
  header.writeUInt32BE(data.length + 8, 4);
  return Buffer.concat([header, data]);
}

async function main() {
  if (!fs.existsSync(masterPath)) {
    console.error(`[generate-mac-icns] master image missing: ${masterPath}`);
    process.exit(1);
  }

  const roundedMask = Buffer.from(
    `<svg width="${CONTENT}" height="${CONTENT}"><rect width="${CONTENT}" height="${CONTENT}" rx="${RADIUS}" ry="${RADIUS}" fill="#fff"/></svg>`,
  );
  const content = await sharp(masterPath)
    .resize(CONTENT, CONTENT, { fit: 'cover' })
    .ensureAlpha()
    .composite([{ input: roundedMask, blend: 'dest-in' }])
    .png()
    .toBuffer();
  const master1024 = await sharp(content)
    .extend({
      top: MARGIN,
      bottom: MARGIN,
      left: MARGIN,
      right: MARGIN,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    })
    .png()
    .toBuffer();

  const sizePng = async (size) =>
    sharp(master1024).resize(size, size).png().toBuffer();
  const sizeRgba = async (size) =>
    sharp(master1024).resize(size, size).ensureAlpha().raw().toBuffer();

  const pngTypes = [
    ['ic07', 128],
    ['ic08', 256],
    ['ic09', 512],
    ['ic10', 1024],
    ['ic11', 32],
    ['ic12', 64],
    ['ic13', 256],
    ['ic14', 512],
  ];

  const chunks = [];
  chunks.push(chunk('ic04', encodeArgbChunkData(await sizeRgba(16), 16)));
  chunks.push(chunk('ic05', encodeArgbChunkData(await sizeRgba(32), 32)));
  for (const [type, size] of pngTypes) {
    chunks.push(chunk(type, await sizePng(size)));
  }

  const body = Buffer.concat(chunks);
  const header = Buffer.alloc(8);
  header.write('icns', 0, 'ascii');
  header.writeUInt32BE(body.length + 8, 4);
  fs.writeFileSync(outPath, Buffer.concat([header, body]));

  const sizeKb = (fs.statSync(outPath).size / 1024).toFixed(0);
  console.log(`[generate-mac-icns] wrote ${outPath} (${sizeKb} KB, ${chunks.length} chunks)`);

  const dockPngPath = path.join(path.dirname(outPath), 'icon-dock.png');
  fs.writeFileSync(dockPngPath, await sizePng(512));
  console.log(`[generate-mac-icns] wrote ${dockPngPath}`);
}

main().catch((err) => {
  console.error('[generate-mac-icns] failed:', err);
  process.exit(1);
});
