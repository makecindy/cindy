// Basis: a verified phone refreshes an open group from Chat Server changes. One burst must
// produce one controller refresh, and a revoked identity must not keep reconnecting (unit tier).
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createHostGroupChanges } from './group-changes.ts';

class Socket extends EventEmitter {
  OPEN = 1;
  readyState = 1;
  sent = [];
  send(value) { this.sent.push(JSON.parse(value)); }
  ping() { this.emit('pong'); }
  terminate() { if (this.readyState === 3) return; this.readyState = 3; this.emit('close'); }
}
const next = () => new Promise(resolve => setImmediate(resolve));
const frame = (socket, value) => socket.emit('message', JSON.stringify(value));

test('actor changes coalesce a group refresh and identity denial stops reconnecting', async () => {
  const sockets = [];
  let pushes = 0;
  let denied = 0;
  const changes = createHostGroupChanges({
    endpoint: () => 'https://chat.test', token: () => 'test-only', current: () => true,
    openSocket: async () => { const socket = new Socket(); sockets.push(socket); return socket; },
    changed: () => { pushes++; },
    identityDenied: () => { denied++; },
  });
  changes.watch('11111111-1111-4111-8111-111111111111');
  await next();
  const socket = sockets[0];
  socket.emit('open');
  frame(socket, { type: 'ready' });
  frame(socket, { type: 'subscribed', scope: 'actor:11111111-1111-4111-8111-111111111111' });
  frame(socket, { type: 'changes', scope: 'actor:11111111-1111-4111-8111-111111111111', cursor: '1',
    changes: [{ type: 'conversation.list.changed', entityId: 'group' }] });
  frame(socket, { type: 'changes', scope: 'actor:11111111-1111-4111-8111-111111111111', cursor: '2',
    changes: [{ type: 'read.changed', entityId: 'group' }] });
  assert.deepEqual(socket.sent.map(row => row.type), ['auth', 'subscribe', 'ack', 'ack']);
  // real-wait: allow the production 150 ms burst coalescer to emit its observable push.
  await new Promise(resolve => setTimeout(resolve, 180));
  assert.equal(pushes, 1);
  frame(socket, { type: 'scope_error', scope: 'actor:11111111-1111-4111-8111-111111111111', error: { code: 'IDENTITY_MISMATCH' } });
  // real-wait: cross the production 500 ms first reconnect window to prove a denied identity stays blocked.
  await new Promise(resolve => setTimeout(resolve, 700));
  assert.equal(denied, 1);
  assert.equal(sockets.length, 1);
  changes.dispose();
});

test('a socket opened after account change cannot subscribe as the former account', async () => {
  const sockets = [];
  let releaseOld;
  const oldSocket = new Socket();
  const pendingOld = new Promise(resolve => { releaseOld = () => resolve(oldSocket); });
  const changes = createHostGroupChanges({
    endpoint: () => 'https://chat.test', token: () => 'test-only', current: () => true,
    openSocket: async () => {
      if (!sockets.length) { sockets.push(oldSocket); return pendingOld; }
      const nextSocket = new Socket(); sockets.push(nextSocket); return nextSocket;
    },
    changed: () => {},
  });
  changes.watch('11111111-1111-4111-8111-111111111111');
  changes.ownerChanged();
  changes.watch('22222222-2222-4222-8222-222222222222');
  releaseOld();
  await next();
  await next();
  assert.equal(oldSocket.readyState, 3);
  assert.deepEqual(oldSocket.sent, []);
  assert.equal(sockets.length, 2);
  sockets[1].emit('open');
  frame(sockets[1], { type: 'ready' });
  assert.deepEqual(sockets[1].sent.map(row => row.scope).filter(Boolean), ['actor:22222222-2222-4222-8222-222222222222']);
  changes.dispose();
});

test('a room message refreshes that group while an unrelated read does not refresh the collection', async () => {
  const actorId = '11111111-1111-4111-8111-111111111111';
  const groupId = '33333333-3333-4333-8333-333333333333';
  const socket = new Socket();
  const changed = [];
  const changes = createHostGroupChanges({ endpoint: () => 'https://chat.test', token: () => 'test-only',
    current: () => true, openSocket: async () => socket, changed: id => changed.push(id) });
  changes.watch(actorId);
  changes.watchRoom(groupId, '7');
  await next();
  socket.emit('open');
  frame(socket, { type: 'ready' });
  assert.deepEqual(socket.sent.filter(row => row.type === 'subscribe'), [
    { type: 'subscribe', scope: `actor:${actorId}`, after: '0' },
    { type: 'subscribe', scope: `conversation:${groupId}`, after: '7' },
  ]);
  // real-wait: let the reconnect baseline's bounded push finish before checking unrelated reads.
  await new Promise(resolve => setTimeout(resolve, 180));
  changed.length = 0;
  frame(socket, { type: 'changes', scope: `actor:${actorId}`, cursor: '1',
    changes: [{ type: 'read.changed', entityId: '44444444-4444-4444-8444-444444444444' }] });
  // real-wait: cross the production 150 ms coalescer to show an unrelated read emits nothing.
  await new Promise(resolve => setTimeout(resolve, 180));
  assert.deepEqual(changed, []);
  frame(socket, { type: 'changes', scope: `conversation:${groupId}`, cursor: '8',
    changes: [{ type: 'message.created', entityId: '55555555-5555-4555-8555-555555555555' }] });
  // real-wait: cross the same coalescer to observe exactly one targeted room push.
  await new Promise(resolve => setTimeout(resolve, 180));
  assert.deepEqual(changed, [groupId]);
  assert.deepEqual(socket.sent.at(-1), { type: 'ack', scope: `conversation:${groupId}`, cursor: '8' });
  changes.dispose();
});
