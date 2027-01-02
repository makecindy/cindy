import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { reconcileSavepointRefsForDeletedSessions } from '../../../desktop/src/main/git-snapshot/savepointCleanup.js';
import {
  deleteSavepointRef,
  listSavepointRefs,
  savepointRefForSession,
} from '../../../desktop/src/main/git-snapshot/savepointRefs.js';
import {
  beginAppSessionBoundary,
  commitVolatileAppSession,
  getActiveDataOwnerPushStamp,
} from '../../../desktop/src/main/appSessionState.js';
import {
  emptyAuthAccountVault,
  writeAuthAccountVaultToStore,
  writePassportSessionToVaultCore,
} from '../../../desktop/src/main/authAccountVaultCore.js';
import { writeResourceSessionToVault } from '../../../desktop/src/main/authRefreshCommit.js';
import { createOwnerBoundaryStop } from './owner-boundary.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { serializeAuthSessionRecord } from '@cindy/auth-client';
import { AUTH_SESSION_KEY } from '../../../desktop/src/main/authCredentialKeys.js';
import { HostRefreshCommitError, HostRefreshDeferredError } from '../auth/refresh.mjs';
import {
  ACCOUNT_BOUNDARY_REFRESH_GRACE_MS,
  authRefreshGraceMsForStop,
  CONTROL_STOP_REFRESH_GRACE_MS,
  createAuthRefreshAbortControl,
  MAC_SIGTERM_REFRESH_GRACE_MS,
  settleAuthRefreshFlightForBoundary,
  SIGN_IN_WAIT_REQUEST_GRACE_HEADROOM_MS,
  shutdownRequestGraceMsForStop,
  WINDOWS_SHUTDOWN_REFRESH_GRACE_MS,
} from '../auth/refresh-shutdown.js';
import { WINDOWS_SHUTDOWN_REQUEST_GRACE_MS } from '../assembly/windows-shutdown.js';
import { createHostServer } from '../server.mjs';
import { resolveAccountUser } from '../auth/resolve-account-user.js';
import { finishHostShutdown } from '../finish-host-shutdown.js';
import { settleHostStop } from './hostStopCore.js';
import { createAccountMarketOwnerBridge } from './wave4/accountMarketOwnerBridge.js';
import { createHostUsagePricing } from './usage-pricing.js';
import {
  drainGeneratedImageRecovery,
  reconcileGeneratedImageRecovery,
  recoverGeneratedImagesForHistory,
} from '../../../desktop/src/main/cindy-media/generatedImageRecovery.js';
import { cleanExpiredSessionImageTransfers } from '../../../desktop/src/main/cindy-media/sessionImageTransferCore.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostGeneratedImages } from './generated-images.js';
import { createShutdownDrainRegistry } from './shutdownDrainCore.js';

function initGitRepoWithSavepoint(repoDir: string, sessionId: string): void {
  fs.mkdirSync(repoDir, { recursive: true });
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  execFileSync('git', ['init'], { cwd: repoDir, env, stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'file.txt'), 'hello\n');
  execFileSync('git', ['add', 'file.txt'], { cwd: repoDir, env, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, env, stdio: 'ignore' });
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, env, encoding: 'utf8' }).trim();
  execFileSync('git', ['update-ref', savepointRefForSession(sessionId), head], { cwd: repoDir, env, stdio: 'ignore' });
}

