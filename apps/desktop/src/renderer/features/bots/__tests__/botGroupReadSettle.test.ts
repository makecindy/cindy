// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BotGroupChangedPayload, BotGroupDetail, BotGroupMessageView } from '../../../../shared/botGroupChat';
import { beginBotGroupDetailRead, cachedBotGroupDetail } from '../botGroupDetailCache';
import { applyOptimisticBotGroupMainRead, applyOptimisticBotGroupThreadRead, resetBotGroupStoreForTests } from '../botGroupStore';

vi.mock('@/contexts/dataOwnerGeneration', () => ({
  getDataOwnerGeneration: () => ({ dataOwnerId: 'owner', generation: 1 }),
  isDataOwnerGenerationCurrent: () => true,
  isDataOwnerPushCurrent: () => true,
  subscribeDataOwnerGeneration: () => () => {},
}));

const message: BotGroupMessageView = {
  id: 'm1', sequence: 1, kind: 'message', authorKind: 'bot', authorBotId: 'peer', authorName: 'Peer',
  content: 'hello', mentions: { all: false, botIds: [] }, noticeCode: null, planId: null, files: [], createdAt: 1,
  attachments: [{ id: 'a', name: 'file', category: 'file', mimeType: 'text/plain', size: 1, url: null, path: null }],
};

const detail = (readSequence?: string): BotGroupDetail => ({
  id: 'g1', name: 'Group', replyMode: 'all', speakingMode: 'auto', members: [], organizerBotId: null, projectDir: null,
  lastMessage: null, speakingBotIds: [], planningBotId: null, openPlan: null, createdAt: 1, updatedAt: 1,
  messages: [message], hasMoreBefore: false, round: { status: 'idle', speakers: [], canContinue: false }, plans: [],
  threads: [{ rootId: 't', rootAuthorName: 'Peer', rootAuthorBotId: null, rootText: 'Topic', replyCount: 2,
    unread: { count: 2, mentioned: true }, following: false, lastReply: null }],
  ...(readSequence === undefined ? {} : { readSequence }),
});

let push: (payload: BotGroupChangedPayload) => void = () => {};

const load = (readSequence?: string) =>
  beginBotGroupDetailRead({ dataOwnerId: 'owner', generation: 1 }, 'g1', false)(detail(readSequence));
const read = (sequence: string) => applyOptimisticBotGroupMainRead('g1', sequence);
const cached = () => cachedBotGroupDetail('g1', false);
const shown = () => cached()?.readSequence;

beforeEach(() => {
  resetBotGroupStoreForTests();
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { maker: { onBotGroupChanged: (listener: typeof push) => { push = listener; return () => {}; } } },
  });
});

afterEach(() => resetBotGroupStoreForTests());

describe('optimistic group main read settlement', () => {
  it.each([
    ['lower accepted first', (higher: (ok: boolean) => void, lower: (ok: boolean) => void) => { lower(true); higher(false); }],
    ['higher rejected first', (higher: (ok: boolean) => void, lower: (ok: boolean) => void) => { higher(false); lower(true); }],
  ])('keeps the accepted lower read when %s', (_label, settle) => {
    load('5');
    const higher = read('10');
    const lower = read('8');
    settle(higher, lower);
    expect(shown()).toBe('8');
  });

  it('keeps the accepted higher read when the lower one is rejected', () => {
    load('5');
    const higher = read('10');
    const lower = read('8');
    higher(true);
    lower(false);
    expect(shown()).toBe('10');
  });

  it.each([
    ['8', '10', '7'],
    ['10', '8', '7'],
    ['7', '8', '10'],
  ])('returns to the loaded read after reads %s, %s and %s are all rejected', (...sequences) => {
    load('5');
    const settles = sequences.map(read);
    for (const settle of settles) settle(false);
    expect(shown()).toBe('5');
  });

  it('keeps a still pending read until it is rejected too', () => {
    load('5');
    const first = read('8');
    const second = read('10');
    first(false);
    expect(shown()).toBe('10');
    second(false);
    expect(shown()).toBe('5');
  });

  it('restores an absent read position as absent', () => {
    load();
    const first = read('8');
    const second = read('10');
    first(false);
    second(false);
    expect(shown()).toBeUndefined();
  });

  it('starts from the confirmed read once earlier requests have settled', () => {
    load('5');
    const first = read('8');
    first(true);
    const second = read('10');
    first(false);
    expect(shown()).toBe('10');
    second(false);
    second(true);
    expect(shown()).toBe('8');
  });

  it('rolls back the read without dropping a later attachment update', () => {
    load('5');
    const settle = read('10');
    push({ groupId: 'g1', change: 'attachments', attachments: [{ ...message.attachments[0]!, url: 'synthetic:ready' }] });
    settle(false);
    expect(shown()).toBe('5');
    expect(cached()?.messages[0]?.attachments[0]?.url).toBe('synthetic:ready');
  });

  it('rolls back the read without restoring an acknowledged thread', () => {
    load('5');
    const settle = read('10');
    applyOptimisticBotGroupThreadRead('g1', 't');
    settle(false);
    expect(shown()).toBe('5');
    expect(cached()?.threads?.[0]?.unread).toEqual({ count: 0, mentioned: false });
  });

  it.each(['3', '10'])('leaves a fresh server read of %s untouched by older requests', fresh => {
    load('5');
    const accepted = read('8');
    const rejected = read('10');
    load(fresh);
    rejected(false);
    accepted(true);
    expect(shown()).toBe(fresh);
  });

  it('does not let older requests rebuild a fresh server read after a new request', () => {
    load('5');
    const older = read('10');
    load('3');
    const newer = read('4');
    older(true);
    newer(false);
    expect(shown()).toBe('3');
  });

  it('does not revive a detail removed by a change push', () => {
    load('5');
    const settle = read('10');
    push({ groupId: 'g1', change: 'list' });
    settle(false);
    expect(cached()).toBeUndefined();
  });

  it('keeps warm detail on generic message or updated pushes and drops on deletion or revision mismatch', () => {
    load('5');
    push({ groupId: 'g1', change: 'messages' });
    expect(cached()?.id).toBe('g1');
    push({ groupId: 'g1', change: 'updated' });
    expect(cached()?.id).toBe('g1');
    push({ groupId: 'g1', change: 'messages', historyRevision: 'rev-next' });
    expect(cached()).toBeUndefined();
    load('5');
    push({ groupId: 'g1', change: 'deleted' });
    expect(cached()).toBeUndefined();
  });
});
