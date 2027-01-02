import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { compactAcpToolInput, describeToolUse } from '@cindy/maker-shared/tool-use-descriptor';
import { summarizeWorkPhase } from '@cindy/maker-shared/work-activity-projection';
import { extractDisplayParam } from '@/lib/agent-actions/actionPresentation';
import { collectLastTurnPaths } from '@/features/right-sidebar/lib/lastTurnChangedFiles';
import { collectGeneratedFiles } from '@/lib/generatedFiles';
import type { Message } from '@/lib/ccAgent.types';

vi.mock('@/lib/messageService', () => ({
  list: vi.fn(async () => []),
  around: vi.fn(async () => []),
  aroundClientId: vi.fn(async () => []),
  create: vi.fn(async () => ({}) as unknown),
  updateContent: vi.fn(async () => ({}) as unknown),
}));

vi.mock('@/lib/sessionService', () => ({
  get: vi.fn(async () => ({
    agentKind: 'cc',
    remoteHostId: null,
    sdkSessionId: null,
    fastMode: false,
    contextTokens: 0,
    contextWindow: 0,
    totalCostUsd: 0,
  })),
  update: vi.fn(async () => ({})),
  touchUserSend: vi.fn(async () => ({})),
}));

vi.mock('@/lib/sessionsBus', () => ({
  emitPatch: vi.fn(),
}));

vi.mock('@/lib/userPromptStore', () => ({
  getUserPrompt: () => '',
}));

vi.mock('@/lib/imageRef', () => ({
  parseUserContent: vi.fn((c: string) => ({ text: c, images: [], files: [] })),
  stringifyUserContent: vi.fn((text: string) => text),
}));

vi.mock('@/lib/composerDraftStore', () => ({
  saveDraft: vi.fn(),
  setRemoteOptimisticAttachmentUrls: vi.fn(),
  plainTextToTiptapDoc: (s: string) => ({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: s }] }],
  }),
}));

import { getRemoteHistoryView, invalidateLiveIngressForDataOwnerBoundary, makerChatStore } from '@/lib/makerChatStore';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import * as messageService from '@/lib/messageService';
import * as sessionService from '@/lib/sessionService';
import {
  markSessionAutomaticHistoryLoadCompleted,
  restoreSessionAutomaticHistoryLoadAttempts,
  saveSessionScroll,
  clearSessionScroll,
  sessionScrollKey,
  updateRenderWindowFloor,
  clearRenderWindowFloor,
  readSessionScroll,
} from '@/lib/sessionScrollStore';

const BASE_TIME = new Date('2026-05-20T00:00:00.000Z');

let disposers: Array<() => void> = [];
let sessionIds: string[] = [];

function sid(label: string): string {
  const value = `${label}-${Math.random().toString(36).slice(2, 8)}`;
  sessionIds.push(value);
  return value;
}

function enter(sessionId: string): () => void {
  const dispose = makerChatStore.enterView(sessionId);
  disposers.push(dispose);
  return dispose;
}

function addMessage(sessionId: string): void {
  makerChatStore.insertSystemCard(sessionId, 'status', { label: sessionId });
}

