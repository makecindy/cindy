import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { BotGroupMessageView } from '@cindy/maker-shared/botGroupChat';
import type { Message } from '../../../desktop/src/main/maker-ipc/chatServerGroupCore.js';
import { createHostThreadDecorations, type HostShownShare } from './groupThreadDecorationsCore.ts';

const self = 'self-actor';
const room = randomUUID();
const message = (seq: number, extra: Partial<Message> = {}) => ({
  id: randomUUID(), seq: String(seq), authorId: 'peer', content: [{ type: 'text', text: `text ${seq}` }],
  createdAt: '2026-12-01T00:00:00.000Z', deleted: false, threadRootId: null, replyCount: 0, revision: 1, ...extra,
}) as Message;
const view = (row: Message) => ({
  id: row.id, sequence: Number(row.seq), serverSequence: row.seq, kind: 'message', isSelf: false, authorKind: 'user', authorBotId: null,
  authorName: 'Dana', content: (row.content[0] as { text?: string } | undefined)?.text ?? '', attachments: [], createdAt: row.createdAt, threadRootId: row.threadRootId,
}) as unknown as BotGroupMessageView;

function fixture() {
  const root = message(5, { replyCount: 3 });
  const replies = [6, 7, 8].map(seq => message(seq, { threadRootId: root.id }));
  const card = message(124, { content: [{ type: 'card', namespace: 'cindy.thread-share', schemaRevision: 1, data: { messageId: replies[1]!.id, threadRootId: root.id } }] as Message['content'] });
  let scope = 'account-a';
  let suffix = '';
  let alive = true;
  const pages: string[] = [];
  const held: Array<() => void> = [];
  const sources: string[] = [];
  const filled: string[] = [];
  let gated = false;
  const wait = async () => {
    if (!gated) return;
    const release = Promise.withResolvers<void>();
    held.push(release.resolve);
    await release.promise;
  };
  const decorations = createHostThreadDecorations({
    scope: actor => {
      const captured = scope;
      return { key: `${captured}:${actor}${suffix}`, current: () => alive && captured === scope };
    },
    async threadPage(id, rootId) {
      pages.push(id);
      await wait();
      return rootId === root.id ? [...replies].reverse() : [];
    },
    async message(id, messageId) {
      sources.push(messageId);
      await wait();
      return replies.find(row => row.id === messageId) ?? null;
    },
    filled: id => { filled.push(id); },
  });
  const decorate = (shownShares: HostShownShare[] = [], id = room) => {
    const page = [root, card];
    const views = page.map(view);
    const result = decorations.decorate(self, id, {
      views, page, snapshot: [message(120)], complete: false, shownShares, view, shareable: rows => rows.map(view),
      sharer: actor => `mapped-${actor}`, attachmentName: () => 'Attachment',
    });
    return { ...result, root: views[0]!, card: views[1]! };
  };
  return {
    root, replies, card, pages, sources, filled, decorations, decorate,
    gate(value: boolean) { gated = value; },
    release() { for (const resume of held.splice(0)) resume(); },
    switchAccount(value: string) { scope = value; },
    rekey() { suffix = ':held'; },
    kill() { alive = false; },
    revive() { alive = true; },
  };
}

