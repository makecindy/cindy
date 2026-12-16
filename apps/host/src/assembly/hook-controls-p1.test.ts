import '../boot-settings.ts';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import {
  HOOK_FEATURE_PROVIDER_BEHAVIOR, HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_PREFS,
  HOOK_FEATURE_PROVIDER_TELEGRAM, HOOK_FEATURE_SESSION_NEW, HOOK_FEATURE_SESSION_PICKER,
  makeProviderBindState, makeProviderPrefsState, type HookMessage,
} from '@cindy/slack-hook-protocol';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, onAppSessionInvalidated, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import { dataOwnerStorageKey } from '../../../desktop/src/main/dataOwnerPath.ts';
import { withCrossProcessLock } from '../../../desktop/src/main/device-link/crossProcessLock.ts';
import { getHostWorkspaceProviderSourceStore, listWorkspaceProviderSources } from '../../../desktop/src/main/hook-control/workspaceProviderSourceStore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { HOOK_CONTROL_EVENT as changed, HOOK_CONTROL_INVOKE as hook } from '../../../desktop/src/shared/hookControlIpc.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.ts';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.ts';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.ts';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { OFFICIAL_SETTINGS_FILE } from '../official-settings-file.ts';
import { createHostOfficialTelegramConnection } from '../official-telegram-connection.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createOfficialConnectionProjection } from '../telegram-runtime.ts';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { assembleHostFamilies, HOST_FAMILY_ASSEMBLY } from './manifest.ts';
import { batchTwoSources, createSessionControlAdmission } from './wiring/services.ts';
import { wireWave4ImSettings } from './wiring/wave4-im-settings.ts';

type PrefRow = {
  channel: string; teamId: string | null; workspace: string; model: string | null;
  effort: string | null; agentKind: string | null; permissionMode: string | null; dirty?: boolean;
};
type PrefsDoc = {
  version: number; migrated?: Record<string, boolean>; sharedAdopted?: Record<string, boolean> | string;
  sharedOrigin?: Record<string, string>; entries: PrefRow[]; padding?: string;
};
type SourceRow = { channel: string; teamId: string | null; workspace: string; providerId: string; adoptionProof?: string };
type SourcesDoc = { entries: SourceRow[]; padding?: string };

const controls = 'hook-controls';
const entries = [...(HOST_IPC_FAMILIES[controls] ?? [])];
const OFFICIAL_FEATURES = [
  HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_BEHAVIOR, HOOK_FEATURE_PROVIDER_PREFS,
  HOOK_FEATURE_PROVIDER_TELEGRAM, HOOK_FEATURE_SESSION_PICKER, HOOK_FEATURE_SESSION_NEW,
];
const makePref = (channel: string, workspace: string, model: string | null, extra: Partial<PrefRow> = {}): PrefRow =>
  ({ channel, teamId: null, workspace, model, effort: null, agentKind: null, permissionMode: null, ...extra });
const telegram = makePref('telegram', 'alpha', 'tg-model', { effort: 'high', agentKind: 'codex', permissionMode: 'ask' });
const routeRow: SourceRow = { channel: 'telegram', teamId: null, workspace: 'alpha', providerId: 'tg-prov' };
const other: SourceRow = { ...routeRow, workspace: 'other', channel: 'shared', providerId: 'manual-other' };
const writeJson = (file: string, data: object | string) => fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
const readJson = <T>(file: string) => JSON.parse(fs.readFileSync(file, 'utf8')) as T;
const adoptedMap = (doc: PrefsDoc) => typeof doc.sharedAdopted === 'object' && doc.sharedAdopted !== null ? doc.sharedAdopted : undefined;

async function until(check: () => boolean, timeoutMs = 6000) {
  const signal = AbortSignal.timeout(timeoutMs);
  // real-wait: Cross-process lock files and async disk commits have no shared in-process event; poll until deadline.
  while (!check()) await delay(15, undefined, { signal });
}

function waitTelegramClean(prefsFile: string, workspace: string, requireMigrated = false) {
  return until(() => {
    try {
      const parsed = readJson<PrefsDoc>(prefsFile);
      const ready = !requireMigrated || (parsed.migrated?.telegram === true && adoptedMap(parsed)?.telegram === true);
      return ready && parsed.entries.some(e => e.channel === 'telegram' && e.workspace === workspace && e.dirty === false);
    } catch { return false; }
  });
}

function createSyntheticTransport(frames: HookMessage[]) {
  return (opts: Parameters<NonNullable<Parameters<typeof createHostOfficialTelegramConnection>[0]['createTransport']>>[0]) => {
    const reply = (replyTo: string, prefs: Parameters<typeof makeProviderPrefsState>[0]['prefs']) =>
      makeProviderPrefsState({ replyTo, provider: 'telegram', bindingId: 'tg-binding-1', scopeId: 'bot-1', bound: true, prefs });
    const send = (msg: HookMessage) => {
      frames.push(msg);
      if (msg.type === 'provider.prefs.get') queueMicrotask(() => opts.onMessage(reply(msg.payload.requestId, []), send));
      else if (msg.type === 'provider.prefs.set') queueMicrotask(() => opts.onMessage(reply(msg.payload.requestId, [{
        workspace: msg.payload.workspace, model: msg.payload.model ?? null, effort: msg.payload.effort ?? null,
        agentKind: msg.payload.agentKind ?? null, permissionMode: msg.payload.permissionMode ?? null,
      }]), send));
      return true;
    };
    queueMicrotask(() => {
      opts.onWelcome?.({ serverName: 'synthetic-relay', features: OFFICIAL_FEATURES });
      opts.onStatus('connected', null);
      opts.onMessage(makeProviderBindState({
        provider: 'telegram', replyTo: null, state: 'confirmed', attemptId: null, bindingId: 'tg-binding-1',
        principalId: 'user-1', principalName: 'User One', scopeId: 'bot-1', scopeName: 'testbot',
        connectUrl: null, expiresAt: null, reason: null, remediationUrl: null, actions: ['revoke'],
      }), send);
    });
    return { send, dispose() {} };
  };
}

