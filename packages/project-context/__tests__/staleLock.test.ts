import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  cpSync,
  openSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInit } from '../src/commands/init.js';
import { runRefresh } from '../src/commands/refresh.js';
import { runUpdate } from '../src/commands/update.js';
import { resolvePaths } from '../src/config.js';
import { makeFrontmatter, writeKnowledgeFile } from '../src/knowledge.js';
import { rebuildManifestFromDisk, writeManifest } from '../src/manifest.js';

const commands = ['init', 'update', 'refresh'] as const;
type Command = (typeof commands)[number];
const workers = ['update', 'refresh'] as const;

const HOUR = 3600;

const hookSource = `
import fs from 'node:fs';
import path from 'node:path';
const mode = process.env.PCTX_LOCK_HOOK;
const pause = new Int32Array(new SharedArrayBuffer(4));
let fired = false;
for (const name of ['unlinkSync', 'rmSync', 'renameSync']) {
  const real = fs[name];
  fs[name] = (target, ...rest) => {
    if (fired || path.basename(String(target)) !== '.lock') return real(target, ...rest);
    fired = true;
    if (mode === 'pause-before-removal') {
      fs.writeFileSync(process.env.PCTX_PAUSED, '');
      const end = Date.now() + 15000;
      while (!fs.existsSync(process.env.PCTX_RESUME) && Date.now() < end) Atomics.wait(pause, 0, 0, 20);
    }
    const result = real(target, ...rest);
    if (mode === 'writer-after-removal') fs.writeFileSync(target, 'held by writer', { flag: 'wx' });
    return result;
  };
}
if (mode === 'replace-lock-at-manifest') {
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (path.basename(String(to)) === 'manifest.yaml') {
      const lock = path.join(path.dirname(String(to)), '.lock');
      fs.rmSync(lock, { force: true });
      fs.writeFileSync(lock, 'held by writer', { flag: 'wx' });
    }
    return rename(from, to);
  };
}
if (mode === 'exit-before-link' || mode === 'exit-after-link' || mode === 'no-hardlink') {
  const link = fs.linkSync;
  fs.linkSync = (from, to) => {
    if (path.basename(String(to)) !== '.lock') return link(from, to);
    if (mode === 'exit-before-link') process.exit(0);
    if (mode === 'no-hardlink') throw Object.assign(new Error('link EPERM'), { code: 'EPERM' });
    link(from, to);
    process.exit(0);
  };
}
const undeletable = process.env.PCTX_UNDELETABLE;
if (undeletable) {
  for (const name of ['unlinkSync', 'rmSync']) {
    const real = fs[name];
    fs[name] = (target, ...rest) => {
      const base = path.basename(String(target));
      const draft = base.startsWith('project-context-lock.') && base.endsWith('.tmp');
      const blocked = (undeletable !== 'draft' && base === '.lock') || (undeletable !== 'lock' && draft);
      if (blocked) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      return real(target, ...rest);
    };
  }
}
if (mode === 'unenforced-guard') {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (sql) {
    if (sql !== 'BEGIN IMMEDIATE') return exec.call(this, sql);
  };
}
if (mode === 'stuck-probe') {
  const childProcess = process.getBuiltinModule('node:child_process');
  const spawnSync = childProcess.spawnSync;
  childProcess.spawnSync = (command, args, options) =>
    spawnSync(command, args?.includes('-e') ? ['-e', 'setTimeout(() => {}, 60000)'] : args, options);
}
`;

