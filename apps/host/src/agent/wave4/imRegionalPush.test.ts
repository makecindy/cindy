import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createWecomIM, type IMHost } from '@cindy/im';
import type { HostIpcHandlerContext, HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import * as teamRegistration from '../../../../desktop/src/main/im/shared/botImWecomRegistration.js';
import { createRegionalPushDelivery } from '../../../../desktop/src/main/im/regionalPushDelivery.js';
import { createRequestDocumentRegistry, type DocumentRegistration } from '../../assembly/request-document.js';
import {
  ACCOUNT_CHANNELS, REGISTRATION_CHANNELS, createImRegionalPush, redactPushText,
  type RegionalLease, type RegionalPushKind, type RegistrationOperation, type SendToDocument,
} from './imRegionalPush.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');
const PERSONAL = REGISTRATION_CHANNELS.personal;
const TEAM = REGISTRATION_CHANNELS.team;
const PRIVATE = ['SCODE-PRIVATE', 'SECRET-PRIVATE', 'TEAM-SCODE', 'TEAM-SECRET', 'work.weixin.qq.com', 'hooks.example', 'union-private'];

interface Received { channel: string; payload: Record<string, unknown> }

const flush = async () => { for (let index = 0; index < 30; index += 1) await new Promise(resolve => setImmediate(resolve)); };

function world(t: TestContext, options: { handle?: boolean } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const state = {
    owner: { dataOwnerId: 'acct-a', ownerGeneration: 1 } as HostIpcOwnerStamp,
    lease: { account: 'acct-a', generation: 1, realm: 'cn', epoch: 7 } as RegionalLease | null,
    boundary: false,
  };
  const instances = new Map<RegionalPushKind, object>();
  const registry = createRequestDocumentRegistry();
  const delivery = createRegionalPushDelivery({ owner: () => state.owner, boundaryPending: () => state.boundary });
  const links = new WeakMap<DocumentRegistration, object>();
  const wire: string[] = [];
  const handle: SendToDocument = (registration, frame) => {
    const connection = links.get(registration);
    if (!connection || registration.signal.aborted) return false;
    const encoded = JSON.stringify(frame);
    wire.push(encoded);
    return delivery.receive(connection, JSON.parse(encoded));
  };
  const push = createImRegionalPush({
    sendToDocument: options.handle === false ? undefined : handle,
    currentLease: () => state.lease,
    currentInstance: kind => instances.get(kind) ?? null,
  });

  function switchAccount(account: string, generation: number) {
    state.boundary = true;
    state.owner = { dataOwnerId: account, ownerGeneration: generation };
    state.lease = { account, generation, realm: 'cn', epoch: (state.lease?.epoch ?? 0) + 1 };
    state.boundary = false;
  }

  function openWindow(name: string, connection: object = { name }) {
    const life = new AbortController();
    const registration: DocumentRegistration = {
      connection: Symbol(name), document: `doc-${name}`, owner: { ...state.owner }, signal: life.signal,
    };
    links.set(registration, connection);
    const received: Received[] = [];
    const gone = new Set<() => void>();
    let page = 1;
    let destroyed = false;
    const contents = { isDestroyed: () => destroyed };
    const frame = {
      isDestroyed: () => destroyed,
      send: (channel: string, payload: unknown) => received.push({ channel, payload: payload as Record<string, unknown> }),
    };
    const desktop = delivery.register(connection, registration.document, registration.owner, {
      contents, frame, pageGeneration: () => page,
      watchGone(onGone) { gone.add(onGone); return () => gone.delete(onGone); },
    });
    assert.ok(desktop);
    return {
      name, registration, received, connection, contents,
      scope() {
        const finished: (() => void)[] = [];
        const context = {
          caller: 'local', callerDocument: registration.document, owner: { ...registration.owner },
          signal: new AbortController().signal, assertCallerAuthorized() {}, registerReplyCheck() {},
          onReplyFinished(release: () => void) { finished.push(release); },
        } as unknown as HostIpcHandlerContext;
        registry.bindAuthenticatedRequest(context, registration);
        const scope = registry.capture(context, () => state.owner, {
          assertCurrent() { if (!state.lease) throw new Error('lease revoked'); },
        });
        assert.ok(scope);
        return Object.assign(scope, { finish: () => { for (const release of finished) release(); } });
      },
      navigate() { page += 1; for (const listener of [...gone]) listener(); life.abort(); },
      disconnect() { delivery.closeConnection(connection); life.abort(); },
      destroy() { destroyed = true; for (const listener of [...gone]) listener(); life.abort(); },
    };
  }

  return { state, instances, push, delivery, wire, switchAccount, openWindow, tick: (ms: number) => t.mock.timers.tick(ms) };
}

