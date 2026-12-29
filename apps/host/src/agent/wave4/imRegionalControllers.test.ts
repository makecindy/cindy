import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { createOwnerScopedImSecretStore } from '../../../../desktop/src/main/im/ownerScopedSecretStore.js';
import { dataOwnerStorageKey, ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { captureImAccountGeneration, deactivateImAccountBoundary, runInImAccountGeneration } from '../../../../desktop/src/main/im/accountBoundary.js';
import { holdImAccountBoundary } from './imAccountBoundaryOwners.js';
import { createRegionalOwnership } from '../../../../desktop/src/main/im/regionalOwnershipCore.js';
import { readPersonalChannelChoice, writePersonalChannelChoice } from '../../../../desktop/src/main/im/shared/personalChannelStore.js';
import { createHostConfirmations } from '../../host-confirmations.js';
import { createImRegionalControllers, type RegionalControllerPorts } from './imRegionalControllers.js';

type Key = keyof ReturnType<typeof createImRegionalControllers>['bindings'];
const begin = 'wecomBot:registration-begin';
const cancel = 'wecomBot:registration-cancel';
const toggle = 'wecomBot:set-lifecycle-announcement';
const config = { botId: 'fixture', secret: 'synthetic' };
const ding = { appKey: 'fixture', appSecret: 'synthetic' };

async function fixture(t: TestContext, beforeStart?: (ports: RegionalControllerPorts) => void) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'regional-pair-')));
  const owner = { dataOwnerId: 'A', ownerGeneration: 7 };
  const identity = { ...owner, instance: 'host', realm: 'cn', profile };
  const calls = { attach: 0, detach: 0, sockets: 0, streams: 0, writes: 0, streamClose: 0, socketClose: 0, polls: 0, notices: 0 };
  const state = { owner, hold: 0, held: false, active: true, auto: true, fail: false, wait: Promise.resolve(),
    encrypt: () => {}, pushed: () => {}, socket: new EventEmitter() };
  const check = () => { if (!state.active) throw Error('revoked'); };
  const control = { peerInstance: 'host', connectionId: 'channel', assertCurrent: check, assertConnectionCurrent: check };
  const evidence = { preflight: check, assertActive: check, assertRecovery: check, assertDrained: check };
  const desktop = createRegionalOwnership('desktop', { ...identity, instance: 'desktop' }, control, evidence);
  desktop.recover(control, 'boot', 0);
  desktop.active(control, 'boot', 1);
  desktop.prepare(control, 'transfer', 1);
  const peer = { ...control, peerInstance: 'desktop' };
  const host = createRegionalOwnership('host', identity, {
    assertCurrent() { check(); if (state.held) throw Error('hold'); }, assertDeliveryCurrent: check,
  }, evidence);
  await assert.rejects(host.take(peer, 'transfer', 2));
  desktop.drained(control, 'transfer', 2);
  const { lease } = await host.take(peer, 'transfer', 2);
  assert.ok(lease);
  const docs = createHostConfirmations({ current: () => state.active });
  const values = new Map<string, string>();
  const frames: Array<{ document: string; status: unknown; channel: string }> = [];
  class Socket extends EventEmitter {
    connect() {
      calls.sockets++;
      state.socket = this;
      if (state.auto) queueMicrotask(() => { this.emit('connected'); this.emit('authenticated'); });
    }
    disconnect() { calls.socketClose++; }
    async disconnectAndWait() { this.disconnect(); await state.wait; }
    async sendMessage() { calls.notices++; }
  }
  const ports: RegionalControllerPorts = {
    identity, profileDir: profile, lease, isPackaged: true, captureDocument: docs.captureDocument,
    readOwnerStamp: () => state.owner, isOwnerBoundaryPending: () => false,
    profileHoldGeneration: () => state.hold, assertProfileCurrent: check,
    assertWritable() { if (state.held) throw Error('held'); },
    attach() { calls.attach++; return () => { calls.detach++; }; },
    media: undefined, files: undefined, personalChannelChanged() { calls.notices++; },
    sendToDocument(reg, frame) {
      assert.equal(reg.document, frame.document);
      assert.equal(frame.ownerStamp.ownerGeneration, 7);
      frames.push({ document: frame.document, status: frame.payload.status, channel: frame.channel });
      state.pushed();
      return true;
    },
    credentials: {
      encrypt(value) { state.encrypt(); calls.writes++; const key = randomUUID(); values.set(key, value); return key; },
      decrypt(key) { return values.get(key)!; },
    },
    fetch: async (input, _init, dispatch) => {
      dispatch?.();
      const url = new URL(String(input));
      if (url.host === 'api.dingtalk.com') return Response.json({ accessToken: 'test' });
      if (url.pathname.endsWith('generate')) return Response.json({ data: { scode: 'test', auth_url: 'https://work.weixin.qq.com/qr' } });
      calls.polls++;
      return Response.json({ data: { status: 'success', bot_info: { botid: config.botId, secret: config.secret } } });
    },
    socket(options) { assert.equal(options.maxReconnectAttempts, -1); return new Socket() as never; },
    stream: () => ({
      config: { autoReconnect: true }, connected: true, registered: true,
      registerCallbackListener() { return this; }, socketCallBackResponse() {},
      async connect() { assert.equal(this.config.autoReconnect, false); calls.streams++; },
      disconnect() { calls.streamClose++; },
      async disconnectAndWait() { this.disconnect(); if (state.fail) throw Error('not closed'); },
    }),
  };
  beforeStart?.(ports);
  const pair = createImRegionalControllers(ports);
  const drain = async () => {
    const task = pair.dispose();
    t.mock.timers.tick(4000);
    await task;
  };
  t.after(async () => {
    state.fail = false; state.active = true;
    try { await drain(); host.releaseRetired(); } finally { fs.rmSync(profile, { recursive: true, force: true }); }
  });
  assert.throws(() => createImRegionalControllers(ports));
  assert.equal(calls.attach, 1);
  assert.equal(pair.start(), pair.start());
  await pair.start();
  host.active(peer, 'transfer', 2);
  function window(document: string) {
    const stream = docs.connect(document, () => true);
    const ticket = stream.registerDocument(document, owner, () => true)!;
    let valid: () => boolean, end: () => void;
    async function invoke(key: Key, arg?: unknown) {
      const checks: Array<() => boolean> = [], finish: Array<() => void> = [];
      const abort = new AbortController();
      const ctx: HostIpcHandlerContext = {
        owner, caller: 'local', callerDocument: document, nativeHostInstance: 'host', signal: abort.signal,
        assertCallerAuthorized: check, registerReplyCheck(fn) { checks.push(fn); }, onReplyFinished(fn) { finish.push(fn); },
      };
      assert.ok(ticket.bindAuthenticatedRequest(ctx));
      end = () => { for (const fn of finish) fn(); abort.abort(); };
      valid = () => checks.length > 0 && checks.every(fn => fn());
      return pair.bindings[key]([arg], ctx);
    }
    return { invoke, end: () => end(), valid: () => valid(), retire: ticket.retire, disconnect: stream };
  }
  const disk = path.join(profile, 'safe-storage');
  const saved = () => fs.existsSync(disk) ? fs.readdirSync(disk).sort() : [];
  const poll = async () => { t.mock.timers.tick(3100); await setImmediate(); };
  return { calls, pair, saved, state, frames, lease, poll, profile, a: window('a'), b: window('b'), drain,
    retire: () => host.prepare(peer, 'retire', 2) };
}

