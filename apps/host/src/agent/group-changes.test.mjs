import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createHostGroupChanges } from './group-changes.ts';

const actorId = '11111111-1111-4111-8111-111111111111';
const actorScope = `actor:${actorId}`;
const groupId = '33333333-3333-4333-8333-333333333333';
const roomScope = id => `conversation:${id}`;
const listIdle = 120_000;
const roomSpacing = 250;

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
const accepted = (socket, actor = actorId) => {
  socket.emit('open');
  frame(socket, { type: 'ready', actorId: actor });
};
const scoped = socket => socket.sent.filter(row => row.type === 'subscribe' || row.type === 'unsubscribe');
function fixture(t, options = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const sockets = [], pushes = [];
  const changes = createHostGroupChanges({
    endpoint: () => 'https://chat.test', token: () => 'test-only', current: () => true,
    openSocket: async () => { const socket = new Socket(); sockets.push(socket); return socket; },
    changed: id => pushes.push(id), ...options,
  });
  t.after(() => changes.dispose());
  return { sockets, pushes, changes, tick: ms => t.mock.timers.tick(ms) };
}

test('a Device Link list uses only actor scope and expires without more controller reads', async t => {
  const { sockets, pushes, changes, tick } = fixture(t);
  changes.watchList(actorId, [groupId]);
  await next();
  const socket = sockets[0];
  accepted(socket);
  assert.deepEqual(scoped(socket), [{ type: 'subscribe', scope: actorScope, after: '0' }]);
  frame(socket, { type: 'changes', scope: actorScope, cursor: '1',
    changes: [{ type: 'conversation.list.changed', entityId: groupId }] });
  frame(socket, { type: 'changes', scope: actorScope, cursor: '2',
    changes: [{ type: 'read.changed', entityId: groupId }] });
  tick(150);
  assert.deepEqual(pushes, [''], 'a burst invalidates the collection once');
  tick(listIdle);
  assert.equal(socket.readyState, 3);
  assert.equal(sockets.length, 1, 'expiry cannot schedule reconnect');

  changes.watchList(actorId, [groupId]);
  await next();
  accepted(sockets[1]);
  assert.deepEqual(scoped(sockets[1]), [{ type: 'subscribe', scope: actorScope, after: '2' }],
    'the same account resumes its last actor cursor without replaying idle history');
});

test('desktop roster scopes share the connection budget and use notices outside those slots', async t => {
  const { sockets, pushes, changes, tick } = fixture(t);
  const desktop = Array.from({ length: 17 }, (_, index) => `44444444-4444-4444-8444-${String(index).padStart(12, '0')}`);
  const archived = '55555555-5555-4555-8555-555555555555';
  const execution = [];
  changes.watchDesktopList(actorId, new Map([[archived, null], ...desktop.map(id => [id, '8'])]));
  changes.watchExecutor(actorId, { changes: (...args) => execution.push(args), reconcile() {} });
  assert.ok(changes.watchExecutionRoom(groupId, '9'));
  await next();
  const socket = sockets[0];
  accepted(socket);
  for (let count = 0; count < 18; count++) tick(roomSpacing);
  assert.equal(scoped(socket).length, 16);
  assert.deepEqual(scoped(socket)[1], { type: 'subscribe', scope: roomScope(groupId), after: '9' });
  assert.deepEqual(scoped(socket).slice(2).map(row => row.scope), desktop.slice(0, 14).map(roomScope));
  frame(socket, { type: 'changes', scope: roomScope(desktop[0]), cursor: '9',
    changes: [{ type: 'message.created' }] });
  frame(socket, { type: 'changes', scope: actorScope, cursor: '1', changes: [
    { type: 'notice.created', data: { conversationId: desktop[16] } },
    { type: 'notice.created', data: { conversationId: archived } },
  ] });
  tick(150);
  assert.deepEqual(pushes, [desktop[0], desktop[16]]);
  assert.deepEqual(execution.map(([roomId]) => roomId), [null], 'the executor sees its actor feed but no list-only room');
  frame(socket, { type: 'changes', scope: actorScope, cursor: '2',
    changes: [{ type: 'actor.changed' }] });
  tick(150);
  assert.deepEqual(pushes, [desktop[0], desktop[16], ''], 'actor updates invalidate the full desktop roster');
  changes.ownerChanged();
  assert.equal(socket.readyState, 3);
  frame(socket, { type: 'changes', scope: roomScope(desktop[0]), cursor: '10', changes: [{ type: 'message.created' }] });
  tick(150);
  assert.deepEqual(pushes, [desktop[0], desktop[16], ''], 'old-owner frames no longer invalidate the view');
});