async function createFixture(context: TestContext, options: {
  onSyncSharedPrefs?: (assertRequest?: () => void) => Promise<void> | void;
  realOfficial?: boolean;
  beforeRealSyncSharedPrefs?: () => void;
} = {}) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hc-p1-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const prev = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => {
    if (prev === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = prev;
  });
  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const retired = path.join(root, 'retired');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(retired);
  let held = false, holdGen = 0;
  const gate = await admitHostProfile(profile, root, {
    target: profile, importSource: retired, assertCurrent() {},
    async verifyRetirement(p) { return { profile: p, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' }; },
  }, () => held);
  assert.ok(gate.admission);
  t.after(gate.release);
  configureAppDataDir(root);
  const login = (ownerId: string) => configureHostOwner({ userDataDir: profile, ownerId });
  login('fixture');
  const layout = hostRuntimeLayout();
  const sqliteVecExtPath = process.env.CINDY_HOST_SQLITE_VEC_PATH ?? layout.sqliteVecPath;
  configureSqliteVecExtPath(sqliteVecExtPath);
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId: 'fixture', isPackaged: false, drizzleDir: layout.drizzleDir, sqliteVecExtPath });
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, 'fixture');
  t.after(() => {
    clearCurrentDbClient(client);
    opened.db.close();
  });
  const lease = gate.admission;
  const events = createEventHub();
  const pushes: Array<Record<string, unknown>> = [];
  t.after(events.subscribe((event: Record<string, unknown>) => pushes.push(event)));
  const owner = getActiveDataOwnerPushStamp();
  const originalDb = getCurrentDbClientSnapshot()!;
  const current = () => getActiveDataOwnerPushStamp().ownerGeneration === owner.ownerGeneration &&
    getCurrentDbClientSnapshot() === originalDb && getActiveDataOwnerPushStamp().dataOwnerId === owner.dataOwnerId;
  const session = createSessionControlAdmission(lease, getActiveDataOwnerPushStamp, onAppSessionInvalidated)!;
  t.after(session.dispose);
  const assertWritable = () => lease.assertCurrent();
  const profileHoldGeneration = () => holdGen;
  const taskWriteAdmission = { assertWritable, profileHoldGeneration, readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending };
  const ownerRoot = ownerScopedUserDataPath();
  fs.mkdirSync(ownerRoot, { recursive: true });
  const prefsFile = path.join(ownerRoot, 'hook-workspace-prefs.json');
  const sourceFile = path.join(ownerRoot, 'hook-workspace-provider-source.json');
  let syncCalls = 0;
  const frames: HookMessage[] = [];
  let projection: ReturnType<typeof createOfficialConnectionProjection> | null = null;
  if (options.realOfficial) {
    writeJson(prefsFile, { version: 1, migrated: {}, entries: [makePref('shared', 'warmup', 'warmup-m')] });
    const accountFingerprint = dataOwnerStorageKey('fixture');
    const settingsFile = path.join(ownerRoot, OFFICIAL_SETTINGS_FILE);
    writeJson(settingsFile, { version: 2, accounts: { [accountFingerprint]: { telegram: { enabled: true } } }, workspaces: {} });
    const conn = createHostOfficialTelegramConnection({
      ownerRoot, settingsFile, admission: lease, accountFingerprint, isCurrent: current, assertWritable,
      getTelegramUrl: () => 'wss://synthetic.invalid/telegram', getFeishuUrl: () => '', getDiscordUrl: () => '',
      getAuthToken: async () => 'synthetic-token', refreshAuthToken: async () => false,
      deviceInfo: () => ({ deviceId: 'synthetic-device', deviceName: 'Synthetic Device' }),
      agents: ['codex'], listAgentModels: async () => [], createTransport: createSyntheticTransport(frames),
    });
    t.after(async () => {
      held = false;
      await conn.close();
    });
    conn.start();
    await conn.preparation();
    await until(() => Boolean(conn.inboxScope()) && conn.status().bindingState === 'confirmed');
    await until(() => frames.some(frame => frame.type === 'provider.prefs.set' && frame.payload.workspace === 'warmup'));
    await waitTelegramClean(prefsFile, 'warmup', true);
    await withCrossProcessLock(`${prefsFile}.lock`, { label: 'startup-quiesce', waitMs: 5000 }, async () => {});
    frames.length = 0;
    projection = createOfficialConnectionProjection(conn, profile, () => {
      if (!current()) throw new Error('[NOT_FOUND] Account changed');
    }, profileHoldGeneration);
    projection.start();
    t.after(() => projection?.stop());
  }
  const officialObj = {
    assertHookIdentity() {},
    syncSharedPrefs(assertRequest?: () => void) {
      syncCalls += 1;
      return options.onSyncSharedPrefs?.(assertRequest);
    },
    officialSettings: () => ({
      store: {}, manager: {},
      assertCurrent() {
        if (held) throw new Error('[PRECONDITION_FAILED] Official IM settings held');
        lease.assertCurrent();
      },
    }),
  };
  let cachedWrap: { src: object; wrapped: unknown } | null = null;
  const resolveOfficial = () => {
    if (!projection) return officialObj as never;
    const projected = projection.connection(session.current());
    if (!projected || !options.beforeRealSyncSharedPrefs) return projected as never;
    if (cachedWrap?.src !== projected) {
      cachedWrap = {
        src: projected,
        wrapped: {
          ...projected,
          async syncSharedPrefs(assertRequest?: () => void) {
            syncCalls += 1;
            options.beforeRealSyncSharedPrefs?.();
            await projected.syncSharedPrefs(assertRequest);
          },
        },
      };
    }
    return cachedWrap.wrapped as never;
  };
  const instanceId = randomUUID();
  const inputQueue = { profileHoldGeneration, canSettleTurnControls: current };
  const owners = createWave4RuntimeOwners({
    ...taskWriteAdmission, profileDir: profile, instanceId, admission: () => lease,
    heldReason: () => held ? 'held' : null, maker: () => null, orca: () => null,
    captureDocument: (req, writer) => controllers.captureDocument(req, getActiveDataOwnerPushStamp, writer),
  });
  const controllers = owners.bindConfirmations(createHostConfirmations({ current }));
  t.after(() => controllers.close());
  const batchServices = { profileDir: profile, telegram: {}, inputQueue, taskWriteAdmission, eventHub: events, hostLog: console } as unknown as Parameters<typeof batchTwoSources>[0];
  const second = batchTwoSources(batchServices, { current, credentials: {} } as unknown as Parameters<typeof batchTwoSources>[1]);
  (await owners.beginStartup())({ current, second, im: { official: resolveOfficial }, rotate: async () => assert.fail('unexpected rotation') });
  t.after(owners.retire);
  const ctx = testAssemblyContext({ profileDir: profile, assertWritable, profileHoldGeneration, eventHub: events, ...wireWave4ImSettings({ captureWave4: owners.capture }) });
  const bindings = assembleHostFamilies(HOST_FAMILY_ASSEMBLY.filter(entry => entry.family === controls), ctx)[controls];
  const route = createHostIpcRoute({ instanceId, entries, bindings, readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable });
  const streamId = randomUUID(), streamController = new AbortController();
  t.after(() => streamController.abort());
  const disconnect = controllers.connect(streamId, () => true);
  t.after(() => disconnect());
  const documentStream = { id: streamId, signal: streamController.signal, registerDocument: (document: string) => disconnect.registerDocument(document, owner, () => true) };
  async function open(documentId: string) {
    const baseHeaders = { 'x-cindy-host-instance': instanceId, 'x-cindy-model-connection': streamId, 'x-cindy-ipc-document': documentId };
    const dispatch = async (channel: string, body: Record<string, unknown>, extraHeaders?: Record<string, string>) => {
      const onFinish: Array<() => void> = [];
      try {
        return await route.handle({
          channel, caller: 'local-api:test', headers: { ...baseHeaders, ...extraHeaders }, body: { owner, ...body },
          trustedNativeClient: true, assertCallerAuthorized() {}, onReplyFinished(cb: () => void) { onFinish.push(cb); }, documentStream,
        });
      } finally { for (const cb of onFinish) cb(); }
    };
    const openedDoc = await dispatch(DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
    assert.equal(openedDoc.status, 200);
    const ticket = openedDoc.body.result;
    return {
      call(key: string, payload?: unknown) {
        const entry = entries.find(e => e.channel === key);
        return dispatch(key, { args: payload === undefined ? [] : [payload], documentTicket: ticket },
          entry ? { 'x-cindy-ipc-contract': hostIpcFingerprint(entry) } : undefined);
      },
    };
  }
  return {
    profile, prefsFile, sourceFile, pushes, frames, open, login, projection, session,
    syncCalls: () => syncCalls,
    hold(value: boolean) {
      held = value;
      holdGen += 1;
    },
  };
}

