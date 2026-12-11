#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_DIR = path.resolve(HERE, '..');
const ASSET_DIR = path.join(DESKTOP_DIR, 'native', 'agent-island');
const SOURCE = path.join(ASSET_DIR, 'macos-agent-island-helper.swift');

if (process.platform !== 'darwin') {
  console.error('[island-preview] 灵动岛 helper 只在 macOS 上可编译运行。');
  process.exit(1);
}

if (!existsSync(SOURCE)) {
  console.error(`[island-preview] 找不到源码: ${SOURCE}`);
  process.exit(1);
}

const outDir = path.join(tmpdir(), 'xdt-agent-island-preview');
mkdirSync(outDir, { recursive: true });
const binary = path.join(outDir, 'xdt-macos-agent-island-mascot-preview');

const env = { ...process.env };
if (existsSync('/Applications/Xcode.app/Contents/Developer')) {
  env.DEVELOPER_DIR = '/Applications/Xcode.app/Contents/Developer';
}

console.log('[island-preview] 编译 helper...');
const build = spawnSync('swiftc', [SOURCE, '-O', '-o', binary], {
  stdio: 'inherit',
  env,
});
if (build.error) {
  console.error(`[island-preview] 无法执行 swiftc: ${build.error.message}`);
  process.exit(1);
}
if (build.status !== 0) {
  console.error('[island-preview] 编译失败, 见上方 swiftc 输出。');
  process.exit(build.status ?? 1);
}

console.log('[island-preview] 启动预览窗口 (关窗即退出)...');
const child = spawn(binary, ['--mascot-preview'], {
  stdio: 'inherit',
  env: {
    ...env,
    XDT_AGENT_ISLAND_ASSET_DIR: ASSET_DIR,
  },
});
child.on('error', (error) => {
  console.error(`[island-preview] 无法启动预览进程: ${error.message}`);
  process.exit(1);
});

const FORWARDED_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
for (const signal of FORWARDED_SIGNALS) {
  process.on(signal, () => {
    if (!child.killed) child.kill(signal);
  });
}

child.on('exit', (code, signal) => {
  process.exit(signal ? 1 : (code ?? 0));
});
