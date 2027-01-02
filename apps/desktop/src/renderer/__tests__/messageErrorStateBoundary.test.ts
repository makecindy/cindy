import { TURN_OUTCOME_UNKNOWN_MESSAGE, TURN_OUTCOME_UNKNOWN_REASON } from '@cindy/maker-shared/error-redaction';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACP_ACTION_REQUIRED_REASON } from '@cindy/maker-shared/error-redaction';

const dismissErrorMock = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({}));

vi.mock('@/lib/messageService', () => ({
  list: vi.fn(async () => []),
  aroundClientId: vi.fn(async () => []),
  create: vi.fn(async () => ({}) as unknown),
  updateContent: vi.fn(async () => ({}) as unknown),
  dismissError: (...args: unknown[]) => dismissErrorMock(...args),
}));

vi.mock('@/lib/sessionService', () => ({
  get: vi.fn(async () => ({
    agentKind: 'claude-code',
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

import {
  __testing as dataOwnerTesting,
  setDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { makerChatStore } from '@/lib/makerChatStore';

const SESSION_ID = 'message-error-state-boundary';

let onEvent: ((data: unknown) => void) | undefined;
let onInputProjection: ((data: unknown) => void) | undefined;
let onMessageCreated: ((data: unknown) => void) | undefined;
let onErrorPersisted: ((data: unknown) => void) | undefined;

const enqueueMock = vi.fn();
const steerMock = vi.fn();
const compactMock = vi.fn();
const clearErrorMock = vi.fn();
const clearSessionMock = vi.fn();
const persistTurnErrorDeferredMock = vi.fn<(...args: unknown[]) => Promise<string | undefined>>(
  async () => undefined,
);
const listActiveMock = vi.fn();

function emptyProjection(sessionId = SESSION_ID, overrides: Record<string, unknown> = {}) {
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
    ...overrides,
  };
}

function installElectronBridge(): void {
  onEvent = undefined;
  onInputProjection = undefined;
  onMessageCreated = undefined;
  onErrorPersisted = undefined;
  enqueueMock.mockReset().mockResolvedValue(emptyProjection());
  steerMock.mockReset().mockResolvedValue(true);
  compactMock.mockReset().mockResolvedValue(emptyProjection());
  clearErrorMock.mockReset().mockResolvedValue(emptyProjection());
  clearSessionMock.mockReset().mockResolvedValue(emptyProjection());
  persistTurnErrorDeferredMock.mockReset().mockResolvedValue(undefined);
  listActiveMock.mockReset().mockResolvedValue([]);
  dismissErrorMock.mockReset().mockResolvedValue({});

  const w = globalThis as unknown as { window: Record<string, unknown> };
  w.window = {
    electronAPI: {
      maker: {
        input: {
          getProjection: vi.fn(async (sessionId: string) => emptyProjection(sessionId)),
          enqueue: (...args: unknown[]) => enqueueMock(...args),
          steer: (...args: unknown[]) => steerMock(...args),
          compact: (...args: unknown[]) => compactMock(...args),
          clearError: (...args: unknown[]) => clearErrorMock(...args),
          clearSession: (...args: unknown[]) => clearSessionMock(...args),
          persistTurnErrorDeferred: (...args: unknown[]) => persistTurnErrorDeferredMock(...args),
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
        resolveInteraction: vi.fn(async () => {}),
        abortSession: vi.fn(async () => {}),
        closeSession: vi.fn(async () => {}),
        listActive: (...args: unknown[]) => listActiveMock(...args),
      },
      localDb: {
        messages: {
          onCreated: (cb: (data: unknown) => void) => {
            onMessageCreated = cb;
            return vi.fn();
          },
          onErrorPersisted: (cb: (data: unknown) => void) => {
            onErrorPersisted = cb;
            return vi.fn();
          },
          dismissError: (...args: unknown[]) => dismissErrorMock(...args),
        },
      },
    },
  };
}

function seedRichTerminalError(
  persistId = 'persisted-err-1',
  projectionOverrides: Record<string, unknown> = {},
): void {
  onEvent?.({
    sessionId: SESSION_ID,
    persistId,
    event: {
      type: 'error',
      source: 'codex',
      data: {
        message: 'Plugin requires setup',
        reason: ACP_ACTION_REQUIRED_REASON,
        actionRequired: {
          action: 'open-plugin-settings',
          userMessages: { en: 'Open plugin settings to finish sign-in' },
        },
        toolLoop: { kind: 'consecutive', count: 5 },
        outputLimit: { outputTokens: 8192, reasoningTokens: 4096 },
        isTerminal: true,
      },
    },
  });
  onInputProjection?.(
    emptyProjection(SESSION_ID, {
      error: 'Plugin requires setup',
      errorReason: ACP_ACTION_REQUIRED_REASON,
      actionRequired: {
        action: 'open-plugin-settings',
        userMessages: { en: 'Open plugin settings to finish sign-in' },
      },
      toolLoop: { kind: 'consecutive', count: 5 },
      outputLimit: { outputTokens: 8192, reasoningTokens: 4096 },
      errorPersistId: persistId,
      usageLimitWait: { resumeAt: Date.now() + 60_000 },
      networkRecoveryWait: { expiresAt: Date.now() + 30_000, reason: 'offline' },
      ...projectionOverrides,
    }),
  );
}

describe('desktop message error state boundaries', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dataOwnerTesting.reset();
    installElectronBridge();
    makerChatStore.__teardownGlobalListeners();
    makerChatStore.purgeSession(SESSION_ID);
    makerChatStore.initGlobalListeners();
  });

  afterEach(() => {
    makerChatStore.__teardownGlobalListeners();
    makerChatStore.purgeSession(SESSION_ID);
    dataOwnerTesting.reset();
  });

  it.each([
    [
      'sendMessage',
      () => {
        enqueueMock.mockRejectedValueOnce(new Error('IPC send failed'));
        return makerChatStore.sendMessage(
          SESSION_ID,
          'hello',
          'claude-sonnet-4-5',
          'medium',
          'default',
          '/tmp/work',
        );
      },
      'IPC send failed',
      {},
    ],
    [
      'steerMessage',
      () => {
        steerMock.mockRejectedValueOnce(new Error('IPC steer failed'));
        return makerChatStore.steerMessage(
          SESSION_ID,
          'steer',
          'claude-sonnet-4-5',
          'medium',
          'default',
          '/tmp/work',
        );
      },
      'IPC steer failed',
      {},
    ],
    [
      'compactSession',
      () => {
        compactMock.mockRejectedValueOnce(new Error('IPC compact failed'));
        return makerChatStore.compactSession(
          SESSION_ID,
          'claude-sonnet-4-5',
          'medium',
          'default',
          '/tmp/work',
        );
      },
      'IPC compact failed',
      {},
    ],
    [
      'steerQueuedMessage',
      () => {
        steerMock.mockRejectedValueOnce(new Error('IPC steerQueued failed'));
        return makerChatStore.steerQueuedMessage(SESSION_ID, 'queued-1');
      },
      'IPC steerQueued failed',
      {
        pendingQueue: [
          {
            clientId: 'queued-1',
            text: 'queued follow-up',
            chatMessage: {
              clientId: 'queued-1',
              role: 'user',
              content: 'queued follow-up',
              isStreaming: false,
            },
            createOpts: {
              workingDir: '/tmp/work',
              model: 'claude-sonnet-4-5',
              effort: 'medium',
              permissionMode: 'default',
            },
          },
        ],
      },
    ],
  ])(
    'clears stale persisted error identity and structured metadata when %s fails with a client IPC error',
    async (_label, trigger, expectedMessage, projectionOverrides) => {
      seedRichTerminalError('persisted-err-1', projectionOverrides);
      expect(makerChatStore.getSnapshot(SESSION_ID)).toMatchObject({
        error: 'Plugin requires setup',
        errorPersistId: 'persisted-err-1',
        errorReason: ACP_ACTION_REQUIRED_REASON,
        actionRequired: {
          action: 'open-plugin-settings',
          userMessages: { en: 'Open plugin settings to finish sign-in' },
        },
        toolLoop: { kind: 'consecutive', count: 5 },
        outputLimit: { outputTokens: 8192, reasoningTokens: 4096 },
      });

      const ok = await trigger();
      expect(ok).toBe(false);

      const snapshot = makerChatStore.getSnapshot(SESSION_ID);
      expect(snapshot.error).toBe(expectedMessage);
      expect(snapshot.errorPersistId).toBeNull();
      expect(snapshot.errorReason).toBeNull();
      expect(snapshot.actionRequired).toBeUndefined();
      expect(snapshot.reconnectHandoff).toBeUndefined();
      expect(snapshot.toolLoop).toBeNull();
      expect(snapshot.outputLimit).toBeNull();
      expect(snapshot.usageLimitWait).toBeNull();
      expect(snapshot.networkRecoveryWait).toBeNull();

      await makerChatStore.clearError(SESSION_ID);
      expect(dismissErrorMock).not.toHaveBeenCalled();
    },
  );

  it('does not carry over errorPersistId when a distinct terminal stream error arrives without persistId', async () => {
    onEvent?.({
      sessionId: SESSION_ID,
      persistId: 'persisted-err-first',
      event: {
        type: 'error',
        source: 'codex',
        data: { message: 'First failure', isTerminal: true },
      },
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).errorPersistId).toBe('persisted-err-first');

    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'error',
        source: 'codex',
        data: { message: 'Second unrelated failure', isTerminal: true },
      },
    });

    const snapshot = makerChatStore.getSnapshot(SESSION_ID);
    expect(snapshot.error).toBe('Second unrelated failure');
    expect(snapshot.errorPersistId).toBeNull();

    await makerChatStore.clearError(SESSION_ID);
    expect(dismissErrorMock).not.toHaveBeenCalled();

    onEvent?.({
      sessionId: SESSION_ID,
      persistId: 'persisted-err-same',
      event: {
        type: 'error',
        source: 'codex',
        data: { message: 'Repeated failure', isTerminal: true },
      },
    });
    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'error',
        source: 'codex',
        data: { message: 'Repeated failure', isTerminal: true },
      },
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).errorPersistId).toBe('persisted-err-same');
  });

  it('clears structured error metadata when leaveView clears a persisted live error', () => {
    makerChatStore.enterView(SESSION_ID);
    seedRichTerminalError('persisted-err-leave');
    onErrorPersisted?.({ sessionId: SESSION_ID, persistId: 'persisted-err-leave' });
    makerChatStore.leaveView(SESSION_ID);

    expect(makerChatStore.getSnapshot(SESSION_ID)).toMatchObject({
      error: null,
      errorReason: null,
      actionRequired: undefined,
      reconnectHandoff: undefined,
      toolLoop: null,
      outputLimit: null,
      errorPersistId: null,
    });
  });

  it('clears actionRequired on clearError even when input.clearError IPC fails', async () => {
    seedRichTerminalError('persisted-err-clear');
    clearErrorMock.mockRejectedValueOnce(new Error('ipc offline'));
    await makerChatStore.clearError(SESSION_ID);

    expect(makerChatStore.getSnapshot(SESSION_ID)).toMatchObject({
      error: null,
      errorReason: null,
      actionRequired: undefined,
      toolLoop: null,
      outputLimit: null,
      errorPersistId: null,
    });
  });

  it('clears recoverable errorReason and usageLimitRecovery when done succeeds', () => {
    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'error',
        source: 'claude-code',
        data: {
          message: 'Rate limit exceeded (resets in 5m)',
          reason: 'usage_limit',
          sdkError: 'rate_limit',
          errorStatus: 429,
          isTerminal: false,
        },
      },
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).recoverableError).toBeTruthy();
    expect(makerChatStore.getSnapshot(SESSION_ID).errorReason).toBe('usage_limit');

    onEvent?.({
      sessionId: SESSION_ID,
      event: { type: 'done', source: 'claude-code', data: {} },
    });

    expect(makerChatStore.getSnapshot(SESSION_ID)).toMatchObject({
      error: null,
      recoverableError: null,
      errorReason: null,
      usageLimitRecovery: null,
    });
  });

  it('clears errorPersistId and actionRequired when syncActiveTurnsFromMain recovers a running turn', async () => {
    seedRichTerminalError('persisted-err-sync');
    listActiveMock.mockResolvedValueOnce([
      { sessionId: SESSION_ID, agentKind: 'claude-code', isTurnRunning: true },
    ]);
    makerChatStore.syncActiveTurnsFromMain();
    await Promise.resolve();
    await Promise.resolve();

    expect(makerChatStore.getSnapshot(SESSION_ID)).toMatchObject({
      error: null,
      errorPersistId: null,
      errorReason: null,
      actionRequired: undefined,
    });
  });

  it('does not resurrect a running turn when a live status event completes while listActive is in flight', async () => {
    let resolveListActive!: (value: unknown) => void;
    listActiveMock.mockImplementationOnce(
      () => new Promise((resolve) => { resolveListActive = resolve; }),
    );
    makerChatStore.syncActiveTurnsFromMain();
    onEvent?.({
      sessionId: SESSION_ID,
      event: { type: 'status', data: { status: 'Idle', isRunning: false } },
    });
    resolveListActive([
      { sessionId: SESSION_ID, agentKind: 'claude-code', isTurnRunning: true },
    ]);
    await Promise.resolve();
    await Promise.resolve();

    expect(makerChatStore.getSnapshot(SESSION_ID).isStreaming).toBe(false);
    expect(makerChatStore.getSnapshot(SESSION_ID).agentStatus.isRunning).toBe(false);
  });

  it('drops stale syncActiveTurnsFromMain results after data owner generation changes', async () => {
    let resolveListActive!: (value: unknown) => void;
    listActiveMock.mockImplementationOnce(
      () => new Promise((resolve) => { resolveListActive = resolve; }),
    );
    makerChatStore.syncActiveTurnsFromMain();
    setDataOwnerGeneration('other-owner', 99);
    resolveListActive([
      { sessionId: SESSION_ID, agentKind: 'claude-code', isTurnRunning: true },
    ]);
    await Promise.resolve();
    await Promise.resolve();

    expect(makerChatStore.getSnapshot(SESSION_ID).isStreaming).toBe(false);
    expect(makerChatStore.getSnapshot(SESSION_ID).agentStatus.isRunning).toBe(false);
  });

  it('preserves non-terminal retry diagnostics when syncActiveTurnsFromMain refreshes an already-running turn', async () => {
    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'error',
        source: 'claude-code',
        data: {
          message: 'Rate limit exceeded (resets in 5m)',
          reason: 'usage_limit',
          sdkError: 'rate_limit',
          errorStatus: 429,
          isTerminal: false,
        },
      },
    });
    const before = makerChatStore.getSnapshot(SESSION_ID);
    expect(before.isStreaming).toBe(true);
    expect(before.agentStatus.isRunning).toBe(true);
    expect(before.recoverableError).toBeTruthy();
    expect(before.errorReason).toBe('usage_limit');
    expect(before.usageLimitRecovery).not.toBeNull();

    listActiveMock.mockResolvedValueOnce([
      { sessionId: SESSION_ID, agentKind: 'claude-code', isTurnRunning: true },
    ]);
    makerChatStore.syncActiveTurnsFromMain();
    await Promise.resolve();
    await Promise.resolve();

    expect(makerChatStore.getSnapshot(SESSION_ID)).toMatchObject({
      agentKind: 'claude-code',
      isStreaming: true,
      recoverableError: before.recoverableError,
      errorReason: 'usage_limit',
      usageLimitRecovery: before.usageLimitRecovery,
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).agentStatus.isRunning).toBe(true);
  });

  it('clears persisted error markers, actionRequired, and recovery waits on clearSession fallback', async () => {
    seedRichTerminalError('persisted-err-reset');
    await makerChatStore.clearError(SESSION_ID);
    expect(makerChatStore.getSnapshot(SESSION_ID).disposedErrorPersistId).toBe('persisted-err-reset');
    seedRichTerminalError('persisted-err-reset-2', {
      recovery: { kind: 'queue-head', clientId: 'q-1', reason: 'error' },
      usageLimitWait: { resumeAt: Date.now() + 60_000 },
      networkRecoveryWait: { expiresAt: Date.now() + 30_000 },
      credentialSwitchWait: { startedAt: Date.now(), reason: 'quota' },
    });
    clearSessionMock.mockRejectedValueOnce(new Error('offline clear fallback'));
    await makerChatStore.clearSession(SESSION_ID);

    expect(makerChatStore.getSnapshot(SESSION_ID)).toMatchObject({
      error: null,
      errorReason: null,
      actionRequired: undefined,
      errorPersistId: null,
      disposedErrorPersistId: null,
      inputRecovery: null,
      usageLimitWait: null,
      networkRecoveryWait: null,
      credentialSwitchWait: null,
    });
  });

  it('does not roll back optimistic error-tail dismissal across session purge/reopen', async () => {
    setDataOwnerGeneration('acct-a', 1);
    onMessageCreated?.({
      sessionId: SESSION_ID,
      message: {
        id: 'db-err-1',
        sessionId: SESSION_ID,
        clientId: 'err-tail-1',
        role: 'error',
        content: { message: 'Transient upstream error' },
        createdAt: new Date().toISOString(),
      },
    });

    let rejectFirstDismiss!: (err: Error) => void;
    dismissErrorMock.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectFirstDismiss = reject;
        }),
    );

    const pendingDismiss = makerChatStore.dismissErrorTailMessage(SESSION_ID, 'err-tail-1');
    expect(makerChatStore.getSnapshot(SESSION_ID).messages[0]?.errorDismissed).toBe(true);

    makerChatStore.purgeSession(SESSION_ID);
    onMessageCreated?.({
      sessionId: SESSION_ID,
      message: {
        id: 'db-err-1-reopened',
        sessionId: SESSION_ID,
        clientId: 'err-tail-1',
        role: 'error',
        content: { message: 'Transient upstream error', dismissed: true },
        createdAt: new Date().toISOString(),
      },
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).messages[0]?.errorDismissed).toBe(true);

    rejectFirstDismiss(new Error('old dismiss failed'));
    expect(await pendingDismiss).toBe(false);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages[0]?.errorDismissed).toBe(true);
  });

  it('does not roll back disposedErrorPersistId across account data-owner switch', async () => {
    setDataOwnerGeneration('acct-a', 1);
    let rejectOwnerDismiss!: (err: Error) => void;
    dismissErrorMock.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectOwnerDismiss = reject;
        }),
    );
    onEvent?.({
      sessionId: SESSION_ID,
      persistId: 'err-tail-2',
      event: {
        type: 'error',
        source: 'codex',
        data: { message: 'Owner A failure', isTerminal: true },
      },
    });
    const pendingOwnerClear = makerChatStore.clearError(SESSION_ID);
    expect(makerChatStore.getSnapshot(SESSION_ID).disposedErrorPersistId).toBe('err-tail-2');

    setDataOwnerGeneration('acct-b', 2);
    rejectOwnerDismiss(new Error('acct-a db closed'));
    expect(await pendingOwnerClear).toBe(false);
    expect(makerChatStore.getSnapshot(SESSION_ID).disposedErrorPersistId).toBe('err-tail-2');
  });

  it('still rolls back optimistic error-tail dismissal on failure within the same session incarnation and owner', async () => {
    setDataOwnerGeneration('acct-a', 1);
    onMessageCreated?.({
      sessionId: SESSION_ID,
      message: {
        id: 'db-err-same',
        sessionId: SESSION_ID,
        clientId: 'err-tail-same',
        role: 'error',
        content: { message: 'Failure to keep' },
        createdAt: new Date().toISOString(),
      },
    });
    onEvent?.({
      sessionId: SESSION_ID,
      persistId: 'err-tail-same',
      event: {
        type: 'error',
        source: 'codex',
        data: { message: 'Failure to keep', isTerminal: true },
      },
    });
    dismissErrorMock.mockRejectedValueOnce(new Error('sqlite busy'));

    expect(await makerChatStore.clearError(SESSION_ID)).toBe(false);
    expect(makerChatStore.getSnapshot(SESSION_ID).disposedErrorPersistId).toBeNull();
    expect(makerChatStore.getSnapshot(SESSION_ID).messages[0]?.errorDismissed).toBe(false);
  });

  it('preserves stale deferred error tombstones across clearSession so delayed persistence does not hijack or clear a new error', async () => {
    let resolveDeferredPersist: ((id: string | undefined) => void) | undefined;
    persistTurnErrorDeferredMock.mockImplementationOnce(
      () =>
        new Promise<string | undefined>((resolve) => {
          resolveDeferredPersist = resolve;
        }),
    );

    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'error',
        source: 'claude-code',
        data: {
          isTerminal: true,
          reason: 'gateway-proxy-token-invalid',
          message: 'LiteLLM_VerificationTokenTable invalid proxy token',
        },
      },
    });
    expect(persistTurnErrorDeferredMock).toHaveBeenCalledOnce();

    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'error',
        source: 'claude-code',
        data: { isTerminal: true, message: 'Interim pre-clear error' },
      },
    });
    resolveDeferredPersist?.('err-stale-before-clear');
    await Promise.resolve();
    await Promise.resolve();

    await makerChatStore.clearSession(SESSION_ID);

    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'error',
        source: 'claude-code',
        data: { isTerminal: true, message: 'Post-clear live error' },
      },
    });
    expect(makerChatStore.getSnapshot(SESSION_ID)).toMatchObject({
      error: 'Post-clear live error',
      errorPersistId: null,
    });

    onErrorPersisted?.({ sessionId: SESSION_ID, persistId: 'err-stale-before-clear' });

    expect(makerChatStore.getSnapshot(SESSION_ID)).toMatchObject({
      error: 'Post-clear live error',
      errorPersistId: null,
    });
  });

  it('tombstones pre-clear bound errorPersistId across clearSession so delayed persistence does not bind or clear a post-clear error on leave', async () => {
    seedRichTerminalError('err-bound-before-clear');
    expect(makerChatStore.getSnapshot(SESSION_ID).errorPersistId).toBe('err-bound-before-clear');

    await makerChatStore.clearSession(SESSION_ID);

    const leave = makerChatStore.enterView(SESSION_ID);
    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'error',
        source: 'claude-code',
        data: { isTerminal: true, message: 'Fresh error after clear' },
      },
    });
    expect(makerChatStore.getSnapshot(SESSION_ID)).toMatchObject({
      error: 'Fresh error after clear',
      errorPersistId: null,
    });

    onErrorPersisted?.({ sessionId: SESSION_ID, persistId: 'err-bound-before-clear' });
    expect(makerChatStore.getSnapshot(SESSION_ID)).toMatchObject({
      error: 'Fresh error after clear',
      errorPersistId: null,
    });

    leave();
    expect(makerChatStore.getSnapshot(SESSION_ID)).toMatchObject({
      error: 'Fresh error after clear',
      errorPersistId: null,
    });
  });

  it.each([
    { reason: 'provider-error', message: 'ordinary failure', retryText: 'original request' },
    { reason: TURN_OUTCOME_UNKNOWN_REASON, message: TURN_OUTCOME_UNKNOWN_MESSAGE, retryText: null },
  ])('lets a late $reason event keep the earlier retry text only when retrying is safe', ({ reason, message, retryText }) => {
    onInputProjection?.(emptyProjection(SESSION_ID, { error: 'earlier failure', errorRetryText: 'original request' }));
    expect(makerChatStore.getSnapshot(SESSION_ID).errorRetryText).toBe('original request');
    onEvent?.({
      sessionId: SESSION_ID,
      persistId: 'persisted-late-failure',
      event: { type: 'error', source: 'codex', data: { isTerminal: true, reason, message } },
    });
    expect(makerChatStore.getSnapshot(SESSION_ID)).toMatchObject({ error: message, errorReason: reason, errorRetryText: retryText });
  });

  it('preserves sanitized acp-policy-refusal message verbatim without retry or usage-limit recovery state', () => {
    const refusalMessage = 'Policy declined guest turn: quota and rate limit words stay verbatim.';
    onEvent?.({
      sessionId: SESSION_ID,
      persistId: 'persisted-policy-refusal',
      event: {
        type: 'error',
        source: 'acp',
        data: {
          isTerminal: true,
          reason: 'acp-policy-refusal',
          message: refusalMessage,
        },
      },
    });
    expect(makerChatStore.getSnapshot(SESSION_ID)).toMatchObject({
      error: refusalMessage,
      errorReason: 'acp-policy-refusal',
      errorRetryText: null,
      usageLimitRecovery: null,
    });

    onInputProjection?.(
      emptyProjection(SESSION_ID, {
        error: refusalMessage,
        errorReason: 'acp-policy-refusal',
        errorRetryText: 'should not be retryable',
        errorCanContinue: true,
      }),
    );
    expect(makerChatStore.getSnapshot(SESSION_ID)).toMatchObject({
      error: refusalMessage,
      errorReason: 'acp-policy-refusal',
      errorRetryText: null,
      errorCanContinue: false,
      usageLimitRecovery: null,
    });
  });
});