test('real handoff holds both identities through partial close failure and a shared retry', async t => {
  const f = await fixture(t);
  assert.equal(Object.keys(f.pair.bindings).length, 11);
  await f.a.invoke('dingtalkBot:save', ding);
  await f.a.invoke('wecomBot:set-config', config);
  const saved = f.saved();
  assert.equal(saved.length, 4);
  for (const name of ['wecom', 'dingtalk'] as const)
    assert.throws(() => f.lease.reserveCredential(name, config.botId, () => {}));
  const slow = Promise.withResolvers<void>();
  f.state.wait = slow.promise;
  f.state.fail = true;
  const task = f.pair.dispose();
  assert.equal(f.pair.dispose(), task);
  let done = false;
  const failure = assert.rejects(task, /CLOSE_UNCONFIRMED/).then(() => { done = true; });
  await setImmediate();
  slow.resolve();
  assert.equal(done, false);
  await failure;
  assert.throws(() => f.lease.reserveCredential('wecom', config.botId, () => {}));
  await assert.rejects(f.a.invoke('wecomBot:get-status'));
  f.state.fail = false;
  await f.drain();
  assert.deepEqual([f.calls.detach, f.calls.streamClose, f.calls.socketClose, f.calls.notices], [1, 2, 1, 0]);
  assert.deepEqual(f.saved(), saved);
  f.lease.reserveCredential('wecom', config.botId, () => {}).releaseAfterClose();
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const slowFs = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs'));
    assert.ok(slowFs.first.some((n: number) => n > 0));
    t.diagnostic('slow fs seed=' + slowFs.seed + ' max observed ms=' + Math.max(...slowFs.first));
  }
});