test('shutdownDrainRegistry aborts tracked work, awaits in-flight tasks, and refuses new work once draining', async () => {
  const registry = createShutdownDrainRegistry();
  let releaseTask!: () => void;
  let taskStarted!: () => void;
  const entered = new Promise<void>(resolve => { taskStarted = resolve; });
  let drainerRuns = 0;
  let signalAborted = false;

  registry.register(() => {
    drainerRuns += 1;
  });

  const running = registry.track(async (signal) => {
    taskStarted();
    await new Promise<void>(resolve => { releaseTask = resolve; });
    signalAborted = signal.aborted;
    return 'finished';
  });
  await entered;

  let drained = false;
  const draining = registry.drain().then(() => { drained = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(drained, false);
  assert.equal(registry.closing, true);
  assert.equal(registry.signal.aborted, true);

  let lateStarted = false;
  const late = await registry.track(async () => {
    lateStarted = true;
    return 'late';
  });
  assert.equal(late, undefined);
  assert.equal(lateStarted, false);

  releaseTask();
  await draining;
  assert.equal(await running, 'finished');
  assert.equal(signalAborted, true);
  assert.equal(drained, true);
  assert.equal(drainerRuns, 2);

  registry.reset();
  assert.equal(registry.closing, false);
  assert.equal(registry.signal.aborted, false);
});

test('savepoint cleanup stops when shutdown drain fires mid-scan and leaves remaining refs untouched', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-savepoint-drain-'));
  const profile = path.join(root, 'profile');
  const appData = path.join(root, 'appData');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(appData, { recursive: true });
  const repoA = path.join(root, 'repo-a');
  const repoB = path.join(root, 'repo-b');
  initGitRepoWithSavepoint(repoA, 'deleted-session-a');
  initGitRepoWithSavepoint(repoB, 'deleted-session-b');

  configureUserDataDir(profile);
  configureAppDataDir(appData);
  const ownerId = 'savepoint-drain-owner';
  configureHostOwner({ userDataDir: profile, ownerId });
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const { db, drizzle } = await openOwnerDatabase({
    userDataDir: profile,
    ownerId,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
  });
  const client = createDbClientForHandle({ db, drizzle, dispose: async () => { db.close(); } });
  setCurrentDbClient(client, ownerId);
  t.after(async () => {
    clearCurrentDbClient(client);
    await client.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const now = Date.now();
  await client.drizzle.insert(sessions).values([
    { id: 'deleted-session-a', title: 'A', status: 'deleted', workingDir: repoA, createdAt: now, updatedAt: now },
    { id: 'deleted-session-b', title: 'B', status: 'deleted', workingDir: repoB, createdAt: now, updatedAt: now },
  ]);

  const registry = createShutdownDrainRegistry();
  let releaseSecondCheck!: () => void;
  let secondCheckEntered!: () => void;
  const secondEntered = new Promise<void>(resolve => { secondCheckEntered = resolve; });

  const task = registry.track(signal => reconcileSavepointRefsForDeletedSessions({
    signal,
    isDirectory: async (dirPath) => {
      if (dirPath === repoB) {
        secondCheckEntered();
        await new Promise<void>(resolve => { releaseSecondCheck = resolve; });
      }
      return fs.existsSync(dirPath);
    },
  }));

  await secondEntered;
  let drained = false;
  const draining = registry.drain().then(() => { drained = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(drained, false);

  releaseSecondCheck();
  await draining;
  await task;
  assert.equal(drained, true);

  assert.deepEqual(await listSavepointRefs(repoA), []);
  assert.equal((await listSavepointRefs(repoB)).length, 1);
});

test('host generated image recovery drains on shutdown and refuses deferred profile release work once closing', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-genimg-drain-'));
  const profile = path.join(root, 'profile');
  const appData = path.join(root, 'appData');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(appData, { recursive: true });

  configureUserDataDir(profile);
  configureAppDataDir(appData);
  const ownerId = 'genimg-drain-owner';
  configureHostOwner({ userDataDir: profile, ownerId });
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const { db, drizzle } = await openOwnerDatabase({
    userDataDir: profile,
    ownerId,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
  });
  const client = createDbClientForHandle({ db, drizzle, dispose: async () => { db.close(); } });
  setCurrentDbClient(client, ownerId);
  t.after(async () => {
    clearCurrentDbClient(client);
    await client.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const registry = createShutdownDrainRegistry();
  let held = true;
  let resumeProfileRelease: (() => Promise<void>) | undefined;
  createHostGeneratedImages({
    createMessage: async () => { throw new Error('unexpected message write'); },
    publish: () => {},
    isProfileHeld: () => held,
    isClosing: () => registry.closing,
    registerProfileRelease: fn => { resumeProfileRelease = fn; },
  });
  registry.register(() => drainGeneratedImageRecovery({ abortNetwork: true }));

  await recoverGeneratedImagesForHistory('deferred-session');
  await registry.track(signal => reconcileGeneratedImageRecovery(signal));
  await registry.drain();

  held = false;
  await resumeProfileRelease?.();
  assert.equal(registry.closing, true);
});

test('resolveAccountUser forwards shutdown abort to refresh and skips getMe after rotated commit on stale shutdown', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-resolve-user-abort-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const records = new Map<string, string>([
    [AUTH_SESSION_KEY, serializeAuthSessionRecord('global', 'rt-old')],
  ]);
  const store = {
    read: (key: string) => records.get(key) ?? null,
    write: (key: string, value: string) => { records.set(key, value); },
  };
  let getMeCalls = 0;
  let stale = false;
  const controller = new AbortController();

  const hanging = resolveAccountUser({
    realm: 'global',
    epoch: 1,
    baseUrl: 'https://auth.example.test',
    expectedOwner: 'member-a',
    profile: () => root,
    packageRegion: () => 'global',
    stale: () => stale,
    dispatchProfile: () => 1,
    clearAccount: () => {},
    mismatch: () => new Error('mismatch'),
    setToken: () => {},
    setDevice: () => {},
    fetch: (async (_input: unknown, init?: { signal?: AbortSignal }) => new Promise((_resolve, reject) => {
      const abort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      if (init?.signal?.aborted) { abort(); return; }
      init?.signal?.addEventListener('abort', abort, { once: true });
    })) as never,
    signal: controller.signal,
  }, {
    createCredentialStore: async () => store as never,
    CindyAuthClient: (await import('@cindy/auth-client')).CindyAuthClient,
    refreshHostSession: (await import('../auth/refresh.mjs')).refreshHostSession,
    hostAccountVaultLock: () => async task => task(),
    machineId: () => () => 'machine-1',
  });
  await new Promise(resolve => setImmediate(resolve));
  stale = true;
  controller.abort();
  await assert.rejects(hanging, HostRefreshDeferredError);
  assert.equal(getMeCalls, 0);

  stale = false;
  const controller2 = new AbortController();
  const rotated = await resolveAccountUser({
    realm: 'global',
    epoch: 2,
    baseUrl: 'https://auth.example.test',
    expectedOwner: 'member-a',
    profile: () => root,
    packageRegion: () => 'global',
    stale: () => stale,
    dispatchProfile: () => 2,
    clearAccount: () => {},
    mismatch: () => new Error('mismatch'),
    setToken: () => {},
    setDevice: () => {},
    fetch: (async (input: unknown) => {
      if (String(input).includes('/api/me')) {
        getMeCalls += 1;
        throw new Error('getMe must not run after stale shutdown');
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        async json() {
          stale = true;
          controller2.abort();
          return {
            accessToken: 'at-rotated',
            refreshToken: 'rt-rotated',
            expiresIn: 3600,
            membership: {
              id: 'member-a',
              passportId: 'passport-a',
              kind: 'personal',
              role: 'owner',
              displayName: 'Fixture',
              email: null,
              orgId: null,
              orgName: null,
            },
          };
        },
      };
    }) as never,
    signal: controller2.signal,
  }, {
    createCredentialStore: async () => store as never,
    CindyAuthClient: (await import('@cindy/auth-client')).CindyAuthClient,
    refreshHostSession: (await import('../auth/refresh.mjs')).refreshHostSession,
    hostAccountVaultLock: () => async task => task(),
    machineId: () => () => 'machine-1',
  });
  assert.equal(rotated, null);
  assert.equal(getMeCalls, 0);
  assert.equal(JSON.parse(records.get(AUTH_SESSION_KEY)!).refreshToken, 'rt-rotated');

  let fetchCalls = 0;
  const skipped = await resolveAccountUser({
    realm: 'global',
    epoch: 3,
    baseUrl: 'https://auth.example.test',
    expectedOwner: 'member-a',
    profile: () => root,
    packageRegion: () => 'global',
    stale: () => true,
    dispatchProfile: () => 3,
    clearAccount: () => {},
    mismatch: () => new Error('mismatch'),
    setToken: () => {},
    setDevice: () => {},
    fetch: (async () => {
      fetchCalls += 1;
      throw new Error('stale startup retry must not fetch');
    }) as never,
  }, {
    createCredentialStore: async () => store as never,
    CindyAuthClient: (await import('@cindy/auth-client')).CindyAuthClient,
    refreshHostSession: (await import('../auth/refresh.mjs')).refreshHostSession,
    hostAccountVaultLock: () => async task => task(),
    machineId: () => () => 'machine-1',
  });
  assert.equal(skipped, null);
  assert.equal(fetchCalls, 0);
});

test('expired session image transfer cleanup stops when shutdown drain fires mid-scan even across registry reset', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-transfer-drain-')));
  const handoverDir = path.join(root, 'media-handover');
  fs.mkdirSync(handoverDir, { recursive: true, mode: 0o700 });
  const idA = '11111111-1111-4111-8111-111111111111';
  const idB = '22222222-2222-4222-8222-222222222222';
  const fileA = path.join(handoverDir, idA);
  const fileB = path.join(handoverDir, idB);
  fs.writeFileSync(fileA, 'expired-a');
  fs.writeFileSync(fileB, 'expired-b');
  const oldTime = new Date(Date.now() - 48 * 60 * 60 * 1000);
  fs.utimesSync(fileA, oldTime, oldTime);
  fs.utimesSync(fileB, oldTime, oldTime);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const originalUnlink = fs.promises.unlink;
  let releaseFirstUnlink!: () => void;
  let firstUnlinkStarted!: () => void;
  const firstEntered = new Promise<void>(resolve => { firstUnlinkStarted = resolve; });
  let unlinkedCount = 0;
  fs.promises.unlink = async function (target, ...rest) {
    if (String(target).startsWith(handoverDir)) {
      unlinkedCount += 1;
      if (unlinkedCount === 1) {
        firstUnlinkStarted();
        await new Promise<void>(resolve => { releaseFirstUnlink = resolve; });
      }
    }
    return originalUnlink.call(this, target, ...rest);
  };
  t.after(() => { fs.promises.unlink = originalUnlink; });

  const registry = createShutdownDrainRegistry();
  const cleaning = registry.track(signal => cleanExpiredSessionImageTransfers(root, { signal }));
  await firstEntered;

  registry.reset();
  let drained = false;
  const draining = registry.drain().then(() => { drained = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(drained, false);

  releaseFirstUnlink();
  await draining;
  await cleaning;
  assert.equal(drained, true);
  assert.equal(unlinkedCount, 1);
  assert.equal(fs.readdirSync(handoverDir).length, 1);
});

test('authRefreshAbortControl waits briefly for an already-sent rotated refresh, aborts blackholes at grace cap, and cancels getMe immediately', async t => {
  assert.equal(MAC_SIGTERM_REFRESH_GRACE_MS, 800);
  assert.equal(WINDOWS_SHUTDOWN_REFRESH_GRACE_MS, 1_000);
  assert.equal(CONTROL_STOP_REFRESH_GRACE_MS, 8_000);
  assert.equal(ACCOUNT_BOUNDARY_REFRESH_GRACE_MS, 10_000);
  assert.equal(authRefreshGraceMsForStop({ source: 'sigterm' }, 'darwin'), MAC_SIGTERM_REFRESH_GRACE_MS);
  assert.equal(authRefreshGraceMsForStop({ source: 'windows-shutdown' }, 'win32'), WINDOWS_SHUTDOWN_REFRESH_GRACE_MS);
  assert.equal(authRefreshGraceMsForStop({ source: 'control' }, 'darwin'), CONTROL_STOP_REFRESH_GRACE_MS);

  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-refresh-grace-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { CindyAuthClient } = await import('@cindy/auth-client');
  const { refreshHostSession } = await import('../auth/refresh.mjs');
  const runtime = {
    createCredentialStore: async () => store as never,
    CindyAuthClient,
    refreshHostSession,
    hostAccountVaultLock: () => async <T>(task: () => T | Promise<T>) => task(),
    machineId: () => () => 'machine-1',
  };
  const records = new Map<string, string>([
    [AUTH_SESSION_KEY, serializeAuthSessionRecord('global', 'rt-before-shutdown')],
  ]);
  const store = {
    read: (key: string) => records.get(key) ?? null,
    write: (key: string, value: string) => { records.set(key, value); },
  };

  const control1 = createAuthRefreshAbortControl();
  t.after(() => control1.dispose());
  let refreshSent!: () => void;
  const sent = new Promise<void>(resolve => { refreshSent = resolve; });
  let releaseInTransit!: () => void;
  let stale = false;
  let getMeCalls = 0;
  const sig1 = control1.capture();
  const inTransit = resolveAccountUser({
    realm: 'global',
    epoch: 1,
    baseUrl: 'https://auth.example.test',
    expectedOwner: 'member-a',
    profile: () => root,
    packageRegion: () => 'global',
    stale: () => stale,
    dispatchProfile: () => 1,
    clearAccount: () => {},
    mismatch: () => new Error('mismatch'),
    setToken: () => {},
    setDevice: () => {},
    signal: sig1.signal,
    inFlightSignal: sig1.inFlightSignal,
    fetch: (async (input: unknown, init?: { signal?: AbortSignal }) => {
      if (String(input).includes('/api/me')) {
        getMeCalls += 1;
        throw new Error('getMe must not run after shutdown');
      }
      refreshSent();
      await new Promise<void>((resolve, reject) => {
        releaseInTransit = resolve;
        init?.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        }, { once: true });
      });
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        async json() {
          return {
            accessToken: 'at-late-arrival',
            refreshToken: 'rt-rotated-in-transit',
            expiresIn: 3600,
            membership: {
              id: 'member-a',
              passportId: 'passport-a',
              kind: 'personal',
              role: 'owner',
              displayName: 'Fixture',
              email: null,
              orgId: null,
              orgName: null,
            },
          };
        },
      };
    }) as never,
  }, runtime);
  await sent;
  stale = true;
  control1.abort(300);
  assert.equal(sig1.signal.aborted, true);
  assert.equal(sig1.inFlightSignal.aborted, false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sig1.inFlightSignal.aborted, false);
  releaseInTransit();
  const lateResult = await inTransit;
  assert.equal(lateResult, null);
  assert.equal(getMeCalls, 0);
  assert.equal(JSON.parse(records.get(AUTH_SESSION_KEY)!).refreshToken, 'rt-rotated-in-transit');

  const control2 = createAuthRefreshAbortControl();
  t.after(() => control2.dispose());
  let hungSent!: () => void;
  const hungEntered = new Promise<void>(resolve => { hungSent = resolve; });
  const sig2 = control2.capture();
  const hungRefresh = resolveAccountUser({
    realm: 'global',
    epoch: 2,
    baseUrl: 'https://auth.example.test',
    expectedOwner: 'member-a',
    profile: () => root,
    packageRegion: () => 'global',
    stale: () => false,
    dispatchProfile: () => 2,
    clearAccount: () => {},
    mismatch: () => new Error('mismatch'),
    setToken: () => {},
    setDevice: () => {},
    signal: sig2.signal,
    inFlightSignal: sig2.inFlightSignal,
    fetch: (async (_input: unknown, init?: { signal?: AbortSignal }) => {
      hungSent();
      return new Promise((_resolve, reject) => {
        const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        if (init?.signal?.aborted) { onAbort(); return; }
        init?.signal?.addEventListener('abort', onAbort, { once: true });
      });
    }) as never,
  }, runtime);
  await hungEntered;
  const keepSocketAlive = setInterval(() => {}, 10_000);
  try {
    const abortStart = Date.now();
    control2.abort(80);
    await assert.rejects(hungRefresh, HostRefreshDeferredError);
    const elapsed = Date.now() - abortStart;
    assert.ok(elapsed >= 50 && elapsed < 1_000, `expected bounded grace abort, got ${elapsed}ms`);
  } finally {
    clearInterval(keepSocketAlive);
  }
  assert.equal(JSON.parse(records.get(AUTH_SESSION_KEY)!).refreshToken, 'rt-rotated-in-transit');

  const control3 = createAuthRefreshAbortControl();
  t.after(() => control3.dispose());
  let getMeEntered!: () => void;
  const meStarted = new Promise<void>(resolve => { getMeEntered = resolve; });
  const sig3 = control3.capture();
  const hungGetMe = resolveAccountUser({
    realm: 'global',
    epoch: 3,
    baseUrl: 'https://auth.example.test',
    expectedOwner: 'member-a',
    profile: () => root,
    packageRegion: () => 'global',
    stale: () => false,
    dispatchProfile: () => 3,
    clearAccount: () => {},
    mismatch: () => new Error('mismatch'),
    setToken: () => {},
    setDevice: () => {},
    signal: sig3.signal,
    inFlightSignal: sig3.inFlightSignal,
    fetch: (async (input: unknown, init?: { signal?: AbortSignal }) => {
      if (String(input).includes('/api/me')) {
        getMeEntered();
        return new Promise((_resolve, reject) => {
          const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          if (init?.signal?.aborted) { onAbort(); return; }
          init?.signal?.addEventListener('abort', onAbort, { once: true });
        });
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        async json() {
          return {
            accessToken: 'at-same',
            refreshToken: 'rt-rotated-in-transit',
            expiresIn: 3600,
            membership: {
              id: 'member-a',
              passportId: 'passport-a',
              kind: 'personal',
              role: 'owner',
              displayName: 'Fixture',
              email: null,
              orgId: null,
              orgName: null,
            },
          };
        },
      };
    }) as never,
  }, runtime);
  await meStarted;
  const meAbortStart = Date.now();
  control3.abort(3_000);
  await assert.rejects(hungGetMe);
  assert.ok(Date.now() - meAbortStart < 500, 'read-only getMe must abort immediately even with a long refresh grace');

  let authClosedFlag = true;
  const retryControl = createAuthRefreshAbortControl({ isClosed: () => authClosedFlag });
  t.after(() => retryControl.dispose());
  retryControl.abort(0);
  authClosedFlag = false;
  let retryEntered!: () => void;
  const retryStarted = new Promise<void>(resolve => { retryEntered = resolve; });
  let releaseRetry!: () => void;
  let retrySignals!: { signal: AbortSignal; inFlightSignal: AbortSignal };
  const trackedRetry = retryControl.track(async (signals) => {
    retrySignals = signals;
    assert.equal(signals.signal.aborted, false);
    assert.equal(signals.inFlightSignal.aborted, false);
    assert.equal(retryControl.hasActive(), true);
    retryEntered();
    await new Promise<void>((resolve, reject) => {
      releaseRetry = resolve;
      signals.inFlightSignal.addEventListener('abort', () => {
        reject(new Error('aborted'));
      }, { once: true });
    });
    return 'rotated-on-retry';
  });
  await retryStarted;
  authClosedFlag = true;
  retryControl.abort(retryControl.hasActive() ? 300 : 0);
  assert.equal(retrySignals.signal.aborted, true);
  assert.equal(retrySignals.inFlightSignal.aborted, false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(retrySignals.inFlightSignal.aborted, false);
  releaseRetry();
  assert.equal(await trackedRetry, 'rotated-on-retry');
  assert.equal(retryControl.hasActive(), false);
  assert.equal(retrySignals.inFlightSignal.aborted, true);
});

test('control stop keeps an in-flight refresh open at second 5 and persists the rotated token', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-refresh-5s-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { CindyAuthClient } = await import('@cindy/auth-client');
  const { refreshHostSession } = await import('../auth/refresh.mjs');
  const records = new Map<string, string>([
    [AUTH_SESSION_KEY, serializeAuthSessionRecord('global', 'rt-before-5s')],
  ]);
  const store = {
    read: (key: string) => records.get(key) ?? null,
    write: (key: string, value: string) => { records.set(key, value); },
  };
  const runtime = {
    createCredentialStore: async () => store as never,
    CindyAuthClient,
    refreshHostSession,
    hostAccountVaultLock: () => async <T>(task: () => T | Promise<T>) => task(),
    machineId: () => () => 'machine-5s',
  };

  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.after(() => t.mock.timers.reset());
  const control = createAuthRefreshAbortControl();
  t.after(() => control.dispose());
  let refreshEntered!: () => void;
  const entered = new Promise<void>(resolve => { refreshEntered = resolve; });
  let releaseAtSecondFive!: () => void;
  let stale = false;
  let trackedSignals!: { signal: AbortSignal; inFlightSignal: AbortSignal };

  const pending = control.track(signals => {
    trackedSignals = signals;
    return resolveAccountUser({
      realm: 'global',
      epoch: 1,
      baseUrl: 'https://auth.example.test',
      expectedOwner: 'member-a',
      profile: () => root,
      packageRegion: () => 'global',
      stale: () => stale,
      dispatchProfile: () => 1,
      clearAccount: () => {},
      mismatch: () => new Error('mismatch'),
      setToken: () => {},
      setDevice: () => {},
      signal: signals.signal,
      inFlightSignal: signals.inFlightSignal,
      fetch: (async (_input: unknown, init?: { signal?: AbortSignal }) => {
        refreshEntered();
        await new Promise<void>((resolve, reject) => {
          releaseAtSecondFive = resolve;
          init?.signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          }, { once: true });
        });
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          async json() {
            return {
              accessToken: 'at-second-five',
              refreshToken: 'rt-rotated-at-5s',
              expiresIn: 3600,
              membership: {
                id: 'member-a',
                passportId: 'passport-a',
                kind: 'personal',
                role: 'owner',
                displayName: 'Fixture',
                email: null,
                orgId: null,
                orgName: null,
              },
            };
          },
        };
      }) as never,
    }, runtime);
  });

  await entered;
  stale = true;
  control.abort(authRefreshGraceMsForStop({ source: 'control' }, 'darwin'));
  t.mock.timers.tick(5_000);
  assert.equal(trackedSignals.signal.aborted, true);
  assert.equal(trackedSignals.inFlightSignal.aborted, false);

  releaseAtSecondFive();
  assert.equal(await pending, null);
  assert.equal(JSON.parse(records.get(AUTH_SESSION_KEY)!).refreshToken, 'rt-rotated-at-5s');
});

