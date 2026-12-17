#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  findDisallowedComments,
  stripOrdinaryComments,
  walkCommentCheckedFiles,
} from './shared/comment-policy.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const writeMode = args.includes('--write');
const filterPrefix = args.find((a) => a.startsWith('--prefix='))?.slice('--prefix='.length) ?? '';

const files = walkCommentCheckedFiles(ROOT).filter((f) => !filterPrefix || f.startsWith(filterPrefix));

let changedFiles = 0;
let removedBlocks = 0;
let removedBytes = 0;
let removedLines = 0;
const modifiedPy = [];
const modifiedSh = [];
const byExt = new Map();
const errors = [];

for (const rel of files) {
  const full = path.join(ROOT, rel);
  const stat = fs.statSync(full);
  if (stat.size > 2 * 1024 * 1024) continue;
  const before = fs.readFileSync(full, 'utf8');
  let res;
  try {
    res = stripOrdinaryComments(rel, before);
  } catch (err) {
    errors.push(`${rel}: ${err.message}`);
    continue;
  }
  if (!res.changed) continue;

  const remaining = findDisallowedComments(rel, res.output);
  if (remaining.length > 0) {
    errors.push(`${rel}: ${remaining.length} disallowed comment(s) remained after strip (first at L${remaining[0].startLine})`);
    continue;
  }

  const ext = path.extname(rel).toLowerCase();
  const statEntry = byExt.get(ext) ?? { files: 0, blocks: 0, lines: 0, bytes: 0 };
  const lineDiff = before.split('\n').length - res.output.split('\n').length;
  const byteDiff = Buffer.byteLength(before, 'utf8') - Buffer.byteLength(res.output, 'utf8');
  statEntry.files += 1;
  statEntry.blocks += res.removedCount;
  statEntry.lines += lineDiff;
  statEntry.bytes += byteDiff;
  byExt.set(ext, statEntry);

  changedFiles += 1;
  removedBlocks += res.removedCount;
  removedLines += lineDiff;
  removedBytes += byteDiff;

  if (writeMode) {
    fs.writeFileSync(full, res.output, 'utf8');
    if (ext === '.py') modifiedPy.push(full);
    if (ext === '.sh') modifiedSh.push(full);
  }
}

if (writeMode && modifiedPy.length > 0) {
  const pyCmd = process.platform === 'win32' ? 'python' : 'python3';
  try {
    execFileSync(
      pyCmd,
      [
        '-c',
        'import ast, sys\nfor p in sys.argv[1:]:\n  with open(p, "r", encoding="utf-8") as f:\n    ast.parse(f.read(), filename=p)\n',
        ...modifiedPy,
      ],
      { stdio: 'pipe' },
    );
  } catch (err) {
    errors.push(`${pyCmd} ast.parse failed: ${err.stderr?.toString('utf8') || err.message}`);
  }
}

if (writeMode && modifiedSh.length > 0) {
  for (const shFile of modifiedSh) {
    try {
      execFileSync('bash', ['-n', shFile], { stdio: 'pipe' });
    } catch (err) {
      errors.push(`bash -n failed for ${path.relative(ROOT, shFile)}: ${err.stderr?.toString('utf8') || err.message}`);
    }
  }
}

console.log(
  `${writeMode ? 'WROTE' : 'DRY-RUN'}: scanned=${files.length}, changedFiles=${changedFiles}, removedComments=${removedBlocks}, removedLines=${removedLines}, removedMB=${(removedBytes / 1024 / 1024).toFixed(2)}MB`,
);
for (const [ext, s] of [...byExt.entries()].sort((a, b) => b[1].lines - a[1].lines)) {
  console.log(
    `  ${ext.padEnd(7)} files=${String(s.files).padStart(5)} comments=${String(s.blocks).padStart(6)} lines=${String(s.lines).padStart(7)} KB=${(s.bytes / 1024).toFixed(1).padStart(8)}`,
  );
}

if (errors.length > 0) {
  console.error(`\nERRORS (${errors.length}):`);
  for (const e of errors.slice(0, 50)) console.error('  ' + e);
  process.exit(1);
}
