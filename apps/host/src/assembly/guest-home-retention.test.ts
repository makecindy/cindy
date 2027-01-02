import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import {
  beginAppSessionBoundary,
  commitVolatileAppSession,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import type { ActiveGuestScopesSnapshot, GuestHomeLockRunner } from '../../../desktop/src/main/remote-agent/host/guestHomeRetention.js';
import { saveRemoteAgentLimits } from '../../../desktop/src/main/remote-agent/host/limitsStore.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createProfileHoldNotifier } from '../agent/profile-hold.js';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { createHostDeviceLink } from '../device-link.js';
import { createEventHub } from '../events.mjs';
import {
  createHostGuestHomeRetention,
  wireHostGuestHomeRetention,
  type HostGuestHomeRetentionHandle,
} from './guest-home-retention.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const FIXED_NOW = Date.UTC(2027, 0, 1, 12, 0, 0);

async function writeAgedFile(filePath: string, content: string, ageDays: number, now = FIXED_NOW): Promise<void> {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await fsp.writeFile(filePath, content, 'utf8');
  const mtime = new Date(now - ageDays * DAY_MS);
  await fsp.utimes(filePath, mtime, mtime);
}

async function waitFor(check: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    // real-wait: poll filesystem watcher and async retention sweep completion
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function setupHostRetentionEnv(
  t: TestContext,
  options: {
    ownerId?: string;
    activeScopes?: () => ActiveGuestScopesSnapshot | null;
    withGuestHomeLock?: GuestHomeLockRunner;
    inspectLstat?: (targetPath: string) => Promise<fs.Stats>;
    removeFile?: (filePath: string) => Promise<void>;
    initialDelayMs?: number;
    intervalMs?: number;
    watchPollIntervalMs?: number;
    now?: () => number;
  } = {},
) {
  const profileDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-guest-ret-')));
  const ownerId = options.ownerId ?? `owner-ret-${randomUUID().slice(0, 8)}`;
  configureAppDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  const ownerDir = ownerScopedUserDataPath();
  fs.mkdirSync(ownerDir, { recursive: true, mode: 0o700 });
  const limitsFile = path.join(ownerDir, 'remote-agent-limits.json');
  const guestHomesRoot = path.join(profileDir, 'remote-agent', 'guest-homes');

  let held = false;
  const profileHolds = createProfileHoldNotifier();
  const writableListeners = new Set<() => void>();
  const hub = createEventHub();

  const handle: HostGuestHomeRetentionHandle = createHostGuestHomeRetention({
    profileDir,
    isHeld: () => held,
    onProfileHold: listener => profileHolds.subscribe(listener),
    addHoldReleaseGate: gate => profileHolds.addReleaseGate(gate),
    onProfileWritable: listener => {
      writableListeners.add(listener);
      return () => { writableListeners.delete(listener); };
    },
    onAuthChanged: listener => hub.subscribe((event: { type?: string }) => {
      if (event.type === 'auth_changed') listener();
    }),
    activeGuestScopes: options.activeScopes ?? (() => ({ guestDirs: new Set<string>(), nativeIds: new Set<string>() })),
    withGuestHomeLock: options.withGuestHomeLock ?? ((_name, fn) => fn()),
    inspectLstat: options.inspectLstat,
    removeFile: options.removeFile,
    now: options.now ?? (() => FIXED_NOW),
    initialDelayMs: options.initialDelayMs ?? 60 * 60 * 1000,
    intervalMs: options.intervalMs ?? 6 * 60 * 60 * 1000,
    watchPollIntervalMs: options.watchPollIntervalMs,
  });

  t.after(async () => {
    await handle.close();
    try { fs.chmodSync(limitsFile, 0o600); } catch { }
    commitVolatileAppSession('signed-out', null, true);
    configureHostOwner({ userDataDir: profileDir, ownerId: null });
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  return {
    profileDir,
    ownerId,
    ownerDir,
    limitsFile,
    guestHomesRoot,
    profileHolds,
    writableListeners,
    hub,
    handle,
    setHeld(next: boolean) {
      held = next;
      if (next) {
        profileHolds.notify();
      } else {
        for (const listener of [...writableListeners]) listener();
      }
    },
    writeLimits(value: Record<string, unknown>) {
      fs.writeFileSync(limitsFile, JSON.stringify(value), { mode: 0o600 });
    },
  };
}

test('cleans expired directories in the shared remote-agent/guest-homes root while preserving active and unexpired ones', async t => {
  const activeGuestDirs = new Set<string>(['guest-active']);
  const activeNativeIds = new Set<string>(['keep-native-1234']);
  const f = setupHostRetentionEnv(t, {
    activeScopes: () => ({ guestDirs: activeGuestDirs, nativeIds: activeNativeIds }),
  });

  const expiredDir = path.join(f.guestHomesRoot, 'guest-expired');
  const freshDir = path.join(f.guestHomesRoot, 'guest-fresh');
  const activeDir = path.join(f.guestHomesRoot, 'guest-active');
  const activeNativeFile = path.join(activeDir, 'codex', 'sessions', '2026', '10', 'rollout-keep-native-1234.jsonl');

  await writeAgedFile(path.join(expiredDir, 'codex', 'sessions', '2026', '10', 'rollout-old.jsonl'), 'old', 10);
  await writeAgedFile(path.join(freshDir, 'codex', 'sessions', '2027', '01', 'rollout-fresh.jsonl'), 'fresh', 1);
  await writeAgedFile(activeNativeFile, 'active-turn', 10);
  await writeAgedFile(path.join(activeDir, 'codex', 'state_5.sqlite'), 'state', 10);

  f.writeLimits({
    perDevice: 16,
    total: 64,
    idleMinutes: 30,
    guestHomeRetentionEnabled: true,
    guestHomeRetentionDays: 3,
  });

  const result = await f.handle.trigger();
  assert.ok(result);
  assert.equal(result.removedGuestDirs, 1);
  assert.equal(fs.existsSync(expiredDir), false);
  assert.equal(fs.existsSync(freshDir), true);
  assert.equal(fs.existsSync(activeDir), true);
  assert.equal(fs.existsSync(activeNativeFile), true);
});

test('never deletes expired guest homes when retention is disabled in settings', async t => {
  const f = setupHostRetentionEnv(t);
  const expiredDir = path.join(f.guestHomesRoot, 'guest-expired-disabled');
  await writeAgedFile(path.join(expiredDir, 'codex', 'sessions', '2026', '10', 'rollout-old.jsonl'), 'old', 30);

  f.writeLimits({
    perDevice: 16,
    total: 64,
    idleMinutes: 30,
    guestHomeRetentionEnabled: false,
    guestHomeRetentionDays: 1,
  });

  assert.equal(await f.handle.trigger(), null);
  assert.equal(fs.existsSync(expiredDir), true);
});

test('never deletes expired guest homes when remote-agent-limits.json is malformed or unreadable', async t => {
  const f = setupHostRetentionEnv(t);
  const expiredDir = path.join(f.guestHomesRoot, 'guest-expired-unreadable');
  await writeAgedFile(path.join(expiredDir, 'codex', 'sessions', '2026', '10', 'rollout-old.jsonl'), 'old', 30);

  fs.writeFileSync(f.limitsFile, '{broken-json', { mode: 0o600 });
  assert.equal(await f.handle.trigger(), null);
  assert.equal(fs.existsSync(expiredDir), true);

  f.writeLimits({
    perDevice: 16,
    total: 64,
    idleMinutes: 30,
    guestHomeRetentionEnabled: true,
    guestHomeRetentionDays: 1,
  });
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    fs.chmodSync(f.limitsFile, 0o000);
    try {
      assert.equal(await f.handle.trigger(), null);
      assert.equal(fs.existsSync(expiredDir), true);
    } finally {
      fs.chmodSync(f.limitsFile, 0o600);
    }
  }
});

test('takes effect without restart on both cross-process disk updates and in-process saveRemoteAgentLimits', async t => {
  const f = setupHostRetentionEnv(t, { watchPollIntervalMs: 250 });
  const expiredByFileWatch = path.join(f.guestHomesRoot, 'guest-expired-watch');
  const expiredBySave = path.join(f.guestHomesRoot, 'guest-expired-save');
  await writeAgedFile(path.join(expiredByFileWatch, 'codex', 'sessions', '2026', '10', 'rollout-1.jsonl'), 'old1', 10);

  f.writeLimits({
    perDevice: 16,
    total: 64,
    idleMinutes: 30,
    guestHomeRetentionEnabled: false,
    guestHomeRetentionDays: -1,
  });
  assert.equal(fs.existsSync(expiredByFileWatch), true);

  f.writeLimits({
    perDevice: 16,
    total: 64,
    idleMinutes: 30,
    guestHomeRetentionEnabled: true,
    guestHomeRetentionDays: 1,
  });
  await waitFor(() => !fs.existsSync(expiredByFileWatch), 'cross-process file write triggers cleanup without restart');

  await saveRemoteAgentLimits({ guestHomeRetentionEnabled: false, guestHomeRetentionDays: -1 });
  await writeAgedFile(path.join(expiredBySave, 'codex', 'sessions', '2026', '10', 'rollout-2.jsonl'), 'old2', 10);
  assert.equal(await f.handle.trigger(), null);
  assert.equal(fs.existsSync(expiredBySave), true);

  await saveRemoteAgentLimits({ guestHomeRetentionEnabled: true, guestHomeRetentionDays: 2 });
  await waitFor(() => !fs.existsSync(expiredBySave), 'saveRemoteAgentLimits triggers cleanup without restart');
});

test('stops and waits for in-flight deletion on profile hold, and resumes when Desktop releases the profile', async t => {
  const firstEntered = Promise.withResolvers<void>();
  const allowFirstFinish = Promise.withResolvers<void>();
  const lockedNames: string[] = [];

  const f = setupHostRetentionEnv(t, {
    withGuestHomeLock: async (name, fn) => {
      lockedNames.push(name);
      if (lockedNames.length === 1) {
        firstEntered.resolve();
        await allowFirstFinish.promise;
      }
      return fn();
    },
  });

  const dirA = path.join(f.guestHomesRoot, 'guest-hold-a');
  const dirB = path.join(f.guestHomesRoot, 'guest-hold-b');
  await writeAgedFile(path.join(dirA, 'codex', 'sessions', '2026', '10', 'rollout-a.jsonl'), 'a', 15);
  await writeAgedFile(path.join(dirB, 'codex', 'sessions', '2026', '10', 'rollout-b.jsonl'), 'b', 15);
  f.writeLimits({
    perDevice: 16,
    total: 64,
    idleMinutes: 30,
    guestHomeRetentionEnabled: true,
    guestHomeRetentionDays: 1,
  });

  const sweepPromise = f.handle.trigger();
  await firstEntered.promise;

  f.setHeld(true);
  let releaseGateResolved = false;
  const releaseGate = f.profileHolds.mayRelease().then(ok => {
    releaseGateResolved = true;
    return ok;
  });
  let idleResolved = false;
  const idleWait = f.handle.whenIdle().then(() => { idleResolved = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(releaseGateResolved, false);
  assert.equal(idleResolved, false);

  allowFirstFinish.resolve();
  assert.equal(await releaseGate, true);
  await idleWait;
  await sweepPromise;

  assert.equal(lockedNames.length, 1);
  assert.equal(fs.existsSync(dirA), true);
  assert.equal(fs.existsSync(dirB), true);

  f.setHeld(false);
  await f.handle.trigger();
  assert.equal(fs.existsSync(dirA), false);
  assert.equal(fs.existsSync(dirB), false);
});

test('stops and waits for in-flight deletion on account switch and Host shutdown', async t => {
  const entered = Promise.withResolvers<void>();
  const releaseLock = Promise.withResolvers<void>();
  let holdLock = true;
  const lockedNames: string[] = [];

  const profileDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-ret-life-')));
  const ownerA = `owner-a-${randomUUID().slice(0, 8)}`;
  const ownerB = `owner-b-${randomUUID().slice(0, 8)}`;
  configureAppDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: ownerA });
  const ownerADir = ownerScopedUserDataPath();
  fs.mkdirSync(ownerADir, { recursive: true, mode: 0o700 });
  const guestHomesRoot = path.join(profileDir, 'remote-agent', 'guest-homes');

  const profileHolds = createProfileHoldNotifier();
  const profileWritableListeners = new Set<() => void>();
  const eventHub = createEventHub();
  const services = {
    profileDir,
    hostWriteRefusal: () => null,
    profileHolds,
    profileWritableListeners,
    eventHub,
    deviceLink: () => ({
      remoteAgentGuestHomes: {
        activeGuestScopes: () => ({ guestDirs: new Set<string>(), nativeIds: new Set<string>() }),
        withGuestHomeLock: async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
          lockedNames.push(name);
          if (holdLock) {
            holdLock = false;
            entered.resolve();
            await releaseLock.promise;
          }
          return fn();
        },
      },
    }),
    hostLog: { info() {}, warn() {} },
  };
  const handle = wireHostGuestHomeRetention(services, { isHeldForDesktop: () => false });

  t.after(async () => {
    await handle.close();
    commitVolatileAppSession('signed-out', null, true);
    configureHostOwner({ userDataDir: profileDir, ownerId: null });
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  const dir1 = path.join(guestHomesRoot, 'guest-owner-1');
  const dir2 = path.join(guestHomesRoot, 'guest-owner-2');
  await writeAgedFile(path.join(dir1, 'codex', 'sessions', '2026', '10', 'rollout-1.jsonl'), '1', 20, Date.now());
  await writeAgedFile(path.join(dir2, 'codex', 'sessions', '2026', '10', 'rollout-2.jsonl'), '2', 20, Date.now());
  fs.writeFileSync(path.join(ownerADir, 'remote-agent-limits.json'), JSON.stringify({
    perDevice: 16,
    total: 64,
    idleMinutes: 30,
    guestHomeRetentionEnabled: true,
    guestHomeRetentionDays: 1,
  }), { mode: 0o600 });

  const sweep = handle.trigger();
  await entered.promise;

  const endBoundary = beginAppSessionBoundary();
  let retired = false;
  const retiring = handle.retire().then(() => { retired = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(retired, false);

  releaseLock.resolve();
  await retiring;
  await sweep;
  assert.equal(lockedNames.length, 1);
  assert.equal(fs.existsSync(dir1), true);
  assert.equal(fs.existsSync(dir2), true);

  configureHostOwner({ userDataDir: profileDir, ownerId: ownerB });
  endBoundary();
  eventHub.publish({ type: 'auth_changed' });

  assert.equal(await handle.trigger(), null);
  assert.equal(fs.existsSync(dir1), true);

  const ownerBDir = ownerScopedUserDataPath();
  fs.mkdirSync(ownerBDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(ownerBDir, 'remote-agent-limits.json'), JSON.stringify({
    perDevice: 16,
    total: 64,
    idleMinutes: 30,
    guestHomeRetentionEnabled: true,
    guestHomeRetentionDays: 1,
  }), { mode: 0o600 });
  const closeEntered = Promise.withResolvers<void>();
  const allowCloseFinish = Promise.withResolvers<void>();
  holdLock = true;
  const prevLock = services.deviceLink;
  services.deviceLink = () => ({
    remoteAgentGuestHomes: {
      activeGuestScopes: () => ({ guestDirs: new Set<string>(), nativeIds: new Set<string>() }),
      withGuestHomeLock: async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
        lockedNames.push(`close:${name}`);
        if (holdLock) {
          holdLock = false;
          closeEntered.resolve();
          await allowCloseFinish.promise;
        }
        return fn();
      },
    },
  });
  const closeSweep = handle.trigger();
  await closeEntered.promise;
  let closed = false;
  const closing = handle.close().then(() => { closed = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closed, false);
  allowCloseFinish.resolve();
  await closing;
  await closeSweep;
  services.deviceLink = prevLock;
  assert.equal(await handle.trigger(), null);
});

test('never deletes anything while device link or remoteAgentHost is unavailable, preserving long-idle active tasks across disconnect and reconnect', async t => {
  const profileDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-ret-link-')));
  const ownerId = `owner-link-${randomUUID().slice(0, 8)}`;
  configureAppDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  const ownerDir = ownerScopedUserDataPath();
  fs.mkdirSync(ownerDir, { recursive: true, mode: 0o700 });
  const guestHomesRoot = path.join(profileDir, 'remote-agent', 'guest-homes');

  const liveDir = path.join(guestHomesRoot, 'guest-live-old');
  const liveSessionFile = path.join(liveDir, 'codex', 'sessions', '2026', '01', 'rollout-live-session-0001.jsonl');
  const inactiveDir = path.join(guestHomesRoot, 'guest-inactive-old');
  const inactiveFile = path.join(inactiveDir, 'codex', 'sessions', '2026', '01', 'rollout-old.jsonl');
  await writeAgedFile(liveSessionFile, 'long-running-idle-task', 30, Date.now());
  await writeAgedFile(inactiveFile, 'old-inactive', 30, Date.now());

  fs.writeFileSync(path.join(ownerDir, 'remote-agent-limits.json'), JSON.stringify({
    perDevice: 16,
    total: 64,
    idleMinutes: 30,
    guestHomeRetentionEnabled: true,
    guestHomeRetentionDays: 1,
  }), { mode: 0o600 });

  const linkWithoutHost = createHostDeviceLink({
    profileDir,
    worktree: createHostWorktreeLifecycle(profileDir),
    version: 'test',
    sessionInTurn: () => false,
    getWsUrl: () => 'ws://127.0.0.1:9',
    getToken: async () => 'synthetic-host',
    canRegister: () => true,
    invoke: async () => ({ status: 404, body: {} }),
    subscribe: () => () => {},
    createRuntimeSession: async () => { throw new Error('unused'); },
    closeRuntimeSession: async () => {},
    disableShareAvailability: async () => {},
  } as unknown as Parameters<typeof createHostDeviceLink>[0]);

  const activeScopes: ActiveGuestScopesSnapshot = {
    guestDirs: new Set(['guest-live-old']),
    nativeIds: new Set(['live-session-0001']),
  };
  const connectedLink = {
    remoteAgentGuestHomes: {
      activeGuestScopes: () => activeScopes,
      withGuestHomeLock: <T>(_name: string, fn: () => Promise<T>) => fn(),
    },
  };
  let currentLink: {
    remoteAgentGuestHomes: {
      activeGuestScopes(): ActiveGuestScopesSnapshot | null;
      withGuestHomeLock: GuestHomeLockRunner;
    };
  } | null = connectedLink;

  const profileHolds = createProfileHoldNotifier();
  const profileWritableListeners = new Set<() => void>();
  const eventHub = createEventHub();
  const handle = wireHostGuestHomeRetention({
    profileDir,
    hostWriteRefusal: () => null,
    profileHolds,
    profileWritableListeners,
    eventHub,
    deviceLink: () => currentLink,
    hostLog: { info() {}, warn() {} },
  }, { isHeldForDesktop: () => false });

  t.after(async () => {
    await handle.close();
    await linkWithoutHost.stop();
    commitVolatileAppSession('signed-out', null, true);
    configureHostOwner({ userDataDir: profileDir, ownerId: null });
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  assert.equal(linkWithoutHost.remoteAgentGuestHomes.activeGuestScopes(), null);
  let lockExecuted = false;
  await linkWithoutHost.remoteAgentGuestHomes.withGuestHomeLock('guest-live-old', async () => {
    lockExecuted = true;
  });
  assert.equal(lockExecuted, false);

  currentLink = null;
  assert.equal(await handle.trigger(), null);
  assert.equal(fs.existsSync(liveDir), true);
  assert.equal(fs.existsSync(liveSessionFile), true);
  assert.equal(fs.existsSync(inactiveDir), true);

  currentLink = linkWithoutHost;
  assert.equal(await handle.trigger(), null);
  assert.equal(fs.existsSync(liveDir), true);
  assert.equal(fs.existsSync(liveSessionFile), true);
  assert.equal(fs.existsSync(inactiveDir), true);

  currentLink = connectedLink;
  const result = await handle.trigger();
  assert.ok(result);
  assert.equal(result.removedGuestDirs, 1);
  assert.equal(fs.existsSync(liveDir), true);
  assert.equal(fs.existsSync(liveSessionFile), true);
  assert.equal(fs.existsSync(inactiveDir), false);
});

test('interrupts directory deletion after the current file on profile hold without following symlinks, and finishes on next run', async t => {
  const outsideDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-ret-outside-')));
  const outsidePrecious = path.join(outsideDir, 'keep-me.txt');
  fs.writeFileSync(outsidePrecious, 'precious', 'utf8');
  t.after(() => fs.rmSync(outsideDir, { recursive: true, force: true }));

  const firstUnlinkEntered = Promise.withResolvers<void>();
  const allowFirstUnlink = Promise.withResolvers<void>();
  const removedPaths: string[] = [];
  let interceptFirst = true;

  const f = setupHostRetentionEnv(t, {
    removeFile: async filePath => {
      removedPaths.push(filePath);
      if (interceptFirst) {
        interceptFirst = false;
        firstUnlinkEntered.resolve();
        await allowFirstUnlink.promise;
      }
      await fsp.unlink(filePath);
    },
  });

  const guestDir = path.join(f.guestHomesRoot, 'guest-large-hold');
  const files = [
    path.join(guestDir, 'codex', 'sessions', '2026', '01', 'a.jsonl'),
    path.join(guestDir, 'codex', 'sessions', '2026', '01', 'b.jsonl'),
    path.join(guestDir, 'codex', 'sessions', '2026', '02', 'c.jsonl'),
    path.join(guestDir, 'pi-sessions', 'ws', 'd.jsonl'),
  ];
  for (const file of files) await writeAgedFile(file, 'expired-content', 20);
  const linkPath = path.join(guestDir, 'outside-link');
  await fsp.symlink(outsideDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
  const oldTime = new Date(FIXED_NOW - 20 * DAY_MS);
  try { await fsp.lutimes(linkPath, oldTime, oldTime); } catch { }

  f.writeLimits({
    perDevice: 16,
    total: 64,
    idleMinutes: 30,
    guestHomeRetentionEnabled: true,
    guestHomeRetentionDays: 1,
  });

  const sweepPromise = f.handle.trigger();
  await firstUnlinkEntered.promise;

  f.setHeld(true);
  let gateDone = false;
  const gate = f.profileHolds.mayRelease().then(ok => {
    gateDone = true;
    return ok;
  });
  let idleDone = false;
  const idle = f.handle.whenIdle().then(() => { idleDone = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(gateDone, false);
  assert.equal(idleDone, false);

  allowFirstUnlink.resolve();
  assert.equal(await gate, true);
  await idle;
  await sweepPromise;

  assert.equal(removedPaths.length, 1);
  assert.equal(fs.existsSync(guestDir), true);
  const remainingCount = files.filter(file => fs.existsSync(file)).length;
  assert.ok(remainingCount >= files.length - 1);
  assert.equal(fs.existsSync(outsidePrecious), true);

  f.setHeld(false);
  const secondResult = await f.handle.trigger();
  assert.ok(secondResult);
  assert.equal(secondResult.removedGuestDirs, 1);
  assert.equal(fs.existsSync(guestDir), false);
  assert.equal(fs.existsSync(outsidePrecious), true);
});

test('interrupts directory deletion after the current file on Host shutdown, and a restarted Host cleans the rest', async t => {
  const firstUnlinkEntered = Promise.withResolvers<void>();
  const allowFirstUnlink = Promise.withResolvers<void>();
  const removedPaths: string[] = [];
  let interceptFirst = true;

  const f = setupHostRetentionEnv(t, {
    removeFile: async filePath => {
      removedPaths.push(filePath);
      if (interceptFirst) {
        interceptFirst = false;
        firstUnlinkEntered.resolve();
        await allowFirstUnlink.promise;
      }
      await fsp.unlink(filePath);
    },
  });

  const guestDir = path.join(f.guestHomesRoot, 'guest-large-shutdown');
  const files = [
    path.join(guestDir, 'codex', 'sessions', '2026', '01', 'f1.jsonl'),
    path.join(guestDir, 'codex', 'sessions', '2026', '01', 'f2.jsonl'),
    path.join(guestDir, 'codex', 'sessions', '2026', '01', 'f3.jsonl'),
  ];
  for (const file of files) await writeAgedFile(file, 'expired-shutdown', 20);
  f.writeLimits({
    perDevice: 16,
    total: 64,
    idleMinutes: 30,
    guestHomeRetentionEnabled: true,
    guestHomeRetentionDays: 1,
  });

  const sweepPromise = f.handle.trigger();
  await firstUnlinkEntered.promise;

  let closeDone = false;
  const closing = f.handle.close().then(() => { closeDone = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closeDone, false);

  allowFirstUnlink.resolve();
  await closing;
  await sweepPromise;

  assert.equal(removedPaths.length, 1);
  assert.equal(fs.existsSync(guestDir), true);
  assert.equal(files.filter(file => fs.existsSync(file)).length, 2);

  const restarted = createHostGuestHomeRetention({
    profileDir: f.profileDir,
    isHeld: () => false,
    onProfileHold: () => () => {},
    addHoldReleaseGate: () => () => {},
    onProfileWritable: () => () => {},
    onAuthChanged: () => () => {},
    activeGuestScopes: () => ({ guestDirs: new Set<string>(), nativeIds: new Set<string>() }),
    withGuestHomeLock: (_name, fn) => fn(),
    now: () => FIXED_NOW,
    initialDelayMs: 60 * 60 * 1000,
    intervalMs: 6 * 60 * 60 * 1000,
  });
  try {
    const result = await restarted.trigger();
    assert.ok(result);
    assert.equal(result.removedGuestDirs, 1);
    assert.equal(fs.existsSync(guestDir), false);
  } finally {
    await restarted.close();
  }
});

test('refuses to follow symlinks or Windows junctions on remote-agent and remote-agent/guest-homes, then cleans normally once real directories are restored', async t => {
  const outsideRuns = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-ret-out-runs-')));
  const outsideGuestHomes = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-ret-out-gh-')));
  t.after(() => {
    fs.rmSync(outsideRuns, { recursive: true, force: true });
    fs.rmSync(outsideGuestHomes, { recursive: true, force: true });
  });

  const outsideRunsFile = path.join(outsideRuns, 'guest-homes', 'victim-a', 'codex', 'sessions', '2026', '01', 'old.jsonl');
  const outsideGhFile = path.join(outsideGuestHomes, 'victim-b', 'codex', 'sessions', '2026', '01', 'old.jsonl');
  await writeAgedFile(outsideRunsFile, 'keep-a', 100);
  await writeAgedFile(outsideGhFile, 'keep-b', 100);

  const f = setupHostRetentionEnv(t);
  const runsRoot = path.join(f.profileDir, 'remote-agent');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';

  f.writeLimits({
    perDevice: 16,
    total: 64,
    idleMinutes: 30,
    guestHomeRetentionEnabled: true,
    guestHomeRetentionDays: 1,
  });

  const removeDirLink = async (linkPath: string) => {
    if (process.platform === 'win32') await fsp.rmdir(linkPath);
    else await fsp.unlink(linkPath);
  };

  await fsp.symlink(outsideRuns, runsRoot, linkType);
  const runsLinkResult = await f.handle.trigger();
  assert.ok(runsLinkResult);
  assert.equal(runsLinkResult.skipped, true);
  assert.equal(runsLinkResult.removedGuestDirs, 0);
  assert.equal(fs.existsSync(outsideRunsFile), true);
  await removeDirLink(runsRoot);

  await fsp.mkdir(runsRoot, { recursive: true });
  await fsp.symlink(outsideGuestHomes, f.guestHomesRoot, linkType);
  const ghLinkResult = await f.handle.trigger();
  assert.ok(ghLinkResult);
  assert.equal(ghLinkResult.skipped, true);
  assert.equal(ghLinkResult.removedGuestDirs, 0);
  assert.equal(fs.existsSync(outsideGhFile), true);
  await removeDirLink(f.guestHomesRoot);

  const realExpiredDir = path.join(f.guestHomesRoot, 'guest-real-expired');
  await writeAgedFile(path.join(realExpiredDir, 'codex', 'sessions', '2026', '01', 'old.jsonl'), 'real-old', 10);
  const normalResult = await f.handle.trigger();
  assert.ok(normalResult);
  assert.equal(normalResult.skipped, false);
  assert.equal(normalResult.removedGuestDirs, 1);
  assert.equal(fs.existsSync(realExpiredDir), false);
  assert.equal(fs.existsSync(outsideRunsFile), true);
  assert.equal(fs.existsSync(outsideGhFile), true);
});

test('interrupts guest tree inspection on profile hold before entering subdirectories, deletes nothing, and cleans on next run', async t => {
  const firstInspectEntered = Promise.withResolvers<void>();
  const allowFirstInspect = Promise.withResolvers<void>();
  const continuedPastStop = Promise.withResolvers<void>();
  const releaseBlockedInspect = Promise.withResolvers<void>();
  t.after(() => {
    allowFirstInspect.resolve();
    releaseBlockedInspect.resolve();
  });

  const inspectedChildren: string[] = [];
  let interceptActive = true;
  let guestDir = '';

  const f = setupHostRetentionEnv(t, {
    inspectLstat: async targetPath => {
      if (interceptActive && guestDir && targetPath.startsWith(`${guestDir}${path.sep}`)) {
        inspectedChildren.push(targetPath);
        if (inspectedChildren.length === 1) {
          firstInspectEntered.resolve();
          await allowFirstInspect.promise;
        } else {
          continuedPastStop.resolve();
          await releaseBlockedInspect.promise;
        }
      }
      return fsp.lstat(targetPath);
    },
  });

  guestDir = path.join(f.guestHomesRoot, 'guest-inspect-hold');
  const files = [
    path.join(guestDir, 'codex', 'sessions', '2026', '01', 'a.jsonl'),
    path.join(guestDir, 'codex', 'sessions', '2026', '01', 'b.jsonl'),
  ];
  for (const file of files) await writeAgedFile(file, 'expired-inspect-hold', 20);

  f.writeLimits({
    perDevice: 16,
    total: 64,
    idleMinutes: 30,
    guestHomeRetentionEnabled: true,
    guestHomeRetentionDays: 1,
  });

  const sweepPromise = f.handle.trigger();
  await firstInspectEntered.promise;

  f.setHeld(true);
  let gateDone = false;
  const gate = f.profileHolds.mayRelease().then(ok => {
    gateDone = true;
    return ok;
  });
  let idleDone = false;
  const idle = f.handle.whenIdle().then(() => { idleDone = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(gateDone, false);
  assert.equal(idleDone, false);

  allowFirstInspect.resolve();
  const outcome = await Promise.race([
    gate.then(ok => ({ kind: 'released' as const, ok })),
    continuedPastStop.promise.then(() => ({ kind: 'continued' as const })),
  ]);
  assert.deepEqual(outcome, { kind: 'released', ok: true });
  await idle;
  const firstResult = await sweepPromise;
  assert.ok(firstResult);
  assert.equal(firstResult.removedGuestDirs, 0);
  assert.equal(firstResult.removedFiles, 0);
  assert.equal(firstResult.errors, 0);
  assert.equal(inspectedChildren.length, 1);
  for (const file of files) assert.equal(fs.existsSync(file), true);

  interceptActive = false;
  f.setHeld(false);
  const secondResult = await f.handle.trigger();
  assert.ok(secondResult);
  assert.equal(secondResult.removedGuestDirs, 1);
  assert.equal(secondResult.errors, 0);
  assert.equal(fs.existsSync(guestDir), false);
});

test('interrupts guest tree inspection on Host shutdown before the next file, deletes nothing, and a restarted Host cleans the rest', async t => {
  const firstInspectEntered = Promise.withResolvers<void>();
  const allowFirstInspect = Promise.withResolvers<void>();
  const continuedPastStop = Promise.withResolvers<void>();
  const releaseBlockedInspect = Promise.withResolvers<void>();
  t.after(() => {
    allowFirstInspect.resolve();
    releaseBlockedInspect.resolve();
  });

  const inspectedChildren: string[] = [];
  let guestDir = '';

  const f = setupHostRetentionEnv(t, {
    inspectLstat: async targetPath => {
      if (guestDir && targetPath.startsWith(`${guestDir}${path.sep}`)) {
        inspectedChildren.push(targetPath);
        if (inspectedChildren.length === 1) {
          firstInspectEntered.resolve();
          await allowFirstInspect.promise;
        } else {
          continuedPastStop.resolve();
          await releaseBlockedInspect.promise;
        }
      }
      return fsp.lstat(targetPath);
    },
  });

  guestDir = path.join(f.guestHomesRoot, 'guest-inspect-shutdown');
  const files = [
    path.join(guestDir, 'file-1.jsonl'),
    path.join(guestDir, 'file-2.jsonl'),
    path.join(guestDir, 'file-3.jsonl'),
  ];
  for (const file of files) await writeAgedFile(file, 'expired-inspect-shutdown', 20);

  f.writeLimits({
    perDevice: 16,
    total: 64,
    idleMinutes: 30,
    guestHomeRetentionEnabled: true,
    guestHomeRetentionDays: 1,
  });

  const sweepPromise = f.handle.trigger();
  await firstInspectEntered.promise;

  let closeDone = false;
  const closing = f.handle.close().then(() => { closeDone = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closeDone, false);

  allowFirstInspect.resolve();
  const outcome = await Promise.race([
    closing.then(() => ({ kind: 'closed' as const })),
    continuedPastStop.promise.then(() => ({ kind: 'continued' as const })),
  ]);
  assert.deepEqual(outcome, { kind: 'closed' });
  const firstResult = await sweepPromise;
  assert.ok(firstResult);
  assert.equal(firstResult.removedGuestDirs, 0);
  assert.equal(firstResult.removedFiles, 0);
  assert.equal(firstResult.errors, 0);
  assert.equal(inspectedChildren.length, 1);
  for (const file of files) assert.equal(fs.existsSync(file), true);

  const restarted = createHostGuestHomeRetention({
    profileDir: f.profileDir,
    isHeld: () => false,
    onProfileHold: () => () => {},
    addHoldReleaseGate: () => () => {},
    onProfileWritable: () => () => {},
    onAuthChanged: () => () => {},
    activeGuestScopes: () => ({ guestDirs: new Set<string>(), nativeIds: new Set<string>() }),
    withGuestHomeLock: (_name, fn) => fn(),
    now: () => FIXED_NOW,
    initialDelayMs: 60 * 60 * 1000,
    intervalMs: 6 * 60 * 60 * 1000,
  });
  try {
    const secondResult = await restarted.trigger();
    assert.ok(secondResult);
    assert.equal(secondResult.removedGuestDirs, 1);
    assert.equal(secondResult.errors, 0);
    assert.equal(fs.existsSync(guestDir), false);
  } finally {
    await restarted.close();
  }
});

test('cross-process limits file creation triggers cleanup even when owner dir did not exist at startup', async t => {
  const profileDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-guest-ret-nodir-')));
  const ownerId = `owner-ret-nodir-${randomUUID().slice(0, 8)}`;
  configureAppDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  const ownerDir = ownerScopedUserDataPath();
  const limitsFile = path.join(ownerDir, 'remote-agent-limits.json');
  const guestHomesRoot = path.join(profileDir, 'remote-agent', 'guest-homes');
  const expiredDir = path.join(guestHomesRoot, 'guest-expired-late-dir');
  assert.equal(fs.existsSync(ownerDir), false);

  const handle = createHostGuestHomeRetention({
    profileDir,
    isHeld: () => false,
    onProfileHold: () => () => {},
    addHoldReleaseGate: () => () => {},
    onProfileWritable: () => () => {},
    onAuthChanged: () => () => {},
    activeGuestScopes: () => ({ guestDirs: new Set<string>(), nativeIds: new Set<string>() }),
    withGuestHomeLock: (_name, fn) => fn(),
    now: () => FIXED_NOW,
    initialDelayMs: 60 * 60 * 1000,
    intervalMs: 6 * 60 * 60 * 1000,
    watchPollIntervalMs: 250,
  });
  t.after(async () => {
    await handle.close();
    commitVolatileAppSession('signed-out', null, true);
    configureHostOwner({ userDataDir: profileDir, ownerId: null });
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  await writeAgedFile(path.join(expiredDir, 'codex', 'sessions', '2026', '10', 'rollout-late.jsonl'), 'old', 15);
  fs.mkdirSync(ownerDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(limitsFile, JSON.stringify({
    perDevice: 16,
    total: 64,
    idleMinutes: 30,
    guestHomeRetentionEnabled: true,
    guestHomeRetentionDays: 1,
  }), { mode: 0o600 });

  await waitFor(() => !fs.existsSync(expiredDir), 'late owner dir creation triggers cleanup without restart', 2_000);
});
