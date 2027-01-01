import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentInputProjection, AgentInputQueuedMessage } from '../../shared/agentInputQueue';
import type { Message } from '@/lib/ccAgent.types';
import { AgentTaskCard } from '@/components/chat/AgentTaskCard';
import { buildMessageStreamRenderProjection } from '@/components/chat/MessageStream';
import {
  __testing as dataOwnerTesting,
  setDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';

vi.mock('@/lib/messageService', () => ({
  list: vi.fn(async () => []),
  around: vi.fn(async () => []),
  create: vi.fn(async () => ({}) as unknown),
  updateContent: vi.fn(async () => ({}) as unknown),
}));
vi.mock('@/lib/sessionService', () => ({
  get: vi.fn(async () => {
    throw new Error('[NOT_FOUND] Session 不存在');
  }),
  update: vi.fn(async () => ({})),
  touchUserSend: vi.fn(async () => ({})),
}));
vi.mock('@/lib/sessionsBus', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/sessionsBus')>(),
  emitPatch: vi.fn(),
}));
vi.mock('@/lib/userPromptStore', () => ({ getUserPrompt: () => '', getUserPromptRevision: () => undefined }));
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

import { makerChatStore, getRemoteHistoryView, type HistoryChatMessage } from '@/lib/makerChatStore';
import { listSessionBackgroundTasksFor } from '@/lib/makerTransport';
import * as sessionService from '@/lib/sessionService';
import * as messageService from '@/lib/messageService';
import { toast } from '@/lib/toast';
import {
  HistoryViewHandoff,
  historyViewLeaves,
  historyWorkSummaries,
  projectHistoryView,
  renderHistoryView,
} from '@cindy/maker-shared/message-window';
import { projectRemoteUsers } from '@/lib/remoteUserHandoff';
import { collectLastTurnPaths } from '@/features/right-sidebar/lib/lastTurnChangedFiles';
import { listSessionTasks } from '@/features/right-sidebar/plugins/background-tasks/listSessionTasks';

const OWNER_STAMP = { dataOwnerId: 'test-owner', ownerGeneration: 0 } as const;
const WD = 'C:\\workspace';

function emptyProjection(sessionId: string, patch: Partial<AgentInputProjection> = {}): AgentInputProjection {
  return {
    sessionId, pendingQueue: [], steeringQueueClientIds: [], queuePaused: false,
    queueExpanded: false, queueInteractionLocks: [], queueEditLocks: [], queueAbortPending: false,
    error: null, recovery: null, errorRetryText: null, credentialSwitchWait: null,
    ...patch,
  };
}

function dbMessage(sessionId: string, clientId: string, content: string, createdAt: string, role: Message['role']): Message {
  return { id: `db-${clientId}`, clientId, sessionId, role, content, toolUseId: null, agentMeta: null, createdAt };
}

const rowsBySession = new Map<string, Message[]>();
let onPatchedCb: Parameters<typeof window.electronAPI.localDb.sessionsPush.onPatched>[0] | null = null;
let onCreatedCb: ((data: unknown, ownerStamp?: unknown) => void) | null = null;
let onEventCb: ((data: unknown, ownerStamp?: unknown) => void) | null = null;
let onActivityCb: ((data: unknown) => void) | null = null;
let onStatusCb: ((data: unknown, ownerStamp?: unknown) => void) | null = null;
let onProjectionCb: ((data: unknown, ownerStamp?: unknown) => void) | null = null;
const enqueue = vi.fn(async (sessionId: string, _item: AgentInputQueuedMessage) => emptyProjection(sessionId));
const steer = vi.fn(async (_sessionId: string, _item: AgentInputQueuedMessage) => true);

function persist(message: Message): void {
  rowsBySession.set(message.sessionId, [...(rowsBySession.get(message.sessionId) ?? []), message]);
  onCreatedCb?.({ sessionId: message.sessionId, message }, OWNER_STAMP);
}

function persistQueued(sessionId: string, item: AgentInputQueuedMessage, createdAt: string): void {
  persist(dbMessage(sessionId, item.clientId, item.text, createdAt, 'user'));
}

function completedWork(sessionId: string, size: number) {
  const tool = { ...dbMessage(sessionId, 'read', '', '2026-09-28T00:00:02.000Z', 'tool_use'),
    content: { toolName: 'Read', input: { file_path: 'large.txt' }, toolUseId: 'tool-read' }, toolUseId: 'tool-read' };
  const result = { ...dbMessage(sessionId, 'result', 'x'.repeat(size), '2026-09-28T00:00:03.000Z', 'tool_result'), toolUseId: 'tool-read' };
  persist(tool);
  persist(result);
  persist({ ...dbMessage(sessionId, 'finished', 'Done', '2026-09-28T00:00:04.000Z', 'assistant'), agentMeta: { turnCompleted: true } });
  return { tool, result };
}

function installElectronApi(): void {
  const fanOut = () => () => () => {};
  (globalThis as { window?: unknown }).window = {
    electronAPI: {
      maker: {
        onEvent: (cb: NonNullable<typeof onEventCb>) => {
          onEventCb = cb;
          return () => { onEventCb = null; };
        },
        onSessionBackgroundActivityChanged: (cb: NonNullable<typeof onActivityCb>) => {
          onActivityCb = cb;
          return () => { onActivityCb = null; };
        },
        onStatusChanged: (cb: NonNullable<typeof onStatusCb>) => {
          onStatusCb = cb;
          return () => { onStatusCb = null; };
        },
        onInputProjection: (cb: (data: unknown, ownerStamp?: unknown) => void) => {
          onProjectionCb = cb;
          return () => { onProjectionCb = null; };
        },
        onInteractionRequest: fanOut(),
        onInteractionDismissed: fanOut(),
        autoTitle: vi.fn(async () => ({ applied: true, done: true })),
        getPendingInteractions: vi.fn(async () => []),
        closeSession: vi.fn(async () => {}),
        input: {
          clearSession: vi.fn(async (s: string) => emptyProjection(s)),
          enqueue,
          steer,
          getProjection: vi.fn(async (s: string) => emptyProjection(s)),
        },
      },
      localDb: {
        sessionsPush: {
          onPatched: (cb: NonNullable<typeof onPatchedCb>) => {
            onPatchedCb = cb;
            return () => { onPatchedCb = null; };
          },
        },
        messages: {
          onCreated: (cb: (data: unknown, ownerStamp?: unknown) => void) => {
            onCreatedCb = cb;
            return () => { onCreatedCb = null; };
          },
          historyView: vi.fn(async (sessionId: string) => {
            const rows = (rowsBySession.get(sessionId) ?? []).slice(-20);
            return { version: 1, items: projectHistoryView(rows, false), hasMore: false, nextCursor: null };
          }),
          workDetails: vi.fn(async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null })),
        },
      },
      onUsageMessageTurnCost: fanOut(),
      deviceLink: {
        invoke: vi.fn(async () => null),
        onRemotePush: fanOut(),
        onStatusChanged: fanOut(),
        onPresenceChanged: fanOut(),
      },
    },
  };
}

function renderedClientIds(sessionId: string): string[] {
  const view = getRemoteHistoryView(sessionId)!;
  const snapshot = view.getSnapshot();
  const historyIds = new Set(historyViewLeaves(snapshot.items).flatMap((item) =>
    item.type === 'messages' ? item.messages.map((row) => row.clientId) : []));
  for (const detail of snapshot.details.values()) for (const row of detail.messages) historyIds.add(row.clientId);
  const live = projectRemoteUsers(makerChatStore.getSnapshot(sessionId).messages, historyIds)
    .map((row) => ({ ...row, id: row.id ?? row.clientId, createdAt: row.createdAt ?? '' })) as HistoryChatMessage[];
  const handoff = new HistoryViewHandoff<HistoryChatMessage>((row) => row.isStreaming === true);
  return renderHistoryView<HistoryChatMessage, string>({
    view, snapshot, liveMessages: live, streaming: false,
    isLive: (row) => row.isStreaming === true,
    pendingHandoff: handoff.reconcile(snapshot, live).pending,
    precedingAssistantIds: row => row.awaitingPrecedingAssistantIds ?? row.localSendPrecedingClientIds,
    isLocalMessage: (row) => row.isLocalSystemCard === true,
    isLocalUser: (row) => row.role === 'user'
      && (row.isPendingPersist === true || !!row.blockedByGhost || !!row.localSendPrecedingClientIds),
    build: (rows) => rows.map((row) => row.clientId),
    structure: {
      placeholder: summary => ({
        id: summary.firstMessageId,
        clientId: summary.anchorClientId ?? summary.key,
        role: 'thinking',
        content: '',
        createdAt: new Date(summary.startedAtMs).toISOString(),
      }),
      children: () => undefined,
      sourceIds: () => [],
      rebuild: (item) => item,
    },
  });
}