type World = ReturnType<typeof world>;

function personal(w: World, script: string[]) {
  const handlers = new Map<string, (payload?: unknown) => unknown>();
  const writes: string[] = [];
  const statusBroadcasts: string[] = [];
  let lease: { signal: AbortSignal; assertCurrent(): void } = { signal: new AbortController().signal, assertCurrent() {} };
  const httpGetJson = async (url: string) => {
    if (url.includes('/generate')) {
      return { status: 200, body: { errcode: 0, data: { scode: 'SCODE-PRIVATE-1', auth_url: 'https://work.weixin.qq.com/ai/qc/auth?s=1' } } };
    }
    const status = script.shift() ?? 'waiting';
    const data = status === 'success' ? { status, bot_info: { botid: 'bot-private', secret: 'SECRET-PRIVATE' } } : { status };
    return { status: 200, body: { errcode: 0, data } };
  };
  const host = {
    secrets: {
      write(name: string) { writes.push(name); return true; },
      read: () => null, remove() {}, isAvailable: () => true,
    },
    ipc: {
      throwIpcError(_code: string, message: string): never { throw new Error(message); },
      handle(channel: string, handler: (payload?: unknown) => unknown) { handlers.set(channel, handler); },
      broadcast(channel: string, payload: unknown) {
        if (Object.hasOwn(ACCOUNT_CHANNELS, channel)) { statusBroadcasts.push(channel); w.push.publish(channel, im, payload); }
        else w.push.registrationEvent(channel, im, payload);
      },
    },
    paths: { feishuMediaDir: path.join(tmpdir(), 'unused-im-media') },
    httpPostForm: async () => ({ status: 500, body: {} }),
    httpGetJson,
  } as unknown as IMHost;
  const im = createWecomIM(host, {
    captureOwnership: () => lease, now: () => Date.now(),
    clientFactory: () => { throw new Error('network disabled in tests'); },
  });
  im.registerIpc();
  w.instances.set('personal', im);
  w.instances.set('wecomBot', im);
  return {
    im, writes, handlers, statusBroadcasts,
    setStaticLease() { lease = { signal: new AbortController().signal, assertCurrent() {} }; },
    async begin(scope: Parameters<World['push']['begin']>[1]) {
      const op = w.push.begin('personal', scope, {
        instance: im,
        cancel: runId => { handlers.get('wecomBot:registration-cancel')!({ runId }); },
      });
      if (!op) return { op, result: null };
      lease = { signal: op.signal, assertCurrent: () => op.assertCurrent() };
      const result = await handlers.get('wecomBot:registration-begin')!() as { ok: boolean; runId?: number; scode?: string };
      if (result.ok) assert.equal(op.bind(result.runId), true);
      else op.abandon();
      return { op, result };
    },
    async tick() { await flush(); w.tick(3_000); await flush(); },
  };
}

function team(w: World) {
  const writes: string[] = [];
  w.instances.set('team', teamRegistration);
  return {
    writes,
    async begin(scope: Parameters<World['push']['begin']>[1], script: ({ status: string; result?: { botId: string; secret: string } })[]) {
      const op = w.push.begin('team', scope, {
        instance: teamRegistration,
        cancel: runId => teamRegistration.cancelWecomConnectionRegistration(runId),
      });
      assert.ok(op);
      const result = await teamRegistration.startWecomConnectionRegistration({
        request: async () => ({ scode: 'TEAM-SCODE', verificationUrl: 'https://work.weixin.qq.com/t', qrPageUrl: 'https://work.weixin.qq.com/q', expiresIn: 300, interval: 1 }),
        poll: async () => (script.shift() ?? { status: 'pending' }) as never,
        isCurrent: () => { try { op.assertCurrent(); return true; } catch { return false; } },
        onStatus: status => { w.push.registrationEvent(TEAM, teamRegistration, status); },
        commit: async (success, isCurrent) => {
          if (!isCurrent()) throw new Error('CANCELLED');
          op.assertCurrent();
          writes.push(success.botId);
        },
      });
      if (result.ok) assert.equal(op.bind(result.runId), true);
      else op.abandon();
      return { op: op as RegistrationOperation, result };
    },
  };
}

