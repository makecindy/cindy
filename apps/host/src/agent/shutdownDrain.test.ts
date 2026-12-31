import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { reconcileSavepointRefsForDeletedSessions } from '../../../desktop/src/main/git-snapshot/savepointCleanup.js';
import { listSavepointRefs, savepointRefForSession } from '../../../desktop/src/main/git-snapshot/savepointRefs.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { serializeAuthSessionRecord } from '@cindy/auth-client';
import { AUTH_SESSION_KEY } from '../../../desktop/src/main/authCredentialKeys.js';
import { HostRefreshDeferredError } from '../auth/refresh.mjs';
import {
  authRefreshGraceMsForStop,
  CONTROL_STOP_REFRESH_GRACE_MS,
  createAuthRefreshAbortControl,
  MAC_SIGTERM_REFRESH_GRACE_MS,
  WINDOWS_SHUTDOWN_REFRESH_GRACE_MS,
} from '../auth/refresh-shutdown.js';
import { resolveAccountUser } from '../auth/resolve-account-user.js';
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
  const abortStart = Date.now();
  control2.abort(80);
  await assert.rejects(hungRefresh, HostRefreshDeferredError);
  const elapsed = Date.now() - abortStart;
  assert.ok(elapsed >= 50 && elapsed < 1_000, `expected bounded grace abort, got ${elapsed}ms`);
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
