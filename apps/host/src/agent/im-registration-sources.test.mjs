import assert from 'node:assert/strict';
import test from 'node:test';
import { BlueBubblesIM } from '@cindy/im';
import { createImPersonalBindings } from '../assembly/im-personal.ts';
import { createImTeammateStage5 } from '../assembly/im-teammate-stage5.ts';

test('Feishu cancel follows the original owner generation and lease', async () => {
  let owner = 'A:1', lease = { assertCurrent() {} };
  const statuses = [];
  const registration = {
    activeOwnerKey: () => owner, isOwnerBoundaryPending: () => false,
    readBotStatus: async () => 'active',
    request: async () => ({ deviceCode: 'fixture', expiresIn: 60, interval: 1 }),
    poll: async () => ({ status: 'expired' }),
    onStatus: status => statuses.push(status),
  };
  const bindings = createImPersonalBindings({ admission: () => lease, connections: () => ({ feishuRegistration: registration }) });
  const begin = () => bindings['botImConnection:feishu-registration-begin']([{ botId: 'bot', service: 'feishu' }]);
  const cancel = runId => bindings['botImConnection:feishu-registration-cancel']([{ runId }]);
  const original = await begin();
  for (owner of ['B:2', 'A:3']) {
    assert.throws(() => cancel(undefined), { code: 'PRECONDITION_FAILED' });
    assert.throws(() => cancel(original.runId), { code: 'PRECONDITION_FAILED' });
  }
  const next = await begin();
  assert.deepEqual(statuses, []);
  assert.deepEqual(cancel(undefined), { ok: true });
  assert.deepEqual(statuses, [{ status: 'cancelled', runId: next.runId }]);
  await begin();
  lease = { assertCurrent() {} };
  assert.throws(() => cancel(undefined), { code: 'PRECONDITION_FAILED' });
});

test('Feishu rejects an owner switch during bot lookup before requesting a registration code', async () => {
  let owner = 'A:1', requests = 0;
  const status = Promise.withResolvers();
  const bindings = createImPersonalBindings({
    admission: () => ({ assertCurrent() {} }),
    connections: () => ({ feishuRegistration: {
      activeOwnerKey: () => owner, isOwnerBoundaryPending: () => false, readBotStatus: () => status.promise,
      request() { requests++; throw new Error('unexpected request'); },
    } }),
  });
  const result = bindings['botImConnection:feishu-registration-begin']([{ botId: 'bot', service: 'feishu' }]);
  owner = 'B:2';
  status.resolve('active');
  await assert.rejects(result, { code: 'PRECONDITION_FAILED' });
  assert.equal(requests, 0);
});

test('iMessage acknowledges committed credentials across hold, and refuses delivery across owners', async () => {
  const kv = new Map();
  const guid = 'any;-;owner@example.test', id = '1234567890ab';
  const config = { serverUrl: 'http://127.0.0.1:5678', ownerAddress: 'owner@example.test', chatGuids: [guid], listenHost: '127.0.0.1', listenPort: 18747 };
  let saved = null, holdGeneration = 1, ownerId = 'A';
  const im = new BlueBubblesIM({
    secrets: {
      read: key => kv.get(key) ?? null,
      readResult: key => kv.has(key) ? { kind: 'value', value: kv.get(key) } : { kind: 'missing' },
      write: (key, value) => { kv.set(key, value); return true; }, remove: key => kv.delete(key), isAvailable: () => true,
    }, ipc: { broadcast() {}, handle() {} },
  }, {
    secretPrefix: 'test-', storage: { read: () => saved, write: state => { saved = structuredClone(state); } },
    resolvePeers: async () => ['127.0.0.1'],
    receiver: () => ({ add: async () => ({ url: 'http://127.0.0.1:18747/webhook', close: async () => {} }) }),
    api: () => ({
      info: async () => ({ server_version: '1.9.9' }), history: async () => [],
      chat: async () => ({ guid, participants: [{ address: 'owner@example.test', service: 'iMessage' }] }),
      registerWebhook: async () => {}, unregisterWebhook: async () => {},
    }),
  });
  try {
    await im.saveCredentials({ ...config, password: 'fixture-only' });
    const lease = { assertCurrent() {} };
    for (const changeOwner of [false, true]) {
      const listenPort = changeOwner ? 18749 : 18748;
      const port = {
        readRecord: () => ({ id, channel: 'imessage', botId: 'bot' }), readBotStatus: async () => 'active',
        identityInUse: () => false, live: () => ({ kind: 'imessage', im }), withBotLock: (_id, run) => run(),
        secretKeyPrefix: () => 'test-', readSecret: key => kv.get(key) ?? null, listPayload: () => ({ connections: [] }),
        broadcast() {
          assert.equal(im.getEditableConfig().listenPort, listenPort);
          holdGeneration++;
          if (changeOwner) ownerId = 'B';
        },
      };
      const { bindings } = createImTeammateStage5({ admission: () => lease, holder: () => ({ ownerId, holdGeneration }), connections: () => port });
      const result = bindings['botImConnection:update-imessage-config']([{ id, config: { ...config, listenPort } }]);
      if (changeOwner) await assert.rejects(result, { code: 'PRECONDITION_FAILED' });
      else assert.deepEqual(await result, { connections: [] });
      assert.equal(im.getEditableConfig().listenPort, listenPort);
    }
  } finally { await im.dispose(); }
});

