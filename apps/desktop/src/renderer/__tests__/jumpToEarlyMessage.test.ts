import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Message } from '@/lib/ccAgent.types';
import { __testing as dataOwnerTesting, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

const rows: Message[] = [];
const window_ = (clientIdOrId: string, radius = 0, byId = false) => {
  const index = rows.findIndex((row) => (byId ? row.id : row.clientId) === clientIdOrId);
  return index < 0 ? [] : rows.slice(Math.max(0, index - radius), index + radius + 1);
};

vi.mock('@/lib/messageService', () => ({
  list: vi.fn(async () => []),
  around: vi.fn(async (_sessionId: string, messageId: string, opts?: { radius?: number }) => window_(messageId, opts?.radius, true)),
  aroundClientId: vi.fn(async (_sessionId: string, clientId: string, opts?: { radius?: number }) => window_(clientId, opts?.radius)),
  create: vi.fn(async () => ({}) as unknown),
  updateContent: vi.fn(async () => ({}) as unknown),
}));
vi.mock('@/lib/sessionService', () => ({
  get: vi.fn(async () => { throw new Error('[NOT_FOUND] Session 不存在'); }),
  update: vi.fn(async () => ({})),
  touchUserSend: vi.fn(async () => ({})),
}));
vi.mock('@/lib/userPromptStore', () => ({ getUserPrompt: () => '', getUserPromptRevision: () => undefined }));
vi.mock('@/lib/imageRef', () => ({
  parseUserContent: vi.fn((c: string) => ({ text: c, images: [], files: [] })),
  stringifyUserContent: vi.fn((text: string) => text),
}));
vi.mock('@/lib/composerDraftStore', () => ({
  saveDraft: vi.fn(),
  setRemoteOptimisticAttachmentUrls: vi.fn(),
  plainTextToTiptapDoc: (s: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: s }] }] }),
}));

import { makerChatStore, getRemoteHistoryView } from '@/lib/makerChatStore';
import { historyViewLeaves, projectHistoryView } from '@cindy/maker-shared/message-window';

const SID = 'jump-early';
let firstPage: PromiseWithResolvers<void> | null = null;

function page(before?: string) {
  const end = before ? rows.findIndex((row) => row.id === before) : rows.length;
  const slice = rows.slice(Math.max(0, end - 20), end);
  return { version: 1, items: projectHistoryView(slice, false), hasMore: end - 20 > 0, nextCursor: slice[0]?.id ?? null };
}

function installElectronApi(): void {
  const fanOut = () => () => () => {};
  (globalThis as { window?: unknown }).window = {
    electronAPI: {
      maker: {
        onEvent: fanOut(), onSessionBackgroundActivityChanged: fanOut(), onStatusChanged: fanOut(), onInputProjection: fanOut(),
        onInteractionRequest: fanOut(), onInteractionDismissed: fanOut(),
        getPendingInteractions: vi.fn(async () => []),
        input: { getProjection: vi.fn(async () => Promise.reject(new Error('n/a in test'))) },
      },
      localDb: {
        sessionsPush: { onPatched: fanOut() },
        messages: {
          onCreated: fanOut(),
          historyView: vi.fn(async (_sessionId: string, opts?: { before?: string }) => {
            if (!opts?.before && firstPage) await firstPage.promise;
            return page(opts?.before);
          }),
          workDetails: vi.fn(async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null })),
        },
      },
      onUsageMessageTurnCost: fanOut(),
      deviceLink: { invoke: vi.fn(async () => null), onRemotePush: fanOut(), onStatusChanged: fanOut(), onPresenceChanged: fanOut() },
    },
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const inView = (clientId: string) => historyViewLeaves(getRemoteHistoryView(SID)!.getSnapshot().items)
  .some((item) => item.type === 'messages' && item.messages.some((row) => row.clientId === clientId));

describe('jumping to an early message of a long local task right after it opens', () => {
  beforeEach(() => {
    dataOwnerTesting.reset();
    setDataOwnerGeneration('test-owner', 0);
    rows.splice(0, rows.length, ...Array.from({ length: 300 }, (_, i) => ({
      id: `db-${i}`, clientId: `m${i}`, sessionId: SID, role: i % 2 ? 'assistant' : 'user', content: `message ${i}`,
      toolUseId: null, agentMeta: null, createdAt: new Date(Date.UTC(2026, 11, 1, 0, 0, i)).toISOString(),
    }) as Message));
    firstPage = Promise.withResolvers<void>();
    installElectronApi();
    makerChatStore.initGlobalListeners();
    makerChatStore.enterView(SID);
    makerChatStore.ensureInitialMessages(SID);
  });

  afterEach(() => {
    makerChatStore.purgeSession(SID);
    makerChatStore.__teardownGlobalListeners();
    delete (globalThis as { window?: unknown }).window;
    vi.clearAllMocks();
    dataOwnerTesting.reset();
  });

  it.each([
    ['clientId', () => makerChatStore.loadAroundMessageClientId(SID, 'm3', { radius: 60 })],
    ['message id', () => makerChatStore.loadAroundMessage(SID, 'db-3', { radius: 60 })],
  ])('waits for the first history page and locates the target by %s in the drawn history', async (_kind, jump) => {
    await flush();
    expect(getRemoteHistoryView(SID)?.getSnapshot().ready).toBe(false);
    const found = jump();
    await flush();
    firstPage!.resolve();
    expect((await found)?.clientId).toBe('m3');
    expect(inView('m3')).toBe(true);
  });

  it('returns nothing for a message that is not in the task, so the caller can tell the user', async () => {
    firstPage!.resolve();
    await flush(); await flush();
    expect(await makerChatStore.loadAroundMessageClientId(SID, 'missing', { radius: 60 })).toBeNull();
  });
});