function messageStreamTimeline(sessionId: string, handoff: HistoryViewHandoff<HistoryChatMessage>): string[] {
  const view = getRemoteHistoryView(sessionId)!;
  const snapshot = view.getSnapshot();
  const state = makerChatStore.getSnapshot(sessionId);
  const live = state.messages.map(row => ({
    ...row, id: row.id ?? row.clientId, createdAt: row.createdAt ?? '',
  }));
  return buildMessageStreamRenderProjection({
    historyView: view, historySnapshot: snapshot, historyLiveMessages: live,
    isSessionStreaming: state.isStreaming, handoff: handoff.reconcile(snapshot, live),
    generatedFilesItemCache: new Map(),
    buildRaw: () => { throw new Error('Ready history must use the MessageStream history projection'); },
  }).items.map(item => item.type === 'work_group' ? 'work' : item.type === 'message' ? item.message.clientId : item.key);
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
let n = 0;
const sid = () => `local-echo-${n++}`;

async function openSession(sessionId: string): Promise<void> {
  rowsBySession.set(sessionId, [
    dbMessage(sessionId, 'old-user', 'old question', '2026-09-28T00:00:00.000Z', 'user'),
    dbMessage(sessionId, 'old-answer', 'old answer', '2026-09-28T00:00:01.000Z', 'assistant'),
  ]);
  makerChatStore.enterView(sessionId);
  makerChatStore.ensureInitialMessages(sessionId);
  await flush(); await flush();
  expect(getRemoteHistoryView(sessionId)?.getSnapshot().ready).toBe(true);
}

beforeEach(() => {
  dataOwnerTesting.reset();
  setDataOwnerGeneration(OWNER_STAMP.dataOwnerId, OWNER_STAMP.ownerGeneration);
  rowsBySession.clear();
  installElectronApi();
  makerChatStore.initGlobalListeners();
});

afterEach(() => {
  makerChatStore.__teardownGlobalListeners();
  delete (globalThis as { window?: unknown }).window;
  vi.clearAllMocks();
  dataOwnerTesting.reset();
});

describe('local history during clear', () => {
  const clearedAt = '2026-09-28T00:00:01.000Z';
  const afterClear = (s: string) => dbMessage(s, 'new', 'After clear', '2026-09-28T00:00:01.001Z', 'user');

  it.each(['timeout', 'reenter', 'slow'] as const)('recovers a local older read after %s without crossing the clear boundary', async outcome => {
    const s = sid();
    await openSession(s);
    const read = vi.mocked(window.electronAPI.localDb.messages.historyView);
    const latest = dbMessage(s, 'latest', 'Latest', '2026-09-28T00:00:02.000Z', 'user');
    const tail = { version: 1 as const, items: projectHistoryView([latest], false), hasMore: true, nextCursor: latest.id };
    const older = { ...tail, items: projectHistoryView([...rowsBySession.get(s)!, afterClear(s)], false), nextCursor: 'hidden' };
    const stalled = Promise.withResolvers<typeof tail>();
    const retry = Promise.withResolvers<typeof tail>();
    try {
      read.mockResolvedValue(tail);
      onPatchedCb?.({ sessionId: s, patch: { clearedAt } }, OWNER_STAMP);
      await flush();
      vi.useFakeTimers();
      const pages = read.mock.calls;
      const olderCalls = () => pages.filter(call => call[1]?.before);
      read.mockReturnValueOnce(stalled.promise);
      const first = makerChatStore.loadOlderMessages(s).catch(error => String(error));
      await vi.advanceTimersByTimeAsync(40_000);
      expect(makerChatStore.getSnapshot(s).isLoadingMore).toBe(true);
      if (outcome === 'slow') {
        stalled.resolve(older);
        expect(await first).toBe(true);
        expect(olderCalls()).toHaveLength(1);
      } else {
        if (outcome === 'reenter') {
          makerChatStore.leaveView(s);
          makerChatStore.enterView(s);
          makerChatStore.ensureInitialMessages(s);
          await vi.advanceTimersByTimeAsync(1);
          expect(pages.at(-1)?.[1]?.before).toBeUndefined();
          expect(await first).toBe(false);
        } else {
          await vi.advanceTimersByTimeAsync(80_000);
          expect(makerChatStore.getSnapshot(s).isLoadingMore).toBe(false);
          expect(await first).toContain('INVOKE_TIMEOUT');
        }
        expect(renderedClientIds(s)).toEqual(['latest']);
        expect(makerChatStore.getSnapshot(s)).toMatchObject({ hasMoreMessages: true, oldestMessageId: latest.id });
        expect(await makerChatStore.loadOlderMessages(s, true)).toBe(false);
        expect(olderCalls()).toHaveLength(1);
        read.mockReturnValueOnce(retry.promise);
        const requests = Array.from({ length: 4 }, () => makerChatStore.loadOlderMessages(s));
        expect(olderCalls().map(call => call[1]?.before)).toEqual([latest.id, latest.id]);
        expect(olderCalls()[1][1]).toMatchObject({ retryPending: true });
        retry.resolve(older);
        expect(await Promise.all(requests)).toEqual([true, true, true, true]);
        if (outcome === 'reenter') stalled.reject(new Error('late failure'));
        else stalled.resolve({ ...tail, items: projectHistoryView([dbMessage(s, 'stale', 'Stale', '2026-09-28T00:00:01.500Z', 'user')], false) });
        await vi.advanceTimersByTimeAsync(1);
        expect(getRemoteHistoryView(s)?.getSnapshot().error).toBeNull();
      }
      expect(renderedClientIds(s)).toEqual(['new', 'latest']);
      expect(makerChatStore.getSnapshot(s)).toMatchObject({ isLoadingMore: false, hasMoreMessages: false });
    } finally {
      vi.useRealTimers();
      makerChatStore.purgeSession(s);
    }
  });

  it('isolates simultaneous local older reads with the same cursor when one view leaves', async () => {
    const a = sid();
    const b = sid();
    const read = vi.mocked(window.electronAPI.localDb.messages.historyView);
    const tail = (s: string) => ({
      version: 1 as const, items: projectHistoryView([dbMessage(s, 'tail', 'Tail', '2026-09-28T00:00:02.000Z', 'user')], false),
      hasMore: true, nextCursor: 'db-tail',
    });
    read.mockImplementation(async s => tail(s));
    await openSession(a);
    await openSession(b);
    const abandoned = Promise.withResolvers<ReturnType<typeof tail>>();
    const other = Promise.withResolvers<ReturnType<typeof tail>>();
    try {
      read.mockReturnValueOnce(abandoned.promise).mockReturnValueOnce(other.promise);
      const first = makerChatStore.loadOlderMessages(a);
      const second = makerChatStore.loadOlderMessages(b);
      makerChatStore.leaveView(a);
      await flush();
      expect(makerChatStore.getSnapshot(a).isLoadingMore).toBe(false);
      expect(makerChatStore.getSnapshot(b).isLoadingMore).toBe(true);
      abandoned.resolve({ ...tail(a), items: projectHistoryView([afterClear(a)], false), nextCursor: 'stale' });
      expect(await first).toBe(false);
      expect(renderedClientIds(a)).toEqual(['tail']);
      expect(renderedClientIds(b)).toEqual(['tail']);
      other.resolve({ ...tail(b), items: projectHistoryView(rowsBySession.get(b)!, false), nextCursor: 'older' });
      expect(await second).toBe(true);
      expect(renderedClientIds(b)).toEqual(['old-user', 'old-answer', 'tail']);
      expect(makerChatStore.getSnapshot(b).oldestMessageId).toBe('older');
      expect(read.mock.calls.filter(call => call[1]?.before)).toHaveLength(2);
    } finally {
      makerChatStore.purgeSession(a);
      makerChatStore.purgeSession(b);
    }
  });

  it('retries the failed older page with the same cursor and stops at the clear boundary', async () => {
    const s = sid();
    await openSession(s);
    try {
      const read = vi.mocked(window.electronAPI.localDb.messages.historyView);
      const latest = dbMessage(s, 'latest', 'Latest', '2026-09-28T00:00:02.000Z', 'user');
      read.mockResolvedValueOnce({
        version: 1, items: projectHistoryView([latest], false), hasMore: true, nextCursor: latest.id,
      });
      onPatchedCb?.({ sessionId: s, patch: { clearedAt } }, OWNER_STAMP);
      await flush();
      const failed = Promise.withResolvers<Awaited<ReturnType<typeof read>>>();
      read.mockReturnValueOnce(failed.promise);
      const pending = makerChatStore.loadOlderMessages(s);
      expect(makerChatStore.getSnapshot(s).isLoadingMore).toBe(true);
      failed.reject(new Error('temporary failure'));
      await expect(pending).rejects.toThrow('temporary failure');
      expect(makerChatStore.getSnapshot(s)).toMatchObject({ isLoadingMore: false, hasMoreMessages: true });
      expect(renderedClientIds(s)).toEqual(['latest']);
      read.mockResolvedValueOnce({
        version: 1, items: projectHistoryView([...rowsBySession.get(s)!, afterClear(s)], false),
        hasMore: true, nextCursor: 'hidden',
      });
      await expect(makerChatStore.loadOlderMessages(s)).resolves.toBe(true);
      expect(read.mock.calls.slice(-2).map(call => call[1]?.before)).toEqual([latest.id, latest.id]);
      expect(renderedClientIds(s)).toEqual(['new', 'latest']);
      expect(makerChatStore.getSnapshot(s)).toMatchObject({ isLoadingMore: false, hasMoreMessages: false });
    } finally {
      makerChatStore.purgeSession(s);
    }
  });

  it.each(['patch-only', 'projection-first'])('applies another window’s clear to just its local history (%s)', async order => {
    const s = sid();
    const other = sid();
    await openSession(s);
    await openSession(other);
    try {
      const read = vi.mocked(window.electronAPI.localDb.messages.historyView);
      const patch = { sessionId: s, patch: { clearedAt } };
      onPatchedCb?.(patch, { ...OWNER_STAMP, ownerGeneration: 1 });
      onPatchedCb?.({ sessionId: s, patch: { clearedAt: 'invalid' } }, OWNER_STAMP);
      expect(renderedClientIds(s)).toEqual(['old-user', 'old-answer']);
      if (order === 'projection-first') {
        onProjectionCb?.(emptyProjection(s, { clearBoundaryMs: Date.parse(clearedAt) }), OWNER_STAMP);
        persist(afterClear(s));
      } else {
        rowsBySession.set(s, [afterClear(s)]);
      }
      onPatchedCb?.(patch, OWNER_STAMP);
      expect(makerChatStore.getSnapshot(s).messages.map(row => row.clientId))
        .toEqual(order === 'projection-first' ? ['new'] : []);
      onPatchedCb?.(patch, OWNER_STAMP);
      onPatchedCb?.({ sessionId: s, patch: { clearedAt: '2026-09-28T00:00:00.000Z' } }, OWNER_STAMP);
      await flush();
      expect(renderedClientIds(s)).toEqual(['new']);
      expect(renderedClientIds(other)).toEqual(['old-user', 'old-answer']);
      expect(read).toHaveBeenCalledTimes(3);
      expect(window.electronAPI.maker.input.clearSession).not.toHaveBeenCalled();
      expect(window.electronAPI.maker.closeSession).not.toHaveBeenCalled();
      expect(sessionService.update).not.toHaveBeenCalled();
    } finally {
      makerChatStore.purgeSession(s);
      makerChatStore.purgeSession(other);
    }
  });

  it.each(['before', 'after'])('drops only the cleared tasks when another window clears %s the next task starts', async order => {
    const s = sid();
    await openSession(s);
    const task = (taskId: string, createdAt: string) => makerChatStore.__applyStreamEventForTest(s, {
      sessionId: s, type: 'agent_task_update', source: 'codex',
      data: { provider: 'codex', taskId, parentToolUseId: `tool-${taskId}`, status: 'completed', title: taskId, createdAt, updatedAt: createdAt },
    });
    const listed = () => {
      const { messages, taskUpdates } = makerChatStore.getSnapshot(s);
      return listSessionTasks({ messages: messages as unknown as Message[], taskUpdates, isSessionStreaming: true })
        .completed.map(row => row.taskId);
    };
    const next = () => task('new-task', '2026-09-28T00:00:01.001Z');
    try {
      task('old-task', '2026-09-28T00:00:00.500Z');
      task('edge-task', clearedAt);
      if (order === 'after') next();
      expect(listed()).toContain('old-task');
      rowsBySession.set(s, [afterClear(s)]);
      onPatchedCb?.({ sessionId: s, patch: { clearedAt } }, OWNER_STAMP);
      await flush();
      if (order === 'before') next();
      expect(listed()).toEqual(['new-task']);
      expect(renderedClientIds(s)).toEqual(['new']);
    } finally {
      makerChatStore.purgeSession(s);
    }
  });

  describe('agent tasks from before another window cleared', () => {
    const agentTask = (s: string, status: string) => makerChatStore.__applyStreamEventForTest(s, {
      sessionId: s, type: 'agent_task_update', source: 'claude-code',
      data: { provider: 'claude-code', taskId: 'agent', parentToolUseId: 'tool-agent', taskType: 'local_agent', status, title: 'agent',
        ...(status === 'running' ? { createdAt: '2026-09-28T00:00:00.500Z' } : {}) },
    });
    const mainTurn = (s: string, isRunning: boolean) => onEventCb?.({ sessionId: s, event: {
      type: 'status', source: 'claude-code',
      data: { isRunning, status: isRunning ? 'Working' : 'Done', startedAt: isRunning ? Date.parse(clearedAt) : null },
    } }, OWNER_STAMP);
    const clearElsewhere = (s: string) => onPatchedCb?.({ sessionId: s, patch: { clearedAt } }, OWNER_STAMP);
    const activity = (s: string) => {
      const { messages, taskUpdates } = makerChatStore.getSnapshot(s);
      const { running } = listSessionTasks({ messages: messages as unknown as Message[], taskUpdates, isSessionStreaming: false });
      return { running: running.map(row => row.taskId), busy: makerChatStore.hasBackgroundAgentWork(s),
        wakes: makerChatStore.capturePendingWakeBridge(s).count };
    };

    it.each([true, false])('keeps a running task active until it really ends (main turn running: %s)', async isRunning => {
      const s = sid();
      await openSession(s);
      try {
        mainTurn(s, isRunning);
        agentTask(s, 'running');
        clearElsewhere(s);
        expect(activity(s)).toEqual({ running: ['agent'], busy: true, wakes: 0 });
        agentTask(s, 'completed');
        agentTask(s, 'completed');
        expect(activity(s)).toEqual({ running: [], busy: true, wakes: 1 });
      } finally {
        makerChatStore.purgeSession(s);
      }
    });

    it('settles a kept task when its runtime closes', async () => {
      const s = sid();
      await openSession(s);
      try {
        agentTask(s, 'running');
        clearElsewhere(s);
        expect(activity(s).busy).toBe(true);
        onStatusCb?.({ sessionId: s, status: 'closed' }, OWNER_STAMP);
        expect(activity(s)).toEqual({ running: [], busy: false, wakes: 0 });
      } finally {
        makerChatStore.purgeSession(s);
      }
    });

    it.each(['completed', 'failed'])('does not wait again for a repeated %s receipt but still tracks a real rerun', async status => {
      const s = sid();
      await openSession(s);
      try {
        agentTask(s, 'running');
        agentTask(s, status);
        mainTurn(s, true);
        mainTurn(s, false);
        expect(activity(s)).toEqual({ running: [], busy: false, wakes: 0 });
        clearElsewhere(s);
        agentTask(s, status);
        expect(activity(s)).toEqual({ running: [], busy: false, wakes: 0 });
        agentTask(s, 'running');
        expect(activity(s)).toEqual({ running: ['agent'], busy: true, wakes: 0 });
        agentTask(s, status);
        expect(activity(s)).toEqual({ running: [], busy: true, wakes: 1 });
      } finally {
        makerChatStore.purgeSession(s);
      }
    });
  });

  describe('agent tasks across clears while the runtime stays open', () => {
    const at = (offset: number) => new Date(Date.parse(clearedAt) + offset).toISOString();
    const report = (s: string, taskId: string, status: string, data: Record<string, unknown> = {}) => onEventCb?.({ sessionId: s, event: {
      type: 'agent_task_update', source: data.provider ?? 'claude-code',
      data: { provider: 'claude-code', taskId, parentToolUseId: `tool-${taskId}`, status, title: taskId, ...data },
    } }, OWNER_STAMP);
    const start = (s: string, taskId: string, offset: number) => report(s, taskId, 'running', { taskType: 'local_agent', createdAt: at(offset) });
    const wakeTurn = (s: string) => {
      for (const isRunning of [true, false]) onEventCb?.({ sessionId: s, event: { type: 'status', source: 'claude-code',
        data: { isRunning, status: isRunning ? 'Working' : 'Done', startedAt: isRunning ? Date.parse(clearedAt) : null } } }, OWNER_STAMP);
    };
    const clearAt = (s: string, offset: number) => onPatchedCb?.({ sessionId: s, patch: { clearedAt: at(offset) } }, OWNER_STAMP);
    const state = (s: string) => {
      const { messages, taskUpdates } = makerChatStore.getSnapshot(s);
      const { running, completed } = listSessionTasks({ messages: messages as unknown as Message[], taskUpdates, isSessionStreaming: true });
      return { rows: [...running, ...completed].map(row => `${row.taskId}:${row.status}`).sort(),
        busy: makerChatStore.hasBackgroundAgentWork(s), wakes: makerChatStore.capturePendingWakeBridge(s).count };
    };
    const quiet = { rows: [], busy: false, wakes: 0 };

    it.each(['stopSession', 'closed', 'reconcile', 'completed', 'stopped'])(
      'removes both aliases of an old task that ends through %s after a clear',
      async (end) => {
        const s = sid();
        await openSession(s);
        try {
          start(s, 'old', -500);
          clearAt(s, 0);
          start(s, 'new', 100);
          report(s, 'new', 'completed');
          expect(state(s).rows).toEqual(['new:completed', 'old:running']);

          if (end === 'stopSession') {
            window.electronAPI.maker.input.stop = vi.fn(async () => emptyProjection(s));
            makerChatStore.stopSession(s);
            await flush();
          } else if (end === 'closed') {
            onStatusCb?.({ sessionId: s, status: 'closed' }, OWNER_STAMP);
          } else if (end === 'reconcile') {
            const staleRunningCandidates = makerChatStore.captureRunningClaudeTaskIds(s);
            makerChatStore.seedBackgroundTaskSnapshots(s, [], { staleRunningCandidates });
          } else {
            report(s, 'old', end);
          }

          onEventCb?.({ sessionId: s, event: { type: 'status', source: 'claude-code',
            data: { isRunning: true, status: 'Working', startedAt: Date.parse(at(200)) } } }, OWNER_STAMP);
          expect(state(s).rows).toEqual(['new:completed']);
          const { taskUpdates } = makerChatStore.getSnapshot(s);
          expect(taskUpdates?.has('old')).toBe(false);
          expect(taskUpdates?.has('tool-old')).toBe(false);
        } finally {
          makerChatStore.purgeSession(s);
        }
      },
    );

    it('keeps live tasks without reviving a finished one when the sidebar list crosses a clear', async () => {
      const s = sid();
      const history = Promise.withResolvers<Awaited<ReturnType<typeof window.electronAPI.localDb.messages.historyView>>>();
      vi.mocked(window.electronAPI.localDb.messages.historyView).mockReturnValueOnce(history.promise);
      const list = Promise.withResolvers<Awaited<ReturnType<typeof listSessionBackgroundTasksFor>>>();
      window.electronAPI.maker.listSessionBackgroundTasks = vi.fn(() => list.promise);
      start(s, 'finished', -500);
      start(s, 'live', -400);
      const leave = makerChatStore.enterView(s);
      try {
        makerChatStore.ensureInitialMessages(s);
        const staleRunningCandidates = makerChatStore.captureRunningClaudeTaskIds(s);
        const pending = listSessionBackgroundTasksFor(s).then(({ tasks }) =>
          makerChatStore.seedBackgroundTaskSnapshots(s, tasks, { staleRunningCandidates }));
        expect(window.electronAPI.localDb.messages.historyView).toHaveBeenCalledTimes(1);
        expect(state(s).rows).toEqual(['finished:running', 'live:running']);
        report(s, 'finished', 'completed');
        wakeTurn(s);
        clearAt(s, 0);
        expect(state(s).rows).toEqual(['live:running']);
        start(s, 'new', 100);
        history.resolve({ version: 1, items: [], hasMore: false, nextCursor: null });
        await flush();
        const tasks = ['finished', 'live'].map(taskId => ({ taskId, toolUseId: `tool-${taskId}`, taskType: 'local_agent' }));
        list.resolve({ tasks });
        await pending;
        expect(state(s)).toEqual({ rows: ['live:running', 'new:running'], busy: true, wakes: 0 });
        expect(makerChatStore.getSnapshot(s).taskUpdates?.has('tool-finished')).toBe(false);
        report(s, 'finished', 'completed');
        expect(state(s).wakes).toBe(0);
      } finally {
        leave();
        makerChatStore.purgeSession(s);
      }
    });

    it('protects a restarted task from a pre-clear absence and reconciles the next list normally', async () => {
      const s = sid();
      await openSession(s);
      try {
        start(s, 'same', -500);
        start(s, 'live', -400);
        const staleRunningCandidates = makerChatStore.captureRunningClaudeTaskIds(s);
        report(s, 'same', 'completed');
        clearAt(s, 0);
        start(s, 'same', 100);
        const tasks = [{ taskId: 'live', taskType: 'local_agent' }];
        makerChatStore.seedBackgroundTaskSnapshots(s, tasks, { staleRunningCandidates });
        expect(state(s).rows).toEqual(['live:running', 'same:running']);
        makerChatStore.seedBackgroundTaskSnapshots(s, tasks, {
          staleRunningCandidates: makerChatStore.captureRunningClaudeTaskIds(s),
        });
        expect(state(s).rows).toEqual(['live:running', 'same:stopped']);
      } finally {
        makerChatStore.purgeSession(s);
      }
    });

    it.each([
      ['before the first clear', {}], ['before the first clear', { taskType: 'local_agent' }],
      ['between the clears', {}], ['between the clears', { taskType: 'local_agent' }],
    ])('ignores a receipt repeated after a second clear for a task finished %s (%o)', async (when, receipt) => {
      const s = sid();
      await openSession(s);
      try {
        start(s, 'old', -500);
        if (when === 'before the first clear') { report(s, 'old', 'completed'); wakeTurn(s); }
        clearAt(s, 0);
        if (when === 'between the clears') { report(s, 'old', 'completed'); expect(state(s).wakes).toBe(1); wakeTurn(s); }
        clearAt(s, 100);
        expect(state(s)).toEqual(quiet);
        report(s, 'old', 'completed', receipt);
        expect(state(s)).toEqual(quiet);
        start(s, 'old', 200);
        expect(state(s)).toEqual({ rows: ['old:running'], busy: true, wakes: 0 });
        report(s, 'old', 'completed');
        expect(state(s)).toEqual({ rows: ['old:completed'], busy: true, wakes: 1 });
      } finally {
        makerChatStore.purgeSession(s);
      }
    });

    it.each(['completed', 'closed'])('removes a kept task once it has %s without touching new tasks', async end => {
      const s = sid();
      await openSession(s);
      try {
        start(s, 'old', -500);
        clearAt(s, 0);
        start(s, 'new-live', 1);
        start(s, 'new-done', 2);
        report(s, 'new-done', 'completed');
        wakeTurn(s);
        expect(state(s).rows).toEqual(['new-done:completed', 'new-live:running', 'old:running']);
        if (end === 'completed') {
          report(s, 'old', 'completed');
          expect(state(s)).toEqual({ rows: ['new-done:completed', 'new-live:running'], busy: true, wakes: 1 });
        } else {
          onStatusCb?.({ sessionId: s, status: 'closed' }, OWNER_STAMP);
          expect(state(s)).toEqual({ rows: ['new-done:completed', 'new-live:stopped'], busy: false, wakes: 0 });
        }
      } finally {
        makerChatStore.purgeSession(s);
      }
    });

    it.each(['stopped', 'running'])('keeps the result of an old Pi task resumed after the clear while listed as %s', async listed => {
      const s = sid();
      await openSession(s);
      const run = (status: string, offset: number) =>
        report(s, 'pi-task', status, { provider: 'pi', parentToolUseId: 'pi-task', taskType: 'pi_subagent', createdAt: at(offset) });
      try {
        run('running', -500);
        clearAt(s, 0);
        run(listed, -500);
        expect(state(s).rows).toEqual(listed === 'stopped' ? [] : ['pi-task:running']);
        run('running', 300);
        expect(state(s).rows).toEqual(['pi-task:running']);
        run('completed', 300);
        expect(state(s).rows).toEqual(['pi-task:completed']);
        onStatusCb?.({ sessionId: s, status: 'closed' }, OWNER_STAMP);
        expect(state(s).rows).toEqual(['pi-task:completed']);
        clearAt(s, 400);
        run('completed', 300);
        expect(state(s)).toEqual(quiet);
      } finally {
        makerChatStore.purgeSession(s);
      }
    });

    describe('resumed Pi runs that reuse a task id', () => {
      const run = (s: string, status: string, offset: number, data: Record<string, unknown> = {}) =>
        report(s, 'pi-task', status, { provider: 'pi', parentToolUseId: 'pi-task', taskType: 'pi_subagent', createdAt: at(offset), ...data });
      const row = (s: string) => makerChatStore.getSnapshot(s).taskUpdates?.get('pi-task');
      const inSession = async (body: (s: string) => void) => {
        const s = sid();
        await openSession(s);
        try { body(s); } finally { makerChatStore.purgeSession(s); }
      };

      it.each([
        ['completed', 'running', 0], ['completed', 'running', 1], ['completed', 'running', 2],
        ['completed', 'completed', 0], ['completed', 'completed', 1], ['completed', 'completed', 2],
        ['running', 'running', 0], ['running', 'completed', 1], ['running', 'completed', 2],
        ['failed', 'failed', 0], ['failed', 'failed', 1], ['failed', 'failed', 2],
        ['stopped', 'completed', 0], ['stopped', 'completed', 2],
      ])('keeps the new run after an old %s one when it is %s and %i of its reports beat the clear', (old, end, early) =>
        inSession(s => {
          run(s, 'running', -500);
          run(s, old, -500, { summary: 'old result', usage: { totalTokens: 7 } });
          const reports = [() => run(s, 'running', 300), () => run(s, end, 300)];
          reports.slice(0, early).forEach(send => send());
          clearAt(s, 0);
          clearAt(s, 0);
          reports.slice(early).forEach(send => send());
          expect(state(s).rows).toEqual([`pi-task:${end}`]);
          run(s, end, 300);
          expect(state(s).rows).toEqual([`pi-task:${end}`]);
          expect(row(s)).toMatchObject({ createdAt: at(300) });
          expect(row(s)?.summary).toBeUndefined();
          expect(row(s)?.usage).toBeUndefined();
          clearAt(s, 400);
          expect(state(s).rows).toEqual(end === 'running' ? ['pi-task:running'] : []);
        }));

      it.each(['before', 'after'])('ignores late reports of the previous run %s the clear', when => inSession(s => {
        run(s, 'completed', -500, { summary: 'old result' });
        run(s, 'running', 300);
        if (when === 'after') clearAt(s, 0);
        run(s, 'completed', -500, { summary: 'old result' });
        run(s, 'running', -500);
        if (when === 'before') clearAt(s, 0);
        expect(state(s).rows).toEqual(['pi-task:running']);
        expect(row(s)?.summary).toBeUndefined();
        run(s, 'completed', 300, { summary: 'new result' });
        run(s, 'failed', -500, { summary: 'old result' });
        expect(row(s)).toMatchObject({ status: 'completed', summary: 'new result', createdAt: at(300) });
      }));

      it.each(['before', 'after'])('removes repeated reports of a finished run arriving %s the clear', when => inSession(s => {
        run(s, 'completed', -500);
        if (when === 'after') clearAt(s, 0);
        run(s, 'completed', -500, { updatedAt: at(300) });
        if (when === 'before') clearAt(s, 0);
        expect(state(s)).toEqual(quiet);
      }));

      it.each(['completed', 'stopped'])('ignores late running reports after an old Pi run was %s and cleared', status => inSession(s => {
        const aliases = { parentToolUseId: 'pi-tool' };
        const reportOldRunning = () => run(s, 'running', -500, { taskId: 'pi-tool', parentToolUseId: undefined });
        run(s, 'running', -500, aliases);
        run(s, status, -500, aliases);
        clearAt(s, 0);
        reportOldRunning();
        expect(state(s)).toEqual(quiet);

        const staleRunningCandidates = makerChatStore.captureRunningClaudeTaskIds(s);
        makerChatStore.seedBackgroundTaskSnapshots(s, [
          { taskId: 'pi-task', toolUseId: 'pi-tool', taskType: 'pi_subagent', provider: 'pi' },
        ], { staleRunningCandidates });
        const restored = row(s);
        expect(restored).toMatchObject({ status: 'running' });
        expect(restored?.runStartedAt).toBeUndefined();
        reportOldRunning();
        expect(row(s)).toBe(restored);

        run(s, 'running', 300, aliases);
        reportOldRunning();
        expect(row(s)).toMatchObject({ status: 'running', runStartedAt: at(300) });
        expect(makerChatStore.getSnapshot(s).taskUpdates?.get('pi-tool')).toBe(row(s));
      }));

      it.each(['completed', 'stopped'])('restores a same-id Pi run only from a list requested after the clear (%s)', status => inSession(s => {
        run(s, 'running', -500);
        const staleRunningCandidates = makerChatStore.captureRunningClaudeTaskIds(s);
        const tasks = [{ taskId: 'pi-task', toolUseId: 'pi-task', taskType: 'pi_subagent', provider: 'pi' as const }];
        run(s, status, -500);
        clearAt(s, 0);
        makerChatStore.seedBackgroundTaskSnapshots(s, tasks, { staleRunningCandidates });
        expect(state(s)).toEqual(quiet);
        const freshRead = makerChatStore.captureRunningClaudeTaskIds(s);
        run(s, status, -500);
        makerChatStore.seedBackgroundTaskSnapshots(s, tasks, { staleRunningCandidates: freshRead });
        run(s, status, -500, { updatedAt: at(50) });
        expect(state(s).rows).toEqual(['pi-task:running']);
        expect(renderToStaticMarkup(createElement(AgentTaskCard, {
          sessionId: s, sessionAgentKind: 'pi', update: row(s),
        }))).toContain('data-agent-task-stop="true"');
        run(s, 'completed', 100);
        expect(row(s)).toMatchObject({ status: 'completed', createdAt: at(100) });
      }));

      it.each([
        ['completed', true], ['completed', false], ['stopped', true], ['stopped', false],
      ] as const)('settles a restored Pi run after two clears with an old %s receipt arriving first: %s', (status, oldFirst) => inSession(s => {
        run(s, 'running', -500);
        run(s, status, -500);
        clearAt(s, 0);
        clearAt(s, 200);
        const freshRead = makerChatStore.captureRunningClaudeTaskIds(s);
        makerChatStore.seedBackgroundTaskSnapshots(s, [
          { taskId: 'pi-task', toolUseId: 'pi-task', taskType: 'pi_subagent', provider: 'pi' },
        ], { staleRunningCandidates: freshRead });
        const expectRunning = () => {
          expect(state(s).rows).toEqual(['pi-task:running']);
          expect(renderToStaticMarkup(createElement(AgentTaskCard, {
            sessionId: s, sessionAgentKind: 'pi', update: row(s),
          }))).toContain('data-agent-task-stop="true"');
        };
        const reportOld = () => run(s, status, -500, { updatedAt: at(250) });
        expectRunning();
        if (oldFirst) {
          reportOld();
          expectRunning();
        }
        run(s, 'completed', 100);
        expect(state(s)).toEqual(quiet);
        if (!oldFirst) reportOld();
        expect(state(s)).toEqual(quiet);
        expect(renderToStaticMarkup(createElement(AgentTaskCard, {
          sessionId: s, sessionAgentKind: 'pi', update: row(s),
        }))).not.toContain('data-agent-task-stop="true"');
      }));

      it.each(['before', 'during', 'after'])('uses a Pi completion received %s the list read', timing => inSession(s => {
        const aliases = { parentToolUseId: 'pi-tool' };
        const tasks = [{ taskId: 'pi-task', toolUseId: 'pi-tool', taskType: 'pi_subagent', provider: 'pi' as const }];
        const capture = () => makerChatStore.captureRunningClaudeTaskIds(s);
        const restore = (staleRunningCandidates: ReadonlySet<string>) =>
          makerChatStore.seedBackgroundTaskSnapshots(s, tasks, { staleRunningCandidates });
        const complete = () => run(s, 'completed', 100, aliases);
        const reportOld = () => run(s, 'completed', -500, { ...aliases, updatedAt: at(250) });
        const hasStop = () => renderToStaticMarkup(createElement(AgentTaskCard, {
          sessionId: s, sessionAgentKind: 'pi', update: row(s),
        })).includes('data-agent-task-stop="true"');

        run(s, 'completed', -500, aliases);
        clearAt(s, 0);
        clearAt(s, 200);
        if (timing === 'before') complete();
        const freshRead = capture();
        if (timing !== 'after') complete();
        reportOld();
        restore(freshRead);
        if (timing === 'after') {
          expect(state(s).rows).toEqual(['pi-task:running']);
          expect(hasStop()).toBe(true);
          complete();
        }
        if (timing === 'before') {
          expect(state(s).rows).toEqual(['pi-task:running']);
          expect(hasStop()).toBe(true);
        } else {
          expect(state(s)).toEqual(quiet);
          expect(hasStop()).toBe(false);
          expect(makerChatStore.getSnapshot(s).taskUpdates?.has('pi-tool')).toBe(false);
        }

        const laterRead = capture();
        complete();
        reportOld();
        restore(laterRead);
        expect(row(s)?.status).toBe('running');
        expect(makerChatStore.getSnapshot(s).taskUpdates?.get('pi-tool')).toBe(row(s));
        expect(hasStop()).toBe(true);
        run(s, 'running', 300, aliases);
        complete();
        reportOld();
        expect(row(s)).toMatchObject({ status: 'running', createdAt: at(300) });
        expect(hasStop()).toBe(true);
      }));

      it.each(['before', 'after'])('uses the reported start over a restored activity time %s the clear', when => inSession(s => {
        vi.useFakeTimers({ toFake: ['Date'], now: Date.parse(at(200)) });
        try {
          const restore = () => makerChatStore.seedBackgroundTaskSnapshots(s, [
            { taskId: 'pi-task', taskType: 'pi_subagent', toolUseId: 'pi-task', title: 'pi-task', provider: 'pi' },
          ]);
          if (when === 'before') restore();
          clearAt(s, 0);
          if (when === 'after') restore();
          expect(state(s).rows).toEqual(['pi-task:running']);
          run(s, 'running', -500);
          expect(state(s).rows).toEqual(['pi-task:running']);
          run(s, 'completed', -500);
          expect(state(s).rows).toEqual([]);
          run(s, 'completed', 100);
          expect(state(s).rows).toEqual(['pi-task:completed']);
        } finally {
          vi.useRealTimers();
        }
      }));

      it.each<[string, Record<string, unknown>]>([
        ['a repeated receipt without a start time', { createdAt: undefined, updatedAt: at(300) }],
        ['a diagnostic', { taskType: 'pi_subagent_diagnostic' }],
        ['another engine', { provider: 'codex', taskType: undefined }],
      ])('does not treat %s as a new run', (_name, data) => inSession(s => {
        run(s, 'completed', -500, data.provider ? data : {});
        run(s, 'completed', 300, data);
        expect(row(s)?.createdAt).toBe(at(-500));
        clearAt(s, 0);
        expect(state(s)).toEqual(quiet);
      }));
    });

    it.each(['completed', 'completed unseen', 'stopped', 'closed'])('does not revive a task that %s while a list requested after the clear is still pending', async end => {
      const s = sid();
      await openSession(s);
      try {
        if (end !== 'completed unseen') start(s, 'old', -500);
        clearAt(s, 0);
        const staleRunningCandidates = makerChatStore.captureRunningClaudeTaskIds(s);
        if (end === 'closed') onStatusCb?.({ sessionId: s, status: 'closed' }, OWNER_STAMP);
        else report(s, 'old', end === 'stopped' ? 'stopped' : 'completed', { createdAt: at(-500) });
        const tasks = [{ taskId: 'old', toolUseId: 'tool-old', taskType: 'local_agent' }];
        makerChatStore.seedBackgroundTaskSnapshots(s, tasks, { staleRunningCandidates });
        expect(state(s).rows).toEqual([]);
        makerChatStore.seedBackgroundTaskSnapshots(s, tasks, {
          staleRunningCandidates: makerChatStore.captureRunningClaudeTaskIds(s),
        });
        expect(state(s).rows).toEqual(['old:running']);
      } finally {
        makerChatStore.purgeSession(s);
      }
    });

    it.each(['closed', 'activity', 'leave'])('schedules a new list refresh after %s interrupted the previous one', async interruption => {
      const s = sid();
      await openSession(s);
      const tasks = [{ taskId: 'live', toolUseId: 'tool-live', taskType: 'local_agent' }];
      const list = vi.fn(async () => ({ tasks }));
      window.electronAPI.maker.listSessionBackgroundTasks = list;
      const crossClear = (offset: number) => {
        const staleRunningCandidates = makerChatStore.captureRunningClaudeTaskIds(s);
        clearAt(s, offset);
        makerChatStore.seedBackgroundTaskSnapshots(s, tasks, { staleRunningCandidates });
      };
      vi.useFakeTimers();
      try {
        crossClear(0);
        if (interruption === 'closed') onStatusCb?.({ sessionId: s, status: 'closed' }, OWNER_STAMP);
        if (interruption === 'activity') onActivityCb?.({ sessionId: s, active: true });
        if (interruption === 'leave') makerChatStore.leaveView(s);
        await vi.advanceTimersByTimeAsync(3000);
        if (interruption === 'activity') onActivityCb?.({ sessionId: s, active: false });
        if (interruption === 'leave') makerChatStore.enterView(s);
        await vi.advanceTimersByTimeAsync(3000);
        expect(list).not.toHaveBeenCalled();
        crossClear(100);
        await vi.advanceTimersByTimeAsync(3000);
        expect(list).toHaveBeenCalledTimes(1);
        expect(state(s).rows).toEqual(['live:running']);
      } finally {
        vi.useRealTimers();
        makerChatStore.purgeSession(s);
      }
    });

    it('keeps the queued list refresh when a newer clear arrives before it runs', async () => {
      const s = sid();
      await openSession(s);
      const tasks = [{ taskId: 'unseen', toolUseId: 'tool-unseen', taskType: 'local_agent' }];
      const list = vi.fn(async () => ({ tasks }));
      window.electronAPI.maker.listSessionBackgroundTasks = list;
      try {
        const staleRunningCandidates = makerChatStore.captureRunningClaudeTaskIds(s);
        clearAt(s, 0);
        vi.useFakeTimers();
        makerChatStore.seedBackgroundTaskSnapshots(s, tasks, { staleRunningCandidates });
        clearAt(s, 100);
        await vi.advanceTimersByTimeAsync(3000);
        expect(list).toHaveBeenCalledTimes(1);
        expect(state(s).rows).toEqual(['unseen:running']);
      } finally {
        vi.useRealTimers();
        makerChatStore.purgeSession(s);
      }
    });

    it.each(['another', 'this'])('shows only live or new Pi runs when old ones are reported after %s window cleared', async window => {
      const s = sid();
      await openSession(s);
      const run = (taskId: string, status: string, offset: number) =>
        report(s, taskId, status, { provider: 'pi', parentToolUseId: taskId, taskType: 'pi_subagent', createdAt: at(offset) });
      try {
        run('done', 'completed', -500);
        if (window === 'another') clearAt(s, 0);
        else { vi.useFakeTimers({ toFake: ['Date'], now: Date.parse(clearedAt) }); await makerChatStore.clearSession(s); await flush(); }
        run('done', 'completed', -500);
        run('unseen', 'failed', -400);
        run('live', 'running', -300);
        expect(state(s).rows).toEqual(['live:running']);
        run('live', 'completed', -300);
        run('live', 'completed', -300);
        expect(state(s).rows).toEqual([]);
        run('done', 'completed', 500);
        expect(state(s).rows).toEqual(['done:completed']);
      } finally {
        vi.useRealTimers();
        makerChatStore.purgeSession(s);
      }
    });
  });

  it.each(['active', 'background'])('discards a page started before another window cleared (%s)', async mode => {
    const s = sid();
    await openSession(s);
    const view = getRemoteHistoryView(s)!;
    const read = vi.mocked(window.electronAPI.localDb.messages.historyView);
    const old = projectHistoryView(rowsBySession.get(s)!, false);
    let finish!: () => void;
    read.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ version: 1, items: old, hasMore: false, nextCursor: null });
    }));
    const pending = view.refresh();
    try {
      if (mode === 'background') makerChatStore.leaveView(s);
      rowsBySession.set(s, [afterClear(s)]);
      onPatchedCb?.({ sessionId: s, patch: { clearedAt } }, OWNER_STAMP);
      expect(view.getSnapshot().items).toEqual([]);
      expect(makerChatStore.getSnapshot(s).messages).toEqual([]);
      finish();
      await pending;
      await flush();
      if (mode === 'background') {
        expect(view.isActive()).toBe(false);
        expect(read).toHaveBeenCalledTimes(2);
        makerChatStore.enterView(s);
      }
      await flush();
      expect(renderedClientIds(s)).toEqual(['new']);
      expect(read).toHaveBeenCalledTimes(3);
    } finally {
      makerChatStore.purgeSession(s);
    }
  });

  it('keeps the latest confirmed clear when this window loses a handover race', async () => {
    const s = sid();
    await openSession(s);
    const guard = Promise.withResolvers<AgentInputProjection>();
    vi.mocked(window.electronAPI.maker.input.clearSession).mockReturnValueOnce(guard.promise);
    try {
      const clearing = makerChatStore.clearSession(s);
      rowsBySession.get(s)!.push(afterClear(s));
      onPatchedCb?.({ sessionId: s, patch: { clearedAt } }, OWNER_STAMP);
      onPatchedCb?.({ sessionId: s, patch: { clearedAt: '2026-09-28T00:00:00.000Z' } }, OWNER_STAMP);
      guard.reject(new Error('[PRECONDITION_FAILED] COMPANION_HOME_CHANGING'));
      await clearing;
      await flush();
      expect(renderedClientIds(s)).toEqual(['new']);
      expect(sessionService.update).not.toHaveBeenCalled();
      expect(window.electronAPI.maker.closeSession).not.toHaveBeenCalled();
    } finally {
      makerChatStore.purgeSession(s);
    }
  });

  it.each(['input', 'fallback'])('keeps prior history when handover rejects the %s clear', async source => {
    const s = sid();
    await openSession(s);
    const clear = vi.mocked(window.electronAPI.maker.input.clearSession);
    const write = vi.mocked(sessionService.update);
    const conflict = new Error('[PRECONDITION_FAILED] COMPANION_HOME_CHANGING');
    vi.useFakeTimers();
    try {
      if (source === 'input') clear.mockRejectedValueOnce(conflict);
      else {
        clear.mockReturnValueOnce(new Promise(() => {}));
        write.mockRejectedValueOnce(conflict);
      }
      const clearing = makerChatStore.clearSession(s);
      await vi.advanceTimersByTimeAsync(500);
      await clearing;
      await vi.advanceTimersByTimeAsync(0);
      expect(write).toHaveBeenCalledTimes(source === 'input' ? 0 : 1);
      expect(renderedClientIds(s)).toEqual(['old-user', 'old-answer']);
      rowsBySession.set(s, []);
      await makerChatStore.clearSession(s);
      await vi.advanceTimersByTimeAsync(0);
      expect(clear).toHaveBeenCalledTimes(2);
      expect(renderedClientIds(s)).toEqual([]);
    } finally {
      vi.useRealTimers();
      makerChatStore.purgeSession(s);
    }
  });

  const oldRow = (s: string) => dbMessage(s, 'old', 'Before clear', new Date(Date.now() - 60_000).toISOString(), 'user');

  it('defers refresh across a repeated clear and re-entry until the local boundary is stored', async () => {
    const s = sid();
    rowsBySession.set(s, [oldRow(s)]);
    const leave = makerChatStore.enterView(s);
    makerChatStore.ensureInitialMessages(s);
    await flush();
    const view = getRemoteHistoryView(s)!;
    expect(renderedClientIds(s)).toEqual(['old']);
    const read = vi.mocked(window.electronAPI.localDb.messages.historyView);
    const clear = vi.mocked(window.electronAPI.maker.input.clearSession);
    let finishGuard!: () => void;
    let commit!: () => void;
    clear.mockImplementationOnce(() => new Promise(resolve => { finishGuard = () => resolve(emptyProjection(s)); }));
    vi.mocked(sessionService.update).mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { commit = resolve; });
      return {} as Awaited<ReturnType<typeof sessionService.update>>;
    });
    const clearing = makerChatStore.clearSession(s);
    await makerChatStore.clearSession(s);
    expect(clear).toHaveBeenCalledTimes(1);
    leave();
    const leaveAgain = makerChatStore.enterView(s);
    try {
      finishGuard();
      await flush();
      expect(read).toHaveBeenCalledTimes(1);
      expect(view.getSnapshot().items).toEqual([]);
      expect(makerChatStore.getSnapshot(s).messages).toEqual([]);
      const other = sid();
      await openSession(other);
      expect(renderedClientIds(other)).toEqual(['old-user', 'old-answer']);
      makerChatStore.purgeSession(other);
      rowsBySession.set(s, []);
      const boundary = Date.parse(clear.mock.calls[0][1]!);
      const patch = { sessionId: s, patch: { clearedAt: new Date(boundary).toISOString() } };
      onPatchedCb?.(patch, OWNER_STAMP);
      persist(dbMessage(s, 'new', 'After clear', new Date(boundary + 1).toISOString(), 'user'));
      commit();
      await clearing;
      await flush();
      expect(view.getSnapshot().ready).toBe(true);
      onPatchedCb?.(patch, OWNER_STAMP);
      expect(read).toHaveBeenCalledTimes(3);
      expect(renderedClientIds(s)).toEqual(['new']);
      expect(makerChatStore.getSnapshot(s).messages.map(row => row.clientId)).toEqual(['new']);
    } finally {
      leaveAgain();
      makerChatStore.purgeSession(s);
    }
  });

  it.each(['current', 'changed'])('reports a late clear write failure only to the submitting owner (%s)', async owner => {
    const s = sid();
    await openSession(s);
    const warning = vi.spyOn(toast, 'warning');
    const write = Promise.withResolvers<Awaited<ReturnType<typeof sessionService.update>>>();
    vi.mocked(window.electronAPI.maker.input.clearSession).mockRejectedValueOnce(new Error('input unavailable'));
    vi.mocked(sessionService.update).mockReturnValueOnce(write.promise);
    vi.useFakeTimers();
    try {
      await makerChatStore.clearSession(s);
      await vi.advanceTimersByTimeAsync(500);
      if (owner === 'changed') setDataOwnerGeneration('other');
      write.reject(new Error('write failed'));
      await vi.advanceTimersByTimeAsync(0);
      expect(warning).toHaveBeenCalledTimes(owner === 'current' ? 1 : 0);
    } finally {
      warning.mockRestore();
      vi.useRealTimers();
      makerChatStore.purgeSession(s);
    }
  });

  it.each(['failed', 'timed out'])('keeps the local boundary when both clear writes have %s', async failure => {
    const s = sid();
    await openSession(s);
    const view = getRemoteHistoryView(s)!;
    const clear = vi.mocked(window.electronAPI.maker.input.clearSession);
    const write = vi.mocked(sessionService.update);
    vi.useFakeTimers();
    try {
      if (failure === 'failed') {
        clear.mockRejectedValueOnce(new Error('clear failed'));
        write.mockRejectedValueOnce(new Error('write failed'));
      } else {
        clear.mockReturnValueOnce(new Promise(() => {}));
        write.mockReturnValueOnce(new Promise(() => {}));
      }
      const clearing = makerChatStore.clearSession(s);
      const at = Date.parse(clear.mock.calls[0][1]!);
      rowsBySession.set(s, [oldRow(s), dbMessage(s, 'same', 'Boundary', new Date(at).toISOString(), 'user')]);
      persist(dbMessage(s, 'new', 'Later', new Date(at + 1).toISOString(), 'user'));
      await vi.advanceTimersByTimeAsync(500);
      expect(makerChatStore.getSnapshot(s).messages.map(row => row.clientId)).toEqual(['new']);
      await vi.advanceTimersByTimeAsync(500);
      await clearing;
      expect(view.getSnapshot()).toMatchObject({ ready: true, loading: false, hasMore: false });
      expect(renderedClientIds(s)).toEqual(['new']);
      expect(makerChatStore.getSnapshot(s).messages.map(row => row.clientId)).toEqual(['new']);
      rowsBySession.set(s, []);
      await makerChatStore.clearSession(s);
      await vi.advanceTimersByTimeAsync(0);
      expect(clear).toHaveBeenCalledTimes(2);
      expect(renderedClientIds(s)).toEqual([]);
    } finally {
      vi.useRealTimers();
      makerChatStore.purgeSession(s);
    }
  });

  it('does not resume a disposed view or clear its replacement when the guard completes late', async () => {
    const s = sid();
    await openSession(s);
    const original = getRemoteHistoryView(s)!;
    let finishGuard!: () => void;
    vi.mocked(window.electronAPI.maker.input.clearSession).mockImplementationOnce(() => new Promise(resolve => {
      finishGuard = () => resolve(emptyProjection(s));
    }));
    const clearing = makerChatStore.clearSession(s);
    makerChatStore.purgeSession(s);
    setDataOwnerGeneration('other-owner', 1);
    await openSession(s);
    try {
      finishGuard();
      await clearing;
      await flush();
      expect(original.isActive()).toBe(false);
      expect(sessionService.update).not.toHaveBeenCalled();
      expect(renderedClientIds(s)).toEqual(['old-user', 'old-answer']);
    } finally {
      makerChatStore.purgeSession(s);
    }
  });

  it('keeps a background view inactive after the write and reads the new page on return', async () => {
    const s = sid();
    const leave = makerChatStore.enterView(s);
    rowsBySession.set(s, [oldRow(s)]);
    makerChatStore.ensureInitialMessages(s);
    await flush();
    const clearing = makerChatStore.clearSession(s);
    leave();
    rowsBySession.set(s, []);
    await clearing;
    await flush();
    const view = getRemoteHistoryView(s)!;
    expect(view.isActive()).toBe(false);
    expect(window.electronAPI.localDb.messages.historyView).toHaveBeenCalledTimes(1);
    const leaveAgain = makerChatStore.enterView(s);
    try {
      await flush();
      expect(view.getSnapshot()).toMatchObject({ ready: true, items: [] });
      expect(renderedClientIds(s)).toEqual([]);
    } finally {
      leaveAgain();
      makerChatStore.purgeSession(s);
    }
  });

  it('does not revive a raw fallback read while the input guard is pending', async () => {
    const s = sid();
    vi.mocked(window.electronAPI.localDb.messages.historyView).mockRejectedValueOnce(new Error('[CHANNEL_NOT_ALLOWED] old host'));
    let finishRead!: () => void;
    vi.mocked(messageService.list).mockImplementationOnce(() => new Promise(resolve => {
      finishRead = () => resolve([oldRow(s)]);
    }));
    let finishGuard!: () => void;
    vi.mocked(window.electronAPI.maker.input.clearSession).mockImplementationOnce(() => new Promise(resolve => {
      finishGuard = () => resolve(emptyProjection(s));
    }));
    const leave = makerChatStore.enterView(s);
    try {
      makerChatStore.ensureInitialMessages(s);
      await flush();
      const clearing = makerChatStore.clearSession(s);
      finishRead();
      await flush();
      expect(window.electronAPI.localDb.messages.historyView).toHaveBeenCalledTimes(1);
      expect(messageService.list).toHaveBeenCalledTimes(1);
      expect(makerChatStore.isInitialHistoryLoading(s)).toBe(false);
      finishGuard();
      await clearing;
      await flush();
      expect(makerChatStore.getSnapshot(s)).toMatchObject({ historyLoaded: true, messages: [] });
    } finally {
      leave();
      makerChatStore.purgeSession(s);
    }
  });

  it.each(['during', 'after'])('discards an initial page arriving %s clear without retrying against old storage', async timing => {
    const s = sid();
    const read = vi.mocked(window.electronAPI.localDb.messages.historyView);
    let finishRead!: () => void;
    read.mockImplementationOnce(() => new Promise(resolve => {
      finishRead = () => resolve({ version: 1, items: projectHistoryView([oldRow(s)], false), hasMore: false, nextCursor: null });
    }));
    const leave = makerChatStore.enterView(s);
    makerChatStore.ensureInitialMessages(s);
    const view = getRemoteHistoryView(s)!;
    let finishGuard!: () => void;
    vi.mocked(window.electronAPI.maker.input.clearSession).mockImplementationOnce(() => new Promise(resolve => {
      finishGuard = () => resolve(emptyProjection(s));
    }));
    try {
      const clearing = makerChatStore.clearSession(s);
      if (timing === 'during') {
        finishRead();
        await flush();
        expect(read).toHaveBeenCalledTimes(1);
      }
      finishGuard();
      await clearing;
      if (timing === 'after') finishRead();
      await flush();
      expect(view.getSnapshot()).toMatchObject({ ready: true, loading: false, items: [] });
      expect(makerChatStore.isInitialHistoryLoading(s)).toBe(false);
      expect(makerChatStore.getSnapshot(s).messages).toEqual([]);
      expect(messageService.list).not.toHaveBeenCalled();
    } finally {
      leave();
      makerChatStore.purgeSession(s);
    }
  });
});