test('identity mismatch stops reconnecting until owner credentials change', async t => {
  let denied = 0;
  const { sockets, changes, tick } = fixture(t, { identityDenied: () => { denied++; } });
  changes.watchList(actorId, [groupId]);
  await next();
  accepted(sockets[0]);
  frame(sockets[0], { type: 'scope_error', scope: actorScope, error: { code: 'IDENTITY_MISMATCH' } });
  tick(1000);
  changes.watchList(actorId, [groupId]);
  await next();
  assert.equal(denied, 1);
  assert.equal(sockets.length, 1);
});

test('shares the controller socket with execution and reconciles a reset without a controller view', async t => {
  const { sockets, pushes, changes, tick } = fixture(t);
  const work = [], reconcile = [];
  changes.watchList(actorId, [groupId]);
  const stop = changes.watchExecutor(actorId, {
    changes: (room, batch) => work.push([room, batch]),
    reconcile: room => reconcile.push(room),
  });
  await next();
  const socket = sockets[0];
  accepted(socket);
  tick(listIdle);
  assert.equal(sockets.length, 1);
  assert.equal(socket.readyState, 1);
  const hint = { type: 'work.available', data: { work: [{ botId: actorId, conversationId: groupId }] } };
  frame(socket, { type: 'changes', scope: actorScope, cursor: '1', changes: [hint] });
  frame(socket, { type: 'scope_error', scope: actorScope, error: { code: 'RESET_REQUIRED', details: { head: '7' } } });
  assert.deepEqual(work, [[null, [hint]]]);
  assert.deepEqual(reconcile, [null]);
  assert.deepEqual(scoped(socket).at(-1), { type: 'subscribe', scope: actorScope, after: '7' });
  tick(150);
  assert.deepEqual(pushes, []);
  stop();
  assert.equal(socket.readyState, 3);
});

test('keeps an active execution room across view expiry and caps the combined scopes', async t => {
  const { sockets, pushes, changes, tick } = fixture(t);
  const batches = [];
  changes.watchRoom(actorId, groupId, '9');
  changes.watchExecutor(actorId, { changes: (...args) => batches.push(args), reconcile: () => {} });
  const stale = changes.watchExecutionRoom(groupId, '2');
  const release = changes.watchExecutionRoom(groupId, '3');
  stale();
  for (let i = 1; i <= 3; i++) assert.ok(changes.watchExecutionRoom(i.toString(), '0'));
  assert.equal(changes.watchExecutionRoom('extra', '0'), undefined);
  await next();
  const socket = sockets[0];
  accepted(socket);
  for (let i = 0; i < 4; i++) tick(roomSpacing);
  assert.equal(scoped(socket).length, 5, 'there is one actor scope and four room scopes');
  assert.deepEqual(scoped(socket)[1], { type: 'subscribe', scope: roomScope(groupId), after: '9' });
  tick(listIdle);
  const row = { type: 'execution.changed', data: { status: 'stopping' } };
  frame(socket, { type: 'changes', scope: roomScope(groupId), cursor: '10', changes: [row] });
  tick(150);
  assert.deepEqual(batches, [[groupId, [row]]]);
  assert.deepEqual(pushes, []);
  release();
  tick(roomSpacing);
  assert.deepEqual(scoped(socket).at(-1), { type: 'unsubscribe', scope: roomScope(groupId) });
});

