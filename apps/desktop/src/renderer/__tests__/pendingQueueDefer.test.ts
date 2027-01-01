import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX } from '@cindy/maker-shared/interaction';
import { queueMessageToComposerEditDraft } from '@/lib/queueComposerEdit';
import { buildRewindDraftAttachments } from '@/lib/rewindDraftAttachments';
import {
  cleanupStagedAttachments,
  stagePinnedAttachment,
} from '../../main/cindy-media/stagedAttachmentCore';
import { buildMakerUserMessage, sanitizeQueuedMessageForPersistence, updateQueuedMessageContent } from '../../shared/agentInputQueue';
import type { AgentInputProjection, AgentInputQueuedMessage } from '../../shared/agentInputQueue';
import type { AttachedFile } from '@/lib/fileTypes';
import { list as listMessages } from '@/lib/messageService';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import {
  __resetStickySessionOriginForTest,
  getStickySessionDeviceId,
} from '@/features/device-link/stickySessionOrigin';

const annotationBurnInMocks = vi.hoisted(() => ({
  materialize: vi.fn(
    async (files: readonly AttachedFile[] | undefined): Promise<AttachedFile[] | undefined> =>
      files ? [...files] : undefined,
  ),
}));

vi.mock('@/lib/annotationBurnIn', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/annotationBurnIn')>()),
  materializeAnnotatedAttachmentsForSend: annotationBurnInMocks.materialize,
}));

vi.mock('@/lib/messageService', () => ({
  list: vi.fn(async () => ({ items: [], hasMore: false, oldestId: null })),
  create: vi.fn(async () => ({}) as unknown),
  updateContent: vi.fn(async () => ({}) as unknown),
}));

vi.mock('@/lib/sessionService', () => ({
  get: vi.fn(async () => { throw new Error('[NOT_FOUND] Session not found'); }),
  touchUserSend: vi.fn(async () => {}),
  update: vi.fn(async () => ({})),
}));

vi.mock('@/lib/sessionsBus', () => ({
  emitPatch: vi.fn(),
}));

vi.mock('@/lib/userPromptStore', () => ({
  getUserPrompt: () => 'test user prompt',
  getUserPromptRevision: () => undefined,
}));

vi.mock('@/lib/memorySettingsStore', () => ({
  getMakerMemoryEnabled: () => true,
}));

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

vi.mock('@/lib/imageRef', () => ({
  parseUserContent: vi.fn((c: string) => ({ text: c, images: [], files: [] })),
  stringifyUserContent: vi.fn(
    (text: string, images = [], files = [], ...rest: unknown[]) => {
      const replyQuote = rest[5];
      return JSON.stringify({ text, images, files, ...(replyQuote ? { replyQuote } : {}) });
    },
  ),
}));

const composerDraftMocks = vi.hoisted(() => ({
  saveDraft: vi.fn(),
  flushDraft: vi.fn(),
  restoreRemoteOptimisticDraft: vi.fn(),
  setRemoteOptimisticAttachmentUrls: vi.fn(),
}));

vi.mock('@/lib/composerDraftStore', () => ({
  saveDraft: composerDraftMocks.saveDraft,
  flushDraft: composerDraftMocks.flushDraft,
  restoreRemoteOptimisticDraft: composerDraftMocks.restoreRemoteOptimisticDraft,
  setRemoteOptimisticAttachmentUrls: composerDraftMocks.setRemoteOptimisticAttachmentUrls,
  plainTextToTiptapDoc: (s: string) => ({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: s }] }],
  }),
}));

import {
  createRecoveredRemoteOptimisticFailureHandler,
  makerChatStore,
  remoteErrorMessageForBanner,
  type QueuedMessage,
} from '@/lib/makerChatStore';
import i18n from '@/i18n';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { installUserPromptGate } from '@/lib/userPromptGate';
import {
  hydrateDesktopRemoteOutbox,
  resetDesktopRemoteOutboxForTest,
} from '@/lib/desktopRemoteOutbox';
import {
  createDesktopRemoteOutboxStore,
  type DesktopRemoteOutboxMessageRecord,
} from '../../main/maker-host/remoteOutboxStoreCore';
import { AnnotationBurnInError } from '@/lib/annotationBurnIn';
import { toast } from '@/lib/toast';
import { AgentInputCoordinator, type AgentInputCoordinatorDeps } from '../../main/maker-ipc/agent-input-coordinator';
import { buildRenderItems } from '../components/chat/MessageStream';
import { appendPendingQueueItems } from '../components/chat/pendingQueueItems';
import {
  dispatchDeferredUiAssignment,
  getRecoverableDeferredUiAssignment,
  rememberDeferredUiAssignment,
} from '../features/cc-agent/deferredUiAssignment';

const MODEL = 'claude-opus-4-7';
const EFFORT = 'medium';
const PERM = 'default';
const WD = 'C:\\workspace';

let projectionHandler: ((projection: AgentInputProjection) => void) | null = null;
let messageCreatedHandler: ((payload: unknown) => void) | null = null;
let messageDeletedHandler: ((payload: unknown) => void) | null = null;
let remotePushHandler: ((payload: unknown) => void) | null = null;
let remoteInvoke = vi.fn();

const legacySend = vi.fn(async () => {});
const legacySteer = vi.fn(async () => {});
const generateTitle = vi.fn(async () => ({ title: 't' }));
const cacheMediaForSession = vi.fn(async () => ({
  url: 'xdt-image://session/copied.png',
  name: 'copied.png',
  ext: 'png',
  mimeType: 'image/png',
  size: 10,
}));
const cleanupCachedImages = vi.fn(async () => undefined);
const cleanupStagedChatAttachments = vi.fn(async (_filePaths: readonly string[]): Promise<void> => undefined);

const input = {
  getProjection: vi.fn(async (sessionId: string) => projection(sessionId)),
  enqueue: vi.fn(async (
    sessionId: string,
    item: AgentInputQueuedMessage,
    opts?: { sendAtMs?: number },
  ) => {
    void opts;
    return projection(sessionId, { pendingQueue: [item] });
  }),
  steer: vi.fn(async () => true),
  stop: vi.fn(async (sessionId: string, opts?: { keepQueue?: boolean; pauseQueue?: boolean }) =>
    projection(sessionId, {
      queuePaused: Boolean(opts?.keepQueue && opts?.pauseQueue),
      queueAbortPending: Boolean(opts?.keepQueue && opts?.pauseQueue),
    }),
  ),
  resume: vi.fn(async (sessionId: string) => projection(sessionId, { queuePaused: false })),
  retryLastError: vi.fn(async (sessionId: string) => projection(sessionId)),
  clearError: vi.fn(async (sessionId: string) => projection(sessionId)),
  remove: vi.fn(async (sessionId: string) => projection(sessionId)),
  updateText: vi.fn(async (sessionId: string) => projection(sessionId)),
  updateContent: vi.fn(
    async (sessionId: string, _clientId: string, item: AgentInputQueuedMessage) =>
      projection(sessionId, { pendingQueue: [item] }),
  ),
  move: vi.fn(async (sessionId: string) => projection(sessionId)),
  setHold: vi.fn(async (sessionId: string) => projection(sessionId)),
  setExpanded: vi.fn(async (sessionId: string, expanded: boolean) =>
    projection(sessionId, { queueExpanded: expanded }),
  ),
  setInteractionLock: vi.fn(async (sessionId: string) => projection(sessionId)),
  setEditLock: vi.fn(async (sessionId: string) => projection(sessionId)),
  clearSession: vi.fn(async (sessionId: string) => projection(sessionId)),
};

function projection(
  sessionId: string,
  patch: Partial<AgentInputProjection> = {},
): AgentInputProjection {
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
    credentialSwitchWait: null,
    ...patch,
  };
}

function queued(clientId: string, text: string): QueuedMessage {
  return {
    clientId,
    text,
    persistedContent: JSON.stringify({ text, images: [], files: [] }),
    model: MODEL,
    effort: EFFORT,
    permissionMode: PERM,
    workingDir: WD,
    chatMessage: {
      clientId,
      role: 'user',
      content: text,
      isStreaming: false,
      createdAt: '2026-06-07T00:00:00.000Z',
    },
    createOpts: {
      agentKind: 'claude-code',
      workingDir: WD,
      model: MODEL,
      effort: EFFORT,
      permissionMode: PERM,
      userPrompt: 'test user prompt',
      makerMemoryEnabled: true,
      displayReasoning: 'summarized',
    },
  };
}

function installElectronBridge(): void {
  projectionHandler = null;
  messageCreatedHandler = null;
  messageDeletedHandler = null;
  remotePushHandler = null;
  remoteInvoke = vi.fn().mockResolvedValue(undefined);
  const w = (globalThis as unknown as { window?: Record<string, unknown> });
  if (!w.window) w.window = {};
  w.window.electronAPI = {
    remoteOutbox: { list: vi.fn(async () => []), upsert: vi.fn(async () => {}), remove: vi.fn(async () => {}), removeSession: vi.fn(async () => {}) },
    maker: {
      input,
      onInputProjection: vi.fn((cb: (projection: AgentInputProjection) => void) => {
        projectionHandler = cb;
        return vi.fn();
      }),
      onEvent: vi.fn(() => vi.fn()),
      onStatusChanged: vi.fn(() => vi.fn()),
      onInteractionRequest: vi.fn(() => vi.fn()),
      onInteractionDismissed: vi.fn(() => vi.fn()),
      send: legacySend,
      steer: legacySteer,
      generateTitle,
      abortSession: vi.fn(async () => {}),
      closeSession: vi.fn(async () => {}),
      listActive: vi.fn(async () => []),
    },
    localDb: {
      messages: {
        onDeleted: vi.fn((cb: (payload: unknown) => void) => {
          messageDeletedHandler = cb;
          return vi.fn();
        }),
        onCreated: vi.fn((cb: (payload: unknown) => void) => {
          messageCreatedHandler = cb;
          return vi.fn();
        }),
      },
    },
    deviceLink: {
      invoke: remoteInvoke,
      onRemotePush: vi.fn((cb: (payload: unknown) => void) => {
        remotePushHandler = cb;
        return vi.fn();
      }),
    },
    cacheMediaForSession,
    cleanupCachedImages,
    cleanupStagedChatAttachments,
  };
}

const flushPromises = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

beforeEach(() => {
  vi.clearAllMocks();
  annotationBurnInMocks.materialize.mockImplementation(async (files) =>
    files ? [...files] : undefined,
  );
  remoteProjectsStore.clear();
  __resetStickySessionOriginForTest();
  makerChatStore.__teardownGlobalListeners();
  installElectronBridge();
});

afterEach(() => {
  makerChatStore.__teardownGlobalListeners();
  remoteProjectsStore.clear();
  __resetStickySessionOriginForTest();
});

