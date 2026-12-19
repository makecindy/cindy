import '../boot-settings.ts';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import {
  HOOK_FEATURE_PROVIDER_BEHAVIOR, HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_TELEGRAM,
  HOOK_FEATURE_MULTI_TEAM, HOOK_FEATURE_PROVIDER_PREFS, HOOK_FEATURE_PROVIDER_WECOM,
  HOOK_FEATURE_SESSION_PICKER, HOOK_FEATURE_SLACK_COMMUNICATIONS, HOOK_FEATURE_SLACK_TOOLS,
  makeBindState, makeProviderBehaviorState, makeTaskDispatch,
  makeProviderBindState, makeToolResponse, type HookMessage,
} from '@cindy/slack-hook-protocol';
import { getActiveDataOwnerPushStamp, onAppSessionInvalidated } from '../../../desktop/src/main/appSessionState.ts';
import { createHookControlManager, HookNotConnectedError } from '../../../desktop/src/main/hook-control/manager.ts';
import { commitHostSharedProjectPrefs } from '../../../desktop/src/main/hook-control/sharedProjectPrefs.ts';
import { createSlackHookStore } from '../../../desktop/src/main/hook-control/store.ts';
import { getHostWorkspaceProviderSourceStore, listWorkspaceProviderSources } from '../../../desktop/src/main/hook-control/workspaceProviderSourceStore.ts';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.ts';
import { HOOK_CONTROL_EVENT as changed, HOOK_CONTROL_INVOKE as hook } from '../../../desktop/src/shared/hookControlIpc.ts';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.ts';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.ts';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import {
  adoptedMap, createHookStorageFixture, hasPref, hasSource, makePref, other, padJson, readPair,
  readPrefs, readSources, routeRow, runUnderLock, seedAdopted, seedAlphaTelegram, seedEmpty,
  seedPair, seedTelegramOwnedWithPendingFeishu, telegram, until, waitThenTrigger, writeJson, writePair,
  type PrefRow, type PrefsDoc, type SourcesDoc,
} from '../test-support/hook-shared-prefs-fixture.ts';
import { createRealOfficialFixture } from '../test-support/hook-official-telegram-fixture.ts';
import { assembleHostFamilies, HOST_FAMILY_ASSEMBLY } from './manifest.ts';
import { batchTwoSources, createSessionControlAdmission } from './wiring/services.ts';
import { wireWave4ImSettings } from './wiring/wave4-im-settings.ts';

const controls = 'hook-controls';
const entries = [...(HOST_IPC_FAMILIES[controls] ?? [])];