type Fixture = Awaited<ReturnType<typeof createFixture>>;
type Doc = Awaited<ReturnType<Fixture['open']>>;
type ProjectedOfficial = NonNullable<ReturnType<NonNullable<Fixture['projection']>['connection']>>;

const readPrefs = (f: Fixture) => readJson<PrefsDoc>(f.prefsFile);
const readSources = (f: Fixture) => readJson<SourcesDoc>(f.sourceFile);
const readPair = (f: Fixture) => [f.prefsFile, f.sourceFile].map(file => fs.readFileSync(file, 'utf8'));
const pushesFor = (f: Fixture, channel: string = changed.SHARED_PREFS_CHANGED) => f.pushes.filter(p => p.channel === channel).length;
const hasPref = (f: Fixture, pred: (e: PrefRow) => boolean) => readPrefs(f).entries.some(pred);
const hasSource = (f: Fixture, pred: (e: SourceRow) => boolean) => readSources(f).entries.some(pred);
const padJson = <T extends { padding?: string }>(obj: T, bytes: number) => {
  const padded = { ...obj, padding: '' };
  if (bytes) padded.padding = 'a'.repeat(bytes - Buffer.byteLength(JSON.stringify(padded)));
  return JSON.stringify(padded);
};
const writePair = (f: Fixture, prefs: PrefsDoc | string, sources: SourcesDoc | string) => {
  writeJson(f.prefsFile, prefs);
  writeJson(f.sourceFile, sources);
};
const seedAlphaTelegram = (f: Fixture) => writePair(f,
  { version: 1, migrated: { telegram: true }, entries: [makePref('telegram', 'alpha', 'tg-model', { agentKind: 'codex', permissionMode: 'ask' })] },
  { entries: [routeRow] });
