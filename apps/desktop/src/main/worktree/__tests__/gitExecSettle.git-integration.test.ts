import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import { gitExec, GitExecError } from '../gitExec';

type HookKind = 'holder' | 'blocking' | 'echo' | 'echo-holder' | 'fail' | 'fail-holder' | 'late-holder';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-git-exec-settle-'));
const holderScript = path.join(root, 'holder.cjs');
const sh = (value: string) => value.replace(/\\/g, '/');
const nodeBin = sh(process.execPath);
const holderPids: number[] = [];
const lateWriteScript = [
  "const fs = require('node:fs');",
  "const file = process.argv[1];",
  "const timer = setInterval(() => {",
  "  if (!fs.existsSync(file + '.release')) return;",
  "  clearInterval(timer);",
  "  process.stdout.write('late-hook-output\\n', () => fs.writeFileSync(file + '.written', ''));",
  "}, 25);",
].join('\n');
const savedEnv = { global: process.env.GIT_CONFIG_GLOBAL, system: process.env.GIT_CONFIG_NOSYSTEM };
let sequence = 0;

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

function trackHolder(pidFile: string) {
  const pid = readHolderPid(pidFile);
  if (pid !== null && !holderPids.includes(pid)) holderPids.push(pid);
  return pid;
}

function fixture(hook?: HookKind) {
  const repo = path.join(root, `repo-${++sequence}`);
  const pidFile = path.join(root, `pid-${sequence}.txt`);
  fs.mkdirSync(repo);
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Cindy Test');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  fs.writeFileSync(path.join(repo, 'base'), 'base\n');
  git(repo, 'add', '.');
  git(repo, '-c', 'commit.gpgsign=false', 'commit', '-m', 'base');
  fs.writeFileSync(path.join(repo, 'base'), 'second\n');
  git(repo, 'add', '.');
  git(repo, '-c', 'commit.gpgsign=false', 'commit', '-m', 'second');
  if (hook) {
    const lines = ['#!/bin/sh'];
    if (hook.startsWith('echo')) lines.push('echo "hook-stdout-line"', 'echo "hook-stderr-line" >&2');
    if (hook.startsWith('fail')) lines.push('echo "hook-failed" >&2');
    if (hook === 'blocking') lines.push('sleep 8');
    if (hook.endsWith('holder')) lines.push(`"${nodeBin}" "${sh(holderScript)}" "${sh(pidFile)}" ${hook === 'late-holder' ? 'late' : ''}`);
    lines.push(hook.startsWith('fail') ? 'exit 3' : 'exit 0');
    fs.mkdirSync(path.join(repo, '.git', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.git', 'hooks', 'post-checkout'), lines.join('\n'), { mode: 0o755 });
  }
  return {
    repo,
    pidFile,
    head: git(repo, 'rev-parse', 'HEAD'),
    dirty: () => fs.writeFileSync(path.join(repo, 'base'), 'dirty\n'),
    base: () => fs.readFileSync(path.join(repo, 'base'), 'utf8'),
    holder: () => trackHolder(pidFile),
  };
}

async function failureOf(run: Promise<unknown>) {
  return run.then(
    () => null,
    (error: unknown) => error as GitExecError,
  );
}

async function settledWhileHolderAlive(run: (signal: AbortSignal) => Promise<unknown>, pidFile: string) {
  const startedAt = Date.now();
  const result = await run(AbortSignal.timeout(8_000));
  const elapsedMs = Date.now() - startedAt;
  const pid = trackHolder(pidFile);
  return { result, elapsedMs, holderAlive: pid !== null && isAlive(pid) };
}

function hookRunArgs(head: string) {
  return ['hook', 'run', '--ignore-missing', 'post-checkout', '--', head, head, '0'];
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
      'const [pidFile, mode] = process.argv.slice(2);',
      `const lateWrite = ${JSON.stringify(lateWriteScript)};`,
      "const child = spawn(process.execPath, ['-e', mode === 'late' ? lateWrite : 'setInterval(()=>{},1000000)', pidFile], { stdio: 'inherit', detached: true });",
      'child.unref();',
      'fs.writeFileSync(pidFile, String(child.pid));',
    ].join('\n'),
  );
});

afterEach(() => {
  for (const name of fs.readdirSync(root)) {
    if (name.startsWith('pid-') && name.endsWith('.txt')) trackHolder(path.join(root, name));
  }
  for (const pid of holderPids.splice(0)) {
    try {
      process.kill(pid);
    } catch {
    }
  }
});