test('previews and share cards fill in the background, refresh the decorated room once and are then served from memory', async () => {
  const f = fixture();
  const first = f.decorate();
  assert.equal(first.root.threadPreview, undefined);
  assert.equal(first.card.threadShare?.status, 'loading');
  assert.equal(typeof first.version, 'number');
  await f.decorations.settled();
  assert.ok(f.filled.length > 0 && f.filled.every(id => id === room), 'only the decorated room refreshes');
  const filled = f.decorate();
  assert.deepEqual(filled.root.threadPreview?.replies.map(row => row.text), ['text 7', 'text 8'], 'the newest two, oldest first');
  assert.deepEqual(filled.root.threadPreview?.responders?.map(row => row.id), [f.replies[2]!.id]);
  assert.deepEqual([filled.card.threadShare?.status, filled.card.threadShare?.content], ['available', 'text 7']);
  assert.equal(f.pages.length, 1);
  assert.equal(f.decorate().root.threadPreview?.replies.length, 2);
  assert.equal(f.pages.length, 1, 'a filled preview never reads again');

  const outside = { id: randomUUID(), messageId: f.replies[0]!.id, threadRootId: f.root.id, sharerId: 'peer' };
  f.decorate([outside]);
  await f.decorations.settled();
  const shown = f.decorate([outside, { ...outside, id: f.card.id }]);
  assert.deepEqual(Object.keys(shown.updates), [outside.id], 'a share already on the page is not repeated');
  assert.deepEqual([shown.updates[outside.id]!.status, shown.updates[outside.id]!.content], ['available', 'text 6']);
  assert.equal(f.decorations.version(self, room), shown.version);
  assert.equal(f.decorations.version('another-actor', room), undefined, 'another actor has no projection');
});

test('an edit or a recall drops the cached preview and moves the version; other changes and other rooms keep it', async () => {
  const f = fixture();
  f.decorate();
  await f.decorations.settled();
  const version = f.decorate().version;
  f.decorations.invalidate(room, [{ type: 'message.created', entityId: f.replies[2]!.id }]);
  f.decorations.invalidate(randomUUID(), [{ type: 'message.updated', entityId: f.replies[2]!.id }]);
  f.decorate();
  assert.equal(f.pages.length, 1, 'a creation or another room never refetches');
  f.decorations.invalidate(room, [{ type: 'message.updated', entityId: f.replies[2]!.id }]);
  const edited = f.decorate();
  assert.equal(edited.root.threadPreview, undefined);
  assert.ok(edited.version > version, 'an edit moves the share version');
  await f.decorations.settled();
  assert.equal(f.pages.length, 2);
  f.replies[1]!.deleted = true;
  f.decorations.invalidate(room, [{ type: 'message.deleted', entityId: f.replies[1]!.id }]);
  f.decorate();
  await f.decorations.settled();
  const recalled = f.decorate();
  assert.deepEqual(recalled.root.threadPreview?.replies.map(row => row.text), ['text 6', 'text 8']);
  assert.equal(recalled.card.threadShare?.status, 'unavailable');
});

for (const [label, interrupt] of [
  ['an account switch', (f: ReturnType<typeof fixture>) => f.switchAccount('account-b')],
  ['a scope key change alone', (f: ReturnType<typeof fixture>) => f.rekey()],
  ['a dead scope', (f: ReturnType<typeof fixture>) => f.kill()],
  ['a reconnect', (f: ReturnType<typeof fixture>) => f.decorations.reconnected()],
  ['a clear', (f: ReturnType<typeof fixture>) => f.decorations.clear()],
  ['a departure', (f: ReturnType<typeof fixture>) => f.decorations.forget(room)],
] as const) {
  test(`a thread page landing after ${label} never refreshes the room or fills the next projection`, async () => {
    const f = fixture();
    f.gate(true);
    f.decorate();
    assert.equal(f.pages.length, 1);
    assert.equal(f.sources.length, 1);
    interrupt(f);
    f.release();
    await f.decorations.settled();
    assert.deepEqual(f.filled, [], 'the late page never refreshes the room');
    if (label === 'a dead scope') f.revive();
    f.gate(false);
    const next = f.decorate();
    assert.equal(next.root.threadPreview, undefined, 'the next projection starts empty');
    assert.equal(f.pages.length, 2, 'and reads the thread again');
    await f.decorations.settled();
    assert.ok(f.filled.length > 0 && f.filled.every(id => id === room));
  });
}

test('a forgotten room stops refreshing while other rooms continue', async () => {
  const f = fixture();
  const other = randomUUID();
  f.gate(true);
  f.decorate();
  f.decorate([], other);
  assert.equal(f.pages.length, 2);
  f.decorations.forget(room);
  f.release();
  await f.decorations.settled();
  assert.ok(f.filled.length > 0 && f.filled.every(id => id === other));
});