const seedEmpty = (f: Fixture) => writePair(f, { version: 1, migrated: {}, entries: [] }, { entries: [] });
const seedAdopted = (f: Fixture, rows: PrefRow[] = []) =>
  writePair(f, { version: 1, migrated: { telegram: true }, sharedAdopted: { telegram: true }, entries: rows }, { entries: [] });
const seedPair = (f: Fixture, routes = [routeRow, other], bytes = 0) => {
  writePair(f, padJson({ version: 1, migrated: { telegram: true }, entries: [telegram] } as PrefsDoc, bytes), { entries: routes });
  return readPair(f);
};

async function runUnderLock<T>(
  lockFile: string, label: string, invoke: () => Promise<T>,
  opts: { onRelease?: () => void; whileHeld?: () => Promise<void>; holdMs?: number } = {},
): Promise<T> {
  const release = Promise.withResolvers<void>(), acquired = Promise.withResolvers<void>();
  const holder = withCrossProcessLock(lockFile, { label, waitMs: 5000 }, async (status) => {
    assert.equal(status.held, true);
    acquired.resolve();
    await release.promise;
    opts.onRelease?.();
  });
  await acquired.promise;
  const pending = invoke();
  if (opts.whileHeld) await opts.whileHeld();
  else {
    // real-wait: Hold cross-process lock past 40ms retry interval to verify waiter blocks on lock.
    await delay(opts.holdMs ?? 150);
  }
  release.resolve();
  await holder;
  return pending;
}

async function waitThenTrigger(trigger: () => void, beforeTrigger?: () => Promise<void>) {
  if (beforeTrigger) await beforeTrigger();
  // real-wait: Hold lock past retry interval before mutating authority so retry loop observes the transition.
  await delay(120);
  trigger();
  // real-wait: Allow lock retry loop to observe authority loss before releasing the lock.
  await delay(120);
}

const settleSync = (projected: ProjectedOfficial) =>
  projected.syncSharedPrefs().then(() => ({ ok: true as const }), (error: unknown) => ({ ok: false as const, error }));

for (const [name, docId, lockOf, label, onRelease, assertConcurrent] of [
  [
    'F3a-lock: SHARED_PREFS_GET adoption waits for prefs.lock and preserves concurrent writes',
    'doc-1', (f: Fixture) => `${f.prefsFile}.lock`, 'test-holder',
    (f: Fixture) => {
      const raw = readPrefs(f);
      assert.equal(adoptedMap(raw)?.telegram, undefined, 'F3a BUG: adoptReadyChannels bypassed prefs.lock while lock was held');
      assert.equal(hasSource(f, e => e.channel === 'shared'), false, 'F3a BUG: adoptReadyChannels bypassed lock and wrote sourceFile');
      raw.entries.push(makePref('slack', 'beta', 'slack-concurrent', { teamId: 'T1' }));
      writeJson(f.prefsFile, raw);
    },
    (f: Fixture) => {
      assert.equal(adoptedMap(readPrefs(f))?.telegram, true);
      assert.equal(hasPref(f, e => e.channel === 'slack' && e.workspace === 'beta'), true);
    },
  ],
  [
    'F3a-source-lock-retry: SHARED_PREFS_GET retries source CAS conflict under source.lock and preserves concurrent routes',
    'doc-1s', (f: Fixture) => `${f.sourceFile}.lock`, 'test-src-retry',
    (f: Fixture) => {
      const raw = readSources(f);
      assert.equal(raw.entries.some(e => e.channel === 'shared'), false);
      raw.entries.push({ channel: 'slack', teamId: 'T9', workspace: 'gamma', providerId: 'slack-concurrent-prov' });
      writeJson(f.sourceFile, raw);
    },
    (f: Fixture) => assert.equal(hasSource(f, e => e.channel === 'slack' && e.workspace === 'gamma' && e.providerId === 'slack-concurrent-prov'), true),
  ],
] as const) {
  test(name, async t => {
    const f = await createFixture(t);
    seedAlphaTelegram(f);
    const doc = await f.open(docId);
    const res = await runUnderLock(lockOf(f), label, () => doc.call(hook.SHARED_PREFS_GET), { onRelease: () => onRelease(f) });
    assert.equal(res.status, 200);
    assertConcurrent(f);
    assert.equal(hasSource(f, e => e.channel === 'shared' && e.workspace === 'alpha' && e.providerId === 'tg-prov'), true);
    assert.equal(pushesFor(f), 1);
  });
}

test('F3a-corrupt: adoption fails closed without overwriting corrupt prefs, malformed metadata, or mid-wait corrupt source', async t => {
  const f = await createFixture(t);
  const doc = await f.open('doc-1c');
  const assertSourceUnchanged = (status: number, expected: string) => {
    assert.notEqual(status, 200);
    assert.equal(fs.readFileSync(f.sourceFile, 'utf8'), expected);
    assert.equal(adoptedMap(readPrefs(f))?.telegram, undefined);
  };
  writePair(f, { version: 1, migrated: { telegram: true }, entries: [makePref('telegram', 'alpha', 'tg-model')] }, '{corrupt-source');
  assertSourceUnchanged((await doc.call(hook.SHARED_PREFS_GET)).status, '{corrupt-source');
  writePair(f, { version: 1, migrated: {}, sharedAdopted: 'corrupt', entries: [] }, { entries: [] });
  assert.notEqual((await doc.call(hook.SHARED_PREFS_SET, { workspace: 'alpha', patch: { model: 'm1' } })).status, 200);
  assert.equal(readPrefs(f).sharedAdopted, 'corrupt');
  writePair(f, { version: 1, migrated: { telegram: true }, entries: [makePref('telegram', 'alpha', 'tg-model')] }, { entries: [] });
  const r3 = await runUnderLock(`${f.prefsFile}.lock`, 'test-mid-corrupt', () => doc.call(hook.SHARED_PREFS_GET),
    { onRelease: () => writeJson(f.sourceFile, '{corrupt-mid') });
  assertSourceUnchanged(r3.status, '{corrupt-mid');
  assert.equal(pushesFor(f), 0);
});