it('renders a background team card in its original place when the local HistoryView first loads it', async () => {
  const sessionId = sid();
  const clientId = makerChatStore.insertSystemCard(sessionId, 'orca-team-enable', { runId: 'run' }, {
    clientId: 'team-creation', createdAt: '2026-09-28T00:00:00.500Z',
  });
  persist(dbMessage(sessionId, 'older', 'Before creation', '2026-09-28T00:00:00.000Z', 'assistant'));
  for (let index = 1; index <= 11; index += 1) {
    persist(dbMessage(sessionId, `newer-${index}`, 'After creation',
      new Date(Date.parse('2026-09-28T00:00:00Z') + index * 1000).toISOString(), 'assistant'));
  }
  expect(makerChatStore.getSnapshot(sessionId).messages.some(row => row.clientId === clientId)).toBe(false);

  const leave = makerChatStore.enterView(sessionId);
  try {
    makerChatStore.ensureInitialMessages(sessionId);
    await vi.waitFor(() => expect(getRemoteHistoryView(sessionId)?.getSnapshot().ready).toBe(true));
    expect(renderedClientIds(sessionId).slice(0, 3)).toEqual(['older', clientId, 'newer-1']);
    await getRemoteHistoryView(sessionId)?.refresh();
    await flush();
    expect(renderedClientIds(sessionId).filter(id => id === clientId)).toHaveLength(1);
  } finally {
    leave();
    makerChatStore.purgeSession(sessionId);
  }
});

