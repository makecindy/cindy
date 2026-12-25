#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json'));
const JSZip = require('jszip');

const [dirArg, outArg] = process.argv.slice(2);
if (!dirArg) {
  console.error('用法:node pack-cindy.mjs <意识源码目录> [输出路径]');
  process.exit(1);
}
const dir = path.resolve(dirArg);
const manifestPath = path.join(dir, 'ghost.json');
if (!fs.existsSync(manifestPath)) {
  console.error(`目录根部缺少 ghost.json:${dir}`);
  process.exit(1);
}
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));

const zip = new JSZip();
function addDir(abs, rel) {
  for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const absChild = path.join(abs, entry.name);
    const relChild = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) addDir(absChild, relChild);
    else zip.file(relChild, fs.readFileSync(absChild));
  }
}
addDir(dir, '');

const out = path.resolve(outArg ?? `${manifest.id ?? 'ghost'}.cindy`);
const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
fs.writeFileSync(out, buf);
console.log(`已打包 ${out}(${buf.length} 字节,id=${manifest.id},kind=${manifest.kind})`);