test('real shutdown with in-flight wave4 refresh writes clean_exit and persists rotated token, while token write failure blocks clean_exit', async t => {
  const runScenario = async (mode: 'late-commit' | 'abort-blackhole' | 'commit-write-error') => {
    const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `cindy-wave4-stop-${mode}-`)));
    t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
    configureUserDataDir(profile);
    const membership = {
      id: 'member-a',
      passportId: 'passport-a',
      kind: 'personal' as const,
      role: 'owner' as const,
      displayName: 'Fixture',
      email: null,
      orgId: null,
      orgName: null,
    };
    const records = new Map<string, string>();
    let failWrites = false;
    const store = {
      read: (key: string) => records.get(key) ?? null,
      write: (key: string, value: string) => {
        if (failWrites) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
        records.set(key, value);
      },
      remove: (key: string) => { records.delete(key); },
    };
    const vault = emptyAuthAccountVault();
    writePassportSessionToVaultCore(vault, {
      realm: 'global',
      passportId: 'passport-a',
      accountRefreshToken: 'acct-rt-0',
      memberships: [membership],
    });
    writeResourceSessionToVault(
      vault,
      { membership, accessToken: 'at-0', refreshToken: 'rt-0' },
      'global',
      'passport-a',
      { markActive: true },
    );
    writeAuthAccountVaultToStore(store, vault);
    store.write(AUTH_SESSION_KEY, serializeAuthSessionRecord('global', 'rt-0'));
    commitVolatileAppSession('cloud', 'member-a', true);
    const stamp = getActiveDataOwnerPushStamp();
    const lease = { profile, assertCurrent() {}, assertDeliveryCurrent() {} };
    const docController = new AbortController();
    const doc = {
      id: 'doc-1',
      connection: 'conn-1',
      generation: 1,
      currentGeneration: () => 1,
      signal: docController.signal,
      owner: { dataOwnerId: stamp.dataOwnerId, ownerGeneration: stamp.ownerGeneration },
    };
    let refreshEntered!: () => void;
    const entered = new Promise<void>(resolve => { refreshEntered = resolve; });
    let releaseServer!: () => void;
    let shuttingDown = false;
    let authRefreshFlight: Promise<boolean> | null = null;
    const authRefreshControl = createAuthRefreshAbortControl({ isClosed: () => shuttingDown });
    t.after(() => authRefreshControl.dispose());
    const bridge = createAccountMarketOwnerBridge({
      profileDir: profile,
      store: store as never,
      buildRegion: 'global',
      owner: () => ({ id: 'member-a', epoch: stamp.ownerGeneration, realm: 'global', passportId: 'passport-a' }),
      admission: () => lease,
      profileHoldGeneration: () => 0,
      assertWritable: () => {},
      document: () => doc as never,
      accessToken: () => 'at-0',
      publishAccessToken: () => {},
      logWarn: () => {},
      withRefreshFlight: (_account, renew) => {
        if (!authRefreshFlight) {
          authRefreshFlight = authRefreshControl.track(signals => renew(signals))
            .finally(() => { authRefreshFlight = null; });
        }
        return authRefreshFlight;
      },
      clientOptions: () => ({
        baseUrl: 'https://auth.example.test',
        region: 'global',
        deviceId: 'dev-1',
        clientType: 'desktop',
        fetch: (async (_url: unknown, init?: { signal?: AbortSignal }) => {
          refreshEntered();
          await new Promise<void>((resolve, reject) => {
            releaseServer = resolve;
            init?.signal?.addEventListener('abort', () => {
              reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            }, { once: true });
          });
          if (mode === 'commit-write-error') failWrites = true;
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            async json() {
              return {
                accessToken: 'at-rotated',
                refreshToken: 'rt-rotated-wave4',
                expiresIn: 3600,
                membership,
              };
            },
          };
        }) as never,
      }),
    });
    t.after(() => bridge.close());

    const reqSignal = new AbortController().signal;
    const callerRefresh = bridge.refreshAuthSession({
      caller: 'local',
      nativeHostInstance: 'host-1',
      callerDocument: 'doc-1',
      assertCallerAuthorized: () => {},
      signal: reqSignal,
      owner: { dataOwnerId: 'member-a', ownerGeneration: stamp.ownerGeneration },
    } as never);
    let callerError: unknown = null;
    let enteredFlag = false;
    const callerDone = callerRefresh.catch((error: unknown) => {
      callerError = error;
      if (!enteredFlag) throw error;
    });
    await Promise.race([entered.then(() => { enteredFlag = true; }), callerDone]);

    shuttingDown = true;
    const pendingAuthRefresh = authRefreshFlight as Promise<boolean> | null;
    pendingAuthRefresh?.catch(() => undefined);
    const keepSocketAlive = mode === 'abort-blackhole' ? setInterval(() => {}, 10_000) : null;
    let releaseBoundary = () => {};
    let cleanExitWritten = false;
    const ignoredErrors: unknown[] = [];
    const ownerBoundary = createOwnerBoundaryStop({ beginStop: () => {} });
    const server = {
      stopAccepting: async (handoff: Promise<void>) => {
        await handoff;
        return { drained: true };
      },
      closeAllConnections: () => {},
    };
    const owner = { source: 'control' as const, intent: 'user' as const, handoff: false };
    try {
      authRefreshControl.abort(mode === 'abort-blackhole' ? 40 : CONTROL_STOP_REFRESH_GRACE_MS);
      const stopPromise = settleHostStop(owner, {
        shutdown: () => finishHostShutdown(ownerBoundary, server, {
          handoff: async () => { releaseBoundary = beginAppSessionBoundary(); },
          prepare: async errors => {
            const settled = await Promise.allSettled([
              settleAuthRefreshFlightForBoundary(pendingAuthRefresh ?? authRefreshFlight, error => {
                ignoredErrors.push(error);
              }),
            ]);
            errors.push(...settled.filter(result => result.status === 'rejected').map(result => result.reason));
          },
          dispose: async () => { bridge.close(); },
          stopProxy: async () => {},
          closeResources: () => {
            commitVolatileAppSession('signed-out', null, true);
            releaseBoundary();
          },
          releaseService: () => {},
        }),
        finishClean: async () => { cleanExitWritten = true; },
        closeAfter: async () => {},
        ownershipLost: () => false,
      });

      if (mode !== 'abort-blackhole') {
        await new Promise(resolve => setImmediate(resolve));
        releaseServer();
      }
      const outcome = await stopPromise;
      await callerDone;
      return { outcome, cleanExitWritten, callerError, ignoredErrors, storedSession: JSON.parse(records.get(AUTH_SESSION_KEY)!) };
    } finally {
      if (keepSocketAlive) clearInterval(keepSocketAlive);
      releaseBoundary();
    }
  };

  const lateCommit = await runScenario('late-commit');
  assert.equal(lateCommit.outcome.status, 'completed');
  assert.equal(lateCommit.cleanExitWritten, true);
  assert.equal(lateCommit.storedSession.refreshToken, 'rt-rotated-wave4');
  assert.equal(lateCommit.ignoredErrors.length, 1);
  assert.match(String(lateCommit.callerError), /PRECONDITION_FAILED/);

  const aborted = await runScenario('abort-blackhole');
  assert.equal(aborted.outcome.status, 'completed');
  assert.equal(aborted.cleanExitWritten, true);
  assert.equal(aborted.storedSession.refreshToken, 'rt-0');
  assert.equal(aborted.ignoredErrors.length, 1);

  const commitFailed = await runScenario('commit-write-error');
  assert.equal(commitFailed.outcome.status, 'failed');
  assert.equal(commitFailed.cleanExitWritten, false);
  const flatErrors = commitFailed.outcome.errors.flatMap(error =>
    error instanceof AggregateError ? error.errors : [error],
  );
  assert.ok(flatErrors.some(error => error instanceof HostRefreshCommitError));
});