test('F3a-authority: SHARED_PREFS_GET adoption aborts without writes on hold or generation change while waiting on lock', async t => {
  const f = await createFixture(t);
  seedAlphaTelegram(f);
  const doc = await f.open('doc-1b');
  for (const [label, trigger, checkStatus, checkSources] of [
    ['test-auth-holder', () => f.hold(true), (s: number) => assert.notEqual(s, 200), true],
    ['test-gen-holder', () => f.login('fixture'), (s: number) => assert.equal(s, 409), false],
  ] as const) {
    const res = await runUnderLock(`${f.prefsFile}.lock`, label, () => doc.call(hook.SHARED_PREFS_GET), { whileHeld: () => waitThenTrigger(trigger) });
    checkStatus(res.status);
    assert.equal(adoptedMap(readPrefs(f))?.telegram, undefined, 'F3a BUG: wrote sharedAdopted despite authority loss');
    if (checkSources) assert.equal(hasSource(f, e => e.channel === 'shared'), false, 'F3a BUG: wrote shared source despite authority loss');
    assert.equal(pushesFor(f), 0);
    f.hold(false);
  }
});

test('F3a-single-push: SHARED_PREFS_SET with pending adoption emits SHARED_PREFS_CHANGED once and subsequent GET emits none', async t => {
  const f = await createFixture(t);
  seedAlphaTelegram(f);
  const doc = await f.open('doc-1p');
  const setRes = await doc.call(hook.SHARED_PREFS_SET, { workspace: 'beta', patch: { model: 'beta-m1' } });
  assert.equal(setRes.status, 200);
  const prefs = (setRes.body.result as { prefs: { prefs: Array<{ workspace: string; model: string | null }> } }).prefs.prefs;
  assert.equal(prefs.some(row => row.workspace === 'alpha' && row.model === 'tg-model'), true);
  assert.equal(prefs.some(row => row.workspace === 'beta' && row.model === 'beta-m1'), true);
  assert.equal(pushesFor(f), 1);
  assert.equal((await doc.call(hook.SHARED_PREFS_GET)).status, 200);
  assert.equal(pushesFor(f), 1);
});

for (const [name, docId, lock, label, providerId, expectStatus, expectPushes, onRelease, trigger, verify] of [
  ['F2-corrupt: WORKSPACE_PROVIDER_SOURCE_SET(shared) preserves corrupt prefs after primary commit and pushes once', 'doc-2', 'source', 'test-source-holder', 'prov-a', 200, 1,
    (f: Fixture) => writeJson(f.prefsFile, '{corrupt'), undefined, (f: Fixture) => assert.equal(fs.readFileSync(f.prefsFile, 'utf8'), '{corrupt', 'F2 BUG: noteSharedPrefEdited overwrote corrupt prefs file')],
  ['F2-throw: WORKSPACE_PROVIDER_SOURCE_SET(shared) does not return 500 or swallow push when prefs becomes unreadable after primary commit', 'doc-3', 'source', 'test-source-dir', 'prov-dir', 200, 1,
    (f: Fixture) => {
      fs.rmSync(f.prefsFile);
      fs.mkdirSync(f.prefsFile);
    }, undefined, () => {}],
  ['F2-lock-authority: noteSharedPrefEdited waits for prefs.lock and does not write after hold', 'doc-4', 'prefs', 'test-prefs-lock', 'prov-lock', 200, 1,
    (f: Fixture) => assert.equal(readPrefs(f).sharedOrigin?.repo, undefined, 'F2 BUG: noteSharedPrefEdited bypassed prefs.lock'),
    (f: Fixture) => f.hold(true), (f: Fixture) => assert.equal(readPrefs(f).sharedOrigin?.repo, undefined, 'F2 BUG: wrote sharedOrigin after hold')],
  ['F2-generation-change: post-primary generation bump blocks sharedOrigin write and cross-generation push', 'doc-4g', 'prefs', 'test-prefs-gen', 'prov-gen', 409, 0,
    undefined, (f: Fixture) => f.login('fixture'), (f: Fixture) => assert.equal(readPrefs(f).sharedOrigin?.repo, undefined)],
] as const) {
  test(name, async t => {
    const f = await createFixture(t);
    seedEmpty(f);
    const doc = await f.open(docId);
    const res = await runUnderLock(`${lock === 'source' ? f.sourceFile : f.prefsFile}.lock`, label,
      () => doc.call(hook.WORKSPACE_PROVIDER_SOURCE_SET, { channel: 'shared', workspace: 'repo', providerId }),
      { onRelease: onRelease ? () => onRelease(f) : undefined,
        whileHeld: trigger ? () => waitThenTrigger(() => trigger(f), () => until(() => readSources(f).entries.length === 1)) : undefined });
    assert.equal(res.status, expectStatus, `Expected ${expectStatus}, got ${res.status}: ${JSON.stringify(res.body)}`);
    verify(f);
    assert.equal(pushesFor(f, changed.WORKSPACE_PROVIDER_SOURCE_CHANGED), expectPushes, 'F2 BUG: WORKSPACE_PROVIDER_SOURCE_CHANGED push mismatch');
  });
}