it('renders a restored team card before a later folded work group in the local HistoryView', async () => {
  const sessionId = sid();
  makerChatStore.insertSystemCard(sessionId, 'orca-team-enable', { runId: 'run' }, {
    clientId: 'before-work', createdAt: '2026-09-28T00:00:01.000Z',
  });
  const others = Array.from({ length: 24 }, sid);
  for (const id of others) makerChatStore.getSnapshot(id);
  expect(makerChatStore.getSnapshot(sessionId).messages).toEqual([]);
  completedWork(sessionId, 8);

  const leave = makerChatStore.enterView(sessionId);
  try {
    makerChatStore.ensureInitialMessages(sessionId);
    await vi.waitFor(() => expect(getRemoteHistoryView(sessionId)?.getSnapshot().ready).toBe(true));
    const snapshot = getRemoteHistoryView(sessionId)!.getSnapshot();
    const summary = historyWorkSummaries(snapshot.items)[0];
    expect(snapshot.expanded.has(summary.key)).toBe(false);
    const handoff = new HistoryViewHandoff<HistoryChatMessage>(row => row.isStreaming === true);
    expect(messageStreamTimeline(sessionId, handoff)).toEqual(['before-work', 'work', 'finished']);
  } finally {
    leave();
    makerChatStore.purgeSession(sessionId);
    for (const id of others) makerChatStore.purgeSession(id);
  }
});