test('deleteSavepointRef and listSavepointRefs abort a SIGTERM-ignoring git process promptly with 200ms kill grace', { skip: process.platform === 'win32' }, async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-savepoint-abort-git-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fakeBin = path.join(root, 'bin');
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(fakeBin, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  const markerFile = path.join(root, 'started');
  const fakeGit = path.join(fakeBin, 'git');
  fs.writeFileSync(
    fakeGit,
    `#!/bin/sh
trap '' TERM
echo started > "${markerFile}"
exec sleep 30
`,
    { mode: 0o755 },
  );

  const originalPath = process.env.PATH;
  process.env.PATH = `${fakeBin}:${originalPath ?? ''}`;
  t.after(() => {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  });

  const waitForMarker = async (unexpectedEarly?: Promise<unknown>) => {
    let earlyDone = false;
    unexpectedEarly?.then(() => { earlyDone = true; }, () => { earlyDone = true; });
    const deadline = Date.now() + 5_000;
    while (!fs.existsSync(markerFile) && !earlyDone && Date.now() < deadline) {
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(earlyDone, false, 'git helper should not exit before fake git starts');
    assert.equal(fs.existsSync(markerFile), true, 'fake git should have started');
  };

  const deleteController = new AbortController();
  const deleting = deleteSavepointRef(repoDir, 'sess-hang', {
    signal: deleteController.signal,
    timeoutMs: 5_000,
    abortKillGraceMs: 200,
  });
  await waitForMarker(deleting);
  const deleteStart = Date.now();
  deleteController.abort();
  await deleting;
  const deleteElapsed = Date.now() - deleteStart;
  assert.ok(deleteElapsed < 1_000, `expected deleteSavepointRef to abort within ~200ms kill grace, got ${deleteElapsed}ms`);

  fs.rmSync(markerFile, { force: true });
  const listController = new AbortController();
  const listing = listSavepointRefs(repoDir, {
    signal: listController.signal,
    timeoutMs: 5_000,
    abortKillGraceMs: 200,
  });
  await waitForMarker(listing);
  const listStart = Date.now();
  listController.abort();
  await assert.rejects(listing);
  const listElapsed = Date.now() - listStart;
  assert.ok(listElapsed < 1_000, `expected listSavepointRefs to abort within ~200ms kill grace, got ${listElapsed}ms`);
});

test('usagePricing interrupted hydrateFromDisk does not prevent re-hydrating after reopen', async t => {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-pricing-rehydrate-')));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const writerPricing = createHostUsagePricing({
    profileDir: profile,
    modelAccessApiBaseUrl: () => 'https://model-access.example.test',
    onLedgerCurrencyChanged: () => {},
  });
  let cacheWritten!: () => void;
  const written = new Promise<void>(resolve => { cacheWritten = resolve; });
  const originalWriteFile = fs.promises.writeFile;
  const writeMock = t.mock.method(fs.promises, 'writeFile', (async (...args: Parameters<typeof fs.promises.writeFile>) => {
    const result = await originalWriteFile.apply(fs.promises, args);
    if (String(args[0]).endsWith('model-pricing.json')) cacheWritten();
    return result;
  }) as typeof fs.promises.writeFile);
  writerPricing.replaceGatewayModelPricing([
    { id: 'claude-sonnet-4', currency: 'USD', inputCostPerToken: 0.000003, outputCostPerToken: 0.000015 },
  ]);
  await written;
  writeMock.mock.restore();
  await writerPricing.drain();

  const usagePricing = createHostUsagePricing({
    profileDir: profile,
    modelAccessApiBaseUrl: () => 'https://model-access.example.test',
    onLedgerCurrencyChanged: () => {},
  });

  const originalReadFile = fs.promises.readFile;
  let readStarted!: () => void;
  const entered = new Promise<void>(resolve => { readStarted = resolve; });
  let releaseRead!: () => void;
  let intercepted = false;
  t.mock.method(fs.promises, 'readFile', (async (...args: Parameters<typeof fs.promises.readFile>) => {
    if (!intercepted && String(args[0]).endsWith('model-pricing.json')) {
      intercepted = true;
      readStarted();
      await new Promise<void>(resolve => { releaseRead = resolve; });
    }
    return originalReadFile.apply(fs.promises, args);
  }) as typeof fs.promises.readFile);

  const prewarming = usagePricing.prewarmModelPricing();
  await entered;
  const draining = usagePricing.drain();
  releaseRead();
  await Promise.all([draining, prewarming]);

  usagePricing.open();
  const hydrated = await usagePricing.getGatewayModelPricing();
  assert.equal(hydrated?.xd?.['claude-sonnet-4']?.inputPerMtok, 3);
});