for (const event of ['cancel', 'success', 'navigate', 'disconnect', 'retire', 'hold', 'switch']) {
  test('personal registration belongs to its document and original lease through ' + event, async t => {
    const f = await fixture(t);
    const { runId } = await f.a.invoke(begin) as { runId: number };
    f.a.end();
    await assert.rejects(f.b.invoke(cancel, { runId }));
    await assert.rejects(f.a.invoke(cancel, { runId: runId + 1 }));
    await assert.rejects(f.a.invoke(cancel));
    f.state.auto = false;
    await f.poll();
    assert.equal(f.calls.sockets, 1);
    if (event === 'cancel') {
      assert.deepEqual(await f.a.invoke(cancel, { runId }), { ok: true });
      await assert.rejects(f.a.invoke(cancel, { runId }));
    }
    if (event === 'navigate') f.a.retire();
    if (event === 'disconnect') f.a.disconnect();
    if (event === 'retire') f.retire();
    if (event === 'hold') f.state.hold++;
    if (event === 'switch') f.state.owner = { ...f.state.owner, ownerGeneration: 9 };
    if (event === 'navigate' || event === 'disconnect') assert.equal(f.calls.socketClose, 1);
    f.state.socket.emit('connected');
    await setImmediate();
    const success = event === 'success';
    assert.equal(f.saved().length, success ? 2 : 0);
    assert.deepEqual(f.frames, success || event === 'cancel'
      ? [{ document: 'a', channel: 'wecomBot:registration-status', status: success ? 'success' : 'cancelled' }] : []);
    if (success) f.a.retire();
    assert.equal(f.calls.socketClose, success ? 0 : 1);
  });
}

for (const change of ['hold', 'generation', 'release', 'owner', 'document']) {
  test('strict write and original delivery after ' + change, async t => {
    const f = await fixture(t);
    await f.a.invoke('wecomBot:get-status');
    f.state.pushed = () => queueMicrotask(() => {
      if (change === 'hold') { f.state.held = true; f.state.hold++; }
      if (change === 'generation') f.state.hold++;
      if (change === 'release') f.state.active = false;
      if (change === 'owner') f.state.owner = { ...f.state.owner, ownerGeneration: 9 };
      if (change === 'document') f.a.retire();
    });
    const task = f.a.invoke(toggle, { enabled: false });
    if (change === 'hold' || change === 'generation') {
      await task;
      assert.equal(f.a.valid(), true);
    } else await assert.rejects(task);
    if (change !== 'document') await assert.rejects(f.b.invoke(toggle, { enabled: true }));
    assert.equal(f.calls.writes, 1);
    assert.equal(f.saved().length, 1);
  });
}

test('wechat cleanup shares the same account root and lease without another controller', async t => {
  const f = await fixture(t);
  const root = ownerScopedPath(f.profile, 'A');
  fs.mkdirSync(root, { recursive: true });
  writePersonalChannelChoice('wechat', { companionBotId: 'before' }, root);
  const clear = () => f.pair.providers.clearPersonalChannel('wechat', 'A', f.lease.assertCurrent);
  await clear();
  assert.equal(readPersonalChannelChoice('wechat', root).companionBotId, null);
  assert.equal(f.calls.notices, 1);
  f.retire();
  await assert.rejects(clear);
});