function setup(t: TestContext, options?: { handle?: boolean }) {
  return world(t, options);
}

function assertNoPrivate(w: World) {
  for (const frame of w.wire) for (const secret of PRIVATE) assert.ok(!frame.includes(secret), `${secret} leaked in ${frame}`);
}

test('personal and team registrations with the same numeric runId never cross namespaces', async t => {
  const w = setup(t);
  const p = personal(w, ['waiting', 'scanned']);
  const q = team(w);
  const a = w.openWindow('a');
  const b = w.openWindow('b');
  const teamRun = await q.begin(b.scope(), []);
  assert.equal(teamRun.result.ok, true);
  let personalRun = await p.begin(a.scope());
  while (personalRun.result!.runId! < teamRun.result.runId!) personalRun = await p.begin(a.scope());
  assert.equal(personalRun.result!.runId, teamRun.result.runId);
  const runId = teamRun.result.runId!;
  assert.equal(w.push.registrationEvent(PERSONAL, teamRegistration, { status: 'success', runId }), false);
  assert.equal(w.push.registrationEvent(TEAM, p.im, { status: 'success', runId }), false);
  await p.tick();
  await p.tick();
  assert.deepEqual(a.received, [
    { channel: PERSONAL, payload: { status: 'pending', runId } },
    { channel: PERSONAL, payload: { status: 'scanned', runId } },
  ]);
  assert.ok(b.received.length > 0);
  for (const entry of b.received) assert.deepEqual(entry, { channel: TEAM, payload: { status: 'pending', runId } });
  assertNoPrivate(w);
  w.push.close();
  teamRegistration.cancelWecomConnectionRegistration();
});

test('a provider object shared by both namespaces still keeps equal runIds apart', t => {
  const w = setup(t);
  const a = w.openWindow('a');
  const b = w.openWindow('b');
  const shared = {};
  w.instances.set('personal', shared);
  w.instances.set('team', shared);
  const own = w.push.begin('personal', a.scope(), { instance: shared, cancel() {} })!;
  const mate = w.push.begin('team', b.scope(), { instance: shared, cancel() {} })!;
  assert.equal(own.bind(3), true);
  assert.equal(mate.bind(3), true);
  assert.equal(w.push.registrationEvent(TEAM, shared, { status: 'scanned', runId: 3 }), true);
  assert.equal(w.push.registrationEvent(PERSONAL, shared, { status: 'pending', runId: 3 }), true);
  assert.equal(w.push.cancel('team', a.scope(), 3), false);
  assert.deepEqual(a.received, [{ channel: PERSONAL, payload: { status: 'pending', runId: 3 } }]);
  assert.deepEqual(b.received, [{ channel: TEAM, payload: { status: 'scanned', runId: 3 } }]);
  own.assertCurrent();
  mate.assertCurrent();
});

test('another window cannot cancel; the origin cancel yields exactly one terminal frame', async t => {
  const w = setup(t);
  const p = personal(w, ['waiting', 'waiting', 'waiting']);
  const a = w.openWindow('a');
  const b = w.openWindow('b');
  const { result } = await p.begin(a.scope());
  const runId = result!.runId!;
  assert.equal(w.push.cancel('personal', b.scope(), runId), false);
  await p.tick();
  assert.deepEqual(a.received, [{ channel: PERSONAL, payload: { status: 'pending', runId } }]);
  assert.equal(w.push.cancel('personal', a.scope(), undefined), false);
  assert.equal(w.push.cancel('team', a.scope(), runId), false);
  assert.equal(w.push.cancel('personal', a.scope(), runId), true);
  assert.equal(w.push.cancel('personal', a.scope(), runId), false);
  w.push.registrationEvent(PERSONAL, p.im, { status: 'cancelled', runId });
  await p.tick();
  assert.deepEqual(a.received.slice(1), [{ channel: PERSONAL, payload: { status: 'cancelled', runId } }]);
  assert.equal(b.received.length, 0);
  assert.equal(p.writes.length, 0);
});