describe('renderer input queue facade', () => {
  it.each(['queue', 'steer'] as const)('does not project a %s before its local write succeeds', async (mode) => {
    setDataOwnerGeneration('projection-write-failure');
    resetDesktopRemoteOutboxForTest();
    const sid = `pending-write-projection-${mode}`;
    remoteProjectsStore.pinSessionOrigin('mac-mini', sid);
    makerChatStore.initGlobalListeners();
    let rejectWrite!: (error: Error) => void;
    const bridge = (globalThis as unknown as { window: { electronAPI: Record<string, unknown> } }).window.electronAPI;
    const upsert = vi.fn(() => new Promise<void>((_resolve, reject) => { rejectWrite = reject; }));
    bridge.remoteOutbox = { list: vi.fn(async () => []), upsert, remove: vi.fn(async () => {}), removeSession: vi.fn(async () => {}) };
    const send = mode === 'steer' ? makerChatStore.steerMessage : makerChatStore.sendMessage;
    const sending = send(sid, 'still in the composer', MODEL, EFFORT, PERM, WD);
    await vi.waitFor(() => expect(upsert).toHaveBeenCalledOnce());
    projectionHandler?.(projection(sid));
    expect(makerChatStore.getSnapshot(sid).pendingQueue).toEqual([]);
    rejectWrite(new Error('ENOSPC'));
    expect(await sending).toBe(false);
    projectionHandler?.(projection(sid));
    expect(makerChatStore.getSnapshot(sid).pendingQueue).toEqual([]);
    expect(makerChatStore.getSnapshot(sid).messages).toEqual([]);
    expect(remoteInvoke.mock.calls.some((call) => ['maker:input:enqueue', 'maker:input:steer'].includes(call[1]))).toBe(false);
    resetDesktopRemoteOutboxForTest();
  });

  it('does not accept a late outbox write after the sending account changes', async () => {
    setDataOwnerGeneration('outbox-old-owner');
    resetDesktopRemoteOutboxForTest();
    const sid = 'outbox-owner-boundary';
    remoteProjectsStore.pinSessionOrigin('mac-mini', sid);
    let finishWrite!: () => void;
    const bridge = (globalThis as unknown as { window: { electronAPI: { remoteOutbox: { upsert: unknown } } } }).window.electronAPI;
    bridge.remoteOutbox.upsert = vi.fn(() => new Promise<void>((resolve) => { finishWrite = resolve; }));
    const sending = makerChatStore.sendMessage(sid, 'private input', MODEL, EFFORT, PERM, WD);
    await flushPromises();
    setDataOwnerGeneration('outbox-new-owner');
    finishWrite();
    expect(await sending).toBe(false);
    expect(makerChatStore.getSnapshot(sid).messages).toEqual([]);
    expect(remoteInvoke).not.toHaveBeenCalled();
    resetDesktopRemoteOutboxForTest();
  });

  it.each(['queue', 'steer'] as const)('accepts %s only after local persistence without waiting for the remote host', async (deliveryMode) => {
    setDataOwnerGeneration('outbox-save-gate');
    resetDesktopRemoteOutboxForTest();
    const sid = `outbox-save-gate-${deliveryMode}`;
    remoteProjectsStore.pinSessionOrigin('mac-mini', sid);
    let finishWrite!: () => void;
    const write = new Promise<void>((resolve) => { finishWrite = resolve; });
    const bridge = (globalThis as unknown as { window: { electronAPI: { remoteOutbox: { upsert: unknown } } } }).window.electronAPI;
    bridge.remoteOutbox.upsert = vi.fn(() => write);
    remoteInvoke.mockImplementation(() => new Promise(() => {}));
    let accepted = false;
    const send = deliveryMode === 'steer' ? makerChatStore.steerMessage : makerChatStore.sendMessage;
    const sending = send(sid, 'durable input', MODEL, EFFORT, PERM, WD).then((result) => { accepted = result; return result; });
    await flushPromises();
    expect(accepted).toBe(false);
    expect(makerChatStore.getSnapshot(sid).messages).toEqual([]);
    expect(remoteInvoke).not.toHaveBeenCalled();
    finishWrite();
    expect(await sending).toBe(true);
    expect(makerChatStore.getSnapshot(sid).messages).toMatchObject([{ content: 'durable input' }]);
    resetDesktopRemoteOutboxForTest();
  });

  it.each(['queue', 'steer'] as const)('rejects %s when the local outbox cannot save the message', async (deliveryMode) => {
    setDataOwnerGeneration('outbox-write-failure');
    resetDesktopRemoteOutboxForTest();
    const sid = `outbox-write-failure-${deliveryMode}`;
    remoteProjectsStore.pinSessionOrigin('mac-mini', sid);
    const bridge = (globalThis as unknown as { window: { electronAPI: Record<string, unknown> } }).window.electronAPI;
    bridge.remoteOutbox = {
      list: vi.fn(async () => []),
      upsert: vi.fn(async () => { throw new Error('ENOSPC'); }),
      remove: vi.fn(async () => {}),
      removeSession: vi.fn(async () => {}),
    };
    remoteInvoke.mockRejectedValue(new Error('[NOT_CONNECTED] offline'));
    const file: AttachedFile = { id: 'retain', name: 'retain.txt', path: 'cindy-media://blobs/retain.txt', ext: '.txt', size: 1, category: 'file', mimeType: 'text/plain' };
    const send = deliveryMode === 'steer' ? makerChatStore.steerMessage : makerChatStore.sendMessage;
    const result = await send(sid, 'retain this input', MODEL, EFFORT, PERM, WD, [file]);
    expect(result).toBe(false);
    expect(makerChatStore.getSnapshot(sid).messages).toEqual([]);
    expect(makerChatStore.getSnapshot(sid).pendingQueue).toEqual([]);
    expect(remoteInvoke.mock.calls.some((call) => call[1] === 'maker:input:enqueue' || call[1] === 'maker:input:steer')).toBe(false);
    expect(cleanupStagedChatAttachments).not.toHaveBeenCalled();
    resetDesktopRemoteOutboxForTest();
  });

  it.each(['queue', 'steer'] as const)('keeps offline backoff when another %s persists during dispatch', async (mode) => {
    const sid = `outbox-inflight-offline-${mode}`;
    setDataOwnerGeneration(sid);
    resetDesktopRemoteOutboxForTest();
    remoteProjectsStore.pinSessionOrigin('mac-mini', sid);
    let rejectFirst!: (error: Error) => void;
    const channel = mode === 'steer' ? 'maker:input:steer' : 'maker:input:enqueue';
    const response = new Promise<never>((_, reject) => { rejectFirst = reject; });
    remoteInvoke.mockImplementation(async (_, name) => name === channel ? response : undefined);
    const send = mode === 'steer' ? makerChatStore.steerMessage : makerChatStore.sendMessage;
    expect(await send(sid, 'first message', MODEL, EFFORT, PERM, WD)).toBe(true);
    await vi.waitFor(() => expect(remoteInvoke.mock.calls.some((call) => call[1] === channel)).toBe(true));
    vi.useFakeTimers();
    try {
      expect(await send(sid, 'second message', MODEL, EFFORT, PERM, WD)).toBe(true);
      rejectFirst(new Error('[DEVICE_LINK_DEVICE_OFFLINE] offline'));
      await vi.advanceTimersByTimeAsync(100);
      expect(remoteInvoke.mock.calls.filter((call) => call[1] === channel)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      resetDesktopRemoteOutboxForTest();
    }
  });

  it.each(['queue', 'steer'] as const)('preserves offline backoff when a prepended %s fails to persist', async (mode) => {
    const sid = `outbox-prepend-offline-${mode}`;
    setDataOwnerGeneration(sid);
    resetDesktopRemoteOutboxForTest();
    remoteProjectsStore.pinSessionOrigin('mac-mini', sid);
    const bridge = (globalThis as unknown as { window: { electronAPI: { remoteOutbox: { upsert: unknown } } } }).window.electronAPI;
    bridge.remoteOutbox.upsert = vi.fn(async (record: { queued?: { content?: string } }) => {
      if (record.queued?.content === 'prepended') throw new Error('ENOSPC');
    });
    const dispatched: string[] = [];
    remoteInvoke.mockImplementation(async (_, channel, args) => {
      if (channel === 'maker:input:steer' || channel === 'maker:input:enqueue') {
        dispatched.push(args[1].text);
        throw new Error('[DEVICE_LINK_DEVICE_OFFLINE] offline');
      }
    });
    vi.useFakeTimers();
    try {
      expect(await makerChatStore.steerMessage(sid, 'existing', MODEL, EFFORT, PERM, WD)).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(dispatched).toEqual(['existing']);
      const send = mode === 'steer' ? makerChatStore.steerMessage : makerChatStore.sendMessage;
      const opts: Parameters<typeof makerChatStore.sendMessage>[8] = {
        firstMessageIdentity: { clientId: 'prepended', createdAt: new Date().toISOString() },
      };
      expect(await send(sid, 'prepended', MODEL, EFFORT, PERM, WD, undefined, undefined, opts)).toBe(false);
      await vi.advanceTimersByTimeAsync(1_499);
      expect(dispatched).toEqual(['existing']);
      await vi.advanceTimersByTimeAsync(1);
      expect(dispatched).toEqual(['existing', 'existing']);
    } finally {
      vi.useRealTimers();
      resetDesktopRemoteOutboxForTest();
    }
  });

  it.each(['queue', 'steer'] as const)('preserves successor backoff when a %s write fails during acceptance', async (mode) => {
    const sid = `outbox-accept-offline-${mode}`;
    setDataOwnerGeneration(sid);
    resetDesktopRemoteOutboxForTest();
    remoteProjectsStore.pinSessionOrigin('mac-mini', sid);
    let accept!: (accepted: boolean) => void;
    let rejectWrite!: (error: Error) => void;
    const response = new Promise<boolean>((resolve) => { accept = resolve; });
    const bridge = (globalThis as unknown as { window: { electronAPI: { remoteOutbox: { upsert: unknown } } } }).window.electronAPI;
    bridge.remoteOutbox.upsert = vi.fn((record: { queued?: { content?: string } }) =>
      record.queued?.content === 'middle'
        ? new Promise<void>((_, reject) => { rejectWrite = reject; })
        : Promise.resolve());
    const dispatched: string[] = [];
    remoteInvoke.mockImplementation((_, channel, args) => {
      if (channel === 'maker:input:steer' || channel === 'maker:input:enqueue') {
        dispatched.push(args[1].text);
        if (args[1].text === 'first') return response;
        return Promise.reject(new Error('[DEVICE_LINK_DEVICE_OFFLINE] offline'));
      }
      return Promise.resolve(undefined);
    });
    await makerChatStore.steerMessage(sid, 'first', MODEL, EFFORT, PERM, WD);
    await vi.waitFor(() => expect(dispatched).toEqual(['first']));
    const send = mode === 'steer' ? makerChatStore.steerMessage : makerChatStore.sendMessage;
    const middle = send(sid, 'middle', MODEL, EFFORT, PERM, WD);
    await makerChatStore.sendMessage(sid, 'last', MODEL, EFFORT, PERM, WD);
    vi.useFakeTimers();
    try {
      rejectWrite(new Error('ENOSPC'));
      accept(true);
      expect(await middle).toBe(false);
      await vi.advanceTimersByTimeAsync(100);
      expect(dispatched).toEqual(['first', 'last']);
    } finally {
      vi.useRealTimers();
      resetDesktopRemoteOutboxForTest();
    }
  });

  it.each([
    ['queue', 'queue', 'successor persisted earlier'],
    ['queue', 'queue', 'same turn'],
    ['steer', 'queue', 'successor persisted earlier'],
    ['steer', 'queue', 'same turn'],
    ['queue', 'steer', 'successor persisted earlier'],
    ['queue', 'steer', 'same turn'],
    ['steer', 'steer', 'successor persisted earlier'],
    ['steer', 'steer', 'same turn'],
  ] as const)('after an earlier %s fails local outbox persistence, dispatches the waiting %s (%s)', async (firstMode, secondMode, timing) => {
    setDataOwnerGeneration(`outbox-fail-unblocks-next-${firstMode}-${secondMode}-${timing}`);
    resetDesktopRemoteOutboxForTest();
    const sid = `outbox-fail-unblocks-next-${firstMode}-${secondMode}-${timing}`;
    remoteProjectsStore.pinSessionOrigin('mac-mini', sid);
    let rejectFirst!: (error: Error) => void;
    let resolveSecond!: () => void;
    const bridge = (globalThis as unknown as { window: { electronAPI: Record<string, unknown> } }).window.electronAPI;
    const upsert = vi.fn((record: { kind?: string; state?: string; queued?: { content?: string } }) => {
      if (record.kind === 'message' && record.state === 'queued' && record.queued?.content === 'first message') {
        return new Promise<void>((_resolve, reject) => {
          rejectFirst = reject;
        });
      }
      if (record.kind === 'message' && record.state === 'queued' && record.queued?.content === 'second message') {
        return new Promise<void>((resolve) => {
          resolveSecond = resolve;
        });
      }
      return Promise.resolve();
    });
    bridge.remoteOutbox = {
      list: vi.fn(async () => []),
      upsert,
      remove: vi.fn(async () => {}),
      removeSession: vi.fn(async () => {}),
    };
    const sendFirst = firstMode === 'steer' ? makerChatStore.steerMessage : makerChatStore.sendMessage;
    const sendSecond = secondMode === 'steer' ? makerChatStore.steerMessage : makerChatStore.sendMessage;
    const firstSending = sendFirst(sid, 'first message', MODEL, EFFORT, PERM, WD);
    const secondSending = sendSecond(sid, 'second message', MODEL, EFFORT, PERM, WD);
    await vi.waitFor(() => expect(upsert).toHaveBeenCalledTimes(2));

    if (timing === 'same turn') {
      rejectFirst(new Error('ENOSPC'));
      resolveSecond();
      expect(await secondSending).toBe(true);
    } else {
      resolveSecond();
      expect(await secondSending).toBe(true);
      expect(remoteInvoke.mock.calls.some((call) => call[1] === 'maker:input:enqueue' || call[1] === 'maker:input:steer')).toBe(false);
      if (secondMode === 'queue') {
        expect(makerChatStore.getSnapshot(sid).pendingQueue).toMatchObject([
          { text: 'second message', remoteDelivery: { state: 'waiting' } },
        ]);
      }

      rejectFirst(new Error('ENOSPC'));
    }
    expect(await firstSending).toBe(false);

    const expectedChannel = secondMode === 'steer' ? 'maker:input:steer' : 'maker:input:enqueue';
    await vi.waitFor(() => {
      expect(
        remoteInvoke.mock.calls.some(
          (call) =>
            call[1] === expectedChannel &&
            (call[2]?.[1] as { text?: string } | undefined)?.text === 'second message',
        ),
      ).toBe(true);
    });
    if (secondMode === 'queue') {
      expect(makerChatStore.getSnapshot(sid).pendingQueue).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ remoteDelivery: { state: 'waiting' } })]),
      );
    }
    resetDesktopRemoteOutboxForTest();
  });

  it('shows the reclaimed image row after deletion and resumes it only once', async () => {
    const sid = 'reclaimed-steer-render-projection';
    makerChatStore.initGlobalListeners();
    const item = queued('image-steer', 'retain the picture');
    item.files = [{ id: 'image-file', name: 'fixture.png', path: `${WD}\\fixture.png`, ext: '.png', size: 1, category: 'image', mimeType: 'image/png' }];
    item.chatMessage.images = [{ url: 'cindy-media://fixture-image', mimeType: 'image/png', originalName: 'fixture.png' }];
    let running = true;
    let uuid = '';
    let releaseDeletion!: () => void;
    const deletion = new Promise<void>(resolve => { releaseDeletion = resolve; });
    const send = vi.fn<AgentInputCoordinatorDeps['sendToAgent']>(async () => ({ kind: 'session-dispatch', source: 'fixture', dispatched: true }));
    const coordinator = new AgentInputCoordinator({
      closeSessionForRebuild: async () => {},
      sendToAgent: send,
      steerToAgent: async (_id, _message, opts) => { uuid = opts.messageUuid!; },
      abortSession: async () => {},
      isTurnRunning: () => running,
      hasPendingInteraction: () => false,
      getAgentKind: () => 'claude-code',
      getSdkSessionId: async () => 'fixture-session',
      touchUserSend: vi.fn(async () => {}) as never,
      createUserMessage: vi.fn(async (_id, row) => {
        messageCreatedHandler?.({ sessionId: sid, message: { ...row, id: 'row-image', sessionId: sid, createdAt: item.chatMessage.createdAt } });
        return {} as never;
      }),
      emitProjection: p => projectionHandler?.(p),
      rewindPersistedUserMessageAfterClear: async (_id, clientId) => {
        await deletion;
        messageDeletedHandler?.({ sessionId: sid, clientId, clientIds: [clientId] });
      },
    });
    const rendered = () => {
      const s = makerChatStore.getSnapshot(sid);
      return appendPendingQueueItems(buildRenderItems(s.messages).items, s.pendingQueue.map(q => q.chatMessage), s.messages);
    };
    await coordinator.steer(sid, item);
    expect(makerChatStore.getSnapshot(sid).messages.map(m => m.clientId)).toContain(item.clientId);
    coordinator.stop(sid, { keepQueue: true, pauseQueue: true });
    coordinator.reclaimDiscardedSteers(sid, [uuid]);
    await expect.poll(() => coordinator.getProjection(sid).queueAbortPending).toBe(false);
    expect(coordinator.getProjection(sid).pendingQueue).toHaveLength(1);
    releaseDeletion();
    await expect.poll(() => rendered().filter(row => row.type === 'message' && row.pending).length).toBe(1);
    const row = rendered().find(row => row.type === 'message' && row.pending);
    expect(row?.type === 'message' && row.message.images).toEqual(item.chatMessage.images);
    expect(makerChatStore.getSnapshot(sid).messages).toEqual([]);
    coordinator.reclaimDiscardedSteers(sid, [uuid]);
    running = false;
    coordinator.resume(sid);
    coordinator.resume(sid);
    await expect.poll(() => send.mock.calls.length).toBe(1);
    await expect.poll(() => coordinator.getProjection(sid).pendingQueue.length).toBe(0);
    expect(send.mock.calls[0]?.[1]).toEqual(expect.objectContaining({
      content: expect.arrayContaining([expect.objectContaining({ type: 'image', path: item.files[0]!.path })]),
    }));
  });

  it('sends a prepared enqueue intent and mirrors the returned projection', async () => {
    const sid = `enqueue-${Math.random().toString(36).slice(2, 8)}`;
    const file = {
      id: 'file-1',
      name: 'report.pdf',
      path: 'C:\\workspace\\report.pdf',
      ext: '.pdf',
      size: 1234,
      category: 'pdf' as const,
      mimeType: 'application/pdf',
    };
    const mention = { type: 'file' as const, name: 'config.json', path: 'C:\\workspace\\config.json' };

    makerChatStore.sendMessage(
      sid,
      'hello',
      MODEL,
      EFFORT,
      PERM,
      WD,
      [file],
      [mention],
      { vendorOptions: { temperature: 0.2 } },
    );
    await flushPromises();

    expect(input.enqueue).toHaveBeenCalledTimes(1);
    const [sessionId, item, opts] = input.enqueue.mock.calls[0] as [
      string,
      AgentInputQueuedMessage,
      { sendAtMs: number },
    ];
    expect(sessionId).toBe(sid);
    expect(opts.sendAtMs).toEqual(expect.any(Number));
    expect(item).toMatchObject({
      text: 'hello',
      model: MODEL,
      effort: EFFORT,
      permissionMode: PERM,
      workingDir: WD,
      vendorOptions: { temperature: 0.2 },
      mentions: [mention],
      files: [expect.objectContaining({ path: 'C:\\workspace\\report.pdf' })],
      createOpts: {
        agentKind: 'claude-code',
        workingDir: WD,
        model: MODEL,
        effort: EFFORT,
        permissionMode: PERM,
        userPrompt: 'test user prompt',
        makerMemoryEnabled: true,
        displayReasoning: 'summarized',
        vendorOptions: { temperature: 0.2 },
      },
    });
    expect(item.chatMessage.clientId).toBe(item.clientId);
    expect(item.persistedContent).toContain('"hello"');
    expect(legacySend).not.toHaveBeenCalled();

    const snap = makerChatStore.getSnapshot(sid);
    expect(snap.pendingQueue.map((q) => q.text)).toEqual(['hello']);
    expect(snap.messages).toHaveLength(0);
    expect(snap.isFirstMessage).toBe(false);
  });

  it('recovers a Worker assignment after reloading the persisted first message with a local annotated image', async () => {
    const leadSessionId = 'lead-with-annotated-image';
    const identity = { clientId: 'first-message-with-image', createdAt: '2026-12-08T00:00:00.000Z' };
    const file: AttachedFile = {
      id: 'first-image',
      name: 'screenshot.png',
      path: 'C:\\workspace\\screenshot.png',
      ext: '.png',
      category: 'image',
      mimeType: 'image/png',
      size: 10,
      annotationStrokes: [{ points: [{ x: 0.1, y: 0.1 }] }],
    };
    const values = new Map<string, string>();
    vi.stubGlobal('window', {
      ...window,
      localStorage: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
        removeItem: (key: string) => values.delete(key),
      },
    });
    onTestFinished(() => { vi.unstubAllGlobals(); });
    const dispatchOrcaUiAssignment = vi.fn(async () => ({ ok: true }));
    Object.assign(window.electronAPI.maker, { dispatchOrcaUiAssignment });
    const assignment = {
      workerSessionId: 'worker-with-image-context',
      initialTask: 'Inspect the screenshot',
      snapshotBeforeMs: Date.parse(identity.createdAt),
      leadMessageClientId: identity.clientId,
    };
    rememberDeferredUiAssignment(leadSessionId, assignment);

    expect(await makerChatStore.sendMessage(
      leadSessionId, 'Look at this', MODEL, EFFORT, PERM, WD, [file], undefined,
      { firstMessageIdentity: identity },
    )).toBe(true);
    expect(annotationBurnInMocks.materialize).toHaveBeenCalledOnce();
    expect(input.enqueue).toHaveBeenCalledOnce();
    const [, item] = input.enqueue.mock.calls[0];
    vi.mocked(listMessages).mockResolvedValueOnce([{
      id: 'persisted-image-message',
      clientId: item.clientId,
      sessionId: leadSessionId,
      role: 'user',
      content: item.persistedContent,
      createdAt: item.chatMessage.createdAt!,
      toolUseId: null,
      agentMeta: null,
    }]);

    makerChatStore.reloadMessages(leadSessionId);
    await vi.waitFor(() => expect(makerChatStore.getSnapshot(leadSessionId).historyLoaded).toBe(true));
    const recover = () => getRecoverableDeferredUiAssignment({
      leadSessionId,
      messages: makerChatStore.getSnapshot(leadSessionId).messages,
      remoteRouteUnavailable: false,
    });
    expect(recover()).toEqual(assignment);
    await dispatchDeferredUiAssignment(leadSessionId, recover());

    expect(item.chatMessage).toMatchObject(identity);
    expect(dispatchOrcaUiAssignment).toHaveBeenCalledExactlyOnceWith(
      leadSessionId, assignment.workerSessionId, assignment.initialTask, assignment.snapshotBeforeMs, true,
    );
    expect(recover()).toBeUndefined();
    expect(input.enqueue).toHaveBeenCalledOnce();
  });

  it('marks only dictated composer sends; typed queue items keep their exact shape', async () => {
    const sid = `voice-${Math.random().toString(36).slice(2, 8)}`;
    const identity = (clientId: string) => ({ clientId, createdAt: '2026-12-07T00:00:00.000Z' });

    makerChatStore.sendMessage(sid, 'same text', MODEL, EFFORT, PERM, WD, undefined, undefined, {
      firstMessageIdentity: identity('typed'),
    });
    makerChatStore.sendMessage(sid, 'same text', MODEL, EFFORT, PERM, WD, undefined, undefined, {
      firstMessageIdentity: identity('dictated'),
      voiceDictation: true,
    });
    await makerChatStore.steerMessage(sid, 'steer text', MODEL, EFFORT, PERM, WD, undefined, undefined, {
      voiceDictation: true,
    });
    await flushPromises();

    const items = input.enqueue.mock.calls.map((call) => call[1] as AgentInputQueuedMessage);
    const typed = items.find((item) => item.clientId === 'typed')!;
    const dictated = items.find((item) => item.clientId === 'dictated')!;
    expect('voiceDictation' in typed).toBe(false);
    expect(dictated.voiceDictation).toBe(true);
    const { voiceDictation: _marker, ...dictatedWithoutMarker } = dictated;
    const normalize = (item: object) => JSON.stringify(item).replace(/"(typed|dictated)"/g, '"<id>"');
    expect(normalize(dictatedWithoutMarker)).toBe(normalize(typed));
    expect(dictated.persistedContent).toBe(typed.persistedContent);
    expect(JSON.stringify(dictated.chatMessage)).not.toContain('voiceDictation');
    expect(input.steer).toHaveBeenCalledWith(
      sid,
      expect.objectContaining({ text: 'steer text', voiceDictation: true }),
      { touchUserSend: true },
    );
  });

  it('keeps the voice dictation marker when a queued row is edited', async () => {
    const dictated = { ...queued('q-voice', 'dictated text'), voiceDictation: true as const };
    const typed = queued('q-typed', 'typed text');

    makerChatStore.initGlobalListeners();
    for (const item of [dictated, typed]) {
      const sid = `voice-edit-${item.clientId}-${Math.random().toString(36).slice(2, 8)}`;
      projectionHandler?.(projection(sid, { pendingQueue: [item] }));
      await makerChatStore.updateQueueItemContent(sid, item.clientId, {
        content: {
          text: `${item.text} edited`,
          mentions: [],
          hasQuotes: false,
          agentReferences: [],
          pastedTextRanges: [],
          slashCommandRanges: [],
        },
        files: [],
      });
    }

    const replacements = input.updateContent.mock.calls.map((call) => call[2] as AgentInputQueuedMessage);
    expect(replacements.find((item) => item.clientId === 'q-voice')?.voiceDictation).toBe(true);
    expect('voiceDictation' in replacements.find((item) => item.clientId === 'q-typed')!).toBe(false);
  });

  it('marks a typed queued row once the edit adds dictated text', async () => {
    const typed = queued('q-typed-then-voice', 'typed text');
    const sid = `voice-edit-added-${Math.random().toString(36).slice(2, 8)}`;

    makerChatStore.initGlobalListeners();
    projectionHandler?.(projection(sid, { pendingQueue: [typed] }));
    await makerChatStore.updateQueueItemContent(sid, typed.clientId, {
      content: {
        text: 'typed text plus dictated words',
        mentions: [],
        hasQuotes: false,
        agentReferences: [],
        pastedTextRanges: [],
        slashCommandRanges: [],
      },
      files: [],
      voiceDictation: true,
    });

    const replacement = input.updateContent.mock.calls
      .map((call) => call[2] as AgentInputQueuedMessage)
      .find((item) => item.clientId === typed.clientId);
    expect(replacement?.voiceDictation).toBe(true);
  });

  it('clears first-message state when main broadcasts the persisted user row', () => {
    const sid = `db-user-${Math.random().toString(36).slice(2, 8)}`;

    makerChatStore.initGlobalListeners();
    expect(makerChatStore.getSnapshot(sid).isFirstMessage).toBe(true);

    messageCreatedHandler?.({
      sessionId: sid,
      message: {
        id: 'm-1',
        clientId: 'user-1',
        sessionId: sid,
        role: 'user',
        content: 'hello from db',
        toolUseId: null,
        agentMeta: null,
        createdAt: '2026-06-07T00:00:00.000Z',
      },
    });

    const snap = makerChatStore.getSnapshot(sid);
    expect(snap.isFirstMessage).toBe(false);
    expect(snap.messages).toMatchObject([
      { clientId: 'user-1', role: 'user', content: 'hello from db' },
    ]);
  });

  it('treats main input projection as the queue source of truth', () => {
    const sid = `projection-${Math.random().toString(36).slice(2, 8)}`;
    const item = queued('q-1', 'from main');

    makerChatStore.initGlobalListeners();
    projectionHandler?.(projection(sid, {
      pendingQueue: [item],
      continuationInFlightClientId: 'q-continue',
      steeringQueueClientIds: ['q-1'],
      queuePaused: true,
      queueExpanded: true,
      queueInteractionLocks: ['drag'],
      queueEditLocks: ['q-1'],
      queueAbortPending: true,
      error: 'paused',
      recovery: { kind: 'queue-head', clientId: 'q-1' },
      errorRetryText: 'from main',
    }));

    const snap = makerChatStore.getSnapshot(sid);
    expect(snap.pendingQueue).toEqual([item]);
    expect(snap.continuationInFlightClientId).toBe('q-continue');
    expect(snap.steeringQueueClientIds).toEqual(['q-1']);
    expect(snap.queuePaused).toBe(true);
    expect(snap.queueExpanded).toBe(true);
    expect(snap.queueInteractionLocks).toEqual(['drag']);
    expect(snap.queueEditLocks).toEqual(['q-1']);
    expect(snap.queueAbortPending).toBe(true);
    expect(makerChatStore.getLightSnapshot(sid)).toMatchObject({
      queueEditLocks: ['q-1'], queueInteractionLocks: ['drag'], queueAbortPending: true,
    });
    expect(snap.error).toBe('paused');
    expect(snap.errorRetryText).toBe('from main');

    projectionHandler?.(projection(sid));
    expect(makerChatStore.getSnapshot(sid).continuationInFlightClientId).toBeNull();
    expect(makerChatStore.getLightSnapshot(sid)).toMatchObject({
      queueEditLocks: [], queueInteractionLocks: [], queueAbortPending: false,
    });
  });

  it('keeps the newer local queue push when a stamped move reply arrives late', async () => {
    const sid = 'local-stamped-move-' + crypto.randomUUID();
    const previousOwner = getDataOwnerGeneration();
    onTestFinished(() => setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation));
    setDataOwnerGeneration('queue-owner', 17);
    Object.assign(window.electronAPI, { hostClientMode: true });
    makerChatStore.initGlobalListeners();
    const a = queued('a', 'a');
    const b = queued('b', 'b');
    let release!: (value: AgentInputProjection) => void;
    input.move.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    makerChatStore.moveQueueItem(sid, 'b', 0);
    expect(input.move).toHaveBeenCalledWith(sid, 'b', 0, undefined, { dataOwnerId: 'queue-owner', ownerGeneration: 17 });
    projectionHandler?.(projection(sid, { queueSnapshot: { host: 'local', sequence: 6 },
      pendingQueue: [b, a], queueInteractionLocks: ['drag'] }));
    if (process.env.F03_SLOW_FS === '1') await new Promise(resolve => setTimeout(resolve, 8));
    release(projection(sid, { queueSnapshot: { host: 'local', sequence: 5 }, pendingQueue: [a, b],
      queueInteractionLocks: ['execution-pause'] }));
    await flushPromises();
    const snapshot = makerChatStore.getSnapshot(sid);
    expect(snapshot.queueInteractionLocks).toEqual(['drag']);
    expect(snapshot.pendingQueue.map(item => item.clientId)).toEqual(['b', 'a']);
  });

  it('delegates queue row operations to main input intents', async () => {
    const sid = `row-${Math.random().toString(36).slice(2, 8)}`;
    const item = queued('q-row', 'queued row');

    makerChatStore.initGlobalListeners();
    projectionHandler?.(projection(sid, { pendingQueue: [item] }));

    const ok = await makerChatStore.steerQueuedMessage(sid, item.clientId);
    makerChatStore.updateQueueItem(sid, item.clientId, 'edited');
    makerChatStore.moveQueueItem(sid, item.clientId, 0);
    makerChatStore.removeFromQueue(sid, item.clientId);
    makerChatStore.setQueueExpanded(sid, true);
    makerChatStore.setQueueInteractionLock(sid, 'drag', true);
    makerChatStore.setQueueEditLock(sid, item.clientId, true);
    await flushPromises();

    expect(ok).toBe(true);
    expect(input.steer).toHaveBeenCalledWith(sid, item, { removeFromQueue: true });
    expect(input.updateText).toHaveBeenCalledWith(sid, item.clientId, 'edited', []);
    expect(input.move).toHaveBeenCalledWith(sid, item.clientId, 0);
    expect(input.remove).toHaveBeenCalledWith(sid, item.clientId);
    expect(input.setExpanded).toHaveBeenCalledWith(sid, true);
    expect(input.setInteractionLock).toHaveBeenCalledWith(sid, 'drag', true);
    expect(input.setEditLock).toHaveBeenCalledWith(sid, item.clientId, true);
    expect(legacySteer).not.toHaveBeenCalled();
  });

  it.each([
    ['remove', (sid: string): void => makerChatStore.removeFromQueue(sid, 'a'), { order: 'bc' }],
    ['move', (sid: string) => makerChatStore.moveQueueItem(sid, 'b', 0), { order: 'bac' }],
    ['setHold', (sid: string) => makerChatStore.setQueueHold(sid, 'b'), { held: 'b' }],
    ['steer', (sid: string): void => void makerChatStore.steerQueuedMessage(sid, 'a').catch(() => false), { steering: 'a' }],
    ['resume', (sid: string) => makerChatStore.resumeQueue(sid), { paused: false }],
  ] as const)('shows a queue %s at once, keeps it over an older host push, and restores the queue when it fails', async (action, change, changed) => {
    const sid = `optimistic-${action}-${crypto.randomUUID()}`;
    const shown = () => {
      const now = makerChatStore.getSnapshot(sid);
      const ids = (rows: readonly { clientId: string }[]) => rows.map((row) => row.clientId).join('');
      return {
        order: ids(now.pendingQueue), held: ids(now.pendingQueue.filter((row) => row.held)),
        steering: now.steeringQueueClientIds.join(''), paused: now.queuePaused,
      };
    };
    const push = (...ids: string[]) => projectionHandler?.(projection(sid, {
      queuePaused: action === 'resume', pendingQueue: ids.map((id) => queued(id, id)),
    }));
    const toastError = vi.spyOn(toast, 'error').mockReturnValue('error');
    onTestFinished(() => toastError.mockRestore());
    const answer = Promise.withResolvers<never>();
    input[action].mockImplementationOnce(() => answer.promise);
    makerChatStore.initGlobalListeners();
    push('a', 'b', 'c');
    const before = shown();

    change(sid);
    expect(shown()).toEqual({ ...before, ...changed });
    push('a', 'b', 'c', 'd');
    expect(shown()).toEqual({ ...before, ...changed, order: `${'order' in changed ? changed.order : before.order}d` });

    answer.reject(new Error('offline'));
    await vi.waitFor(() => expect(toastError.mock.calls.length > 0 || makerChatStore.getSnapshot(sid).error !== null).toBe(true));
    expect(shown()).toEqual({ ...before, order: 'abcd' });
  });

  it('refuses to steer a row the host marks as the stop point', async () => {
    const sid = `row-held-${Math.random().toString(36).slice(2, 8)}`;
    const item = queued('q-held', 'paused row');

    makerChatStore.initGlobalListeners();
    projectionHandler?.(projection(sid, { pendingQueue: [{ ...item, held: true }] }));

    await expect(makerChatStore.steerQueuedMessage(sid, item.clientId)).resolves.toBe(false);
    expect(input.steer).not.toHaveBeenCalled();
  });

  it.each([
    { text: 'edited A\n\ninserted paragraph\n\nedited B', groups: ['edited A → A.png', 'edited B → B.txt'] },
    { text: 'edited A\ninserted paragraph\nedited B', groups: ['edited A → A.png', 'edited B → B.txt'] },
    { text: 'one entirely rewritten paragraph', groups: [] },
  ])('keeps a merged attachment edit until confirmed and reopens the saved message: $text', async ({ text, groups }) => {
    const sid = 'edit-association-' + text.length;
    const item = queued('a', 'A\n\nB');
    item.manualMergeSections = [{ end: 1, fileCount: 1 }, { end: 4, fileCount: 1 }];
    item.files = [
      { id: 'image', name: 'A.png', path: '/A.png', category: 'image', ext: 'png', mimeType: 'image/png', size: 1 },
      { id: 'document', name: 'B.txt', path: '/B.txt', category: 'file', ext: 'txt', mimeType: 'text/plain', size: 1 },
    ];
    makerChatStore.initGlobalListeners();
    projectionHandler?.(projection(sid, { pendingQueue: [item] }));
    const confirmAttachmentEdit = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const edit = {
      content: { text, mentions: [], hasQuotes: false, agentReferences: [], pastedTextRanges: [], slashCommandRanges: [] },
      files: item.files, confirmAttachmentEdit,
    };
    expect(await makerChatStore.updateQueueItemContent(sid, 'a', edit)).toBe(false);
    expect(confirmAttachmentEdit).toHaveBeenCalledWith(groups);
    expect(input.updateContent).not.toHaveBeenCalled();
    expect(makerChatStore.getSnapshot(sid).pendingQueue[0]?.text).toBe(item.text);
    input.updateContent.mockImplementationOnce(async (_session, _client, payload) => {
      const { attachmentEditApproval } = payload as AgentInputQueuedMessage & { attachmentEditApproval: string };
      expect(() => updateQueuedMessageContent(item, payload)).toThrow('QUEUE_ATTACHMENT_ASSOCIATION_CONFIRMATION_REQUIRED');
      expect(() => updateQueuedMessageContent(item, { ...payload, text: text + '!' }, attachmentEditApproval)).toThrow();
      const updated = updateQueuedMessageContent(item, payload, attachmentEditApproval);
      const restored = JSON.parse(JSON.stringify(sanitizeQueuedMessageForPersistence(updated))) as AgentInputQueuedMessage;
      return projection(sid, { pendingQueue: [restored] });
    });
    expect(await makerChatStore.updateQueueItemContent(sid, 'a', edit)).toBe(true);
    const reopened = makerChatStore.getSnapshot(sid).pendingQueue[0]!;
    expect(reopened.text).toBe(text);
    const draft = queueMessageToComposerEditDraft(sid, reopened);
    expect(draft.originalAttachmentIds).toEqual(['image', 'document']);
    expect(draft.draft.text?.content?.map(paragraph =>
      (paragraph.content ?? []).map(node => node.text ?? '').join('')).join('\n')).toBe(text);
    const message = buildMakerUserMessage(reopened);
    const separator = text.includes('\n\n') ? '\n\n' : '\n';
    expect(message).toMatchObject({ content: groups.length ? [
      { type: 'text', text: 'edited A' }, { type: 'image', path: '/A.png' },
      { type: 'text', text: separator + 'inserted paragraph' }, { type: 'text', text: separator + 'edited B' },
      { type: 'file', path: '/B.txt', manualMergeAttachment: true },
    ] : [{ type: 'text', text }, { type: 'image', path: '/A.png' }, { type: 'file', path: '/B.txt' }] });
  });

  it('retains a merged draft when an edit adds a directory mention', async () => {
    const sid = 'merged-draft-directory';
    const item = queued('a', 'A\n\nB');
    item.manualMergeSections = [{ end: 1, fileCount: 0 }, { end: 4, fileCount: 0 }];
    makerChatStore.initGlobalListeners();
    projectionHandler?.(projection(sid, { pendingQueue: [item] }));
    const confirmAttachmentEdit = vi.fn().mockResolvedValue(true);
    const saved = await makerChatStore.updateQueueItemContent(sid, 'a', {
      content: { text: 'edited A\n\nB', mentions: [{ type: 'dir', name: 'docs', path: '/docs' }],
        hasQuotes: false, agentReferences: [], pastedTextRanges: [], slashCommandRanges: [] },
      files: [], confirmAttachmentEdit,
    });
    expect(saved).toBe(false);
    expect(confirmAttachmentEdit).not.toHaveBeenCalled();
    expect(input.updateContent).not.toHaveBeenCalled();
    expect(makerChatStore.getSnapshot(sid).pendingQueue[0]).toMatchObject(item);
  });

  it('replaces queued text and attachments through update-content', async () => {
    const sid = `content-${Math.random().toString(36).slice(2, 8)}`;
    const item = queued('q-content', 'keep metadata');
    item.chatMessage.quotesEncoded = true;
    item.chatMessage.slashCommandRanges = [{ start: 0, end: 4 }];
    const replyQuote = { clientId: 'quoted-1', role: 'assistant' as const, excerpt: 'the quoted reply' };
    item.chatMessage.replyQuote = replyQuote;

    makerChatStore.initGlobalListeners();
    projectionHandler?.(projection(sid, { pendingQueue: [item] }));

    const saved = await makerChatStore.updateQueueItemContent(sid, item.clientId, {
      content: {
        text: item.text,
        mentions: [],
        hasQuotes: false,
        agentReferences: [],
        pastedTextRanges: [],
        slashCommandRanges: [],
      },
      files: [
        {
          id: 'new-image',
          name: 'new.png',
          path: 'C:\\images\\new.png',
          ext: 'png',
          size: 123,
          category: 'image',
          mimeType: 'image/png',
          url: 'xdt-image://session/new.png',
        },
      ],
    });

    expect(saved).toBe(true);
    expect(input.updateContent).toHaveBeenCalledWith(
      sid,
      item.clientId,
      expect.objectContaining({
        clientId: item.clientId,
        files: [expect.objectContaining({ id: 'new-image' })],
        chatMessage: expect.objectContaining({
          quotesEncoded: true,
          slashCommandRanges: [{ start: 0, end: 4 }],
          replyQuote,
        }),
      }),
    );
    const replacement = input.updateContent.mock.calls.at(-1)?.[2] as AgentInputQueuedMessage;
    expect(JSON.parse(replacement.persistedContent ?? '{}').replyQuote).toEqual(replyQuote);
  });

  it('keeps the model copy of a supplementary answer when its queue edit is saved untouched', async () => {
    const sid = `reply-edit-${Math.random().toString(36).slice(2, 8)}`;
    const nativeText = '<send_user_message_question_reply>\n[{"questionItemId":"q1","answer":"A"}]\n</send_user_message_question_reply>';
    const readable = '> Which one?\n\nA';
    const item = queued('question-reply:r1:abc', nativeText);
    item.persistedContent = JSON.stringify({ text: readable, images: [], files: [] });
    item.chatMessage.content = readable;
    makerChatStore.initGlobalListeners();
    projectionHandler?.(projection(sid, { pendingQueue: [item] }));
    const draft = (text: string) => ({
      content: { text, mentions: [], hasQuotes: false, agentReferences: [], pastedTextRanges: [], slashCommandRanges: [] },
      files: [],
    });

    await makerChatStore.updateQueueItemContent(sid, item.clientId, draft(readable));
    const untouched = input.updateContent.mock.calls.at(-1)?.[2] as AgentInputQueuedMessage;
    expect(untouched.text).toBe(nativeText);
    expect(untouched.chatMessage.content).toBe(readable);

    await makerChatStore.updateQueueItemContent(sid, item.clientId, draft('> Which one?\n\nB'));
    const edited = input.updateContent.mock.calls.at(-1)?.[2] as AgentInputQueuedMessage;
    expect(edited.text).toBe('> Which one?\n\nB');
  });

  it('accepts queue attachment projections after transport materializes base64', async () => {
    const sid = `transport-fields-${Math.random().toString(36).slice(2, 8)}`;
    const item = queued('q-transport-fields', 'keep transport fields out of intent');
    makerChatStore.initGlobalListeners();
    projectionHandler?.(projection(sid, { pendingQueue: [item] }));
    input.updateContent.mockImplementationOnce(
      async (sessionId: string, _clientId: string, replacement: AgentInputQueuedMessage) =>
        projection(sessionId, {
          pendingQueue: [
            {
              ...replacement,
              files: (replacement.files ?? []).map((file) => ({
                ...file,
                path: 'C:\\remote-cache\\materialized.png',
                url: 'xdt-image://remote/materialized.png',
                size: 87,
                sha256: 'a'.repeat(64),
                base64: undefined,
              })),
            },
          ],
        }),
    );

    const saved = await makerChatStore.updateQueueItemContent(sid, item.clientId, {
      content: {
        text: item.text,
        mentions: [],
        hasQuotes: false,
        agentReferences: [],
        pastedTextRanges: [],
        slashCommandRanges: [],
      },
      files: [
        {
          id: 'transport-image',
          name: 'transport.png',
          path: 'C:\\images\\transport.png',
          ext: 'png',
          size: 123,
          category: 'image',
          mimeType: 'image/png',
          base64: 'dHJhbnNwb3J0LWltYWdl',
        },
      ],
    });

    expect(saved).toBe(true);
  });

  it('recycles an ordinary controller image after a remote queue edit is accepted', async () => {
    const sid = `remote-image-${Math.random().toString(36).slice(2, 8)}`;
    const deviceId = 'dev-remote-image';
    const item = queued('q-remote-image', 'ordinary remote image edit');
    const sourceUrl = 'xdt-image://session/ordinary-source.png';
    const source: AttachedFile = {
      id: 'remote-image',
      name: 'ordinary-source.png',
      path: 'C:\\images\\ordinary-source.png',
      ext: 'png',
      size: 123,
      category: 'image',
      mimeType: 'image/png',
      url: sourceUrl,
    };
    makerChatStore.initGlobalListeners();
    projectionHandler?.(projection(sid, { pendingQueue: [item] }));
    remoteProjectsStore.setDeviceSessions(deviceId, 'Remote Mac', [{ id: sid } as never]);
    remoteInvoke.mockImplementation(async (_deviceId, channel, args) => {
      expect(channel).toBe('maker:input:update-content');
      const replacement = args[2] as AgentInputQueuedMessage;
      return projection(sid, {
        pendingQueue: [
          {
            ...replacement,
            files: (replacement.files ?? []).map((file) => ({
              ...file,
              path: 'C:\\remote-cache\\ordinary.png',
              url: 'xdt-image://remote/ordinary.png',
            })),
          },
        ],
      });
    });

    const saved = await makerChatStore.updateQueueItemContent(sid, item.clientId, {
      content: {
        text: item.text,
        mentions: [],
        hasQuotes: false,
        agentReferences: [],
        pastedTextRanges: [],
        slashCommandRanges: [],
      },
      files: [source],
    });

    expect(saved).toBe(true);
    expect(cleanupCachedImages).toHaveBeenCalledWith([sourceUrl]);
  });

  it('recycles a newly annotated remote queue edit source only after acceptance', async () => {
    const sid = `remote-annotation-${Math.random().toString(36).slice(2, 8)}`;
    const deviceId = 'dev-remote-annotation';
    const item = queued('q-remote-annotation', 'annotated remote edit');
    const sourceUrl = 'xdt-image://session/annotation-source.png';
    const burnedUrl = 'xdt-image://session/annotation-burned.png';
    const source: AttachedFile = {
      id: 'remote-annotation',
      name: 'annotation-source.png',
      path: 'C:\\images\\annotation-source.png',
      ext: 'png',
      size: 123,
      category: 'image',
      mimeType: 'image/png',
      url: sourceUrl,
      annotationStrokes: [{ points: [{ x: 0.1, y: 0.2 }] }],
    };
    makerChatStore.initGlobalListeners();
    projectionHandler?.(projection(sid, { pendingQueue: [item] }));
    remoteProjectsStore.setDeviceSessions(deviceId, 'Remote Mac', [{ id: sid } as never]);
    annotationBurnInMocks.materialize.mockResolvedValueOnce([
      {
        ...source,
        url: burnedUrl,
        annotated: true,
        annotationStrokes: undefined,
        annotationSourceUrl: undefined,
      },
    ]);
    remoteInvoke.mockImplementation(async (_deviceId, channel, args) => {
      expect(channel).toBe('maker:input:update-content');
      const replacement = args[2] as AgentInputQueuedMessage;
      return projection(sid, { pendingQueue: [replacement] });
    });

    const saved = await makerChatStore.updateQueueItemContent(sid, item.clientId, {
      content: {
        text: item.text,
        mentions: [],
        hasQuotes: false,
        agentReferences: [],
        pastedTextRanges: [],
        slashCommandRanges: [],
      },
      files: [source],
    });

    expect(saved).toBe(true);
    expect(cleanupCachedImages).toHaveBeenCalledWith([sourceUrl]);
  });

  it('keeps an annotated remote queue edit source when the replacement is rejected', async () => {
    const sid = `remote-annotation-rejected-${Math.random().toString(36).slice(2, 8)}`;
    const deviceId = 'dev-remote-annotation-rejected';
    const item = queued('q-remote-annotation-rejected', 'annotated remote edit');
    const sourceUrl = 'xdt-image://session/rejected-annotation-source.png';
    const burnedUrl = 'xdt-image://session/rejected-annotation-burned.png';
    const source: AttachedFile = {
      id: 'remote-annotation-rejected',
      name: 'rejected-annotation-source.png',
      path: 'C:\\images\\rejected-annotation-source.png',
      ext: 'png',
      size: 123,
      category: 'image',
      mimeType: 'image/png',
      url: sourceUrl,
      annotationStrokes: [{ points: [{ x: 0.1, y: 0.2 }] }],
    };
    makerChatStore.initGlobalListeners();
    projectionHandler?.(projection(sid, { pendingQueue: [item] }));
    remoteProjectsStore.setDeviceSessions(deviceId, 'Remote Mac', [{ id: sid } as never]);
    annotationBurnInMocks.materialize.mockResolvedValueOnce([
      {
        ...source,
        url: burnedUrl,
        annotated: true,
        annotationStrokes: undefined,
        annotationSourceUrl: undefined,
      },
    ]);
    remoteInvoke.mockResolvedValue(projection(sid, { pendingQueue: [item] }));

    const saved = await makerChatStore.updateQueueItemContent(sid, item.clientId, {
      content: {
        text: item.text,
        mentions: [],
        hasQuotes: false,
        agentReferences: [],
        pastedTextRanges: [],
        slashCommandRanges: [],
      },
      files: [source],
    });

    expect(saved).toBe(false);
    expect(cleanupCachedImages).toHaveBeenCalledTimes(1);
    expect(cleanupCachedImages).toHaveBeenCalledWith([burnedUrl]);
  });

  it('cleans original queue attachment artifacts only after an accepted replacement', async () => {
    const sid = `cleanup-content-${Math.random().toString(36).slice(2, 8)}`;
    const item = queued('q-cleanup-content', 'keep text');
    item.files = [
      {
        id: 'old-image',
        name: 'old.png',
        path: 'C:\\images\\old.png',
        ext: 'png',
        size: 1,
        category: 'image',
        mimeType: 'image/png',
        url: 'xdt-image://session/old.png',
        annotated: true,
      },
      {
        id: 'old-staged-file',
        name: 'old.exe',
        path: 'C:\\cache\\old.bin',
        ext: 'exe',
        size: 1,
        category: 'file',
        mimeType: 'application/octet-stream',
      },
    ];
    item.chatMessage.retryFiles = [
      {
        ...item.files[0],
        annotationSourceUrl: 'xdt-image://session/old-source.png',
        annotationStrokes: [{ points: [{ x: 0.25, y: 0.75 }] }],
      },
    ];

    makerChatStore.initGlobalListeners();
    projectionHandler?.(projection(sid, { pendingQueue: [item] }));

    const saved = await makerChatStore.updateQueueItemContent(sid, item.clientId, {
      content: {
        text: item.text,
        mentions: [],
        hasQuotes: false,
        agentReferences: [],
        pastedTextRanges: [],
        slashCommandRanges: [],
      },
      files: [],
    });

    expect(saved).toBe(true);
    expect(cleanupCachedImages).toHaveBeenCalledWith([
      'xdt-image://session/old.png',
      'xdt-image://session/old-source.png',
    ]);
    expect(cleanupStagedChatAttachments).toHaveBeenCalledWith(['C:\\cache\\old.bin']);
  });

  it('uses the editor mentions when visible text is unchanged', async () => {
    const sid = 'same-text-mentions-' + Math.random().toString(36).slice(2, 8);
    const item = queued('q-same-text-mentions', 'keep @src/app.ts');
    item.mentions = [{ type: 'file', name: 'app.ts', path: 'src/app.ts' }];

    makerChatStore.initGlobalListeners();
    projectionHandler?.(projection(sid, { pendingQueue: [item] }));

    const saved = await makerChatStore.updateQueueItemContent(sid, item.clientId, {
      content: {
        text: item.text,
        mentions: [],
        hasQuotes: false,
        agentReferences: [],
        pastedTextRanges: [],
        slashCommandRanges: [],
      },
      files: [],
    });

    expect(saved).toBe(true);
    expect(input.updateContent).toHaveBeenCalledWith(
      sid,
      item.clientId,
      expect.objectContaining({ mentions: [] }),
    );
  });

  it('rejects a queue edit when the projection keeps stale mentions', async () => {
    const sid = 'stale-mentions-' + Math.random().toString(36).slice(2, 8);
    const item = queued('q-stale-mentions', 'keep @src/app.ts');
    item.mentions = [{ type: 'file', name: 'app.ts', path: 'src/app.ts' }];

    makerChatStore.initGlobalListeners();
    projectionHandler?.(projection(sid, { pendingQueue: [item] }));
    input.updateContent.mockImplementationOnce(async () =>
      projection(sid, { pendingQueue: [item] }),
    );

    const saved = await makerChatStore.updateQueueItemContent(sid, item.clientId, {
      content: {
        text: item.text,
        mentions: [],
        hasQuotes: false,
        agentReferences: [],
        pastedTextRanges: [],
        slashCommandRanges: [],
      },
      files: [],
    });

    expect(saved).toBe(false);
  });

  it('falls back to update-text when an old device-link target lacks update-content', async () => {
    const sid = `legacy-content-${Math.random().toString(36).slice(2, 8)}`;
    const item = queued('q-legacy-content', 'old text');
    makerChatStore.initGlobalListeners();
    projectionHandler?.(projection(sid, { pendingQueue: [item] }));
    input.updateContent.mockRejectedValueOnce(
      new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] update-content unavailable'),
    );
    input.updateText.mockImplementationOnce(async (sessionId: string) =>
      projection(sessionId, {
        pendingQueue: [{
          ...item,
          text: 'edited text',
          persistedContent: item.persistedContent,
          chatMessage: { ...item.chatMessage, content: 'edited text' },
        }],
      }),
    );

    const saved = await makerChatStore.updateQueueItemContent(sid, item.clientId, {
      content: {
        text: 'edited text',
        mentions: [],
        hasQuotes: false,
        agentReferences: [],
        pastedTextRanges: [],
        slashCommandRanges: [],
      },
      files: [],
    });

    expect(saved).toBe(true);
    expect(input.updateText).toHaveBeenCalledWith(sid, item.clientId, 'edited text', undefined);
  });

  it('falls back for an unchanged annotation on an old target but rejects changed strokes', async () => {
    const sid = `legacy-annotation-${Math.random().toString(36).slice(2, 8)}`;
    const deviceId = 'dev-legacy-annotation';
    const sourceUrl = 'xdt-image://session/legacy-source.jpg';
    const burnedUrl = 'xdt-image://session/legacy-burned.png';
    const rematerializedUrl = 'xdt-image://session/legacy-rematerialized.png';
    const strokes = [{ points: [{ x: 0.2, y: 0.8 }] }];
    const item = queued('q-legacy-annotation', 'old text');
    item.files = [{
      id: 'legacy-annotation',
      name: 'legacy-burned.png',
      originalName: 'legacy-burned.png',
      path: 'C:\\images\\legacy-burned.png',
      ext: '.png',
      size: 123,
      category: 'image',
      mimeType: 'image/png',
      url: burnedUrl,
      annotated: true,
    }];
    item.chatMessage.retryFiles = [{
      ...item.files[0],
      annotationSourceUrl: sourceUrl,
      annotationStrokes: strokes,
    }];
    const editableFile: AttachedFile = {
      ...item.files[0],
      path: sourceUrl,
      url: sourceUrl,
      ext: '.jpg',
      mimeType: 'image/jpeg',
      annotated: undefined,
      annotationStrokes: strokes.map((stroke) => ({
        points: stroke.points.map((point) => ({ ...point })),
      })),
      cacheUrlShared: true,
      stagedPathShared: true,
    };
    makerChatStore.initGlobalListeners();
    projectionHandler?.(projection(sid, { pendingQueue: [item] }));
    remoteProjectsStore.setDeviceSessions(deviceId, 'Remote Mac', [{ id: sid } as never]);
    annotationBurnInMocks.materialize.mockResolvedValueOnce([{
      ...editableFile,
      name: 'legacy-rematerialized.png',
      originalName: 'legacy-rematerialized.png',
      url: rematerializedUrl,
      ext: '.png',
      mimeType: 'image/png',
      annotated: true,
      annotationStrokes: undefined,
    }]);
    remoteInvoke.mockImplementation(async (_deviceId, channel) => {
      if (channel === 'maker:input:update-content') {
        throw new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] update-content unavailable');
      }
      expect(channel).toBe('maker:input:update-text');
      return projection(sid, {
        pendingQueue: [{
          ...item,
          text: 'edited text',
          persistedContent: item.persistedContent,
          chatMessage: { ...item.chatMessage, content: 'edited text' },
        }],
      });
    });

    const saved = await makerChatStore.updateQueueItemContent(sid, item.clientId, {
      content: {
        text: 'edited text',
        mentions: [],
        hasQuotes: false,
        agentReferences: [],
        pastedTextRanges: [],
        slashCommandRanges: [],
      },
      files: [editableFile],
    });

    expect(saved).toBe(true);
    expect(remoteInvoke).toHaveBeenCalledWith(
      deviceId,
      'maker:input:update-content',
      expect.any(Array),
    );
    expect(remoteInvoke).toHaveBeenCalledWith(
      deviceId,
      'maker:input:update-text',
      expect.any(Array),
    );
    expect(cleanupCachedImages).toHaveBeenCalledWith([rematerializedUrl]);

    const updateTextCalls = remoteInvoke.mock.calls.filter(
      ([, channel]) => channel === 'maker:input:update-text',
    ).length;
    await expect(
      makerChatStore.updateQueueItemContent(sid, item.clientId, {
        content: {
          text: 'edited again',
          mentions: [],
          hasQuotes: false,
          agentReferences: [],
          pastedTextRanges: [],
          slashCommandRanges: [],
        },
        files: [{
          ...editableFile,
          annotationStrokes: [{ points: [{ x: 0.4, y: 0.6 }] }],
        }],
      }),
    ).rejects.toThrow('update-content unavailable');
    expect(
      remoteInvoke.mock.calls.filter(([, channel]) => channel === 'maker:input:update-text'),
    ).toHaveLength(updateTextCalls);
  });

  it('does not fall back to update-text when queue edit attachments change', async () => {
    const sid = `legacy-attachment-${Math.random().toString(36).slice(2, 8)}`;
    const item = queued('q-legacy-attachment', 'keep text');
    item.files = [{
      id: 'old-file',
      name: 'old.png',
      path: 'C:\\images\\old.png',
      ext: 'png',
      size: 1,
      category: 'image',
      mimeType: 'image/png',
    }];
    makerChatStore.initGlobalListeners();
    projectionHandler?.(projection(sid, { pendingQueue: [item] }));
    input.updateContent.mockRejectedValueOnce(
      new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] update-content unavailable'),
    );
    input.updateText.mockClear();

    await expect(
      makerChatStore.updateQueueItemContent(sid, item.clientId, {
        content: {
          text: 'edited text',
          mentions: [],
          hasQuotes: false,
          agentReferences: [],
          pastedTextRanges: [],
          slashCommandRanges: [],
        },
        files: [{
          id: 'new-file',
          name: 'new.png',
          path: 'C:\\images\\new.png',
          ext: 'png',
          size: 1,
          category: 'image',
          mimeType: 'image/png',
        }],
      }),
    ).rejects.toThrow('update-content unavailable');
    expect(input.updateText).not.toHaveBeenCalled();
  });

  it('supports attachment-only queue edits and rejects a fully empty replacement', async () => {
    const sid = `attachment-only-${Math.random().toString(36).slice(2, 8)}`;
    const item = queued('q-attachment-only', '');
    makerChatStore.initGlobalListeners();
    projectionHandler?.(projection(sid, { pendingQueue: [item] }));

    const content = {
      text: '',
      mentions: [],
      hasQuotes: false,
      agentReferences: [],
      pastedTextRanges: [],
      slashCommandRanges: [],
    };
    const saved = await makerChatStore.updateQueueItemContent(sid, item.clientId, {
      content,
      files: [
        {
          id: 'only-image',
          name: 'only.png',
          path: 'C:\\images\\only.png',
          ext: 'png',
          size: 1,
          category: 'image',
          mimeType: 'image/png',
          url: 'xdt-image://session/only.png',
        },
      ],
    });
    expect(saved).toBe(true);

    input.updateContent.mockClear();
    const rejected = await makerChatStore.updateQueueItemContent(sid, item.clientId, {
      content,
      files: [],
    });
    expect(rejected).toBe(false);
    expect(input.updateContent).not.toHaveBeenCalled();
  });

  it('keeps an unchanged queued image in place instead of copying its shared draft view', async () => {
    const sid = `existing-image-${Math.random().toString(36).slice(2, 8)}`;
    const item = queued('q-existing-image', 'keep image');
    const existingImage = {
      id: 'existing-image',
      name: 'existing.png',
      path: 'C:\\images\\existing.png',
      ext: 'png',
      size: 10,
      category: 'image' as const,
      mimeType: 'image/png',
      url: 'xdt-image://session/existing.png',
    };
    item.files = [{ ...existingImage, pathOrigin: 'desktop-host' }];
    makerChatStore.initGlobalListeners();
    projectionHandler?.(projection(sid, { pendingQueue: [item] }));

    const saved = await makerChatStore.updateQueueItemContent(sid, item.clientId, {
      content: {
        text: item.text,
        mentions: [],
        hasQuotes: false,
        agentReferences: [],
        pastedTextRanges: [],
        slashCommandRanges: [],
      },
      files: [{ ...existingImage, cacheUrlShared: true, stagedPathShared: true }],
    });

    expect(saved).toBe(true);
    expect(cacheMediaForSession).not.toHaveBeenCalled();
    expect(input.updateContent).toHaveBeenCalledWith(
      sid,
      item.clientId,
      expect.objectContaining({
        files: [expect.objectContaining({ url: existingImage.url })],
      }),
    );
  });

  it('keeps queue controls on the sticky remote device while the live mirror is rebuilding', async () => {
    const sid = `sticky-row-${Math.random().toString(36).slice(2, 8)}`;
    const deviceId = 'dev-sticky';
    remoteProjectsStore.setDeviceSessions(deviceId, 'Remote Mac', [
      { id: sid } as never,
    ]);
    expect(getStickySessionDeviceId(sid)).toBe(deviceId);
    remoteProjectsStore.clear();
    remoteInvoke.mockResolvedValue(projection(sid, { queueExpanded: true }));

    makerChatStore.setQueueExpanded(sid, true);
    await flushPromises();

    expect(remoteInvoke).toHaveBeenCalledWith(deviceId, 'maker:input:set-expanded', [sid, true]);
    expect(input.setExpanded).not.toHaveBeenCalled();
  });

  it('preserves queued source device hints while editing an anchored link', async () => {
    const sid = `row-ref-${Math.random().toString(36).slice(2, 8)}`;
    const item = queued('q-ref', 'compare cindy://session/source?message=old-anchor');
    item.sessionRefs = [{ sessionId: 'source', messageClientId: 'old-anchor', deviceId: 'source-device' }];

    makerChatStore.initGlobalListeners();
    projectionHandler?.(projection(sid, { pendingQueue: [item] }));
    makerChatStore.updateQueueItem(sid, item.clientId, 'edited cindy://session/source?message=new-anchor');
    await flushPromises();

    expect(input.updateText).toHaveBeenCalledWith(sid, item.clientId, expect.any(String), [{
      sessionId: 'source',
      messageClientId: 'new-anchor',
      deviceId: 'source-device',
    }]);
  });

  it('preserves queued source device hints in composer queue edits', async () => {
    const sid = `content-ref-${Math.random().toString(36).slice(2, 8)}`;
    const item = queued('q-content-ref', 'compare cindy://session/source?message=old-anchor');
    item.sessionRefs = [
      { sessionId: 'source', messageClientId: 'old-anchor', deviceId: 'source-device' },
    ];

    makerChatStore.initGlobalListeners();
    projectionHandler?.(projection(sid, { pendingQueue: [item] }));

    const saved = await makerChatStore.updateQueueItemContent(sid, item.clientId, {
      content: {
        text: 'edited cindy://session/source?message=new-anchor',
        mentions: [],
        hasQuotes: false,
        agentReferences: [],
        pastedTextRanges: [],
        slashCommandRanges: [],
      },
      files: [],
    });

    expect(saved).toBe(true);
    expect(input.updateContent).toHaveBeenCalledWith(
      sid,
      item.clientId,
      expect.objectContaining({
        sessionRefs: [
          {
            sessionId: 'source',
            messageClientId: 'new-anchor',
            deviceId: 'source-device',
          },
        ],
      }),
    );
  });

  it('delegates composer steer, stop, resume and retry to main input intents', async () => {
    const sid = `intents-${Math.random().toString(36).slice(2, 8)}`;

    const ok = await makerChatStore.steerMessage(sid, 'interrupt me', MODEL, EFFORT, PERM, WD);
    makerChatStore.stopSession(sid, { keepQueue: true, pauseQueue: true });
    makerChatStore.resumeQueue(sid);
    makerChatStore.retryLastError(sid);
    makerChatStore.clearError(sid);
    await flushPromises();

    expect(ok).toBe(true);
    expect(input.steer).toHaveBeenCalledWith(
      sid,
      expect.objectContaining({ text: 'interrupt me' }),
      { touchUserSend: true },
    );
    expect(input.stop).toHaveBeenCalledWith(sid, { keepQueue: true, pauseQueue: true, stopRequestId: expect.stringMatching(/^[a-f0-9]{8}$/) });
    expect(input.resume).toHaveBeenCalledWith(sid, { resumeExecution: true });
    expect(input.retryLastError).toHaveBeenCalledWith(sid);
    expect(input.clearError).toHaveBeenCalledWith(sid);
    expect(legacySend).not.toHaveBeenCalled();
    expect(legacySteer).not.toHaveBeenCalled();
  });

  it('settles a materialized composer steer as handled so the composer draft clears', async () => {
    const sid = `steer-materialized-${Math.random().toString(36).slice(2, 8)}`;
    input.steer.mockResolvedValueOnce(false);
    input.getProjection.mockImplementationOnce(async (sessionId: string) => {
      const steered = (input.steer.mock.calls.at(-1) as unknown as [string, AgentInputQueuedMessage, unknown])[1];
      return projection(sessionId, {
        pendingQueue: [steered],
        queuePaused: true,
        error: 'Codex turn/steer did not acknowledge within 10000ms',
      });
    });

    const ok = await makerChatStore.steerMessage(sid, 'uncertain text', MODEL, EFFORT, PERM, WD);
    await flushPromises();

    expect(ok).toBe(true);
  });

  it('keeps a plainly failed composer steer as unhandled so the draft is preserved', async () => {
    const sid = `steer-plain-fail-${Math.random().toString(36).slice(2, 8)}`;
    input.steer.mockResolvedValueOnce(false);

    const ok = await makerChatStore.steerMessage(sid, 'failed text', MODEL, EFFORT, PERM, WD);
    await flushPromises();

    expect(ok).toBe(false);
  });
});