function fixture(t: TestContext) {
  const cwd = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'pctx-stale-lock-')));
  const children: ChildProcess[] = [];
  const holdPath = path.join(cwd, 'hold');
  t.after(async () => {
    rmSync(holdPath, { force: true });
    for (const child of children) if (child.exitCode === null) child.kill('SIGKILL');
    // real-wait: killed child processes need time to release the temporary repo
    await delay(200);
    rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const globalConfig = path.join(cwd, 'empty.gitconfig');
  writeFileSync(globalConfig, '');
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ALLOW_PROTOCOL: 'file',
  };
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  git('init', '--quiet');
  git('config', '--local', 'user.name', 'Project Context Test');
  git('config', '--local', 'user.email', 'pctx@example.invalid');
  git('commit', '--quiet', '--allow-empty', '-m', 'Baseline');

  const paths = resolvePaths(cwd);
  writeKnowledgeFile(
    path.join(paths.modulesDir, 'math.md'),
    makeFrontmatter({ id: 'math', type: 'module', covers: ['math.ts'], head: git('rev-parse', 'HEAD') }),
    '# Math\n',
  );
  writeManifest(paths.manifestPath, rebuildManifestFromDisk(paths));
  writeFileSync(path.join(cwd, 'math.ts'), 'export const answer = 42;\n');
  git('add', '--', 'math.ts');
  git('commit', '--quiet', '-m', 'Update math');

  const callsPath = path.join(cwd, 'calls.log');
  writeFileSync(
    path.join(cwd, 'claude-stub.cjs'),
    `#!/usr/bin/env node
const fs = require('node:fs');
process.stdin.resume();
process.stdin.on('end', () => {
  fs.appendFileSync(${JSON.stringify(callsPath)}, 'call\\n');
  const started = Date.now();
  const finish = () => {
    if (fs.existsSync(${JSON.stringify(holdPath)}) && Date.now() - started < 20000) return setTimeout(finish, 20);
    console.log('# Updated Math');
  };
  finish();
});
`,
    { mode: 0o755 },
  );
  const adapter = process.platform === 'win32' ? 'node claude-stub.cjs' : './claude-stub.cjs';
  writeFileSync(
    paths.configPath,
    `agent: claude-code\nagent_options:\n  command: ${adapter}\nmodule_roots:\n  - pkg/*\n`,
  );
  mkdirSync(path.join(cwd, 'pkg', 'a'), { recursive: true });
  writeFileSync(path.join(cwd, 'pkg', 'a', 'index.ts'), 'export {};\n');

  const hookPath = path.join(cwd, 'lock-hook.mjs');
  writeFileSync(hookPath, hookSource);
  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
  const argv = (command: Command, extra: string[]) => [
    '--import',
    import.meta.resolve('tsx'),
    '--import',
    pathToFileURL(hookPath).href,
    cli,
    command,
    ...(command === 'refresh' ? ['--all'] : []),
    ...extra,
  ];

  const start = (command: Command, hook: Record<string, string> = {}, at = cwd) => {
    const child = spawn(process.execPath, argv(command, []), { cwd: at, env: { ...env, ...hook } });
    children.push(child);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    const done = new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) =>
      child.on('close', (status) => resolve({ status, stdout, stderr })),
    );
    return { child, done, exited: () => child.exitCode !== null || child.signalCode !== null };
  };

  const cliRun = (args: string[], hook: Record<string, string> = {}, at = cwd) =>
    spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), cli, ...args], {
      cwd: at,
      env: { ...env, ...hook },
      encoding: 'utf8',
      timeout: 30_000,
    });

  const run = (command: Command, hook: Record<string, string> = {}, ...extra: string[]) =>
    spawnSync(process.execPath, argv(command, extra), {
      cwd,
      env: { ...env, ...hook },
      encoding: 'utf8',
      timeout: 30_000,
    });

  const calls = () => (existsSync(callsPath) ? readFileSync(callsPath, 'utf8').trim().split('\n').length : 0);
  const lock = () => (existsSync(paths.lockPath) ? readFileSync(paths.lockPath, 'utf8') : null);
  const writeLock = (content: string, ageSeconds: number) => {
    writeFileSync(paths.lockPath, content);
    const time = Date.now() / 1000 - ageSeconds;
    utimesSync(paths.lockPath, time, time);
  };

  const initialized = () => existsSync(path.join(paths.modulesDir, 'pkg--a.md'));

  return { cwd, env, git, paths, start, run, cliRun, calls, lock, writeLock, holdPath, initialized };
}