test('a cancel the provider does not echo still sends the origin exactly one cancelled frame', t => {
  const w = setup(t);
  const a = w.openWindow('a');
  const instance = {};
  w.instances.set('team', instance);
  const cancels: number[] = [];
  const op = w.push.begin('team', a.scope(), { instance, cancel: runId => { cancels.push(runId); } })!;
  assert.equal(op.bind(41), true);
  assert.equal(w.push.cancel('team', a.scope(), 41), true);
  assert.equal(w.push.cancel('team', a.scope(), 41), false);
  assert.deepEqual(cancels, [41]);
  assert.deepEqual(a.received, [{ channel: TEAM, payload: { status: 'cancelled', runId: 41 } }]);
  assert.throws(() => op.assertCurrent());
});

test('early events wait for their own runId and are never guessed onto the latest window', t => {
  const w = setup(t);
  const a = w.openWindow('a');
  const b = w.openWindow('b');
  const instance = {};
  w.instances.set('personal', instance);
  assert.equal(w.push.registrationEvent(PERSONAL, instance, { status: 'pending', runId: 9 }), false);
  const opA = w.push.begin('personal', a.scope(), { instance, cancel() {} })!;
  const opB = w.push.begin('personal', b.scope(), { instance, cancel() {} })!;
  w.push.registrationEvent(PERSONAL, instance, { status: 'scanned', runId: 5 });
  w.push.registrationEvent(PERSONAL, instance, { status: 'pending', runId: 4 });
  w.push.registrationEvent(PERSONAL, instance, { status: 'pending' });
  assert.equal(a.received.length + b.received.length, 0);
  assert.equal(opA.bind(5), true);
  assert.deepEqual(a.received, [{ channel: PERSONAL, payload: { status: 'scanned', runId: 5 } }]);
  assert.equal(opB.bind(6), true);
  assert.equal(b.received.length, 0);
  assert.throws(() => opA.assertCurrent());
  w.push.registrationEvent(PERSONAL, instance, { status: 'success', runId: 5 });
  w.push.registrationEvent(PERSONAL, instance, { status: 'success', runId: 4 });
  w.push.registrationEvent(PERSONAL, instance, { status: 'success', runId: 6 });
  w.push.registrationEvent(PERSONAL, instance, { status: 'pending', runId: 6 });
  assert.equal(a.received.length, 1);
  assert.deepEqual(b.received, [{ channel: PERSONAL, payload: { status: 'success', runId: 6 } }]);
});

test('the background registration outlives the HTTP reply but not the document', async t => {
  const w = setup(t);
  const q = team(w);
  const a = w.openWindow('a');
  const scope = a.scope();
  const { op, result } = await q.begin(scope, [{ status: 'pending' }, { status: 'scanned' }]);
  scope.finish();
  assert.equal(scope.signal.aborted, true);
  t.mock.timers.tick(1_000); await flush();
  assert.deepEqual(a.received, [{ channel: TEAM, payload: { status: 'pending', runId: result.runId } }]);
  op.assertCurrent();
  teamRegistration.cancelWecomConnectionRegistration();
});

test('navigation of the same webContents revokes the registration, its polling and the credential write', async t => {
  const w = setup(t);
  const p = personal(w, ['waiting', 'success']);
  const connection = { name: 'shared' };
  const a = w.openWindow('a', connection);
  const { op, result } = await p.begin(a.scope());
  assert.ok(op);
  await p.tick();
  assert.equal(a.received.length, 1);
  a.navigate();
  assert.throws(() => op.assertCurrent());
  const reloaded = w.openWindow('a2', connection);
  await p.tick();
  await p.tick();
  assert.equal(w.push.registrationEvent(PERSONAL, p.im, { status: 'success', runId: result!.runId }), false);
  assert.equal(a.received.length, 1);
  assert.equal(reloaded.received.length, 0);
  assert.equal(p.writes.length, 0);
  assert.equal(w.push.stats().personal, 0);
});