test('F3b-throw: SHARED_PREFS_SET when syncSharedPrefs fails post-commit returns 200 and pushes once', async t => {
  const f = await createFixture(t, { onSyncSharedPrefs() { throw new Error('simulated post-commit sync failure'); } });
  seedEmpty(f);
  const res = await (await f.open('doc-5')).call(hook.SHARED_PREFS_SET, { workspace: 'repo', patch: { model: 'm1' } });
  assert.equal(res.status, 200, `F3b BUG: post-commit syncSharedPrefs throw caused ${res.status}: ${JSON.stringify(res.body)}`);
  assert.equal(pushesFor(f), 1);
});

async function openRealOfficial(t: TestContext, rows: PrefRow[] = [], beforeRealSyncSharedPrefs?: () => void) {
  const f = await createFixture(t, { realOfficial: true, beforeRealSyncSharedPrefs });
  seedAdopted(f, rows);
  return f;
}

test('F3b-real-official-positive: real official-telegram-connection syncSharedPrefs commits projection under lock and mirrors once', async t => {
  const f = await openRealOfficial(t);
  const res = await (await f.open('doc-6')).call(hook.SHARED_PREFS_SET, { workspace: 'alpha', patch: { model: 'shared-m1', effort: 'high' } });
  assert.equal(res.status, 200);
  assert.equal(hasPref(f, row => row.channel === 'shared' && row.workspace === 'alpha' && row.model === 'shared-m1'), true);
  assert.equal(hasPref(f, row => row.channel === 'telegram' && row.workspace === 'alpha' && row.model === 'shared-m1' && row.effort === 'high'), true);
  assert.equal(pushesFor(f), 1);
  await until(() => f.frames.some(frame => frame.type === 'provider.prefs.set' && frame.payload.workspace === 'alpha'));
});

test('F3b-real-official-corrupt: post-commit corruption before real syncSharedPrefs preserves corrupt file, returns 200, and pushes once', async t => {
  let corruptOnSync = false, prefsPath = '';
  const f = await openRealOfficial(t, [], () => { if (corruptOnSync) fs.writeFileSync(prefsPath, '{corrupt-sync'); });
  prefsPath = f.prefsFile;
  corruptOnSync = true;
  const res = await (await f.open('doc-7')).call(hook.SHARED_PREFS_SET, { workspace: 'alpha', patch: { model: 'shared-m2' } });
  assert.equal(res.status, 200);
  assert.equal(fs.readFileSync(f.prefsFile, 'utf8'), '{corrupt-sync');
  assert.equal(pushesFor(f), 1);
  assert.equal(f.syncCalls(), 1);
  assert.equal(f.frames.filter(frame => frame.type === 'provider.prefs.set').length, 0);
});

async function assertRealSyncAborts(f: Fixture, projected: ProjectedOfficial, workspace: string, model: string, label: string, trigger: () => void) {
  seedAdopted(f, [makePref('shared', workspace, model)]);
  f.frames.length = 0;
  const outcome = await runUnderLock(`${f.prefsFile}.lock`, label, () => settleSync(projected), { whileHeld: () => waitThenTrigger(trigger) });
  assert.equal(outcome.ok, false);
  assert.equal(hasPref(f, e => e.channel === 'telegram' && e.workspace === workspace), false);
  assert.equal(f.frames.filter(frame => frame.type === 'provider.prefs.set').length, 0);
}

test('F3b-real-official-lock-and-authority: real syncSharedPrefs waits on prefs.lock, preserves concurrent writes, and aborts on hold/generation loss', async t => {
  const f = await openRealOfficial(t, [makePref('shared', 'alpha', 'shared-lock')]);
  const projected = f.projection!.connection(f.session.current())!;
  const firstSync = await runUnderLock(`${f.prefsFile}.lock`, 'sync-lock-test', () => settleSync(projected), {
    onRelease() {
      const raw = readPrefs(f);
      assert.equal(raw.entries.some(e => e.channel === 'telegram'), false);
      raw.entries.push(makePref('slack', 'other', 'keep-me', { teamId: 'T1' }));
      writeJson(f.prefsFile, raw);
    },
  });
  assert.equal(firstSync.ok, true);
  assert.equal(hasPref(f, e => e.channel === 'slack' && e.workspace === 'other' && e.model === 'keep-me'), true);
  assert.equal(hasPref(f, e => e.channel === 'telegram' && e.workspace === 'alpha' && e.model === 'shared-lock'), true);
  await until(() => f.frames.some(frame => frame.type === 'provider.prefs.set' && frame.payload.workspace === 'alpha'));
  await waitTelegramClean(f.prefsFile, 'alpha');
  await assertRealSyncAborts(f, projected, 'beta', 'should-not-project', 'sync-hold-test', () => f.hold(true));
});

test('F3b-real-official-generation-change: real syncSharedPrefs aborts without writing on owner generation bump while waiting on prefs.lock', async t => {
  const f = await openRealOfficial(t);
  await assertRealSyncAborts(f, f.projection!.connection(f.session.current())!, 'delta', 'gen-lost-model', 'sync-gen-test', () => f.login('fixture'));
});

async function assertIdempotentGet(f: Fixture, doc: Doc, pair: string[], gen: ReturnType<typeof getActiveDataOwnerPushStamp>, expectedResult?: unknown) {
  assert.equal(pushesFor(f), 1);
  const second = await doc.call(hook.SHARED_PREFS_GET);
  assert.equal(second.status, 200);
  if (expectedResult !== undefined) assert.deepEqual(second.body.result, expectedResult);
  assert.deepEqual(readPair(f), pair);
  assert.equal(pushesFor(f), 1);
  assert.deepEqual(getActiveDataOwnerPushStamp(), gen);
}