async function until(condition: () => boolean, label: string) {
  const end = Date.now() + 15_000;
  while (!condition()) {
    assert.ok(Date.now() < end, `timed out waiting for ${label}`);
    // real-wait: polls files written by separate processes
    await delay(20);
  }
}

type Fixture = ReturnType<typeof fixture>;
type Result = { status: number | null; stdout: string; stderr: string };

const guardPath = (f: Fixture) => path.join(f.cwd, '.git', 'project-context-lock.db');

const probeSource = `const { DatabaseSync } = require('node:sqlite');
try { new DatabaseSync(process.argv[1]).exec('BEGIN IMMEDIATE'); process.stdout.write('free'); }
catch (error) { process.stdout.write((error.errcode & 0xff) === 5 ? 'busy' : 'error'); }`;

const guardState = (f: Fixture) =>
  spawnSync(process.execPath, ['--no-warnings', '-e', probeSource, guardPath(f)], { encoding: 'utf8' }).stdout;

const hintFor = (lockPath: string) => `Lock file: ${lockPath}. It cannot be cleared automatically.`;

const pauseBeforeRemoval = (cwd: string) => ({
  PCTX_LOCK_HOOK: 'pause-before-removal',
  PCTX_PAUSED: path.join(cwd, 'paused'),
  PCTX_RESUME: path.join(cwd, 'resume'),
});

