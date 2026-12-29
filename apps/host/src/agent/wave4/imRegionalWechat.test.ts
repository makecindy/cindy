import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { dataOwnerStorageKey } from '../../../../desktop/src/main/dataOwnerPath.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../../desktop/src/main/localDb/schema.js';
import { createHostTelegramRuntime } from '../../telegram-runtime.js';
import { createFakeMaker } from '../../test-support/input-queue-maker.mjs';
import { createImRegionalControllers } from './imRegionalControllers.js';
import { activateImAccountBoundary, captureImAccountGeneration, deactivateImAccountBoundary,
  isImAccountGenerationCurrent, runInImAccountGeneration } from '../../../../desktop/src/main/im/accountBoundary.js';
import { createRegionalOwnership } from '../../../../desktop/src/main/im/regionalOwnershipCore.js';
import { createOwnerScopedImSecretStore } from '../../../../desktop/src/main/im/ownerScopedSecretStore.js';
import { bindImRuntimePorts, readImRuntimePorts, type ImRuntimePorts } from '../../../../desktop/src/main/im/shared/runtimePorts.js';
import { getImOrchestrator } from '../../../../desktop/src/main/im/shared/orchestrator.js';
import { WechatTaskStore } from '../../../../desktop/src/main/im/wechat/taskStore.js';
import { readWechatChannelSettings, writeWechatWorkingDir } from '../../../../desktop/src/main/im/wechat/channelSettings.js';
import { withBotProfileLocks } from '../../../../desktop/src/main/maker-ipc/botProfileLock.js';
import { createCredentialStore } from '../../credentials/store.mjs';
import { decryptOsCryptPayload, deriveLinuxOsCryptKey, encryptOsCryptPayload } from '../../credentials/oscrypt.mjs';
import { createHostDocumentRegistry, getHostDocumentLifetime } from '../../ipc/document-lifetime.js';
import { admitHostProfile } from '../handover-admission.js';
import { createImRegionalWechat } from './imRegionalWechat.js';

