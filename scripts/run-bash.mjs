#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { resolvePosixShell } from './lib/posix-shell.mjs';

const err = (msg) => console.error(`\x1b[31m[run-bash]\x1b[0m ${msg}`);

const [, , script, ...args] = process.argv;
if (!script) {
  err('usage: node scripts/run-bash.mjs <script.sh> [args...]');
  process.exit(1);
}

const bash = resolvePosixShell('bash');
if (!bash) {
  err('未找到 Git Bash（bin\\bash.exe）。请安装 Git for Windows: https://git-scm.com/download/win');
  process.exit(1);
}

const result = spawnSync(bash, [script, ...args], { stdio: 'inherit' });
process.exit(result.status ?? 1);