function crash(f: Fixture, command: Command): string {
  const result = f.run(command, { PCTX_LOCK_HOOK: 'exit-after-link' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.calls(), 0);
  const content = f.lock();
  assert.ok(content, 'the crashed run left no lock');
  return content;
}

const rewrite = (content: string, patch: Record<string, unknown>) =>
  JSON.stringify({ ...JSON.parse(content), ...patch });

function assertRan(f: Fixture, command: Command, result: Result, calls = 1) {
  assert.equal(result.status, 0, result.stderr);
  if (command === 'init') assert.equal(f.initialized(), true);
  else assert.equal(f.calls(), calls, result.stdout);
  assert.equal(f.lock(), null);
}

function assertBlocked(command: Command, result: Result) {
  assert.match(result.stdout + result.stderr, /lock held/);
  if (command === 'init') assert.notEqual(result.status, 0);
  else assert.equal(result.status, 0, result.stderr);
}

async function holding(f: Fixture, command: Command, hook: Record<string, string> = {}) {
  if (command === 'init') {
    const holder = f.start(command, { ...hook, ...pauseBeforeRemoval(f.cwd) });
    await until(() => existsSync(path.join(f.cwd, 'paused')) || holder.exited(), 'init to reach its release');
    assert.equal(holder.exited(), false);
    return { holder, finish: () => writeFileSync(path.join(f.cwd, 'resume'), '') };
  }
  writeFileSync(f.holdPath, '');
  const holder = f.start(command, hook);
  await until(() => f.calls() === 1 || holder.exited(), 'the holder to reach the adapter');
  assert.equal(holder.exited(), false);
  return { holder, finish: () => rmSync(f.holdPath) };
}

for (const command of commands) {
  test(`${command} recovers the lock left by a crashed ${command}`, (t) => {
    const f = fixture(t);
    const left = crash(f, command);
    assert.equal(left.includes(hostname()), false, left);
    assert.equal(left.includes(path.basename(f.cwd)), false, left);

    assertRan(f, command, f.run(command));
  });

  test(`${command} recovers a crashed lock whose process number now belongs to another process`, (t) => {
    const f = fixture(t);
    f.writeLock(rewrite(crash(f, command), { pid: process.pid }), 24 * 7 * HOUR);

    assertRan(f, command, f.run(command));
  });

  test(`${command} recovers after a running ${command} is killed`, async (t) => {
    const f = fixture(t);
    const { holder } = await holding(f, command);
    holder.child.kill('SIGKILL');
    await until(holder.exited, 'the holder to die');
    assert.notEqual(f.lock(), null);
    rmSync(f.holdPath, { force: true });

    assertRan(f, command, f.run(command), command === 'init' ? 0 : 2);
  });

  test(`${command} leaves nothing behind when it dies before the lock appears`, (t) => {
    const f = fixture(t);
    const result = f.run(command, { PCTX_LOCK_HOOK: 'exit-before-link' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(f.lock(), null);

    assertRan(f, command, f.run(command));
  });

  for (const [name, prepare] of [
    ['an old empty lock', (f: Fixture) => f.writeLock('', 48 * HOUR)],
    ['a freshly created empty lock', (f: Fixture) => f.writeLock('', 0)],
    ['a text lock', (f: Fixture) => f.writeLock('held by writer', 24 * 7 * HOUR)],
    ['a crashed lock from another host', (f: Fixture) => f.writeLock(rewrite(crash(f, command), { host: 'another' }), 48 * HOUR)],
    ['a crashed lock made under another guard', (f: Fixture) => f.writeLock(rewrite(crash(f, command), { guard: 'elsewhere:1' }), 48 * HOUR)],
  ] as const) {
    test(`${command} leaves ${name} in place and says how to remove it`, (t) => {
      const f = fixture(t);
      prepare(f);
      const before = f.lock();

      const result = f.run(command);

      assertBlocked(command, result);
      assert.ok((result.stdout + result.stderr).includes(hintFor(f.paths.lockPath)), result.stdout + result.stderr);
      assert.equal(f.calls(), 0);
      assert.equal(f.initialized(), false);
      assert.equal(f.lock(), before);
    });
  }

  test(`${command} holds both locks for its whole run`, async (t) => {
    const f = fixture(t);
    const { holder, finish } = await holding(f, command);
    const held = f.lock();
    const old = Date.now() / 1000 - 24 * 7 * HOUR;
    utimesSync(f.paths.lockPath, old, old);
    if (process.platform !== 'win32') holder.child.kill('SIGSTOP');

    assert.equal(guardState(f), 'busy');
    assert.throws(() => openSync(f.paths.lockPath, 'wx'), { code: 'EEXIST' });
    const contender = f.run(command === 'update' ? 'refresh' : 'update');
    assert.match(contender.stdout, /lock held/);
    assert.equal(contender.stdout.includes('delete that file'), false, contender.stdout);
    assert.equal(f.calls(), command === 'init' ? 0 : 1);
    assert.equal(f.lock(), held);

    if (process.platform !== 'win32') holder.child.kill('SIGCONT');
    finish();
    assert.equal((await holder.done).status, 0);
    assert.equal(f.lock(), null);
  });

  test(`${command} still runs while another process has only opened the guard for reading`, (t) => {
    const f = fixture(t);
    const reader = new DatabaseSync(guardPath(f));
    try {
      reader.exec('BEGIN');
      reader.prepare('SELECT name FROM sqlite_master').all();

      assertRan(f, command, f.run(command));
    } finally {
      reader.close();
    }
  });

  test(`${command} leaves a crashed lock in place when the guard is not enforced`, (t) => {
    const f = fixture(t);
    const held = crash(f, command);

    const result = f.run(command, { PCTX_LOCK_HOOK: 'unenforced-guard' });

    assertBlocked(command, result);
    assert.ok((result.stdout + result.stderr).includes(hintFor(f.paths.lockPath)));
    assert.equal(f.lock(), held);
  });

  test(`${command} says how to remove a crashed lock it cannot delete`, (t) => {
    const f = fixture(t);
    const held = crash(f, command);

    const result = f.run(command, { PCTX_UNDELETABLE: 'lock' });

    assertBlocked(command, result);
    assert.ok((result.stdout + result.stderr).includes(hintFor(f.paths.lockPath)), result.stdout + result.stderr);
    assert.equal(f.lock(), held);
    assert.equal(f.calls(), 0);
    assert.equal(f.initialized(), false);
    assertRan(f, command, f.run(command));
  });

  test(`${command} leaves a lock it cannot delete for the next run to recover`, (t) => {
    const f = fixture(t);

    const result = f.run(command, { PCTX_UNDELETABLE: 'lock' });

    assert.equal(result.status, 0, result.stderr);
    assert.notEqual(f.lock(), null);
    assertRan(f, command, f.run(command), command === 'refresh' ? 2 : command === 'update' ? 1 : 0);
  });

  test(`${command} still runs when its draft file cannot be removed`, (t) => {
    const f = fixture(t);

    assertRan(f, command, f.run(command, { PCTX_UNDELETABLE: 'draft' }));
    assertRan(f, command, f.run(command), command === 'refresh' ? 2 : command === 'update' ? 1 : 0);
  });

  test(`${command} recovers a crashed lock when its draft file cannot be removed`, (t) => {
    const f = fixture(t);
    crash(f, command);

    assertRan(f, command, f.run(command, { PCTX_UNDELETABLE: 'draft' }));
  });

  test(`${command} yields to a writer that takes the crashed lock while its draft cannot be removed`, (t) => {
    const f = fixture(t);
    crash(f, command);

    const result = f.run(command, { PCTX_UNDELETABLE: 'draft', PCTX_LOCK_HOOK: 'writer-after-removal' });

    assertBlocked(command, result);
    assert.equal(f.calls(), 0);
    assert.equal(f.initialized(), false);
    assert.equal(f.lock(), 'held by writer');
  });

  test(`${command} exits cleanly and is recovered later when neither lock name can be removed`, (t) => {
    const f = fixture(t);

    const result = f.run(command, { PCTX_UNDELETABLE: 'both' });

    assert.equal(result.status, 0, result.stderr);
    assert.notEqual(f.lock(), null);
    assertRan(f, command, f.run(command), command === 'refresh' ? 2 : command === 'update' ? 1 : 0);
  });

  test(`${command} runs without hard link support`, (t) => {
    const f = fixture(t);

    assertRan(f, command, f.run(command, { PCTX_LOCK_HOOK: 'no-hardlink' }));
  });

  test(`${command} recovers a killed run that could not use a hard link`, async (t) => {
    const f = fixture(t);
    const { holder } = await holding(f, command, command === 'init' ? {} : { PCTX_LOCK_HOOK: 'no-hardlink' });
    holder.child.kill('SIGKILL');
    await until(holder.exited, 'the holder to die');
    rmSync(f.holdPath, { force: true });

    assertRan(f, command, f.run(command, { PCTX_LOCK_HOOK: 'no-hardlink' }), command === 'init' ? 0 : 2);
  });

  test(`${command} cannot take a lock shared with another worktree`, async (t) => {
    const f = fixture(t);
    const other = path.join(f.cwd, 'linked');
    f.git('worktree', 'add', '--quiet', '-b', 'linked', other);
    symlinkSync(path.join(f.cwd, '.cindy'), path.join(other, '.cindy'), 'junction');
    const { holder, finish } = await holding(f, command === 'init' ? 'update' : command);
    const held = f.lock();

    const contender = await f.start(command, {}, other).done;

    assertBlocked(command, contender);
    assert.equal(f.lock(), held);
    finish();
    assert.equal((await holder.done).status, 0);
    assert.equal(f.lock(), null);
  });
}

test('GIT_DIR does not move the guard to another directory', async (t) => {
  const f = fixture(t);
  const other = path.join(f.cwd, 'other.git');
  cpSync(path.join(f.cwd, '.git'), other, { recursive: true });
  const { holder, finish } = await holding(f, 'update', { GIT_DIR: other, GIT_WORK_TREE: f.cwd });

  assert.equal(guardState(f), 'busy');
  finish();
  assert.equal((await holder.done).status, 0);
  assert.equal(f.lock(), null);
});

test('update leaves a crashed lock in place when the guard check does not finish', (t) => {
  const f = fixture(t);
  const held = crash(f, 'update');

  const result = f.run('update', { PCTX_LOCK_HOOK: 'stuck-probe' });

  assertBlocked('update', result);
  assert.equal(f.lock(), held);
});

test('update neither reclaims nor loses exclusion when the guard cannot be opened', (t) => {
  const f = fixture(t);
  const held = crash(f, 'update');
  rmSync(guardPath(f));
  mkdirSync(guardPath(f));

  const blocked = f.run('update');
  assertBlocked('update', blocked);
  assert.equal(f.lock(), held);
  rmSync(f.paths.lockPath);
  assertRan(f, 'update', f.run('update'));
});

for (const command of workers) {
  const other = command === 'update' ? 'refresh' : 'update';

  test(`${command} keeps a lock that replaced its own while it was running`, async (t) => {
    const f = fixture(t);
    const { holder, finish } = await holding(f, command);
    rmSync(f.paths.lockPath);
    writeFileSync(f.paths.lockPath, 'held by writer', { flag: 'wx' });
    finish();

    assert.equal((await holder.done).status, 0);
    assert.equal(f.lock(), 'held by writer');
  });

  test(`${command} and ${other} reclaiming the same crashed lock together run only once`, async (t) => {
    const f = fixture(t);
    crash(f, command);
    writeFileSync(f.holdPath, '');
    const contenders = [f.start(command), f.start(other)];
    await until(() => contenders.some((c) => c.exited()) && f.calls() >= 1, 'one winner and one skip');
    // real-wait: gives a losing process time to reach the adapter if it were wrongly admitted
    await delay(300);
    assert.equal(f.calls(), 1);
    assert.notEqual(f.lock(), null);
    rmSync(f.holdPath);
    const results = await Promise.all(contenders.map((c) => c.done));
    assert.equal(results.filter((r) => /lock held/.test(r.stdout)).length, 1);
    assert.equal(f.lock(), null);
  });

  test(`${other} cannot reclaim while ${command} is about to remove the crashed lock`, async (t) => {
    const f = fixture(t);
    crash(f, command);
    writeFileSync(f.holdPath, '');
    const paused = path.join(f.cwd, 'paused');
    const first = f.start(command, pauseBeforeRemoval(f.cwd));
    await until(() => existsSync(paused) || first.exited(), 'the first reclaimer');
    assert.equal(existsSync(paused), true, 'the first run never tried to remove the crashed lock');
    const second = f.start(other);
    await until(() => second.exited() || f.calls() >= 1, 'the second reclaimer');
    writeFileSync(path.join(f.cwd, 'resume'), '');
    await until(() => f.calls() >= 1, 'a winner');
    // real-wait: gives the resumed process time to reach the adapter if it were wrongly admitted
    await delay(500);
    assert.equal(f.calls(), 1);
    rmSync(f.holdPath);
    await Promise.all([first.done, second.done]);
    assert.equal(f.lock(), null);
  });

  test(`${command} never overwrites a lock created right after it removes a crashed one`, (t) => {
    const f = fixture(t);
    crash(f, command);

    const result = f.run(command, { PCTX_LOCK_HOOK: 'writer-after-removal' });

    assert.equal(result.status, 0, result.stderr);
    assert.equal(f.calls(), 0);
    assert.equal(f.lock(), 'held by writer');
  });

  for (const [name, prepare] of [
    ['an old empty lock', (f: Fixture) => f.writeLock('', 48 * HOUR)],
    ['a crashed lock', (f: Fixture) => void crash(f, command)],
  ] as const) {
    test(`${command} --check-only stays read-only with ${name}`, (t) => {
      const f = fixture(t);
      prepare(f);
      utimesSync(f.paths.contextDir, 1_600_000_000, 1_600_000_000);
      const snapshot = () => ({
        lock: f.lock(),
        lockMtime: statSync(f.paths.lockPath, { bigint: true }).mtimeNs,
        dirMtime: statSync(f.paths.contextDir, { bigint: true }).mtimeNs,
        entries: readdirSync(f.paths.contextDir).sort(),
        gitDir: readdirSync(path.join(f.cwd, '.git')).sort(),
      });
      const before = snapshot();

      const result = f.run(command, {}, '--check-only');

      assert.equal(result.status, 0, result.stderr);
      assert.equal(f.calls(), 0);
      assert.deepEqual(snapshot(), before);
    });
  }
}

test('update keeps its own error when its lock cannot be removed', (t) => {
  const f = fixture(t);
  writeManifest(f.paths.manifestPath, []);

  const result = f.run('update', { PCTX_UNDELETABLE: 'both' });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Manifest is empty/);
  assert.equal(result.stderr.includes('EPERM'), false, result.stderr);
  assert.notEqual(f.lock(), null);
});

test('init keeps a lock that replaced its own while it was running', (t) => {
  const f = fixture(t);

  const result = f.run('init', { PCTX_LOCK_HOOK: 'replace-lock-at-manifest' });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.lock(), 'held by writer');
});

test('update recovers after a running init is killed', async (t) => {
  const f = fixture(t);
  const { holder } = await holding(f, 'init');
  holder.child.kill('SIGKILL');
  await until(holder.exited, 'the holder to die');
  assert.notEqual(f.lock(), null);

  assertRan(f, 'update', f.run('update'));
});

for (const [first, second] of [['init', 'update'], ['update', 'init']] as const) {
  test(`${second} cannot reclaim while ${first} is about to remove the crashed lock`, async (t) => {
    const f = fixture(t);
    crash(f, first);
    const paused = path.join(f.cwd, 'paused');
    const holder = f.start(first, pauseBeforeRemoval(f.cwd));
    await until(() => existsSync(paused) || holder.exited(), 'the first reclaimer');
    assert.equal(existsSync(paused), true, 'the first run never tried to remove the crashed lock');

    const contender = f.run(second);

    assert.match(contender.stdout + contender.stderr, /lock held/);
    assert.equal(f.calls(), 0);
    assert.equal(f.initialized(), false);
    writeFileSync(path.join(f.cwd, 'resume'), '');
    assert.equal((await holder.done).status, 0);
    assert.equal(f.lock(), null);
  });
}

for (const args of [
  ['--help'],
  ['query', '--files', 'math.ts'],
  ['update', '--check-only'],
  ['refresh', '--all', '--check-only'],
]) {
  test(`${args.join(' ')} does not load the lock database`, (t) => {
    const f = fixture(t);

    const result = f.cliRun(args);

    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr.includes('SQLite'), false, result.stderr);
    assert.equal(existsSync(guardPath(f)), false);
  });
}