test('disconnect and reconnect retire the old stream target; only the new document receives', async t => {
  const w = setup(t);
  const q = team(w);
  const a = w.openWindow('a');
  const first = await q.begin(a.scope(), [{ status: 'pending' }, { status: 'success', result: { botId: 'TEAM-BOT', secret: 'TEAM-SECRET' } }]);
  a.disconnect();
  assert.throws(() => first.op.assertCurrent());
  const again = w.openWindow('a-reconnected');
  t.mock.timers.tick(1_000); await flush();
  t.mock.timers.tick(1_000); await flush();
  assert.equal(a.received.length, 0);
  assert.equal(again.received.length, 0);
  assert.deepEqual(q.writes, []);
  const second = await q.begin(again.scope(), [{ status: 'success', result: { botId: 'TEAM-BOT', secret: 'TEAM-SECRET' } }]);
  t.mock.timers.tick(1_000); await flush();
  assert.deepEqual(again.received, [{ channel: TEAM, payload: { status: 'success', runId: second.result.runId } }]);
  assert.deepEqual(q.writes, ['TEAM-BOT']);
  assertNoPrivate(w);
});

test('A to B to A account switching never revives the first generation', async t => {
  const w = setup(t);
  const q = team(w);
  const a = w.openWindow('a');
  w.instances.set('wechatBot', q);
  assert.ok(w.push.subscribe('wechatBot', a.scope(), q));
  const { op, result } = await q.begin(a.scope(), [{ status: 'success', result: { botId: 'TEAM-BOT', secret: 'TEAM-SECRET' } }]);
  w.switchAccount('acct-b', 2);
  const b = w.openWindow('b');
  w.switchAccount('acct-a', 3);
  const back = w.openWindow('a-again');
  t.mock.timers.tick(1_000); await flush();
  assert.equal(w.push.registrationEvent(TEAM, teamRegistration, { status: 'success', runId: result.runId }), false);
  assert.throws(() => op.assertCurrent());
  assert.deepEqual(q.writes, []);
  assert.ok(w.push.subscribe('wechatBot', back.scope(), q));
  const state = { phase: 'connected', bound: true, queuedTasks: 0 };
  assert.equal(w.push.publish('wechatBot:state-changed', q, state), 1);
  assert.deepEqual(a.received, []);
  assert.deepEqual(b.received, []);
  assert.deepEqual(back.received, [{ channel: 'wechatBot:state-changed', payload: state }]);
  assert.equal(w.push.stats().subscriptions, 1);
});

test('a late success after the origin window retired writes no credentials and delivers nothing', async t => {
  const w = setup(t);
  const q = team(w);
  const p = personal(w, ['success']);
  const a = w.openWindow('a');
  const b = w.openWindow('b');
  await q.begin(a.scope(), [{ status: 'success', result: { botId: 'TEAM-BOT', secret: 'TEAM-SECRET' } }]);
  await p.begin(b.scope());
  a.destroy();
  b.navigate();
  t.mock.timers.tick(1_000); await flush();
  await p.tick();
  assert.deepEqual(q.writes, []);
  assert.deepEqual(p.writes, []);
  assert.equal(w.wire.length, 0);
});