it('keeps retained team cards in place around folded work while the Lead streams', async () => {
  const sessionId = sid();
  const leave = makerChatStore.enterView(sessionId);
  try {
    makerChatStore.ensureInitialMessages(sessionId);
    await vi.waitFor(() => expect(getRemoteHistoryView(sessionId)?.getSnapshot().ready).toBe(true));
    const view = getRemoteHistoryView(sessionId)!;
    const cardId = makerChatStore.insertSystemCard(sessionId, 'orca-team-enable', { runId: 'run' }, {
      clientId: 'retained-team', createdAt: '2026-09-28T00:00:01.000Z',
    });
    const card = makerChatStore.getSnapshot(sessionId).messages.find(row => row.clientId === cardId);
    const handoff = new HistoryViewHandoff<HistoryChatMessage>(row => row.isStreaming === true);
    const project = () => messageStreamTimeline(sessionId, handoff);
    expect(project()).toEqual([cardId]);

    completedWork(sessionId, 8);
    await view.refresh();
    await flush();
    expect(makerChatStore.getSnapshot(sessionId).messages.find(row => row.clientId === cardId)).toBe(card);
    expect(view.getSnapshot().expanded.size).toBe(0);
    expect(project()).toEqual([cardId, 'work', 'finished']);

    const laterCardId = makerChatStore.insertSystemCard(sessionId, 'orca-team-enable', { runId: 'later-run' }, {
      clientId: 'after-work', createdAt: '2026-09-28T00:00:05.000Z',
    });
    const afterWork = [cardId, 'work', 'finished', laterCardId];
    expect(project()).toEqual(afterWork);

    for (const text of ['Continuing', 'Continuing work']) {
      makerChatStore.__applyStreamEventForTest(sessionId, {
        sessionId, type: 'text', persistId: 'streaming-reply', data: { text, isFinal: false },
      });
      expect(makerChatStore.getSnapshot(sessionId).messages.find(row => row.clientId === 'streaming-reply')?.isStreaming).toBe(true);
      expect(project()).toEqual([...afterWork, 'streaming-reply']);
    }
  } finally {
    leave();
    makerChatStore.purgeSession(sessionId);
  }
});