async function recovered(f: Fixture, winner = 'telegram', beta = false) {
  const doc = await f.open(randomUUID()), gen = getActiveDataOwnerPushStamp();
  const first = beta ? await doc.call(hook.SHARED_PREFS_SET, { workspace: 'beta', patch: { model: 'user-beta' } }) : await doc.call(hook.SHARED_PREFS_GET);
  assert.equal(first.status, 200);
  const pair = readPair(f);
  const prefs = JSON.parse(pair[0]) as PrefsDoc, routes = JSON.parse(pair[1]) as SourcesDoc;
  const shared = prefs.entries.find(e => e.channel === 'shared' && e.workspace === 'alpha')!;
  assert.equal(adoptedMap(prefs)?.telegram, true);
  if (winner === 'feishu') assert.equal(adoptedMap(prefs)?.feishu, true);
  assert.equal(prefs.sharedOrigin?.alpha, winner);
  assert.deepEqual([shared.model, shared.agentKind, shared.effort, shared.permissionMode], [winner === 'telegram' ? 'tg-model' : 'fs-model', 'codex', 'high', 'ask']);
  if (beta) assert.ok(prefs.entries.some(e => e.workspace === 'beta' && e.model === 'user-beta'));
  assert.deepEqual(routes.entries.filter(e => e.workspace === 'other'), [other]);
  assert.deepEqual(routes.entries.filter(e => e.channel === 'shared' && e.workspace === 'alpha').map(e => e.providerId), [winner === 'telegram' ? 'tg-prov' : 'fs-prov']);
  assert.ok(listWorkspaceProviderSources().every(row => !Object.hasOwn(row, 'adoptionProof')));
  await assertIdempotentGet(f, doc, pair, gen, first.body.result);
}

async function checkManual(f: Fixture) {
  const doc = await f.open(randomUUID()), gen = getActiveDataOwnerPushStamp();
  assert.equal((await doc.call(hook.SHARED_PREFS_GET)).status, 200);
  const pair = readPair(f);
  const prefs = JSON.parse(pair[0]) as PrefsDoc, sources = JSON.parse(pair[1]) as SourcesDoc;
  assert.equal(adoptedMap(prefs)?.telegram, true);
  assert.ok(!prefs.entries.some(e => e.channel === 'shared' && e.model === 'tg-model'));
  assert.notEqual(prefs.sharedOrigin?.alpha, 'telegram');
  assert.ok(sources.entries.some(e => e.channel === 'shared' && e.providerId === 'user-choice'));
  assert.ok(sources.entries.some(e => e.providerId === other.providerId));
  await assertIdempotentGet(f, doc, pair, gen);
}

for (const [title, target, bytes] of [
  ['F3a size control 1048520 before either publication', 'prefs', 1048520],
  ['F3a size control 1048110 before either publication', 'prefs', 1048110],
  ['F3a source preflight rejects excess bytes without committing either file', 'source', 1048520],
] as const) {
  test(title, async t => {
    const f = await createFixture(t);
    const initial = seedPair(f, undefined, target === 'prefs' ? bytes : 0);
    const expectedPair = target === 'source' ? [initial[0], padJson(JSON.parse(initial[1]) as SourcesDoc, bytes)] : initial;
    if (target === 'source') writeJson(f.sourceFile, expectedPair[1]);
    else assert.equal(Buffer.byteLength(initial[0]), bytes);
    const doc = await f.open(randomUUID()), gen = getActiveDataOwnerPushStamp();
    const result = await doc.call(hook.SHARED_PREFS_GET);
    assert.deepEqual(getActiveDataOwnerPushStamp(), gen);
    if (target === 'prefs') t.diagnostic(JSON.stringify({ bytes, status: result.status, sourceChanged: expectedPair[1] !== readPair(f)[1], pushes: pushesFor(f) }));
    assert.equal(result.status, 500);
    assert.equal(pushesFor(f), 0);
    assert.deepEqual(readPair(f), expectedPair);
    if (target === 'prefs') writeJson(f.prefsFile, { ...JSON.parse(initial[0]) as PrefsDoc, padding: '' });
    else writeJson(f.sourceFile, initial[1]);
    await recovered(f);
  });
}