test('WeCom limits cancellation to the initiating instance even before the QR response', async () => {
  const lease = { assertCurrent() {} };
  const events = [];
  const reply = { scode: 'test', expiresIn: 60, interval: 1 };
  const start = 'botImConnection:wecom-registration-begin';
  const cancel = 'botImConnection:wecom-registration-cancel';
  const instance = (name, request) => createImTeammateStage5({
    admission: () => lease, holder: () => ({ ownerId: 'A', holdGeneration: 1 }),
    wecom: () => ({
      ownerKey: () => 'A:1', isOwnerBoundaryPending: () => false, assertWritable: lease.assertCurrent,
      readBotStatus: async () => 'active', request, poll: async () => ({ status: 'expired' }),
      onStatus: (_owner, status) => events.push({ name, ...status }),
    }),
  }).bindings;
  for (const competing of [false, true]) {
    events.length = 0;
    const entered = Promise.withResolvers(), response = Promise.withResolvers();
    const first = instance('first', () => { entered.resolve(); return response.promise; });
    const second = instance('second', async () => reply);
    const pending = first[start]([{ botId: 'bot' }]);
    await entered.promise;
    const winner = competing && await second[start]([{ botId: 'bot' }]);
    first[cancel]([{}]);
    response.resolve(reply);
    await assert.rejects(pending, { code: 'PRECONDITION_FAILED' });
    assert.deepEqual(events.map(e => [e.name, e.status]), [['first', 'cancelled']]);
    if (winner) {
      second[cancel]([{ runId: winner.runId }]);
      assert.deepEqual(events[1], { name: 'second', runId: winner.runId, status: 'cancelled' });
    }
  }
});

test('WeCom ignores the cancelled first lookup after another instance obtains its code', async () => {
  const lease = { assertCurrent() {} };
  const firstStatus = Promise.withResolvers();
  const requests = [], events = [];
  const start = 'botImConnection:wecom-registration-begin', cancel = 'botImConnection:wecom-registration-cancel';
  const instance = name => createImTeammateStage5({
    admission: () => lease, holder: () => ({ ownerId: 'A', holdGeneration: 1 }),
    wecom: () => ({
      ownerKey: () => 'A:1', isOwnerBoundaryPending: () => false, assertWritable: lease.assertCurrent,
      readBotStatus: async () => name === 'A' ? firstStatus.promise : 'active',
      request: async () => { requests.push(name); return { scode: name, expiresIn: 60, interval: 1 }; },
      onStatus: (_owner, status) => events.push([name, status.status]),
    }),
  }).bindings;
  const a = instance('A'), b = instance('B');
  const pending = a[start]([{ botId: 'bot' }]).then(() => 'started', e => e.code);
  a[cancel]([{}]);
  const winner = await b[start]([{ botId: 'bot' }]);
  firstStatus.resolve('active');
  const outcome = await pending;
  b[cancel]([{ runId: winner.runId }]);
  assert.deepEqual({ outcome, requests, winnerEvents: events.filter(([name]) => name === 'B') },
    { outcome: 'PRECONDITION_FAILED', requests: ['B'], winnerEvents: [['B', 'cancelled']] });
});