it('moves only the team card ahead of folded work and keeps it below the user message', async () => {
  const sessionId = sid();
  persist(dbMessage(sessionId, 'lead-prompt', 'Continue the task', '2026-09-28T00:00:00.000Z', 'user'));
  const leave = makerChatStore.enterView(sessionId);
  try {
    makerChatStore.ensureInitialMessages(sessionId);
    await vi.waitFor(() => expect(getRemoteHistoryView(sessionId)?.getSnapshot().ready).toBe(true));
    const cardId = makerChatStore.insertSystemCard(sessionId, 'orca-team-enable', { runId: 'run' }, {
      clientId: 'before-read', createdAt: '2026-09-28T00:00:01.000Z',
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-09-28T00:00:01.250Z'));
    const statusId = makerChatStore.insertSystemCard(sessionId, 'status');
    vi.setSystemTime(new Date('2026-09-28T00:00:01.500Z'));
    const costId = makerChatStore.insertSystemCard(sessionId, 'cost');

    completedWork(sessionId, 8);
    await getRemoteHistoryView(sessionId)!.refresh();
    await flush();
    const handoff = new HistoryViewHandoff<HistoryChatMessage>(row => row.isStreaming === true);
    const folded = messageStreamTimeline(sessionId, handoff);
    expect(folded[0]).toBe('lead-prompt');
    expect(folded).toEqual(['lead-prompt', cardId, 'work', statusId, costId, 'finished']);
  } finally {
    leave();
    makerChatStore.purgeSession(sessionId);
    vi.useRealTimers();
  }
});

it('keeps a team card below a running Agent as deferred reads arrive', async () => {
  const sessionId = sid();
  vi.mocked(window.electronAPI.localDb.messages.historyView).mockImplementation(async id => ({
    version: 1, items: projectHistoryView(rowsBySession.get(id) ?? [], true, true), hasMore: false, nextCursor: null,
  }));
  persist(dbMessage(sessionId, 'lead-prompt', 'Inspect files', '2026-09-28T00:00:00.000Z', 'user'));
  persist({
    ...dbMessage(sessionId, 'agent', '', '2026-09-28T00:00:00.500Z', 'tool_use'),
    content: { toolName: 'Agent', input: { description: 'Inspect files' }, toolUseId: 'agent' },
    toolUseId: 'agent',
  });
  const read = (toolUseId: string, createdAt: string) => persist({
    ...dbMessage(sessionId, toolUseId, '', createdAt, 'tool_use'),
    content: { toolName: 'Read', input: { file_path: toolUseId }, toolUseId },
    toolUseId, agentMeta: { parentUuid: 'agent' },
  });
  read('first.txt', '2026-09-28T00:00:00.700Z');
  const leave = makerChatStore.enterView(sessionId);
  try {
    makerChatStore.ensureInitialMessages(sessionId);
    await vi.waitFor(() => expect(getRemoteHistoryView(sessionId)?.getSnapshot().ready).toBe(true));
    const cardId = makerChatStore.insertSystemCard(sessionId, 'orca-team-enable', { runId: 'run' }, {
      clientId: 'team', createdAt: '2026-09-28T00:00:01.000Z',
    });
    const handoff = new HistoryViewHandoff<HistoryChatMessage>(row => row.isStreaming === true);
    expect(messageStreamTimeline(sessionId, handoff)).toEqual(['lead-prompt', 'task-agent', cardId]);
    read('second.txt', '2026-09-28T00:00:02.000Z');
    await getRemoteHistoryView(sessionId)!.refresh();
    await flush();
    expect(messageStreamTimeline(sessionId, handoff)).toEqual(['lead-prompt', 'task-agent', cardId]);
  } finally {
    leave();
    makerChatStore.purgeSession(sessionId);
  }
});

it('puts a team card before overlapping folded work and restores the tool order when expanded', async () => {
  const sessionId = sid();
  persist(dbMessage(sessionId, 'lead-prompt', 'Read two files', '2026-09-28T00:00:00.000Z', 'user'));
  const leave = makerChatStore.enterView(sessionId);
  try {
    makerChatStore.ensureInitialMessages(sessionId);
    await vi.waitFor(() => expect(getRemoteHistoryView(sessionId)?.getSnapshot().ready).toBe(true));
    const view = getRemoteHistoryView(sessionId)!;
    const firstTool = {
      ...dbMessage(sessionId, 'first-read', '', '2026-09-28T00:00:00.500Z', 'tool_use'),
      content: { toolName: 'Read', input: { file_path: 'first.txt' }, toolUseId: 'tool-first' },
      toolUseId: 'tool-first',
    };
    const firstResult = {
      ...dbMessage(sessionId, 'first-result', 'first file', '2026-09-28T00:00:00.800Z', 'tool_result'),
      toolUseId: 'tool-first',
    };
    persist(firstTool);
    persist(firstResult);
    const cardId = makerChatStore.insertSystemCard(sessionId, 'orca-team-enable', { runId: 'run' }, {
      clientId: 'between-reads', createdAt: '2026-09-28T00:00:01.000Z',
    });
    const { tool, result } = completedWork(sessionId, 8);
    await view.refresh();
    await flush();
    const summary = historyWorkSummaries(view.getSnapshot().items)[0];
    const handoff = new HistoryViewHandoff<HistoryChatMessage>(row => row.isStreaming === true);
    expect(messageStreamTimeline(sessionId, handoff)).toEqual(['lead-prompt', cardId, 'work', 'finished']);

    vi.mocked(window.electronAPI.localDb.messages.workDetails).mockResolvedValue({
      version: 1, messages: [firstTool, firstResult, tool, result], hasMore: false, nextCursor: null,
    });
    view.setExpanded(summary.key, true);
    await view.loadDetails(summary);
    await flush();
    expect(messageStreamTimeline(sessionId, handoff)).toEqual(['lead-prompt', 'work', cardId, 'work', 'finished']);

    view.setExpanded(summary.key, false);
    await flush();
    expect(messageStreamTimeline(sessionId, handoff)).toEqual(['lead-prompt', cardId, 'work', 'finished']);
  } finally {
    leave();
    makerChatStore.purgeSession(sessionId);
  }
});

describe('local history view retires completed bodies', () => {
  it.each(['file_change', 'NotebookEdit', 'Bash'])('keeps %s consumer metadata after history retirement', async toolName => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const s = sid();
    try {
      await openSession(s);
      const toolUseId = 'edit-file';
      const call = { ...dbMessage(s, 'file-call', '', '2026-09-28T00:00:02Z', 'tool_use'), toolUseId,
        content: { toolName, toolUseId, input: toolName === 'file_change'
          ? { changes: [{ path: 'preview.html' }] } : toolName === 'Bash'
            ? { command: 'echo done', run_in_background: true } : { file_path: 'preview.html' } } };
      const result = { ...dbMessage(s, 'file-result', 'x'.repeat(1024 * 1024), '2026-09-28T00:00:03Z', 'tool_result'), toolUseId };
      persist(call); persist(result);
      persist({ ...dbMessage(s, 'finished', 'Done', '2026-09-28T00:00:04Z', 'assistant'), agentMeta: { turnCompleted: true } });
      const view = getRemoteHistoryView(s)!;
      await view.refresh();
      const paths = () => toolName === 'Bash'
        ? listSessionTasks({ messages: makerChatStore.getSnapshot(s).messages as unknown as Message[],
          taskUpdates: undefined, isSessionStreaming: false }).completed.map(row => row.toolUseId)
        : [...collectLastTurnPaths(makerChatStore.getSnapshot(s).messages, WD)];
      const expected = [toolName === 'Bash' ? toolUseId : 'preview.html'];
      expect(paths()).toEqual(expected);
      makerChatStore.leaveView(s);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(paths()).toEqual(expected);
      makerChatStore.enterView(s);
      await view.refresh();
      const summary = historyWorkSummaries(view.getSnapshot().items)[0];
      vi.mocked(window.electronAPI.localDb.messages.workDetails).mockResolvedValue({
        version: 1, messages: [{ ...call, id: 'borrowed-call', clientId: 'borrowed-call' },
          { ...result, id: 'borrowed-result', clientId: 'borrowed-result' }], hasMore: false, nextCursor: null,
      });
      view.setExpanded(summary.key, true);
      await view.loadDetails(summary);
      view.setExpanded(summary.key, false);
      expect(makerChatStore.getSnapshot(s).messages.some(row => row.clientId === 'borrowed-call')).toBe(true);
      expect(makerChatStore.getSnapshot(s).messages.some(row => row.clientId === 'borrowed-result')).toBe(true);
      expect(paths()).toEqual(expected);
    } finally {
      makerChatStore.purgeSession(s);
      vi.useRealTimers();
    }
  });
  it('bounds completed tool output inside one still-running foreground turn', async () => {
    const s = sid();
    await openSession(s);
    vi.mocked(window.electronAPI.localDb.messages.historyView).mockImplementation(async id => ({
      version: 1, items: projectHistoryView(rowsBySession.get(id) ?? [], true), hasMore: false, nextCursor: null,
    }));
    try {
      for (let index = 0; index < 30; index++) {
        const toolUseId = `foreground-${index}`;
        const createdAt = new Date(1800000000000 + index * 1000).toISOString();
        persist({ ...dbMessage(s, `call-${index}`, '', createdAt, 'tool_use'), toolUseId,
          content: { toolName: 'Read', input: {}, toolUseId } });
        persist({ ...dbMessage(s, `result-${index}`, 'x'.repeat(8192), createdAt, 'tool_result'), toolUseId });
        await getRemoteHistoryView(s)!.refresh();
        await flush();
      }
      const state = makerChatStore.getSnapshot(s);
      expect(state.messages.filter(row => row.role === 'tool_result').length).toBeLessThanOrEqual(5);
      expect(state.messages.some(row => row.clientId === 'result-29')).toBe(true);
      expect(historyWorkSummaries(getRemoteHistoryView(s)!.getSnapshot().items).some(row => row.isStreaming)).toBe(true);
    } finally { makerChatStore.purgeSession(s); }
  });
  it('bounds repeated background output across nine tasks and many maintenance cycles', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const ids = Array.from({ length: 9 }, sid);
    const cycles = Number(process.env.CINDY_LONG_SESSION_CYCLES ?? 40);
    const samples: Array<{ cycle: number; heap: number }> = [];
    const started = performance.now(), cpu = process.cpuUsage();
    try {
      for (const s of ids) {
        await openSession(s);
        makerChatStore.leaveView(s);
        makerChatStore.__applyStreamEventForTest(s, { sessionId: s, type: 'text', persistId: 'live', data: { text: 'working', isFinal: false } });
      }
      for (let cycle = 0; cycle < cycles; cycle++) {
        for (const s of ids) {
          const toolId = `tool-${cycle}`;
          const call = { ...dbMessage(s, `call-${cycle}`, '', new Date(1700000000000 + cycle * 30000).toISOString(), 'tool_use'),
            content: { toolName: 'Read', input: { file_path: 'fixture.txt' }, toolUseId: toolId }, toolUseId: toolId };
          const result = { ...dbMessage(s, `result-${cycle}`, 'x'.repeat(64 * 1024), call.createdAt, 'tool_result'), toolUseId: toolId };
          onCreatedCb?.({ sessionId: s, message: call }, OWNER_STAMP);
          onCreatedCb?.({ sessionId: s, message: result }, OWNER_STAMP);
        }
        await vi.advanceTimersByTimeAsync(30_000);
        for (const s of ids) {
          const state = makerChatStore.getSnapshot(s);
          expect(state.messages.some(row => row.role === 'tool_result')).toBe(false);
          expect(state.messages.find(row => row.clientId === 'live')?.isStreaming).toBe(true);
          expect(state.messages.length).toBeLessThanOrEqual(3);
        }
        if (process.env.CINDY_LONG_SESSION_MEASURE === '1' && globalThis.gc
          && (cycle === 0 || cycle % 500 === 0 || cycle === cycles - 1)) {
          globalThis.gc();
          samples.push({ cycle, heap: process.memoryUsage().heapUsed });
        }
      }
      if (process.env.CINDY_LONG_SESSION_MEASURE === '1') console.info('LONG_SESSION_SOAK', JSON.stringify({
        cycles, logicalHours: cycles / 120, tasks: ids.length, outputBytes: cycles * ids.length * 64 * 1024,
        elapsedMs: performance.now() - started, cpuMicros: process.cpuUsage(cpu), samples,
      }));
    } finally {
      for (const s of ids) makerChatStore.purgeSession(s);
      vi.useRealTimers();
    }
  });
  it('retires persisted background tool pairs without stopping work and reloads them on return', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const s = sid();
    try {
      await openSession(s);
      makerChatStore.leaveView(s);
      completedWork(s, 1024);
      makerChatStore.__applyStreamEventForTest(s, {
        sessionId: s, type: 'agent_task_update', source: 'codex',
        data: { taskId: 'worker', status: 'running', provider: 'codex' },
      });
      const tasks = makerChatStore.getSnapshot(s).taskUpdates;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(makerChatStore.getSnapshot(s).messages.some(row => row.clientId === 'result')).toBe(false);
      expect(makerChatStore.getSnapshot(s).taskUpdates).toBe(tasks);
      makerChatStore.enterView(s);
      await getRemoteHistoryView(s)!.refresh();
      await flush();
      expect(historyWorkSummaries(getRemoteHistoryView(s)!.getSnapshot().items)).toHaveLength(1);
    } finally {
      makerChatStore.purgeSession(s);
      vi.useRealTimers();
    }
  });
  it.each(['offline', 'unavailable'] as const)('keeps background output when history is %s', async kind => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const s = sid();
    try {
      await openSession(s);
      const view = getRemoteHistoryView(s)!;
      if (kind === 'offline') view.setNetworkAvailable(false);
      else {
        vi.mocked(window.electronAPI.localDb.messages.historyView).mockRejectedValueOnce(new Error('[CHANNEL_NOT_ALLOWED] old host'));
        await view.refresh();
      }
      completedWork(s, 1024);
      makerChatStore.leaveView(s);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(makerChatStore.getSnapshot(s).messages.find(row => row.clientId === 'result')?.content).toBe('x'.repeat(1024));
    } finally {
      makerChatStore.purgeSession(s);
      vi.useRealTimers();
    }
  });
  it.each(['new-live-body', 'media', 'interaction'] as const)('keeps protected background output: %s', async kind => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const s = sid();
    try {
      await openSession(s);
      makerChatStore.leaveView(s);
      const toolId = 'protected-tool';
      const call = { ...dbMessage(s, 'protected-call', '', '2026-09-28T00:00:02Z', 'tool_use'), toolUseId: toolId,
        content: { toolName: kind === 'interaction' ? 'AskUserQuestion' : 'Read', input: {}, toolUseId: toolId } };
      const result = { ...dbMessage(s, 'protected-result', kind === 'media' ? 'cindy-media://blobs/test.png' : 'stored', '2026-09-28T00:00:03Z', 'tool_result'), toolUseId: toolId };
      persist(call); persist(result);
      if (kind === 'new-live-body') makerChatStore.__applyStreamEventForTest(s, {
        sessionId: s, type: 'tool_result_full', persistId: result.clientId,
        resolvedContent: 'new full body before its DB echo', data: { toolUseId: toolId },
      });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(makerChatStore.getSnapshot(s).messages.find(row => row.clientId === result.clientId)?.content)
        .toBe(kind === 'new-live-body' ? 'new full body before its DB echo' : result.content);
      expect(makerChatStore.getSnapshot(s).messages.some(row => row.clientId === call.clientId)).toBe(true);
    } finally {
      makerChatStore.purgeSession(s);
      vi.useRealTimers();
    }
  });
  it('releases large collapsed details from both the history view and raw mirror', async () => {
    const s = sid();
    await openSession(s);
    const { tool, result } = completedWork(s, 1024 * 1024);
    const view = getRemoteHistoryView(s)!;
    await view.refresh();
    await flush();
    const summary = historyWorkSummaries(view.getSnapshot().items)[0];
    vi.mocked(window.electronAPI.localDb.messages.workDetails).mockResolvedValue({
      version: 1, messages: [tool, result], hasMore: false, nextCursor: null,
    });
    for (let round = 0; round < 3; round++) {
      view.setExpanded(summary.key, true);
      await view.loadDetails(summary);
      await flush();
      expect(view.getSnapshot().details.get(summary.key)?.messages).toHaveLength(2);
      view.setExpanded(summary.key, false);
      await flush();
      expect(view.getSnapshot().details.has(summary.key)).toBe(false);
      expect(makerChatStore.getSnapshot(s).messages.some(row => row.clientId === 'result')).toBe(false);
    }
    view.setExpanded(summary.key, true);
    await view.loadDetails(summary);
    vi.mocked(window.electronAPI.localDb.messages.historyView).mockResolvedValueOnce({
      version: 1, items: projectHistoryView(rowsBySession.get(s)!.filter(row => row.clientId !== 'finished'), true), hasMore: false, nextCursor: null,
    });
    await view.refresh();
    view.setExpanded(summary.key, false);
    expect(view.getSnapshot().details.has(summary.key)).toBe(true);
    await view.refresh();
    await flush();
    expect(view.getSnapshot().details.has(summary.key)).toBe(false);
    expect(makerChatStore.getSnapshot(s).messages.some(row => row.clientId === 'result')).toBe(false);
    makerChatStore.purgeSession(s);
  });
  it('releases completed folded tool bodies while keeping them readable on expansion', async () => {
    const s = sid();
    await openSession(s);
    const { tool, result } = completedWork(s, 1024 * 1024);
    const view = getRemoteHistoryView(s)!;
    expect(makerChatStore.getSnapshot(s).messages.some(row => row.clientId === 'result')).toBe(true);
    await view.refresh();
    await flush();
    const summary = historyWorkSummaries(view.getSnapshot().items).find(row => !row.isStreaming)!;
    expect(summary).toBeDefined();
    expect(makerChatStore.getSnapshot(s).messages.some(row => row.clientId === 'result')).toBe(false);
    expect(makerChatStore.getSnapshot(s).messages.some(row => row.clientId === 'finished')).toBe(true);
    expect(rowsBySession.get(s)).toContain(result);
    vi.mocked(window.electronAPI.localDb.messages.workDetails).mockResolvedValueOnce({
      version: 1, messages: [tool, result], hasMore: false, nextCursor: null,
    });
    await view.loadDetails(summary, { allowCollapsed: true });
    await flush();
    expect(view.getSnapshot().details.get(summary.key)?.messages.find(row => row.clientId === 'result')?.content).toBe(result.content);
    makerChatStore.purgeSession(s);
  });

  it.each(['before', 'during'] as const)('does not retire a tool result updated %s its summary read', async timing => {
    const s = sid();
    await openSession(s);
    const { result } = completedWork(s, 128);
    const page = { version: 1 as const, items: projectHistoryView(rowsBySession.get(s)!, false), hasMore: false, nextCursor: null };
    let finish!: (value: typeof page) => void;
    vi.mocked(window.electronAPI.localDb.messages.historyView).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const view = getRemoteHistoryView(s)!;
    const updated = { ...result, content: 'new result not yet echoed by the DB' };
    const update = () => makerChatStore.__applyStreamEventForTest(s, {
      sessionId: s, type: 'tool_result_full', persistId: 'result',
      resolvedContent: updated.content, data: { toolUseId: 'tool-read' },
    });
    if (timing === 'before') update();
    const reading = view.refresh();
    if (timing === 'during') update();
    finish(page);
    await reading;
    await flush();
    expect(makerChatStore.getSnapshot(s).messages.find(row => row.clientId === 'result')?.content).toBe(updated.content);
    makerChatStore.purgeSession(s);
  });

  it('keeps unfinished history and background task state until the range is sealed', async () => {
    const s = sid();
    await openSession(s);
    const { result } = completedWork(s, 128);
    const unfinished = rowsBySession.get(s)!.filter(row => row.clientId !== 'finished');
    vi.mocked(window.electronAPI.localDb.messages.historyView).mockResolvedValueOnce({
      version: 1, items: projectHistoryView(unfinished, true), hasMore: false, nextCursor: null,
    });
    makerChatStore.__applyStreamEventForTest(s, {
      sessionId: s, type: 'agent_task_update', source: 'codex',
      data: { taskId: 'worker', status: 'running', provider: 'codex' },
    });
    const tasks = makerChatStore.getSnapshot(s).taskUpdates;
    const view = getRemoteHistoryView(s)!;
    await view.refresh();
    await flush();
    expect(historyWorkSummaries(view.getSnapshot().items).some(summary => summary.isStreaming)).toBe(true);
    expect(makerChatStore.getSnapshot(s).messages.find(row => row.clientId === 'result')?.content).toBe(result.content);
    await view.refresh();
    await flush();
    expect(makerChatStore.getSnapshot(s).messages.some(row => row.clientId === 'result')).toBe(false);
    expect(makerChatStore.getSnapshot(s).taskUpdates).toBe(tasks);
    expect(tasks?.get('worker')?.status).toBe('running');
    makerChatStore.purgeSession(s);
  });

  it('releases completed history plus eight worker histories without ending live output', async () => {
    const measure = process.env.CINDY_LONG_SESSION_MEASURE === '1';
    const primaryBytes = (measure ? 80 : 1) * 1024 * 1024;
    const workerBytes = measure ? 1024 * 1024 : 64 * 1024;
    const ids: string[] = [];
    let before = 0;
    let after = 0;
    try {
      for (let index = 0; index < 9; index++) {
        const s = sid(); ids.push(s);
        await openSession(s);
        completedWork(s, index === 0 ? primaryBytes : workerBytes);
        makerChatStore.__applyStreamEventForTest(s, {
          sessionId: s, type: 'text', persistId: 'live', data: { text: 'still working', isFinal: false },
        });
        const contentSize = () => makerChatStore.getSnapshot(s).messages.reduce((sum, row) => sum + row.content.length, 0);
        before += contentSize();
        const gc = measure ? globalThis.gc : undefined;
        if (gc) {
          const page = { version: 1 as const, items: projectHistoryView(rowsBySession.get(s)!, false), hasMore: false, nextCursor: null };
          rowsBySession.set(s, []);
          vi.mocked(window.electronAPI.localDb.messages.historyView).mockResolvedValueOnce(page);
          gc();
        }
        const heapBefore = gc ? process.memoryUsage().heapUsed : 0;
        const cpuBefore = gc ? process.cpuUsage() : undefined;
        await getRemoteHistoryView(s)!.refresh();
        await flush();
        after += contentSize();
        if (gc) {
          gc();
          console.info('LONG_SESSION_MEMORY', JSON.stringify({ index, heapBefore,
            heapAfter: process.memoryUsage().heapUsed, cpuMicros: process.cpuUsage(cpuBefore) }));
        }
        expect(makerChatStore.getSnapshot(s).messages.find(row => row.clientId === 'live'))
          .toMatchObject({ content: 'still working', isStreaming: true });
        makerChatStore.__applyStreamEventForTest(s, {
          sessionId: s, type: 'text', persistId: 'live', data: { text: ' and continuing', isFinal: false },
        });
        expect(makerChatStore.getSnapshot(s).messages.find(row => row.clientId === 'live')?.content)
          .toBe('still working and continuing');
      }
      expect(before - after).toBeGreaterThanOrEqual(primaryBytes + 8 * workerBytes);
      expect(after).toBeLessThan(1024);
    } finally {
      for (const s of ids) makerChatStore.purgeSession(s);
    }
  });
});