test('usagePricing drain does not wait on a never-resolving model sync and skips retryPending after abort', async t => {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-pricing-hang-')));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const usagePricing = createHostUsagePricing({
    profileDir: profile,
    modelAccessApiBaseUrl: () => 'https://model-access.example.test',
    onLedgerCurrencyChanged: () => {},
  });
  usagePricing.trackGatewayModelPricingSync(new Promise(() => {}));
  const waiting = usagePricing.getGatewayModelPricingForModel();

  const registry = createShutdownDrainRegistry();
  registry.register(() => usagePricing.drain());
  let retryCalled = false;
  void registry.track(signal => usagePricing.prewarmModelPricing().then(() => {
    if (signal.aborted) return;
    retryCalled = true;
  }));

  const startedAt = Date.now();
  await registry.drain();
  await waiting;
  assert.ok(Date.now() - startedAt < 500, 'drain must wake pricing sync wait promptly without waiting 3s');
  assert.equal(retryCalled, false);
  usagePricing.replaceGatewayModelPricing(
    [{ id: 'claude-sonnet-4', currency: 'USD', inputCostPerToken: 0.000003, outputCostPerToken: 0.000015 }],
    'owner-after-drain',
  );
  assert.equal(fs.existsSync(path.join(profile, 'cache', 'model-pricing.json')), false);
});