async function createFixture(context: TestContext, options: {
  onSyncSharedPrefs?: (assertRequest?: () => void) => Promise<void> | void;
  realOfficial?: boolean;
  beforeRealSyncSharedPrefs?: () => void;
} = {}) {
  const real = options.realOfficial ? await createRealOfficialFixture(context) : null;
  const base = real ?? await createHookStorageFixture(context);
  const { t, profile, ownerRoot, prefsFile, sourceFile, lease, owner, current, assertWritable, profileHoldGeneration, taskWriteAdmission, login, hold } = base;
  const session = real ? real.session : createSessionControlAdmission(lease, getActiveDataOwnerPushStamp, onAppSessionInvalidated)!;
  if (!real) t.after(session.dispose);
  const frames: HookMessage[] = real ? real.frames : [];
  const projection = real ? real.projection : null;
  const events = createEventHub();
  const pushes: Array<Record<string, unknown>> = [];
  t.after(events.subscribe((event: Record<string, unknown>) => pushes.push(event)));
  let syncCalls = 0;
  const officialObj = {
    assertHookIdentity() {},
    syncSharedPrefs(assertRequest?: () => void) {
      syncCalls += 1;
      return options.onSyncSharedPrefs?.(assertRequest);
    },
    officialSettings: () => ({
      store: {}, manager: {},
      assertCurrent() {
        if (base.isHeld()) throw new Error('[PRECONDITION_FAILED] Official IM settings held');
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
    heldReason: () => base.isHeld() ? 'held' : null, maker: () => null, orca: () => null,
    captureDocument: (req, writer) => controllers.captureDocument(req, getActiveDataOwnerPushStamp, writer),
  });
  const controllers = owners.bindConfirmations(createHostConfirmations({ current }));
  t.after(() => controllers.close());
  const batchServices = { profileDir: profile, telegram: {}, inputQueue, taskWriteAdmission, eventHub: events, hostLog: console } as unknown as Parameters<typeof batchTwoSources>[0];
  const second = batchTwoSources(batchServices, { current, credentials: {} } as unknown as Parameters<typeof batchTwoSources>[1]);
  (await owners.beginStartup())({ current, second, im: { official: resolveOfficial }, rotate: async () => assert.fail('unexpected rotation') });
  t.after(owners.retire);
  const ctx = testAssemblyContext({ profileDir: profile, assertWritable, profileHoldGeneration, eventHub: events, ...wireWave4ImSettings({ captureWave4: owners.capture } as unknown as Parameters<typeof wireWave4ImSettings>[0]) });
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
    profile, ownerRoot, prefsFile, sourceFile, lease, current, assertWritable, assertNotHeld: base.assertNotHeld,
    pushes, frames, open, login, projection, session, syncCalls: () => syncCalls, hold,
  };
}

type Fixture = Awaited<ReturnType<typeof createFixture>>;
type Doc = Awaited<ReturnType<Fixture['open']>>;
const pushesFor = (f: Fixture, channel: string = changed.SHARED_PREFS_CHANGED) => f.pushes.filter(p => p.channel === channel).length;

async function openRealOfficial(t: TestContext, rows: PrefRow[] = [], beforeRealSyncSharedPrefs?: () => void) {
  const f = await createFixture(t, { realOfficial: true, beforeRealSyncSharedPrefs });
  seedAdopted(f, rows);
  return f;
}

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

for (const [name, docId, label, providerId, onRelease, trigger, verify] of [
  ['F2-corrupt: WORKSPACE_PROVIDER_SOURCE_SET(shared) fails closed and preserves corrupt prefs without writing source', 'doc-2', 'test-prefs-corrupt', 'prov-a',
    (f: Fixture) => writeJson(f.prefsFile, '{corrupt'), undefined,
    (f: Fixture) => {
      assert.equal(fs.readFileSync(f.prefsFile, 'utf8'), '{corrupt', 'F2 BUG: overwrote corrupt prefs file');
      assert.deepEqual(readSources(f).entries, []);
    }],
  ['F2-throw: WORKSPACE_PROVIDER_SOURCE_SET(shared) fails closed without false 200 or push when prefs becomes unreadable', 'doc-3', 'test-prefs-dir', 'prov-dir',
    (f: Fixture) => {
      fs.rmSync(f.prefsFile);
      fs.mkdirSync(f.prefsFile);
    }, undefined, (f: Fixture) => assert.deepEqual(readSources(f).entries, [])],
  ['F2-lock-authority: WORKSPACE_PROVIDER_SOURCE_SET(shared) waits on prefs.lock and aborts without writing either file on hold', 'doc-4', 'test-prefs-lock', 'prov-lock',
    (f: Fixture) => {
      assert.equal(readPrefs(f).sharedOrigin?.repo, undefined);
      assert.deepEqual(readSources(f).entries, []);
    },
    (f: Fixture) => f.hold(true),
    (f: Fixture) => {
      assert.equal(readPrefs(f).sharedOrigin?.repo, undefined, 'F2 BUG: wrote sharedOrigin after hold');
      assert.deepEqual(readSources(f).entries, [], 'F2 BUG: wrote sourceFile after hold');
    }],
  ['F2-generation-change: generation bump while waiting on prefs.lock blocks both file writes and broadcast', 'doc-4g', 'test-prefs-gen', 'prov-gen',
    undefined, (f: Fixture) => f.login('fixture'),
    (f: Fixture) => {
      assert.equal(readPrefs(f).sharedOrigin?.repo, undefined);
      assert.deepEqual(readSources(f).entries, []);
    }],
] as const) {
  test(name, async t => {
    const f = await createFixture(t);
    seedEmpty(f);
    const doc = await f.open(docId);
    const res = await runUnderLock(`${f.prefsFile}.lock`, label,
      () => doc.call(hook.WORKSPACE_PROVIDER_SOURCE_SET, { channel: 'shared', workspace: 'repo', providerId }),
      { onRelease: onRelease ? () => onRelease(f) : undefined,
        whileHeld: trigger ? () => waitThenTrigger(() => trigger(f)) : undefined });
    assert.notEqual(res.status, 200, `Expected non-200, got ${res.status}: ${JSON.stringify(res.body)}`);
    if (trigger) assert.equal(res.status, 409);
    verify(f);
    assert.equal(pushesFor(f, changed.WORKSPACE_PROVIDER_SOURCE_CHANGED), 0, 'F2 BUG: WORKSPACE_PROVIDER_SOURCE_CHANGED broadcast on failure');
  });
}

test('F3b-throw: SHARED_PREFS_SET when syncSharedPrefs fails post-commit returns 200 and pushes once', async t => {
  const f = await createFixture(t, { onSyncSharedPrefs() { throw new Error('simulated post-commit sync failure'); } });
  seedEmpty(f);
  const res = await (await f.open('doc-5')).call(hook.SHARED_PREFS_SET, { workspace: 'repo', patch: { model: 'm1' } });
  assert.equal(res.status, 200, `F3b BUG: post-commit syncSharedPrefs throw caused ${res.status}: ${JSON.stringify(res.body)}`);
  assert.equal(pushesFor(f), 1);
});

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

test('P2-write-failure-no-false-200-and-restart-preserves-confirmed-user-choice', async t => {
  const f = await createFixture(t);
  seedTelegramOwnedWithPendingFeishu(f);
  const doc = await f.open('doc-p2-fail');
  const rename = fs.renameSync;
  let sourceWritten = false;
  const deny = t.mock.method(fs, 'renameSync', (a: fs.PathLike, b: fs.PathLike) => {
    if (b === f.sourceFile) sourceWritten = true;
    if (sourceWritten && b === f.prefsFile) throw Object.assign(new Error('write denied'), { code: 'EACCES' });
    return rename(a, b);
  });
  const failed = await doc.call(hook.WORKSPACE_PROVIDER_SOURCE_SET, { channel: 'shared', workspace: 'alpha', providerId: 'user-choice' });
  deny.mock.restore();
  assert.equal(failed.status, 500);
  assert.equal(pushesFor(f, changed.WORKSPACE_PROVIDER_SOURCE_CHANGED), 0);
  assert.equal(readPrefs(f).sharedOrigin?.alpha, 'telegram');
  assert.match(readSources(f).editedProofs?.alpha ?? '', /^[a-f0-9]{64}$/);
  const recoveredGet = await doc.call(hook.SHARED_PREFS_GET);
  assert.equal(recoveredGet.status, 200);
  assert.equal(adoptedMap(readPrefs(f))?.feishu, true);
  assert.equal(readPrefs(f).sharedOrigin?.alpha, 'edited');
  assert.equal(hasSource(f, e => e.channel === 'shared' && e.workspace === 'alpha' && e.providerId === 'user-choice'), true);

  const f2 = await createFixture(t);
  seedTelegramOwnedWithPendingFeishu(f2);
  const doc2 = await f2.open('doc-p2-restart');
  const ok = await doc2.call(hook.WORKSPACE_PROVIDER_SOURCE_SET, { channel: 'shared', workspace: 'alpha', providerId: 'user-choice' });
  assert.equal(ok.status, 200);
  assert.equal(pushesFor(f2, changed.WORKSPACE_PROVIDER_SOURCE_CHANGED), 1);
  assert.equal(readPrefs(f2).sharedOrigin?.alpha, 'edited');
  const pair = readPair(f2);
  const restarted = await createFixture(t);
  writePair(restarted, pair[0], pair[1]);
  const restartDoc = await restarted.open('doc-p2-after-restart');
  const gen = getActiveDataOwnerPushStamp();
  const get1 = await restartDoc.call(hook.SHARED_PREFS_GET);
  assert.equal(get1.status, 200);
  assert.equal(adoptedMap(readPrefs(restarted))?.feishu, true);
  assert.equal(readPrefs(restarted).sharedOrigin?.alpha, 'edited');
  assert.equal(hasSource(restarted, e => e.channel === 'shared' && e.workspace === 'alpha' && e.providerId === 'user-choice'), true);
  await assertIdempotentGet(restarted, restartDoc, readPair(restarted), gen, get1.body.result);
});

for (const authMode of ['hold', 'generation'] as const) {
  test(`P2-tg-owned-pending-feishu-${authMode}: lock wait authority loss returns 409, broadcasts 0, and preserves telegram origin and route`, async t => {
    const f = await createFixture(t);
    seedTelegramOwnedWithPendingFeishu(f);
    const beforePair = readPair(f);
    const doc = await f.open(`doc-p2-${authMode}`);
    const res = await runUnderLock(
      `${f.prefsFile}.lock`,
      `p2-tg-${authMode}`,
      () => doc.call(hook.WORKSPACE_PROVIDER_SOURCE_SET, { channel: 'shared', workspace: 'alpha', providerId: 'user-choice' }),
      { whileHeld: () => waitThenTrigger(() => (authMode === 'hold' ? f.hold(true) : f.login('fixture'))) },
    );
    assert.equal(res.status, 409);
    assert.equal(pushesFor(f, changed.WORKSPACE_PROVIDER_SOURCE_CHANGED), 0);
    assert.deepEqual(readPair(f), beforePair);
    assert.equal(readPrefs(f).sharedOrigin?.alpha, 'telegram');
    assert.equal(readSources(f).editedProofs, undefined);
    assert.equal(hasSource(f, e => e.channel === 'shared' && e.workspace === 'alpha' && e.providerId === 'tg-prov'), true);
  });
}

test('P2-source-cas-retry-and-non-shared-set-clear-non-regression', async t => {
  const f = await createFixture(t);
  seedTelegramOwnedWithPendingFeishu(f);
  const doc = await f.open('doc-p2-cas');
  const setShared = await runUnderLock(
    `${f.sourceFile}.lock`,
    'p2-src-cas',
    () => doc.call(hook.WORKSPACE_PROVIDER_SOURCE_SET, { channel: 'shared', workspace: 'alpha', providerId: 'user-choice' }),
    {
      onRelease() {
        const raw = readSources(f);
        raw.entries.push({ channel: 'slack', teamId: 'T9', workspace: 'gamma', providerId: 'slack-concurrent' });
        writeJson(f.sourceFile, raw);
      },
    },
  );
  assert.equal(setShared.status, 200);
  assert.equal(pushesFor(f, changed.WORKSPACE_PROVIDER_SOURCE_CHANGED), 1);
  assert.equal(readPrefs(f).sharedOrigin?.alpha, 'edited');
  assert.equal(hasSource(f, e => e.channel === 'slack' && e.workspace === 'gamma' && e.providerId === 'slack-concurrent'), true);
  assert.equal(hasSource(f, e => e.channel === 'shared' && e.workspace === 'alpha' && e.providerId === 'user-choice'), true);

  writeJson(f.prefsFile, '{corrupt-unrelated');
  const setSlack = await doc.call(hook.WORKSPACE_PROVIDER_SOURCE_SET, { channel: 'slack', teamId: 'T1', workspace: 'beta', providerId: 'slack-prov' });
  assert.equal(setSlack.status, 200);
  assert.equal(hasSource(f, e => e.channel === 'slack' && e.teamId === 'T1' && e.workspace === 'beta' && e.providerId === 'slack-prov'), true);
  const clearSlack = await doc.call(hook.WORKSPACE_PROVIDER_SOURCE_SET, { channel: 'slack', teamId: 'T1', workspace: 'beta', providerId: null });
  assert.equal(clearSlack.status, 200);
  assert.equal(hasSource(f, e => e.channel === 'slack' && e.teamId === 'T1' && e.workspace === 'beta'), false);
  assert.equal(fs.readFileSync(f.prefsFile, 'utf8'), '{corrupt-unrelated');
});

test('P1-IPC-tail-idempotency: two SHARED_PREFS_GET calls after recovered adoptionProof stay 200 with zero pushes and unchanged files', async t => {
  const f = await createFixture(t);
  seedPair(f);
  await commitHostSharedProjectPrefs(null, { assertWritable: f.assertNotHeld, assertCurrent: f.assertNotHeld });
  const savedPair = readPair(f);
  const doc = await f.open(randomUUID());
  for (let i = 0; i < 2; i += 1) {
    assert.equal((await doc.call(hook.SHARED_PREFS_GET)).status, 200);
    assert.deepEqual(readPair(f), savedPair);
  }
  assert.equal(pushesFor(f), 0);
});

test('WeCom-Hook-manager-joint: setSlackCommunications / setTelegramBehavior / setTelegramGroupActivation assertRequest guards preserve toView().wecom, getOfficialImAvailability().wecom, and wecomBindingMismatch', async t => {
  const f = await createHookStorageFixture(t);
  const settingsFile = path.join(f.ownerRoot, 'slack-hook-wecom-manager.json');
  const store = createSlackHookStore({
    filePath: settingsFile,
    defaultUrl: () => 'wss://synthetic.invalid/slack',
    getAccountFingerprint: () => 'fp-wecom-mgr',
    log: { info() {}, warn() {} },
  });
  store.setEnabled(true);
  store.setProviderEnabled('telegram', true);
  store.setProviderEnabled('wecom', true);
  const delayed: Array<() => void> = [];
  let holdReplies = false;
  let missingUserToken = false;
  let slackStarts = 0;
  let behaviorReads = 0;
  let behaviorUpdates = 0;
  const wecomAcks: HookMessage[] = [];
  let wecomOnMessage: ((msg: HookMessage, send: (m: HookMessage) => boolean) => void) | null = null;
  let wecomSendFn: ((m: HookMessage) => boolean) | null = null;
  const manager = createHookControlManager({
    store,
    log: { info() {}, warn() {} },
    getAccountFingerprint: () => 'fp-wecom-mgr',
    accountInitiallyActive: false,
    notifyTelegramBehavior() { behaviorUpdates++; },
    getTelegramUrl: () => 'wss://synthetic.invalid/telegram',
    getXUrl: () => '', getFeishuUrl: () => '', getDiscordUrl: () => '',
    getWecomUrl: () => 'wss://synthetic.invalid/wecom',
    explicitWecomBinding: true,
    getAuthToken: async () => 'synthetic-token', refreshAuthToken: async () => false,
    resolveTelegramDispatcher: async () => undefined,
    deviceInfo: () => ({ deviceId: 'dev-wc', deviceName: 'WeCom Device' }),
    agents: ['codex'], notifyStatus() {},
    createTransport: opts => {
      const send = (msg: HookMessage) => {
        if (opts.url.includes('/wecom') && msg.type === 'task.ack') wecomAcks.push(msg);
        if (msg.type === 'bind.start') slackStarts++;
        if (msg.type === 'tool.request' && msg.payload.tool === 'communications.set') {
          const replyTo = msg.payload.requestId;
          const response = missingUserToken
            ? makeToolResponse({ replyTo, ok: false, error: { code: 'NO_USER_TOKEN', message: 'authorization required' } })
            : makeToolResponse({ replyTo, ok: true, result: {} });
          const reply = () => opts.onMessage(response, send);
          if (holdReplies) delayed.push(reply); else queueMicrotask(reply);
        }
        if (msg.type === 'provider.behavior.get') {
          const req = msg.payload;
          behaviorReads++;
          queueMicrotask(() => opts.onMessage(makeProviderBehaviorState({
            replyTo: req.requestId, provider: 'telegram', bindingId: req.bindingId, bound: true,
            emojiReactions: 'minimal', replyQuoteDm: 'off', replyQuoteGroup: 'off', groupActivation: {},
          }), send));
        }
        if (msg.type === 'provider.behavior.set') {
          const req = msg.payload;
          const reply = () => opts.onMessage(makeProviderBehaviorState({
            replyTo: req.requestId, provider: 'telegram', bound: true, bindingId: req.bindingId,
            emojiReactions: req.emojiReactions ?? 'minimal', replyQuoteDm: req.replyQuoteDm ?? 'off',
            replyQuoteGroup: req.replyQuoteGroup ?? 'off',
            groupActivation: req.groupActivation?.value ? { [req.groupActivation.chatId]: req.groupActivation.value } : {},
          }), send);
          if (holdReplies) delayed.push(reply); else queueMicrotask(reply);
        }
        return true;
      };
      queueMicrotask(() => {
        if (opts.url.includes('/wecom')) {
          wecomOnMessage = opts.onMessage; wecomSendFn = send;
          opts.onWelcome?.({ serverName: 'syn-wc', features: [HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_PREFS, HOOK_FEATURE_PROVIDER_WECOM] });
          opts.onStatus('connected', null);
          opts.onMessage(makeProviderBindState({
            provider: 'wecom', replyTo: null, state: 'confirmed', attemptId: null, bindingId: 'wc-b1',
            principalId: 'wc-user-1', principalName: 'WeCom User', scopeId: 'wc-bot-1', scopeName: 'WeComBot',
            connectUrl: null, expiresAt: null, reason: null, remediationUrl: null, actions: ['revoke'],
          }), send);
        } else if (opts.url.includes('/telegram')) {
          opts.onWelcome?.({ serverName: 'syn-tg', features: [
            HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_BEHAVIOR, HOOK_FEATURE_PROVIDER_PREFS,
            HOOK_FEATURE_PROVIDER_TELEGRAM, HOOK_FEATURE_SESSION_PICKER,
          ] });
          opts.onStatus('connected', null);
          opts.onMessage(makeProviderBindState({
            provider: 'telegram', replyTo: null, state: 'confirmed', attemptId: null, bindingId: 'tg-b1',
            principalId: 'tg-u1', principalName: 'TG User', scopeId: 'tg-bot-1', scopeName: 'TGBot',
            connectUrl: null, expiresAt: null, reason: null, remediationUrl: null, actions: ['revoke'],
          }), send);
        } else {
          opts.onWelcome?.({ serverName: 'syn-sl', features: [HOOK_FEATURE_MULTI_TEAM, HOOK_FEATURE_SLACK_TOOLS, HOOK_FEATURE_SLACK_COMMUNICATIONS] });
          opts.onStatus('connected', null);
          opts.onMessage(makeBindState({
            bindings: [{ teamId: 'T1', teamName: 'Team 1', slackUserId: 'U1', slackUserName: 'User 1' }],
          }), send);
        }
      });
      return { send, dispose() {} };
    },
  });
  t.after(() => manager.dispose());
  manager.activateAccount();
  await until(() => manager.snapshot().wecom.binding?.bindingId === 'wc-b1' && manager.snapshot().telegram.binding?.bindingId === 'tg-b1' && manager.snapshot().bindings.length === 1);
  await until(() => behaviorReads > 0 && behaviorUpdates === behaviorReads);
  const assertWecomIntact = () => {
    const view = manager.snapshot();
    assert.equal(view.wecom.binding?.bindingId, 'wc-b1');
    assert.equal(view.wecom.status, 'connected');
    assert.equal(manager.getOfficialImAvailability().wecom.connected, true);
  };
  assertWecomIntact();
  const initialUpdates = behaviorUpdates;
  let revoked = false;
  let refusals = 0;
  const admit = () => {
    if (!revoked) return;
    refusals++;
    throw new Error('[PRECONDITION_FAILED] revoked');
  };
  assert.equal((await manager.setSlackCommunications('T1', true, admit)).ok, true);
  assert.equal((await manager.setTelegramBehavior('tg-b1', { emojiReactions: 'expressive' }, admit)).emojiReactions, 'expressive');
  assert.deepEqual((await manager.setTelegramGroupActivation('tg-b1', '-1001', 'always', admit)).groupActivation, { '-1001': 'always' });
  assertWecomIntact();
  assert.equal(behaviorUpdates, initialUpdates + 2);
  assert.equal((await manager.setSlackCommunications('T1', false, admit)).ok, true);
  assert.equal(manager.snapshot().pendingBind, null);
  const startsBefore = slackStarts;
  missingUserToken = true;
  holdReplies = true;
  for (const run of [
    { kind: 'slack', start: () => manager.setSlackCommunications('T1', true, admit) },
    { kind: 'behavior', start: () => manager.setTelegramBehavior('tg-b1', { emojiReactions: 'off' }, admit) },
    { kind: 'group', start: () => manager.setTelegramGroupActivation('tg-b1', '-1001', 'mention', admit) },
  ]) {
    revoked = false;
    const previous = refusals;
    const pending = run.start();
    const rejected = assert.rejects(pending, (error: unknown) => run.kind === 'slack'
      ? error instanceof Error && error.message === '[PRECONDITION_FAILED] revoked'
      : error instanceof HookNotConnectedError && error.provider === 'telegram');
    assert.equal(delayed.length, 1);
    assert.equal(refusals, previous);
    const reply = delayed.shift();
    assert.ok(reply);
    revoked = true;
    reply();
    await rejected;
    assert.equal(refusals, previous + 1);
    assert.equal(slackStarts, startsBefore);
    assert.equal(manager.snapshot().pendingBind, null);
    assert.equal(behaviorUpdates, initialUpdates + 2);
    assertWecomIntact();
  }
  assert.equal(refusals, 3);
  assert.equal(delayed.length, 0);
  revoked = false;
  holdReplies = false;
  const retry = await manager.setSlackCommunications('T1', true, admit);
  assert.deepEqual(retry, { ok: true, result: { authorizing: true } });
  assert.equal(slackStarts, startsBefore + 1);
  assert.equal(manager.snapshot().pendingBind?.state, 'pending');
  manager.cancelPendingBind();
  assert.equal(manager.snapshot().pendingBind, null);
  assertWecomIntact();
  wecomOnMessage!(makeTaskDispatch({
    requestId: 'req-wc-mismatch', externalKey: 'wecom:dm:wrong-bot:wc-user-1:g0', source: { im: 'wecom' }, prompt: 'hi',
  }), wecomSendFn!);
  assert.ok(wecomAcks.some(m => m.type === 'task.ack' && m.payload.requestId === 'req-wc-mismatch' && m.payload.result === 'rejected' && m.payload.reason === 'invalid'));
  assertWecomIntact();
});