describe('local history view keeps local system cards', () => {
  it('keeps one Pi auto-compaction divider between the completed answer and the next turn', async () => {
    const s = sid();
    await openSession(s);
    try {
      const handoff = new HistoryViewHandoff<HistoryChatMessage>(row => row.isStreaming === true);
      const timeline = () => messageStreamTimeline(s, handoff);
      expect(timeline()).toEqual(['old-user', 'old-answer']);
      onEventCb?.({ sessionId: s, event: {
        type: 'compact_boundary', source: 'pi',
        data: { trigger: 'auto', preTokens: 160_000, postTokens: 26_058 },
      } }, OWNER_STAMP);
      onEventCb?.({ sessionId: s, event: { type: 'done', source: 'pi', data: { status: 'completed' } } }, OWNER_STAMP);
      const divider = makerChatStore.getSnapshot(s).messages.at(-1)!;
      expect(divider).toMatchObject({ systemCardType: 'compact', systemCardData: { trigger: 'auto' } });
      expect(timeline()).toEqual(['old-user', 'old-answer', divider.clientId]);

      persist(dbMessage(s, 'next-user', 'continue', new Date(Date.now() + 1000).toISOString(), 'user'));
      await getRemoteHistoryView(s)!.refresh();
      expect(timeline()).toEqual(['old-user', 'old-answer', divider.clientId, 'next-user']);
    } finally {
      makerChatStore.purgeSession(s);
    }
  });

  it('shows help immediately and retains its position through history refresh and later messages', async () => {
    const s = sid();
    await openSession(s);
    const helpId = makerChatStore.insertSystemCard(s, 'help', {
      commands: [{ name: 'help', source: 'desktop' }],
    })!;
    expect(renderedClientIds(s)).toEqual(['old-user', 'old-answer', helpId]);
    await getRemoteHistoryView(s)!.refresh();
    expect(renderedClientIds(s)).toEqual(['old-user', 'old-answer', helpId]);

    await makerChatStore.sendMessage(s, 'next question', 'claude', '', 'default', WD);
    const item = enqueue.mock.calls[0][1];
    expect(renderedClientIds(s)).toEqual(['old-user', 'old-answer', helpId, item.clientId]);
    persistQueued(s, item, new Date(Date.now() + 1000).toISOString());
    await getRemoteHistoryView(s)!.refresh();
    expect(renderedClientIds(s)).toEqual(['old-user', 'old-answer', helpId, item.clientId]);
    expect(rowsBySession.get(s)!.some((row) => row.clientId === helpId)).toBe(false);
    makerChatStore.purgeSession(s);
  });

  it('keeps consecutive local command cards and does not revive them after the session is purged', async () => {
    const s = sid();
    await openSession(s);
    const cards = (['help', 'cost', 'pwd', 'status', 'cmd'] as const)
      .map((kind) => makerChatStore.insertSystemCard(s, kind)!);
    expect(renderedClientIds(s)).toEqual(['old-user', 'old-answer', ...cards]);
    await getRemoteHistoryView(s)!.refresh();
    expect(renderedClientIds(s)).toEqual(['old-user', 'old-answer', ...cards]);
    makerChatStore.purgeSession(s);
    await openSession(s);
    expect(renderedClientIds(s)).toEqual(['old-user', 'old-answer']);
    makerChatStore.purgeSession(s);
  });
});

