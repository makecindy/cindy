import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
const fixture = vi.hoisted(() => ({ root: '' }));
vi.mock('../../appSessionState.js', () => ({ ownerScopedUserDataPath: (...parts: string[]) => path.join(fixture.root, ...parts) }));
import { chatServerTaskCards, chatServerWorkspaces, type ChatLiveTaskCardRecord } from '../chatServerWorkspaces.js';
import { chatMigrationReceipts } from '../chatMigrationReceipts.js';
import { createGroupTaskCards, type GroupTaskCardsDeps } from '../groupTaskCards.js';
afterEach(() => { if (fixture.root) rmSync(fixture.root, { recursive: true, force: true }); });

it('isolates completed imports by account and server and refuses stale owner access', () => {
  fixture.root = mkdtempSync(path.join(tmpdir(), 'cindy-chat-receipt-'));
  const group = '10000000-0000-4000-8000-000000000001';
  const receipt = { roomId: '10000000-0000-4000-8000-000000000002', sequence: 150 };
  let current = true;
  const store = chatMigrationReceipts('https://chat.example.test', 'alice', () => current);
  expect(store.read(group)).toBeNull();
  store.save(group, receipt);
  expect(chatMigrationReceipts('https://chat.example.test', 'alice', () => true).read(group)).toEqual(receipt);
  expect(chatMigrationReceipts('https://chat.example.test', 'bob', () => true).read(group)).toBeNull();
  expect(chatMigrationReceipts('https://other.example.test', 'alice', () => true).read(group)).toBeNull();
  current = false;
  expect(() => store.read(group)).toThrow('OWNER_CHANGED');
  expect(() => store.save(group, receipt)).toThrow('OWNER_CHANGED');
});

it('restores device workspace choices in the same account without sharing them with another owner', () => {
  fixture.root = mkdtempSync(path.join(tmpdir(), 'cindy-chat-workspace-'));
  const room = '10000000-0000-4000-8000-000000000001';
  const value = { projectDir: '/private/project', plans: { plan: { workDir: '/private/project/step', branch: 'work', ownerSessionId: null } } };
  let current = true;
  const store = chatServerWorkspaces('https://chat.example.test', 'alice', () => current);
  store.save(room, value);
  expect(chatServerWorkspaces('https://chat.example.test', 'alice', () => true).read(room)).toEqual(value);
  // Existing nonempty preferences survive adding progress, and a fresh store reads
  // exact sequence strings. This supplies restart/old-format coverage for the group latency fix.
  const upgraded = { ...store.read(room)!, attachmentAfter: { 'lane-owner': '9007199254740993', 'lane-chat': '12' } };
  store.save(room, upgraded);
  expect(chatServerWorkspaces('https://chat.example.test', 'alice', () => true).read(room)).toEqual(upgraded);
  expect(chatServerWorkspaces('https://other.example.test', 'alice', () => true).read(room)).toBeNull();
  expect(chatServerWorkspaces('https://chat.example.test', 'bob', () => true).read(room)).toBeNull();
  current = false;
  expect(() => store.save(room, value)).toThrow('OWNER_CHANGED');
});

