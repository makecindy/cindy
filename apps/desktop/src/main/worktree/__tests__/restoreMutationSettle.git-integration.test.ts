import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../worktreeStore', () => ({
  set: vi.fn(async () => undefined),
}));
vi.mock('../WorktreeManager', () => ({
  copyClaudeSiviDirs: vi.fn(async () => undefined),
}));
vi.mock('../includePatternsEngine', () => ({
  applyWorktreeIncludeFile: vi.fn(async () => []),
}));

import { restoreWorktreeFromPlan } from '../restoreMutation';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-restore-settle-'));
const holderScript = path.join(root, 'holder.cjs');
const sh = (value: string) => value.replace(/\\/g, '/');
const nodeBin = sh(process.execPath);
const savedEnv = { global: process.env.GIT_CONFIG_GLOBAL, system: process.env.GIT_CONFIG_NOSYSTEM };

function git(repo: string, ...args: string[]) {
  return execFileSync('git', args, {
    cwd: repo,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function isAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readHolderPid(pidFile: string) {
  if (!fs.existsSync(pidFile)) return null;
  const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

function fixture() {
  const repo = path.join(root, 'repo');
  const pidFile = path.join(root, 'holder.pid');
  fs.mkdirSync(repo);
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Cindy Test');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  fs.writeFileSync(path.join(repo, 'base'), 'base\n');
  git(repo, 'add', '.');
  git(repo, '-c', 'commit.gpgsign=false', 'commit', '-m', 'base');
  git(repo, 'branch', 'restore-target');

  const hooksDir = path.join(repo, '.git', 'hooks');
  fs.mkdirSync(hooksDir, { recursive: true });
  fs.writeFileSync(
    path.join(hooksDir, 'post-checkout'),
    ['#!/bin/sh', `"${nodeBin}" "${sh(holderScript)}" "${sh(pidFile)}"`, ''].join('\n'),
    { mode: 0o755 },
  );
  return { repo, pidFile };
}

beforeAll(() => {
  fs.writeFileSync(path.join(root, 'gitconfig'), '');
  process.env.GIT_CONFIG_GLOBAL = path.join(root, 'gitconfig');
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  fs.writeFileSync(
    holderScript,
    [
      "const { spawn } = require('node:child_process');",
      "const fs = require('node:fs');",
      'const [pidFile] = process.argv.slice(2);',
      "const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 12_000)'], { stdio: 'inherit', detached: true });",
      'child.unref();',
      'fs.writeFileSync(pidFile, String(child.pid));',
    ].join('\n'),
  );
});

afterAll(() => {
  if (savedEnv.global === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = savedEnv.global;
  if (savedEnv.system === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
  else process.env.GIT_CONFIG_NOSYSTEM = savedEnv.system;
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('restoreMutation settles ordinary worktree add after git exits while a background process holds the output pipes', () => {
  it('returns an ordinary worktree restore while the background hook process is still running', async () => {
    const f = fixture();
    const worktreePath = path.join(f.repo, '.cindy-worktrees', 'restored');
    const restore = restoreWorktreeFromPlan('session-restore', {
      status: { state: 'restorable', worktreePath, hasSnapshot: false },
      parsed: { baseRepo: f.repo, name: 'restored' },
      branch: 'restore-target',
    }, async () => null);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        restore,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('worktree add did not settle after git exited')), 4_000);
        }),
      ]);
      const pid = readHolderPid(f.pidFile);
      expect(result).toMatchObject({ ok: true, rebuilt: true });
      expect(fs.readFileSync(path.join(worktreePath, 'base'), 'utf8')).toBe('base\n');
      expect(pid !== null && isAlive(pid)).toBe(true);
    } finally {
      clearTimeout(timer);
      const pid = readHolderPid(f.pidFile);
      if (pid !== null) {
        if (isAlive(pid)) process.kill(pid);
        await restore.catch(() => undefined);
      }
    }
  });
});