for (const mode of ['write-denied', 'hold', 'generation', 'higher-rank', 'manual']) {
  test('F3a interrupted after source publication ' + mode, async t => {
    const f = await createFixture(t);
    const [initial] = seedPair(f);
    const doc = await f.open(randomUUID()), gen = getActiveDataOwnerPushStamp();
    let events = 0;
    const off = getHostWorkspaceProviderSourceStore().onChanged(() => {
      events++;
      if (mode === 'generation') f.login('fixture');
      else if (mode !== 'write-denied') f.hold(true);
    });
    const rename = fs.renameSync;
    const deny = t.mock.method(fs, 'renameSync', (a: fs.PathLike, b: fs.PathLike) => {
      if (events && mode === 'write-denied' && b === f.prefsFile) throw Object.assign(new Error('write denied'), { code: 'EACCES' });
      return rename(a, b);
    });
    const response = await doc.call(hook.SHARED_PREFS_GET);
    deny.mock.restore();
    off();
    assert.equal(response.status, mode === 'write-denied' ? 500 : 409);
    assert.equal(events, 1);
    assert.equal(pushesFor(f), 0);
    const [before, sources] = readPair(f);
    assert.equal(before, initial);
    const raw = JSON.parse(sources) as SourcesDoc;
    assert.ok(raw.entries.some(e => e.channel === 'shared' && e.providerId === 'tg-prov'));
    assert.equal(getActiveDataOwnerPushStamp().ownerGeneration !== gen.ownerGeneration, mode === 'generation');
    if (mode === 'generation') {
      assert.equal((await doc.call(hook.SHARED_PREFS_GET)).status, 409);
      assert.deepEqual(readPair(f), [before, sources]);
      const next = await createFixture(t);
      writePair(next, before, sources);
      await recovered(next);
      assert.equal(pushesFor(f), 0);
      return;
    }
    f.hold(false);
    if (mode === 'manual') {
      assert.equal((await doc.call(hook.WORKSPACE_PROVIDER_SOURCE_SET, { channel: 'shared', workspace: 'alpha', providerId: 'user-choice' })).status, 200);
      await checkManual(f);
      return;
    }
    if (mode === 'higher-rank') {
      const prefs = JSON.parse(before) as PrefsDoc;
      prefs.migrated = { ...prefs.migrated, feishu: true };
      prefs.entries.push({ ...telegram, channel: 'feishu', model: 'fs-model', permissionMode: 'default' });
      raw.entries.push({ ...routeRow, channel: 'feishu', providerId: 'fs-prov' });
      writePair(f, prefs, raw);
    }
    await recovered(f, mode === 'higher-rank' ? 'feishu' : 'telegram', mode === 'write-denied');
  });
}

for (const channel of ['shared', 'telegram']) {
  test('F3a independent writer after read-only source plan ' + channel, async t => {
    const f = await createFixture(t);
    seedPair(f, [other]);
    const store = getHostWorkspaceProviderSourceStore();
    const original = store.inspect;
    let reads = 0;
    t.mock.method(store, 'inspect', () => {
      const snap = original();
      if (++reads === 2) {
        const row = channel === 'shared' ? { ...routeRow, channel, providerId: 'user-choice' } : routeRow;
        execFileSync(process.execPath, ['-e', 'require("node:fs").writeFileSync(process.argv[1],process.argv[2])', f.sourceFile, JSON.stringify({ entries: [other, row] })]);
      }
      return snap;
    });
    if (channel === 'shared') await checkManual(f);
    else await recovered(f);
    assert.ok(reads >= 3);
  });
}

test('F3a process exit between files and first access in a fresh process', async t => {
  const f = await createFixture(t);
  const initial = seedPair(f);
  const href = (rel: string) => new URL(rel, import.meta.url).href;
  const run = (phase: string) => spawnSync(process.execPath, [
    '--import', 'tsx', '--import', href('../loaders/register-raw.mjs'), '--input-type=module', '-e', `
      import { configureHostOwner } from '${href('../agent/claude-auth.mjs')}';
      import { commitHostSharedProjectPrefs } from '${href('../../../desktop/src/main/hook-control/sharedProjectPrefs.ts')}';
      import { getHostWorkspaceProviderSourceStore } from '${href('../../../desktop/src/main/hook-control/workspaceProviderSourceStore.ts')}';
      configureHostOwner({userDataDir:process.argv[1],ownerId:'fixture'});
      if (process.argv[2]==='interrupt') getHostWorkspaceProviderSourceStore().onChanged(()=>process.exit(73));
      const first = await commitHostSharedProjectPrefs(null);
      const second = await commitHostSharedProjectPrefs(null);
      process.stdout.write(JSON.stringify([first.adopted, second.adopted, first.prefs[0].model]));
    `, f.profile, phase,
  ], { encoding: 'utf8' });
  const dead = run('interrupt');
  assert.equal(dead.status, 73, dead.stderr);
  assert.equal(readPair(f)[0], initial[0]);
  assert.notEqual(readPair(f)[1], initial[1]);
  for (const file of [f.prefsFile, f.sourceFile]) {
    const lock = file + '.lock';
    assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).pid, dead.pid);
    fs.utimesSync(lock, 0, 0);
  }
  const fresh = run('recover');
  t.diagnostic(JSON.stringify({ interrupted: dead.pid, restarted: fresh.pid, interruptedStatus: dead.status, restartStatus: fresh.status }));
  assert.notEqual(fresh.pid, dead.pid);
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.deepEqual(JSON.parse(fresh.stdout.trim().split('\n').at(-1)!), [['telegram'], [], 'tg-model']);
  const saved = readPair(f);
  assert.equal((JSON.parse(saved[0]) as PrefsDoc).sharedOrigin?.alpha, 'telegram');
  assert.deepEqual((JSON.parse(saved[1]) as SourcesDoc).entries.map(row => row.providerId), ['tg-prov', 'manual-other', 'tg-prov']);
  assert.equal((await (await f.open(randomUUID())).call(hook.SHARED_PREFS_GET)).status, 200);
  assert.equal(pushesFor(f), 0);
  assert.deepEqual(readPair(f), saved);
});

test('F3a edited route retaining stale proof wins when its provider changes before recovery', async t => {
  const f = await createFixture(t);
  seedPair(f);
  const doc = await f.open(randomUUID());
  const off = getHostWorkspaceProviderSourceStore().onChanged(() => f.hold(true));
  assert.equal((await doc.call(hook.SHARED_PREFS_GET)).status, 409);
  off();
  assert.equal(pushesFor(f), 0);
  const raw = readSources(f);
  const row = raw.entries.find(e => e.channel === 'shared' && e.workspace === 'alpha')!;
  assert.match(row.adoptionProof!, /^[a-f0-9]{64}$/);
  row.providerId = 'user-choice';
  writeJson(f.sourceFile, raw);
  f.hold(false);
  await checkManual(f);
});
