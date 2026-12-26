import assert from 'node:assert/strict';
import test from 'node:test';
import { createHostReactionRevisions, HOST_REACTION_REVISION_MESSAGE_LIMIT } from './groupReactionRevisionsCore.ts';

const self = 'self-actor';
const reaction = (entityId: unknown) => ({ type: 'reaction.changed', entityId });

test('a reaction change moves only that message, and other changes or rooms leave the revisions alone', () => {
  const revisions = createHostReactionRevisions(actor => `account-a:${actor}`);
  const first = revisions.read(self, 'room-1');
  assert.deepEqual(first.reactionRevisions, {});
  revisions.receive(self, 'room-1', [reaction('m1'), reaction('m1'), reaction('m2'), { type: 'message.updated', entityId: 'm3' }, reaction(7)]);
  revisions.receive(self, 'room-2', [reaction('m9')]);
  const moved = revisions.read(self, 'room-1');
  assert.equal(moved.reactionRevision, first.reactionRevision, 'the room revision stays while messages move');
  assert.deepEqual(moved.reactionRevisions, { m1: 2, m2: 1 });
  moved.reactionRevisions.m1 = 99;
  assert.equal(revisions.read(self, 'room-1').reactionRevisions.m1, 2, 'a read never hands out the live record');
  assert.deepEqual(revisions.read(self, 'room-2').reactionRevisions, { m9: 1 });
});

test('a room reset, a reconnect or another scope starts fresh revisions so every reaction is read again', () => {
  let scope = 'account-a';
  const revisions = createHostReactionRevisions(actor => `${scope}:${actor}`);
  revisions.read(self, 'room-1');
  revisions.receive(self, 'room-1', [reaction('m1')]);
  revisions.receive(self, 'room-2', [reaction('m2')]);
  const before = revisions.read(self, 'room-1').reactionRevision;
  revisions.reset('room-1');
  const reset = revisions.read(self, 'room-1');
  assert.ok(reset.reactionRevision > before);
  assert.deepEqual(reset.reactionRevisions, {});
  assert.deepEqual(revisions.read(self, 'room-2').reactionRevisions, { m2: 1 }, 'a reset touches only its room');

  revisions.restart();
  const restarted = [revisions.read(self, 'room-1'), revisions.read(self, 'room-2')];
  assert.ok(restarted.every(value => value.reactionRevision > reset.reactionRevision && !Object.keys(value.reactionRevisions).length));

  revisions.receive(self, 'room-1', [reaction('m1')]);
  scope = 'account-b';
  revisions.receive(self, 'room-1', [reaction('m1')]);
  const switched = revisions.read(self, 'room-1');
  assert.ok(switched.reactionRevision > restarted[0]!.reactionRevision, 'another account never reuses a revision');
  assert.deepEqual(switched.reactionRevisions, {}, 'a change arriving before the switched read is dropped');
  revisions.receive(self, 'room-1', [reaction('m1')]);
  assert.deepEqual(revisions.read(self, 'room-1').reactionRevisions, { m1: 1 });
  assert.deepEqual(revisions.read('another-actor', 'room-1').reactionRevisions, {}, 'another actor starts fresh');
});

test('more distinct messages than the limit reset the room instead of growing without bound', () => {
  const revisions = createHostReactionRevisions(() => 'scope');
  const start = revisions.read(self, 'room-1').reactionRevision;
  revisions.receive(self, 'room-1', Array.from({ length: HOST_REACTION_REVISION_MESSAGE_LIMIT }, (_, index) => reaction(`m${index}`)));
  revisions.receive(self, 'room-1', [reaction('m0')]);
  assert.equal(revisions.read(self, 'room-1').reactionRevisions.m0, 2, 'a known message still moves at the limit');
  revisions.receive(self, 'room-1', [reaction('overflow')]);
  const value = revisions.read(self, 'room-1');
  assert.ok(value.reactionRevision > start);
  assert.deepEqual(value.reactionRevisions, {});
});
