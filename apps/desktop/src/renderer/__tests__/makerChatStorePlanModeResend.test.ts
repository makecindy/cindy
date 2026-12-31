import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  toastError: vi.fn(),
  sessionGet: vi.fn(),
  remoteInvoke: vi.fn(),
  materializeAnnotatedAttachments: vi.fn(
    async (files: readonly AttachedFile[] | undefined): Promise<AttachedFile[] | undefined> =>
      files ? [...files] : undefined,
  ),
}));

vi.mock('@/lib/annotationBurnIn', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/annotationBurnIn')>()),
  materializeAnnotatedAttachmentsForSend: mocks.materializeAnnotatedAttachments,
}));

vi.mock('@/lib/toast', () => ({
  toast: {
    error: mocks.toastError,
    warning: vi.fn(),
    info: vi.fn(),
  },
}));

vi.mock('@/lib/messageService', () => ({
  list: vi.fn(async () => []),
  create: vi.fn(async () => ({}) as unknown),
  updateContent: vi.fn(async () => ({}) as unknown),
  dismissError: vi.fn(async () => true),
}));

vi.mock('@/lib/sessionService', () => ({
  get: mocks.sessionGet,
  update: vi.fn(async () => ({})),
  touchUserSend: vi.fn(async () => ({})),
}));

vi.mock('@/lib/sessionsBus', () => ({
  emitPatch: vi.fn(),
  emitAutoTitlePreview: vi.fn(),
  emitAutoTitlePreviewCleared: vi.fn(),
}));

vi.mock('@/lib/userPromptStore', () => ({
  getUserPrompt: () => '',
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
  stringifyUserContent: vi.fn((text: string, images = [], files = []) =>
    JSON.stringify({ text, images, files }),
  ),
}));

vi.mock('@/lib/composerDraftStore', () => ({
  saveDraft: vi.fn(),
  flushDraft: vi.fn(),
  restoreRemoteOptimisticDraft: vi.fn(),
  setRemoteOptimisticAttachmentUrls: vi.fn(),
  plainTextToTiptapDoc: (s: string) => ({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: s }] }],
  }),
}));

import { updateQueuedMessageContent, type AgentInputProjection } from '../../shared/agentInputQueue';
import type { DesktopRemoteOutboxMessageRecord } from '../../main/maker-host/remoteOutboxStoreCore';
import { createModelImageInputUnsupportedError } from '../../shared/inputError';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { AttachedFile } from '@/lib/fileTypes';
import { makerChatStore, type QueuedMessage } from '@/lib/makerChatStore';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';

const SESSION_ID = 'plan-mode-resend-session';
const REMOTE_SESSION_ID = 'plan-mode-resend-remote-session';
const MODEL = 'claude-sonnet-4-5';
const EFFORT = 'high';
const PERM = 'acceptEdits';
const WD = '/workspace/project';

function emptyProjection(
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
  } as AgentInputProjection;
}