test('account status reaches only subscribed live documents of the same lease, one frame per recipient', async t => {
  const w = setup(t);
  const p = personal(w, []);
  p.setStaticLease();
  const a = w.openWindow('a');
  const b = w.openWindow('b');
  const c = w.openWindow('c');
  const d = w.openWindow('d');
  const e = w.openWindow('e');
  const dingtalk = {};
  w.instances.set('dingtalkBot', dingtalk);
  assert.ok(w.push.subscribe('wecomBot', a.scope(), p.im));
  assert.ok(w.push.subscribe('wecomBot', a.scope(), p.im));
  assert.ok(w.push.subscribe('dingtalkBot', b.scope(), dingtalk));
  assert.ok(w.push.subscribe('wecomBot', d.scope(), p.im));
  assert.ok(w.push.subscribe('wecomBot', e.scope(), p.im));
  d.navigate();
  e.contents.isDestroyed = () => true;
  await p.handlers.get('wecomBot:set-lifecycle-announcement')!({ enabled: false });
  assert.deepEqual(p.statusBroadcasts, ['wecomBot:status-changed']);
  const expected = { status: { kind: 'idle' }, botId: null, ownerUserId: null, lifecycleAnnouncement: false };
  assert.deepEqual(a.received, [{ channel: 'wecomBot:status-changed', payload: expected }]);
  assert.equal(b.received.length + c.received.length + d.received.length + e.received.length, 0);
  assert.equal(w.push.publish('dingtalkBot:status-change', p.im, { status: { kind: 'idle' } }), 0);
  assert.equal(w.push.publish('dingtalkBot:status-change', dingtalk, { status: { kind: 'connected', appId: 'app-1' } }), 1);
  assert.equal(w.push.publish('wecomBot:unknown', p.im, expected), 0);
  w.state.lease = { ...w.state.lease!, epoch: 99 };
  assert.equal(w.push.publish('wecomBot:status-changed', p.im, expected), 0);
  assert.deepEqual(b.received, [{ channel: 'dingtalkBot:status-change', payload: { status: { kind: 'connected', appId: 'app-1' } } }]);
  assert.equal(a.received.length, 1);
});

test('frames strip webhooks, secrets, scan codes and extra identity fields', t => {
  const w = setup(t);
  const a = w.openWindow('a');
  const instance = {};
  w.instances.set('wecomBot', instance);
  w.instances.set('wechatBot', instance);
  w.instances.set('personal', instance);
  w.push.subscribe('wecomBot', a.scope(), instance);
  w.push.subscribe('wechatBot', a.scope(), instance);
  assert.equal(w.push.publish('wecomBot:status-changed', instance, {
    status: { kind: 'error', reason: 'failed https://hooks.example/send?key=abc secret=SECRET-PRIVATE', code: 'AUTH', webhook: 'x' },
    botId: 'bot-1', ownerUserId: 'user-1', lifecycleAnnouncement: true,
    webhookUrl: 'https://hooks.example/x', secret: 'SECRET-PRIVATE', scode: 'SCODE-PRIVATE', unionId: 'union-private',
  }), 1);
  assert.equal(w.push.publish('wechatBot:state-changed', instance, {
    phase: 'needs_reauth', bound: true, queuedTasks: 2, qrcode: 'SCODE-PRIVATE', userId: 'union-private', errorCode: 'EXPIRED',
  }), 1);
  const op = w.push.begin('personal', a.scope(), { instance, cancel() {} })!;
  op.bind(3);
  w.push.registrationEvent(PERSONAL, instance, {
    status: 'error', runId: 3, error: 'see https://work.weixin.qq.com/x scode=SCODE-PRIVATE', scode: 'SCODE-PRIVATE', qrPageUrl: 'https://work.weixin.qq.com/q',
  });
  assert.deepEqual(a.received, [
    { channel: 'wecomBot:status-changed', payload: {
      status: { kind: 'error', reason: 'failed [redacted] [redacted]', code: 'AUTH' },
      botId: 'bot-1', ownerUserId: 'user-1', lifecycleAnnouncement: true,
    } },
    { channel: 'wechatBot:state-changed', payload: { phase: 'needs_reauth', bound: true, queuedTasks: 2, errorCode: 'EXPIRED' } },
    { channel: PERSONAL, payload: { status: 'error', runId: 3, error: 'see [redacted] [redacted]' } },
  ]);
  assertNoPrivate(w);
});

