import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  NOTICE_SHOW_AFTER_MS,
  markStartupNoticeStart,
  startupNoticeDone,
  type ChainEnvironment,
} from '../../../desktop/src/main/startupNoticeChain.js';
import { startHostStartupNotice } from './startup-notice.js';

class FakeChild extends EventEmitter {
  pid: number;
  connected = true;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  disconnected = 0;
  kills: Array<NodeJS.Signals | undefined> = [];
  autoExitOnDisconnect: boolean;
  autoExitOnKill: boolean;
  constructor(pid: number, autoExitOnDisconnect = true, autoExitOnKill = true) {
    super();
    this.pid = pid;
    this.autoExitOnDisconnect = autoExitOnDisconnect;
    this.autoExitOnKill = autoExitOnKill;
  }
  disconnect() {
    this.disconnected += 1;
    this.connected = false;
    if (this.autoExitOnDisconnect) {
      queueMicrotask(() => this.finish(0, null));
    }
  }
  kill(signal?: NodeJS.Signals) {
    this.kills.push(signal);
    if (this.autoExitOnKill) queueMicrotask(() => this.finish(null, signal ?? 'SIGTERM'));
    return true;
  }
  finish(code: number | null, signal: NodeJS.Signals | null) {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = code;
    this.signalCode = signal;
    this.connected = false;
    this.emit('exit', code, signal);
  }
}

function makeChain(t: test.TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'host-startup-notice-')));
  t.after(() => {
    startupNoticeDone();
    rmSync(root, { recursive: true, force: true });
  });
  let clock = 1_000_000;
  let updating = false;
  const environment: ChainEnvironment = {
    root, uid: process.getuid?.(), now: () => clock, alive: () => true, updating: () => updating,
  };
  return { root, environment, getClock: () => clock, setClock: (v: number) => { clock = v; }, setUpdating: (v: boolean) => { updating = v; } };
}

test('startHostStartupNotice is a no-op on Linux or when electronBinary is null', async t => {
  const env = makeChain(t);
  markStartupNoticeStart({ region: 'global', platform: 'darwin', text: 'Starting…', startedAt: env.getClock() - 5000, environment: env.environment });
  let spawned = 0;
  const spawnChild = () => { spawned += 1; return new FakeChild(5001) as unknown as ChildProcess; };

  const linux = startHostStartupNotice({
    region: 'global', platform: 'linux', electronBinary: '/bin/electron', scriptPath: '/bin/notice.cjs',
    environment: env.environment, spawnChild,
  });
  assert.equal(linux.pid(), undefined);
  await linux.close();

  const noBinary = startHostStartupNotice({
    region: 'global', platform: 'darwin', electronBinary: null, scriptPath: '/bin/notice.cjs',
    environment: env.environment, spawnChild,
  });
  assert.equal(noBinary.pid(), undefined);
  await noBinary.close();
  assert.equal(spawned, 0);
});

test('startHostStartupNotice waits for 3s, defers during withInspectHold, and awaits child exit on close', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const env = makeChain(t);
  markStartupNoticeStart({ region: 'global', platform: 'darwin', text: 'Starting…', startedAt: env.getClock() - (NOTICE_SHOW_AFTER_MS - 30), environment: env.environment });
  const children: FakeChild[] = [];
  const spawnArgs: string[][] = [];
  const notice = startHostStartupNotice({
    region: 'global', platform: 'darwin', electronBinary: '/bin/electron', scriptPath: '/bin/notice.cjs',
    environment: env.environment,
    spawnChild: (_bin, args) => {
      spawnArgs.push(args);
      const child = new FakeChild(6001, false);
      children.push(child);
      return child as unknown as ChildProcess;
    },
    closeTimeoutMs: 5000,
  });

  assert.equal(notice.pid(), undefined);
  let pidDuringHold: number | undefined;
  await notice.withInspectHold(async () => {
    t.mock.timers.tick(60);
    pidDuringHold = notice.pid();
  });
  assert.equal(pidDuringHold, undefined);
  assert.equal(notice.pid(), 6001);
  assert.equal(children.length, 1);
  assert.ok(spawnArgs[0].includes('--disable-crash-reporter'));
  assert.ok(spawnArgs[0].includes('--disable-breakpad'));
  const profileArg = spawnArgs[0].find(arg => arg.startsWith('--cindy-notice-profile='))!.slice('--cindy-notice-profile='.length);
  mkdirSync(profileArg, { recursive: true });

  let closedResolved = false;
  const closePromise = notice.close().then(() => { closedResolved = true; });
  await Promise.resolve();
  assert.equal(children[0].disconnected, 1);
  assert.equal(closedResolved, false);

  children[0].finish(0, null);
  await closePromise;
  assert.equal(closedResolved, true);
  assert.equal(notice.pid(), undefined);
  assert.equal(existsSync(profileArg), false);
});

test('startHostStartupNotice falls back to SIGKILL when child ignores disconnect, and cleans chain dir when done', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const env = makeChain(t);
  markStartupNoticeStart({ region: 'global', platform: 'win32', text: 'Starting…', startedAt: env.getClock() - 5000, environment: env.environment });
  const children: FakeChild[] = [];
  let chainDir = '';
  const notice = startHostStartupNotice({
    region: 'global', platform: 'win32', electronBinary: 'C:\\electron.exe', scriptPath: 'C:\\notice.cjs',
    environment: env.environment,
    spawnChild: (_bin, args) => {
      chainDir = args.find(arg => arg.startsWith('--cindy-notice-dir='))!.slice('--cindy-notice-dir='.length);
      const child = new FakeChild(7001, false);
      children.push(child);
      return child as unknown as ChildProcess;
    },
    closeTimeoutMs: 30,
  });
  assert.equal(notice.pid(), 7001);
  writeFileSync(join(chainDir, 'done'), '');
  const closing = notice.close();
  t.mock.timers.tick(30);
  await closing;
  assert.deepEqual(children[0].kills, ['SIGKILL']);
  assert.equal(existsSync(chainDir), false);
});

test('startHostStartupNotice bounds close wait after SIGKILL and retains lastSpawned after child exit', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const env = makeChain(t);
  markStartupNoticeStart({ region: 'global', platform: 'win32', text: 'Starting…', startedAt: env.getClock() - 5000, environment: env.environment });
  const children: FakeChild[] = [];
  const notice = startHostStartupNotice({
    region: 'global', platform: 'win32', electronBinary: 'C:\\electron.exe', scriptPath: 'C:\\notice.cjs',
    environment: env.environment,
    spawnChild: () => {
      const child = new FakeChild(7101, false, false);
      children.push(child);
      return child as unknown as ChildProcess;
    },
    closeTimeoutMs: 30,
    killTimeoutMs: 50,
  });
  assert.equal(notice.pid(), 7101);
  assert.equal(notice.lastSpawned?.()?.pid, 7101);

  let settled = false;
  const closing = notice.close().then(() => { settled = true; });
  t.mock.timers.tick(30);
  await Promise.resolve();
  assert.deepEqual(children[0].kills, ['SIGKILL']);
  assert.equal(settled, false);

  t.mock.timers.tick(50);
  await closing;
  assert.equal(settled, true);
  children[0].finish(null, 'SIGKILL');
  assert.equal(notice.pid(), undefined);
  assert.equal(notice.lastSpawned?.()?.pid, 7101);
});