describe('local history view keeps user rows through the DB echo', () => {
  it('keeps a harness boundary before a local pending send and its durable echo', async () => {
    const s = sid();
    await openSession(s);
    await makerChatStore.sendMessage(s, 'new question', 'claude', '', 'default', WD);
    const item = enqueue.mock.calls[0][1];
    persist(dbMessage(s, 'switch', JSON.stringify({ fromAgentKind: 'cc', toAgentKind: 'codex' }),
      new Date(Date.now() + 1000).toISOString(), 'agent_switch'));
    await getRemoteHistoryView(s)!.refresh();
    const expected = ['old-user', 'old-answer', 'switch', item.clientId];
    expect(renderedClientIds(s)).toEqual(expected);
    persistQueued(s, item, new Date(Date.now() + 2000).toISOString());
    expect(renderedClientIds(s)).toEqual(expected);
    await getRemoteHistoryView(s)!.refresh();
    expect(renderedClientIds(s)).toEqual(expected);
    makerChatStore.purgeSession(s);
  });

  it('keeps an ordinary send visible between the echo and the history refresh', async () => {
    const s = sid();
    await openSession(s);
    await makerChatStore.sendMessage(s, 'new question', 'claude', '', 'default', WD);
    const item = enqueue.mock.calls[0][1];
    expect(renderedClientIds(s)).toEqual(['old-user', 'old-answer', item.clientId]);

    persistQueued(s, item, '2026-09-28T00:00:02.000Z');
    expect(renderedClientIds(s)).toEqual(['old-user', 'old-answer', item.clientId]);
    const echoed = makerChatStore.getSnapshot(s).messages.find((row) => row.clientId === item.clientId)!;
    expect(echoed.isPendingPersist).toBeUndefined();
    expect(echoed.localSendPrecedingClientIds).toEqual(['old-user', 'old-answer']);

    await getRemoteHistoryView(s)!.refresh();
    const final = makerChatStore.getSnapshot(s).messages.filter((row) => row.clientId === item.clientId);
    expect(final).toHaveLength(1);
    expect(final[0].localSendPrecedingClientIds).toBeUndefined();
    expect(renderedClientIds(s)).toEqual(['old-user', 'old-answer', item.clientId]);
    makerChatStore.purgeSession(s);
  });

  it.each(['echo-first', 'projection-first'])('keeps a queued send visible once main dispatches it: %s', async (order) => {
    const s = sid();
    await openSession(s);
    enqueue.mockImplementationOnce(async (sessionId, queued) => emptyProjection(sessionId, { pendingQueue: [queued] }));
    await makerChatStore.sendMessage(s, 'queued question', 'claude', '', 'default', WD);
    const item = enqueue.mock.calls[0][1];
    expect(makerChatStore.getSnapshot(s).pendingQueue.map((queued) => queued.clientId)).toEqual([item.clientId]);

    if (order === 'projection-first') onProjectionCb?.(emptyProjection(s), OWNER_STAMP);
    persistQueued(s, item, '2026-09-28T00:00:02.000Z');
    if (order === 'echo-first') onProjectionCb?.(emptyProjection(s), OWNER_STAMP);
    await flush();

    expect(makerChatStore.getSnapshot(s).pendingQueue).toEqual([]);
    expect(renderedClientIds(s)).toEqual(['old-user', 'old-answer', item.clientId]);

    await getRemoteHistoryView(s)!.refresh();
    expect(makerChatStore.getSnapshot(s).messages.find((row) => row.clientId === item.clientId)?.localSendPrecedingClientIds)
      .toBeUndefined();
    expect(renderedClientIds(s)).toEqual(['old-user', 'old-answer', item.clientId]);
    makerChatStore.purgeSession(s);
  });

  it('keeps a steer visible from its echo until history owns it', async () => {
    const s = sid();
    await openSession(s);
    const answerTime = new Date().toISOString();
    onEventCb?.({ sessionId: s, persistId: 'visible', event: {
      type: 'text', data: { text: 'visible answer', isFullText: true, isFinal: false },
    } }, OWNER_STAMP);
    expect(renderedClientIds(s)).toEqual(['old-user', 'old-answer', 'visible']);
    await makerChatStore.steerMessage(s, 'steer text', 'claude', '', 'default', WD);
    const item = steer.mock.calls[0][1];
    const expected = ['old-user', 'old-answer', 'visible', item.clientId];
    persistQueued(s, item, new Date().toISOString());
    expect(renderedClientIds(s)).toEqual(expected);
    await getRemoteHistoryView(s)!.refresh();
    expect(renderedClientIds(s)).toEqual(expected);
    const rows = rowsBySession.get(s)!;
    rows.splice(-1, 0, dbMessage(s, 'visible', 'visible answer', answerTime, 'assistant'));
    await getRemoteHistoryView(s)!.refresh();
    expect(renderedClientIds(s)).toEqual(expected);
    persist(dbMessage(s, 'later', 'later answer', new Date().toISOString(), 'assistant'));
    await getRemoteHistoryView(s)!.refresh();
    expect(renderedClientIds(s)).toEqual([...expected, 'later']);
    expect(makerChatStore.getSnapshot(s).messages.find((row) => row.clientId === item.clientId)?.localSendPrecedingClientIds)
      .toBeUndefined();
    makerChatStore.purgeSession(s);
  });

  it('leaves externally injected users and rows already in history unreserved', async () => {
    const s = sid();
    await openSession(s);
    persist(dbMessage(s, 'from-im', 'im message', '2026-09-28T00:00:02.000Z', 'user'));
    expect(makerChatStore.getSnapshot(s).messages.find((row) => row.clientId === 'from-im')?.localSendPrecedingClientIds)
      .toBeUndefined();

    await makerChatStore.sendMessage(s, 'already read', 'claude', '', 'default', WD);
    const item = enqueue.mock.calls[0][1];
    rowsBySession.set(s, [...rowsBySession.get(s)!, dbMessage(s, item.clientId, item.text, '2026-09-28T00:00:03.000Z', 'user')]);
    await getRemoteHistoryView(s)!.refresh();
    onCreatedCb?.({ sessionId: s, message: rowsBySession.get(s)!.at(-1) }, OWNER_STAMP);
    expect(makerChatStore.getSnapshot(s).messages.find((row) => row.clientId === item.clientId)?.localSendPrecedingClientIds)
      .toBeUndefined();
    expect(renderedClientIds(s)).toEqual(['old-user', 'old-answer', 'from-im', item.clientId]);
    makerChatStore.purgeSession(s);
  });

  it.each<[string, (item: AgentInputQueuedMessage) => AgentInputQueuedMessage]>([
    ['IM 通道', (item) => item],
    ['手机端', (item) => ({ ...item, fromMobileClient: true })],
    ['定时任务', (item) => ({
      ...item,
      origin: { kind: 'scheduler', scheduleId: 'sch-1', scheduleName: 'nightly' },
    })],
  ])('不把%s注入的排队项当成本端发送', async (source, decorate) => {
    const s = sid();
    await openSession(s);
    const externalItem = decorate({
      clientId: `from-queue-${source}`,
      text: `${source} injected`,
      persistedContent: JSON.stringify({ text: `${source} injected`, images: [], files: [] }),
      model: 'claude',
      effort: '',
      permissionMode: 'default',
      workingDir: WD,
      chatMessage: {
        clientId: `from-queue-${source}`,
        role: 'user',
        content: `${source} injected`,
        isStreaming: false,
        createdAt: '2026-09-28T00:00:02.000Z',
      },
      createOpts: {
        agentKind: 'claude-code',
        workingDir: WD,
        model: 'claude',
        effort: '',
        permissionMode: 'default',
        userPrompt: `${source} injected`,
      },
    } satisfies AgentInputQueuedMessage);
    onProjectionCb?.(emptyProjection(s, { pendingQueue: [externalItem] }), OWNER_STAMP);
    expect(makerChatStore.getSnapshot(s).pendingQueue.map((queued) => queued.clientId))
      .toEqual([externalItem.clientId]);
    expect(makerChatStore.isLocalSentUserMessage(s, externalItem.clientId)).toBe(false);

    persistQueued(s, externalItem, '2026-09-28T00:00:03.000Z');
    const echoed = makerChatStore.getSnapshot(s).messages.find(
      (row) => row.clientId === externalItem.clientId,
    );
    expect(echoed?.localSendPrecedingClientIds).toBeUndefined();
    expect(makerChatStore.getSnapshot(s).pendingQueue).toEqual([]);
    expect(renderedClientIds(s)).toEqual(['old-user', 'old-answer']);
    await getRemoteHistoryView(s)!.refresh();
    expect(renderedClientIds(s)).toEqual(['old-user', 'old-answer', externalItem.clientId]);
    const final = makerChatStore.getSnapshot(s).messages.filter(
      (row) => row.clientId === externalItem.clientId,
    );
    expect(final).toHaveLength(1);
    expect(final[0].localSendPrecedingClientIds).toBeUndefined();
    makerChatStore.purgeSession(s);
  });

  it('历史行重播（treeRehydrate）不再次预留旧的本端发送行', async () => {
    const s = sid();
    await openSession(s);
    await makerChatStore.sendMessage(s, 'old local send', 'claude', '', 'default', WD);
    const item = enqueue.mock.calls[0][1];
    persistQueued(s, item, '2026-09-28T00:00:02.000Z');
    await getRemoteHistoryView(s)!.refresh();
    const findEchoed = () => makerChatStore.getSnapshot(s).messages.find(
      (row) => row.clientId === item.clientId,
    );
    expect(findEchoed()?.localSendPrecedingClientIds).toBeUndefined();
    for (let i = 0; i < 25; i++) {
      persist(dbMessage(s, `newer-${i}`, 'newer answer',
        `2026-09-28T01:${String(i).padStart(2, '0')}:00.000Z`, 'assistant'));
    }
    await getRemoteHistoryView(s)!.refresh();
    onCreatedCb?.({
      sessionId: s,
      message: rowsBySession.get(s)!.find((row) => row.clientId === item.clientId),
    }, OWNER_STAMP);
    expect(findEchoed()?.localSendPrecedingClientIds).toBeUndefined();
    makerChatStore.purgeSession(s);
  });
});
