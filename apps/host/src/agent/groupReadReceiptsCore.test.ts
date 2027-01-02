import assert from 'node:assert/strict';
import test from 'node:test';
import type { BotGroupMessageView } from '@cindy/maker-shared/botGroupChat';
import type { Message, Snapshot } from '../../../desktop/src/main/maker-ipc/chatServerGroupCore.js';
import { createHostReadReceipts, OTHERS_READ_RECHECK_MS } from './groupReadReceiptsCore.ts';

const self = 'self-actor';
const peer = 'peer-actor';
const room = 'room-1';
const message = (seq: string, authorId = self, extra: Partial<Message> = {}) =>
  ({ id: `m${seq}`, seq, authorId, content: [], createdAt: '2026-12-01T00:00:00.000Z', deleted: false, threadRootId: null, ...extra }) as Message;
const snapshot = (kind: 'group' | 'direct', othersRead?: Snapshot['othersRead'], messages = [message('3'), message('7'), message('9', peer)]) =>
  ({ room: { id: room, kind }, members: [], messages, cursor: '9', ...(othersRead ? { othersRead } : {}) }) as unknown as Snapshot;
const view = (seq: string, extra: Partial<BotGroupMessageView> = {}) =>
  ({ id: `m${seq}`, sequence: Number(seq), serverSequence: seq, kind: 'message', isSelf: true, threadRootId: null, ...extra }) as BotGroupMessageView;
const frame = (readSeq: string, extra: Record<string, unknown> = {}) => ({ type: 'ephemeral', kind: 'receipt', scope: `actor:${self}`, actorId: peer,
  data: JSON.stringify({ conversationId: room, threadRootId: null, readSeq }), ...extra });

test('the check is only drawn for my own sent messages in a group whose server answers others\' reads', () => {
  const receipts = createHostReadReceipts(() => 'scope');
  const base = [{ thread_key: 'main', read_seq: '5' }];
  assert.equal(receipts.positions(self, false, room, snapshot('group', base)), null, 'no server capability');
  assert.equal(receipts.positions(self, true, room, snapshot('direct', base)), null, 'never in a direct conversation');
  assert.equal(receipts.positions(self, true, room, snapshot('group')), null, 'no positions from the server');
  const views = [view('3'), view('7'), view('9', { isSelf: false }), view('2', { kind: 'notice' }), view('4', { deleted: true }), view('6', { serverSequence: undefined })];
  receipts.mark(views, receipts.positions(self, true, room, snapshot('group', base)));
  assert.deepEqual(views.map(item => item.readByOthers), [true, false, undefined, undefined, undefined, undefined]);
});

test('a receipt moves the check only for a watched room of the same account, hold and connection scope', () => {
  let scope = 'account-a';
  const receipts = createHostReadReceipts(actor => `${scope}:${actor}`);
  const base = [{ thread_key: 'main', read_seq: '5' }];
  const watched = (id: string) => id === room;
  assert.equal(receipts.receive(self, frame('8'), watched), null, 'nothing to move before the room is read');
  receipts.positions(self, true, room, snapshot('group', base));
  assert.equal(receipts.receive(self, frame('8', { scope: `conversation:${room}` }), watched), null, 'a room-scoped frame is not a receipt');
  assert.equal(receipts.receive(self, frame('8', { kind: 'typing' }), watched), null);
  assert.equal(receipts.receive(self, frame('8'), () => false), null, 'an unwatched room stays as it is');
  assert.equal(receipts.receive('another-actor', frame('8'), watched), null, 'a frame for another actor is ignored');
  assert.equal(receipts.receive(self, frame('6'), watched), null, 'a receipt below my newest message changes nothing shown');
  assert.equal(receipts.receive(self, frame('8'), watched), room);
  const moved = [view('3'), view('7')];
  receipts.mark(moved, receipts.positions(self, true, room, snapshot('group', base)));
  assert.deepEqual(moved.map(item => item.readByOthers), [true, true]);

  scope = 'account-b';
  assert.equal(receipts.receive(self, frame('9'), watched), null, 'after an account switch or a hold the old overlay never answers');
  const fresh = [view('3'), view('7')];
  receipts.mark(fresh, receipts.positions(self, true, room, snapshot('group', base)));
  assert.deepEqual(fresh.map(item => item.readByOthers), [true, false], 'the next scope starts from the server positions alone');

  receipts.forget(room);
  assert.equal(receipts.receive(self, frame('8'), watched), null, 'a room that is left forgets its receipts');
  receipts.positions(self, true, room, snapshot('group', base));
  receipts.clear();
  assert.equal(receipts.receive(self, frame('8'), watched), null, 'an invalidated account forgets every receipt');
});

test('my messages still unread after the recheck window ask for the snapshot again, in the same scope only', t => {
  let scope = 'account-a';
  const receipts = createHostReadReceipts(() => scope);
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  receipts.positions(self, true, room, snapshot('group', [{ thread_key: 'main', read_seq: '5' }]));
  assert.equal(receipts.stale(self, room), false);
  t.mock.timers.tick(OTHERS_READ_RECHECK_MS);
  assert.equal(receipts.stale(self, room), true);
  scope = 'account-b';
  assert.equal(receipts.stale(self, room), false, 'another scope never triggers a recheck');
  scope = 'account-a';
  receipts.positions(self, true, room, snapshot('group', [{ thread_key: 'main', read_seq: '7' }]));
  assert.equal(receipts.stale(self, room), false, 'a fresh snapshot that reads everything ends the recheck');
});
