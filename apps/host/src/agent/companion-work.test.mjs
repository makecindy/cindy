import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createHostCompanionWork } from './companion-work.ts';
import { BOT_GROUP_ATTACHMENTS_MAX } from '../../../desktop/src/shared/botGroupChat.ts';

const room = { botId: 'buddy', actorId: 'actor', roomId: 'room', name: 'Fixture buddy' };
const row = (id, createdAt) => ({ id, epoch: 1, source_message_id: id, conversation_id: 'room',
  status: 'queued', created_at: createdAt, bot_id: 'actor', requester_id: 'human' });
const proof = { humanActorId: 'human', actorId: 'actor', deviceId: 'fixture', isFresh: () => true, assertCurrent() {} };
const event = () => new Error('NETWORK_ERROR');
const source = id => ({ id, authorId: 'human', content: [{ type: 'text', text: id }] });

function roomWork(api, props = {}) {
  return createHostCompanionWork({
    api, current: () => true, rooms: () => [room], retryNotBefore: () => 0,
    captureHome: async () => proof, readDelivery: async () => false,
    download: async () => { throw new Error('Unexpected download'); },
    attachmentNotice: name => name + ' could not read all attachments',
    onDelivered() {}, log: { warn() {} }, ...props,
  });
}

// §3.2 unit through the owner-room dispatcher. A lost claim and a newer
// queued message in the same room used to starve the old execution indefinitely.
test('reads the original claim until expiry, then claims the same execution ahead of a newer one', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const first = row('first', '2026-04-01T00:00:01Z');
  const second = row('second', '2026-04-01T00:00:02Z');
  const writes = [], reads = [], delivered = [];
  const work = roomWork(async (route, method, body) => {
    if (route === '/conversations/room/executions') {
      reads.push(Date.now());
      return [{ ...first }, { ...second }];
    }
    if (route === '/executions/claim') {
      writes.push(body);
      const found = body.executionId === first.id ? first : second;
      assert.equal(found.status, 'queued');
      found.status = 'running';
      if (writes.length === 1) throw event();
      return { execution: { ...found } };
    }
    if (route.startsWith('/conversations/room/messages/')) return source(route.split('/').at(-1));
    if (body?.action === 'complete') (route.endsWith('/first') ? first : second).status = 'succeeded';
    return {};
  }, { deliver: async (_home, _bot, text) => { delivered.push(text); return { ok: true }; } });
  t.after(() => work.invalidate());
  work.wake();
  await setImmediate();
  assert.deepEqual(writes.map(write => write.executionId), ['first']);
  assert.deepEqual(delivered, []);
  t.mock.timers.tick(5000);
  await setImmediate();
  assert.ok(reads.length > 1, 'observe the original pending lease before continuing');
  assert.equal(writes.length, 1, 'later work cannot pass a running original lease');
  first.status = 'queued'; // authority says its old lease can be acquired with a new epoch
  first.epoch++;
  t.mock.timers.tick(61_000);
  await setImmediate();
  assert.deepEqual(writes.map(write => write.executionId), ['first', 'first', 'second']);
  assert.notEqual(writes[1].operationId, writes[0].operationId);
  assert.deepEqual(delivered, ['first', 'second']);
  assert.equal(first.status, 'succeeded');
});