async function flushPromises(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

function dbMessage(
  sessionId: string,
  id: string,
  content: string,
  createdAt: string,
  clientId = `client-${id}`,
): Message {
  return {
    id,
    clientId,
    sessionId,
    role: 'assistant',
    content,
    toolUseId: null,
    agentMeta: null,
    createdAt,
  };
}

function dbToolUseMessage(
  sessionId: string,
  id: string,
  toolName: string,
  input: unknown,
  createdAt: string,
): Message {
  const toolUseId = `tool-${id}`;
  return {
    id,
    clientId: `client-${id}`,
    sessionId,
    role: 'tool_use',
    content: { toolName, input, toolUseId },
    toolUseId,
    agentMeta: null,
    createdAt,
  } as unknown as Message;
}

function dbToolResultMessage(
  sessionId: string,
  id: string,
  toolUseId: string,
  content: string,
  createdAt: string,
): Message {
  return {
    id,
    clientId: `client-${id}`,
    sessionId,
    role: 'tool_result',
    content,
    toolUseId,
    agentMeta: null,
    createdAt,
  } as unknown as Message;
}

function thinkingDbMessage(
  sessionId: string,
  id: string,
  text: string,
  createdAt: string,
  durationMs: number,
  opts: { finishedAt?: number } = {},
): Message {
  return {
    id,
    clientId: `client-${id}`,
    sessionId,
    role: 'thinking',
    content: { kind: 'thinking', text, durationMs, isRedacted: false, ...opts },
    toolUseId: null,
    agentMeta: null,
    createdAt,
  };
}

describe('makerChatStore active view tracking', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);
    vi.mocked(messageService.list).mockReset();
    vi.mocked(messageService.list).mockResolvedValue([]);
    vi.mocked(messageService.around).mockReset();
    vi.mocked(messageService.around).mockResolvedValue([]);
    vi.mocked(messageService.aroundClientId).mockReset();
    vi.mocked(messageService.aroundClientId).mockResolvedValue([]);
    disposers = [];
    sessionIds = [];
  });

  afterEach(() => {
    for (const dispose of [...disposers].reverse()) dispose();
    for (const sessionId of sessionIds) {
      makerChatStore.purgeSession(sessionId);
      clearSessionScroll(sessionId);
    }
    remoteProjectsStore.clear();
    makerChatStore.__teardownGlobalListeners();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  async function readingWindow(label: string, count = 350, contentSize = 1) {
    const id = sid(label);
    const leave = enter(id);
    vi.mocked(messageService.list).mockResolvedValueOnce(Array.from({ length: count }, (_, i) =>
      dbMessage(id, `${i}`, 'x'.repeat(contentSize), new Date(BASE_TIME.getTime() + i * 1000).toISOString()),
    ));
    makerChatStore.ensureInitialMessages(id);
    await flushPromises();
    saveSessionScroll(id, { windowAnchorKey: null, viewportTopKey: 'msg-client-0',
      messageClientId: 'client-0', offset: 0, isNearBottom: false });
    return { id, leave, messages: makerChatStore.getSnapshot(id).messages };
  }

  it('keeps a bounded old reading window on a hot return without another history read', async () => {
    const view = await readingWindow('reading');
    view.leave();
    expect(makerChatStore.getSnapshot(view.id).messages).toBe(view.messages);
    enter(view.id);
    makerChatStore.ensureInitialMessages(view.id);
    await flushPromises();
    expect(makerChatStore.getSnapshot(view.id).messages).toBe(view.messages);
    expect(messageService.list).toHaveBeenCalledTimes(1);
  });

  it('cannot resurrect a retained reading window after purge and same-id reopen', async () => {
    const view = await readingWindow('purged-reading');
    view.leave();
    makerChatStore.purgeSession(view.id);
    vi.mocked(messageService.list).mockResolvedValueOnce([
      dbMessage(view.id, 'fresh', 'new history', BASE_TIME.toISOString()),
    ]);
    enter(view.id);
    makerChatStore.ensureInitialMessages(view.id);
    await flushPromises();
    expect(makerChatStore.getSnapshot(view.id).messages.map((message) => message.clientId))
      .toEqual(['client-fresh']);
  });

  it('trims the displaced third reading window immediately and respects final-view ownership', async () => {
    const a = await readingWindow('reading-a');
    const extra = enter(a.id);
    a.leave();
    expect(makerChatStore.getSnapshot(a.id).messages).toBe(a.messages);
    extra();
    const b = await readingWindow('reading-b'); b.leave();
    const c = await readingWindow('reading-c'); c.leave();
    expect(makerChatStore.getSnapshot(a.id).messages).toHaveLength(200);
    expect(makerChatStore.getSnapshot(b.id).messages).toBe(b.messages);
    expect(makerChatStore.getSnapshot(c.id).messages).toBe(c.messages);
  });

  it('does not reserve tail views, oversized row counts or oversized text windows', async () => {
    const tail = await readingWindow('tail');
    saveSessionScroll(tail.id, { windowAnchorKey: null, viewportTopKey: 'msg-client-0', offset: 0, isNearBottom: true });
    tail.leave();
    expect(makerChatStore.getSnapshot(tail.id).messages).toHaveLength(200);
    const many = await readingWindow('many', 1001); many.leave();
    expect(makerChatStore.getSnapshot(many.id).messages).toHaveLength(200);
    const large = await readingWindow('large', 350, 100_000); large.leave();
    expect(makerChatStore.getSnapshot(large.id).messages).toHaveLength(200);
  });

  it('restores the team card when older history reaches its original position after trimming', async () => {
    const id = sid('team-card-paging');
    const leave = enter(id);
    const createdAt = new Date(BASE_TIME.getTime() + 65_500).toISOString();
    const clientId = makerChatStore.insertSystemCard(id, 'orca-team-enable', { runId: 'run' }, {
      clientId: 'team-card', createdAt,
    });
    vi.mocked(messageService.list).mockResolvedValueOnce(Array.from({ length: 350 }, (_, index) =>
      dbMessage(id, String(index), 'history', new Date(BASE_TIME.getTime() + index * 1000).toISOString()),
    ));
    makerChatStore.ensureInitialMessages(id);
    await flushPromises();
    expect(makerChatStore.getSnapshot(id).messages.some(message => message.clientId === clientId)).toBe(true);
    saveSessionScroll(id, { windowAnchorKey: null, viewportTopKey: 'msg-client-349', offset: 0, isNearBottom: true });
    leave();
    const trimmed = makerChatStore.getSnapshot(id).messages;
    expect(trimmed.some(message => message.clientId === clientId)).toBe(false);

    enter(id);
    vi.mocked(messageService.list).mockResolvedValueOnce(Array.from({ length: 50 }, (_, index) => {
      const position = 149 - index;
      return dbMessage(id, String(position), 'newer history', new Date(BASE_TIME.getTime() + position * 1000).toISOString());
    }));
    expect(await makerChatStore.loadOlderMessages(id, false, 1)).toBe(true);
    expect(makerChatStore.getSnapshot(id).messages.some(message => message.clientId === clientId)).toBe(false);
    expect(messageService.list).toHaveBeenLastCalledWith(id, { limit: 50, beforeTs: Date.parse(trimmed[0].createdAt!) });

    vi.mocked(messageService.list).mockResolvedValueOnce([
      dbMessage(id, '66', 'after the card', new Date(BASE_TIME.getTime() + 66_000).toISOString()),
      dbMessage(id, '65', 'before the card', new Date(BASE_TIME.getTime() + 65_000).toISOString()),
    ]);
    expect(await makerChatStore.loadOlderMessages(id, false, 1)).toBe(true);
    const ids = makerChatStore.getSnapshot(id).messages.map(message => message.clientId);
    expect(ids.slice(0, 3)).toEqual(['client-65', clientId, 'client-66']);
    expect(messageService.list).toHaveBeenLastCalledWith(id, { limit: 50, before: '100' });
  });

  it('restores the team card when a background Lead is opened after the unopened history cap', async () => {
    const id = sid('team-card-background');
    const createdAt = new Date(BASE_TIME.getTime() + 500).toISOString();
    const clientId = makerChatStore.insertSystemCard(id, 'orca-team-enable', { runId: 'run' }, {
      clientId: 'team-card', createdAt,
    });
    for (let index = 1; index <= 11; index += 1) {
      vi.setSystemTime(new Date(BASE_TIME.getTime() + index * 1000));
      addMessage(id);
    }
    enter(sid('other-task'));
    vi.advanceTimersByTime(30_000);
    expect(makerChatStore.getSnapshot(id).messages.some(message => message.clientId === clientId)).toBe(false);

    vi.mocked(messageService.list).mockResolvedValueOnce([
      dbMessage(id, 'newer', 'after the card', new Date(BASE_TIME.getTime() + 1000).toISOString()),
      dbMessage(id, 'older', 'before the card', BASE_TIME.toISOString()),
    ]);
    enter(id);
    makerChatStore.ensureInitialMessages(id);
    await flushPromises();
    expect(makerChatStore.getSnapshot(id).messages.slice(0, 3).map(message => message.clientId))
      .toEqual(['client-older', clientId, 'client-newer']);
  });

  it('keeps the team card out of a rebuilt latest page until paging loads its history', async () => {
    const id = sid('team-card-rebuilt');
    const moment = (second: number) => new Date(BASE_TIME.getTime() + second * 1000).toISOString();
    makerChatStore.insertSystemCard(id, 'orca-team-enable', { runId: 'run' }, { clientId: 'old-team', createdAt: moment(65.5) });
    for (let index = 0; index < 24; index += 1) addMessage(sid('other-task'));

    vi.mocked(messageService.list).mockResolvedValueOnce(Array.from({ length: 50 }, (_, index) =>
      dbMessage(id, String(349 - index), 'latest page', moment(349 - index)),
    ));
    enter(id);
    makerChatStore.ensureInitialMessages(id);
    await flushPromises();
    expect(makerChatStore.getSnapshot(id).hasMoreMessages).toBe(true);
    expect(makerChatStore.getSnapshot(id).messages.some(row => row.clientId === 'old-team')).toBe(false);

    vi.mocked(messageService.list).mockResolvedValueOnce([
      dbMessage(id, '66', 'after creation', moment(66)),
      dbMessage(id, '65', 'before creation', moment(65)),
    ]);
    await makerChatStore.loadOlderMessages(id, false, 1);
    expect(makerChatStore.getSnapshot(id).messages.slice(0, 3).map(row => row.clientId))
      .toEqual(['client-65', 'old-team', 'client-66']);
  });

  it('restores a team card in the search result window while keeping cards in the unloaded gap hidden', async () => {
    const id = sid('team-card-search');
    const moment = (second: number) => new Date(BASE_TIME.getTime() + second * 1000).toISOString();
    makerChatStore.insertSystemCard(id, 'orca-team-enable', { runId: 'found' }, { clientId: 'found-team', createdAt: moment(65.5) });
    makerChatStore.insertSystemCard(id, 'orca-team-enable', { runId: 'gap' }, { clientId: 'gap-team', createdAt: moment(120) });
    const leave = enter(id);
    vi.mocked(messageService.list).mockResolvedValueOnce(Array.from({ length: 350 }, (_, index) =>
      dbMessage(id, String(349 - index), 'history', moment(349 - index)),
    ));
    makerChatStore.ensureInitialMessages(id);
    await flushPromises();
    saveSessionScroll(id, { windowAnchorKey: null, viewportTopKey: 'msg-client-349', offset: 0, isNearBottom: true });
    leave();
    expect(makerChatStore.getSnapshot(id).messages.some(row => row.systemCardType === 'orca-team-enable')).toBe(false);

    enter(id);
    const around = [
      dbMessage(id, '65', 'search result', moment(65)),
      dbMessage(id, '66', 'after creation', moment(66)),
    ];
    vi.mocked(messageService.aroundClientId).mockResolvedValue(around);
    expect((await makerChatStore.loadAroundMessageClientId(id, 'client-65'))?.clientId).toBe('client-65');
    await makerChatStore.loadAroundMessageClientId(id, 'client-65');
    const ids = makerChatStore.getSnapshot(id).messages.map(row => row.clientId);
    expect(ids.slice(0, 3)).toEqual(['client-65', 'found-team', 'client-66']);
    expect(ids.filter(clientId => clientId === 'found-team')).toHaveLength(1);
    expect(ids).not.toContain('gap-team');
  });

  it('restores a team card older than the first saved message after searching to the beginning', async () => {
    const id = sid('team-card-before-first');
    const moment = (second: number) => new Date(BASE_TIME.getTime() + second * 1000).toISOString();
    const rows = Array.from({ length: 123 }, (_, index) => dbMessage(id, String(index), 'history', moment(index)));
    makerChatStore.insertSystemCard(id, 'orca-team-enable', { runId: 'run' }, {
      clientId: 'before-first', createdAt: moment(-0.5),
    });
    for (let index = 0; index < 24; index += 1) addMessage(sid('other-task'));

    vi.mocked(messageService.list).mockResolvedValueOnce(rows.slice(73).reverse());
    enter(id);
    makerChatStore.ensureInitialMessages(id);
    await flushPromises();
    expect(makerChatStore.getSnapshot(id).hasMoreMessages).toBe(true);
    expect(makerChatStore.getSnapshot(id).messages.some(row => row.clientId === 'before-first')).toBe(false);

    vi.mocked(messageService.aroundClientId).mockResolvedValueOnce(rows.slice(0, 2));
    vi.mocked(messageService.list).mockResolvedValueOnce(rows.slice(0, 73).reverse());
    expect((await makerChatStore.loadAroundMessageClientId(id, 'client-0'))?.clientId).toBe('client-0');
    const snapshot = makerChatStore.getSnapshot(id);
    expect(snapshot.hasMoreMessages).toBe(false);
    expect(snapshot.messages.slice(0, 3).map(row => row.clientId)).toEqual(['before-first', 'client-0', 'client-1']);
    expect(snapshot.messages.at(-1)?.clientId).toBe('client-122');
  });

  it('bounds the combined text budget and keeps retained histories past five minutes', async () => {
    const a = await readingWindow('budget-a', 350, 50_000); a.leave();
    const b = await readingWindow('budget-b', 350, 50_000); b.leave();
    expect(makerChatStore.getSnapshot(a.id).messages).toHaveLength(200);
    expect(makerChatStore.getSnapshot(b.id).messages).toBe(b.messages);
    vi.advanceTimersByTime(10 * 60_000);
    expect(makerChatStore.getSnapshot(b.id).messages).toBe(b.messages);
  });

  it('trims a continuously mounted near-bottom view above its render-window floor on the maintenance tick', async () => {
    const view = await readingWindow('mounted-tail');
    saveSessionScroll(view.id, { windowAnchorKey: null, viewportTopKey: 'msg-client-149',
      messageClientId: 'client-149', offset: 0, isNearBottom: true, windowFloorClientId: 'client-149' });
    vi.advanceTimersByTime(31_000);
    const messages = makerChatStore.getSnapshot(view.id).messages;
    expect(messages).toHaveLength(201);
    expect(messages[0]?.clientId).toBe('client-149');
    view.leave();
  });

  it('keeps a mounted near-bottom view untrimmed when the snapshot has no render-window floor', async () => {
    const view = await readingWindow('mounted-no-floor');
    saveSessionScroll(view.id, { windowAnchorKey: null, viewportTopKey: 'msg-client-0',
      messageClientId: 'client-0', offset: 0, isNearBottom: true });
    vi.advanceTimersByTime(31_000);
    expect(makerChatStore.getSnapshot(view.id).messages).toHaveLength(350);
    view.leave();
  });

  it('trims a continuously mounted auto-following view via the window-advance floor sync', async () => {
    const view = await readingWindow('mounted-autofollow');
    clearSessionScroll(view.id);
    updateRenderWindowFloor(view.id, 'client-149');
    vi.advanceTimersByTime(31_000);
    const messages = makerChatStore.getSnapshot(view.id).messages;
    expect(messages).toHaveLength(201);
    expect(messages[0]?.clientId).toBe('client-149');
    view.leave();
  });

  it('window-advance floor sync merges without clobbering a reading position', async () => {
    const view = await readingWindow('floor-merge');
    saveSessionScroll(view.id, { windowAnchorKey: 'msg-client-10', viewportTopKey: 'msg-client-10',
      messageClientId: 'client-10', offset: 4, isNearBottom: false });
    updateRenderWindowFloor(view.id, 'client-149');
    const snapshot = readSessionScroll(view.id);
    expect(snapshot?.windowFloorClientId).toBe('client-149');
    expect(snapshot?.isNearBottom).toBe(false);
    expect(snapshot?.viewportTopKey).toBe('msg-client-10');
    view.leave();
  });

  it('keeps a mounted scrolled-up reading view untrimmed on the maintenance tick', async () => {
    const view = await readingWindow('mounted-reading');
    vi.advanceTimersByTime(31_000);
    expect(makerChatStore.getSnapshot(view.id).messages).toHaveLength(350);
    view.leave();
  });

  it('trims a stale scrolled-up mounted view whose render-window floor is back at the tail', async () => {
    const view = await readingWindow('stale-false-tail');
    updateRenderWindowFloor(view.id, 'client-149');
    vi.advanceTimersByTime(31_000);
    const messages = makerChatStore.getSnapshot(view.id).messages;
    expect(messages).toHaveLength(201);
    expect(messages[0]?.clientId).toBe('client-149');
    view.leave();
  });

  it('keeps a deep reading view with its floor beyond the warm-reading bound exempt', async () => {
    const view = await readingWindow('deep-reading', 1500);
    saveSessionScroll(view.id, { windowAnchorKey: null, viewportTopKey: 'msg-client-10',
      messageClientId: 'client-10', offset: 0, isNearBottom: false, windowFloorClientId: 'client-10' });
    vi.advanceTimersByTime(31_000);
    expect(makerChatStore.getSnapshot(view.id).messages).toHaveLength(1500);
    view.leave();
  });

  it('keeps a dual-mounted session exempt while one view still reads deep history', async () => {
    const view = await readingWindow('dual-reading', 1500);
    saveSessionScroll(view.id, { windowAnchorKey: null, viewportTopKey: 'msg-client-10',
      messageClientId: 'client-10', offset: 0, isNearBottom: false });
    updateRenderWindowFloor(view.id, 'client-10', 'view-reader');
    updateRenderWindowFloor(view.id, 'client-1400', 'view-follower');
    vi.advanceTimersByTime(31_000);
    expect(makerChatStore.getSnapshot(view.id).messages).toHaveLength(1500);
    view.leave();
  });

  it('trims a dual-mounted session to the oldest of the tail-side view floors', async () => {
    const view = await readingWindow('dual-tail');
    saveSessionScroll(view.id, { windowAnchorKey: null, viewportTopKey: 'msg-client-10',
      messageClientId: 'client-10', offset: 0, isNearBottom: false });
    updateRenderWindowFloor(view.id, 'client-149', 'view-a');
    updateRenderWindowFloor(view.id, 'client-155', 'view-b');
    vi.advanceTimersByTime(31_000);
    const messages = makerChatStore.getSnapshot(view.id).messages;
    expect(messages).toHaveLength(201);
    expect(messages[0]?.clientId).toBe('client-149');
    view.leave();
  });

  it('preserves per-view floors when a mounted view saves a plain scroll snapshot', async () => {
    const view = await readingWindow('dual-save', 1500);
    updateRenderWindowFloor(view.id, 'client-10', 'view-reader');
    saveSessionScroll(view.id, { windowAnchorKey: null, viewportTopKey: 'msg-client-10',
      messageClientId: 'client-10', offset: 0, isNearBottom: false });
    updateRenderWindowFloor(view.id, 'client-1400', 'view-follower');
    vi.advanceTimersByTime(31_000);
    expect(makerChatStore.getSnapshot(view.id).messages).toHaveLength(1500);
    view.leave();
  });

  it('bounds a busy session above its in-flight turn floor on the maintenance tick', async () => {
    const busyId = sid('busy-worker');
    const leaveBusy = enter(busyId);
    const at = (i: number) => new Date(BASE_TIME.getTime() + i * 1000).toISOString();
    vi.mocked(messageService.list).mockResolvedValueOnce([
      ...Array.from({ length: 300 }, (_, i) => dbMessage(busyId, `old-${i}`, 'x', at(i))),
      { ...dbMessage(busyId, 'trigger', 'dispatch', at(300)), role: 'user' },
      ...Array.from({ length: 100 }, (_, i) => dbMessage(busyId, `run-a-${i}`, 'y', at(401 + i))),
      { ...dbMessage(busyId, 'steer', '插话', at(501)), role: 'user', agentMeta: { delivery: 'steer' } },
      ...Array.from({ length: 100 }, (_, i) => dbMessage(busyId, `run-b-${i}`, 'y', at(601 + i))),
    ]);
    makerChatStore.ensureInitialMessages(busyId);
    await flushPromises();
    saveSessionScroll(busyId, { windowAnchorKey: null, viewportTopKey: 'msg-client-0', offset: 0, isNearBottom: true });
    makerChatStore.__activeViewTest.setStreamingForTest(busyId, true);
    leaveBusy();
    vi.advanceTimersByTime(31_000);
    const busyMessages = makerChatStore.getSnapshot(busyId).messages;
    expect(busyMessages).toHaveLength(202);
    expect(busyMessages[0]?.clientId).toBe('client-trigger');
    expect(busyMessages.some((m) => m.clientId === 'client-steer')).toBe(true);

    const noUser = await readingWindow('busy-no-user');
    saveSessionScroll(noUser.id, { windowAnchorKey: null, viewportTopKey: 'msg-client-0', offset: 0, isNearBottom: true });
    makerChatStore.__activeViewTest.setStreamingForTest(noUser.id, true);
    noUser.leave();
    vi.advanceTimersByTime(31_000);
    expect(makerChatStore.getSnapshot(noUser.id).messages).toHaveLength(350);
  });

  it('enterView marks a session active and clears lastViewedAt', () => {
    const sessionId = sid('enter');
    const dispose = enter(sessionId);
    dispose();
    vi.setSystemTime(new Date(BASE_TIME.getTime() + 1_000));
    const disposeAgain = enter(sessionId);

    expect(makerChatStore.__activeViewTest.getActiveSessionIds()).toContain(sessionId);
    expect(makerChatStore.__activeViewTest.getLastViewedAt(sessionId)).toBeUndefined();

    disposeAgain();
  });

  it('leaveView removes a session and records lastViewedAt', () => {
    const sessionId = sid('leave');
    const dispose = enter(sessionId);

    vi.setSystemTime(new Date(BASE_TIME.getTime() + 2_000));
    dispose();

    expect(makerChatStore.__activeViewTest.getActiveSessionIds()).not.toContain(sessionId);
    expect(makerChatStore.__activeViewTest.getLastViewedAt(sessionId)).toBe(BASE_TIME.getTime() + 2_000);
  });

  it('keeps two simultaneously mounted Orca panes out of soft eviction', () => {
    const leadId = sid('lead');
    const workerId = sid('worker');
    const disposeLead = enter(leadId);
    const disposeWorker = enter(workerId);
    addMessage(leadId);
    addMessage(workerId);

    vi.advanceTimersByTime(90_000);

    expect(makerChatStore.getSnapshot(leadId).messages).toHaveLength(1);
    expect(makerChatStore.getSnapshot(workerId).messages).toHaveLength(1);

    disposeWorker();
    disposeLead();
  });

  it('never hard-evicts an active-view session even when it is the LRU-oldest', () => {
    const keepId = sid('keep-active');
    addMessage(keepId);
    enter(keepId);

    const otherIds: string[] = [];
    for (let i = 0; i < 25; i++) {
      const id = sid(`idle-${i}`);
      otherIds.push(id);
      addMessage(id);
    }

    expect(makerChatStore.getSnapshot(keepId).messages).toHaveLength(1);
    expect(makerChatStore.getSnapshot(otherIds[0]).messages).toHaveLength(0);
  });

  it.each([0, 9_000])('keeps read-projected windows replaceable unless history has %s used tokens', async (contextTokens) => {
    const sessionId = sid('projected-context');
    vi.mocked(sessionService.get).mockResolvedValueOnce({
      agentKind: 'cc', remoteHostId: null, sdkSessionId: null, fastMode: false,
      contextTokens, contextWindow: 272_000, totalCostUsd: 0,
    } as Awaited<ReturnType<typeof sessionService.get>>);
    makerChatStore.ensureInitialMessages(sessionId);
    await flushPromises();
    expect(makerChatStore.getSnapshot(sessionId).agentStatus.contextWindow).toBe(272_000);
    makerChatStore.setContextWindow(sessionId, 1_000_000);
    expect(makerChatStore.getSnapshot(sessionId).agentStatus.contextWindow)
      .toBe(contextTokens > 0 ? 272_000 : 1_000_000);
  });

  it('initial history load backfills to the latest plan boundary', async () => {
    const sessionId = sid('initial-plan-backfill');
    const latestPage = Array.from({ length: 49 }, (_, i) =>
      dbMessage(
        sessionId,
        `latest-${String(i).padStart(2, '0')}`,
        `latest message ${i}`,
        new Date(BASE_TIME.getTime() + (60 + i) * 1000).toISOString(),
      ),
    );
    const latestPlan = dbToolUseMessage(
      sessionId,
      'latest-plan',
      'TaskUpdate',
      { taskId: 'abc', status: 'completed' },
      new Date(BASE_TIME.getTime() + 120_000).toISOString(),
    );
    const olderPlan = dbToolUseMessage(
      sessionId,
      'older-plan',
      'update_plan',
      { plan: [{ step: 'Older unresolved source', status: 'completed' }] },
      new Date(BASE_TIME.getTime() + 30_000).toISOString(),
    );
    vi.mocked(messageService.list)
      .mockResolvedValueOnce([...latestPage, latestPlan])
      .mockResolvedValueOnce([olderPlan]);

    makerChatStore.ensureInitialMessages(sessionId);
    await flushPromises();

    const snapshot = makerChatStore.getSnapshot(sessionId);
    expect(messageService.list).toHaveBeenNthCalledWith(1, sessionId, undefined);
    expect(messageService.list).toHaveBeenNthCalledWith(2, sessionId, {
      limit: 50,
      before: 'latest-00',
    });
    expect(snapshot.messages.some((message) => message.toolName === 'update_plan')).toBe(true);
    expect(snapshot.oldestMessageId).toBe('older-plan');
  });

  it('shows the latest page before background plan discovery completes', async () => {
    const sessionId = sid('initial-page-first');
    const latestPage = Array.from({ length: 49 }, (_, i) =>
      dbMessage(
        sessionId,
        `latest-${String(i).padStart(2, '0')}`,
        `latest message ${i}`,
        new Date(BASE_TIME.getTime() + (60 + i) * 1000).toISOString(),
      ),
    );
    const latestPlan = dbToolUseMessage(
      sessionId,
      'latest-plan',
      'TaskUpdate',
      { taskId: 'abc', status: 'completed' },
      new Date(BASE_TIME.getTime() + 120_000).toISOString(),
    );
    let resolveOlderPage!: (rows: Message[]) => void;
    vi.mocked(messageService.list)
      .mockResolvedValueOnce([...latestPage, latestPlan])
      .mockReturnValueOnce(
        new Promise<Message[]>((resolve) => {
          resolveOlderPage = resolve;
        }),
      );

    makerChatStore.ensureInitialMessages(sessionId);
    await flushPromises(4);

    const firstPageSnapshot = makerChatStore.getSnapshot(sessionId);
    expect(firstPageSnapshot.messages).toHaveLength(50);
    expect(firstPageSnapshot.historyLoaded).toBe(false);
    expect(firstPageSnapshot.isLoadingMore).toBe(true);
    expect(messageService.list).toHaveBeenCalledTimes(2);

    makerChatStore.loadOlderMessages(sessionId);
    expect(messageService.list).toHaveBeenCalledTimes(2);

    const olderPage = [
      dbMessage(sessionId, 'older-visible', 'older visible message', BASE_TIME.toISOString()),
    ];
    resolveOlderPage(olderPage);
    await flushPromises();

    const finalSnapshot = makerChatStore.getSnapshot(sessionId);
    expect(finalSnapshot.messages.some((message) => message.clientId === 'client-older-visible')).toBe(true);
    expect(finalSnapshot.historyLoaded).toBe(true);
    expect(finalSnapshot.isLoadingMore).toBe(false);
  });

  it('initial history load treats swallowed plan tool rows as non-anchor rows', async () => {
    const sessionId = sid('initial-plan-non-anchor');
    addMessage(sessionId);
    vi.mocked(messageService.list).mockClear();
    const latestPage = Array.from({ length: 50 }, (_, i) =>
      dbToolUseMessage(
        sessionId,
        `plan-${String(i).padStart(2, '0')}`,
        'update_plan',
        { plan: [{ step: `Plan row ${i}`, status: 'completed' }] },
        new Date(BASE_TIME.getTime() + (60 + i) * 1000).toISOString(),
      ),
    );
    let resolveOlderPage!: (rows: Message[]) => void;
    vi.mocked(messageService.list)
      .mockResolvedValueOnce(latestPage)
      .mockReturnValueOnce(
        new Promise<Message[]>((resolve) => {
          resolveOlderPage = resolve;
        }),
      );

    makerChatStore.ensureInitialMessages(sessionId);
    await flushPromises(4);

    expect(messageService.list).toHaveBeenCalledTimes(2);
    expect(messageService.list).toHaveBeenNthCalledWith(2, sessionId, {
      limit: 50,
      before: 'plan-00',
    });
    expect(makerChatStore.getSnapshot(sessionId).isLoadingMore).toBe(true);

    makerChatStore.loadOlderMessages(sessionId);
    expect(messageService.list).toHaveBeenCalledTimes(2);

    resolveOlderPage([
      dbMessage(sessionId, 'older-visible', 'older visible message', BASE_TIME.toISOString()),
    ]);
    await flushPromises();

    const snapshot = makerChatStore.getSnapshot(sessionId);
    expect(snapshot.oldestMessageId).toBe('older-visible');
    expect(snapshot.historyLoaded).toBe(true);
    expect(snapshot.isLoadingMore).toBe(false);
  });

  it('does not page through filler history on open just to find a later plan', async () => {
    const sessionId = sid('initial-plan-backfill-deep');
    vi.mocked(messageService.list).mockClear();
    const page = (prefix: string, startOffsetSeconds: number) =>
      Array.from({ length: 50 }, (_, i) =>
        dbMessage(
          sessionId,
          `${prefix}-${String(i).padStart(2, '0')}`,
          `${prefix} message ${i}`,
          new Date(BASE_TIME.getTime() + (startOffsetSeconds + i) * 1000).toISOString(),
        ),
      );
    vi.mocked(messageService.list)
      .mockResolvedValueOnce(page('latest', 300))
      .mockResolvedValueOnce(page('older-1', 200))
      .mockResolvedValueOnce(page('older-2', 100))
      .mockResolvedValueOnce(page('older-3', 0))
      .mockResolvedValueOnce([
        dbToolUseMessage(
          sessionId,
          'older-plan',
          'update_plan',
          { plan: [{ step: 'Deep plan boundary', status: 'in_progress' }] },
          new Date(BASE_TIME.getTime() - 100_000).toISOString(),
        ),
      ]);

    makerChatStore.ensureInitialMessages(sessionId);
    await flushPromises();

    expect(messageService.list).toHaveBeenCalledTimes(1);
    expect(makerChatStore.getSnapshot(sessionId).oldestMessageId).toBe('latest-00');
    expect(makerChatStore.getSnapshot(sessionId).historyLoaded).toBe(true);
  });

  it('does not probe older pages on open for sessions that never used plans', async () => {
    const sessionId = sid('initial-plan-backfill-no-plan');
    vi.mocked(messageService.list).mockClear();
    const page = (prefix: string, startOffsetSeconds: number) =>
      Array.from({ length: 50 }, (_, i) =>
        dbMessage(
          sessionId,
          `${prefix}-${String(i).padStart(2, '0')}`,
          `${prefix} message ${i}`,
          new Date(BASE_TIME.getTime() + (startOffsetSeconds + i) * 1000).toISOString(),
        ),
      );
    vi.mocked(messageService.list)
      .mockResolvedValueOnce(page('latest', 1000));
    for (let i = 0; i < 12; i += 1) {
      vi.mocked(messageService.list).mockResolvedValueOnce(page(`older-${i}`, 900 - i * 100));
    }

    makerChatStore.ensureInitialMessages(sessionId);
    await flushPromises(20);

    expect(messageService.list).toHaveBeenCalledTimes(1);
    expect(makerChatStore.getSnapshot(sessionId).oldestMessageId).toBe('latest-00');
    expect(makerChatStore.getSnapshot(sessionId).historyLoaded).toBe(true);
  });

  it('loads one older page after idle when the newest page has no plan', async () => {
    const sessionId = sid('idle-plan-discovery');
    enter(sessionId);
    vi.mocked(messageService.list).mockClear();
    const latest = Array.from({ length: 50 }, (_, i) =>
      dbMessage(
        sessionId,
        `latest-${String(i).padStart(2, '0')}`,
        `latest message ${i}`,
        new Date(BASE_TIME.getTime() + (1000 + i) * 1000).toISOString(),
      ),
    );
    const olderPlan = [
      dbToolUseMessage(
        sessionId,
        'idle-plan',
        'update_plan',
        { plan: [{ step: 'Idle discovered plan', status: 'in_progress' }] },
        new Date(BASE_TIME.getTime() - 1_000).toISOString(),
      ),
    ];
    vi.mocked(messageService.list)
      .mockResolvedValueOnce(latest)
      .mockResolvedValueOnce(olderPlan);

    makerChatStore.ensureInitialMessages(sessionId);
    await flushPromises(20);
    expect(messageService.list).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(200);
    await flushPromises(20);

    expect(messageService.list).toHaveBeenCalledTimes(2);
    expect(messageService.list).toHaveBeenNthCalledWith(2, sessionId, {
      limit: 50,
      before: 'latest-00',
    });
    expect(makerChatStore.getSnapshot(sessionId).oldestMessageId).toBe('idle-plan');
    expect(restoreSessionAutomaticHistoryLoadAttempts(sessionId, 5)).toBe(0);
  });

  it('keeps a successful idle lookup across visits until the history is reloaded', async () => {
    const sessionId = sid('idle-plan-reentry');
    const page = (offset: number) => Array.from({ length: 50 }, (_, index) => {
      const id = offset + index;
      return dbMessage(sessionId, String(id), 'text', new Date(BASE_TIME.getTime() + id * 1000).toISOString());
    });
    vi.mocked(messageService.list).mockResolvedValueOnce(page(100)).mockResolvedValueOnce(page(50));
    const leave = enter(sessionId);
    makerChatStore.ensureInitialMessages(sessionId);
    await vi.advanceTimersByTimeAsync(100);
    leave();
    await vi.advanceTimersByTimeAsync(300);
    expect(messageService.list).toHaveBeenCalledOnce();
    for (let visit = 0; visit < 3; visit++) {
      const dispose = enter(sessionId);
      await vi.advanceTimersByTimeAsync(300);
      dispose();
      expect(messageService.list).toHaveBeenCalledTimes(2);
    }
    vi.mocked(messageService.list).mockResolvedValueOnce(page(100)).mockResolvedValueOnce(page(50));
    enter(sessionId);
    makerChatStore.reloadMessages(sessionId);
    await vi.advanceTimersByTimeAsync(300);
    expect(messageService.list).toHaveBeenCalledTimes(4);
    expect(makerChatStore.getSnapshot(sessionId).messages).toHaveLength(100);
  });

  it('cancels pending idle discovery and forgets completed lookups at an owner boundary', async () => {
    const sessionId = sid('idle-plan-owner');
    const rows = Array.from({ length: 150 }, (_, index) =>
      dbMessage(sessionId, String(index), 'text', new Date(BASE_TIME.getTime() + index * 1000).toISOString()));
    vi.mocked(messageService.list)
      .mockResolvedValueOnce(rows.slice(100))
      .mockResolvedValueOnce(rows.slice(50, 100))
      .mockResolvedValueOnce(rows.slice(0, 50));
    const leave = enter(sessionId);
    makerChatStore.ensureInitialMessages(sessionId);
    await vi.advanceTimersByTimeAsync(100);
    invalidateLiveIngressForDataOwnerBoundary();
    await vi.advanceTimersByTimeAsync(200);
    expect(messageService.list).toHaveBeenCalledOnce();
    leave();
    for (const expectedCalls of [2, 3]) {
      const dispose = enter(sessionId);
      await vi.advanceTimersByTimeAsync(300);
      expect(messageService.list).toHaveBeenCalledTimes(expectedCalls);
      dispose();
      invalidateLiveIngressForDataOwnerBoundary();
    }
  });

  it('continues idle discovery into plan resolution when the extra page is unresolved', async () => {
    const sessionId = sid('idle-plan-resolution');
    enter(sessionId);
    vi.mocked(messageService.list).mockClear();
    const latest = Array.from({ length: 50 }, (_, i) =>
      dbMessage(
        sessionId,
        `latest-${String(i).padStart(2, '0')}`,
        `latest message ${i}`,
        new Date(BASE_TIME.getTime() + (2000 + i) * 1000).toISOString(),
      ),
    );
    const unresolvedPage = [
      ...Array.from({ length: 49 }, (_, i) =>
        dbMessage(
          sessionId,
          `mid-${String(i).padStart(2, '0')}`,
          `mid message ${i}`,
          new Date(BASE_TIME.getTime() + (1000 + i) * 1000).toISOString(),
        ),
      ),
      dbToolUseMessage(
        sessionId,
        'latest-task-update',
        'TaskUpdate',
        { taskId: 'abc', status: 'completed' },
        new Date(BASE_TIME.getTime() + 1_500_000).toISOString(),
      ),
    ];
    const resolvedPage = [
      dbToolUseMessage(
        sessionId,
        'task-create',
        'TaskCreate',
        { subject: 'Collect logs' },
        new Date(BASE_TIME.getTime() - 2_000).toISOString(),
      ),
      dbToolResultMessage(
        sessionId,
        'task-create-result',
        'tool-task-create',
        'Task #abc created successfully: Collect logs',
        new Date(BASE_TIME.getTime() - 1_000).toISOString(),
      ),
    ];
    vi.mocked(messageService.list)
      .mockResolvedValueOnce(latest)
      .mockResolvedValueOnce(unresolvedPage)
      .mockResolvedValueOnce(resolvedPage);

    makerChatStore.ensureInitialMessages(sessionId);
    await flushPromises(20);
    expect(messageService.list).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(200);
    await flushPromises(20);

    expect(messageService.list).toHaveBeenCalledTimes(3);
    expect(makerChatStore.getSnapshot(sessionId).oldestMessageId).toBe('task-create');
  });

  it('schedules idle plan discovery when a prefetched session later mounts', async () => {
    const sessionId = sid('prefetch-then-enter');
    vi.mocked(messageService.list).mockClear();
    const latest = Array.from({ length: 50 }, (_, i) =>
      dbMessage(
        sessionId,
        `latest-${String(i).padStart(2, '0')}`,
        `latest message ${i}`,
        new Date(BASE_TIME.getTime() + (1000 + i) * 1000).toISOString(),
      ),
    );
    const olderPlan = [
      dbToolUseMessage(
        sessionId,
        'prefetch-plan',
        'update_plan',
        { plan: [{ step: 'Prefetch discovered plan', status: 'in_progress' }] },
        new Date(BASE_TIME.getTime() - 1_000).toISOString(),
      ),
    ];
    vi.mocked(messageService.list)
      .mockResolvedValueOnce(latest)
      .mockResolvedValueOnce(olderPlan);

    makerChatStore.ensureInitialMessages(sessionId);
    await flushPromises(20);
    expect(messageService.list).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(200);
    await flushPromises(20);
    expect(messageService.list).toHaveBeenCalledTimes(1);

    enter(sessionId);
    await vi.advanceTimersByTimeAsync(200);
    await flushPromises(20);

    expect(messageService.list).toHaveBeenCalledTimes(2);
    expect(makerChatStore.getSnapshot(sessionId).oldestMessageId).toBe('prefetch-plan');
  });

  it('continues initial plan backfill past older sources until a latest TaskUpdate can be resolved', async () => {
    const sessionId = sid('initial-plan-task-boundary');
    vi.mocked(messageService.list).mockClear();
    const fillerPage = (prefix: string, startOffsetSeconds: number) =>
      Array.from({ length: 49 }, (_, i) =>
        dbMessage(
          sessionId,
          `${prefix}-${String(i).padStart(2, '0')}`,
          `${prefix} message ${i}`,
          new Date(BASE_TIME.getTime() + (startOffsetSeconds + i) * 1000).toISOString(),
        ),
      );
    const latestTaskUpdate = dbToolUseMessage(
      sessionId,
      'latest-task-update',
      'TaskUpdate',
      { taskId: 'abc', status: 'completed' },
      new Date(BASE_TIME.getTime() + 3_000_000).toISOString(),
    );
    const olderTodo = dbToolUseMessage(
      sessionId,
      'older-todo',
      'TodoWrite',
      { todos: [{ content: 'Older source should not stop backfill', status: 'in_progress' }] },
      new Date(BASE_TIME.getTime() + 1_100_000).toISOString(),
    );
    const taskCreate = dbToolUseMessage(
      sessionId,
      'task-create',
      'TaskCreate',
      { subject: 'Collect logs' },
      new Date(BASE_TIME.getTime() - 2_000).toISOString(),
    );
    const taskCreateResult = dbToolResultMessage(
      sessionId,
      'task-create-result',
      'tool-task-create',
      'Task #abc created successfully: Collect logs',
      new Date(BASE_TIME.getTime() - 1_000).toISOString(),
    );

    vi.mocked(messageService.list)
      .mockResolvedValueOnce([...fillerPage('latest', 2000), latestTaskUpdate])
      .mockResolvedValueOnce([...fillerPage('older-1', 1000), olderTodo])
      .mockResolvedValueOnce([taskCreate, taskCreateResult]);

    makerChatStore.ensureInitialMessages(sessionId);
    await flushPromises(10);

    expect(messageService.list).toHaveBeenCalledTimes(3);
    expect(messageService.list).toHaveBeenNthCalledWith(3, sessionId, {
      limit: 50,
      before: 'older-1-00',
    });
    expect(makerChatStore.getSnapshot(sessionId).oldestMessageId).toBe('task-create');
  });

  it('continues plan backfill when the visible TaskCreate may be a later step in the same plan', async () => {
    const sessionId = sid('initial-plan-missing-earlier-create');
    vi.mocked(messageService.list).mockClear();
    const filler = Array.from({ length: 47 }, (_, i) =>
      dbMessage(
        sessionId,
        `latest-${String(i).padStart(2, '0')}`,
        `latest message ${i}`,
        new Date(BASE_TIME.getTime() + (100 + i) * 1000).toISOString(),
      ),
    );
    const laterCreate = dbToolUseMessage(
      sessionId,
      'later-task-create',
      'TaskCreate',
      { subject: 'Fix renderer' },
      new Date(BASE_TIME.getTime() + 200_000).toISOString(),
    );
    const laterResult = dbToolResultMessage(
      sessionId,
      'later-task-result',
      'tool-later-task-create',
      'Task #2 created successfully: Fix renderer',
      new Date(BASE_TIME.getTime() + 201_000).toISOString(),
    );
    const laterUpdate = dbToolUseMessage(
      sessionId,
      'later-task-update',
      'TaskUpdate',
      { taskId: '2', status: 'in_progress' },
      new Date(BASE_TIME.getTime() + 202_000).toISOString(),
    );
    const earlierCreate = dbToolUseMessage(
      sessionId,
      'earlier-task-create',
      'TaskCreate',
      { subject: 'Inspect logs' },
      new Date(BASE_TIME.getTime() - 2_000).toISOString(),
    );
    const earlierResult = dbToolResultMessage(
      sessionId,
      'earlier-task-result',
      'tool-earlier-task-create',
      'Task #1 created successfully: Inspect logs',
      new Date(BASE_TIME.getTime() - 1_000).toISOString(),
    );

    vi.mocked(messageService.list)
      .mockResolvedValueOnce([...filler, laterCreate, laterResult, laterUpdate])
      .mockResolvedValueOnce([earlierCreate, earlierResult]);

    makerChatStore.ensureInitialMessages(sessionId);
    await flushPromises(10);

    expect(messageService.list).toHaveBeenCalledTimes(2);
    expect(messageService.list).toHaveBeenNthCalledWith(2, sessionId, {
      limit: 50,
      before: 'latest-00',
    });
    expect(makerChatStore.getSnapshot(sessionId).oldestMessageId).toBe('earlier-task-create');
  });

  it('continues plan backfill past an unrelated visible task until the updated task is found', async () => {
    const sessionId = sid('initial-plan-unrelated-task');
    vi.mocked(messageService.list).mockClear();
    const fillerPage = (prefix: string, startOffsetSeconds: number, count = 49) =>
      Array.from({ length: count }, (_, i) =>
        dbMessage(
          sessionId,
          `${prefix}-${String(i).padStart(2, '0')}`,
          `${prefix} message ${i}`,
          new Date(BASE_TIME.getTime() + (startOffsetSeconds + i) * 1000).toISOString(),
        ),
      );
    const latestTaskUpdate = dbToolUseMessage(
      sessionId,
      'latest-task-update',
      'TaskUpdate',
      { taskId: 'abc', status: 'completed' },
      new Date(BASE_TIME.getTime() + 3_000_000).toISOString(),
    );
    const unrelatedCreate = dbToolUseMessage(
      sessionId,
      'unrelated-task-create',
      'TaskCreate',
      { subject: 'Fix existing tests' },
      new Date(BASE_TIME.getTime() + 1_100_000).toISOString(),
    );
    const unrelatedResult = dbToolResultMessage(
      sessionId,
      'unrelated-task-result',
      'tool-unrelated-task-create',
      'Task #def created successfully: Fix existing tests',
      new Date(BASE_TIME.getTime() + 1_100_001).toISOString(),
    );
    const targetCreate = dbToolUseMessage(
      sessionId,
      'target-task-create',
      'TaskCreate',
      { subject: 'Run stress tests' },
      new Date(BASE_TIME.getTime() - 4_000).toISOString(),
    );
    const targetResult = dbToolResultMessage(
      sessionId,
      'target-task-result',
      'tool-target-task-create',
      'Task #abc created successfully: Run stress tests',
      new Date(BASE_TIME.getTime() - 3_000).toISOString(),
    );
    const missingOlderUpdate = dbToolUseMessage(
      sessionId,
      'missing-task-update',
      'TaskUpdate',
      { taskId: 'legacy', status: 'completed' },
      new Date(BASE_TIME.getTime() - 2_000).toISOString(),
    );
    const missingOlderCreate = dbToolUseMessage(
      sessionId,
      'missing-task-create',
      'TaskCreate',
      { subject: 'Inspect collision failures' },
      new Date(BASE_TIME.getTime() - 6_000).toISOString(),
    );
    const missingOlderResult = dbToolResultMessage(
      sessionId,
      'missing-task-result',
      'tool-missing-task-create',
      'Task #legacy created successfully: Inspect collision failures',
      new Date(BASE_TIME.getTime() - 5_000).toISOString(),
    );

    vi.mocked(messageService.list)
      .mockResolvedValueOnce([...fillerPage('latest', 2000), latestTaskUpdate])
      .mockResolvedValueOnce([
        ...fillerPage('middle', 1000, 48),
        unrelatedCreate,
        unrelatedResult,
      ])
      .mockResolvedValueOnce([
        ...fillerPage('older-target', 100, 47),
        targetCreate,
        targetResult,
        missingOlderUpdate,
      ])
      .mockResolvedValueOnce([missingOlderCreate, missingOlderResult]);

    makerChatStore.ensureInitialMessages(sessionId);
    await flushPromises(10);

    expect(messageService.list).toHaveBeenCalledTimes(4);
    expect(messageService.list).toHaveBeenNthCalledWith(4, sessionId, {
      limit: 50,
      before: 'target-task-create',
    });
    expect(makerChatStore.getSnapshot(sessionId).oldestMessageId).toBe('missing-task-create');
  });

  it('caps initial plan resolution backfill when a latest TaskUpdate cannot be resolved', async () => {
    const sessionId = sid('initial-plan-task-boundary-missing');
    vi.mocked(messageService.list).mockClear();
    const page = (prefix: string, startOffsetSeconds: number) =>
      Array.from({ length: 50 }, (_, i) =>
        dbMessage(
          sessionId,
          `${prefix}-${String(i).padStart(2, '0')}`,
          `${prefix} message ${i}`,
          new Date(BASE_TIME.getTime() + (startOffsetSeconds + i) * 1000).toISOString(),
        ),
      );
    const latestPage = page('latest', 1000);
    latestPage[49] = dbToolUseMessage(
      sessionId,
      'latest-task-update',
      'TaskUpdate',
      { taskId: 'missing', status: 'completed' },
      new Date(BASE_TIME.getTime() + 2_000_000).toISOString(),
    );
    vi.mocked(messageService.list).mockResolvedValueOnce(latestPage);
    for (let i = 0; i < 12; i += 1) {
      vi.mocked(messageService.list).mockResolvedValueOnce(page(`older-${i}`, 900 - i * 100));
    }

    makerChatStore.ensureInitialMessages(sessionId);
    await flushPromises(20);

    expect(messageService.list).toHaveBeenCalledTimes(11);
    expect(makerChatStore.getSnapshot(sessionId).oldestMessageId).toBe('older-9-00');
  });

  it('enterView disposer leaves the session', () => {
    const sessionId = sid('disposer');
    const dispose = enter(sessionId);

    dispose();

    expect(makerChatStore.__activeViewTest.getActiveSessionIds()).not.toContain(sessionId);
    expect(makerChatStore.__activeViewTest.getLastViewedAt(sessionId)).toBe(BASE_TIME.getTime());
  });

  it('leaveView is a no-op for sessions that were never entered', () => {
    const sessionId = sid('unknown');

    makerChatStore.leaveView(sessionId);

    expect(makerChatStore.__activeViewTest.getActiveSessionIds()).not.toContain(sessionId);
    expect(makerChatStore.__activeViewTest.getLastViewedAt(sessionId)).toBeUndefined();
  });

  it('survives the React StrictMode enter-leave-enter sequence', () => {
    const sessionId = sid('strict');
    const firstDispose = enter(sessionId);
    addMessage(sessionId);
    firstDispose();
    const secondDispose = enter(sessionId);

    vi.advanceTimersByTime(90_000);

    expect(makerChatStore.__activeViewTest.getActiveSessionIds()).toContain(sessionId);
    expect(makerChatStore.__activeViewTest.getLastViewedAt(sessionId)).toBeUndefined();
    expect(makerChatStore.getSnapshot(sessionId).messages).toHaveLength(1);

    secondDispose();
  });

  it('keeps existing history when loading a search result window', async () => {
    const sessionId = sid('search-jump');
    addMessage(sessionId);
    const localMessage = makerChatStore.getSnapshot(sessionId).messages[0];
    vi.mocked(messageService.around).mockResolvedValueOnce([
      dbMessage(sessionId, 'older', 'older search hit', '2026-05-19T00:00:00.000Z'),
      dbMessage(sessionId, 'hit', 'target search hit', '2026-05-19T00:01:00.000Z'),
    ]);

    const target = await makerChatStore.loadAroundMessage(sessionId, 'hit', { radius: 60 });
    const messages = makerChatStore.getSnapshot(sessionId).messages;

    expect(target?.clientId).toBe('client-hit');
    expect(messages.map((message) => message.clientId)).toEqual([
      'client-older',
      'client-hit',
      localMessage.clientId,
    ]);
  });

  it('keeps search result windows in chronological order across jumps', async () => {
    const sessionId = sid('search-jump-order');
    vi.mocked(messageService.around).mockResolvedValueOnce([
      dbMessage(sessionId, 'older', 'older search hit', '2026-05-19T00:00:00.000Z'),
      dbMessage(sessionId, 'first-hit', 'first target search hit', '2026-05-19T00:01:00.000Z'),
    ]);

    await makerChatStore.loadAroundMessage(sessionId, 'first-hit', { radius: 60 });
    expect(makerChatStore.getSnapshot(sessionId).oldestMessageId).toBe('older');

    vi.mocked(messageService.around).mockResolvedValueOnce([
      dbMessage(sessionId, 'later', 'later search context', '2026-05-19T00:05:00.000Z'),
      dbMessage(sessionId, 'second-hit', 'second target search hit', '2026-05-19T00:06:00.000Z'),
    ]);

    const target = await makerChatStore.loadAroundMessage(sessionId, 'second-hit', { radius: 60 });
    const snapshot = makerChatStore.getSnapshot(sessionId);

    expect(target?.clientId).toBe('client-second-hit');
    expect(snapshot.messages.map((message) => message.clientId)).toEqual([
      'client-older',
      'client-first-hit',
      'client-later',
      'client-second-hit',
    ]);
    expect(snapshot.oldestMessageId).toBe('older');
  });

  it('preserves server order for search jump messages with equal timestamps', async () => {
    const sessionId = sid('search-jump-same-time');
    vi.mocked(messageService.around).mockResolvedValueOnce([
      dbMessage(sessionId, '001', 'first same-time message', '2026-05-19T00:00:00.000Z', 'client-z'),
      dbMessage(sessionId, '002', 'target same-time message', '2026-05-19T00:00:00.000Z', 'client-a'),
      dbMessage(sessionId, '003', 'third same-time message', '2026-05-19T00:00:00.000Z', 'client-m'),
    ]);

    const target = await makerChatStore.loadAroundMessage(sessionId, '002', { radius: 60 });
    const snapshot = makerChatStore.getSnapshot(sessionId);

    expect(target?.clientId).toBe('client-a');
    expect(snapshot.messages.map((message) => message.clientId)).toEqual([
      'client-z',
      'client-a',
      'client-m',
    ]);
  });

  it('hands the cursor back to the latest page when initial history resolves after a jump', async () => {
    const sessionId = sid('search-jump-initial-race');
    vi.stubGlobal('window', {
      electronAPI: {
        maker: {
          input: {
            getProjection: vi.fn(async () => ({
              sessionId,
              pendingQueue: [],
              steeringQueueClientIds: [],
              queuePaused: false,
              queueExpanded: false,
              queueInteractionLocks: [],
              queueEditLocks: [],
              queueAbortPending: false,
              error: null,
              recovery: null,
              errorRetryText: null,
            })),
          },
        },
      },
    });
    let resolveInitialList!: (messages: Message[]) => void;
    const initialListPromise = new Promise<Message[]>((resolve) => {
      resolveInitialList = resolve;
    });
    vi.mocked(messageService.list).mockReturnValueOnce(initialListPromise);
    vi.mocked(messageService.around).mockResolvedValueOnce([
      dbMessage(sessionId, 'older-hit-context', 'older context', '2026-05-19T00:00:00.000Z'),
      dbMessage(sessionId, 'hit', 'target search hit', '2026-05-19T00:01:00.000Z'),
    ]);

    makerChatStore.ensureInitialMessages(sessionId);
    await makerChatStore.loadAroundMessage(sessionId, 'hit', { radius: 60 });
    expect(makerChatStore.getSnapshot(sessionId).oldestMessageId).toBe('older-hit-context');
    expect(makerChatStore.getSnapshot(sessionId).historyWindowIslands).toHaveLength(1);
    expect(makerChatStore.getLightSnapshot(sessionId).historyWindowHasIsland).toBe(true);

    resolveInitialList([
      dbMessage(sessionId, 'latest-page-oldest', 'latest page oldest', '2026-05-19T00:10:00.000Z'),
      dbMessage(sessionId, 'latest-page-newest', 'latest page newest', '2026-05-19T00:11:00.000Z'),
    ]);
    await initialListPromise;
    await Promise.resolve();
    await Promise.resolve();

    const snapshot = makerChatStore.getSnapshot(sessionId);
    expect(snapshot.messages.map((message) => message.clientId)).toEqual([
      'client-older-hit-context',
      'client-hit',
      'client-latest-page-oldest',
      'client-latest-page-newest',
    ]);
    expect(snapshot.oldestMessageId).toBe('latest-page-oldest');
    expect(snapshot.historyWindowIslands).toHaveLength(1);
  });

  it('keeps loadOlder history chronological after thinking timestamps are backdated', async () => {
    const sessionId = sid('older-thinking-order');
    const finishedAt = Date.parse('2026-05-19T00:10:00.000Z');
    vi.mocked(messageService.around).mockResolvedValueOnce([
      thinkingDbMessage(
        sessionId,
        'thinking',
        'thinking across page boundary',
        '2026-05-19T00:15:00.000Z',
        5 * 60 * 1000,
        { finishedAt },
      ),
      dbMessage(sessionId, 'current', 'current page message', '2026-05-19T00:11:00.000Z'),
    ]);

    await makerChatStore.loadAroundMessage(sessionId, 'current', { radius: 60 });
    expect(makerChatStore.getSnapshot(sessionId).messages.map((message) => message.clientId)).toEqual([
      'client-thinking',
      'client-current',
    ]);
    expect(makerChatStore.getSnapshot(sessionId).messages[0].createdAt).toBe('2026-05-19T00:05:00.000Z');

    vi.mocked(messageService.list).mockResolvedValueOnce([
      dbMessage(sessionId, 'older-db-row', 'older DB row, later display time', '2026-05-19T00:08:00.000Z'),
    ]);

    makerChatStore.loadOlderMessages(sessionId);
    await Promise.resolve();
    await Promise.resolve();

    const snapshot = makerChatStore.getSnapshot(sessionId);
    expect(snapshot.messages.map((message) => message.clientId)).toEqual([
      'client-thinking',
      'client-older-db-row',
      'client-current',
    ]);
    expect(snapshot.oldestMessageId).toBe('older-db-row');
    expect(snapshot.hasMoreMessages).toBe(false);
  });

  describe('loadOlderMessages visible-anchor backfill paging', () => {
    function fullPage(
      sessionId: string,
      newestIdx: number,
      opts: { userAtIdx?: number } = {},
    ): Message[] {
      const rows: Message[] = [];
      for (let i = 0; i < 50; i++) {
        const idx = newestIdx - i;
        const iso = new Date(Date.parse('2026-05-01T00:00:00.000Z') + idx * 1000).toISOString();
        const base = dbMessage(sessionId, `row-${idx}`, `row ${idx}`, iso);
        rows.push(opts.userAtIdx === idx ? { ...base, role: 'user' } : base);
      }
      return rows;
    }

    async function flushPagingLoop(): Promise<void> {
      for (let i = 0; i < 100; i++) await Promise.resolve();
    }

    async function seedSession(sessionId: string): Promise<void> {
      vi.mocked(messageService.around).mockResolvedValueOnce([
        dbMessage(sessionId, 'current', 'current message', '2026-05-19T00:00:00.000Z'),
      ]);
      await makerChatStore.loadAroundMessage(sessionId, 'current', { radius: 60 });
      vi.mocked(messageService.list).mockClear();
    }

    it('keeps paging past user-less full pages and stops at the first page with a user row', async () => {
      const sessionId = sid('older-backfill-stop-at-user');
      await seedSession(sessionId);

      vi.mocked(messageService.list)
        .mockResolvedValueOnce(fullPage(sessionId, 999))
        .mockResolvedValueOnce(fullPage(sessionId, 949, { userAtIdx: 920 }));

      makerChatStore.loadOlderMessages(sessionId);
      await flushPagingLoop();

      expect(vi.mocked(messageService.list).mock.calls.map((call) => call[1])).toEqual([
        { limit: 50, before: 'current' },
        { limit: 50, before: 'row-950' },
      ]);
      const snapshot = makerChatStore.getSnapshot(sessionId);
      expect(snapshot.isLoadingMore).toBe(false);
      expect(snapshot.hasMoreMessages).toBe(true);
      expect(snapshot.oldestMessageId).toBe('row-900');
      expect(snapshot.messages).toHaveLength(101);
      expect(snapshot.messages[0].clientId).toBe('client-row-900');
      expect(snapshot.messages.at(-1)?.clientId).toBe('client-current');
      expect(snapshot.messages.some((m) => m.clientId === 'client-row-920' && m.role === 'user')).toBe(true);
    });

    it('stops at MAX pages without a user row and still commits collected rows', async () => {
      const sessionId = sid('older-backfill-page-cap');
      await seedSession(sessionId);

      for (let i = 0; i < 10; i++) {
        vi.mocked(messageService.list).mockResolvedValueOnce(fullPage(sessionId, 999));
      }

      makerChatStore.loadOlderMessages(sessionId);
      await flushPagingLoop();

      expect(vi.mocked(messageService.list)).toHaveBeenCalledTimes(10);
      const snapshot = makerChatStore.getSnapshot(sessionId);
      expect(snapshot.isLoadingMore).toBe(false);
      expect(snapshot.hasMoreMessages).toBe(true);
      expect(snapshot.oldestMessageId).toBe('row-950');
      expect(snapshot.messages).toHaveLength(51);
    });

    it('commits already-fetched pages when a later page fetch fails', async () => {
      const sessionId = sid('older-backfill-partial-failure');
      await seedSession(sessionId);

      vi.mocked(messageService.list)
        .mockResolvedValueOnce(fullPage(sessionId, 999))
        .mockRejectedValueOnce(new Error('tunnel dropped'));

      const didAdvanceWindow = await makerChatStore.loadOlderMessages(sessionId, true);

      const snapshot = makerChatStore.getSnapshot(sessionId);
      expect(didAdvanceWindow).toBe(true);
      expect(restoreSessionAutomaticHistoryLoadAttempts(sessionId, 5)).toBe(5);
      expect(snapshot.isLoadingMore).toBe(false);
      expect(snapshot.hasMoreMessages).toBe(true);
      expect(snapshot.oldestMessageId).toBe('row-950');
      expect(snapshot.messages).toHaveLength(51);
      expect(snapshot.messages[0].clientId).toBe('client-row-950');
    });

    it('keeps hasMoreMessages retryable when the first page fetch fails', async () => {
      const sessionId = sid('older-backfill-first-failure');
      await seedSession(sessionId);

      vi.mocked(messageService.list).mockRejectedValueOnce(new Error('tunnel dropped'));

      const didAdvanceWindow = await makerChatStore.loadOlderMessages(sessionId, true);

      const snapshot = makerChatStore.getSnapshot(sessionId);
      expect(didAdvanceWindow).toBe(false);
      expect(restoreSessionAutomaticHistoryLoadAttempts(sessionId, 5)).toBe(0);
      expect(snapshot.isLoadingMore).toBe(false);
      expect(snapshot.hasMoreMessages).toBe(true);
      expect(snapshot.oldestMessageId).toBe('current');
    });

    it('reports an empty authoritative page as no cached-window advance', async () => {
      const sessionId = sid('older-backfill-empty');
      await seedSession(sessionId);

      vi.mocked(messageService.list).mockResolvedValueOnce([]);

      const didAdvanceWindow = await makerChatStore.loadOlderMessages(sessionId, true);

      expect(didAdvanceWindow).toBe(false);
      expect(makerChatStore.getSnapshot(sessionId).hasMoreMessages).toBe(false);
      expect(restoreSessionAutomaticHistoryLoadAttempts(sessionId, 5)).toBe(0);
    });

    it('discards an in-flight paging window when the session is reloaded mid-flight', async () => {
      const sessionId = sid('older-backfill-reload-race');
      vi.stubGlobal('window', {
        electronAPI: {
          maker: {
            input: {
              getProjection: vi.fn(async () => ({
                sessionId,
                pendingQueue: [],
                steeringQueueClientIds: [],
                queuePaused: false,
                queueExpanded: false,
                queueInteractionLocks: [],
                queueEditLocks: [],
                queueAbortPending: false,
                error: null,
                recovery: null,
                errorRetryText: null,
              })),
            },
          },
        },
      });
      await seedSession(sessionId);

      let resolveOlderPage!: (rows: Message[]) => void;
      const olderPagePromise = new Promise<Message[]>((resolve) => {
        resolveOlderPage = resolve;
      });
      vi.mocked(messageService.list)
        .mockReturnValueOnce(olderPagePromise)
        .mockResolvedValueOnce([]);

      markSessionAutomaticHistoryLoadCompleted(sessionId);
      const loadResult = makerChatStore.loadOlderMessages(sessionId, true);
      expect(makerChatStore.getSnapshot(sessionId).isLoadingMore).toBe(true);

      makerChatStore.reloadMessages(sessionId);
      await Promise.resolve();
      expect(restoreSessionAutomaticHistoryLoadAttempts(sessionId, 5)).toBe(0);

      resolveOlderPage(fullPage(sessionId, 999).slice(0, 10));
      await flushPagingLoop();

      const snapshot = makerChatStore.getSnapshot(sessionId);
      await expect(loadResult).resolves.toBe(false);
      expect(snapshot.isLoadingMore).toBe(false);
      expect(snapshot.messages).toHaveLength(0);
      expect(snapshot.oldestMessageId).toBeNull();
      expect(snapshot.hasMoreMessages).toBe(false);
    });

    it('keeps legacy single-row removal compatible with an in-flight paging window', async () => {
      const sessionId = sid('older-backfill-single-delete-compat');
      await seedSession(sessionId);
      markSessionAutomaticHistoryLoadCompleted(sessionId);

      let resolveOlderPage!: (rows: Message[]) => void;
      vi.mocked(messageService.list).mockReturnValueOnce(
        new Promise<Message[]>((resolve) => {
          resolveOlderPage = resolve;
        }),
      );

      makerChatStore.loadOlderMessages(sessionId);
      makerChatStore.removeMessageByClientId(sessionId, 'client-current');
      resolveOlderPage(fullPage(sessionId, 999).slice(0, 10));
      await flushPagingLoop();

      const snapshot = makerChatStore.getSnapshot(sessionId);
      expect(snapshot.messages).toHaveLength(10);
      expect(snapshot.messages.some((message) => message.clientId === 'client-current')).toBe(false);
      expect(snapshot.isLoadingMore).toBe(false);
      expect(restoreSessionAutomaticHistoryLoadAttempts(sessionId, 5)).toBe(5);
    });

    it('discards an in-flight paging window after grouped deletion', async () => {
      const sessionId = sid('older-backfill-group-delete-race');
      await seedSession(sessionId);
      markSessionAutomaticHistoryLoadCompleted(sessionId);

      let resolveOlderPage!: (rows: Message[]) => void;
      vi.mocked(messageService.list).mockReturnValueOnce(
        new Promise<Message[]>((resolve) => {
          resolveOlderPage = resolve;
        }),
      );

      makerChatStore.loadOlderMessages(sessionId);
      makerChatStore.removeMessagesByClientIds(sessionId, ['client-current']);
      resolveOlderPage(fullPage(sessionId, 999).slice(0, 10));
      await flushPagingLoop();

      const snapshot = makerChatStore.getSnapshot(sessionId);
      expect(snapshot.messages).toHaveLength(0);
      expect(snapshot.isLoadingMore).toBe(false);
      expect(restoreSessionAutomaticHistoryLoadAttempts(sessionId, 5)).toBe(0);
    });
  });

  it('keeps a left session warm past five minutes until the total budget is exceeded', () => {
    const sessionId = sid('soft-evict');
    const dispose = enter(sessionId);
    addMessage(sessionId);
    markSessionAutomaticHistoryLoadCompleted(sessionId);
    dispose();

    vi.advanceTimersByTime(30 * 60_000);
    expect(makerChatStore.getSnapshot(sessionId).messages).toHaveLength(1);
    expect(restoreSessionAutomaticHistoryLoadAttempts(sessionId, 5)).toBe(5);

    try {
      makerChatStore.__activeViewTest.setSoftEvictionBudget({ messages: 0, characters: 0 });
      vi.advanceTimersByTime(30_000);
    } finally {
      makerChatStore.__activeViewTest.setSoftEvictionBudget(null);
    }
    expect(makerChatStore.getSnapshot(sessionId).messages).toHaveLength(0);
    expect(makerChatStore.getSnapshot(sessionId).historyLoaded).toBe(false);
    expect(restoreSessionAutomaticHistoryLoadAttempts(sessionId, 5)).toBe(0);
  });

  it('evicts the least recently left windows first and never a mounted one', () => {
    const oldest = sid('soft-evict-oldest');
    const newer = sid('soft-evict-newer');
    const mounted = sid('soft-evict-mounted');
    for (const sessionId of [oldest, newer]) {
      const dispose = enter(sessionId);
      addMessage(sessionId);
      vi.advanceTimersByTime(1_000);
      dispose();
    }
    enter(mounted);
    addMessage(mounted);

    try {
      makerChatStore.__activeViewTest.setSoftEvictionBudget({ messages: 2, characters: 1 << 30 });
      vi.advanceTimersByTime(30_000);
      expect(makerChatStore.getSnapshot(oldest).messages).toHaveLength(0);
      expect(makerChatStore.getSnapshot(newer).messages).toHaveLength(1);
      expect(makerChatStore.getSnapshot(mounted).messages).toHaveLength(1);

      makerChatStore.__activeViewTest.setSoftEvictionBudget({ messages: 0, characters: 0 });
      vi.advanceTimersByTime(30_000);
      expect(makerChatStore.getSnapshot(newer).messages).toHaveLength(0);
      expect(makerChatStore.getSnapshot(mounted).messages).toHaveLength(1);
    } finally {
      makerChatStore.__activeViewTest.setSoftEvictionBudget(null);
    }
  });

  it('counts deeply nested, cyclic tool input toward the text budget', () => {
    const sessionId = sid('soft-evict-tool-input');
    let deepInput: Record<string, unknown> = { content: 'x'.repeat(5_000) };
    for (let level = 0; level < 20; level++) deepInput = { level, nested: deepInput };
    deepInput.self = deepInput;
    const dispose = enter(sessionId);
    makerChatStore.__applyStreamEventForTest(sessionId, {
      sessionId,
      type: 'tool_use',
      data: { toolUseId: 'tu-write', toolName: 'Write', input: deepInput },
    } as never);
    dispose();
    const [row] = makerChatStore.getSnapshot(sessionId).messages;
    expect(row.content.length).toBeLessThan(5_000);

    try {
      makerChatStore.__activeViewTest.setSoftEvictionBudget({ messages: 100, characters: 4_000 });
      vi.advanceTimersByTime(30_000);
    } finally {
      makerChatStore.__activeViewTest.setSoftEvictionBudget(null);
    }
    expect(makerChatStore.getSnapshot(sessionId).messages).toHaveLength(0);
  });

  it('counts every payload field, e.g. a completed plan kept outside content', async () => {
    const sessionId = sid('soft-evict-plan');
    const dispose = enter(sessionId);
    vi.mocked(messageService.list).mockResolvedValueOnce([{
      ...dbMessage(sessionId, 'plan-row', '', BASE_TIME.toISOString()),
      role: 'plan_review',
      content: { requestId: 'plan-1', status: 'approved', plan: '# Plan\n' + 'step\n'.repeat(1_000) },
    } as unknown as Message]);
    makerChatStore.ensureInitialMessages(sessionId);
    await flushPromises();
    dispose();
    const [row] = makerChatStore.getSnapshot(sessionId).messages;
    expect(row).toMatchObject({ role: 'plan_review', content: '' });

    try {
      makerChatStore.__activeViewTest.setSoftEvictionBudget({ messages: 100, characters: 4_000 });
      vi.advanceTimersByTime(30_000);
    } finally {
      makerChatStore.__activeViewTest.setSoftEvictionBudget(null);
    }
    expect(makerChatStore.getSnapshot(sessionId).messages).toHaveLength(0);
  });

  it('evicts a prefetched session that never enters a mounted view by budget', async () => {
    const sessionId = sid('prefetch-evict');
    addMessage(sessionId);

    makerChatStore.ensureInitialMessages(sessionId);
    await flushPromises();

    expect(makerChatStore.__activeViewTest.getLastViewedAt(sessionId)).toBe(BASE_TIME.getTime());
    vi.advanceTimersByTime(30 * 60_000);
    expect(makerChatStore.getSnapshot(sessionId).messages).toHaveLength(1);

    try {
      makerChatStore.__activeViewTest.setSoftEvictionBudget({ messages: 0, characters: 0 });
      vi.advanceTimersByTime(30_000);
    } finally {
      makerChatStore.__activeViewTest.setSoftEvictionBudget(null);
    }
    expect(makerChatStore.getSnapshot(sessionId).messages).toHaveLength(0);
    expect(makerChatStore.getSnapshot(sessionId).historyLoaded).toBe(false);
  });

  it('releases isLoadingMore when initial backfill is invalidated by epoch change', async () => {
    const sessionId = sid('initial-backfill-invalidation-lock');
    const latestPage = Array.from({ length: 49 }, (_, i) =>
      dbMessage(
        sessionId,
        `latest-${String(i).padStart(2, '0')}`,
        `latest message ${i}`,
        new Date(BASE_TIME.getTime() + (60 + i) * 1000).toISOString(),
      ),
    );
    const latestPlan = dbToolUseMessage(
      sessionId,
      'latest-plan',
      'TaskUpdate',
      { taskId: 'abc', status: 'completed' },
      new Date(BASE_TIME.getTime() + 120_000).toISOString(),
    );
    let resolveOlderPage!: (rows: Message[]) => void;
    vi.mocked(messageService.list)
      .mockResolvedValueOnce([...latestPage, latestPlan])
      .mockReturnValueOnce(
        new Promise<Message[]>((resolve) => {
          resolveOlderPage = resolve;
        }),
      );

    makerChatStore.ensureInitialMessages(sessionId);
    await flushPromises(4);

    expect(makerChatStore.getSnapshot(sessionId).isLoadingMore).toBe(true);
    expect(messageService.list).toHaveBeenCalledTimes(2);

    makerChatStore.reloadMessages(sessionId);
    await Promise.resolve();

    resolveOlderPage([
      dbMessage(sessionId, 'older-visible', 'older visible message', BASE_TIME.toISOString()),
    ]);
    await flushPromises();

    expect(makerChatStore.getSnapshot(sessionId).isLoadingMore).toBe(false);
  });

  it('keeps ACP Bash step labels and counts across long-turn command compaction', async () => {
    const sessionId = sid('long-turn-bash-labels');
    const at = (ms: number) => new Date(BASE_TIME.getTime() + ms).toISOString();
    const readCommand = 'cat '.padEnd(256, 'a');
    const compound = readCommand + ' && build-report';
    const cases = [
      { tool: 'Bash', command: compound, description: 'Build the report' },
      { tool: 'bash', command: compound, description: 'Build the report' },
      { tool: 'bash', command: compound },
      { tool: 'Bash', command: readCommand },
    ];
    const tools = cases.flatMap(({ tool, command, description }, i) => {
      const id = String(i);
      const row = dbToolUseMessage(sessionId, id, tool, { command, description, padding: 'x'.repeat(5000) }, at(2 * i + 1));
      Object.assign(row.content as object, { acpKind: 'execute' });
      return [row, dbToolResultMessage(sessionId, id + '-result', 'tool-' + id, 'ok', at(2 * i + 2))];
    });
    vi.mocked(messageService.list).mockResolvedValueOnce([
      { ...dbMessage(sessionId, 'user', 'Test step labels', at(0)), role: 'user' },
      ...tools,
      ...Array.from({ length: 310 }, (_, i) => dbMessage(sessionId, 'step-' + i, 'step', at(100 + i))),
    ]);
    enter(sessionId);
    makerChatStore.ensureInitialMessages(sessionId);
    await flushPromises(10);
    makerChatStore.__activeViewTest.setStreamingForTest(sessionId, true);
    for (const compacted of [false, true]) {
      if (compacted) vi.advanceTimersByTime(31_000);
      const messages = makerChatStore.getSnapshot(sessionId).messages;
      const steps = cases.map(({ tool, command, description }, i) => {
        const row = messages.find(message => message.clientId === 'client-' + i)!;
        expect(Boolean(row.payloadCompacted)).toBe(compacted);
        const descriptor = describeToolUse(tool, row.toolInput, row);
        if (descriptor.kind !== 'command') throw new Error('Expected a command descriptor');
        if (description) expect(extractDisplayParam(descriptor)?.text).toBe(description);
        if (compacted && command.length > 256) {
          expect(row.toolInput).toMatchObject({ acpCommandPreview: descriptor.command });
          expect(descriptor.command).toHaveLength(256);
          expect(descriptor.intent).toBeUndefined();
        } else {
          expect(descriptor.command).toBe(command);
        }
        return { kind: 'tool' as const, status: 'done' as const, toolName: tool, key: row.clientId, descriptor };
      });
      expect(summarizeWorkPhase(steps).counts).toEqual({ 1: 0, 2: 1, 3: 3, 4: 0 });
    }
  });

  it.each([{ excerpt: true, length: 513 }, { excerpt: false, length: 4096 }, { excerpt: false, length: 4097 }])(
    'slims heavy historical tool payloads and rehydrates them on demand (excerpt=$excerpt, path length=$length)', async ({ excerpt, length }) => {
    const sessionId = sid('long-single-turn-compact');
    enter(sessionId);
    const bigFileBody = 'line\n'.repeat(3000);
    const recoverableStdout = 'out\n'.repeat(1500);
    const oversizedLiveStdout = 'big\n'.repeat(3000);

    const userRow: Message = {
      id: 'u-0',
      clientId: 'client-u-0',
      sessionId,
      role: 'user',
      content: 'Run a long autonomous refactor',
      toolUseId: null,
      agentMeta: null,
      createdAt: BASE_TIME.toISOString(),
    };
    const oldWrite = dbToolUseMessage(
      sessionId,
      'old-write',
      'Write',
      { file_path: '/repo/src/large.ts', content: bigFileBody },
      new Date(BASE_TIME.getTime() + 1000).toISOString(),
    );
    if (excerpt) Object.assign(oldWrite.content as object, {
      acpKind: 'edit', acpLocations: [{ path: '/repo/src/generated.ts' }],
    });
    const oldWriteResult = dbToolResultMessage(
      sessionId,
      'old-write-res',
      'tool-old-write',
      recoverableStdout,
      new Date(BASE_TIME.getTime() + 1500).toISOString(),
    );
    const oldLargeLiveTool = dbToolUseMessage(
      sessionId,
      'old-large-live',
      'Bash',
      { command: 'cat big.log' },
      new Date(BASE_TIME.getTime() + 1600).toISOString(),
    );
    const oldLargeLiveResult = dbToolResultMessage(
      sessionId,
      'old-large-live-res',
      'tool-old-large-live',
      oversizedLiveStdout,
      new Date(BASE_TIME.getTime() + 1700).toISOString(),
    );
    const target = '/repo/'.padEnd(length - 1, 'a') + ' ';
    const parallelTool = dbToolUseMessage(
      sessionId,
      'parallel-write',
      'Change file',
      { file_path: target, path: '/repo/wrong.js', content: bigFileBody },
      new Date(BASE_TIME.getTime() + 1800).toISOString(),
    );
    Object.assign(parallelTool.content as object, { acpKind: 'edit', ...(excerpt ? { acpLocations: [{ path: '/repo/src/parallel.ts' }] } : {}) });
    const intervening = Array.from({ length: 5 }, (_, i) =>
      dbMessage(
        sessionId,
        `intervening-${i}`,
        `intervening ${i}`,
        new Date(BASE_TIME.getTime() + 1810 + i * 10).toISOString(),
      ),
    );
    const parallelResult = dbToolResultMessage(
      sessionId,
      'parallel-write-res',
      'tool-parallel-write',
      recoverableStdout,
      new Date(BASE_TIME.getTime() + 1900).toISOString(),
    );
    const oldPlan = dbToolUseMessage(
      sessionId,
      'old-plan',
      'update_plan',
      { plan: [{ step: 'step '.repeat(1200), status: 'in_progress' }] },
      new Date(BASE_TIME.getTime() + 2000).toISOString(),
    );
    const oldPlanResult = dbToolResultMessage(
      sessionId,
      'old-plan-res',
      'tool-old-plan',
      'ok',
      new Date(BASE_TIME.getTime() + 2100).toISOString(),
    );
    const inflightWrite = dbToolUseMessage(
      sessionId,
      'inflight-write',
      'Write',
      { file_path: '/repo/src/inflight.ts', content: bigFileBody },
      new Date(BASE_TIME.getTime() + 2500).toISOString(),
    );
    const filler: Message[] = [];
    for (let i = 0; i < 310; i += 1) {
      filler.push(
        dbMessage(
          sessionId,
          `step-${i}`,
          `step ${i}`,
          new Date(BASE_TIME.getTime() + (3000 + i * 10)).toISOString(),
        ),
      );
    }
    const recentWrite = dbToolUseMessage(
      sessionId,
      'recent-write',
      'Write',
      { file_path: '/repo/src/recent.ts', content: bigFileBody },
      new Date(BASE_TIME.getTime() + 10_000).toISOString(),
    );
    const recentWriteResult = dbToolResultMessage(
      sessionId,
      'recent-write-res',
      'tool-recent-write',
      recoverableStdout,
      new Date(BASE_TIME.getTime() + 10_500).toISOString(),
    );

    vi.mocked(messageService.list).mockResolvedValueOnce([
      userRow,
      oldWrite,
      oldWriteResult,
      oldLargeLiveTool,
      oldLargeLiveResult,
      parallelTool,
      ...intervening,
      parallelResult,
      oldPlan,
      oldPlanResult,
      inflightWrite,
      ...filler,
      recentWrite,
      recentWriteResult,
    ]);
    vi.mocked(messageService.aroundClientId)
      .mockResolvedValueOnce([oldWrite, oldWriteResult])
      .mockResolvedValueOnce([excerpt ? { ...parallelTool, agentMeta: { remoteContentTruncated: true },
        content: { ...(parallelTool.content as object), acpLocations: [],
          input: { TargetFile: '/stale.ts', content: bigFileBody.slice(0, 4096) } } } : parallelTool, intervening[0], intervening[1]])
      .mockResolvedValueOnce([parallelResult]);

    const leave = enter(sessionId);
    makerChatStore.ensureInitialMessages(sessionId);
    await flushPromises(10);

    saveSessionScroll(sessionId, {
      windowAnchorKey: null,
      viewportTopKey: 'msg-client-0',
      messageClientId: 'client-0',
      offset: 0,
      isNearBottom: true,
    });
    makerChatStore.__activeViewTest.setStreamingForTest(sessionId, true);
    vi.advanceTimersByTime(31_000);
    leave();

    const afterCompact = makerChatStore.getSnapshot(sessionId).messages;
    const compactedWrite = afterCompact.find((m) => m.clientId === 'client-old-write');
    const compactedRes = afterCompact.find((m) => m.clientId === 'client-old-write-res');
    const keptOversizedLiveRes = afterCompact.find((m) => m.clientId === 'client-old-large-live-res');
    const compactedParallel = afterCompact.find((m) => m.clientId === 'client-parallel-write');
    const compactedParallelRes = afterCompact.find((m) => m.clientId === 'client-parallel-write-res');
    const keptPlan = afterCompact.find((m) => m.clientId === 'client-old-plan');
    const keptInflight = afterCompact.find((m) => m.clientId === 'client-inflight-write');
    const keptRecent = afterCompact.find((m) => m.clientId === 'client-recent-write');

    expect(compactedWrite?.payloadCompacted).toBe(true);
    expect(compactedWrite?.toolInput).toEqual(excerpt ? undefined : { file_path: '/repo/src/large.ts' });
    expect(collectGeneratedFiles([compactedWrite!, compactedRes!], '/repo').map(file => file.path))
      .toEqual([excerpt ? '/repo/src/generated.ts' : '/repo/src/large.ts']);
    expect([...collectLastTurnPaths([compactedWrite!], '/repo')])
      .toEqual([excerpt ? 'src/generated.ts' : 'src/large.ts']);
    expect(compactedRes?.payloadCompacted).toBe(true);
    expect(compactedRes?.content.length).toBeLessThan(recoverableStdout.length);
    expect(compactedRes?.content).toBe(recoverableStdout.slice(0, 512));
    expect(compactedParallel?.payloadCompacted).toBe(true);
    expect(compactedParallel?.acp).toEqual(excerpt ? { kind: 'edit', path: '/repo/src/parallel.ts' } : { kind: 'edit' });
    expect(compactedParallel?.toolInput).toEqual(!excerpt && length <= 4096 ? { path: target } : undefined);
    const hints = compactedParallel!.acp!;
    const repeated = compactAcpToolInput('Change file', compactedParallel!.toolInput, hints);
    expect(describeToolUse('Change file', repeated, { acp: hints })).toMatchObject({
      kind: 'file', filePath: excerpt ? '/repo/src/parallel.ts' : length <= 4096 ? target : '',
    });
    expect(compactedParallelRes?.payloadCompacted).toBe(true);

    expect(keptOversizedLiveRes?.payloadCompacted).toBeUndefined();
    expect(keptOversizedLiveRes?.content).toBe(oversizedLiveStdout);

    expect(keptPlan?.payloadCompacted).toBeUndefined();
    expect(keptInflight?.payloadCompacted).toBeUndefined();
    expect((keptInflight?.toolInput as { content?: string })?.content).toBe(bigFileBody);
    expect(keptRecent?.payloadCompacted).toBeUndefined();
    expect((keptRecent?.toolInput as { content?: string })?.content).toBe(bigFileBody);

    expect(
      makerChatStore.hasCompactedToolPayload(sessionId, 'client-old-write', 'tool-old-write'),
    ).toBe(true);
    const hydrated = await makerChatStore.hydrateCompactedMessage(
      sessionId,
      'client-old-write',
      'tool-old-write',
    );
    expect(hydrated.toolUse?.payloadCompacted).toBeUndefined();
    expect((hydrated.toolUse?.toolInput as { content?: string })?.content).toBe(bigFileBody);
    expect(hydrated.toolResult?.payloadCompacted).toBeUndefined();
    expect(hydrated.toolResult?.content).toBe(recoverableStdout);
    expect(
      makerChatStore.hasCompactedToolPayload(sessionId, 'client-old-write', 'tool-old-write'),
    ).toBe(false);

    const hydratedParallel = await makerChatStore.hydrateCompactedMessage(
      sessionId,
      'client-parallel-write',
      'tool-parallel-write',
    );
    expect(hydratedParallel.toolUse?.payloadCompacted).toBeUndefined();
    expect((hydratedParallel.toolUse?.toolInput as { content?: string })?.content).toBe(excerpt ? bigFileBody.slice(0, 4096) : bigFileBody);
    expect(hydratedParallel.toolUse?.acp).toEqual(compactedParallel?.acp);
    const calls = vi.mocked(messageService.aroundClientId).mock.calls.length;
    await makerChatStore.hydrateCompactedMessage(sessionId, 'client-parallel-write', 'tool-parallel-write');
    expect(messageService.aroundClientId).toHaveBeenCalledTimes(calls);
    expect(hydratedParallel.toolResult?.payloadCompacted).toBeUndefined();
    expect(hydratedParallel.toolResult?.content).toBe(recoverableStdout);
    expect(messageService.aroundClientId).toHaveBeenCalledWith(
      sessionId,
      'client-parallel-write-res',
      { radius: 0 },
    );
    expect(
      makerChatStore.hasCompactedToolPayload(sessionId, 'client-parallel-write', 'tool-parallel-write'),
    ).toBe(false);
  });

  it('compacts multi-MB persisted tool inputs under TRIM_THRESHOLD while protecting rows rendered in any mounted view', async () => {
    const sessionId = 'char-budget-compact-session';
    const hugeBody = 'W'.repeat(1_200_000);
    const rows: Message[] = [
      dbMessage(sessionId, 'u-0', 'start', BASE_TIME.toISOString(), 'user'),
    ];
    for (let i = 0; i < 8; i += 1) {
      rows.push(
        dbToolUseMessage(
          sessionId,
          `heavy-write-${i}`,
          'Write',
          { file_path: `/repo/src/big-${i}.ts`, content: hugeBody },
          new Date(BASE_TIME.getTime() + 1000 + i * 20).toISOString(),
        ),
        dbToolResultMessage(
          sessionId,
          `heavy-write-res-${i}`,
          `tool-heavy-write-${i}`,
          'ok',
          new Date(BASE_TIME.getTime() + 1010 + i * 20).toISOString(),
        ),
      );
    }
    for (let i = 0; i < 70; i += 1) {
      rows.push(
        dbMessage(
          sessionId,
          `tail-${i}`,
          `tail ${i}`,
          new Date(BASE_TIME.getTime() + 5000 + i * 10).toISOString(),
        ),
      );
    }

    vi.mocked(messageService.list).mockResolvedValueOnce(rows);
    vi.mocked(messageService.aroundClientId).mockResolvedValueOnce([rows[9]]);

    const leaveReader = enter(sessionId);
    const leaveTail = enter(sessionId);
    makerChatStore.ensureInitialMessages(sessionId);
    await flushPromises(10);
    expect(makerChatStore.getSnapshot(sessionId).messages.length).toBeLessThan(300);

    saveSessionScroll(sessionId, {
      windowAnchorKey: null,
      viewportTopKey: 'msg-client-tail-50',
      offset: 0,
      isNearBottom: true,
    });
    updateRenderWindowFloor(sessionId, 'client-tail-50', 'view-tail');
    vi.advanceTimersByTime(31_000);
    expect(
      makerChatStore.getSnapshot(sessionId).messages.find((m) => m.clientId === 'client-heavy-write-0')
        ?.payloadCompacted,
    ).not.toBe(true);

    updateRenderWindowFloor(sessionId, 'client-heavy-write-4', 'view-reader');
    saveSessionScroll(sessionId, {
      windowAnchorKey: null,
      viewportTopKey: 'msg-client-tail-50',
      offset: 0,
      isNearBottom: true,
    });
    vi.advanceTimersByTime(31_000);
    expect(
      makerChatStore.getSnapshot(sessionId).messages.find((m) => m.clientId === 'client-heavy-write-4')
        ?.payloadCompacted,
    ).not.toBe(true);
    expect(
      makerChatStore.getSnapshot(sessionId).messages.find((m) => m.clientId === 'client-heavy-write-0')
        ?.payloadCompacted,
    ).toBe(true);

    clearRenderWindowFloor(sessionId, 'view-reader');
    leaveReader();
    vi.advanceTimersByTime(31_000);
    leaveTail();

    const compacted = makerChatStore
      .getSnapshot(sessionId)
      .messages.find((m) => m.clientId === 'client-heavy-write-4');
    expect(compacted?.payloadCompacted).toBe(true);
    expect(compacted?.toolInput).toEqual({ file_path: '/repo/src/big-4.ts' });

    const hydrated = await makerChatStore.hydrateCompactedMessage(
      sessionId,
      'client-heavy-write-4',
      'tool-heavy-write-4',
    );
    expect((hydrated.toolUse?.toolInput as { content?: string })?.content).toBe(hugeBody);
  });

  it('counts tool inputs toward the warm-reading character budget so oversized tool-heavy left sessions trim', async () => {
    const id = sid('warm-reading-tool-budget');
    const hugeToolBody = 'T'.repeat(200_000);
    const rows: Message[] = [];
    for (let i = 0; i < 175; i += 1) {
      rows.push(
        dbToolUseMessage(
          id,
          `write-${i}`,
          'Write',
          { file_path: `/repo/src/file-${i}.ts`, content: hugeToolBody },
          new Date(BASE_TIME.getTime() + i * 2000).toISOString(),
        ),
        dbToolResultMessage(
          id,
          `write-res-${i}`,
          `tool-write-${i}`,
          'ok',
          new Date(BASE_TIME.getTime() + i * 2000 + 500).toISOString(),
        ),
      );
    }

    const leave = enter(id);
    vi.mocked(messageService.list).mockResolvedValueOnce(rows);
    makerChatStore.ensureInitialMessages(id);
    await flushPromises(10);
    expect(makerChatStore.getSnapshot(id).messages).toHaveLength(350);

    saveSessionScroll(id, {
      windowAnchorKey: null,
      viewportTopKey: 'msg-client-write-0',
      messageClientId: 'client-write-0',
      offset: 0,
      isNearBottom: false,
    });
    try {
      makerChatStore.__activeViewTest.setSoftEvictionBudget({ messages: 10_000, characters: 1 << 30 });
      leave();
      expect(makerChatStore.getSnapshot(id).messages).toHaveLength(200);
    } finally {
      makerChatStore.__activeViewTest.setSoftEvictionBudget(null);
    }
  });

  it('compacts multi-MB persisted tool inputs under TRIM_THRESHOLD for active remote sessions keyed by device', async () => {
    const deviceId = 'remote-dev-compact';
    const sessionId = sid('remote-char-budget-compact');
    const remoteScrollKey = sessionScrollKey(sessionId, deviceId);
    const hugeBody = 'R'.repeat(1_200_000);
    const rows: Message[] = [
      dbMessage(sessionId, 'u-0', 'start', BASE_TIME.toISOString(), 'user'),
    ];
    for (let i = 0; i < 8; i += 1) {
      rows.push(
        dbToolUseMessage(
          sessionId,
          `remote-write-${i}`,
          'Write',
          { file_path: `/repo/src/remote-${i}.ts`, content: hugeBody },
          new Date(BASE_TIME.getTime() + 1000 + i * 20).toISOString(),
        ),
        dbToolResultMessage(
          sessionId,
          `remote-write-res-${i}`,
          `tool-remote-write-${i}`,
          'ok',
          new Date(BASE_TIME.getTime() + 1010 + i * 20).toISOString(),
        ),
      );
    }
    for (let i = 0; i < 70; i += 1) {
      rows.push(
        dbMessage(
          sessionId,
          `remote-tail-${i}`,
          `tail ${i}`,
          new Date(BASE_TIME.getTime() + 5000 + i * 10).toISOString(),
        ),
      );
    }

    remoteProjectsStore.setDeviceSessions(deviceId, 'Mac Remote', [{ id: sessionId } as never]);
    const invoke = vi.fn(async (_dev: string, channel: string) => {
      if (channel === 'local-db:messages:view') throw new Error('[UNSUPPORTED_CAPABILITY] unavailable');
      if (channel === 'local-db:messages:list') return rows;
      if (channel === 'local-db:sessions:get') {
        return {
          agentKind: 'cc',
          remoteHostId: null,
          sdkSessionId: null,
          fastMode: false,
          contextTokens: 0,
          contextWindow: 0,
          totalCostUsd: 0,
        };
      }
      if (channel === 'maker:input:get-projection') {
        return {
          sessionId,
          pendingQueue: [],
          steeringQueueClientIds: [],
          queuePaused: false,
          queueExpanded: false,
          queueInteractionLocks: [],
          queueEditLocks: [],
          queueAbortPending: false,
          error: null,
          recovery: null,
          errorRetryText: null,
        };
      }
      return [];
    });
    vi.stubGlobal('window', {
      electronAPI: {
        deviceLink: { invoke },
      },
    });

    const leave = enter(sessionId);
    makerChatStore.ensureInitialMessages(sessionId);
    await flushPromises(16);
    expect(makerChatStore.getSnapshot(sessionId).messages.length).toBeLessThan(300);
    expect(makerChatStore.getSnapshot(sessionId).messages.length).toBeGreaterThan(60);

    updateRenderWindowFloor(remoteScrollKey, 'client-remote-write-4', 'view-remote');
    saveSessionScroll(remoteScrollKey, {
      windowAnchorKey: null,
      viewportTopKey: 'msg-client-remote-tail-50',
      offset: 0,
      isNearBottom: true,
    });
    try {
      vi.advanceTimersByTime(31_000);
      const messages = makerChatStore.getSnapshot(sessionId).messages;
      expect(messages.find((m) => m.clientId === 'client-remote-write-0')?.payloadCompacted).toBe(true);
      expect(messages.find((m) => m.clientId === 'client-remote-write-4')?.payloadCompacted).not.toBe(true);
    } finally {
      clearRenderWindowFloor(remoteScrollKey, 'view-remote');
      clearSessionScroll(remoteScrollKey);
      leave();
    }
  });

  it('releases remote history views and cancels pending mirror cache persistence timers on owner boundary and inactive purge', async () => {
    const deviceId = 'remote-dev-hv';
    const sessionA = sid('remote-hv-owner');
    const sessionB = sid('remote-hv-inactive-purge');
    remoteProjectsStore.setDeviceSessions(deviceId, 'Mac Remote', [
      { id: sessionA } as never,
      { id: sessionB } as never,
    ]);
    const putMessages = vi.fn(async () => ({ ok: true, invalidation: 0 }));
    const getMessages = vi.fn(async () => ({
      messages: [],
      historyView: null,
      invalidation: 0,
      ownerToken: 'owner-token',
      accountCounter: 0,
    }));
    const pageFor = (sessionId: string) => ({
      version: 1,
      items: [
        {
          type: 'messages',
          key: `msg-${sessionId}`,
          messages: [dbMessage(sessionId, 'm1', 'hello remote', BASE_TIME.toISOString())],
        },
      ],
      hasMore: false,
      nextCursor: null,
    });
    const invoke = vi.fn(async (_dev: string, channel: string, args: unknown[]) => {
      if (channel === 'local-db:messages:view') return pageFor(String(args[0]));
      if (channel === 'local-db:sessions:get') {
        return {
          agentKind: 'cc',
          remoteHostId: null,
          sdkSessionId: null,
          fastMode: false,
          contextTokens: 0,
          contextWindow: 0,
          totalCostUsd: 0,
        };
      }
      if (channel === 'maker:input:get-projection') {
        return {
          sessionId: String(args[0]),
          pendingQueue: [],
          steeringQueueClientIds: [],
          queuePaused: false,
          queueExpanded: false,
          queueInteractionLocks: [],
          queueEditLocks: [],
          queueAbortPending: false,
          error: null,
          recovery: null,
          errorRetryText: null,
        };
      }
      return undefined;
    });
    vi.stubGlobal('window', {
      electronAPI: {
        deviceLink: {
          invoke,
          mirrorCache: { getMessages, putMessages },
        },
      },
    });

    const leaveA = enter(sessionA);
    makerChatStore.ensureInitialMessages(sessionA);
    await flushPromises(16);
    expect(getRemoteHistoryView(sessionA)).toBeDefined();

    invalidateLiveIngressForDataOwnerBoundary();
    expect(getRemoteHistoryView(sessionA)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(putMessages).not.toHaveBeenCalled();
    leaveA();

    const leaveB = enter(sessionB);
    makerChatStore.ensureInitialMessages(sessionB);
    await flushPromises(16);
    const viewB = getRemoteHistoryView(sessionB);
    expect(viewB).toBeDefined();
    leaveB();
    viewB!.applyPrefetchedSnapshot({
      ...viewB!.getSnapshot(),
      readReceipt: { run: 'bg-run', order: 1 },
    });
    makerChatStore.purgeSession(sessionB);
    expect(getRemoteHistoryView(sessionB)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(putMessages).not.toHaveBeenCalled();
  });

  it('compacts off-viewport persisted tool payloads during scrolled-away deep reading without altering visible window', async () => {
    const sessionId = sid('deep-reading-compact');
    const hugeBody = 'X'.repeat(50_000);
    const rows: Message[] = [];
    for (let i = 0; i < 1500; i += 1) {
      const createdAt = new Date(BASE_TIME.getTime() + i * 1000).toISOString();
      if (i === 4 || i === 50 || i === 1100) {
        rows.push(
          dbToolUseMessage(
            sessionId,
            `write-${i}`,
            'Write',
            { file_path: `/repo/src/f-${i}.ts`, content: hugeBody },
            createdAt,
          ),
        );
      } else if (i === 5 || i === 51 || i === 1101) {
        rows.push(
          dbToolResultMessage(
            sessionId,
            `write-res-${i}`,
            `tool-write-${i - 1}`,
            'ok',
            createdAt,
          ),
        );
      } else {
        rows.push(dbMessage(sessionId, `m-${i}`, `text-${i}`, createdAt));
      }
    }

    vi.mocked(messageService.list).mockResolvedValueOnce(rows);
    const leave = enter(sessionId);
    makerChatStore.ensureInitialMessages(sessionId);
    await flushPromises(10);

    saveSessionScroll(sessionId, {
      windowAnchorKey: null,
      viewportTopKey: 'msg-client-m-10',
      messageClientId: 'client-m-10',
      offset: 0,
      isNearBottom: false,
      windowFloorClientId: 'client-m-10',
    });
    updateRenderWindowFloor(sessionId, 'client-m-10', 'view-deep');
    try {
      vi.advanceTimersByTime(31_000);
      const messages = makerChatStore.getSnapshot(sessionId).messages;
      expect(messages).toHaveLength(1500);
      expect(messages.find((m) => m.clientId === 'client-write-4')?.payloadCompacted).toBe(true);
      expect(messages.find((m) => m.clientId === 'client-write-50')?.payloadCompacted).not.toBe(true);
      expect(messages.find((m) => m.clientId === 'client-write-1100')?.payloadCompacted).not.toBe(true);
    } finally {
      clearRenderWindowFloor(sessionId, 'view-deep');
      clearSessionScroll(sessionId);
      leave();
    }
  });

  it('trims ancient prefix beyond the 1000-message lookback cushion when deep reading far into history', async () => {
    const view = await readingWindow('ultra-deep-reading', 2600);
    saveSessionScroll(view.id, {
      windowAnchorKey: null,
      viewportTopKey: 'msg-client-1400',
      messageClientId: 'client-1400',
      offset: 0,
      isNearBottom: false,
      windowFloorClientId: 'client-1400',
    });
    updateRenderWindowFloor(view.id, 'client-1400', 'view-ultra');
    try {
      vi.advanceTimersByTime(31_000);
      const messages = makerChatStore.getSnapshot(view.id).messages;
      expect(messages).toHaveLength(2200);
      expect(messages[0]?.clientId).toBe('client-400');
      expect(messages.some((m) => m.clientId === 'client-1400')).toBe(true);
      expect(messages.at(-1)?.clientId).toBe('client-2599');
    } finally {
      clearRenderWindowFloor(view.id, 'view-ultra');
      clearSessionScroll(view.id);
      view.leave();
    }
  });

  it('keeps local HistoryViewController and mirrored messages bounded across sustained sliding pages', async () => {
    const sessionId = sid('local-hv-bounded');
    const totalMessages = 420;
    const allDbRows = Array.from({ length: totalMessages }, (_, i) =>
      dbMessage(
        sessionId,
        `turn-${i}`,
        `message-${i}`,
        new Date(BASE_TIME.getTime() + i * 1000).toISOString(),
      ),
    );
    let visibleCount = 20;
    const historyView = vi.fn(async (_sid: string, opts?: { before?: string }) => {
      const end = opts?.before ? Number(opts.before.replace('before-', '')) : visibleCount;
      const start = Math.max(0, end - 20);
      return {
        version: 1 as const,
        items: allDbRows.slice(start, end).map((row) => ({
          type: 'messages' as const,
          key: `msg-${row.clientId}`,
          messages: [row],
        })),
        hasMore: start > 0,
        nextCursor: start > 0 ? `before-${start}` : null,
      };
    });
    vi.stubGlobal('window', {
      electronAPI: {
        localDb: {
          messages: {
            historyView,
            workDetails: vi.fn(async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null })),
          },
        },
      },
    });

    const leave = enter(sessionId);
    makerChatStore.ensureInitialMessages(sessionId);
    await flushPromises(16);
    const view = getRemoteHistoryView(sessionId);
    expect(view).toBeDefined();

    try {
      for (visibleCount = 30; visibleCount <= totalMessages; visibleCount += 10) {
        const floorIndex = Math.max(0, visibleCount - 80);
        const floorClientId = `client-turn-${floorIndex}`;
        updateRenderWindowFloor(sessionId, floorClientId, 'view-main');
        saveSessionScroll(sessionId, {
          windowAnchorKey: null,
          viewportTopKey: `msg-${floorClientId}`,
          messageClientId: floorClientId,
          offset: 0,
          isNearBottom: true,
          windowFloorClientId: floorClientId,
        });
        await view!.refresh();
        await flushPromises(8);
      }

      vi.advanceTimersByTime(31_000);
      await flushPromises(8);

      const hvItems = view!.getSnapshot().items;
      expect(hvItems.length).toBeGreaterThanOrEqual(80);
      expect(hvItems.length).toBeLessThanOrEqual(120);
      expect(hvItems.some((item) => item.key === 'msg-client-turn-340')).toBe(true);
      expect(view!.getSnapshot().hasMore).toBe(true);
      expect(view!.getSnapshot().nextCursor).toMatch(/^before-\d+$/);
      expect(makerChatStore.getSnapshot(sessionId).messages.length).toBeLessThanOrEqual(220);

      await view!.refresh();
      await flushPromises(8);
      expect(makerChatStore.getSnapshot(sessionId).messages.length).toBeLessThanOrEqual(220);
    } finally {
      clearRenderWindowFloor(sessionId, 'view-main');
      clearSessionScroll(sessionId);
      leave();
    }
  });

  it('keeps local HistoryViewController items above 400 intact while actively reading item 10 or when floor is unreported', async () => {
    const sessionId = sid('local-hv-deep-protect');
    const allDbRows = Array.from({ length: 440 }, (_, i) =>
      dbMessage(
        sessionId,
        `deep-${i}`,
        `message-${i}`,
        new Date(BASE_TIME.getTime() + i * 1000).toISOString(),
      ),
    );
    let visibleCount = 20;
    const historyView = vi.fn(async (_sid: string, opts?: { before?: string }) => {
      const end = opts?.before ? Number(opts.before.replace('before-', '')) : visibleCount;
      const start = Math.max(0, end - 20);
      return {
        version: 1 as const,
        items: allDbRows.slice(start, end).map((row) => ({
          type: 'messages' as const,
          key: `msg-${row.clientId}`,
          messages: [row],
        })),
        hasMore: start > 0,
        nextCursor: start > 0 ? `before-${start}` : null,
      };
    });
    vi.stubGlobal('window', {
      electronAPI: {
        localDb: {
          messages: {
            historyView,
            workDetails: vi.fn(async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null })),
          },
        },
      },
    });

    const leave = enter(sessionId);
    makerChatStore.ensureInitialMessages(sessionId);
    await flushPromises(16);
    const view = getRemoteHistoryView(sessionId);
    expect(view).toBeDefined();

    try {
      for (visibleCount = 30; visibleCount <= 420; visibleCount += 10) {
        await view!.refresh();
      }
      expect(view!.getSnapshot().items).toHaveLength(420);

      updateRenderWindowFloor(sessionId, 'client-deep-10', 'view-deep-hv');
      saveSessionScroll(sessionId, {
        windowAnchorKey: null,
        viewportTopKey: 'msg-client-deep-10',
        messageClientId: 'client-deep-10',
        offset: 0,
        isNearBottom: false,
        windowFloorClientId: 'client-deep-10',
      });

      visibleCount = 440;
      await view!.refresh();
      expect(view!.getSnapshot().items).toHaveLength(440);
      expect(view!.getSnapshot().items[10]?.key).toBe('msg-client-deep-10');
    } finally {
      clearRenderWindowFloor(sessionId, 'view-deep-hv');
      clearSessionScroll(sessionId);
      leave();
    }
  });

  it('preserves deep-reading prefix for disconnected raw-history remote sessions and trims once reconnected', async () => {
    const deviceId = 'remote-raw-deep-host';
    const sessionId = sid('remote-raw-deep');
    const remoteScrollKey = sessionScrollKey(sessionId, deviceId);
    const total = 2600;
    const rows = Array.from({ length: total }, (_, i) =>
      dbMessage(
        sessionId,
        `raw-deep-${i}`,
        `msg-${i}`,
        new Date(BASE_TIME.getTime() + i * 1000).toISOString(),
      ),
    );
    remoteProjectsStore.setDeviceSessions(deviceId, 'Mac Remote', [{ id: sessionId } as never]);
    const invoke = vi.fn(async (_dev: string, channel: string) => {
      if (channel === 'local-db:messages:view') throw new Error('[UNSUPPORTED_CAPABILITY] unavailable');
      if (channel === 'local-db:messages:list') return rows;
      if (channel === 'local-db:sessions:get') {
        return {
          agentKind: 'cc',
          remoteHostId: null,
          sdkSessionId: null,
          fastMode: false,
          contextTokens: 0,
          contextWindow: 0,
          totalCostUsd: 0,
        };
      }
      if (channel === 'maker:input:get-projection') {
        return {
          sessionId,
          pendingQueue: [],
          steeringQueueClientIds: [],
          queuePaused: false,
          queueExpanded: false,
          queueInteractionLocks: [],
          queueEditLocks: [],
          queueAbortPending: false,
          error: null,
          recovery: null,
          errorRetryText: null,
        };
      }
      return [];
    });
    vi.stubGlobal('window', {
      electronAPI: {
        deviceLink: { invoke },
      },
    });

    const leave = enter(sessionId);
    makerChatStore.ensureInitialMessages(sessionId);
    await flushPromises(16);
    expect(getRemoteHistoryView(sessionId)).toBeUndefined();
    expect(makerChatStore.getSnapshot(sessionId).messages).toHaveLength(total);

    updateRenderWindowFloor(remoteScrollKey, 'client-raw-deep-1400', 'view-remote-deep');
    saveSessionScroll(remoteScrollKey, {
      windowAnchorKey: null,
      viewportTopKey: 'msg-client-raw-deep-1400',
      messageClientId: 'client-raw-deep-1400',
      offset: 0,
      isNearBottom: false,
      windowFloorClientId: 'client-raw-deep-1400',
    });

    try {
      remoteProjectsStore.markDeviceDisconnected(deviceId);
      vi.advanceTimersByTime(31_000);
      expect(makerChatStore.getSnapshot(sessionId).messages).toHaveLength(total);
      expect(makerChatStore.getSnapshot(sessionId).messages[0]?.clientId).toBe('client-raw-deep-0');
      expect(await makerChatStore.loadOlderMessages(sessionId, false, 1)).toBe(false);

      remoteProjectsStore.setDeviceSessions(deviceId, 'Mac Remote', [{ id: sessionId } as never]);
      vi.advanceTimersByTime(31_000);
      const trimmed = makerChatStore.getSnapshot(sessionId).messages;
      expect(trimmed).toHaveLength(2200);
      expect(trimmed[0]?.clientId).toBe('client-raw-deep-400');
      expect(trimmed[1000]?.clientId).toBe('client-raw-deep-1400');
    } finally {
      clearRenderWindowFloor(remoteScrollKey, 'view-remote-deep');
      clearSessionScroll(remoteScrollKey);
      leave();
    }
  });
});