test('prefixed keys, access tokens, cookies and bearer credentials never survive in pushed text', t => {
  const leaks = ['TOP_SECRET_123', 'TOK_999', 'SID_888', 'JWT_777', 'QUOTED SECRET', 'JSON_TOK', 'SPACED TOKEN', 'SESSION_2', 'PROXY_9', 'BASIC_6'];
  const cases = [
    'register failed appSecret=TOP_SECRET_123 retry',
    'oauth access_token=TOK_999&expires=7200',
    'cookie=SID_888',
    'cookieHeader=SID_888',
    'request_cookie_value=SID_888',
    'body {"cookieValue":"SID_888","errcode":0}',
    'request header Cookie: sid=SID_888; session=SESSION_2',
    'Set-Cookie: sid=SID_888; HttpOnly',
    'Authorization: Bearer JWT_777',
    'got bearer JWT_777 from upstream',
    'Proxy-Authorization: Basic BASIC_6',
    'authorization=PROXY_9',
    'x_authorization_val=PROXY_9',
    'client_secret="QUOTED SECRET" rejected',
    "refresh_token: 'SPACED TOKEN' expired",
    'body {"access_token":"JSON_TOK","errcode":0}',
    'db_passwd=TOP_SECRET_123',
  ];
  for (const input of cases) {
    const output = redactPushText(input);
    assert.ok(output.includes('[redacted]'), output);
    for (const leak of leaks) assert.ok(!output.includes(leak), `${leak} leaked from ${input}: ${output}`);
  }
  assert.equal(redactPushText('connection timed out after 30s'), 'connection timed out after 30s');
  const w = setup(t);
  const a = w.openWindow('a');
  const dingtalk = {};
  w.instances.set('dingtalkBot', dingtalk);
  w.push.subscribe('dingtalkBot', a.scope(), dingtalk);
  for (const reason of cases) assert.equal(w.push.publish('dingtalkBot:status-change', dingtalk, { status: { kind: 'error', reason } }), 1);
  assert.equal(a.received.length, cases.length);
  for (const frame of w.wire) for (const leak of leaks) assert.ok(!frame.includes(leak), `${leak} leaked in ${frame}`);
});

test('every production WeChat phase is delivered, including error and disabled_by_policy', t => {
  const w = setup(t);
  const a = w.openWindow('a');
  const wechat = {};
  w.instances.set('wechatBot', wechat);
  w.push.subscribe('wechatBot', a.scope(), wechat);
  const phases = ['disconnected', 'authorizing', 'waiting_confirmation', 'connected', 'reconnecting', 'needs_reauth', 'disabled_by_policy', 'error'];
  for (const phase of phases) {
    const state = phase === 'error'
      ? { phase, bound: true, queuedTasks: 1, errorCode: 'WECHAT_AUTH_FAILED' }
      : phase === 'disabled_by_policy' ? { phase, bound: true, queuedTasks: 0, errorCode: 'POLICY_DISABLED' } : { phase, bound: false, queuedTasks: 0 };
    assert.equal(w.push.publish('wechatBot:state-changed', wechat, state), 1, phase);
  }
  assert.equal(w.push.publish('wechatBot:state-changed', wechat, { phase: 'unknown', bound: false, queuedTasks: 0 }), 0);
  assert.deepEqual(a.received.map(entry => entry.payload.phase), phases);
  assert.deepEqual(a.received.at(-1), { channel: 'wechatBot:state-changed', payload: { phase: 'error', bound: true, queuedTasks: 1, errorCode: 'WECHAT_AUTH_FAILED' } });
  assert.deepEqual(a.received.at(-2)!.payload, { phase: 'disabled_by_policy', bound: true, queuedTasks: 0, errorCode: 'POLICY_DISABLED' });
});

test('without a verified send handle nothing is registered, subscribed or broadcast', async t => {
  const w = setup(t, { handle: false });
  const p = personal(w, ['waiting']);
  const a = w.openWindow('a');
  const { op } = await p.begin(a.scope());
  assert.equal(op, null);
  assert.equal(w.push.subscribe('wecomBot', a.scope(), p.im), null);
  p.setStaticLease();
  await p.handlers.get('wecomBot:set-lifecycle-announcement')!({ enabled: true });
  assert.equal(w.push.publish('wecomBot:status-changed', p.im, { status: { kind: 'idle' }, botId: null, ownerUserId: null, lifecycleAnnouncement: true }), 0);
  assert.equal(a.received.length, 0);
  assert.equal(w.wire.length, 0);
});