test('a socket opened after account change cannot subscribe as the former account', async t => {
  const sockets = [];
  let releaseOld;
  const oldSocket = new Socket();
  const pendingOld = new Promise(resolve => { releaseOld = () => resolve(oldSocket); });
  const { changes } = fixture(t, { openSocket: async () => {
    if (!sockets.length) { sockets.push(oldSocket); return pendingOld; }
    const nextSocket = new Socket(); sockets.push(nextSocket); return nextSocket;
  } });
  const nextActor = '22222222-2222-4222-8222-222222222222';
  changes.watchList(actorId, []);
  changes.ownerChanged();
  changes.watchList(nextActor, []);
  releaseOld();
  await next();
  assert.equal(oldSocket.readyState, 3);
  assert.deepEqual(oldSocket.sent, []);
  assert.equal(sockets.length, 2);
  accepted(sockets[1], nextActor);
  assert.deepEqual(scoped(sockets[1]).map(row => row.scope), [`actor:${nextActor}`]);
});

test('a detail read follows that room, while an unrelated account read does not refresh the collection', async t => {
  const { sockets, pushes, changes, tick } = fixture(t);
  changes.watchList(actorId, [groupId]);
  changes.watchRoom(actorId, groupId, '7');
  await next();
  const socket = sockets[0];
  accepted(socket);
  tick(roomSpacing);
  assert.deepEqual(scoped(socket), [
    { type: 'subscribe', scope: actorScope, after: '0' },
    { type: 'subscribe', scope: roomScope(groupId), after: '7' },
  ]);
  frame(socket, { type: 'changes', scope: actorScope, cursor: '1',
    changes: [{ type: 'read.changed', entityId: '44444444-4444-4444-8444-444444444444' }] });
  tick(150);
  assert.deepEqual(pushes, []);
  frame(socket, { type: 'changes', scope: roomScope(groupId), cursor: '8',
    changes: [{ type: 'message.created', entityId: '55555555-5555-4555-8555-555555555555' }] });
  tick(150);
  assert.deepEqual(pushes, [groupId]);
  assert.deepEqual(socket.sent.at(-1), { type: 'ack', scope: roomScope(groupId), cursor: '8' });

  tick(listIdle - 600);
  changes.watchList(actorId, [groupId]);
  tick(300);
  assert.deepEqual(scoped(socket).at(-1), { type: 'unsubscribe', scope: roomScope(groupId) });
  assert.equal(socket.readyState, 1);
});

test('the fifth detail replaces the oldest unviewed scope and reconnect restores at most one room per interval', async t => {
  const rooms = Array.from({ length: 5 }, (_, index) => `33333333-3333-4333-8333-33333333333${index}`);
  const { sockets, changes, tick } = fixture(t, { hasViewer: id => id === rooms[0] });
  t.mock.method(Math, 'random', () => 1);
  for (const id of rooms.slice(0, 4)) changes.watchRoom(actorId, id, '7');
  await next();
  const socket = sockets[0];
  accepted(socket);
  assert.deepEqual(scoped(socket).map(row => row.scope), [actorScope]);
  for (let index = 0; index < 4; index++) tick(roomSpacing);
  assert.deepEqual(scoped(socket).slice(1).map(row => row.scope), rooms.slice(0, 4).map(roomScope));

  changes.watchRoom(actorId, rooms[4], '7');
  tick(roomSpacing);
  assert.deepEqual(scoped(socket).at(-1), { type: 'unsubscribe', scope: roomScope(rooms[1]) });
  tick(roomSpacing);
  assert.deepEqual(scoped(socket).at(-1), { type: 'subscribe', scope: roomScope(rooms[4]), after: '7' });
  assert.equal(sockets.length, 1, 'turnover does not reconnect');

  socket.terminate();
  changes.watchRoom(actorId, rooms[4], '7');
  tick(499);
  await next();
  assert.equal(sockets.length, 1, 'a foreground read cannot bypass connection backoff');
  tick(1);
  await next();
  assert.equal(sockets.length, 2);
  accepted(sockets[1]);
  for (let index = 0; index < 4; index++) {
    assert.equal(scoped(sockets[1]).length, index + 1);
    tick(roomSpacing);
  }
  assert.deepEqual(scoped(sockets[1]).slice(1).map(row => row.scope), [rooms[0], ...rooms.slice(2)].map(roomScope));
});

