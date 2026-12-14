#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

const log = (msg) => console.log(`\x1b[36m[fix-node-pty-perms]\x1b[0m ${msg}`);
const warn = (msg) => console.log(`\x1b[33m[fix-node-pty-perms]\x1b[0m ${msg}`);

function candidateHelperPaths(nodePtyDir) {
  const paths = [];

  const prebuildsDir = path.join(nodePtyDir, 'prebuilds');
  try {
    for (const entry of fs.readdirSync(prebuildsDir)) {
      paths.push(path.join(prebuildsDir, entry, 'spawn-helper'));
    }
  } catch {
  }

  for (const variant of ['Release', 'Debug']) {
    paths.push(path.join(nodePtyDir, 'build', variant, 'spawn-helper'));
  }

  return paths;
}

/**
 * 恢复 node-pty spawn-helper 的可执行位。
 * @returns {{ fixed: string[], skipped: number, platform: string }}
 */
export function fixNodePtyExecutables({ quiet = false } = {}) {
  const result = { fixed: [], skipped: 0, platform: process.platform };

  if (process.platform === 'win32') {
    if (!quiet) log('win32：node-pty 用 conpty，无可执行位问题，跳过。');
    return result;
  }

  const nodePtyDir = path.join(ROOT, 'node_modules', 'node-pty');
  if (!fs.existsSync(nodePtyDir)) {
    if (!quiet) warn('未找到 node_modules/node-pty，跳过（尚未 install？）。');
    return result;
  }

  for (const helper of candidateHelperPaths(nodePtyDir)) {
    let mode;
    try {
      const stat = fs.statSync(helper);
      if (!stat.isFile()) continue;
      mode = stat.mode;
    } catch {
      continue;
    }
    if (mode & 0o100) {
      result.skipped++;
      continue;
    }
    try {
      fs.chmodSync(helper, 0o755);
      result.fixed.push(path.relative(ROOT, helper));
    } catch (e) {
      if (!quiet) warn(`无法 chmod ${path.relative(ROOT, helper)}：${e.message}`);
    }
  }

  if (!quiet) {
    if (result.fixed.length > 0) {
      log(`已恢复 ${result.fixed.length} 个 spawn-helper 可执行位：${result.fixed.join(', ')}`);
    } else {
      log(`node-pty spawn-helper 权限正常（检查 ${result.skipped} 个）。`);
    }
  }
  return result;
}

const isMain = import.meta.url === pathToFileURL(process.argv[1] ?? '').href;
if (isMain) {
  try {
    fixNodePtyExecutables();
  } catch (e) {
    warn(`意外错误（忽略）：${e?.message ?? e}`);
  }
}