test('the Desktop receiver drops missing, stale and foreign stamps, unknown channels and untargeted frames', t => {
  const w = setup(t);
  const a = w.openWindow('a');
  const stamp = { dataOwnerId: 'acct-a', ownerGeneration: 1 };
  const frame = { type: 'plugin_push', channel: 'wechatBot:state-changed', payload: { phase: 'connected' }, document: 'doc-a', ownerStamp: stamp };
  assert.equal(w.delivery.receive(a.connection, { ...frame, ownerStamp: undefined }), false);
  assert.equal(w.delivery.receive(a.connection, { ...frame, ownerStamp: { ...stamp, ownerGeneration: 0 } }), false);
  assert.equal(w.delivery.receive(a.connection, { ...frame, channel: 'wechatBot:authorize' }), false);
  assert.equal(w.delivery.receive(a.connection, { ...frame, document: 'doc-missing' }), false);
  assert.equal(w.delivery.receive({}, frame), false);
  w.state.boundary = true;
  assert.equal(w.delivery.receive(a.connection, frame), false);
  w.state.boundary = false;
  assert.equal(w.delivery.receive(a.connection, frame), true);
  assert.deepEqual(a.received, [{ channel: 'wechatBot:state-changed', payload: { phase: 'connected' } }]);
});

test('both production files load in pure Node with zero electron, original-fs or desktop-only modules', async () => {
  const entries = [
    'apps/host/src/agent/wave4/imRegionalPush.ts',
    'apps/desktop/src/main/im/regionalPushDelivery.ts',
  ].map(entry => path.join(repo, entry));
  const script = `
    import { isAbsolute } from 'node:path';
    import { registerHooks } from 'node:module';
    import { pathToFileURL } from 'node:url';
    const banned = specifier => specifier === 'electron' || specifier === 'original-fs' || specifier.startsWith('electron/') || /\\.desktop(\\.[cm]?[jt]s)?$/.test(specifier);
    const runtime = [];
    registerHooks({ resolve(specifier, context, next) {
      const resolved = next(specifier, context);
      if (banned(specifier) || /\\.desktop\\.[cm]?[jt]s$/.test(resolved.url)) runtime.push(specifier);
      return resolved;
    } });
    const { build } = await import(pathToFileURL(${JSON.stringify(path.join(repo, 'node_modules/esbuild/lib/main.js'))}).href);
    const entries = JSON.parse(process.env.WAVE4_ENTRIES);
    const statics = [];
    const result = await build({ entryPoints: entries, bundle: true, write: false, metafile: true, platform: 'node', format: 'esm', outdir: 'out', logLevel: 'silent',
      plugins: [{ name: 'scan', setup(b) {
        b.onResolve({ filter: /.*/ }, args => {
          if (args.kind === 'entry-point') return undefined;
          if (banned(args.path)) { statics.push(args.path); return { path: args.path, external: true }; }
          if (!args.path.startsWith('.') && !isAbsolute(args.path) && !args.path.startsWith('@cindy/')) return { path: args.path, external: true };
          return undefined;
        });
      } }] });
    const inputs = Object.keys(result.metafile.inputs);
    for (const entry of entries) await import(pathToFileURL(entry).href);
    process.stdout.write(JSON.stringify({ statics, runtime, desktopOnly: inputs.filter(input => /\\.desktop\\.|electron/.test(input)), inputs, loaded: entries.length }));
  `;
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: path.join(repo, 'apps/host'), encoding: 'utf8', timeout: 120_000,
    env: { ...process.env, NODE_DEBUG: '', WAVE4_ENTRIES: JSON.stringify(entries) },
  });
  assert.equal(child.status, 0, child.stderr);
  const result = JSON.parse(child.stdout.trim().split('\n').at(-1)!) as { statics: string[]; runtime: string[]; desktopOnly: string[]; inputs: string[]; loaded: number };
  const dir = await mkdtemp(path.join(await realpath(tmpdir()), 'im-regional-push-'));
  try {
    const report = path.join(dir, 'imports.json');
    await writeFile(report, JSON.stringify(result.inputs));
    assert.deepEqual(JSON.parse(await readFile(report, 'utf8')), result.inputs);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  assert.deepEqual({ statics: result.statics, runtime: result.runtime, desktopOnly: result.desktopOnly, loaded: result.loaded },
    { statics: [], runtime: [], desktopOnly: [], loaded: entries.length });
  assert.ok(result.inputs.length >= 2);
});