afterAll(() => {
  if (savedEnv.global === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = savedEnv.global;
  if (savedEnv.system === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
  else process.env.GIT_CONFIG_NOSYSTEM = savedEnv.system;
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {
  }
});

describe('gitExec settles after git exits while a hook leaves a background process on the pipes', () => {
  it('returns a worktree checkout while the post-checkout hook background process is still running', async () => {
    const f = fixture('holder');
    f.dirty();
    const settled = await settledWhileHolderAlive(
      (signal) => gitExec(['checkout', '--no-recurse-submodules', 'HEAD', '--', 'base'], f.repo, {
        enableLongPaths: true,
        settleAfterExit: true,
        timeoutMs: 120_000,
        signal,
      }),
      f.pidFile,
    );
    expect(f.base()).toBe('second\n');
    expect(settled.holderAlive).toBe(true);
    expect(settled.elapsedMs).toBeLessThan(4_000);
  });

  it('returns a task file restore while the post-checkout hook background process is still running', async () => {
    const f = fixture('holder');
    f.dirty();
    const settled = await settledWhileHolderAlive(
      (signal) => gitExec(['restore', '--source=HEAD', '--worktree', '--', 'base'], f.repo, { signal, settleAfterExit: true }),
      f.pidFile,
    );
    expect(f.base()).toBe('second\n');
    expect(settled.holderAlive).toBe(true);
    expect(settled.elapsedMs).toBeLessThan(4_000);
  });

  it('returns a timed hook run as success when the hook background process never exits', async () => {
    const f = fixture('holder');
    const settled = await settledWhileHolderAlive(
      (signal) => gitExec(hookRunArgs(f.head), f.repo, { timeoutMs: 1_500, signal, settleAfterExit: true }),
      f.pidFile,
    );
    expect(settled.result).toEqual({ stdout: '', stderr: '' });
    expect(settled.holderAlive).toBe(true);
  });

  it('keeps the exit code and output git reported when a failing hook left a background process', async () => {
    const plain = fixture('fail');
    const expected = await failureOf(gitExec(hookRunArgs(plain.head), plain.repo));
    const f = fixture('fail-holder');
    const startedAt = Date.now();
    const error = await failureOf(gitExec(hookRunArgs(f.head), f.repo, { signal: AbortSignal.timeout(8_000), settleAfterExit: true }));
    const elapsedMs = Date.now() - startedAt;
    const pid = f.holder();
    expect(expected).toBeInstanceOf(GitExecError);
    expect(expected!.exitCode).not.toBe(0);
    expect(error).toBeInstanceOf(GitExecError);
    expect(error!.exitCode).toBe(expected!.exitCode);
    expect(error!.stderr).toBe(expected!.stderr);
    expect(expected!.stderr).toContain('hook-failed');
    expect(pid !== null && isAlive(pid)).toBe(true);
    expect(elapsedMs).toBeLessThan(4_000);
  });

  it('keeps the hook output git produced before the background process took over the pipes', async () => {
    const plain = fixture('echo');
    const expected = await gitExec(hookRunArgs(plain.head), plain.repo);
    const f = fixture('echo-holder');
    const settled = await settledWhileHolderAlive(
      (signal) => gitExec(hookRunArgs(f.head), f.repo, { signal, settleAfterExit: true }),
      f.pidFile,
    );
    expect(settled.result).toEqual(expected);
    expect(`${expected.stdout}${expected.stderr}`).toContain('hook-stdout-line');
    expect(`${expected.stdout}${expected.stderr}`).toContain('hook-stderr-line');
    expect(settled.holderAlive).toBe(true);
  });

  it('settles an opted-in checkout before the background hook writes more output', async () => {
    const f = fixture('late-holder');
    f.dirty();
    const started = await settledWhileHolderAlive((signal) => gitExec(['checkout', 'HEAD', '--', 'base'], f.repo, {
      signal,
      settleAfterExit: true,
    }), f.pidFile);
    expect(f.base()).toBe('second\n');
    expect(started.holderAlive).toBe(true);
    fs.writeFileSync(f.pidFile + '.release', '');
    await vi.waitFor(() => expect(fs.existsSync(f.pidFile + '.written')).toBe(true));
    expect(started.result).toEqual({ stdout: '', stderr: '' });
  });

  it('still reports a real timeout while git itself is still running', async () => {
    const f = fixture('blocking');
    f.dirty();
    const startedAt = Date.now();
    const error = await failureOf(
      gitExec(['checkout', '--no-recurse-submodules', 'HEAD', '--', 'base'], f.repo, { timeoutMs: 1_500, settleAfterExit: true }),
    );
    const elapsedMs = Date.now() - startedAt;
    expect(error).toBeInstanceOf(GitExecError);
    expect(error!.timedOut).toBe(true);
    expect(error!.aborted).toBe(false);
    expect(elapsedMs).toBeGreaterThanOrEqual(1_400);
    expect(elapsedMs).toBeLessThan(8_000);
  });
});