const unused = (): never => { throw Error('Unexpected side effect'); };
const webhook = 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=invalid-fixture-only';
async function setup(t: TestContext, mode: 'cold' | 'idle' | 'bound' = 'idle', together = false) {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'regional-wx-')));
  const profile = join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global'), source = join(root, 'source');
  const old = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(source);
  const state = { held: false, hold: 0, starts: 0, stops: 0, sends: 0, polls: 0, changes: 0,
    failStop: false, waitPoll: false, waitStop: false, disabled: false, ownerPending: false, partitionBlocked: false,
    connectionBlocked: false, dispatches: [] as string[], after() {}, before() {} };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource: source, assertCurrent() {},
    verifyRetirement: async dir => ({ profile: dir, inventory: 'complete', writerPids: [],
      telegram: 'closed', discord: 'unused', feishu: 'closed' }),
  }, () => state.held);
  const lease = occupancy.admission!;
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'fixture', true);
  const owner = getActiveDataOwnerPushStamp(), ownerRoot = ownerScopedUserDataPath();
  const docs = createHostDocumentRegistry();
  const scope = { instance: 'host', document: randomUUID(), owner };
  const ticket = docs.control(scope, 'open', Date.now(), undefined, undefined);
  const retireDoc = () => docs.control(scope, 'retire', null, null, null);
  const checks: Array<() => boolean> = [];
  const ctx: HostIpcHandlerContext = {
    owner, callerDocument: scope.document, caller: 'local', signal: new AbortController().signal,
    assertCallerAuthorized() { getHostDocumentLifetime(ctx); }, registerReplyCheck: check => checks.push(check),
  };
  docs.bind(ctx, scope, ticket, () => true, false, []);
  const key = deriveLinuxOsCryptKey('fixture-only');
  const codec = { encrypt: (s: string) => encryptOsCryptPayload(s, key), decrypt: (s: string) => decryptOsCryptPayload(s, key) };
  const credentials = await createCredentialStore({ userDataDir: profile, codec });
  const poll = Promise.withResolvers<void>(), aborted = Promise.withResolvers<void>();
  const stopStarted = Promise.withResolvers<void>(), stopRelease = Promise.withResolvers<void>();
  const connectionAbort = new AbortController();
  const runtime = createImRegionalWechat({
    partition: { credentials, owner, realm: 'global', profile,
      assertCurrent() { if (state.partitionBlocked) throw Error('partition lost'); } },
    admission: () => lease, desktopProfile: profile, readOwnerStamp: getActiveDataOwnerPushStamp,
    readRealm: () => 'global', isOwnerBoundaryPending: () => state.ownerPending, holdGeneration: () => state.hold,
    connectionSignal: connectionAbort.signal,
    version: '1.2.3', config: { agentKind: 'claude-code', defaultModel: 'fixture', defaultPermissionMode: 'default' },
    host: { paths: { feishuMediaDir: ownerRoot }, ipc: { handle: unused, throwIpcError: unused, broadcast() {} }, httpPostForm: unused },
    providers: { wecom: unused, dingtalk: unused, async clearPersonalChannel(_, id, guard) { guard(); assert.equal(id, 'fixture'); } },
    settings: { async botActive(id) { return id !== 'inactive'; }, changed() { state.changes++; state.after(); } },
    isCompatibilityDisabled: () => state.disabled, publishExpiry: unused,
    async fetch(url, init, check) {
      state.before();
      check();
      if (url === webhook) { state.sends++; return Response.json({ errcode: 0 }); }
      const target = new URL(url);
      assert.equal(target.hostname, 'fixture.weixin.qq.com');
      if (target.pathname.endsWith('/getupdates')) {
        state.polls++;
        await new Promise<void>(resolve => init.signal!.addEventListener('abort', () => resolve(), { once: true }));
        aborted.resolve();
        if (state.waitPoll) await poll.promise;
        throw init.signal!.reason;
      }
      if (target.pathname.endsWith('/notifystart')) {
        assert.ok(getImOrchestrator('wechat'));
        state.starts++;
      } else if (target.pathname.endsWith('/notifystop')) {
        state.stops++;
        if (state.waitStop) {
          stopStarted.resolve();
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => reject(init.signal!.reason);
            if (init.signal?.aborted) {
              onAbort();
              return;
            }
            init.signal?.addEventListener('abort', onAbort, { once: true });
            void stopRelease.promise.then(() => {
              init.signal?.removeEventListener('abort', onAbort);
              resolve();
            });
          });
        }
        if (state.failStop) throw Error('stop rejected');
      } else unused();
      return Response.json({ ret: 0 });
    },
  });
  const invoke = (channel: Parameters<typeof runtime.invoke>[1], args: unknown[] = [], id?: string) =>
    runtime.invoke(ctx, channel, args, id);
  const valid = () => !!checks.length && checks.every(check => check());
  const hold = () => { state.held = true; state.hold++; };
  let pair: ReturnType<typeof createImRegionalControllers> | undefined;
  let telegram: Awaited<ReturnType<typeof createHostTelegramRuntime>> | undefined;
  let retireHost: (() => ReturnType<ReturnType<typeof createRegionalOwnership>['retireCleanly']>) | undefined;
  const cleanup: Array<() => void> = [];
  t.after(async () => {
    state.failStop = false;
    poll.resolve();
    stopRelease.resolve();
    try {
      await runtime.retire();
      await pair?.dispose();
      await telegram?.close();
    } finally {
      activateImAccountBoundary();
      for (const fn of cleanup.reverse()) fn();
      occupancy.release();
      if (old === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
      else process.env.CINDY_HOST_APP_DATA_DIR = old;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  const dbPath = join(ownerRoot, 'wechat.sqlite');
  if (mode !== 'cold') {
    fs.mkdirSync(ownerRoot, { recursive: true });
    const sql = new Database(dbPath);
    const db = createDbClientForHandle({ db: sql, drizzle: drizzle(sql, { schema }) });
    setCurrentDbClient(db, 'fixture');
    cleanup.push(() => { clearCurrentDbClient(); sql.close(); });
    sql.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, status TEXT, cleared_at INTEGER,
      list_preview TEXT, list_preview_role TEXT, list_message_count INTEGER);
      CREATE TABLE messages(id TEXT PRIMARY KEY, client_id TEXT, session_id TEXT, role TEXT, content TEXT, created_at INTEGER);
      CREATE TABLE media_refs(id TEXT PRIMARY KEY, hash TEXT, ref_kind TEXT, ref_id TEXT, origin_session_id TEXT,
      origin_kind TEXT, origin_id TEXT, label TEXT, created_at INTEGER);
      CREATE TABLE media_blobs(hash TEXT PRIMARY KEY, ext TEXT, mime_type TEXT, bytes INTEGER,
      is_cache INTEGER, created_at INTEGER, last_access_at INTEGER);`);
    sql.exec(fs.readFileSync(new URL('../../../../desktop/drizzle/0082_daffy_calypso.sql', import.meta.url), 'utf8'));
    if (mode === 'bound') {
      const data = Buffer.alloc(32, 1);
      const store = new WechatTaskStore(db, data);
      await store.activateBindingEpoch({ bindingEpoch: 'epoch', expectedActiveEpoch: null, now: 1 });
      const { secrets } = createOwnerScopedImSecretStore({ userDataDir: () => profile,
        ownerStorageKey: () => dataOwnerStorageKey('fixture'), isAvailable: () => true, ...codec });
      assert.ok(secrets.write('wechat_data_key_v1', data.toString('base64')));
      assert.ok(secrets.write('wechat_credentials_epoch', JSON.stringify({ bindingEpoch: 'epoch', botToken: 'fixture',
        ilinkBotId: 'bot', userId: 'user', baseUrl: 'https://fixture.weixin.qq.com', boundAt: 1 })));
      store.destroy();
    }
    const evidence = { assertActive() {}, assertDrained() {}, assertRecovery() {}, preflight() {} };
    const identity = { profile, dataOwnerId: 'fixture', ownerGeneration: owner.ownerGeneration, realm: 'global' };
    const desk = createRegionalOwnership('desktop', { ...identity, instance: 'desktop' }, lease, evidence);
    const control = { peerInstance: 'host', connectionId: 'test',
      assertConnectionCurrent() { if (connectionAbort.signal.aborted || state.connectionBlocked) throw Error('connection lost'); }, assertCurrent() {} };
    desk.recover(control, 'boot', 0);
    desk.active(control, 'boot', 1);
    desk.prepare(control, 'transfer', 1);
    desk.drained(control, 'transfer', 2);
    const lifetime = {
      assertCurrent() { lease.assertCurrent(); if (state.hold !== 0) throw Error('hold changed'); },
      assertDeliveryCurrent: lease.assertDeliveryCurrent,
    };
    const host = createRegionalOwnership('host', { ...identity, instance: 'host' }, lifetime,
      { ...evidence, assertDrained: runtime.assertDrained });
    cleanup.push(host.releaseRetired);
    retireHost = () => host.retireCleanly();
    const request = { ...control, peerInstance: 'desktop' };
    const { lease: grant } = await host.take(request, 'transfer', 2);
    assert.ok(grant);
    const registered = new Set<unknown>();
    cleanup.push(bindImRuntimePorts({ translate: (k: string) => k,
      sessionControl: {
        async acquirePendingAgentSwitchForImSend(id: string) {
          state.dispatches.push(id);
          return () => {};
        },
        registerSwitchedSessionVendorOptionsResolver(handler: unknown) {
          registered.add(handler);
          return () => registered.delete(handler);
        },
      },
    } as unknown as ImRuntimePorts));
    if (together) {
      sql.exec(`CREATE TABLE im_bindings(channel TEXT, bot_context_id TEXT, user_id TEXT, scope_key TEXT,
        target_session_id TEXT, attached_at INTEGER, attached_via_card_message_id TEXT)`);
      pair = createImRegionalControllers({
        identity: { ...identity, instance: 'host' }, profileDir: profile, lease: grant, credentials,
        isPackaged: false, captureDocument: unused, sendToDocument: unused,
        readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: () => false,
        assertProfileCurrent: lease.assertCurrent, assertWritable: lease.assertCurrent, profileHoldGeneration: () => state.hold,
        attach: () => () => {}, media: undefined, files: undefined, personalChannelChanged: unused,
        fetch: unused, stream: unused, socket: unused,
      });
      await pair.start();
    }
    await runtime.start(grant, pair ? grant.assertCurrent : grant.claimStartup());
    host.active(request, 'transfer', 2);
    assert.equal(registered.size, 1);
    if (together) {
      const snapshot = getCurrentDbClientSnapshot()!;
      telegram = await createHostTelegramRuntime({
        owner: snapshot, ownerRoot, ownerId: 'fixture', profileDir: profile, credentials,
        isCurrent: () => getCurrentDbClientSnapshot() === snapshot, assertWritable: lease.assertCurrent,
        maker: createFakeMaker(), input: { canSettleTurnControls: () => true, profileHoldGeneration: () => state.hold },
        selection: { imSessionControl: { registerSwitchedSessionVendorOptionsResolver: () => () => {} } },
        publish() {}, fetch: unused, discordMakeRequest: unused, createFeishuIm: unused,
      } as unknown as Parameters<typeof createHostTelegramRuntime>[0]);
    }
  }
  return {
    telegram, pair, valid, lease, ctx, runtime, invoke, hold, state, retireDoc, ownerRoot, dbPath, poll, aborted,
    stopStarted, stopRelease,
    abortConnection: () => connectionAbort.abort(),
    retireHost: () => retireHost?.() ?? null,
  };
}

test('regional notification cold reads never create a member database or launch polling', async t => {
  const f = await setup(t, 'cold');
  assert.deepEqual(await f.invoke('wecomGroupNotification:get-state'), { configured: false, enabled: false });
  assert.equal(fs.existsSync(f.dbPath), false);
  assert.ok(!getImOrchestrator('wechat'));
  assert.ok(f.valid());
  f.retireDoc();
  assert.ok(!f.valid());
});

test('regional notifications share one writer while Telegram is inactive', async t => {
  deactivateImAccountBoundary();
  const f = await setup(t);
  assert.deepEqual(await f.invoke('wecomGroupNotification:save-and-test', [webhook, 'check'], 'one'),
    { configured: true, enabled: true, maskedKey: '••••only' });
  await f.invoke('wecomGroupNotification:test', ['again'], 'two');
  await f.runtime.notifications.publishMarkdown('scheduled');
  assert.equal(f.state.sends, 3);
  await f.invoke('wecomGroupNotification:set-enabled', [false]);
  assert.equal(f.runtime.notifications.readState().enabled, false);
  await f.invoke('wecomGroupNotification:clear');
  assert.deepEqual(await f.invoke('wecomGroupNotification:get-state'), { configured: false, enabled: false });
});

test('regional stop waits for polling and retries failed remote confirmation on the same instance', async t => {
  deactivateImAccountBoundary();
  const f = await setup(t, 'bound');
  assert.deepEqual([f.state.starts, f.state.polls], [1, 1]);
  assert.equal((await f.invoke('wechatBot:get-state') as { bound: boolean }).bound, true);
  f.state.waitPoll = f.state.failStop = true;
  const first = f.runtime.retire();
  assert.equal(first, f.runtime.retire());
  await f.aborted.promise;
  assert.throws(f.runtime.assertDrained);
  assert.equal(f.state.stops, 0);
  f.poll.resolve();
  await assert.rejects(first);
  assert.throws(f.runtime.assertDrained);
  assert.equal(f.state.stops, 1);
  f.state.failStop = false;
  await f.runtime.retire();
  f.runtime.assertDrained();
  assert.deepEqual([f.state.starts, f.state.stops], [1, 2]);
  assert.ok(!getImOrchestrator('wechat'));
});

test('regional unbind stops one poll and clears the original SQLite binding', async t => {
  const f = await setup(t, 'bound');
  assert.deepEqual(await f.invoke('wechatBot:unbind'), { ok: true });
  const db = new Database(f.dbPath, { readonly: true });
  try { assert.equal(db.prepare('SELECT COUNT(*) FROM wechat_sync_state WHERE is_active=1').pluck().get(), 0); }
  finally { db.close(); }
  assert.deepEqual([f.state.polls, f.state.stops], [1, 1]);
});

test('regional settings wait for the previous companion lock before entering the lifecycle', async t => {
  const f = await setup(t);
  await f.invoke('wechatBot:set-companion', ['old']);
  const written = writeWechatWorkingDir(f.ownerRoot, f.ownerRoot);
  assert.ok(written.workingDir);
  let reset!: Promise<unknown>;
  await withBotProfileLocks(['old'], async () => {
    reset = f.invoke('wechatBot:reset-working-directory');
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(f.state.changes, 1);
    f.hold();
  });
  await assert.rejects(reset);
  assert.equal(readWechatChannelSettings(f.ownerRoot).workingDir, written.workingDir);
});

for (const mode of ['hold', 'owner', 'database', 'document', 'release']) {
  test('regional publication checks the original recipient after ' + mode, async t => {
    const f = await setup(t);
    f.state.after = () => {
      if (mode === 'hold') f.hold();
      if (mode === 'owner') commitVolatileAppSession('cloud', 'other', true);
      if (mode === 'database') clearCurrentDbClient();
      if (mode === 'document') f.retireDoc();
      if (mode === 'release') f.lease.release();
    };
    const result = f.invoke('wechatBot:set-companion', ['buddy']);
    if (mode === 'hold') assert.equal((await result as { companionBotId: string }).companionBotId, 'buddy');
    else await assert.rejects(result);
    assert.equal(f.valid(), mode === 'hold');
    assert.equal(readWechatChannelSettings(f.ownerRoot).companionBotId, 'buddy');
    await assert.rejects(f.invoke('wechatBot:set-companion', [null]));
    assert.equal(f.state.changes, 1);
  });
}

test('regional document retirement at final dispatch denies outbound notification and storage', async t => {
  const f = await setup(t);
  f.state.before = f.retireDoc;
  await assert.rejects(f.invoke('wecomGroupNotification:save-and-test', [webhook, 'check'], 'once'));
  assert.equal(f.state.sends, 0);
  assert.equal(f.runtime.notifications.readState().configured, false);
});

test('regional settings deliver a committed reset under hold without clearing the companion', async t => {
  const f = await setup(t);
  await f.invoke('wechatBot:set-companion', ['buddy']);
  writeWechatWorkingDir(f.ownerRoot, f.ownerRoot);
  f.state.after = f.hold;
  const result = await f.invoke('wechatBot:reset-working-directory') as { companionBotId: string; workingDir: string | null };
  assert.equal(result.companionBotId, 'buddy');
  assert.equal(result.workingDir, null);
  assert.ok(f.valid());
});

test('regional disable and original document guards fence a queued request and its receipt', async t => {
  const f = await setup(t);
  await f.invoke('wecomGroupNotification:get-state');
  await assert.rejects(f.invoke('wechatBot:authorize'));
  await assert.rejects(f.invoke('wechatBot:cancel-authorization'));
  await assert.rejects(f.invoke('wechatBot:set-companion', ['inactive']));
  assert.equal(f.state.changes, 0);
  const pending = f.invoke('wechatBot:set-companion', ['buddy']);
  f.retireDoc();
  await assert.rejects(pending);
  assert.equal(f.state.changes, 0);
  assert.equal(fs.existsSync(join(f.ownerRoot, 'wechat-channel.json')), false);
  assert.ok(!f.valid());
});

test('regional notification replies retire with the serving runtime', async t => {
  const f = await setup(t);
  await f.invoke('wecomGroupNotification:get-state');
  assert.ok(f.valid());
  await f.runtime.retire();
  assert.ok(!f.valid());
});

for (const resume of [false, true]) {
  test('regional retire confirms stop and releases credentials after write hold' + (resume ? ' resume' : ''), async t => {
    deactivateImAccountBoundary();
    const f = await setup(t, 'bound');
    f.hold();
    await assert.rejects(f.invoke('wechatBot:set-companion', ['buddy']));
    f.state.failStop = true;
    await assert.rejects(f.runtime.retire());
    assert.throws(f.runtime.assertDrained);
    assert.equal(f.state.stops, 1);
    f.state.failStop = false;
    if (resume) f.state.held = false;
    await f.runtime.retire();
    f.runtime.assertDrained();
    assert.deepEqual([f.state.starts, f.state.stops], [1, 2]);
    assert.ok(!getImOrchestrator('wechat'));
  });
}

test('regional retire still fences remote stop when owner, partition, or lease connection is lost', async t => {
  deactivateImAccountBoundary();
  const f = await setup(t, 'bound');
  f.hold();
  for (const field of ['ownerPending', 'partitionBlocked', 'connectionBlocked'] as const) {
    f.state[field] = true;
    await assert.rejects(f.runtime.retire());
    assert.throws(f.runtime.assertDrained);
    assert.equal(f.state.stops, 0);
    f.state[field] = false;
  }
  await f.runtime.retire();
  f.runtime.assertDrained();
  assert.deepEqual([f.state.starts, f.state.stops], [1, 1]);
});

test('regional retire skips remote stop and releases credentials when the lease connection ends permanently', async t => {
  deactivateImAccountBoundary();
  const f = await setup(t, 'bound');
  assert.deepEqual([f.state.starts, f.state.polls], [1, 1]);
  f.abortConnection();
  await f.runtime.retire();
  f.runtime.assertDrained();
  assert.deepEqual([f.state.starts, f.state.stops], [1, 0]);
  assert.ok(!getImOrchestrator('wechat'));
  assert.equal(f.retireHost()?.phase, 'abort');
});

test('regional retire finishes an already dispatched stop request even if the lease connection ends mid-flight', async t => {
  deactivateImAccountBoundary();
  const f = await setup(t, 'bound');
  f.state.waitStop = true;
  const retiring = f.runtime.retire();
  await f.stopStarted.promise;
  f.abortConnection();
  f.stopRelease.resolve();
  await retiring;
  f.runtime.assertDrained();
  assert.deepEqual([f.state.starts, f.state.stops], [1, 1]);
  assert.ok(!getImOrchestrator('wechat'));
  assert.equal(f.retireHost()?.phase, 'abort');
});

test('Telegram and both regional runtimes keep the same admitted turns until the last release', async t => {
  deactivateImAccountBoundary();
  const { telegram, pair, runtime, invoke } = await setup(t, 'idle', true);
  assert.ok(telegram && pair);
  const token = captureImAccountGeneration();
  assert.ok(token !== null);
  assert.ok(getImOrchestrator('wechat')?.turnRunner);
  await telegram.start();
  assert.equal(captureImAccountGeneration(), token);
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const turn = runInImAccountGeneration(token, async () => {
    entered.resolve();
    await resume.promise;
    return isImAccountGenerationCurrent(token);
  });
  await entered.promise;
  telegram.stopIngress();
  const paused = telegram.pause();
  resume.resolve();
  assert.equal(await turn, true);
  await paused;
  await pair.dispose();
  assert.equal(captureImAccountGeneration(), token);
  await invoke('wechatBot:get-state');
  await telegram.start();
  await runtime.retire();
  assert.equal(captureImAccountGeneration(), token);
  await telegram.close();
  assert.equal(captureImAccountGeneration(), null);
});

test('WeChat alone admits turns and loses the generation as soon as retirement starts', async t => {
  deactivateImAccountBoundary();
  const f = await setup(t, 'bound');
  const token = captureImAccountGeneration();
  assert.ok(token !== null);
  await runInImAccountGeneration(token, async () => assert.ok(getImOrchestrator('wechat')?.turnRunner));
  const stopped = f.runtime.retire();
  assert.equal(captureImAccountGeneration(), null);
  await stopped;
});

test('an explicit account shutdown revokes WeChat even if the same owner reactivates', async t => {
  const f = await setup(t);
  const token = captureImAccountGeneration();
  assert.ok(token !== null);
  deactivateImAccountBoundary();
  activateImAccountBoundary();
  assert.equal(isImAccountGenerationCurrent(token), false);
  await assert.rejects(f.invoke('wechatBot:get-state'));
  await f.runtime.retire();
  assert.notEqual(captureImAccountGeneration(), null);
});

test('closing Telegram directly leaves the active WeChat turn and polling lease intact', async t => {
  const { telegram, pair, runtime, invoke, state } = await setup(t, 'bound', true);
  assert.ok(telegram && pair);
  await telegram.start();
  await pair.dispose();
  const token = captureImAccountGeneration();
  assert.ok(token !== null);
  await telegram.close();
  assert.equal(isImAccountGenerationCurrent(token), true);
  const status = await runInImAccountGeneration(token, () => invoke('wechatBot:get-state'));
  assert.equal((status as { bound: boolean }).bound, true);
  assert.deepEqual([state.starts, state.stops], [1, 0]);
  const wechat = getImOrchestrator('wechat');
  assert.ok(wechat);
  const row = { id: 'wechat-task', agentKind: 'codex', workingDir: tmpdir(), model: 'fixture',
    effort: '', permissionMode: 'ask', fastMode: false, sdkSessionId: null, providerId: null } as const;
  wechat.repo.findActiveSession = async () => row;
  wechat.repo.peekSessionById = async () => row;
  const dispatched = await wechat.turnRunner.dispatchAgentTurn({
    botContextId: 'bot', userId: 'user', userMessageId: 'next', text: 'hello', attachments: [],
    queueMode: 'external', beforeProviderStart: unused, isInputCurrent: () => state.dispatches.length === 0,
  });
  assert.deepEqual(state.dispatches, [row.id]);
  assert.deepEqual(dispatched, { kind: 'rejected', reason: 'aborted' });
  await runtime.retire();
  assert.throws(readImRuntimePorts, /IM runtime is not ready/);
  assert.equal(captureImAccountGeneration(), null);
  await telegram.start();
  assert.equal(captureImAccountGeneration(), null);
});