// The task card store keeps what it last read while the file is unchanged (a sync pass reads it per
// card); a cached read must still see a file replaced or removed outside this store, never hand out a
// map whose change would leak into the next read, and still refuse a stale owner.
it('reads task cards as the file now is, through the cache of its last read', () => {
  fixture.root = mkdtempSync(path.join(tmpdir(), 'cindy-chat-task-cards-'));
  const card: ChatLiveTaskCardRecord = { roomId: '10000000-0000-4000-8000-000000000001', botId: '10000000-0000-4000-8000-000000000002',
    threadRootId: null, taskId: 'task-1', deviceId: null, title: 'Fix login', requesterName: 'Owner', botName: 'Bot', state: 'idle',
    revision: 1, createdAt: 1, requesterId: null };
  let current = true;
  const store = chatServerTaskCards('https://chat.example.test', 'alice', () => current);
  store.save({ a: card });
  const first = store.read();
  delete first.a;
  expect(store.read()).toEqual({ a: card });
  // The cache holds one file: another account's store in between reads its own cards, never these.
  expect(chatServerTaskCards('https://chat.example.test', 'bob', () => true).read()).toEqual({});
  expect(store.read()).toEqual({ a: card });
  const settings = path.join(fixture.root, 'chat-workspace-settings');
  const file = path.join(settings, readdirSync(settings)[0]!, 'task-cards.json');
  writeFileSync(file, JSON.stringify({ b: { ...card, title: 'Renamed elsewhere' } }));
  expect(store.read()).toEqual({ b: { ...card, title: 'Renamed elsewhere' } });
  const pending = { ...card, outbox: [
    { op: 'old', kind: 'result' as const, text: 'Old answer' },
    { op: 'new', kind: 'result' as const, text: '@Owner', deduplicateRequester: true as const },
    { op: 'prepared', kind: 'result' as const, text: '@Owner Smith done', deduplicateRequester: true as const, postText: '@Owner @Owner Smith done' },
    { op: 'already-prepared', kind: 'result' as const, text: '@Owner done', postText: '@Owner done' },
  ] };
  store.save({ b: pending });
  // Read through a fresh file cache, retaining both old unprepared and new frozen outbox entries.
  chatServerTaskCards('https://chat.example.test', 'bob', () => true).read();
  expect(store.read()).toEqual({ b: pending });
  rmSync(file);
  expect(store.read()).toEqual({});
  store.save({ a: card });
  store.read();
  current = false;
  expect(() => store.read()).toThrow('OWNER_CHANGED');
});

it.each([
  { text: '@Alice done', attempts: 1 },
  { text: '@Alice done', attempts: undefined },
  { text: '＠Alice done', attempts: 1 },
])('reconciles a pre-upgrade result with its old body ($text, attempts=$attempts)', async ({ text, attempts }) => {
  fixture.root = mkdtempSync(path.join(tmpdir(), 'cindy-chat-legacy-results-'));
  const roomId = '10000000-0000-4000-8000-000000000001';
  const botId = '10000000-0000-4000-8000-000000000002';
  const threadRootId = '10000000-0000-4000-8000-000000000003';
  const requesterId = '10000000-0000-4000-8000-000000000004';
  const operationId = 'task-result:card:old';
  const card: ChatLiveTaskCardRecord = { roomId, botId, threadRootId, requesterId,
    taskId: 'task-1', deviceId: null, title: 'Review', requesterName: 'Alice', botName: 'Assistant',
    state: 'idle', revision: 1, createdAt: Date.now(),
    outbox: [{ op: operationId, kind: 'result', text, ...(attempts === undefined ? {} : { attempts }) }],
  };
  const store = () => chatServerTaskCards('https://chat.example.test', 'alice', () => true);
  store().save({ card });
  chatServerTaskCards('https://chat.example.test', 'bob', () => true).read();
  const expected = { operationId, mentions: [requesterId], threadRootId, content: [{ type: 'text', text: `@Alice ${text}` }] };
  // The server has already accepted this operation, but its receipt was lost. Replaying
  // a different body for the same operation would be a final operation conflict.
  const post = vi.fn<GroupTaskCardsDeps['post']>(async (_room, _actor, body) => {
    if (JSON.stringify(body) !== JSON.stringify(expected)) throw new Error('OPERATION_CONFLICT');
    return { id: 'posted' };
  });
  const competingMentionLabels = vi.fn(async () => []);
  const warn = vi.fn();
  const cards = createGroupTaskCards({
    current: () => true, store, deviceId: () => 'desktop', post, competingMentionLabels,
    edit: async () => ({ revision: 2 }), refusal: () => ({ final: true, gone: false }),
    readTask: async () => ({ title: 'Review', state: 'idle' }),
    inputSender: async () => null, storedReply: async () => null,
    labels: () => ({ task: 'Task', untitled: 'Untitled', states: { running: 'Running', waiting: 'Waiting', idle: 'Idle', failed: 'Failed' } }),
    changed() {}, log: { warn },
  });
  await cards.sync();
  expect(post).toHaveBeenCalledExactlyOnceWith(roomId, botId, expected);
  expect(competingMentionLabels).not.toHaveBeenCalled();
  expect(warn).not.toHaveBeenCalled();
  expect(store().read().card.outbox).toEqual([]);
});