test('shutdownRequestGraceMsForStop only extends control stop to 9.5s when waiting for sign-in', () => {
  assert.equal(
    shutdownRequestGraceMsForStop(
      { source: 'control' },
      { waitingForSignIn: true, windowsShutdownGraceMs: WINDOWS_SHUTDOWN_REQUEST_GRACE_MS, platform: 'darwin' },
    ),
    CONTROL_STOP_REFRESH_GRACE_MS + SIGN_IN_WAIT_REQUEST_GRACE_HEADROOM_MS,
  );
  assert.equal(
    CONTROL_STOP_REFRESH_GRACE_MS + SIGN_IN_WAIT_REQUEST_GRACE_HEADROOM_MS,
    9_500,
  );
  assert.equal(
    shutdownRequestGraceMsForStop(
      { source: 'control' },
      { waitingForSignIn: false, windowsShutdownGraceMs: WINDOWS_SHUTDOWN_REQUEST_GRACE_MS, platform: 'darwin' },
    ),
    undefined,
  );
  assert.equal(
    shutdownRequestGraceMsForStop(
      { source: 'sigterm' },
      { waitingForSignIn: true, windowsShutdownGraceMs: WINDOWS_SHUTDOWN_REQUEST_GRACE_MS, platform: 'darwin' },
    ),
    undefined,
  );
  assert.equal(
    shutdownRequestGraceMsForStop(
      { source: 'sigterm' },
      { waitingForSignIn: true, windowsShutdownGraceMs: WINDOWS_SHUTDOWN_REQUEST_GRACE_MS, platform: 'linux' },
    ),
    undefined,
  );
  assert.equal(
    shutdownRequestGraceMsForStop(
      { source: 'sigint' },
      { waitingForSignIn: true, windowsShutdownGraceMs: WINDOWS_SHUTDOWN_REQUEST_GRACE_MS, platform: 'darwin' },
    ),
    undefined,
  );
  assert.equal(
    shutdownRequestGraceMsForStop(
      { source: 'ownership' },
      { waitingForSignIn: true, windowsShutdownGraceMs: WINDOWS_SHUTDOWN_REQUEST_GRACE_MS, platform: 'darwin' },
    ),
    undefined,
  );
  assert.equal(
    shutdownRequestGraceMsForStop(
      { source: 'internal' },
      { waitingForSignIn: true, windowsShutdownGraceMs: WINDOWS_SHUTDOWN_REQUEST_GRACE_MS, platform: 'darwin' },
    ),
    undefined,
  );
  assert.equal(
    shutdownRequestGraceMsForStop(
      { source: 'windows-shutdown' },
      { waitingForSignIn: true, windowsShutdownGraceMs: WINDOWS_SHUTDOWN_REQUEST_GRACE_MS, platform: 'win32' },
    ),
    WINDOWS_SHUTDOWN_REQUEST_GRACE_MS,
  );
});