test('every failed or blocked run in one process leaves the guard free', async (t) => {
  const f = fixture(t);
  const manifest = rebuildManifestFromDisk(f.paths);
  const packages = path.join(f.cwd, 'pkg');

  writeManifest(f.paths.manifestPath, []);
  await assert.rejects(runUpdate({ cwd: f.cwd }), /Manifest is empty/);
  assert.equal(guardState(f), 'free');
  writeManifest(f.paths.manifestPath, manifest);

  rmSync(packages, { recursive: true });
  await assert.rejects(runInit({ cwd: f.cwd }), /0 modules/);
  assert.equal(guardState(f), 'free');
  mkdirSync(path.join(packages, 'a'), { recursive: true });
  writeFileSync(path.join(packages, 'a', 'index.ts'), 'export {};\n');

  f.writeLock('', 0);
  await assert.rejects(runInit({ cwd: f.cwd }), /lock held/);
  await runUpdate({ cwd: f.cwd });
  await runRefresh({ cwd: f.cwd, all: true });
  assert.equal(guardState(f), 'free');
  rmSync(f.paths.lockPath);

  await runInit({ cwd: f.cwd });
  assert.equal(f.initialized(), true);
  assert.equal(f.lock(), null);
  assert.equal(guardState(f), 'free');
});