describe('annotation burn-in in the renderer send / queue-edit paths', () => {
  function materializeOptions(): Record<string, unknown> | undefined {
    const call = annotationBurnInMocks.materialize.mock.calls.at(-1) as unknown as
      | [unknown, unknown, Record<string, unknown> | undefined]
      | undefined;
    return call?.[2];
  }
  const strokes = [{ points: [{ x: 0.2, y: 0.8 }, { x: 0.4, y: 0.6 }] }];
  const editContent = {
    text: 'edited text',
    mentions: [],
    hasQuotes: false,
    agentReferences: [],
    pastedTextRanges: [],
    slashCommandRanges: [],
  };

  function annotatedQueueItem(burnedUrl: string) {
    const sourceUrl = 'cindy-media://blobs/source.jpg';
    const item = queued(`q-annotated-${Math.random().toString(36).slice(2, 8)}`, 'old text');
    item.files = [{
      id: 'annotated-image',
      name: 'shot-annotated.png',
      originalName: 'shot-annotated.png',
      path: 'C:\\images\\shot.jpg',
      ext: '.png',
      size: 123,
      category: 'image',
      mimeType: 'image/png',
      url: burnedUrl,
      annotated: true,
      annotationRegions: [{ x0: 0.2, y0: 0.6, x1: 0.4, y1: 0.8 }],
    }];
    const retryFile: AttachedFile = {
      ...item.files[0],
      annotationSourceUrl: sourceUrl,
      annotationStrokes: strokes,
      cacheUrlShared: true,
    };
    item.chatMessage.retryFiles = [retryFile];
    const editableFile: AttachedFile = {
      ...item.files[0],
      path: sourceUrl,
      url: sourceUrl,
      ext: '.jpg',
      mimeType: 'image/jpeg',
      annotated: undefined,
      annotationRegions: undefined,
      annotationStrokes: strokes.map((stroke) => ({
        points: stroke.points.map((point) => ({ ...point })),
      })),
      cacheUrlShared: true,
      stagedPathShared: true,
    };
    return { item, retryFile, editableFile };
  }

  it('reuses the queued burned bitmap when only the text of a queued message changed', async () => {
    const sid = `annotated-reuse-${Math.random().toString(36).slice(2, 8)}`;
    const burnedUrl = 'cindy-media://blobs/burned.png';
    const { item, retryFile, editableFile } = annotatedQueueItem(burnedUrl);
    makerChatStore.initGlobalListeners();
    projectionHandler?.(projection(sid, { pendingQueue: [item] }));

    const saved = await makerChatStore.updateQueueItemContent(sid, item.clientId, {
      content: editContent,
      files: [editableFile],
    });

    expect(saved).toBe(true);
    const [materializeInput] = annotationBurnInMocks.materialize.mock.calls.at(-1) ?? [];
    expect(materializeInput?.[0]).toBe(retryFile);
    const replacement = input.updateContent.mock.calls.at(-1)?.[2] as unknown as QueuedMessage;
    expect(replacement.files?.[0]).toMatchObject({
      url: burnedUrl,
      annotated: true,
      annotationRegions: [{ x0: 0.2, y0: 0.6, x1: 0.4, y1: 0.8 }],
    });
    expect(replacement.chatMessage.retryFiles?.[0]).toMatchObject({
      url: burnedUrl,
      annotationSourceUrl: 'cindy-media://blobs/source.jpg',
      cacheUrlShared: true,
    });
    for (const call of cleanupCachedImages.mock.calls as unknown as Array<[string[]]>) {
      expect(call[0]).not.toContain(burnedUrl);
      expect(call[0]).not.toContain('cindy-media://blobs/source.jpg');
    }
  });

  it('re-burns when the strokes changed or the burned file is a legacy xdt-image', async () => {
    const changedSid = `annotated-changed-${Math.random().toString(36).slice(2, 8)}`;
    const changed = annotatedQueueItem('cindy-media://blobs/burned.png');
    makerChatStore.initGlobalListeners();
    projectionHandler?.(projection(changedSid, { pendingQueue: [changed.item] }));
    const changedFile = {
      ...changed.editableFile,
      annotationStrokes: [{ points: [{ x: 0.5, y: 0.5 }] }],
    };
    await makerChatStore.updateQueueItemContent(changedSid, changed.item.clientId, {
      content: editContent,
      files: [changedFile],
    });
    expect(annotationBurnInMocks.materialize.mock.calls.at(-1)?.[0]?.[0]).toBe(changedFile);

    const legacySid = `annotated-legacy-${Math.random().toString(36).slice(2, 8)}`;
    const legacy = annotatedQueueItem('xdt-image://session/burned.png');
    projectionHandler?.(projection(legacySid, { pendingQueue: [legacy.item] }));
    await makerChatStore.updateQueueItemContent(legacySid, legacy.item.clientId, {
      content: editContent,
      files: [legacy.editableFile],
    });
    expect(annotationBurnInMocks.materialize.mock.calls.at(-1)?.[0]?.[0]).toBe(
      legacy.editableFile,
    );
  });

  it('aborts a queue edit on burn-in failure without touching the queued item', async () => {
    const sid = `annotated-abort-${Math.random().toString(36).slice(2, 8)}`;
    const { item, editableFile } = annotatedQueueItem('cindy-media://blobs/burned.png');
    makerChatStore.initGlobalListeners();
    projectionHandler?.(projection(sid, { pendingQueue: [item] }));
    annotationBurnInMocks.materialize.mockRejectedValueOnce(
      new AnnotationBurnInError('shot.png', new Error('decode failed')),
    );
    const changedFile = { ...editableFile, annotationStrokes: [{ points: [{ x: 0.5, y: 0.5 }] }] };

    await expect(
      makerChatStore.updateQueueItemContent(sid, item.clientId, {
        content: editContent,
        files: [changedFile],
      }),
    ).rejects.toBeInstanceOf(AnnotationBurnInError);
    expect(materializeOptions()).toMatchObject({
      burnFailure: 'abort',
    });
    expect(input.updateContent).not.toHaveBeenCalled();
    expect(input.updateText).not.toHaveBeenCalled();
    expect(makerChatStore.getSnapshot(sid).pendingQueue[0]).toBe(item);
  });

  it('aborts an interactive local send on burn-in failure: returns false, no enqueue, error toast', async () => {
    const sid = `annotated-send-abort-${Math.random().toString(36).slice(2, 8)}`;
    const errorToast = vi.spyOn(toast, 'error');
    annotationBurnInMocks.materialize.mockRejectedValueOnce(
      new AnnotationBurnInError('shot.png', new Error('decode failed')),
    );
    const file: AttachedFile = {
      id: 'tray-image',
      name: 'shot.png',
      path: 'C:\\images\\shot.png',
      ext: '.png',
      size: 1,
      category: 'image',
      mimeType: 'image/png',
      url: 'cindy-media://blobs/tray.png',
      annotationStrokes: strokes,
    };

    const ok = await makerChatStore.sendMessage(sid, 'look here', MODEL, EFFORT, PERM, WD, [file], undefined, {
      annotationBurnFailure: 'abort',
    });
    await flushPromises();

    expect(ok).toBe(false);
    expect(materializeOptions()).toMatchObject({
      burnFailure: 'abort',
    });
    expect(input.enqueue).not.toHaveBeenCalled();
    expect(makerChatStore.getSnapshot(sid).messages).toHaveLength(0);
    expect(errorToast).toHaveBeenCalledTimes(1);
  });

  it('does not send an annotated message after switching accounts while preparing it', async () => {
    const sid = `annotated-owner-${crypto.randomUUID()}`;
    const previousOwner = getDataOwnerGeneration();
    onTestFinished(() => setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation));
    setDataOwnerGeneration('owner-a', 120);
    let finish!: (files: AttachedFile[]) => void;
    annotationBurnInMocks.materialize.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const file: AttachedFile = { id: 'tray-image', name: 'shot.png', path: 'C:\\images\\shot.png', ext: '.png', size: 1,
      category: 'image', mimeType: 'image/png', url: 'cindy-media://blobs/tray.png', annotationStrokes: strokes };
    const sending = makerChatStore.sendMessage(sid, 'look here', MODEL, EFFORT, PERM, WD, [file]);
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    setDataOwnerGeneration('owner-b', 121);
    finish([file]);
    expect(await sending).toBe(false);
    expect(input.enqueue).not.toHaveBeenCalled();
  });

  it('sends an existing task while the prompt cache is refreshing', async () => {
    const sid = `annotated-refresh-${crypto.randomUUID()}`;
    let ready = true;
    const waitForPrompt = vi.fn(async () => {});
    installUserPromptGate({ isReady: () => ready, ready: waitForPrompt });
    onTestFinished(() => installUserPromptGate({ isReady: () => true, ready: async () => {} }));
    let finish!: (files: AttachedFile[]) => void;
    annotationBurnInMocks.materialize.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const file: AttachedFile = { id: 'tray-image', name: 'shot.png', path: 'C:\\images\\shot.png', ext: '.png', size: 1,
      category: 'image', mimeType: 'image/png', url: 'cindy-media://blobs/tray.png', annotationStrokes: strokes };
    const sending = makerChatStore.sendMessage(sid, 'look here', MODEL, EFFORT, PERM, WD, [file]);
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    ready = false;
    finish([file]);
    expect(await sending).toBe(true);
    expect(input.enqueue).toHaveBeenCalledOnce();
    expect(waitForPrompt).not.toHaveBeenCalled();
  });

  it('does not claim "sent without annotations" when the fallback send is not accepted', async () => {
    const sid = `annotated-send-fallback-rejected-${Math.random().toString(36).slice(2, 8)}`;
    const warningToast = vi.spyOn(toast, 'warning');
    (
      annotationBurnInMocks.materialize as unknown as ReturnType<typeof vi.fn>
    ).mockImplementationOnce(
      async (
        files: readonly AttachedFile[] | undefined,
        _sessionId: string,
        opts?: { onFallback?: (count: number) => void },
      ) => {
        opts?.onFallback?.(1);
        return files ? files.map((f) => ({ ...f, annotationStrokes: undefined })) : undefined;
      },
    );
    const file: AttachedFile = {
      id: 'tray-image',
      name: 'shot.png',
      path: 'C:\\images\\shot.png',
      ext: '.png',
      size: 1,
      category: 'image',
      mimeType: 'image/png',
      url: 'cindy-media://blobs/tray.png',
      annotationStrokes: strokes,
    };

    const ok = await makerChatStore.sendMessage(sid, 'look here', MODEL, EFFORT, PERM, WD, [file], undefined, {
      beforeEnqueue: async () => false,
    });
    await flushPromises();

    expect(ok).toBe(false);
    expect(input.enqueue).not.toHaveBeenCalled();
    expect(warningToast).not.toHaveBeenCalled();
  });

  it('keeps the fallback (and warns) for sends that did not opt into aborting', async () => {
    const sid = `annotated-send-fallback-${Math.random().toString(36).slice(2, 8)}`;
    const warningToast = vi.spyOn(toast, 'warning');
    (
      annotationBurnInMocks.materialize as unknown as ReturnType<typeof vi.fn>
    ).mockImplementationOnce(
      async (
        files: readonly AttachedFile[] | undefined,
        _sessionId: string,
        opts?: { onFallback?: (count: number) => void },
      ) => {
        opts?.onFallback?.(1);
        return files ? files.map((f) => ({ ...f, annotationStrokes: undefined })) : undefined;
      },
    );
    const file: AttachedFile = {
      id: 'tray-image',
      name: 'shot.png',
      path: 'C:\\images\\shot.png',
      ext: '.png',
      size: 1,
      category: 'image',
      mimeType: 'image/png',
      url: 'cindy-media://blobs/tray.png',
      annotationStrokes: strokes,
    };

    await makerChatStore.sendMessage(sid, 'look here', MODEL, EFFORT, PERM, WD, [file]);
    await flushPromises();

    expect(materializeOptions()).toMatchObject({
      burnFailure: 'fallback',
    });
    expect(input.enqueue).toHaveBeenCalledTimes(1);
    expect(warningToast).toHaveBeenCalledTimes(1);
  });

  it('persists planModeAtSend on remote outbox messages and restores createOpts.planMode after restart', async () => {
    setDataOwnerGeneration('owner-plan');
    resetDesktopRemoteOutboxForTest();
    const persisted = new Map<string, DesktopRemoteOutboxMessageRecord>();
    const w = globalThis as unknown as {
      window: { electronAPI: Record<string, unknown> };
    };
    w.window.electronAPI.remoteOutbox = {
      list: vi.fn(async () => [...persisted.values()]),
      upsert: vi.fn(async (rec: DesktopRemoteOutboxMessageRecord) => {
        persisted.set(rec.id, rec);
      }),
      remove: vi.fn(async () => {}),
      removeSession: vi.fn(async () => {}),
    };

    const sid = `remote-plan-outbox-${Math.random().toString(36).slice(2, 8)}`;
    remoteProjectsStore.pinSessionOrigin('mac-mini', sid);
    makerChatStore.setSessionRuntime(sid, { planModeEnabled: true });
    remoteInvoke.mockRejectedValue(new Error('[NOT_CONNECTED] offline'));

    await makerChatStore.sendMessage(sid, 'plan only change', MODEL, EFFORT, PERM, WD);
    await flushPromises();

    const saved = [...persisted.values()].find((r) => r.sessionId === sid);
    expect(saved?.queued.planModeAtSend).toBe(true);

    const recoveredSid = `${sid}-restarted`;
    const recoveredRecord: DesktopRemoteOutboxMessageRecord = {
      ...saved!,
      id: `message:${saved!.clientId}-restarted`,
      sessionId: recoveredSid,
      clientId: `${saved!.clientId}-restarted`,
      queued: {
        ...saved!.queued,
        clientId: `${saved!.clientId}-restarted`,
      },
    };
    remoteProjectsStore.pinSessionOrigin('mac-mini', recoveredSid);
    const dispatchedCreateOpts: Array<{ planMode?: boolean }> = [];
    remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === 'maker:input:enqueue') {
        const item = args[1] as AgentInputQueuedMessage;
        dispatchedCreateOpts.push({ planMode: item.createOpts?.planMode });
        return projection(recoveredSid, { pendingQueue: [item] });
      }
      return undefined;
    });

    makerChatStore.rehydratePersistedRemoteOptimisticSend(recoveredRecord);
    await vi.waitFor(() => {
      expect(dispatchedCreateOpts).toHaveLength(1);
    });
    expect(dispatchedCreateOpts[0]?.planMode).toBe(true);
    resetDesktopRemoteOutboxForTest();
  });

  it('persists burned annotations on materialization completion and rematerializes unburned outbox annotations on replay', async () => {
    setDataOwnerGeneration('owner-ann');
    resetDesktopRemoteOutboxForTest();
    const persisted = new Map<string, DesktopRemoteOutboxMessageRecord>();
    const w = globalThis as unknown as {
      window: { electronAPI: Record<string, unknown> };
    };
    w.window.electronAPI.remoteOutbox = {
      list: vi.fn(async () => [...persisted.values()]),
      upsert: vi.fn(async (rec: DesktopRemoteOutboxMessageRecord) => {
        persisted.set(rec.id, rec);
      }),
      remove: vi.fn(async () => {}),
      removeSession: vi.fn(async () => {}),
    };

    const burnedUrl = `cindy-media://blobs/${'9'.repeat(64)}.png`;
    annotationBurnInMocks.materialize.mockImplementation(async (files) =>
      files?.map((f) => ({
        ...f,
        url: burnedUrl,
        path: burnedUrl,
        annotated: true,
        annotationStrokes: undefined,
      })),
    );

    const sid = `remote-ann-outbox-${Math.random().toString(36).slice(2, 8)}`;
    remoteProjectsStore.pinSessionOrigin('mac-mini', sid);
    remoteInvoke.mockRejectedValue(new Error('[NOT_CONNECTED] offline'));

    const unburnedFile: AttachedFile = {
      id: 'ann-img-1',
      name: 'shot.png',
      path: '/tmp/shot.png',
      ext: '.png',
      size: 100,
      category: 'image',
      mimeType: 'image/png',
      url: `cindy-media://blobs/${'1'.repeat(64)}.png`,
      annotationStrokes: strokes,
    };

    await makerChatStore.sendMessage(sid, 'annotated offline', MODEL, EFFORT, PERM, WD, [unburnedFile]);
    await vi.waitFor(() => {
      const saved = [...persisted.values()].find((r) => r.sessionId === sid);
      expect(saved?.queued.attachments?.[0]?.url).toBe(burnedUrl);
      expect(saved?.queued.attachments?.[0]?.annotated).toBe(true);
    });

    const replaySid = `${sid}-replay`;
    const dispatchedUrls: string[] = [];
    remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === 'maker:input:enqueue') {
        const item = args[1] as AgentInputQueuedMessage;
        dispatchedUrls.push(item.files?.[0]?.url ?? '');
        return projection(replaySid, { pendingQueue: [item] });
      }
      return undefined;
    });

    annotationBurnInMocks.materialize.mockClear();
    const unburnedRecord: DesktopRemoteOutboxMessageRecord = {
      kind: 'message',
      id: 'message:unburned-replay-1',
      deviceId: 'mac-mini',
      sessionId: replaySid,
      clientId: 'unburned-replay-1',
      createdAt: 1000,
      updatedAt: 1000,
      localSeq: 1,
      deliveryMode: 'queue',
      state: 'queued',
      queued: {
        clientId: 'unburned-replay-1',
        content: 'needs burn on restart',
        createdAt: '2026-12-09T00:00:00.000Z',
        model: MODEL,
        effort: EFFORT,
        workingDir: WD,
        permissionModeAtSend: PERM,
        planModeAtSend: true,
        attachments: [
          {
            id: 'ann-img-2',
            name: 'shot2.png',
            path: '/tmp/shot2.png',
            ext: '.png',
            size: 100,
            category: 'image',
            mimeType: 'image/png',
            url: `cindy-media://blobs/${'2'.repeat(64)}.png`,
            annotationStrokes: strokes,
          },
        ],
      },
    };

    makerChatStore.rehydratePersistedRemoteOptimisticSend(unburnedRecord);
    await vi.waitFor(() => {
      expect(dispatchedUrls).toEqual([burnedUrl]);
    });
    expect(annotationBurnInMocks.materialize).toHaveBeenCalledTimes(1);
    resetDesktopRemoteOutboxForTest();
  });

  it('restores recovered outbox text and attachments to composer draft when replay fails', async () => {
    resetDesktopRemoteOutboxForTest();
    composerDraftMocks.flushDraft.mockClear();
    composerDraftMocks.restoreRemoteOptimisticDraft.mockClear();
    const owner = 'owner-replay-fail';
    setDataOwnerGeneration(owner);

    const burnFailSid = 'remote-replay-burn-fail';
    annotationBurnInMocks.materialize.mockRejectedValueOnce(
      new AnnotationBurnInError('disk full'),
    );
    const strokes = [
      { id: 's-fail', tool: 'pen' as const, color: '#ff0000', width: 2, points: [{ x: 0.1, y: 0.1 }] },
    ];
    const burnFailRecord: DesktopRemoteOutboxMessageRecord = {
      kind: 'message',
      id: 'message:burn-fail-1',
      deviceId: 'mac-mini',
      sessionId: burnFailSid,
      clientId: 'burn-fail-1',
      createdAt: 1000,
      updatedAt: 1000,
      localSeq: 1,
      deliveryMode: 'queue',
      state: 'queued',
      queued: {
        clientId: 'burn-fail-1',
        content: 'recover me after burn failure',
        createdAt: '2026-12-09T00:00:00.000Z',
        model: MODEL,
        effort: EFFORT,
        workingDir: WD,
        permissionModeAtSend: PERM,
        attachments: [
          {
            id: 'att-fail-1',
            name: 'shot.png',
            path: '/tmp/shot.png',
            ext: '.png',
            size: 100,
            category: 'image',
            mimeType: 'image/png',
            url: `cindy-media://blobs/${'3'.repeat(64)}.png`,
            annotationStrokes: strokes,
          },
        ],
      },
    };

    makerChatStore.rehydratePersistedRemoteOptimisticSend(burnFailRecord);
    await vi.waitFor(() => {
      expect(composerDraftMocks.restoreRemoteOptimisticDraft).toHaveBeenCalledWith(
        burnFailSid,
        expect.objectContaining({
          clientId: 'burn-fail-1',
          text: {
            type: 'doc',
            content: [{ type: 'paragraph', content: [{ type: 'text', text: 'recover me after burn failure' }] }],
          },
          attachments: [expect.objectContaining({ id: 'att-fail-1', annotationStrokes: strokes })],
          browserComments: [],
        }),
      );
    });
    expect(composerDraftMocks.flushDraft).toHaveBeenCalledWith(burnFailSid);

    composerDraftMocks.restoreRemoteOptimisticDraft.mockClear();
    const dispatchFailSid = 'remote-replay-dispatch-fail';
    remoteInvoke.mockImplementation(async (_deviceId: string, channel: string) => {
      if (channel === 'maker:input:enqueue') {
        throw new Error('[DEVICE_LINK_MEDIA_ACCESS_DENIED] denied');
      }
      return undefined;
    });
    const dispatchFailRecord: DesktopRemoteOutboxMessageRecord = {
      kind: 'message',
      id: 'message:dispatch-fail-1',
      deviceId: 'mac-mini',
      sessionId: dispatchFailSid,
      clientId: 'dispatch-fail-1',
      createdAt: 1000,
      updatedAt: 1000,
      localSeq: 2,
      deliveryMode: 'queue',
      state: 'queued',
      queued: {
        clientId: 'dispatch-fail-1',
        content: 'recover me after dispatch failure',
        createdAt: '2026-12-09T00:00:00.000Z',
        model: MODEL,
        effort: EFFORT,
        workingDir: WD,
        permissionModeAtSend: PERM,
      },
    };

    makerChatStore.rehydratePersistedRemoteOptimisticSend(dispatchFailRecord);
    await vi.waitFor(() => {
      expect(composerDraftMocks.restoreRemoteOptimisticDraft).toHaveBeenCalledWith(
        dispatchFailSid,
        expect.objectContaining({
          clientId: 'dispatch-fail-1',
          text: {
            type: 'doc',
            content: [{ type: 'paragraph', content: [{ type: 'text', text: 'recover me after dispatch failure' }] }],
          },
          attachments: [],
          browserComments: [],
        }),
      );
    });

    composerDraftMocks.restoreRemoteOptimisticDraft.mockClear();
    const creationSid = 'remote-creation-first-fail';
    remoteProjectsStore.pinSessionOrigin('mac-mini', creationSid);
    const onAfterRestore = vi.fn();
    annotationBurnInMocks.materialize.mockRejectedValueOnce(
      new AnnotationBurnInError('creation burn failed'),
    );
    const creationFiles: AttachedFile[] = [
      {
        id: 'creation-att-1',
        name: 'creation.png',
        path: '/tmp/creation.png',
        ext: '.png',
        size: 100,
        category: 'image',
        mimeType: 'image/png',
        url: `cindy-media://blobs/${'4'.repeat(64)}.png`,
        annotationStrokes: strokes,
      },
    ];
    const accepted = await makerChatStore.sendMessage(
      creationSid,
      'recover creation first message',
      MODEL,
      EFFORT,
      PERM,
      WD,
      creationFiles,
      undefined,
      {
        firstMessageIdentity: {
          clientId: 'creation-first-1',
          createdAt: '2026-12-09T00:00:00.000Z',
        },
        onRemoteOptimisticFailure: createRecoveredRemoteOptimisticFailureHandler(
          creationSid,
          'recover creation first message',
          creationFiles,
          onAfterRestore,
        ),
      },
    );
    expect(accepted).toBe(true);
    await vi.waitFor(() => {
      expect(composerDraftMocks.restoreRemoteOptimisticDraft).toHaveBeenCalledWith(
        creationSid,
        expect.objectContaining({
          clientId: 'creation-first-1',
          text: {
            type: 'doc',
            content: [{ type: 'paragraph', content: [{ type: 'text', text: 'recover creation first message' }] }],
          },
          attachments: [expect.objectContaining({ id: 'creation-att-1', annotationStrokes: strokes })],
          browserComments: [],
        }),
      );
    });
    expect(onAfterRestore).toHaveBeenCalledTimes(1);
    resetDesktopRemoteOutboxForTest();
  });

  it('avoids remote-outbox remove IPC storm and INVALID_PARAMS across 100 local/remote/long-clientId message_created events while deleting real persisted outbox records', async () => {
    setDataOwnerGeneration('owner-storm');
    resetDesktopRemoteOutboxForTest();
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-outbox-storm-'));
    try {
      const store = createDesktopRemoteOutboxStore({
        resolveOwnerScope: () => 'owner-storm',
        resolveFilePath: () => path.join(tmpDir, 'desktop-remote-outbox.json'),
      });
      const removeErrors: unknown[] = [];
      const removeSpy = vi.fn(async (params: { sessionId: string; clientId: string; kind?: 'message' | 'creation' }) => {
        try {
          return await store.remove(params);
        } catch (err) {
          removeErrors.push(err);
          throw err;
        }
      });
      const removeSessionSpy = vi.fn(async (sessionId: string) => store.removeSession(sessionId));
      const w = globalThis as unknown as {
        window: { electronAPI: Record<string, unknown> };
      };
      w.window.electronAPI.remoteOutbox = {
        list: vi.fn(() => store.list()),
        upsert: vi.fn((rec: unknown) => store.upsert(rec)),
        remove: removeSpy,
        removeSession: removeSessionSpy,
      };

      makerChatStore.initGlobalListeners();
      await hydrateDesktopRemoteOutbox('owner-storm');

      const localSid = 'local-session-storm';
      const remoteSid = 'remote-session-storm';
      remoteProjectsStore.pinSessionOrigin('mac-mini', remoteSid);

      const roles = ['user', 'assistant', 'thinking', 'tool_use', 'tool_result', 'error'] as const;
      const longClientId = `${ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX}async-question:${'1'.repeat(36)}:${'f'.repeat(64)}`;
      expect(longClientId.length).toBe(140);

      for (let i = 0; i < 100; i += 1) {
        const isRemote = i >= 50;
        const clientId =
          i % 10 === 0
            ? longClientId
            : i % 10 === 1
              ? ''
              : `msg-${i}`;
        const role = i % 10 === 0 ? 'user' : roles[i % roles.length]!;
        const payload = {
          sessionId: isRemote ? remoteSid : localSid,
          message: {
            id: `srv-${i}`,
            sessionId: isRemote ? remoteSid : localSid,
            clientId,
            role,
            content: `body-${i}`,
            createdAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
          },
        };
        if (isRemote) {
          remotePushHandler?.({
            deviceId: 'mac-mini',
            channel: 'local-db:messages:created',
            payload,
          });
        } else {
          messageCreatedHandler?.(payload);
        }
      }
      await flushPromises();

      expect(removeSpy).toHaveBeenCalledTimes(0);
      expect(removeErrors).toEqual([]);

      makerChatStore.purgeSession(localSid);
      await flushPromises();
      expect(removeSessionSpy).toHaveBeenCalledTimes(0);

      remoteInvoke.mockRejectedValueOnce(new Error('[NOT_CONNECTED] offline'));
      await makerChatStore.sendMessage(remoteSid, 'offline remote send', MODEL, EFFORT, PERM, WD);
      await flushPromises();
      const persistedBeforeEcho = await store.list();
      expect(persistedBeforeEcho).toHaveLength(1);
      const outboxClientId = persistedBeforeEcho[0]!.clientId;

      remotePushHandler?.({
        deviceId: 'mac-mini',
        channel: 'local-db:messages:created',
        payload: {
          sessionId: remoteSid,
          message: {
            id: 'srv-outbox-confirmed',
            sessionId: remoteSid,
            clientId: outboxClientId,
            role: 'user',
            content: 'offline remote send',
            createdAt: new Date(1_700_000_200_000).toISOString(),
          },
        },
      });
      await flushPromises();

      expect(removeSpy).toHaveBeenCalledTimes(1);
      expect(removeErrors).toEqual([]);
      expect(await store.list()).toEqual([]);

      remotePushHandler?.({
        deviceId: 'mac-mini',
        channel: 'local-db:messages:created',
        payload: {
          sessionId: remoteSid,
          message: {
            id: 'srv-outbox-confirmed-dup',
            sessionId: remoteSid,
            clientId: outboxClientId,
            role: 'user',
            content: 'offline remote send',
            createdAt: new Date(1_700_000_201_000).toISOString(),
          },
        },
      });
      await flushPromises();
      expect(removeSpy).toHaveBeenCalledTimes(1);

      remoteInvoke.mockRejectedValueOnce(new Error('[NOT_CONNECTED] offline'));
      await makerChatStore.sendMessage(remoteSid, 'offline session wipe', MODEL, EFFORT, PERM, WD);
      await flushPromises();
      expect(await store.list()).toHaveLength(1);

      makerChatStore.purgeSession(remoteSid);
      await flushPromises();
      expect(removeSessionSpy).toHaveBeenCalledTimes(1);
      expect(await store.list()).toEqual([]);
    } finally {
      resetDesktopRemoteOutboxForTest();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('cleans up pre-hydration remote user outbox records on echo while ignoring local, non-user, and over-limit events', async () => {
    setDataOwnerGeneration('owner-prehydrate');
    resetDesktopRemoteOutboxForTest();
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-outbox-prehydrate-'));
    try {
      const store = createDesktopRemoteOutboxStore({
        resolveOwnerScope: () => 'owner-prehydrate',
        resolveFilePath: () => path.join(tmpDir, 'desktop-remote-outbox.json'),
      });
      const remoteSid = 'remote-prehydrate-session';
      const diskClientId = 'persisted-before-restart';
      await store.upsert({
        kind: 'message',
        id: `message:${remoteSid}:${diskClientId}`,
        deviceId: 'mac-mini',
        sessionId: remoteSid,
        clientId: diskClientId,
        createdAt: 1000,
        updatedAt: 1000,
        localSeq: 1,
        deliveryMode: 'queue',
        state: 'queued',
        queued: {
          clientId: diskClientId,
          content: 'queued before restart',
          createdAt: '2026-12-09T00:00:00.000Z',
        },
      });

      const removeErrors: unknown[] = [];
      const removeSpy = vi.fn(async (params: { sessionId: string; clientId: string; kind?: 'message' | 'creation' }) => {
        try {
          return await store.remove(params);
        } catch (err) {
          removeErrors.push(err);
          throw err;
        }
      });
      const w = globalThis as unknown as {
        window: { electronAPI: Record<string, unknown> };
      };
      w.window.electronAPI.remoteOutbox = {
        list: vi.fn(() => store.list()),
        upsert: vi.fn((rec: unknown) => store.upsert(rec)),
        remove: removeSpy,
        removeSession: vi.fn((sessionId: string) => store.removeSession(sessionId)),
      };

      makerChatStore.initGlobalListeners();

      const longClientId = `${ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX}async-question:${'2'.repeat(36)}:${'e'.repeat(64)}`;
      messageCreatedHandler?.({
        sessionId: 'local-prehydrate',
        message: {
          id: 'srv-local',
          sessionId: 'local-prehydrate',
          clientId: 'local-user-1',
          role: 'user',
          content: 'local message',
          createdAt: '2026-12-09T00:00:01.000Z',
        },
      });
      remotePushHandler?.({
        deviceId: 'mac-mini',
        channel: 'local-db:messages:created',
        payload: {
          sessionId: remoteSid,
          message: {
            id: 'srv-remote-assistant',
            sessionId: remoteSid,
            clientId: 'assistant-1',
            role: 'assistant',
            content: 'reply',
            createdAt: '2026-12-09T00:00:02.000Z',
          },
        },
      });
      remotePushHandler?.({
        deviceId: 'mac-mini',
        channel: 'local-db:messages:created',
        payload: {
          sessionId: remoteSid,
          message: {
            id: 'srv-remote-long',
            sessionId: remoteSid,
            clientId: longClientId,
            role: 'user',
            content: 'answered',
            createdAt: '2026-12-09T00:00:03.000Z',
          },
        },
      });
      await flushPromises();

      expect(removeSpy).toHaveBeenCalledTimes(0);
      expect(removeErrors).toEqual([]);
      expect(await store.list()).toHaveLength(1);

      remotePushHandler?.({
        deviceId: 'mac-mini',
        channel: 'local-db:messages:created',
        payload: {
          sessionId: remoteSid,
          message: {
            id: 'srv-remote-disk',
            sessionId: remoteSid,
            clientId: diskClientId,
            role: 'user',
            content: 'queued before restart',
            createdAt: '2026-12-09T00:00:04.000Z',
          },
        },
      });
      await flushPromises();

      expect(removeSpy).toHaveBeenCalledTimes(1);
      expect(removeErrors).toEqual([]);
      expect(await store.list()).toEqual([]);
    } finally {
      resetDesktopRemoteOutboxForTest();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('cleans up cross-window persisted remote outbox records on explicit /clear, removeFromQueue, and remote purge after empty hydration', async () => {
    setDataOwnerGeneration('owner-cross-win');
    resetDesktopRemoteOutboxForTest();
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-outbox-cross-win-'));
    try {
      const store = createDesktopRemoteOutboxStore({
        resolveOwnerScope: () => 'owner-cross-win',
        resolveFilePath: () => path.join(tmpDir, 'desktop-remote-outbox.json'),
      });
      const removeSpy = vi.fn(
        (params: { sessionId: string; clientId: string; kind?: 'message' | 'creation' }) =>
          store.remove(params),
      );
      const removeSessionSpy = vi.fn((sessionId: string) => store.removeSession(sessionId));
      const w = globalThis as unknown as {
        window: { electronAPI: Record<string, unknown> };
      };
      w.window.electronAPI.remoteOutbox = {
        list: vi.fn(() => store.list()),
        upsert: vi.fn((rec: unknown) => store.upsert(rec)),
        remove: removeSpy,
        removeSession: removeSessionSpy,
      };

      makerChatStore.initGlobalListeners();
      await hydrateDesktopRemoteOutbox('owner-cross-win');

      const remoteClearSid = 'remote-cross-win-clear';
      const remoteQueueSid = 'remote-cross-win-queue';
      const remotePurgeSid = 'remote-cross-win-purge';
      const localSid = 'local-cross-win';
      remoteProjectsStore.pinSessionOrigin('mac-mini', remoteClearSid);
      remoteProjectsStore.pinSessionOrigin('mac-mini', remoteQueueSid);
      remoteProjectsStore.pinSessionOrigin('mac-mini', remotePurgeSid);

      for (const [idx, [sid, cid]] of [
        [remoteClearSid, 'c-win-a-clear'],
        [remoteQueueSid, 'c-win-a-queue'],
        [remotePurgeSid, 'c-win-a-purge'],
      ].entries()) {
        await store.upsert({
          kind: 'message',
          id: `message:${sid}:${cid}`,
          deviceId: 'mac-mini',
          sessionId: sid,
          clientId: cid,
          createdAt: 1000 + idx,
          updatedAt: 1000 + idx,
          localSeq: idx + 1,
          deliveryMode: 'queue',
          state: 'queued',
          queued: {
            clientId: cid,
            content: `from window A ${idx}`,
            createdAt: '2026-12-09T00:00:00.000Z',
          },
        });
      }
      expect(await store.list()).toHaveLength(3);

      remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
        const sid = typeof args[0] === 'string' ? args[0] : '';
        if (channel === 'maker:input:clear-session' || channel === 'maker:input:remove') {
          return projection(sid);
        }
        return undefined;
      });

      await makerChatStore.clearSession(localSid);
      makerChatStore.removeFromQueue(localSid, 'local-q-1');
      makerChatStore.purgeSession(localSid);
      await flushPromises();
      expect(removeSpy).not.toHaveBeenCalled();
      expect(removeSessionSpy).not.toHaveBeenCalled();

      await makerChatStore.clearSession(remoteClearSid);
      await flushPromises();
      expect((await store.list()).map((r) => r.sessionId)).toEqual([remoteQueueSid, remotePurgeSid]);

      makerChatStore.removeFromQueue(remoteQueueSid, 'c-win-a-queue');
      await flushPromises();
      expect((await store.list()).map((r) => r.sessionId)).toEqual([remotePurgeSid]);

      makerChatStore.purgeSession(remotePurgeSid);
      await flushPromises();
      expect(await store.list()).toEqual([]);
      expect(removeSpy).toHaveBeenCalledTimes(1);
      expect(removeSessionSpy).toHaveBeenCalledTimes(2);
    } finally {
      resetDesktopRemoteOutboxForTest();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('retries failed remote outbox remove on subsequent handleMessageCreatedRaw echo and deletes disk record', async () => {
    setDataOwnerGeneration('owner-echo-retry');
    resetDesktopRemoteOutboxForTest();
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-outbox-echo-retry-'));
    try {
      const store = createDesktopRemoteOutboxStore({
        resolveOwnerScope: () => 'owner-echo-retry',
        resolveFilePath: () => path.join(tmpDir, 'desktop-remote-outbox.json'),
      });
      let failFirstRemove = true;
      const removeSpy = vi.fn(
        async (params: { sessionId: string; clientId: string; kind?: 'message' | 'creation' }) => {
          if (failFirstRemove) {
            failFirstRemove = false;
            throw new Error('[PRECONDITION_FAILED] transient boundary');
          }
          return store.remove(params);
        },
      );
      const w = globalThis as unknown as {
        window: { electronAPI: Record<string, unknown> };
      };
      w.window.electronAPI.remoteOutbox = {
        list: vi.fn(() => store.list()),
        upsert: vi.fn((rec: unknown) => store.upsert(rec)),
        remove: removeSpy,
        removeSession: vi.fn((sessionId: string) => store.removeSession(sessionId)),
      };

      makerChatStore.initGlobalListeners();
      await hydrateDesktopRemoteOutbox('owner-echo-retry');

      const remoteSid = 'remote-echo-retry';
      remoteProjectsStore.pinSessionOrigin('mac-mini', remoteSid);
      remoteInvoke.mockRejectedValueOnce(new Error('[NOT_CONNECTED] offline'));
      await makerChatStore.sendMessage(remoteSid, 'must retry remove', MODEL, EFFORT, PERM, WD);
      await flushPromises();
      const persisted = await store.list();
      expect(persisted).toHaveLength(1);
      const outboxClientId = persisted[0]!.clientId;

      const echoPayload = {
        deviceId: 'mac-mini',
        channel: 'local-db:messages:created',
        payload: {
          sessionId: remoteSid,
          message: {
            id: 'srv-retry-1',
            sessionId: remoteSid,
            clientId: outboxClientId,
            role: 'user',
            content: 'must retry remove',
            createdAt: '2026-12-09T00:00:05.000Z',
          },
        },
      };

      remotePushHandler?.(echoPayload);
      await flushPromises();
      expect(removeSpy).toHaveBeenCalledTimes(1);
      expect(await store.list()).toHaveLength(1);

      remotePushHandler?.(echoPayload);
      await flushPromises();
      expect(removeSpy).toHaveBeenCalledTimes(2);
      expect(await store.list()).toEqual([]);

      remotePushHandler?.(echoPayload);
      await flushPromises();
      expect(removeSpy).toHaveBeenCalledTimes(2);
    } finally {
      resetDesktopRemoteOutboxForTest();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('keeps rewound shared staged .bin and xdt-image:// attachments intact when edited and removed from the pending queue, while deleting unshared queued .bin files', async () => {
    const tmpProfile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-queue-shared-')));
    const ownerCacheDir = path.join(tmpProfile, 'chat-attachment-cache', 'owner-queue');
    try {
      const sharedStagedPath = await stagePinnedAttachment(tmpProfile, ownerCacheDir, 'deploy.sh', {
        expectedSize: BigInt(Buffer.byteLength('#!/bin/sh\necho shared\n')),
        copyTo: async (handle) => {
          await handle.writeFile('#!/bin/sh\necho shared\n');
        },
      });
      const ownedStagedPath = await stagePinnedAttachment(tmpProfile, ownerCacheDir, 'temp.sh', {
        expectedSize: BigInt(Buffer.byteLength('#!/bin/sh\necho owned\n')),
        copyTo: async (handle) => {
          await handle.writeFile('#!/bin/sh\necho owned\n');
        },
      });
      cleanupStagedChatAttachments.mockImplementation(async (filePaths: readonly string[]) => {
        await cleanupStagedAttachments(tmpProfile, ownerCacheDir, filePaths, () => true);
      });

      const sid = `queue-rewind-shared-${Math.random().toString(36).slice(2, 8)}`;
      const rewoundAttachments = buildRewindDraftAttachments({
        files: [{ name: 'deploy.sh', path: sharedStagedPath }],
        images: [
          {
            url: 'xdt-image://source-session/shared-queued.png',
            mimeType: 'image/png',
            originalName: 'shared-queued.png',
          },
        ],
      });
      const ownedAttachment: AttachedFile = {
        id: 'owned-bin',
        name: 'temp.sh',
        path: ownedStagedPath,
        ext: '.sh',
        size: 20,
        category: 'text',
        mimeType: 'application/x-sh',
      };

      makerChatStore.initGlobalListeners();
      const sent = await makerChatStore.sendMessage(
        sid,
        'queued rewound message',
        MODEL,
        EFFORT,
        PERM,
        WD,
        [...rewoundAttachments, ownedAttachment],
      );
      expect(sent).toBe(true);
      await flushPromises();

      expect(input.enqueue).toHaveBeenCalledTimes(1);
      const [, rawEnqueued] = input.enqueue.mock.calls[0]!;
      const enqueued = sanitizeQueuedMessageForPersistence(rawEnqueued);
      projectionHandler?.(projection(sid, { pendingQueue: [enqueued] }));
      expect(enqueued.files?.find((f) => f.path === sharedStagedPath)?.stagedPathShared).toBe(true);
      expect(
        enqueued.files?.find((f) => f.url === 'xdt-image://source-session/shared-queued.png')
          ?.cacheUrlShared,
      ).toBe(true);
      expect(enqueued.files?.find((f) => f.path === ownedStagedPath)?.stagedPathShared).toBeUndefined();

      let currentQueued = enqueued;
      const handleUpdateContent = async (
        sessionId: string,
        _clientId: string,
        next: AgentInputQueuedMessage,
      ) => {
        currentQueued = sanitizeQueuedMessageForPersistence(
          updateQueuedMessageContent(currentQueued, next),
        );
        const nextProjection = projection(sessionId, { pendingQueue: [currentQueued] });
        projectionHandler?.(nextProjection);
        return nextProjection;
      };
      input.updateContent
        .mockImplementationOnce(handleUpdateContent)
        .mockImplementationOnce(handleUpdateContent);

      const editDraft1 = queueMessageToComposerEditDraft(sid, enqueued);
      const edit1Saved = await makerChatStore.updateQueueItemContent(sid, enqueued.clientId, {
        content: {
          text: 'queued rewound message edit 1',
          mentions: [],
          hasQuotes: false,
          agentReferences: [],
          pastedTextRanges: [],
          slashCommandRanges: [],
        },
        files: editDraft1.draft.attachments,
      });
      expect(edit1Saved).toBe(true);
      await flushPromises();

      expect(currentQueued.files?.find((f) => f.path === sharedStagedPath)?.stagedPathShared).toBe(true);
      expect(
        currentQueued.files?.find((f) => f.url === 'xdt-image://source-session/shared-queued.png')
          ?.cacheUrlShared,
      ).toBe(true);

      const edit2Saved = await makerChatStore.updateQueueItemContent(sid, enqueued.clientId, {
        content: {
          text: 'queued rewound message edit 2 without attachments',
          mentions: [],
          hasQuotes: false,
          agentReferences: [],
          pastedTextRanges: [],
          slashCommandRanges: [],
        },
        files: [],
      });
      expect(edit2Saved).toBe(true);
      await flushPromises();
      await Promise.all(cleanupStagedChatAttachments.mock.results.map((r) => r.value));

      await expect(fs.stat(sharedStagedPath)).resolves.toBeDefined();
      await expect(fs.stat(ownedStagedPath)).rejects.toThrow();
      expect(cleanupStagedChatAttachments).toHaveBeenCalledTimes(1);
      expect(cleanupStagedChatAttachments).toHaveBeenCalledWith([ownedStagedPath]);
      expect(cleanupCachedImages).not.toHaveBeenCalled();
    } finally {
      cleanupStagedChatAttachments.mockImplementation(async () => undefined);
      await fs.rm(tmpProfile, { recursive: true, force: true });
    }
  });

  it('rolls back remote optimistic sends on AnnotationBurnInError with localized error and keeps later queued messages moving', async () => {
    setDataOwnerGeneration('owner-crop-abort');
    resetDesktopRemoteOutboxForTest();
    const sid = 'remote-crop-abort';
    remoteProjectsStore.pinSessionOrigin('mac-mini', sid);
    const dispatched: string[] = [];
    remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === 'maker:input:enqueue') {
        const item = args[1] as AgentInputQueuedMessage;
        dispatched.push(item.text);
        return projection(sid, { pendingQueue: [item] });
      }
      return undefined;
    });
    const croppedFile = {
      id: 'crop-1',
      name: 'secret.png',
      path: '/tmp/secret.png',
      ext: '.png',
      size: 120,
      category: 'image' as const,
      mimeType: 'image/png',
      url: `cindy-media://blobs/${'4'.repeat(64)}.png`,
      annotationStrokes: [
        { kind: 'rect' as const, points: [{ x: 0.4, y: 0.4 }, { x: 0.5, y: 0.6 }] },
        { kind: 'crop' as const, points: [{ x: 0.3, y: 0.2 }, { x: 0.7, y: 0.8 }] },
      ],
    };
    const onRemoteOptimisticFailure = vi.fn();
    const onRemoteInputRejected = vi.fn();
    let rejectMaterialize!: (error: Error) => void;
    const pendingMaterialize = new Promise<AttachedFile[] | undefined>((_resolve, reject) => {
      rejectMaterialize = reject;
    });
    annotationBurnInMocks.materialize.mockClear();
    annotationBurnInMocks.materialize.mockImplementationOnce(() => pendingMaterialize);

    const firstAccepted = await makerChatStore.sendMessage(
      sid,
      'cropped message',
      MODEL,
      EFFORT,
      PERM,
      WD,
      [croppedFile],
      undefined,
      { annotationBurnFailure: 'abort', onRemoteOptimisticFailure, onRemoteInputRejected },
    );
    expect(firstAccepted).toBe(true);
    const secondAccepted = await makerChatStore.sendMessage(
      sid,
      'follow-up plain message',
      MODEL,
      EFFORT,
      PERM,
      WD,
    );
    expect(secondAccepted).toBe(true);

    await Promise.resolve();
    await Promise.resolve();
    expect(dispatched).toEqual([]);

    rejectMaterialize(new AnnotationBurnInError('secret.png', new Error('decode failed')));

    await vi.waitFor(() => {
      expect(dispatched).toEqual(['follow-up plain message']);
    });
    expect(annotationBurnInMocks.materialize).toHaveBeenCalledWith(
      [croppedFile],
      sid,
      expect.objectContaining({ burnFailure: 'abort', stripAnnotationMeta: true }),
    );
    expect(onRemoteOptimisticFailure).toHaveBeenCalledTimes(1);
    expect(onRemoteInputRejected).toHaveBeenCalledTimes(1);
    expect(remoteErrorMessageForBanner(new AnnotationBurnInError('secret.png'))).toBe(
      i18n.t('chat.media.annotateBurnFailedNotSent'),
    );
    expect(
      makerChatStore.getSnapshot(sid).messages.some((m) => m.content === 'cropped message'),
    ).toBe(false);
    resetDesktopRemoteOutboxForTest();
  });

  it('restores remote draft when burn-in fails without an explicit onRemoteOptimisticFailure callback', async () => {
    resetDesktopRemoteOutboxForTest();
    setDataOwnerGeneration('owner-crop-restore');
    const sid = 'remote-crop-abort-default-restore';
    const deviceId = 'remote-dev-crop-restore';
    remoteProjectsStore.pinSessionOrigin(deviceId, sid);
    composerDraftMocks.restoreRemoteOptimisticDraft.mockClear();
    const croppedFile = {
      id: 'crop-default-restore',
      name: 'secret-first.png',
      path: '/tmp/secret-first.png',
      ext: '.png',
      size: 120,
      category: 'image' as const,
      mimeType: 'image/png',
      url: `cindy-media://blobs/${'6'.repeat(64)}.png`,
      annotationStrokes: [
        { kind: 'rect' as const, points: [{ x: 0.4, y: 0.4 }, { x: 0.5, y: 0.6 }] },
        { kind: 'crop' as const, points: [{ x: 0.3, y: 0.2 }, { x: 0.7, y: 0.8 }] },
      ],
    };
    annotationBurnInMocks.materialize.mockRejectedValueOnce(
      new AnnotationBurnInError('secret-first.png', new Error('decode failed')),
    );

    const accepted = await makerChatStore.sendMessage(
      sid,
      'remote first message without callback',
      MODEL,
      EFFORT,
      PERM,
      WD,
      [croppedFile],
    );
    expect(accepted).toBe(true);

    await vi.waitFor(() => {
      expect(composerDraftMocks.restoreRemoteOptimisticDraft).toHaveBeenCalledWith(
        sid,
        expect.objectContaining({
          attachments: [croppedFile],
        }),
      );
    });
    expect(
      makerChatStore
        .getSnapshot(sid)
        .messages.some((m) => m.content === 'remote first message without callback'),
    ).toBe(false);
    resetDesktopRemoteOutboxForTest();
  });

  it('preserves explicit annotationBurnFailure abort policy across remote outbox replay', async () => {
    resetDesktopRemoteOutboxForTest();
    setDataOwnerGeneration('owner-crop-replay');
    const sid = 'remote-outbox-burn-abort-replay';
    const deviceId = 'remote-dev-outbox-burn-abort';
    remoteProjectsStore.pinSessionOrigin(deviceId, sid);
    const persisted: DesktopRemoteOutboxMessageRecord[] = [];
    const prevOutbox = window.electronAPI?.remoteOutbox;
    (window.electronAPI as unknown as Record<string, unknown>).remoteOutbox = {
      ...prevOutbox,
      list: vi.fn(async () => ({ items: [...persisted] })),
      upsert: vi.fn(async (record: DesktopRemoteOutboxMessageRecord) => {
        persisted.push(record);
        return { ok: true };
      }),
      remove: vi.fn(async () => ({ ok: true })),
      removeSession: vi.fn(async () => ({ ok: true })),
    };
    try {
      const annotatedFile = {
        id: 'annot-outbox-1',
        name: 'note.png',
        path: '/tmp/note.png',
        ext: '.png',
        size: 100,
        category: 'image' as const,
        mimeType: 'image/png',
        url: `cindy-media://blobs/${'7'.repeat(64)}.png`,
        annotationStrokes: [{ points: [{ x: 0.1, y: 0.1 }, { x: 0.5, y: 0.5 }] }],
      };
      annotationBurnInMocks.materialize.mockClear();
      annotationBurnInMocks.materialize.mockImplementationOnce(() => new Promise(() => {}));
      await makerChatStore.sendMessage(
        sid,
        'abort on burn fail',
        MODEL,
        EFFORT,
        PERM,
        WD,
        [annotatedFile],
        undefined,
        { annotationBurnFailure: 'abort' },
      );
      expect(persisted[0]?.queued.annotationBurnFailure).toBe('abort');

      const replayRecord: DesktopRemoteOutboxMessageRecord = {
        ...persisted[0]!,
        sessionId: `${sid}-replayed`,
      };
      annotationBurnInMocks.materialize.mockClear();
      annotationBurnInMocks.materialize.mockRejectedValueOnce(
        new AnnotationBurnInError('note.png', new Error('decode failed')),
      );
      composerDraftMocks.restoreRemoteOptimisticDraft.mockClear();

      makerChatStore.rehydratePersistedRemoteOptimisticSend(replayRecord);

      await vi.waitFor(() => {
        expect(annotationBurnInMocks.materialize).toHaveBeenCalledWith(
          expect.arrayContaining([expect.objectContaining({ id: 'annot-outbox-1' })]),
          `${sid}-replayed`,
          expect.objectContaining({ burnFailure: 'abort', stripAnnotationMeta: true }),
        );
      });
      await vi.waitFor(() => {
        expect(composerDraftMocks.restoreRemoteOptimisticDraft).toHaveBeenCalledWith(
          `${sid}-replayed`,
          expect.objectContaining({
            attachments: expect.arrayContaining([expect.objectContaining({ id: 'annot-outbox-1' })]),
          }),
        );
      });
    } finally {
      (window.electronAPI as unknown as Record<string, unknown>).remoteOutbox = prevOutbox;
      resetDesktopRemoteOutboxForTest();
    }
  });

  it('aborts local sendMessage without dispatching when AnnotationBurnInError is thrown in default mode', async () => {
    const sid = 'local-crop-abort';
    const croppedFile = {
      id: 'crop-local-1',
      name: 'local-secret.png',
      path: '/tmp/local-secret.png',
      ext: '.png',
      size: 120,
      category: 'image' as const,
      mimeType: 'image/png',
      url: `cindy-media://blobs/${'5'.repeat(64)}.png`,
      annotationStrokes: [
        { kind: 'rect' as const, points: [{ x: 0.4, y: 0.4 }, { x: 0.5, y: 0.6 }] },
        { kind: 'crop' as const, points: [{ x: 0.3, y: 0.2 }, { x: 0.7, y: 0.8 }] },
      ],
    };
    const toastSpy = vi.spyOn(toast, 'error').mockImplementation(() => '');
    const onLocalInputRejected = vi.fn();
    annotationBurnInMocks.materialize.mockRejectedValueOnce(
      new AnnotationBurnInError('local-secret.png', new Error('encode failed')),
    );
    try {
      const accepted = await makerChatStore.sendMessage(
        sid,
        'local cropped message',
        MODEL,
        EFFORT,
        PERM,
        WD,
        [croppedFile],
        undefined,
        { onLocalInputRejected },
      );
      expect(accepted).toBe(false);
      expect(onLocalInputRejected).toHaveBeenCalledTimes(1);
      expect(toastSpy).toHaveBeenCalledWith(i18n.t('chat.media.annotateBurnFailedNotSent'));
      expect(makerChatStore.getSnapshot(sid).messages).toEqual([]);
    } finally {
      toastSpy.mockRestore();
    }
  });

  it('releases persisted deferred team leadMessageClientId requirement when replayed remote outbox burn-in fails', async () => {
    resetDesktopRemoteOutboxForTest();
    setDataOwnerGeneration('owner-replay-team-release');
    const sid = 'remote-outbox-team-burn-fail';
    const deviceId = 'remote-dev-team-burn-fail';
    remoteProjectsStore.pinSessionOrigin(deviceId, sid);
    const values = new Map<string, string>();
    vi.stubGlobal('window', {
      ...window,
      localStorage: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
        removeItem: (key: string) => values.delete(key),
      },
    });
    try {
      const clientId = 'lead-first-crop-client';
      rememberDeferredUiAssignment(sid, {
        workerSessionId: 'worker-replay-1',
        initialTask: 'Review after lead first message',
        snapshotBeforeMs: 1_000,
        leadMessageClientId: clientId,
        deviceId,
      });
      const replayRecord: DesktopRemoteOutboxMessageRecord = {
        kind: 'message',
        id: `message:${clientId}`,
        sessionId: sid,
        clientId,
        deviceId,
        deliveryMode: 'queue',
        state: 'queued',
        createdAt: 1_000,
        updatedAt: 1_000,
        localSeq: 1,
        expectedClearBoundaryMs: null,
        needsDeliveryProof: false,
        queued: {
          clientId,
          content: 'first cropped team message',
          createdAt: '2026-12-23T00:00:00.000Z',
          model: MODEL,
          effort: EFFORT,
          permissionModeAtSend: PERM,
          workingDir: WD,
          annotationBurnFailure: 'abort',
          attachments: [
            {
              id: 'crop-replay-team-1',
              name: 'secret-team.png',
              path: '/tmp/secret-team.png',
              ext: '.png',
              size: 120,
              category: 'image',
              mimeType: 'image/png',
              url: `cindy-media://blobs/${'8'.repeat(64)}.png`,
              annotationStrokes: [
                { kind: 'rect', points: [{ x: 0.4, y: 0.4 }, { x: 0.5, y: 0.6 }] },
                { kind: 'crop', points: [{ x: 0.3, y: 0.2 }, { x: 0.7, y: 0.8 }] },
              ],
            },
          ],
        },
      };
      annotationBurnInMocks.materialize.mockRejectedValueOnce(
        new AnnotationBurnInError('secret-team.png', new Error('decode failed')),
      );
      composerDraftMocks.restoreRemoteOptimisticDraft.mockClear();

      makerChatStore.rehydratePersistedRemoteOptimisticSend(replayRecord);

      await vi.waitFor(() => {
        expect(composerDraftMocks.restoreRemoteOptimisticDraft).toHaveBeenCalledWith(
          sid,
          expect.objectContaining({ clientId }),
        );
      });
      const recovered = getRecoverableDeferredUiAssignment({
        leadSessionId: sid,
        deviceId,
        messages: [
          {
            clientId: 'manual-resend-new-client',
            role: 'user',
            createdAt: new Date(2_000).toISOString(),
          },
        ],
        remoteRouteUnavailable: false,
      });
      expect(recovered).toEqual({
        workerSessionId: 'worker-replay-1',
        initialTask: 'Review after lead first message',
        snapshotBeforeMs: 1_000,
        deviceId,
      });
    } finally {
      vi.unstubAllGlobals();
      resetDesktopRemoteOutboxForTest();
    }
  });

  it('invokes onRemoteInputRejected when a remote first message with failure recovery is definitively refused by maintenance retry', async () => {
    resetDesktopRemoteOutboxForTest();
    setDataOwnerGeneration('owner-maint-reject');
    const sid = 'remote-maint-team-reject';
    remoteProjectsStore.pinSessionOrigin('mac-mini', sid);
    const onRemoteOptimisticFailure = vi.fn();
    const onRemoteInputRejected = vi.fn();
    remoteInvoke.mockImplementation(async (_deviceId: string, channel: string) => {
      if (channel === 'maker:input:enqueue') {
        throw new Error('[PRECONDITION_FAILED] MAINTENANCE_RETRY: remote host upgrading');
      }
      return undefined;
    });

    const accepted = await makerChatStore.sendMessage(
      sid,
      'first remote team message',
      MODEL,
      EFFORT,
      PERM,
      WD,
      undefined,
      undefined,
      { onRemoteOptimisticFailure, onRemoteInputRejected },
    );
    expect(accepted).toBe(true);

    await vi.waitFor(() => {
      expect(onRemoteOptimisticFailure).toHaveBeenCalledTimes(1);
    });
    expect(onRemoteInputRejected).toHaveBeenCalledTimes(1);
    resetDesktopRemoteOutboxForTest();
  });

  it('preserves Plan mode when remote cropped annotation burn-in aborts and clears it once burn-in succeeds', async () => {
    resetDesktopRemoteOutboxForTest();
    setDataOwnerGeneration('owner-plan-mode-crop');
    const sid = 'remote-plan-mode-crop-abort';
    remoteProjectsStore.pinSessionOrigin('mac-mini', sid);
    remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === 'maker:input:enqueue') {
        const item = args[1] as AgentInputQueuedMessage;
        return projection(sid, { pendingQueue: [item] });
      }
      return undefined;
    });
    makerChatStore.setSessionRuntime(sid, { planModeEnabled: true });
    const croppedFile = {
      id: 'crop-plan-1',
      name: 'plan-secret.png',
      path: '/tmp/plan-secret.png',
      ext: '.png',
      size: 120,
      category: 'image' as const,
      mimeType: 'image/png',
      url: `cindy-media://blobs/${'9'.repeat(64)}.png`,
      annotationStrokes: [
        { kind: 'rect' as const, points: [{ x: 0.4, y: 0.4 }, { x: 0.5, y: 0.6 }] },
        { kind: 'crop' as const, points: [{ x: 0.3, y: 0.2 }, { x: 0.7, y: 0.8 }] },
      ],
    };
    annotationBurnInMocks.materialize.mockRejectedValueOnce(
      new AnnotationBurnInError('plan-secret.png', new Error('decode failed')),
    );

    const aborted = await makerChatStore.sendMessage(
      sid,
      'plan with cropped image',
      MODEL,
      EFFORT,
      PERM,
      WD,
      [croppedFile],
    );
    expect(aborted).toBe(true);
    await vi.waitFor(() => {
      expect(makerChatStore.getSnapshot(sid).error).toBe(i18n.t('chat.media.annotateBurnFailedNotSent'));
    });
    expect(makerChatStore.getSnapshot(sid).planModeEnabled).toBe(true);

    annotationBurnInMocks.materialize.mockResolvedValueOnce([
      { ...croppedFile, annotated: true, annotationStrokes: undefined },
    ]);
    const resent = await makerChatStore.sendMessage(
      sid,
      'plan with cropped image',
      MODEL,
      EFFORT,
      PERM,
      WD,
      [croppedFile],
    );
    expect(resent).toBe(true);
    await vi.waitFor(() => {
      expect(makerChatStore.getSnapshot(sid).planModeEnabled).toBe(false);
    });
    resetDesktopRemoteOutboxForTest();
  });
});