test('strict startup failure detaches the pair before returning failure', async t => {
  let detached = 0;
  await assert.rejects(fixture(t, ports => {
    const attach = ports.attach;
    ports.attach = pair => {
      const release = attach(pair);
      return () => { release(); detached++; };
    };
    const { secrets } = createOwnerScopedImSecretStore({
      ...ports.credentials, isAvailable: () => true, userDataDir: () => ports.profileDir,
      ownerStorageKey: () => dataOwnerStorageKey('A'),
    });
    assert.ok(secrets.write('dingtalk-bot-app-key', ding.appKey));
    assert.ok(secrets.write('dingtalk-bot-app-secret', ding.appSecret));
    ports.fetch = async () => Response.json({}, { status: 401 });
  }), /START_UNCONFIRMED/);
  assert.equal(detached, 1);
});

for (const change of ['hold', 'release', 'document']) {
  test('no write after ' + change + ' during encryption', async t => {
    const f = await fixture(t);
    f.state.encrypt = () => {
      if (change === 'hold') f.state.hold++;
      if (change === 'release') f.retire();
      if (change === 'document') f.a.retire();
    };
    await assert.rejects(f.a.invoke(toggle, { enabled: false }));
    assert.equal(f.calls.writes, 1);
    assert.deepEqual(f.saved(), []);
  });
}

test('a standalone controller starts a generation and hands it back at lease retirement', async t => {
  deactivateImAccountBoundary();
  const f = await fixture(t);
  const token = captureImAccountGeneration();
  assert.notEqual(token, null);
  const peer = holdImAccountBoundary(f.profile, f.state.owner);
  peer.release();
  assert.equal(captureImAccountGeneration(), token);
  const pending = runInImAccountGeneration(token!, async () => 'old');
  f.retire();
  assert.equal(captureImAccountGeneration(), null);
  await assert.rejects(pending, { code: 'IM_ACCOUNT_SCOPE_CLOSED' });
});

test('controller teardown cannot release another account or a replacement generation', async t => {
  const f = await fixture(t);
  const previous = captureImAccountGeneration();
  const next = holdImAccountBoundary(f.profile, { ...f.state.owner, ownerGeneration: 8 });
  t.after(() => { next.release(); });
  assert.notEqual(captureImAccountGeneration(), previous);
  await assert.rejects(f.a.invoke('wecomBot:get-status'));
  await f.drain();
  next.assertCurrent();
});

test('regional personal WeCom refuses writes and registration before network, socket or secrets when the original window cannot receive pushes', async t => {
  const allowed = new Set<string>();
  const asked: Array<{ document: string; channel: string }> = [];
  const f = await fixture(t, ports => {
    ports.canSendToDocument = (registration, channel) => {
      asked.push({ document: registration.document, channel });
      return allowed.has(channel);
    };
  });
  for (const [key, arg] of [['wecomBot:set-config', config], ['wecomBot:reconnect', undefined],
    [toggle, { enabled: false }], ['wecomBot:disconnect', undefined], [begin, undefined]] as const) {
    await assert.rejects(f.a.invoke(key, arg), /Originating-window regional delivery unavailable/);
  }
  assert.deepEqual([f.calls.sockets, f.calls.polls, f.calls.writes], [0, 0, 0]);
  assert.deepEqual(f.saved(), []);
  assert.deepEqual(f.frames, []);
  assert.ok(asked.length > 0 && asked.every(item => item.document === 'a'));
  allowed.add('wecomBot:status-changed');
  await f.a.invoke('wecomBot:set-config', config);
  assert.equal(f.calls.sockets, 1);
  await assert.rejects(f.a.invoke(begin), /Originating-window regional delivery unavailable/);
  assert.equal(f.calls.polls, 0);
  allowed.add('wecomBot:registration-status');
  const started = await f.a.invoke(begin) as { ok: boolean; runId: number };
  assert.equal(started.ok, true);
  assert.deepEqual(await f.a.invoke(cancel, { runId: started.runId }), { ok: true });
});