function makeImageFile(): AttachedFile {
  return {
    id: 'img-1',
    name: 'screenshot.png',
    path: '/tmp/screenshot.png',
    ext: '.png',
    size: 128,
    category: 'image',
    mimeType: 'image/png',
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
}

let onEvent: ((data: unknown) => void) | undefined;
let onInputProjection: ((data: unknown) => void) | undefined;
let onDbMessageCreated: ((data: unknown) => void) | undefined;
let onUserMessageBlocked: ((data: unknown) => void) | undefined;
let enqueueMock: ReturnType<typeof vi.fn>;
let steerMock: ReturnType<typeof vi.fn>;
let getProjectionMock: ReturnType<typeof vi.fn>;
let updateContentMock: ReturnType<typeof vi.fn>;
let setPlanModeMock: ReturnType<typeof vi.fn>;
let closeSessionMock: ReturnType<typeof vi.fn>;

function installElectronBridge(): void {
  onEvent = undefined;
  onInputProjection = undefined;
  onDbMessageCreated = undefined;
  onUserMessageBlocked = undefined;
  enqueueMock = vi.fn(async (sessionId: string) => emptyProjection(sessionId));
  steerMock = vi.fn(async () => true);
  getProjectionMock = vi.fn(async (sessionId: string) => emptyProjection(sessionId));
  updateContentMock = vi.fn(async (sessionId: string) => emptyProjection(sessionId));
  setPlanModeMock = vi.fn(async () => {});
  closeSessionMock = vi.fn(async () => {});

  const w = globalThis as unknown as { window: Record<string, unknown> };
  w.window = {
    electronAPI: {
      safeStorageRead: vi.fn(async () => 'fake-api-key'),
      maker: {
        input: {
          getProjection: getProjectionMock,
          enqueue: enqueueMock,
          steer: steerMock,
          updateContent: updateContentMock,
          persistTurnErrorDeferred: vi.fn(async () => {}),
        },
        onInputProjection: (cb: (data: unknown) => void) => {
          onInputProjection = cb;
          return vi.fn();
        },
        onEvent: (cb: (data: unknown) => void) => {
          onEvent = cb;
          return vi.fn();
        },
        onStatusChanged: vi.fn(() => vi.fn()),
        onInteractionRequest: vi.fn(() => vi.fn()),
        onInteractionDismissed: vi.fn(() => vi.fn()),
        send: vi.fn(async () => ({ accepted: true })),
        generateTitle: vi.fn(async () => ({ title: 't' })),
        autoTitle: vi.fn(async () => ({ applied: true, done: true })),
        getPendingInteractions: vi.fn(async () => []),
        setPlanMode: setPlanModeMock,
        resolveInteraction: vi.fn(async () => ({ accepted: true })),
        abortSession: vi.fn(async () => {}),
        closeSession: closeSessionMock,
        listActive: vi.fn(async () => []),
      },
      ghosts: {
        onUserMessageBlocked: (cb: (data: unknown) => void) => {
          onUserMessageBlocked = cb;
          return vi.fn();
        },
      },
      localDb: {
        messages: {
          onCreated: (cb: (data: unknown) => void) => {
            onDbMessageCreated = cb;
            return vi.fn();
          },
        },
      },
      deviceLink: {
        invoke: mocks.remoteInvoke,
      },
      remoteOutbox: {
        list: vi.fn(async () => []),
        upsert: vi.fn(async () => {}),
        remove: vi.fn(async () => {}),
        removeSession: vi.fn(async () => {}),
      },
    },
  };
}

describe('makerChatStore plan mode preservation across failures and resends', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setDataOwnerGeneration('owner-plan-resend');
    mocks.sessionGet.mockResolvedValue({
      agentKind: 'codex',
      remoteHostId: null,
      sdkSessionId: null,
      fastMode: false,
      planModeEnabled: false,
      contextTokens: 0,
      contextWindow: 0,
      totalCostUsd: 0,
      workingDir: WD,
      model: MODEL,
      effort: EFFORT,
      permissionMode: PERM,
    });
    mocks.remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === 'maker:input:getProjection') {
        return emptyProjection(String(args[0]));
      }
      return undefined;
    });
    installElectronBridge();
    makerChatStore.__teardownGlobalListeners();
    makerChatStore.purgeSession(SESSION_ID);
    makerChatStore.purgeSession(REMOTE_SESSION_ID);
    makerChatStore.initGlobalListeners();
  });

  afterEach(() => {
    vi.useRealTimers();
    makerChatStore.__teardownGlobalListeners();
    makerChatStore.purgeSession(SESSION_ID);
    makerChatStore.purgeSession(REMOTE_SESSION_ID);
    remoteProjectsStore.clear();
    vi.unstubAllGlobals();
  });

  it('restores one-shot plan mode after image rejection so removing the image and resending stays in plan mode', async () => {
    makerChatStore.setSessionRuntime(SESSION_ID, { agentKind: 'codex', planModeEnabled: true });
    const reason = createModelImageInputUnsupportedError().message;
    enqueueMock.mockRejectedValueOnce(
      new Error(`Error invoking remote method 'maker:input:enqueue': Error: [PRECONDITION_FAILED] ${reason}`),
    );

    const firstAccepted = await makerChatStore.sendMessage(
      SESSION_ID,
      'plan this change',
      'gpt-5.4-text',
      EFFORT,
      PERM,
      WD,
      [makeImageFile()],
    );
    await flushMicrotasks();

    expect(firstAccepted).toBe(false);
    expect(makerChatStore.getSnapshot(SESSION_ID).planModeEnabled).toBe(true);
    expect(setPlanModeMock).toHaveBeenLastCalledWith(SESSION_ID, true);

    enqueueMock.mockResolvedValueOnce(emptyProjection(SESSION_ID));
    const secondAccepted = await makerChatStore.sendMessage(
      SESSION_ID,
      'plan this change',
      'gpt-5.4-text',
      EFFORT,
      PERM,
      WD,
    );
    await flushMicrotasks();

    expect(secondAccepted).toBe(true);
    const secondQueued = enqueueMock.mock.calls[1]?.[1] as QueuedMessage;
    expect(secondQueued.createOpts.planMode).toBe(true);
    expect(makerChatStore.getSnapshot(SESSION_ID).planModeEnabled).toBe(false);
  });

  it('restores one-shot plan mode on generic enqueue failure', async () => {
    makerChatStore.setSessionRuntime(SESSION_ID, { agentKind: 'claude-code', planModeEnabled: true });
    enqueueMock.mockRejectedValueOnce(new Error('[INVALID_PARAMS] invalid argument'));

    const accepted = await makerChatStore.sendMessage(
      SESSION_ID,
      'draft a plan',
      MODEL,
      EFFORT,
      PERM,
      WD,
    );
    await flushMicrotasks();

    expect(accepted).toBe(false);
    expect(makerChatStore.getSnapshot(SESSION_ID).planModeEnabled).toBe(true);
  });

  it('does not overwrite manual plan mode toggle made while a failing send is in flight', async () => {
    makerChatStore.setSessionRuntime(SESSION_ID, { agentKind: 'codex', planModeEnabled: true });
    const pendingEnqueue = Promise.withResolvers<AgentInputProjection>();
    enqueueMock.mockReturnValueOnce(pendingEnqueue.promise);

    const sendPromise = makerChatStore.sendMessage(
      SESSION_ID,
      'plan this change',
      MODEL,
      EFFORT,
      PERM,
      WD,
      [makeImageFile()],
    );
    expect(makerChatStore.getSnapshot(SESSION_ID).planModeEnabled).toBe(false);

    await makerChatStore.setPlanMode(SESSION_ID, true);
    await makerChatStore.setPlanMode(SESSION_ID, false);
    expect(makerChatStore.getSnapshot(SESSION_ID).planModeEnabled).toBe(false);

    pendingEnqueue.reject(new Error('[INVALID_PARAMS] rejected'));
    await expect(sendPromise).resolves.toBe(false);
    await flushMicrotasks();

    expect(makerChatStore.getSnapshot(SESSION_ID).planModeEnabled).toBe(false);
  });

  it('still clears one-shot plan mode synchronously on successful send so a rapid follow-up uses normal mode', async () => {
    makerChatStore.setSessionRuntime(SESSION_ID, { agentKind: 'codex', planModeEnabled: true });

    const firstPromise = makerChatStore.sendMessage(SESSION_ID, 'first plan', MODEL, EFFORT, PERM, WD);
    expect(makerChatStore.getSnapshot(SESSION_ID).planModeEnabled).toBe(false);

    const secondPromise = makerChatStore.sendMessage(SESSION_ID, 'second normal', MODEL, EFFORT, PERM, WD);
    await Promise.all([firstPromise, secondPromise]);

    const firstQueued = enqueueMock.mock.calls[0]?.[1] as QueuedMessage;
    const secondQueued = enqueueMock.mock.calls[1]?.[1] as QueuedMessage;
    expect(firstQueued.createOpts.planMode).toBe(true);
    expect(firstQueued.createOpts.preservePlanMode).toBeUndefined();
    expect(secondQueued.createOpts.planMode).toBe(false);
    expect(secondQueued.createOpts.preservePlanMode).toBeUndefined();
    expect(makerChatStore.getSnapshot(SESSION_ID).planModeEnabled).toBe(false);
  });

  it('preserves original plan mode during SSH Claude 401 automatic resend without consuming composer toggle', async () => {
    vi.useFakeTimers();
    mocks.sessionGet.mockResolvedValue({
      agentKind: 'cc',
      remoteHostId: 'ssh-host-1',
      sdkSessionId: null,
      fastMode: false,
      planModeEnabled: false,
      contextTokens: 0,
      contextWindow: 0,
      totalCostUsd: 0,
      workingDir: WD,
      model: MODEL,
      effort: EFFORT,
      permissionMode: PERM,
    });
    makerChatStore.setSessionRuntime(SESSION_ID, {
      agentKind: 'claude-code',
      remoteHostId: 'ssh-host-1',
      planModeEnabled: true,
    });

    await makerChatStore.sendMessage(SESSION_ID, 'inspect before editing', MODEL, EFFORT, PERM, WD);
    const initialQueued = enqueueMock.mock.calls[0]?.[1] as QueuedMessage;
    expect(initialQueued.createOpts.planMode).toBe(true);
    expect(makerChatStore.getSnapshot(SESSION_ID).planModeEnabled).toBe(false);

    onDbMessageCreated?.({
      sessionId: SESSION_ID,
      message: {
        id: 'row-user-1',
        clientId: initialQueued.clientId,
        role: 'user',
        content: 'inspect before editing',
        createdAt: '2026-12-28T00:00:01.000Z',
      },
    });
    enqueueMock.mockClear();

    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'error',
        source: 'claude-code',
        data: { sdkError: 'authentication_failed', errorStatus: 401, message: '401 expired' },
      },
    });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1500);
    await flushMicrotasks();

    expect(closeSessionMock).toHaveBeenCalledWith(SESSION_ID, { preserveWorkspace: true });
    expect(enqueueMock).toHaveBeenCalledTimes(1);
    const retriedQueued = enqueueMock.mock.calls[0]?.[1] as QueuedMessage;
    expect(retriedQueued.createOpts.planMode).toBe(true);
    expect(makerChatStore.getSnapshot(SESSION_ID).planModeEnabled).toBe(false);
  });

  it('does not extinguish user composer plan mode toggle when 401 auto-retry resends an earlier normal message', async () => {
    vi.useFakeTimers();
    mocks.sessionGet.mockResolvedValue({
      agentKind: 'cc',
      remoteHostId: 'ssh-host-1',
      sdkSessionId: null,
      fastMode: false,
      planModeEnabled: false,
      contextTokens: 0,
      contextWindow: 0,
      totalCostUsd: 0,
      workingDir: WD,
      model: MODEL,
      effort: EFFORT,
      permissionMode: PERM,
    });
    makerChatStore.setSessionRuntime(SESSION_ID, {
      agentKind: 'claude-code',
      remoteHostId: 'ssh-host-1',
      planModeEnabled: false,
    });

    await makerChatStore.sendMessage(SESSION_ID, 'normal message', MODEL, EFFORT, PERM, WD);
    await makerChatStore.setPlanMode(SESSION_ID, true);
    enqueueMock.mockClear();

    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'error',
        source: 'claude-code',
        data: { sdkError: 'authentication_failed', errorStatus: 401, message: '401 expired' },
      },
    });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1500);
    await flushMicrotasks();

    expect(enqueueMock).toHaveBeenCalledTimes(1);
    const retriedQueued = enqueueMock.mock.calls[0]?.[1] as QueuedMessage;
    expect(retriedQueued.createOpts.planMode).toBe(false);
    expect(makerChatStore.getSnapshot(SESSION_ID).planModeEnabled).toBe(true);
  });

  it('preserves plan mode when resending a plugin-blocked message including repeated blocks', async () => {
    makerChatStore.setSessionRuntime(SESSION_ID, { agentKind: 'claude-code', planModeEnabled: true });

    await makerChatStore.sendMessage(SESSION_ID, 'secret token plan', MODEL, EFFORT, PERM, WD);
    const firstQueued = enqueueMock.mock.calls[0]?.[1] as QueuedMessage;
    expect(firstQueued.createOpts.planMode).toBe(true);
    expect(makerChatStore.getSnapshot(SESSION_ID).planModeEnabled).toBe(false);

    onUserMessageBlocked?.({
      sessionId: SESSION_ID,
      clientId: firstQueued.clientId,
      ghostId: 'dlp-guard',
      ghostName: 'DLP Guard',
      reason: 'Contains secret',
      text: 'secret token plan',
    });

    enqueueMock.mockClear();
    await makerChatStore.resendBlockedMessage(SESSION_ID, firstQueued.clientId, 'redacted plan');
    const secondQueued = enqueueMock.mock.calls[0]?.[1] as QueuedMessage;
    expect(secondQueued.createOpts.planMode).toBe(true);
    expect(makerChatStore.getSnapshot(SESSION_ID).planModeEnabled).toBe(false);

    onUserMessageBlocked?.({
      sessionId: SESSION_ID,
      clientId: secondQueued.clientId,
      ghostId: 'dlp-guard',
      ghostName: 'DLP Guard',
      reason: 'Still blocked',
      text: 'redacted plan',
    });

    enqueueMock.mockClear();
    await makerChatStore.resendBlockedMessage(SESSION_ID, secondQueued.clientId, 'clean plan');
    const thirdQueued = enqueueMock.mock.calls[0]?.[1] as QueuedMessage;
    expect(thirdQueued.createOpts.planMode).toBe(true);
  });

  it('preserves plan mode when a queued message is blocked by a plugin hook after draining', async () => {
    makerChatStore.setSessionRuntime(SESSION_ID, { agentKind: 'claude-code', planModeEnabled: true });
    onEvent?.({
      sessionId: SESSION_ID,
      event: { type: 'text_delta', source: 'claude-code', data: { text: 'running turn' } },
    });

    await makerChatStore.sendMessage(SESSION_ID, 'queued secret plan', MODEL, EFFORT, PERM, WD);
    const queuedItem = enqueueMock.mock.calls[0]?.[1] as QueuedMessage;
    expect(queuedItem.createOpts.planMode).toBe(true);
    expect(makerChatStore.getSnapshot(SESSION_ID).planModeEnabled).toBe(false);

    makerChatStore.__applyInputProjectionForTest(emptyProjection(SESSION_ID, { pendingQueue: [] }));

    onUserMessageBlocked?.({
      sessionId: SESSION_ID,
      clientId: queuedItem.clientId,
      ghostId: 'dlp-guard',
      ghostName: 'DLP Guard',
      reason: 'Contains secret',
      text: 'queued secret plan',
    });

    enqueueMock.mockClear();
    await makerChatStore.resendBlockedMessage(SESSION_ID, queuedItem.clientId, 'queued clean plan');
    const resentQueued = enqueueMock.mock.calls[0]?.[1] as QueuedMessage;
    expect(resentQueued.createOpts.planMode).toBe(true);
  });

  it('preserves literalText when a queued literal message is blocked before or after draining and resent unchanged', async () => {
    const literalQuestion = '/compact explain this command';
    makerChatStore.setSessionRuntime(SESSION_ID, { agentKind: 'claude-code', planModeEnabled: false });
    onEvent?.({
      sessionId: SESSION_ID,
      event: { type: 'text_delta', source: 'claude-code', data: { text: 'running turn' } },
    });
    enqueueMock.mockImplementationOnce(async (sessionId: string, item: QueuedMessage) =>
      emptyProjection(sessionId, { pendingQueue: [item] }),
    );

    await makerChatStore.sendMessage(
      SESSION_ID,
      literalQuestion,
      MODEL,
      EFFORT,
      PERM,
      WD,
      undefined,
      undefined,
      { literalText: true, slashCommandRanges: [] },
    );
    const queuedItem = enqueueMock.mock.calls[0]?.[1] as QueuedMessage;
    expect(queuedItem.literalText).toBe(true);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages.some((m) => m.clientId === queuedItem.clientId)).toBe(false);
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingQueue.some((item) => item.clientId === queuedItem.clientId)).toBe(true);

    onUserMessageBlocked?.({
      sessionId: SESSION_ID,
      clientId: queuedItem.clientId,
      ghostId: 'dlp-guard',
      ghostName: 'DLP Guard',
      reason: 'Blocked while queued',
      text: literalQuestion,
    });

    const blockedFromQueue = makerChatStore
      .getSnapshot(SESSION_ID)
      .messages.find((m) => m.clientId === queuedItem.clientId);
    expect(blockedFromQueue?.blockedByGhost?.ghostId).toBe('dlp-guard');
    expect(blockedFromQueue?.literalText).toBe(true);

    enqueueMock.mockClear();
    enqueueMock.mockImplementationOnce(async (sessionId: string, item: QueuedMessage) =>
      emptyProjection(sessionId, { pendingQueue: [item] }),
    );
    await makerChatStore.resendBlockedMessage(SESSION_ID, queuedItem.clientId, literalQuestion, {
      literalText: blockedFromQueue?.literalText,
      slashCommandRanges: [],
    });
    const resentFromQueue = enqueueMock.mock.calls[0]?.[1] as QueuedMessage;
    expect(resentFromQueue.literalText).toBe(true);
    expect(resentFromQueue.chatMessage.literalText).toBe(true);
    expect(resentFromQueue.chatMessage.slashCommandRanges).toEqual([]);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages.some((m) => m.clientId === resentFromQueue.clientId)).toBe(false);

    makerChatStore.__applyInputProjectionForTest(emptyProjection(SESSION_ID, { pendingQueue: [] }));
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingQueue).toEqual([]);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages.some((m) => m.clientId === resentFromQueue.clientId)).toBe(false);

    onUserMessageBlocked?.({
      sessionId: SESSION_ID,
      clientId: resentFromQueue.clientId,
      ghostId: 'dlp-guard',
      ghostName: 'DLP Guard',
      reason: 'Blocked after drain',
      text: literalQuestion,
      literalText: true,
    });

    const blockedAfterDrain = makerChatStore
      .getSnapshot(SESSION_ID)
      .messages.find((m) => m.clientId === resentFromQueue.clientId);
    expect(blockedAfterDrain?.blockedByGhost?.ghostId).toBe('dlp-guard');
    expect(blockedAfterDrain?.literalText).toBe(true);

    enqueueMock.mockClear();
    await makerChatStore.resendBlockedMessage(SESSION_ID, resentFromQueue.clientId, literalQuestion, {
      literalText: blockedAfterDrain?.literalText,
      slashCommandRanges: [],
    });
    const resentAfterDrain = enqueueMock.mock.calls[0]?.[1] as QueuedMessage;
    expect(resentAfterDrain.literalText).toBe(true);
    expect(resentAfterDrain.chatMessage.literalText).toBe(true);
  });

  it('restores one-shot plan mode when a remote optimistic send is terminally rejected', async () => {
    remoteProjectsStore.pinSessionOrigin('mac-mini', REMOTE_SESSION_ID);
    makerChatStore.setSessionRuntime(REMOTE_SESSION_ID, { agentKind: 'codex', planModeEnabled: true });
    mocks.remoteInvoke.mockImplementation(async (_deviceId: string, channel: string) => {
      if (channel === 'maker:input:enqueue') {
        throw new Error('[DEVICE_LINK_MEDIA_ACCESS_DENIED] media rejected');
      }
      if (channel === 'maker:setPlanMode') {
        return undefined;
      }
      if (channel === 'maker:input:getProjection') {
        return emptyProjection(REMOTE_SESSION_ID);
      }
      return undefined;
    });

    const accepted = await makerChatStore.sendMessage(
      REMOTE_SESSION_ID,
      'remote plan',
      MODEL,
      EFFORT,
      PERM,
      WD,
    );
    expect(accepted).toBe(true);

    await vi.waitFor(() => {
      expect(makerChatStore.getSnapshot(REMOTE_SESSION_ID).planModeEnabled).toBe(true);
    });
  });

  it('does not consume composer plan mode toggle when resending a plugin-blocked message', async () => {
    makerChatStore.setSessionRuntime(SESSION_ID, { agentKind: 'claude-code', planModeEnabled: false });

    await makerChatStore.sendMessage(SESSION_ID, 'blocked normal', MODEL, EFFORT, PERM, WD);
    const normalQueued = enqueueMock.mock.calls[0]?.[1] as QueuedMessage;
    onUserMessageBlocked?.({
      sessionId: SESSION_ID,
      clientId: normalQueued.clientId,
      ghostId: 'dlp-guard',
      ghostName: 'DLP Guard',
      reason: 'Blocked',
      text: 'blocked normal',
    });

    await makerChatStore.setPlanMode(SESSION_ID, true);
    enqueueMock.mockClear();
    await makerChatStore.resendBlockedMessage(SESSION_ID, normalQueued.clientId, 'fixed normal');
    const resentNormal = enqueueMock.mock.calls[0]?.[1] as QueuedMessage;
    expect(resentNormal.createOpts.planMode).toBe(false);
    expect(makerChatStore.getSnapshot(SESSION_ID).planModeEnabled).toBe(true);

    await makerChatStore.sendMessage(SESSION_ID, 'blocked plan', MODEL, EFFORT, PERM, WD);
    const planQueued = enqueueMock.mock.calls[1]?.[1] as QueuedMessage;
    expect(planQueued.createOpts.planMode).toBe(true);
    expect(makerChatStore.getSnapshot(SESSION_ID).planModeEnabled).toBe(false);

    onUserMessageBlocked?.({
      sessionId: SESSION_ID,
      clientId: planQueued.clientId,
      ghostId: 'dlp-guard',
      ghostName: 'DLP Guard',
      reason: 'Blocked',
      text: 'blocked plan',
    });

    await makerChatStore.setPlanMode(SESSION_ID, true);
    enqueueMock.mockClear();
    await makerChatStore.resendBlockedMessage(SESSION_ID, planQueued.clientId, 'fixed plan');
    const resentPlan = enqueueMock.mock.calls[0]?.[1] as QueuedMessage;
    expect(resentPlan.createOpts.planMode).toBe(true);
    expect(resentPlan.createOpts.preservePlanMode).toBe(true);
    expect(makerChatStore.getSnapshot(SESSION_ID).planModeEnabled).toBe(true);
  });

  it('preserves quotesEncoded during SSH Claude 401 automatic resend', async () => {
    vi.useFakeTimers();
    mocks.sessionGet.mockResolvedValue({
      agentKind: 'cc',
      remoteHostId: 'ssh-host-1',
      sdkSessionId: null,
      fastMode: false,
      planModeEnabled: false,
      contextTokens: 0,
      contextWindow: 0,
      totalCostUsd: 0,
      workingDir: WD,
      model: MODEL,
      effort: EFFORT,
      permissionMode: PERM,
    });
    makerChatStore.setSessionRuntime(SESSION_ID, {
      agentKind: 'claude-code',
      remoteHostId: 'ssh-host-1',
      planModeEnabled: true,
    });

    await makerChatStore.sendMessage(
      SESSION_ID,
      '> quoted\nplan this',
      MODEL,
      EFFORT,
      PERM,
      WD,
      undefined,
      undefined,
      { quotesEncoded: true },
    );
    enqueueMock.mockClear();

    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'error',
        source: 'claude-code',
        data: { sdkError: 'authentication_failed', errorStatus: 401, message: '401 expired' },
      },
    });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1500);
    await flushMicrotasks();

    const retriedQueued = enqueueMock.mock.calls[0]?.[1] as QueuedMessage;
    expect(retriedQueued.createOpts.planMode).toBe(true);
    expect(retriedQueued.chatMessage.quotesEncoded).toBe(true);
  });

  it('does not overwrite manual plan mode toggle when a remote optimistic send is terminally rejected', async () => {
    remoteProjectsStore.pinSessionOrigin('mac-mini', REMOTE_SESSION_ID);
    makerChatStore.setSessionRuntime(REMOTE_SESSION_ID, { agentKind: 'codex', planModeEnabled: true });
    const pendingRemoteEnqueue = Promise.withResolvers<AgentInputProjection>();
    mocks.remoteInvoke.mockImplementation(async (_deviceId: string, channel: string) => {
      if (channel === 'maker:input:enqueue') {
        return pendingRemoteEnqueue.promise;
      }
      if (channel === 'maker:setPlanMode') {
        return undefined;
      }
      if (channel === 'maker:input:getProjection') {
        return emptyProjection(REMOTE_SESSION_ID);
      }
      return undefined;
    });

    const accepted = await makerChatStore.sendMessage(
      REMOTE_SESSION_ID,
      'remote plan',
      MODEL,
      EFFORT,
      PERM,
      WD,
    );
    expect(accepted).toBe(true);
    expect(makerChatStore.getSnapshot(REMOTE_SESSION_ID).planModeEnabled).toBe(false);

    await makerChatStore.setPlanMode(REMOTE_SESSION_ID, true);
    await makerChatStore.setPlanMode(REMOTE_SESSION_ID, false);
    expect(makerChatStore.getSnapshot(REMOTE_SESSION_ID).planModeEnabled).toBe(false);

    pendingRemoteEnqueue.reject(new Error('[DEVICE_LINK_MEDIA_ACCESS_DENIED] media rejected'));
    await flushMicrotasks();

    expect(makerChatStore.getSnapshot(REMOTE_SESSION_ID).planModeEnabled).toBe(false);
  });

  it('retains queued normal mode across queue edits while composer plan toggle is armed and through 401 auto-retry', async () => {
    vi.useFakeTimers();
    mocks.sessionGet.mockResolvedValue({
      agentKind: 'cc',
      remoteHostId: 'ssh-host-1',
      sdkSessionId: null,
      fastMode: false,
      planModeEnabled: false,
      contextTokens: 0,
      contextWindow: 0,
      totalCostUsd: 0,
      workingDir: WD,
      model: MODEL,
      effort: EFFORT,
      permissionMode: PERM,
    });
    makerChatStore.setSessionRuntime(SESSION_ID, {
      agentKind: 'claude-code',
      remoteHostId: 'ssh-host-1',
      planModeEnabled: false,
    });

    let storedQueued: QueuedMessage | null = null;
    enqueueMock.mockImplementation(async (sessionId: string, item: QueuedMessage) => {
      storedQueued = item;
      return emptyProjection(sessionId, { pendingQueue: [item] });
    });
    updateContentMock.mockImplementation(
      async (sessionId: string, _clientId: string, next: QueuedMessage) => {
        const merged = updateQueuedMessageContent(storedQueued!, next) as QueuedMessage;
        storedQueued = merged;
        return emptyProjection(sessionId, { pendingQueue: [merged] });
      },
    );

    await makerChatStore.sendMessage(SESSION_ID, 'queued normal message', MODEL, EFFORT, PERM, WD);
    expect(storedQueued).not.toBeNull();
    expect(storedQueued!.createOpts.planMode).toBe(false);
    expect(storedQueued!.chatMessage.retryPlanMode).toBe(false);

    await makerChatStore.setPlanMode(SESSION_ID, true);
    expect(makerChatStore.getSnapshot(SESSION_ID).planModeEnabled).toBe(true);

    const updated = await makerChatStore.updateQueueItemContent(
      SESSION_ID,
      storedQueued!.clientId,
      {
        content: {
          text: 'edited normal message',
          mentions: [],
          hasQuotes: false,
          agentReferences: [],
          pastedTextRanges: [],
          slashCommandRanges: [],
        },
        files: [],
      },
    );
    expect(updated).toBe(true);

    const editPayload = updateContentMock.mock.calls[0]?.[2] as QueuedMessage;
    expect(editPayload.chatMessage.retryPlanMode).toBe(false);
    expect(storedQueued!.createOpts.planMode).toBe(false);
    expect(storedQueued!.chatMessage.retryPlanMode).toBe(false);

    onInputProjection?.(emptyProjection(SESSION_ID, { pendingQueue: [] }));
    onDbMessageCreated?.({
      sessionId: SESSION_ID,
      message: {
        id: 'db-msg-1',
        clientId: storedQueued!.clientId,
        sessionId: SESSION_ID,
        role: 'user',
        content: storedQueued!.text,
        createdAt: storedQueued!.chatMessage.createdAt ?? new Date().toISOString(),
      },
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).messages.at(-1)?.retryPlanMode).toBe(false);

    await makerChatStore.setPlanMode(SESSION_ID, false);
    enqueueMock.mockClear();

    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'error',
        source: 'claude-code',
        data: { sdkError: 'authentication_failed', errorStatus: 401, message: '401 expired' },
      },
    });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1500);
    await flushMicrotasks();

    const retriedQueued = enqueueMock.mock.calls[0]?.[1] as QueuedMessage;
    expect(retriedQueued.text).toBe('edited normal message');
    expect(retriedQueued.createOpts.planMode).toBe(false);
    expect(retriedQueued.chatMessage.retryPlanMode).toBe(false);
  });

  it('retains queued plan mode across queue edits while composer plan toggle is off and through 401 auto-retry', async () => {
    vi.useFakeTimers();
    mocks.sessionGet.mockResolvedValue({
      agentKind: 'cc',
      remoteHostId: 'ssh-host-1',
      sdkSessionId: null,
      fastMode: false,
      planModeEnabled: false,
      contextTokens: 0,
      contextWindow: 0,
      totalCostUsd: 0,
      workingDir: WD,
      model: MODEL,
      effort: EFFORT,
      permissionMode: PERM,
    });
    makerChatStore.setSessionRuntime(SESSION_ID, {
      agentKind: 'claude-code',
      remoteHostId: 'ssh-host-1',
      planModeEnabled: true,
    });

    let storedQueued: QueuedMessage | null = null;
    enqueueMock.mockImplementation(async (sessionId: string, item: QueuedMessage) => {
      storedQueued = item;
      return emptyProjection(sessionId, { pendingQueue: [item] });
    });
    updateContentMock.mockImplementation(
      async (sessionId: string, _clientId: string, next: QueuedMessage) => {
        const merged = updateQueuedMessageContent(storedQueued!, next) as QueuedMessage;
        storedQueued = merged;
        return emptyProjection(sessionId, { pendingQueue: [merged] });
      },
    );

    await makerChatStore.sendMessage(SESSION_ID, 'queued plan message', MODEL, EFFORT, PERM, WD);
    expect(storedQueued).not.toBeNull();
    expect(storedQueued!.createOpts.planMode).toBe(true);
    expect(storedQueued!.chatMessage.retryPlanMode).toBe(true);
    expect(makerChatStore.getSnapshot(SESSION_ID).planModeEnabled).toBe(false);

    const updated = await makerChatStore.updateQueueItemContent(
      SESSION_ID,
      storedQueued!.clientId,
      {
        content: {
          text: 'edited plan message',
          mentions: [],
          hasQuotes: false,
          agentReferences: [],
          pastedTextRanges: [],
          slashCommandRanges: [],
        },
        files: [],
      },
    );
    expect(updated).toBe(true);

    const editPayload = updateContentMock.mock.calls[0]?.[2] as QueuedMessage;
    expect(editPayload.chatMessage.retryPlanMode).toBe(true);
    expect(storedQueued!.createOpts.planMode).toBe(true);
    expect(storedQueued!.chatMessage.retryPlanMode).toBe(true);

    onInputProjection?.(emptyProjection(SESSION_ID, { pendingQueue: [] }));
    onDbMessageCreated?.({
      sessionId: SESSION_ID,
      message: {
        id: 'db-msg-2',
        clientId: storedQueued!.clientId,
        sessionId: SESSION_ID,
        role: 'user',
        content: storedQueued!.text,
        createdAt: storedQueued!.chatMessage.createdAt ?? new Date().toISOString(),
      },
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).messages.at(-1)?.retryPlanMode).toBe(true);

    enqueueMock.mockClear();

    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'error',
        source: 'claude-code',
        data: { sdkError: 'authentication_failed', errorStatus: 401, message: '401 expired' },
      },
    });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1500);
    await flushMicrotasks();

    const retriedQueued = enqueueMock.mock.calls[0]?.[1] as QueuedMessage;
    expect(retriedQueued.text).toBe('edited plan message');
    expect(retriedQueued.createOpts.planMode).toBe(true);
    expect(retriedQueued.chatMessage.retryPlanMode).toBe(true);
  });

  it('stamps retryPlanMode false and preservePlanMode true on synthetic UI triggers while composer plan toggle is armed', async () => {
    makerChatStore.setSessionRuntime(SESSION_ID, {
      agentKind: 'claude-code',
      planModeEnabled: true,
    });

    await makerChatStore.sendUiTrigger(SESSION_ID, '[ui-action] refresh');

    const queued = enqueueMock.mock.calls[0]?.[1] as QueuedMessage;
    expect(queued.createOpts.planMode).toBe(false);
    expect(queued.createOpts.preservePlanMode).toBe(true);
    expect(queued.chatMessage.retryPlanMode).toBe(false);
  });

  it('records the active turn plan mode for an accepted same-turn steer and preserves it on SSH Claude 401 auto-retry', async () => {
    vi.useFakeTimers();
    mocks.sessionGet.mockResolvedValue({
      agentKind: 'cc',
      remoteHostId: 'ssh-host-1',
      sdkSessionId: null,
      fastMode: false,
      planModeEnabled: false,
      contextTokens: 0,
      contextWindow: 0,
      totalCostUsd: 0,
      workingDir: WD,
      model: MODEL,
      effort: EFFORT,
      permissionMode: PERM,
    });
    makerChatStore.setSessionRuntime(SESSION_ID, {
      agentKind: 'claude-code',
      remoteHostId: 'ssh-host-1',
      planModeEnabled: true,
    });

    await makerChatStore.sendMessage(SESSION_ID, 'initial plan turn', MODEL, EFFORT, PERM, WD);
    const initialQueued = enqueueMock.mock.calls[0]?.[1] as QueuedMessage;
    onDbMessageCreated?.({
      sessionId: SESSION_ID,
      message: {
        id: 'db-initial',
        clientId: initialQueued.clientId,
        sessionId: SESSION_ID,
        role: 'user',
        content: 'initial plan turn',
        createdAt: initialQueued.chatMessage.createdAt ?? new Date().toISOString(),
      },
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).planModeEnabled).toBe(false);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages.at(-1)?.retryPlanMode).toBe(true);

    steerMock.mockImplementationOnce(async (_sid: string, steered: QueuedMessage) => {
      onDbMessageCreated?.({
        sessionId: SESSION_ID,
        message: {
          id: 'db-steer',
          clientId: steered.clientId,
          sessionId: SESSION_ID,
          role: 'user',
          content: steered.text,
          createdAt: steered.chatMessage.createdAt ?? new Date().toISOString(),
        },
      });
      return true;
    });

    const steeredAccepted = await makerChatStore.steerMessage(
      SESSION_ID,
      'clarify while planning',
      MODEL,
      EFFORT,
      PERM,
      WD,
    );
    expect(steeredAccepted).toBe(true);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages.at(-1)?.retryPlanMode).toBe(true);

    await makerChatStore.setPlanMode(SESSION_ID, true);
    enqueueMock.mockClear();

    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'error',
        source: 'claude-code',
        data: { sdkError: 'authentication_failed', errorStatus: 401, message: '401 expired' },
      },
    });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1500);
    await flushMicrotasks();

    const retriedQueued = enqueueMock.mock.calls[0]?.[1] as QueuedMessage;
    expect(retriedQueued.text).toBe('clarify while planning');
    expect(retriedQueued.createOpts.planMode).toBe(true);
    expect(retriedQueued.createOpts.preservePlanMode).toBe(true);
    expect(makerChatStore.getSnapshot(SESSION_ID).planModeEnabled).toBe(true);
  });

  it('keeps the requested composer mode when an unaccepted steer falls back to pendingQueue', async () => {
    makerChatStore.setSessionRuntime(SESSION_ID, {
      agentKind: 'claude-code',
      remoteHostId: 'ssh-host-1',
      planModeEnabled: true,
    });

    await makerChatStore.sendMessage(SESSION_ID, 'initial plan turn', MODEL, EFFORT, PERM, WD);
    const initialQueued = enqueueMock.mock.calls[0]?.[1] as QueuedMessage;
    onDbMessageCreated?.({
      sessionId: SESSION_ID,
      message: {
        id: 'db-initial-2',
        clientId: initialQueued.clientId,
        sessionId: SESSION_ID,
        role: 'user',
        content: 'initial plan turn',
        createdAt: initialQueued.chatMessage.createdAt ?? new Date().toISOString(),
      },
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).planModeEnabled).toBe(false);

    let fallbackItem: QueuedMessage | null = null;
    steerMock.mockImplementationOnce(async (_sid: string, item: QueuedMessage) => {
      fallbackItem = item;
      return false;
    });
    getProjectionMock.mockImplementationOnce(async (sid: string) =>
      emptyProjection(sid, { pendingQueue: fallbackItem ? [fallbackItem] : [] }),
    );

    const accepted = await makerChatStore.steerMessage(
      SESSION_ID,
      'fallback normal message',
      MODEL,
      EFFORT,
      PERM,
      WD,
    );
    expect(accepted).toBe(true);
    expect(fallbackItem).not.toBeNull();
    expect(fallbackItem!.createOpts.planMode).toBe(false);
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingQueue[0]?.createOpts.planMode).toBe(false);
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingQueue[0]?.chatMessage.retryPlanMode).toBe(false);
  });

  it('records normal mode for an accepted same-turn steer after plan_review approval in an SSH Claude Plan turn', async () => {
    vi.useFakeTimers();
    mocks.sessionGet.mockResolvedValue({
      agentKind: 'cc',
      remoteHostId: 'ssh-host-1',
      sdkSessionId: null,
      fastMode: false,
      planModeEnabled: false,
      contextTokens: 0,
      contextWindow: 0,
      totalCostUsd: 0,
      workingDir: WD,
      model: MODEL,
      effort: EFFORT,
      permissionMode: PERM,
    });
    makerChatStore.setSessionRuntime(SESSION_ID, {
      agentKind: 'claude-code',
      remoteHostId: 'ssh-host-1',
      planModeEnabled: true,
    });

    await makerChatStore.sendMessage(SESSION_ID, 'initial plan turn', MODEL, EFFORT, PERM, WD);
    const initialQueued = enqueueMock.mock.calls[0]?.[1] as QueuedMessage;
    onDbMessageCreated?.({
      sessionId: SESSION_ID,
      message: {
        id: 'db-initial-approve',
        clientId: initialQueued.clientId,
        sessionId: SESSION_ID,
        role: 'user',
        content: 'initial plan turn',
        createdAt: initialQueued.chatMessage.createdAt ?? new Date().toISOString(),
      },
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).planModeEnabled).toBe(false);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages.at(-1)?.retryPlanMode).toBe(true);

    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'plan_review',
        source: 'claude-code',
        data: { requestId: 'pr-approve-1', plan: '1. edit target file', planFilePath: '/tmp/plan.md' },
      },
    });
    makerChatStore.respondToPlanReview(SESSION_ID, 'pr-approve-1', true);
    await flushMicrotasks();
    expect(
      makerChatStore
        .getSnapshot(SESSION_ID)
        .messages.find((m) => m.role === 'plan_review' && m.planReviewRequestId === 'pr-approve-1')
        ?.planReviewStatus,
    ).toBe('approved');

    steerMock.mockImplementationOnce(async (_sid: string, steered: QueuedMessage) => {
      onDbMessageCreated?.({
        sessionId: SESSION_ID,
        message: {
          id: 'db-steer-after-approve',
          clientId: steered.clientId,
          sessionId: SESSION_ID,
          role: 'user',
          content: steered.text,
          createdAt: steered.chatMessage.createdAt ?? new Date().toISOString(),
        },
      });
      return true;
    });

    const steeredAccepted = await makerChatStore.steerMessage(
      SESSION_ID,
      'adjust during implementation',
      MODEL,
      EFFORT,
      PERM,
      WD,
    );
    expect(steeredAccepted).toBe(true);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages.at(-1)?.retryPlanMode).toBe(false);

    enqueueMock.mockClear();
    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'error',
        source: 'claude-code',
        data: { sdkError: 'authentication_failed', errorStatus: 401, message: '401 expired' },
      },
    });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1500);
    await flushMicrotasks();

    const retriedQueued = enqueueMock.mock.calls[0]?.[1] as QueuedMessage;
    expect(retriedQueued.text).toBe('adjust during implementation');
    expect(retriedQueued.createOpts.planMode).toBe(false);
    expect(retriedQueued.createOpts.preservePlanMode).toBe(true);
  });

  it('preserves steer retryPlanMode across remote annotated-image materialization and 401 auto-retry', async () => {
    vi.useFakeTimers();
    remoteProjectsStore.pinSessionOrigin('mac-mini', REMOTE_SESSION_ID);
    mocks.sessionGet.mockResolvedValue({
      agentKind: 'cc',
      remoteHostId: 'ssh-host-1',
      sdkSessionId: null,
      fastMode: false,
      planModeEnabled: false,
      contextTokens: 0,
      contextWindow: 0,
      totalCostUsd: 0,
      workingDir: WD,
      model: MODEL,
      effort: EFFORT,
      permissionMode: PERM,
    });
    const remoteEnqueues: QueuedMessage[] = [];
    const remoteSteers: QueuedMessage[] = [];
    mocks.remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === 'maker:input:enqueue') {
        remoteEnqueues.push(args[1] as QueuedMessage);
        return emptyProjection(String(args[0]));
      }
      if (channel === 'maker:input:steer') {
        remoteSteers.push(args[1] as QueuedMessage);
        return true;
      }
      if (channel === 'maker:input:getProjection') {
        return emptyProjection(String(args[0]));
      }
      if (channel === 'maker:set-plan-mode' || channel === 'localDb:sessions:touchUserSend') {
        return undefined;
      }
      if (channel === 'localDb:sessions:get') {
        return await mocks.sessionGet(args[0]);
      }
      return undefined;
    });

    makerChatStore.setSessionRuntime(REMOTE_SESSION_ID, {
      agentKind: 'claude-code',
      remoteHostId: 'ssh-host-1',
      planModeEnabled: true,
    });

    await makerChatStore.sendMessage(REMOTE_SESSION_ID, 'initial remote plan turn', MODEL, EFFORT, PERM, WD);
    await flushMicrotasks();
    const initialQueued = remoteEnqueues[0];
    expect(initialQueued).toBeDefined();
    onDbMessageCreated?.({
      sessionId: REMOTE_SESSION_ID,
      message: {
        id: 'db-remote-initial',
        clientId: initialQueued.clientId,
        sessionId: REMOTE_SESSION_ID,
        role: 'user',
        content: 'initial remote plan turn',
        createdAt: initialQueued.chatMessage.createdAt ?? new Date().toISOString(),
      },
    });
    expect(makerChatStore.getSnapshot(REMOTE_SESSION_ID).planModeEnabled).toBe(false);
    expect(makerChatStore.getSnapshot(REMOTE_SESSION_ID).messages.at(-1)?.retryPlanMode).toBe(true);

    const materializeDeferred = Promise.withResolvers<AttachedFile[] | undefined>();
    mocks.materializeAnnotatedAttachments.mockImplementationOnce(() => materializeDeferred.promise);

    const annotatedImage: AttachedFile = {
      ...makeImageFile(),
      annotationStrokes: [{ points: [{ x: 0.1, y: 0.2 }, { x: 0.4, y: 0.5 }] }],
    };
    const accepted = await makerChatStore.steerMessage(
      REMOTE_SESSION_ID,
      'annotated steer while planning',
      MODEL,
      EFFORT,
      PERM,
      WD,
      [annotatedImage],
    );
    expect(accepted).toBe(true);
    expect(makerChatStore.getSnapshot(REMOTE_SESSION_ID).messages.at(-1)?.retryPlanMode).toBe(true);

    materializeDeferred.resolve([
      {
        ...makeImageFile(),
        path: '/tmp/screenshot-burned.png',
        annotationStrokes: undefined,
      },
    ]);
    await flushMicrotasks();

    const materializedRow = makerChatStore.getSnapshot(REMOTE_SESSION_ID).messages.at(-1);
    expect(materializedRow?.content).toContain('annotated steer while planning');
    expect(materializedRow?.retryPlanMode).toBe(true);
    expect(remoteSteers).toHaveLength(1);
    expect(remoteSteers[0]?.createOpts.planMode).toBe(false);

    onDbMessageCreated?.({
      sessionId: REMOTE_SESSION_ID,
      message: {
        id: 'db-remote-steer',
        clientId: remoteSteers[0].clientId,
        sessionId: REMOTE_SESSION_ID,
        role: 'user',
        content: remoteSteers[0].text,
        createdAt: remoteSteers[0].chatMessage.createdAt ?? new Date().toISOString(),
      },
    });
    expect(makerChatStore.getSnapshot(REMOTE_SESSION_ID).messages.at(-1)?.retryPlanMode).toBe(true);

    await makerChatStore.setPlanMode(REMOTE_SESSION_ID, true);
    remoteEnqueues.length = 0;

    onEvent?.({
      sessionId: REMOTE_SESSION_ID,
      event: {
        type: 'error',
        source: 'claude-code',
        data: { sdkError: 'authentication_failed', errorStatus: 401, message: '401 expired' },
      },
    });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1500);
    await flushMicrotasks();

    const retriedQueued = remoteEnqueues[0];
    expect(retriedQueued).toBeDefined();
    expect(retriedQueued.text).toBe('annotated steer while planning');
    expect(retriedQueued.createOpts.planMode).toBe(true);
    expect(retriedQueued.createOpts.preservePlanMode).toBe(true);
    expect(makerChatStore.getSnapshot(REMOTE_SESSION_ID).planModeEnabled).toBe(true);
  });

  it('preserves normal steer retryPlanMode after plan_review approval across remote annotated-image materialization', async () => {
    remoteProjectsStore.pinSessionOrigin('mac-mini', REMOTE_SESSION_ID);
    const remoteEnqueues: QueuedMessage[] = [];
    const remoteSteers: QueuedMessage[] = [];
    mocks.remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === 'maker:input:enqueue') {
        remoteEnqueues.push(args[1] as QueuedMessage);
        return emptyProjection(String(args[0]));
      }
      if (channel === 'maker:input:steer') {
        remoteSteers.push(args[1] as QueuedMessage);
        return true;
      }
      if (channel === 'maker:input:getProjection') {
        return emptyProjection(String(args[0]));
      }
      if (
        channel === 'maker:set-plan-mode' ||
        channel === 'maker:resolve-interaction' ||
        channel === 'localDb:sessions:touchUserSend'
      ) {
        return { accepted: true };
      }
      return undefined;
    });

    makerChatStore.setSessionRuntime(REMOTE_SESSION_ID, {
      agentKind: 'claude-code',
      remoteHostId: 'ssh-host-1',
      planModeEnabled: true,
    });

    await makerChatStore.sendMessage(REMOTE_SESSION_ID, 'initial remote plan turn', MODEL, EFFORT, PERM, WD);
    await flushMicrotasks();
    const initialQueued = remoteEnqueues[0];
    onDbMessageCreated?.({
      sessionId: REMOTE_SESSION_ID,
      message: {
        id: 'db-remote-initial-approve',
        clientId: initialQueued.clientId,
        sessionId: REMOTE_SESSION_ID,
        role: 'user',
        content: 'initial remote plan turn',
        createdAt: initialQueued.chatMessage.createdAt ?? new Date().toISOString(),
      },
    });

    onEvent?.({
      sessionId: REMOTE_SESSION_ID,
      event: {
        type: 'plan_review',
        source: 'claude-code',
        data: { requestId: 'pr-remote-approve-1', plan: '1. apply fix', planFilePath: '/tmp/plan.md' },
      },
    });
    makerChatStore.respondToPlanReview(REMOTE_SESSION_ID, 'pr-remote-approve-1', true);
    await flushMicrotasks();

    await makerChatStore.setPlanMode(REMOTE_SESSION_ID, true);

    const materializeDeferred = Promise.withResolvers<AttachedFile[] | undefined>();
    mocks.materializeAnnotatedAttachments.mockImplementationOnce(() => materializeDeferred.promise);

    const annotatedImage: AttachedFile = {
      ...makeImageFile(),
      annotationStrokes: [{ points: [{ x: 0.2, y: 0.3 }, { x: 0.6, y: 0.7 }] }],
    };
    const accepted = await makerChatStore.steerMessage(
      REMOTE_SESSION_ID,
      'annotated steer after approval',
      MODEL,
      EFFORT,
      PERM,
      WD,
      [annotatedImage],
    );
    expect(accepted).toBe(true);
    expect(makerChatStore.getSnapshot(REMOTE_SESSION_ID).messages.at(-1)?.retryPlanMode).toBe(false);

    materializeDeferred.resolve([
      {
        ...makeImageFile(),
        path: '/tmp/screenshot-burned-2.png',
        annotationStrokes: undefined,
      },
    ]);
    await flushMicrotasks();

    expect(makerChatStore.getSnapshot(REMOTE_SESSION_ID).messages.at(-1)?.retryPlanMode).toBe(false);
    expect(remoteSteers).toHaveLength(1);
    expect(remoteSteers[0]?.createOpts.planMode).toBe(true);

    onDbMessageCreated?.({
      sessionId: REMOTE_SESSION_ID,
      message: {
        id: 'db-remote-steer-approved',
        clientId: remoteSteers[0].clientId,
        sessionId: REMOTE_SESSION_ID,
        role: 'user',
        content: remoteSteers[0].text,
        createdAt: remoteSteers[0].chatMessage.createdAt ?? new Date().toISOString(),
      },
    });
    expect(
      makerChatStore
        .getSnapshot(REMOTE_SESSION_ID)
        .messages.find((m) => m.clientId === remoteSteers[0].clientId)?.retryPlanMode,
    ).toBe(false);
  });

  it('preserves requested plan mode when a direct steer falls back to a new turn while racing the end of a normal turn', async () => {
    vi.useFakeTimers();
    mocks.sessionGet.mockResolvedValue({
      agentKind: 'cc',
      remoteHostId: 'ssh-host-1',
      sdkSessionId: null,
      fastMode: false,
      planModeEnabled: false,
      contextTokens: 0,
      contextWindow: 0,
      totalCostUsd: 0,
      workingDir: WD,
      model: MODEL,
      effort: EFFORT,
      permissionMode: PERM,
    });
    makerChatStore.setSessionRuntime(SESSION_ID, {
      agentKind: 'claude-code',
      remoteHostId: 'ssh-host-1',
      planModeEnabled: false,
    });

    await makerChatStore.sendMessage(SESSION_ID, 'initial normal turn', MODEL, EFFORT, PERM, WD);
    const initialQueued = enqueueMock.mock.calls[0]?.[1] as QueuedMessage;
    onDbMessageCreated?.({
      sessionId: SESSION_ID,
      message: {
        id: 'db-initial-normal',
        clientId: initialQueued.clientId,
        sessionId: SESSION_ID,
        role: 'user',
        content: 'initial normal turn',
        createdAt: initialQueued.chatMessage.createdAt ?? new Date().toISOString(),
      },
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).messages.at(-1)?.retryPlanMode).toBe(false);

    await makerChatStore.setPlanMode(SESSION_ID, true);
    expect(makerChatStore.getSnapshot(SESSION_ID).planModeEnabled).toBe(true);

    steerMock.mockImplementationOnce(async (_sid: string, steered: QueuedMessage) => {
      onInputProjection?.(
        emptyProjection(SESSION_ID, {
          pendingQueue: [steered],
          steeringQueueClientIds: [],
        }),
      );
      onInputProjection?.(
        emptyProjection(SESSION_ID, {
          pendingQueue: [],
          steeringQueueClientIds: [],
          queueSnapshot: {
            host: 'local-host',
            sequence: 2,
            dispatchClientId: steered.clientId,
            dispatchDelivery: 'turn',
          },
        }),
      );
      onDbMessageCreated?.({
        sessionId: SESSION_ID,
        message: {
          id: 'db-fallback-plan-turn',
          clientId: steered.clientId,
          sessionId: SESSION_ID,
          role: 'user',
          content: steered.text,
          createdAt: steered.chatMessage.createdAt ?? new Date().toISOString(),
        },
      });
      return true;
    });

    const accepted = await makerChatStore.steerMessage(
      SESSION_ID,
      'start plan turn on fallback',
      MODEL,
      EFFORT,
      PERM,
      WD,
    );
    expect(accepted).toBe(true);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages.at(-1)?.retryPlanMode).toBe(true);

    enqueueMock.mockClear();
    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'error',
        source: 'claude-code',
        data: { sdkError: 'authentication_failed', errorStatus: 401, message: '401 expired' },
      },
    });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1500);
    await flushMicrotasks();

    const retriedQueued = enqueueMock.mock.calls[0]?.[1] as QueuedMessage;
    expect(retriedQueued.text).toBe('start plan turn on fallback');
    expect(retriedQueued.createOpts.planMode).toBe(true);
    expect(retriedQueued.createOpts.preservePlanMode).toBe(true);
  });

  it('restores requested plan mode when a fallback steer projection arrives after steer resolves', async () => {
    vi.useFakeTimers();
    mocks.sessionGet.mockResolvedValue({
      agentKind: 'cc',
      remoteHostId: 'ssh-host-1',
      sdkSessionId: null,
      fastMode: false,
      planModeEnabled: false,
      contextTokens: 0,
      contextWindow: 0,
      totalCostUsd: 0,
      workingDir: WD,
      model: MODEL,
      effort: EFFORT,
      permissionMode: PERM,
    });
    makerChatStore.setSessionRuntime(SESSION_ID, {
      agentKind: 'claude-code',
      remoteHostId: 'ssh-host-1',
      planModeEnabled: false,
    });

    await makerChatStore.sendMessage(SESSION_ID, 'initial normal turn', MODEL, EFFORT, PERM, WD);
    const initialQueued = enqueueMock.mock.calls[0]?.[1] as QueuedMessage;
    onDbMessageCreated?.({
      sessionId: SESSION_ID,
      message: {
        id: 'db-initial-normal-late',
        clientId: initialQueued.clientId,
        sessionId: SESSION_ID,
        role: 'user',
        content: 'initial normal turn',
        createdAt: initialQueued.chatMessage.createdAt ?? new Date().toISOString(),
      },
    });

    await makerChatStore.setPlanMode(SESSION_ID, true);

    const steeredItems: QueuedMessage[] = [];
    steerMock.mockImplementationOnce(async (_sid: string, steered: QueuedMessage) => {
      steeredItems.push(steered);
      onDbMessageCreated?.({
        sessionId: SESSION_ID,
        message: {
          id: 'db-fallback-plan-turn-late',
          clientId: steered.clientId,
          sessionId: SESSION_ID,
          role: 'user',
          content: steered.text,
          createdAt: steered.chatMessage.createdAt ?? new Date().toISOString(),
        },
      });
      return true;
    });
    getProjectionMock.mockImplementationOnce(async (sid: string) =>
      emptyProjection(sid, {
        pendingQueue: [],
        steeringQueueClientIds: [],
        queueSnapshot: {
          host: 'local-host',
          sequence: 3,
          dispatchClientId: steeredItems[0]?.clientId ?? null,
          dispatchDelivery: 'turn',
        },
      }),
    );

    const accepted = await makerChatStore.steerMessage(
      SESSION_ID,
      'late fallback projection plan turn',
      MODEL,
      EFFORT,
      PERM,
      WD,
    );
    await flushMicrotasks();
    expect(accepted).toBe(true);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages.at(-1)?.retryPlanMode).toBe(true);

    enqueueMock.mockClear();
    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'error',
        source: 'claude-code',
        data: { sdkError: 'authentication_failed', errorStatus: 401, message: '401 expired' },
      },
    });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1500);
    await flushMicrotasks();

    const retriedQueued = enqueueMock.mock.calls[0]?.[1] as QueuedMessage;
    expect(retriedQueued.text).toBe('late fallback projection plan turn');
    expect(retriedQueued.createOpts.planMode).toBe(true);
    expect(retriedQueued.createOpts.preservePlanMode).toBe(true);
  });

  it('preserves queued plan mode when steering a queued item falls back to a new turn', async () => {
    makerChatStore.setSessionRuntime(SESSION_ID, {
      agentKind: 'claude-code',
      remoteHostId: 'ssh-host-1',
      planModeEnabled: false,
    });

    await makerChatStore.sendMessage(SESSION_ID, 'initial normal turn', MODEL, EFFORT, PERM, WD);
    const initialQueued = enqueueMock.mock.calls[0]?.[1] as QueuedMessage;
    onDbMessageCreated?.({
      sessionId: SESSION_ID,
      message: {
        id: 'db-initial-normal-queued',
        clientId: initialQueued.clientId,
        sessionId: SESSION_ID,
        role: 'user',
        content: 'initial normal turn',
        createdAt: initialQueued.chatMessage.createdAt ?? new Date().toISOString(),
      },
    });

    await makerChatStore.setPlanMode(SESSION_ID, true);
    const queuedItems: QueuedMessage[] = [];
    enqueueMock.mockImplementationOnce(async (sid: string, item: QueuedMessage) => {
      queuedItems.push(item);
      return emptyProjection(sid, { pendingQueue: [item] });
    });
    await makerChatStore.sendMessage(SESSION_ID, 'queued plan item', MODEL, EFFORT, PERM, WD);
    const queuedPlanItem = queuedItems[0];
    expect(queuedPlanItem?.createOpts.planMode).toBe(true);

    steerMock.mockImplementationOnce(async (_sid: string, steered: QueuedMessage) => {
      onInputProjection?.(
        emptyProjection(SESSION_ID, {
          pendingQueue: [],
          steeringQueueClientIds: [],
          queueSnapshot: {
            host: 'local-host',
            sequence: 4,
            dispatchClientId: steered.clientId,
            dispatchDelivery: 'turn',
          },
        }),
      );
      onDbMessageCreated?.({
        sessionId: SESSION_ID,
        message: {
          id: 'db-queued-fallback-plan-turn',
          clientId: steered.clientId,
          sessionId: SESSION_ID,
          role: 'user',
          content: steered.text,
          createdAt: steered.chatMessage.createdAt ?? new Date().toISOString(),
        },
      });
      return true;
    });

    const accepted = await makerChatStore.steerQueuedMessage(SESSION_ID, queuedPlanItem.clientId);
    expect(accepted).toBe(true);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages.at(-1)?.retryPlanMode).toBe(true);
  });

  it('keeps owning Plan turn mode when a genuine same-turn steer projects as activeTurn dispatchClientId with delivery steer', async () => {
    vi.useFakeTimers();
    mocks.sessionGet.mockResolvedValue({
      agentKind: 'cc',
      remoteHostId: 'ssh-host-1',
      sdkSessionId: null,
      fastMode: false,
      planModeEnabled: false,
      contextTokens: 0,
      contextWindow: 0,
      totalCostUsd: 0,
      workingDir: WD,
      model: MODEL,
      effort: EFFORT,
      permissionMode: PERM,
    });
    makerChatStore.setSessionRuntime(SESSION_ID, {
      agentKind: 'claude-code',
      remoteHostId: 'ssh-host-1',
      planModeEnabled: true,
    });

    await makerChatStore.sendMessage(SESSION_ID, 'initial plan turn', MODEL, EFFORT, PERM, WD);
    const initialQueued = enqueueMock.mock.calls[0]?.[1] as QueuedMessage;
    onDbMessageCreated?.({
      sessionId: SESSION_ID,
      message: {
        id: 'db-initial-plan-steer-delivery',
        clientId: initialQueued.clientId,
        sessionId: SESSION_ID,
        role: 'user',
        content: 'initial plan turn',
        createdAt: initialQueued.chatMessage.createdAt ?? new Date().toISOString(),
      },
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).planModeEnabled).toBe(false);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages.at(-1)?.retryPlanMode).toBe(true);

    const steeredItems: QueuedMessage[] = [];
    steerMock.mockImplementationOnce(async (_sid: string, steered: QueuedMessage) => {
      steeredItems.push(steered);
      onInputProjection?.(
        emptyProjection(SESSION_ID, {
          pendingQueue: [],
          steeringQueueClientIds: [steered.clientId],
        }),
      );
      onInputProjection?.(
        emptyProjection(SESSION_ID, {
          pendingQueue: [],
          steeringQueueClientIds: [],
          queueSnapshot: {
            host: 'local-host',
            sequence: 2,
            dispatchClientId: steered.clientId,
            dispatchDelivery: 'steer',
          },
        }),
      );
      onDbMessageCreated?.({
        sessionId: SESSION_ID,
        message: {
          id: 'db-genuine-plan-steer',
          clientId: steered.clientId,
          sessionId: SESSION_ID,
          role: 'user',
          content: steered.text,
          createdAt: steered.chatMessage.createdAt ?? new Date().toISOString(),
        },
      });
      return true;
    });

    const accepted = await makerChatStore.steerMessage(
      SESSION_ID,
      'genuine same-turn steer in plan turn',
      MODEL,
      EFFORT,
      PERM,
      WD,
    );
    expect(accepted).toBe(true);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages.at(-1)?.retryPlanMode).toBe(true);

    onInputProjection?.(
      emptyProjection(SESSION_ID, {
        pendingQueue: [],
        steeringQueueClientIds: [],
        queueSnapshot: {
          host: 'local-host',
          sequence: 3,
          dispatchClientId: steeredItems[0].clientId,
        },
      }),
    );
    expect(makerChatStore.getSnapshot(SESSION_ID).messages.at(-1)?.retryPlanMode).toBe(true);

    await makerChatStore.setPlanMode(SESSION_ID, true);
    enqueueMock.mockClear();

    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'error',
        source: 'claude-code',
        data: { sdkError: 'authentication_failed', errorStatus: 401, message: '401 expired' },
      },
    });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1500);
    await flushMicrotasks();

    const retriedQueued = enqueueMock.mock.calls[0]?.[1] as QueuedMessage;
    expect(retriedQueued.text).toBe('genuine same-turn steer in plan turn');
    expect(retriedQueued.createOpts.planMode).toBe(true);
    expect(retriedQueued.createOpts.preservePlanMode).toBe(true);
    expect(makerChatStore.getSnapshot(SESSION_ID).planModeEnabled).toBe(true);
  });

  it('falls back to clearing one-shot plan mode without preservePlanMode when resending a blocked message in an ACP session', async () => {
    mocks.sessionGet.mockResolvedValue({
      agentKind: 'acp',
      remoteHostId: null,
      sdkSessionId: null,
      fastMode: false,
      planModeEnabled: false,
      contextTokens: 0,
      contextWindow: 0,
      totalCostUsd: 0,
      workingDir: WD,
      model: MODEL,
      effort: EFFORT,
      permissionMode: PERM,
    });
    makerChatStore.mirrorSessionFields(SESSION_ID, {
      agentKind: 'acp',
      planModeEnabled: false,
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).agentKind).toBe('acp');

    await makerChatStore.sendMessage(SESSION_ID, 'blocked normal acp', MODEL, EFFORT, PERM, WD);
    const initialQueued = enqueueMock.mock.calls[0]?.[1] as QueuedMessage;
    onUserMessageBlocked?.({
      sessionId: SESSION_ID,
      clientId: initialQueued.clientId,
      ghostId: 'guard',
      ghostName: 'Guard',
      reason: 'Blocked',
      text: 'blocked normal acp',
    });

    await makerChatStore.setPlanMode(SESSION_ID, true);
    enqueueMock.mockClear();

    await makerChatStore.resendBlockedMessage(SESSION_ID, initialQueued.clientId, 'fixed acp normal');
    const resent = enqueueMock.mock.calls[0]?.[1] as QueuedMessage;
    expect(resent.createOpts.preservePlanMode).toBeUndefined();
    expect(makerChatStore.getSnapshot(SESSION_ID).planModeEnabled).toBe(false);
  });

  it('reconciles restored remote Plan steer back to Plan mode when Host falls back to a new turn after plan_review approval', async () => {
    vi.useFakeTimers();
    remoteProjectsStore.pinSessionOrigin('mac-mini', REMOTE_SESSION_ID);
    const remoteEnqueues: QueuedMessage[] = [];
    const remoteSteers: QueuedMessage[] = [];
    mocks.sessionGet.mockResolvedValue({
      agentKind: 'cc',
      remoteHostId: 'ssh-host-1',
      sdkSessionId: null,
      fastMode: false,
      planModeEnabled: false,
      contextTokens: 0,
      contextWindow: 0,
      totalCostUsd: 0,
      workingDir: WD,
      model: MODEL,
      effort: EFFORT,
      permissionMode: PERM,
    });
    mocks.remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === 'maker:input:enqueue') {
        remoteEnqueues.push(args[1] as QueuedMessage);
        return emptyProjection(String(args[0]));
      }
      if (channel === 'maker:input:steer') {
        remoteSteers.push(args[1] as QueuedMessage);
        return true;
      }
      if (channel === 'maker:input:getProjection') {
        return emptyProjection(String(args[0]));
      }
      if (channel === 'maker:resolve-interaction') {
        return { accepted: true };
      }
      if (channel === 'maker:set-plan-mode' || channel === 'localDb:sessions:touchUserSend') {
        return undefined;
      }
      if (channel === 'localDb:sessions:get') {
        return await mocks.sessionGet(args[0]);
      }
      return undefined;
    });

    makerChatStore.setSessionRuntime(REMOTE_SESSION_ID, {
      agentKind: 'claude-code',
      remoteHostId: 'ssh-host-1',
      planModeEnabled: true,
    });

    await makerChatStore.sendMessage(REMOTE_SESSION_ID, 'initial plan turn', MODEL, EFFORT, PERM, WD);
    await flushMicrotasks();
    const initialQueued = remoteEnqueues[0];
    onDbMessageCreated?.({
      sessionId: REMOTE_SESSION_ID,
      message: {
        id: 'db-restored-fallback-initial',
        clientId: initialQueued.clientId,
        sessionId: REMOTE_SESSION_ID,
        role: 'user',
        content: 'initial plan turn',
        createdAt: initialQueued.chatMessage.createdAt ?? new Date().toISOString(),
      },
    });
    onEvent?.({
      sessionId: REMOTE_SESSION_ID,
      event: {
        type: 'plan_review',
        source: 'claude-code',
        data: { requestId: 'pr-approve-restored', plan: '1. edit target file', planFilePath: '/tmp/plan.md' },
      },
    });
    makerChatStore.respondToPlanReview(REMOTE_SESSION_ID, 'pr-approve-restored', true);
    await flushMicrotasks();
    expect(
      makerChatStore
        .getSnapshot(REMOTE_SESSION_ID)
        .messages.find((m) => m.role === 'plan_review' && m.planReviewRequestId === 'pr-approve-restored')
        ?.planReviewStatus,
    ).toBe('approved');

    const restoredClientId = 'restored-remote-plan-steer-1';
    const restoredCreatedAt = new Date(Date.now() + 1000).toISOString();
    const restoredRecord: DesktopRemoteOutboxMessageRecord = {
      kind: 'message',
      id: `message:${restoredClientId}`,
      deviceId: 'mac-mini',
      sessionId: REMOTE_SESSION_ID,
      clientId: restoredClientId,
      createdAt: 1000,
      updatedAt: 1000,
      localSeq: 1,
      deliveryMode: 'steer',
      state: 'queued',
      queued: {
        clientId: restoredClientId,
        content: 'restored plan steer falling back to new turn',
        createdAt: restoredCreatedAt,
        model: MODEL,
        effort: EFFORT,
        workingDir: WD,
        permissionModeAtSend: PERM,
        planModeAtSend: true,
      },
    };

    makerChatStore.rehydratePersistedRemoteOptimisticSend(restoredRecord);
    await flushMicrotasks();
    expect(remoteSteers).toHaveLength(1);
    expect(remoteSteers[0]?.createOpts.planMode).toBe(true);

    onInputProjection?.(
      emptyProjection(REMOTE_SESSION_ID, {
        pendingQueue: [],
        steeringQueueClientIds: [],
        queueSnapshot: {
          host: 'mac-mini',
          sequence: 2,
          dispatchClientId: restoredClientId,
          dispatchDelivery: 'turn',
        },
      }),
    );
    onDbMessageCreated?.({
      sessionId: REMOTE_SESSION_ID,
      message: {
        id: 'db-restored-plan-steer-turn',
        clientId: restoredClientId,
        sessionId: REMOTE_SESSION_ID,
        role: 'user',
        content: 'restored plan steer falling back to new turn',
        createdAt: restoredCreatedAt,
      },
    });

    const restoredRow = makerChatStore.getSnapshot(REMOTE_SESSION_ID).messages.at(-1);
    expect(restoredRow?.clientId).toBe(restoredClientId);
    expect(restoredRow?.retryPlanMode).toBe(true);

    await makerChatStore.setPlanMode(REMOTE_SESSION_ID, true);
    remoteEnqueues.length = 0;

    onEvent?.({
      sessionId: REMOTE_SESSION_ID,
      event: {
        type: 'error',
        source: 'claude-code',
        data: { sdkError: 'authentication_failed', errorStatus: 401, message: '401 expired' },
      },
    });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1500);
    await flushMicrotasks();

    const retriedQueued = remoteEnqueues[0];
    expect(retriedQueued?.text).toBe('restored plan steer falling back to new turn');
    expect(retriedQueued?.createOpts.planMode).toBe(true);
    expect(retriedQueued?.createOpts.preservePlanMode).toBe(true);
    expect(makerChatStore.getSnapshot(REMOTE_SESSION_ID).planModeEnabled).toBe(true);
  });

  it('reconciles restored remote normal steer back to normal mode when Host falls back to a new turn after a Plan turn', async () => {
    vi.useFakeTimers();
    remoteProjectsStore.pinSessionOrigin('mac-mini', REMOTE_SESSION_ID);
    const remoteEnqueues: QueuedMessage[] = [];
    const remoteSteers: QueuedMessage[] = [];
    mocks.sessionGet.mockResolvedValue({
      agentKind: 'cc',
      remoteHostId: 'ssh-host-1',
      sdkSessionId: null,
      fastMode: false,
      planModeEnabled: false,
      contextTokens: 0,
      contextWindow: 0,
      totalCostUsd: 0,
      workingDir: WD,
      model: MODEL,
      effort: EFFORT,
      permissionMode: PERM,
    });
    mocks.remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === 'maker:input:enqueue') {
        remoteEnqueues.push(args[1] as QueuedMessage);
        return emptyProjection(String(args[0]));
      }
      if (channel === 'maker:input:steer') {
        remoteSteers.push(args[1] as QueuedMessage);
        return true;
      }
      if (channel === 'maker:input:getProjection') {
        return emptyProjection(String(args[0]));
      }
      if (channel === 'maker:set-plan-mode' || channel === 'localDb:sessions:touchUserSend') {
        return undefined;
      }
      if (channel === 'localDb:sessions:get') {
        return await mocks.sessionGet(args[0]);
      }
      return undefined;
    });

    makerChatStore.setSessionRuntime(REMOTE_SESSION_ID, {
      agentKind: 'claude-code',
      remoteHostId: 'ssh-host-1',
      planModeEnabled: true,
    });

    await makerChatStore.sendMessage(REMOTE_SESSION_ID, 'initial plan turn', MODEL, EFFORT, PERM, WD);
    await flushMicrotasks();
    const initialQueued = remoteEnqueues[0];
    onDbMessageCreated?.({
      sessionId: REMOTE_SESSION_ID,
      message: {
        id: 'db-restored-normal-fallback-initial',
        clientId: initialQueued.clientId,
        sessionId: REMOTE_SESSION_ID,
        role: 'user',
        content: 'initial plan turn',
        createdAt: initialQueued.chatMessage.createdAt ?? new Date().toISOString(),
      },
    });

    const restoredClientId = 'restored-remote-normal-steer-1';
    const restoredCreatedAt = new Date(Date.now() + 1000).toISOString();
    const restoredRecord: DesktopRemoteOutboxMessageRecord = {
      kind: 'message',
      id: `message:${restoredClientId}`,
      deviceId: 'mac-mini',
      sessionId: REMOTE_SESSION_ID,
      clientId: restoredClientId,
      createdAt: 1000,
      updatedAt: 1000,
      localSeq: 1,
      deliveryMode: 'steer',
      state: 'queued',
      queued: {
        clientId: restoredClientId,
        content: 'restored normal steer falling back to new turn',
        createdAt: restoredCreatedAt,
        model: MODEL,
        effort: EFFORT,
        workingDir: WD,
        permissionModeAtSend: PERM,
        planModeAtSend: false,
      },
    };

    makerChatStore.rehydratePersistedRemoteOptimisticSend(restoredRecord);
    await flushMicrotasks();
    expect(remoteSteers).toHaveLength(1);
    expect(remoteSteers[0]?.createOpts.planMode).toBe(false);

    onInputProjection?.(
      emptyProjection(REMOTE_SESSION_ID, {
        pendingQueue: [],
        steeringQueueClientIds: [],
        queueSnapshot: {
          host: 'mac-mini',
          sequence: 2,
          dispatchClientId: restoredClientId,
          dispatchDelivery: 'turn',
        },
      }),
    );
    onDbMessageCreated?.({
      sessionId: REMOTE_SESSION_ID,
      message: {
        id: 'db-restored-normal-steer-turn',
        clientId: restoredClientId,
        sessionId: REMOTE_SESSION_ID,
        role: 'user',
        content: 'restored normal steer falling back to new turn',
        createdAt: restoredCreatedAt,
      },
    });

    const restoredRow = makerChatStore.getSnapshot(REMOTE_SESSION_ID).messages.at(-1);
    expect(restoredRow?.clientId).toBe(restoredClientId);
    expect(restoredRow?.retryPlanMode).toBe(false);

    await makerChatStore.setPlanMode(REMOTE_SESSION_ID, true);
    remoteEnqueues.length = 0;

    onEvent?.({
      sessionId: REMOTE_SESSION_ID,
      event: {
        type: 'error',
        source: 'claude-code',
        data: { sdkError: 'authentication_failed', errorStatus: 401, message: '401 expired' },
      },
    });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1500);
    await flushMicrotasks();

    const retriedQueued = remoteEnqueues[0];
    expect(retriedQueued?.text).toBe('restored normal steer falling back to new turn');
    expect(retriedQueued?.createOpts.planMode).toBe(false);
    expect(retriedQueued?.createOpts.preservePlanMode).toBe(true);
    expect(makerChatStore.getSnapshot(REMOTE_SESSION_ID).planModeEnabled).toBe(true);
  });

  it('preserves owning Plan turn mode on settling row when steering a queued normal message confirms same-turn delivery', async () => {
    vi.useFakeTimers();
    remoteProjectsStore.pinSessionOrigin('mac-mini', REMOTE_SESSION_ID);
    const remoteEnqueues: QueuedMessage[] = [];
    const remoteSteers: QueuedMessage[] = [];
    let queuedNormalItem: QueuedMessage | undefined;
    mocks.sessionGet.mockResolvedValue({
      agentKind: 'cc',
      remoteHostId: 'ssh-host-1',
      sdkSessionId: null,
      fastMode: false,
      planModeEnabled: false,
      contextTokens: 0,
      contextWindow: 0,
      totalCostUsd: 0,
      workingDir: WD,
      model: MODEL,
      effort: EFFORT,
      permissionMode: PERM,
    });
    mocks.remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === 'maker:input:enqueue') {
        const queued = args[1] as QueuedMessage;
        remoteEnqueues.push(queued);
        if (queued.text === 'queued normal message steered into plan') {
          queuedNormalItem = queued;
          return emptyProjection(String(args[0]), {
            pendingQueue: [queued],
            turnInProgress: true,
          });
        }
        return emptyProjection(String(args[0]), { turnInProgress: true });
      }
      if (channel === 'maker:input:steer') {
        remoteSteers.push(args[1] as QueuedMessage);
        return true;
      }
      if (channel === 'maker:input:getProjection') {
        return emptyProjection(String(args[0]), {
          pendingQueue: queuedNormalItem ? [queuedNormalItem] : [],
          turnInProgress: true,
        });
      }
      if (channel === 'maker:set-plan-mode' || channel === 'localDb:sessions:touchUserSend') {
        return undefined;
      }
      if (channel === 'localDb:sessions:get') {
        return await mocks.sessionGet(args[0]);
      }
      return undefined;
    });

    makerChatStore.setSessionRuntime(REMOTE_SESSION_ID, {
      agentKind: 'claude-code',
      remoteHostId: 'ssh-host-1',
      planModeEnabled: true,
    });

    await makerChatStore.sendMessage(REMOTE_SESSION_ID, 'initial plan turn', MODEL, EFFORT, PERM, WD);
    await flushMicrotasks();
    const initialQueued = remoteEnqueues[0];
    onDbMessageCreated?.({
      sessionId: REMOTE_SESSION_ID,
      message: {
        id: 'db-settling-plan-initial',
        clientId: initialQueued.clientId,
        sessionId: REMOTE_SESSION_ID,
        role: 'user',
        content: 'initial plan turn',
        createdAt: initialQueued.chatMessage.createdAt ?? new Date().toISOString(),
      },
    });
    expect(makerChatStore.getSnapshot(REMOTE_SESSION_ID).planModeEnabled).toBe(false);

    await makerChatStore.sendMessage(
      REMOTE_SESSION_ID,
      'queued normal message steered into plan',
      MODEL,
      EFFORT,
      PERM,
      WD,
    );
    await flushMicrotasks();
    expect(queuedNormalItem).toBeDefined();
    expect(queuedNormalItem?.createOpts.planMode).toBe(false);
    expect(
      makerChatStore
        .getSnapshot(REMOTE_SESSION_ID)
        .pendingQueue.some((item) => item.clientId === queuedNormalItem!.clientId),
    ).toBe(true);
    expect(
      makerChatStore
        .getSnapshot(REMOTE_SESSION_ID)
        .messages.some((message) => message.clientId === queuedNormalItem!.clientId),
    ).toBe(false);

    const accepted = await makerChatStore.steerQueuedMessage(
      REMOTE_SESSION_ID,
      queuedNormalItem!.clientId,
    );
    expect(accepted).toBe(true);
    expect(remoteSteers).toHaveLength(1);

    onInputProjection?.(
      emptyProjection(REMOTE_SESSION_ID, {
        pendingQueue: [],
        steeringQueueClientIds: [],
        turnInProgress: true,
        queueSnapshot: {
          host: 'mac-mini',
          sequence: 5,
          dispatchClientId: queuedNormalItem!.clientId,
          dispatchDelivery: 'steer',
        },
      }),
    );

    const settlingRow = makerChatStore
      .getSnapshot(REMOTE_SESSION_ID)
      .messages.find((message) => message.clientId === queuedNormalItem!.clientId);
    expect(settlingRow).toBeDefined();
    expect(settlingRow?.isPendingPersist).toBe(true);
    expect(settlingRow?.retryPlanMode).toBe(true);

    onDbMessageCreated?.({
      sessionId: REMOTE_SESSION_ID,
      message: {
        id: 'db-settling-normal-steered-into-plan',
        clientId: queuedNormalItem!.clientId,
        sessionId: REMOTE_SESSION_ID,
        role: 'user',
        content: 'queued normal message steered into plan',
        createdAt: queuedNormalItem!.chatMessage.createdAt ?? new Date().toISOString(),
      },
    });
    expect(makerChatStore.getSnapshot(REMOTE_SESSION_ID).messages.at(-1)?.retryPlanMode).toBe(true);

    await makerChatStore.setPlanMode(REMOTE_SESSION_ID, true);
    remoteEnqueues.length = 0;

    onEvent?.({
      sessionId: REMOTE_SESSION_ID,
      event: {
        type: 'error',
        source: 'claude-code',
        data: { sdkError: 'authentication_failed', errorStatus: 401, message: '401 expired' },
      },
    });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1500);
    await flushMicrotasks();

    const retriedQueued = remoteEnqueues[0];
    expect(retriedQueued?.text).toBe('queued normal message steered into plan');
    expect(retriedQueued?.createOpts.planMode).toBe(true);
    expect(retriedQueued?.createOpts.preservePlanMode).toBe(true);
    expect(makerChatStore.getSnapshot(REMOTE_SESSION_ID).planModeEnabled).toBe(true);
  });

  it('keeps owning normal turn mode on settling row when steering a queued Plan message into a normal turn', async () => {
    vi.useFakeTimers();
    remoteProjectsStore.pinSessionOrigin('mac-mini', REMOTE_SESSION_ID);
    const remoteEnqueues: QueuedMessage[] = [];
    let queuedPlanItem: QueuedMessage | undefined;
    mocks.sessionGet.mockResolvedValue({
      agentKind: 'cc',
      remoteHostId: 'ssh-host-1',
      sdkSessionId: null,
      fastMode: false,
      planModeEnabled: false,
      contextTokens: 0,
      contextWindow: 0,
      totalCostUsd: 0,
      workingDir: WD,
      model: MODEL,
      effort: EFFORT,
      permissionMode: PERM,
    });
    mocks.remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === 'maker:input:enqueue') {
        const queued = args[1] as QueuedMessage;
        remoteEnqueues.push(queued);
        if (queued.text === 'queued plan message steered into normal') {
          queuedPlanItem = queued;
          return emptyProjection(String(args[0]), {
            pendingQueue: [queued],
            turnInProgress: true,
          });
        }
        return emptyProjection(String(args[0]), { turnInProgress: true });
      }
      if (channel === 'maker:input:steer') {
        return true;
      }
      if (channel === 'maker:input:getProjection') {
        return emptyProjection(String(args[0]), {
          pendingQueue: queuedPlanItem ? [queuedPlanItem] : [],
          turnInProgress: true,
        });
      }
      if (channel === 'maker:set-plan-mode' || channel === 'localDb:sessions:touchUserSend') {
        return undefined;
      }
      if (channel === 'localDb:sessions:get') {
        return await mocks.sessionGet(args[0]);
      }
      return undefined;
    });

    makerChatStore.setSessionRuntime(REMOTE_SESSION_ID, {
      agentKind: 'claude-code',
      remoteHostId: 'ssh-host-1',
      planModeEnabled: false,
    });

    await makerChatStore.sendMessage(REMOTE_SESSION_ID, 'initial normal turn', MODEL, EFFORT, PERM, WD);
    await flushMicrotasks();
    const initialQueued = remoteEnqueues[0];
    onDbMessageCreated?.({
      sessionId: REMOTE_SESSION_ID,
      message: {
        id: 'db-settling-normal-initial',
        clientId: initialQueued.clientId,
        sessionId: REMOTE_SESSION_ID,
        role: 'user',
        content: 'initial normal turn',
        createdAt: initialQueued.chatMessage.createdAt ?? new Date().toISOString(),
      },
    });

    await makerChatStore.setPlanMode(REMOTE_SESSION_ID, true);
    await makerChatStore.sendMessage(
      REMOTE_SESSION_ID,
      'queued plan message steered into normal',
      MODEL,
      EFFORT,
      PERM,
      WD,
    );
    await flushMicrotasks();
    expect(queuedPlanItem).toBeDefined();
    expect(queuedPlanItem?.createOpts.planMode).toBe(true);

    const accepted = await makerChatStore.steerQueuedMessage(
      REMOTE_SESSION_ID,
      queuedPlanItem!.clientId,
    );
    expect(accepted).toBe(true);

    onInputProjection?.(
      emptyProjection(REMOTE_SESSION_ID, {
        pendingQueue: [],
        steeringQueueClientIds: [],
        turnInProgress: true,
        queueSnapshot: {
          host: 'mac-mini',
          sequence: 5,
          dispatchClientId: queuedPlanItem!.clientId,
          dispatchDelivery: 'steer',
        },
      }),
    );

    const settlingRow = makerChatStore
      .getSnapshot(REMOTE_SESSION_ID)
      .messages.find((message) => message.clientId === queuedPlanItem!.clientId);
    expect(settlingRow).toBeDefined();
    expect(settlingRow?.isPendingPersist).toBe(true);
    expect(settlingRow?.retryPlanMode).toBe(false);

    onDbMessageCreated?.({
      sessionId: REMOTE_SESSION_ID,
      message: {
        id: 'db-settling-plan-steered-into-normal',
        clientId: queuedPlanItem!.clientId,
        sessionId: REMOTE_SESSION_ID,
        role: 'user',
        content: 'queued plan message steered into normal',
        createdAt: queuedPlanItem!.chatMessage.createdAt ?? new Date().toISOString(),
      },
    });
    expect(makerChatStore.getSnapshot(REMOTE_SESSION_ID).messages.at(-1)?.retryPlanMode).toBe(false);

    await makerChatStore.setPlanMode(REMOTE_SESSION_ID, true);
    remoteEnqueues.length = 0;

    onEvent?.({
      sessionId: REMOTE_SESSION_ID,
      event: {
        type: 'error',
        source: 'claude-code',
        data: { sdkError: 'authentication_failed', errorStatus: 401, message: '401 expired' },
      },
    });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1500);
    await flushMicrotasks();

    const retriedQueued = remoteEnqueues[0];
    expect(retriedQueued?.text).toBe('queued plan message steered into normal');
    expect(retriedQueued?.createOpts.planMode).toBe(false);
    expect(retriedQueued?.createOpts.preservePlanMode).toBe(true);
    expect(makerChatStore.getSnapshot(REMOTE_SESSION_ID).planModeEnabled).toBe(true);
  });
});