// §3.2 unit through the same dispatcher. A blocked first file used to expire
// the lease and any missing file used to reject the entire input.
test('renews during slow attachment reads and delivers text with desktop attachment degradation', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const execution = row('files', '2026-04-01T00:00:01Z');
  const renewals = [], requested = [], delivered = [];
  const slow = Promise.withResolvers();
  const work = roomWork(async (route, method, body) => {
    if (route === '/conversations/room/executions') return [{ ...execution }];
    if (route === '/executions/claim') { execution.status = 'running'; return { execution: { ...execution } }; }
    if (route.startsWith('/conversations/room/messages/')) return { ...source('files'), content: [
      ...source('files').content,
      ...Array.from({ length: BOT_GROUP_ATTACHMENTS_MAX + 1 }, (_, i) => ({ type: 'media', mediaId: `file-${i}` })),
    ] };
    if (body?.action === 'heartbeat') renewals.push(Date.now());
    if (body?.action === 'complete') execution.status = 'succeeded';
    return {};
  }, {
    async download(_room, id) {
      requested.push(id);
      if (id === 'file-0') await slow.promise;
      else throw new Error('Attachment not available');
      return { id, category: 'file', name: 'fixture', mimeType: 'text/plain', size: 1, path: '/fixture', url: null };
    },
    async deliver(home, _bot, text, _clientId, attachments) { delivered.push({ home, text, attachments }); return { ok: true }; },
  });
  t.after(() => work.invalidate());
  work.wake();
  await setImmediate();
  for (let elapsed = 0; elapsed < 75_000; elapsed += 15_000) {
    t.mock.timers.tick(15_000);
    await setImmediate();
  }
  assert.deepEqual(renewals, [16_000, 31_000, 46_000, 61_000, 76_000]);
  assert.deepEqual(delivered, []);
  slow.resolve();
  await setImmediate();
  assert.equal(execution.status, 'succeeded');
  assert.equal(delivered[0]?.home, proof);
  assert.match(delivered[0]?.text, /files.*could not read all attachments/s);
  assert.deepEqual(delivered[0]?.attachments.map(file => file.id), ['file-0']);
  assert.equal(requested.length, BOT_GROUP_ATTACHMENTS_MAX);
  t.mock.timers.tick(30_000);
  await setImmediate();
  assert.equal(renewals.length, 6, 'one final lease check and none after terminal settlement');
});

// §3.2 unit (B2 review P3-4): a rejected source read carries a retry deadline
// past the lease. It must leave the oldest execution queued instead of failing it.
test('reclaims the same execution when a pre-delivery rate limit outlasts its lease', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 });
  const first = row('limited', '2026-04-01T00:00:01Z');
  const second = row('later', '2026-04-01T00:00:02Z');
  const claims = [], delivered = [], actions = [];
  let retryAt = 0;
  const work = roomWork(async (route, _method, body) => {
    if (route === '/conversations/room/executions') return [{ ...first }, { ...second }];
    if (route === '/executions/claim') {
      const found = body.executionId === first.id ? first : second;
      assert.equal(found.status, 'queued');
      found.status = 'running';
      claims.push({ execution: found.id, epoch: found.epoch });
      return { execution: { ...found } };
    }
    if (route.endsWith('/messages/limited') && !retryAt) {
      retryAt = Date.now() + 85_000;
      throw Object.assign(new Error('RATE_LIMITED'), { status: 429, retryAt });
    }
    if (route.includes('/messages/')) return source(route.split('/').at(-1));
    if (body?.action) actions.push([route.split('/').at(-1), body.action]);
    if (body?.action === 'complete') (route.endsWith('/limited') ? first : second).status = 'succeeded';
    return {};
  }, {
    retryNotBefore: () => retryAt,
    deliver: async (_home, _bot, text) => { delivered.push(text); return { ok: true }; },
  });
  t.after(() => work.invalidate());
  work.wake();
  await setImmediate();
  assert.deepEqual(claims, [{ execution: 'limited', epoch: 1 }]);
  assert.deepEqual(actions, [], 'no terminal decision or heartbeat against a lease that cannot be renewed');
  assert.deepEqual(delivered, []);

  t.mock.timers.tick(60_001);
  first.status = 'queued';
  first.epoch++;
  work.wake();
  await setImmediate();
  assert.equal(claims.length, 1, 'lease expiry does not bypass Retry-After');
  t.mock.timers.tick(24_999);
  await setImmediate();
  assert.deepEqual(claims, [
    { execution: 'limited', epoch: 1 }, { execution: 'limited', epoch: 2 }, { execution: 'later', epoch: 1 },
  ]);
  assert.deepEqual(delivered, ['limited', 'later']);
  assert.deepEqual(actions.filter(([, action]) => action !== 'heartbeat'), [['limited', 'complete'], ['later', 'complete']]);
});