test('manual stop while a window request waits on sign-in extends request grace to 9.5s and records clean_exit', async t => {
  let authClosed = false;
  const authRefreshControl = createAuthRefreshAbortControl({ isClosed: () => authClosed });
  t.after(() => authRefreshControl.dispose());

  let signInStarted!: () => void;
  const signInEntered = new Promise<void>(resolve => { signInStarted = resolve; });
  const authRefreshFlight = authRefreshControl.track(({ inFlightSignal }) => new Promise<void>((_resolve, reject) => {
    signInStarted();
    inFlightSignal.addEventListener('abort', () => {
      reject(Object.assign(new Error('sign-in aborted on stop'), { name: 'AbortError' }));
    }, { once: true });
  }));
  authRefreshFlight.catch(() => undefined);
  await signInEntered;

  let windowWaiting!: () => void;
  const windowEntered = new Promise<void>(resolve => { windowWaiting = resolve; });
  const server = createHostServer({
    token: 'tok-sign-in-wait',
    instanceId: 'inst-sign-in-wait',
    probe: async () => {
      windowWaiting();
      await authRefreshFlight.catch(() => undefined);
      return { pid: process.pid, runtime: { state: 'error' } };
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const windowResponsePromise = fetch(`http://127.0.0.1:${address.port}/control/attachment`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer tok-sign-in-wait',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ capabilities: [] }),
  });
  await windowEntered;

  const owner = { source: 'control' as const, intent: 'user' as const, handoff: false };
  authClosed = true;
  const waitingForSignIn = Boolean(authRefreshFlight || authRefreshControl.hasActive());
  assert.equal(waitingForSignIn, true);
  const requestGraceMs = shutdownRequestGraceMsForStop(owner, {
    waitingForSignIn,
    windowsShutdownGraceMs: WINDOWS_SHUTDOWN_REQUEST_GRACE_MS,
  });
  assert.equal(requestGraceMs, 9_500);
  authRefreshControl.abort(authRefreshGraceMsForStop(owner));

  const ownerBoundary = createOwnerBoundaryStop({ beginStop: () => {} });
  let cleanExitWritten = false;
  const startedAt = Date.now();
  const outcome = await settleHostStop(owner, {
    shutdown: () => finishHostShutdown(ownerBoundary, server, {
      requestGraceMs,
      handoff: async () => {},
      prepare: async errors => {
        const settled = await Promise.allSettled([
          settleAuthRefreshFlightForBoundary(authRefreshFlight),
        ]);
        errors.push(...settled.filter(result => result.status === 'rejected').map(result => result.reason));
      },
      dispose: async () => {},
      stopProxy: async () => {},
      closeResources: () => { authRefreshControl.dispose(); },
      releaseService: () => {},
    }),
    finishClean: async () => { cleanExitWritten = true; },
    closeAfter: async () => {},
    ownershipLost: () => false,
  });
  const elapsedMs = Date.now() - startedAt;
  const windowResponse = await windowResponsePromise;

  assert.equal(windowResponse.status, 200);
  assert.equal(outcome.status, 'completed');
  assert.equal(cleanExitWritten, true);
  assert.ok(elapsedMs >= 7_500 && elapsedMs < 9_800, `expected manual stop to finish inside 9.5s grace right after 8s auth abort, got ${elapsedMs}ms`);
});

test('manual stop with both hanging sign-in refresh and hanging unrelated request enters dispose within 10s, flushes data, closes db, and skips clean_exit', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-sign-in-and-hang-')));
  const profile = path.join(root, 'profile');
  const appData = path.join(root, 'appData');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(appData, { recursive: true });
  configureUserDataDir(profile);
  configureAppDataDir(appData);
  const ownerId = 'owner-hang';
  configureHostOwner({ userDataDir: profile, ownerId });
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const { db, drizzle } = await openOwnerDatabase({
    userDataDir: profile,
    ownerId,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
  });
  let dbClosed = false;
  t.after(() => {
    if (!dbClosed) db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const flushFile = path.join(profile, 'flushed-during-dispose.txt');

  let authClosed = false;
  const authRefreshControl = createAuthRefreshAbortControl({ isClosed: () => authClosed });
  t.after(() => authRefreshControl.dispose());

  let signInStarted!: () => void;
  const signInEntered = new Promise<void>(resolve => { signInStarted = resolve; });
  const authRefreshFlight = authRefreshControl.track(({ inFlightSignal }) => new Promise<void>((_resolve, reject) => {
    signInStarted();
    inFlightSignal.addEventListener('abort', () => {
      reject(Object.assign(new Error('sign-in aborted on stop'), { name: 'AbortError' }));
    }, { once: true });
  }));
  authRefreshFlight.catch(() => undefined);
  await signInEntered;

  let unrelatedEntered!: () => void;
  const unrelatedStarted = new Promise<void>(resolve => { unrelatedEntered = resolve; });
  let releaseUnrelated!: () => void;
  const unrelatedHang = new Promise<void>(resolve => { releaseUnrelated = resolve; });
  const server = createHostServer({
    token: 'tok-hang-both',
    instanceId: 'inst-hang-both',
    probe: async () => {
      unrelatedEntered();
      await unrelatedHang;
      return { pid: process.pid, runtime: { state: 'ready' } };
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    releaseUnrelated();
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const unrelatedFetch = fetch(`http://127.0.0.1:${address.port}/control/attachment`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer tok-hang-both',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ capabilities: [] }),
  }).catch(() => undefined);
  await unrelatedStarted;

  const owner = { source: 'control' as const, intent: 'user' as const, handoff: false };
  authClosed = true;
  const waitingForSignIn = Boolean(authRefreshFlight || authRefreshControl.hasActive());
  const requestGraceMs = shutdownRequestGraceMsForStop(owner, {
    waitingForSignIn,
    windowsShutdownGraceMs: WINDOWS_SHUTDOWN_REQUEST_GRACE_MS,
  });
  assert.equal(requestGraceMs, 9_500);
  authRefreshControl.abort(authRefreshGraceMsForStop(owner));

  const ownerBoundary = createOwnerBoundaryStop({ beginStop: () => {} });
  let cleanExitWritten = false;
  let disposeStartedAt = 0;
  let disposeFinished = false;
  const startedAt = Date.now();
  const outcome = await settleHostStop(owner, {
    shutdown: () => finishHostShutdown(ownerBoundary, server, {
      requestGraceMs,
      handoff: async () => {},
      prepare: async errors => {
        const settled = await Promise.allSettled([
          settleAuthRefreshFlightForBoundary(authRefreshFlight),
        ]);
        errors.push(...settled.filter(result => result.status === 'rejected').map(result => result.reason));
      },
      dispose: async () => {
        disposeStartedAt = Date.now();
        await drizzle.insert(sessions).values({
          id: 'flushed-during-dispose',
          title: 'Flushed before exit',
          status: 'active',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        });
        await fs.promises.writeFile(flushFile, 'flushed-before-exit', 'utf8');
        db.close();
        dbClosed = true;
        disposeFinished = true;
      },
      stopProxy: async () => {},
      closeResources: () => { authRefreshControl.dispose(); },
      releaseService: () => {},
    }),
    finishClean: async () => { cleanExitWritten = true; },
    closeAfter: async () => {},
    ownershipLost: () => false,
  });
  releaseUnrelated();
  await unrelatedFetch;

  assert.ok(disposeStartedAt > 0, 'dispose must run even when an unrelated request hangs');
  const disposeDelayMs = disposeStartedAt - startedAt;
  assert.ok(disposeDelayMs >= 9_000 && disposeDelayMs < 10_000, `expected dispose to start within 10s (after 9.5s grace), got ${disposeDelayMs}ms`);
  assert.equal(disposeFinished, true);
  assert.equal(dbClosed, true);
  assert.equal(db.open, false);
  assert.equal(fs.readFileSync(flushFile, 'utf8'), 'flushed-before-exit');
  assert.equal(outcome.status, 'failed');
  assert.equal(cleanExitWritten, false);
});