test('an open group still receives its first change after the idle window, and expires after leaving', async t => {
  const viewers = new Set([groupId, undefined]);
  const { sockets, pushes, changes, tick } = fixture(t, { hasViewer: id => viewers.has(id) });
  changes.watchList(actorId, [groupId]);
  changes.watchRoom(actorId, groupId, '7');
  await next();
  const socket = sockets[0];
  accepted(socket);
  tick(roomSpacing);
  tick(listIdle);
  assert.equal(socket.readyState, 1, 'a quiet but open view retains its connection');
  frame(socket, { type: 'changes', scope: roomScope(groupId), cursor: '8',
    changes: [{ type: 'message.created' }] });
  tick(150);
  assert.deepEqual(pushes, [groupId]);

  viewers.delete(groupId);
  tick(listIdle);
  assert.equal(socket.readyState, 1, 'the open list retains the account feed');
  tick(roomSpacing);
  assert.deepEqual(scoped(socket).at(-1), { type: 'unsubscribe', scope: roomScope(groupId) });
  viewers.clear();
  tick(listIdle);
  assert.equal(socket.readyState, 3);
  assert.equal(sockets.length, 1);
});

test('auth refresh asks an open view to re-read instead of reusing the former token or cursor', async t => {
  const { sockets, pushes, changes } = fixture(t, { hasViewer: id => id === groupId });
  changes.watchRoom(actorId, groupId, '7');
  await next();
  accepted(sockets[0]);
  changes.ownerChanged(true);
  assert.equal(sockets[0].readyState, 3);
  assert.deepEqual(pushes, ['']);
  await next();
  assert.equal(sockets.length, 1, 'a fresh read must establish the next connection');
});

for (const [randomness, wait] of [[0, 1_000], [0.5, 5_500], [1, 10_000]]) {
  test(`spreads a chat service restart over one to ten seconds (random ${randomness})`, async t => {
    const { sockets, changes, tick } = fixture(t);
    t.mock.method(Math, 'random', () => randomness);
    changes.watchList(actorId, [groupId]);
    await next();
    accepted(sockets[0]);
    sockets[0].readyState = 3;
    sockets[0].emit('close', 1012);
    tick(wait - 1);
    changes.watchList(actorId, [groupId]);
    await next();
    assert.equal(sockets.length, 1);
    tick(1); await next();
    assert.equal(sockets.length, 2);
  });
}

for (const [stableMs, wait] of [[9_999, 1_000], [10_000, 500]]) {
  test(`resets the reconnect backoff only after ${stableMs === 10_000 ? 'ten stable seconds' : 'more than a short connection'}`, async t => {
    const { sockets, changes, tick } = fixture(t);
    t.mock.method(Math, 'random', () => 1);
    changes.watchList(actorId, [groupId]);
    await next();
    sockets[0].terminate();
    tick(500); await next();
    assert.equal(sockets.length, 2);
    accepted(sockets[1]);
    frame(sockets[1], { type: 'changes', scope: actorScope, cursor: '1', changes: [] });
    tick(stableMs);
    sockets[1].terminate();
    tick(wait - 1); await next();
    assert.equal(sockets.length, 2);
    tick(1); await next();
    assert.equal(sockets.length, 3);
  });
}

test('new credentials reconnect at once during a service restart wait', async t => {
  const { sockets, changes, tick } = fixture(t);
  t.mock.method(Math, 'random', () => 1);
  changes.watchList(actorId, [groupId]);
  await next();
  accepted(sockets[0]);
  sockets[0].readyState = 3;
  sockets[0].emit('close', 1012);
  changes.tokenChanged();
  await next();
  assert.equal(sockets.length, 2);
  tick(10_000); await next();
  assert.equal(sockets.length, 2);
});
