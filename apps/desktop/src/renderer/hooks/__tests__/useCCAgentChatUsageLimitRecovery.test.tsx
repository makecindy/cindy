// @vitest-environment jsdom

import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { createElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const translateMock = vi.fn((key: string, values?: Record<string, unknown>) =>
  values?.resetAt ? `${key}:${String(values.resetAt)}` : key,
);

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: translateMock,
      i18n: { resolvedLanguage: 'en', language: 'en', exists: () => false },
    }),
  };
});

vi.mock('@/hooks/useProviders', () => ({
  useProviders: () => ({ providers: [], refetch: vi.fn() }),
}));

vi.mock('@/hooks/useCodexAuth', () => ({
  useCodexAuth: () => ({
    state: { kind: 'connected' },
    reconnectCredentialScope: null,
    recoveryCheck: 'idle',
    refresh: vi.fn(),
    triggerLogin: vi.fn(),
  }),
}));

vi.mock('@/hooks/useCodexRuntimeRoute', () => ({
  useCodexRuntimeRoute: () => ({ authInjection: null }),
}));

vi.mock('@/hooks/useCodexRateLimits', () => ({
  useCodexRateLimits: () => ({ snapshot: null, refresh: vi.fn() }),
}));

vi.mock('@/hooks/useCodexRateLimitReset', () => ({
  useCodexRateLimitReset: () => ({ canReset: false, canRetry: false, busy: false, reset: vi.fn() }),
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(async () => false) }),
}));

vi.mock('@/hooks/useCodexSessionExpiredPrompt', () => ({
  useCodexSessionExpiredPrompt: () => vi.fn(),
}));

import { ErrorBanner } from '@/components/chat/ErrorBanner';
import { useCCAgentChat } from '@/hooks/useCCAgentChat';
import { cancelRemoteOptimisticSendsForDataOwnerBoundary, makerChatStore } from '@/lib/makerChatStore';
import type { AgentInputProjection } from '../../../shared/agentInputQueue';

const NOW_ISO = '2026-12-22T10:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);
const RESET_MS = NOW_MS + 60 * 60 * 1000;
const SESSION_A = 'usage-limit-recovery-a';
const SESSION_B = 'usage-limit-recovery-b';

type MakerEventCallback = (payload: {
  sessionId: string;
  event: Record<string, unknown>;
}) => void;

function makeElectronApiStub(onRegister: (cb: MakerEventCallback) => void) {
  return {
    maker: {
      onEvent: (cb: MakerEventCallback) => {
        onRegister(cb);
        return () => undefined;
      },
      onInputProjection: () => () => undefined,
      input: {
        getProjection: vi.fn(async (sessionId: string) => ({
          sessionId,
          pendingQueue: [],
          steeringQueueClientIds: [],
          queuePaused: false,
          queueExpanded: false,
          queueInteractionLocks: [],
          queueEditLocks: [],
          queueAbortPending: false,
          error: null,
          errorRetryText: null,
          credentialSwitchWait: null,
        })),
        clearError: vi.fn(async (sessionId: string) => ({
          projection: {
            sessionId,
            pendingQueue: [],
            steeringQueueClientIds: [],
            queuePaused: false,
            queueExpanded: false,
            queueInteractionLocks: [],
            queueEditLocks: [],
            queueAbortPending: false,
            error: null,
            errorRetryText: null,
            credentialSwitchWait: null,
          },
        })),
      },
      onStatusChanged: () => () => undefined,
      onInteractionRequest: () => () => undefined,
      onInteractionDismissed: () => () => undefined,
      getPendingInteractions: vi.fn(async () => []),
      persistTurnErrorDeferred: vi.fn(async () => undefined),
    },
    localDb: {
      sessions: {
        get: vi.fn(async () => ({
          id: SESSION_A,
          agentKind: 'acp',
          remoteHostId: null,
          providerId: null,
          contextTokens: 0,
          contextWindow: 0,
        })),
      },
      messages: {
        list: vi.fn(async () => []),
        listPage: vi.fn(async () => ({ messages: [], hasMore: false })),
      },
      onMessagesDeleted: () => () => undefined,
      onSessionErrorPersisted: () => () => undefined,
    },
    deviceLink: {
      onStatusChanged: () => () => undefined,
      onPresenceChanged: () => () => undefined,
    },
  };
}

describe('useCCAgentChat recoverable limit notice across mounts and projections', () => {
  let emit: MakerEventCallback;
  let push: (projection: AgentInputProjection) => void;
  let reads: { sessionId: string; resolve: (projection: AgentInputProjection) => void }[];

  const options = { chatRealtime: true, streamTextToShell: false };
  const projection = (sessionId: string, extra: Partial<AgentInputProjection> = {}): AgentInputProjection => ({
    sessionId,
    turnInProgress: true,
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
    ...extra,
  });
  const limit = (extra: Record<string, unknown> = {}) => ({
    message: 'Too many requests, slow down.',
    reason: 'acp-usage-limit',
    errorStatus: 429,
    usageResetAt: RESET_MS,
    isTerminal: false,
    willRetry: true,
    retryAttempt: 1,
    maxRetries: 3,
    ...extra,
  });
  const fire = (
    type: string,
    data: Record<string, unknown>,
    seq: number | null = 1,
    sessionId = SESSION_A,
    source: 'acp' | 'pi' = 'acp',
  ) => act(() => emit({
    sessionId,
    event: { type, source, data, ...(seq === null ? {} : { hostTurn: { runtime: 'fixture-rt', seq } }) },
  }));
  const mount = (sessionId = SESSION_A) =>
    renderHook(({ id }) => useCCAgentChat(id, undefined, options), { initialProps: { id: sessionId } });
  const settle = async (value: AgentInputProjection) => {
    const matched = reads.filter((read) => read.sessionId === value.sessionId);
    expect(matched).not.toHaveLength(0);
    reads = reads.filter((read) => read.sessionId !== value.sessionId);
    await act(async () => {
      matched.forEach((read) => read.resolve(value));
      await vi.advanceTimersByTimeAsync(0);
    });
  };
  const banner = (chat: ReturnType<typeof useCCAgentChat>) => createElement(MemoryRouter, null,
    createElement(ErrorBanner, {
      error: chat.error!,
      errorReason: chat.errorReason,
      isRecoverable: chat.errorIsRecoverable,
      usageLimitRecovery: chat.usageLimitRecovery,
      agentKind: 'acp',
      onRetry: vi.fn(),
    }));

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW_ISO));
    reads = [];
    const api = makeElectronApiStub((cb) => { emit = cb; });
    Object.assign(api.maker.input, {
      getProjection: vi.fn((sessionId: string) => new Promise<AgentInputProjection>((resolve) => {
        reads.push({ sessionId, resolve });
      })),
    });
    Object.assign(api.maker, {
      onInputProjection: (cb: typeof push) => {
        push = cb;
        return () => undefined;
      },
    });
    (window as unknown as { electronAPI?: unknown }).electronAPI = api;
    makerChatStore.initGlobalListeners();
  });

  afterEach(() => {
    cleanup();
    makerChatStore.purgeSession(SESSION_A);
    makerChatStore.purgeSession(SESSION_B);
    makerChatStore.__teardownGlobalListeners();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each(['status', 'text'])('drops the previous turn reset time on a newer turn %s event', (type) => {
    const { result } = mount();
    fire('error', limit());
    fire(type, type === 'status' ? { status: 'Thinking', isRunning: true } : { text: 'next' }, 2);
    act(() => { vi.advanceTimersByTime(1000); });
    expect(result.current.usageLimitRecovery).toBeNull();
    act(() => push(projection(SESSION_A)));
    expect(result.current.usageLimitRecovery).toBeNull();
  });

  it('lets a projected error replace the reset time and an empty projection clear that error', () => {
    const { result } = mount();
    fire('error', limit());
    act(() => push(projection(SESSION_A, { error: 'HTTP 404 new failure' })));
    expect(result.current.error).toBe('HTTP 404 new failure');
    expect(result.current.usageLimitRecovery).toBeNull();
    act(() => push(projection(SESSION_A)));
    expect(result.current.error).toBeNull();
    expect(result.current.usageLimitRecovery).toBeNull();
  });

  describe('a settled failure while a self-started turn is rate limited', () => {
    const settled = (extra: Partial<AgentInputProjection> = {}) => projection(SESSION_A, {
      error: 'HTTP 404 model_not_found',
      errorRetryText: 'original message',
      errorCanContinue: true,
      tailRecovery: { id: 'settled-failure', action: 'retry', targetClientId: 'original' },
      ...extra,
    });
    const retrying = 'SDK API request failed: rate_limit (HTTP 429)';
    const rateLimited = (attempt = 2) => fire('error', {
      message: retrying, sdkError: 'rate_limit', errorStatus: 429,
      isTerminal: false, willRetry: true, retryAttempt: attempt, maxRetries: 10,
    });
    const start = () => {
      const view = mount();
      fire('error', { message: 'HTTP 404 model_not_found', errorStatus: 404, isTerminal: true });
      act(() => push(settled({ turnInProgress: false })));
      fire('done', {});
      expectSettled(view.result.current);
      fire('status', { status: 'Thinking', isRunning: true, providerInitiatedTurn: true });
      return view;
    };
    const expectRetrying = (chat: ReturnType<typeof useCCAgentChat>, attempt = 2) => {
      expect(chat.error).toContain(retrying);
      expect(chat.error).toContain(`${attempt}/10`);
      expect(chat.errorIsRecoverable).toBe(true);
      expect(chat.errorRetryText).toBeNull();
    };
    const expectSettled = (chat: ReturnType<typeof useCCAgentChat>) => {
      expect(chat.error).toBe('HTTP 404 model_not_found');
      expect(chat.errorIsRecoverable).toBe(false);
      expect(chat.errorRetryText).toBe('original message');
    };

    it('keeps the retry notice through repeated snapshots and restores the failure with its retry afterwards', () => {
      const { result } = start();
      rateLimited();
      act(() => push(settled({ queueExpanded: true })));
      expect(result.current.queueExpanded).toBe(true);
      expectRetrying(result.current);
      rateLimited(3);
      act(() => push(settled()));
      expect(result.current.queueExpanded).toBe(false);
      expectRetrying(result.current, 3);
      act(() => push(settled({ turnInProgress: false })));
      fire('done', {});
      expectSettled(result.current);
    });

    it('restores the failure when a retrying turn is cancelled before its idle snapshot arrives', () => {
      const { result } = start();
      rateLimited();
      act(() => push(settled({ errorReason: 'fixture-reason', toolLoop: { kind: 'consecutive', count: 5 }, errorPersistId: 'failure-row' })));
      expectRetrying(result.current);
      fire('done', { cancelled: true });
      expectSettled(result.current);
      expect(result.current.errorReason).toBe('fixture-reason');
      expect(makerChatStore.getSnapshot(SESSION_A)).toMatchObject({
        toolLoop: { kind: 'consecutive', count: 5 }, errorPersistId: 'failure-row', errorCanContinue: true, usageLimitRecovery: null,
      });
    });

    it.each<[string, () => void, string | null]>([
      ['the failure was cleared', () => act(() => push(projection(SESSION_A))), null],
      ['the turn failed with another error', () => fire('error', { message: 'HTTP 500 new failure', errorStatus: 500, isTerminal: true }), 'HTTP 500 new failure'],
    ])('does not bring back the hidden failure once %s', (_label, change, error) => {
      const { result } = start();
      rateLimited();
      act(() => push(settled()));
      change();
      fire('done', { cancelled: true });
      expect(result.current.error).toBe(error);
      rateLimited();
      fire('done', { cancelled: true });
      expect(result.current.error).toBeNull();
    });

    it('shows retry progress in the banner while the settled failure is hidden', () => {
      const { result } = start();
      rateLimited();
      act(() => push(settled()));
      render(banner(result.current));
      expect(screen.getByText('chat.errorBanner.rateLimitRetrying')).toBeTruthy();
      expect(translateMock).toHaveBeenCalledWith('chat.errorBanner.rateLimitRetrying', { attempt: 2, maxAttempts: 10 });
      expect(screen.queryByText('chat.errorBanner.replyFailed')).toBeNull();
    });

    it('shows the active retry despite a compatibility quota type and clears it when the turn succeeds', () => {
      const { result, unmount } = start();
      fire('error', {
        message: '{"error":{"code":"rate_limit_exceeded","type":"insufficient_quota"}}',
        sdkError: 'rate_limit', errorStatus: 429, isTerminal: false, willRetry: true, retryAttempt: 2, maxRetries: 10,
      });
      act(() => push(settled()));
      render(banner(result.current));
      expect(screen.getByText('chat.errorBanner.rateLimitRetrying')).toBeTruthy();
      expect(translateMock).toHaveBeenCalledWith('chat.errorBanner.rateLimitRetrying', { attempt: 2, maxAttempts: 10 });
      expect(screen.queryByText('providerError.QUOTA_EXCEEDED')).toBeNull();
      fire('text', { text: 'answer', isFinal: true });
      expect(result.current.errorIsRecoverable).toBe(false);
      unmount();
    });

    it('exposes the trusted retry reset time and keeps it through queue snapshots', () => {
      const { result } = start();
      fire('error', {
        message: retrying, sdkError: 'rate_limit', errorStatus: 429, usageResetAt: RESET_MS,
        isTerminal: false, willRetry: true, retryAttempt: 2, maxRetries: 10,
      });
      expect(result.current.usageLimitRecovery).toEqual({ resetAtMs: RESET_MS });
      expect(result.current.errorIsRecoverable).toBe(true);
      act(() => push(settled()));
      expect(result.current.usageLimitRecovery).toEqual({ resetAtMs: RESET_MS });
      render(banner(result.current));
      expect(screen.getByText(/^chat\.errorBanner\.rateLimitRetryingWithReset:/)).toBeTruthy();
      expect(translateMock).toHaveBeenCalledWith('chat.errorBanner.rateLimitRetryingWithReset', {
        attempt: 2, maxAttempts: 10, resetAt: expect.any(String),
      });
    });

    it('parses a Chinese retry clock time into the banner reset time', () => {
      const { result } = start();
      fire('error', {
        message: '请求过于频繁，18:58 前不再请求（Asia/Shanghai）',
        errorStatus: 429, isTerminal: false, willRetry: true, retryAttempt: 2, maxRetries: 10,
      });
      expect(result.current.errorIsRecoverable).toBe(true);
      expect(result.current.usageLimitRecovery).toEqual({
        resetAtMs: Date.parse('2026-12-22T10:58:00.000Z'),
      });
      render(banner(result.current));
      expect(screen.getByText(/^chat\.errorBanner\.rateLimitRetryingWithReset:/)).toBeTruthy();
      expect(translateMock).toHaveBeenCalledWith('chat.errorBanner.rateLimitRetryingWithReset', {
        attempt: 2, maxAttempts: 10, resetAt: expect.any(String),
      });
    });

    it('shows Pi retry progress without a reset time when the provider omits its time zone', () => {
      const { result } = start();
      fire('error', {
        message: 'HTTP 429: 请求过于频繁，18:58 前不再请求',
        errorStatus: 429, isTerminal: false, willRetry: true, retryAttempt: 2, maxRetries: 10,
      }, 1, SESSION_A, 'pi');
      expect(result.current.usageLimitRecovery).toEqual({ resetAtMs: null });
      render(banner(result.current));
      expect(screen.getByText('chat.errorBanner.rateLimitRetrying')).toBeTruthy();
      expect(screen.queryByText(/^chat\.errorBanner\.rateLimitRetryingWithReset:/)).toBeNull();
    });

    it('clears the retry reset time after the turn succeeds', () => {
      const { result } = start();
      fire('error', {
        message: retrying, sdkError: 'rate_limit', errorStatus: 429, usageResetAt: RESET_MS,
        isTerminal: false, willRetry: true, retryAttempt: 2, maxRetries: 10,
      });
      expect(result.current.usageLimitRecovery).toEqual({ resetAtMs: RESET_MS });
      fire('text', { text: 'answer', isFinal: true });
      fire('status', { status: 'Done', isRunning: false });
      fire('done', {});
      expect(result.current.error).toBeNull();
      expect(result.current.usageLimitRecovery).toBeNull();
    });

    it('shows the last failure, reset time and recovery actions after retries are exhausted', () => {
      const { result } = start();
      const finalError = '请求过于频繁，18:58 前不再请求（Asia/Shanghai）';
      fire('error', { message: finalError, errorStatus: 429, isTerminal: true, usageResetAt: RESET_MS });
      expect(result.current.error).toContain(finalError);
      expect(result.current.errorIsRecoverable).toBe(false);
      expect(result.current.usageLimitRecovery).toEqual({ resetAtMs: RESET_MS });
      render(createElement(MemoryRouter, null, createElement(ErrorBanner, {
        error: result.current.error!,
        errorReason: result.current.errorReason,
        isRecoverable: result.current.errorIsRecoverable,
        usageLimitRecovery: result.current.usageLimitRecovery,
        retryText: 'original message',
        onRetry: vi.fn(),
        modelGroupSwitch: { label: 'Switch model', onSwitch: vi.fn(async () => true) },
        agentKind: 'pi',
      })));
      expect(screen.getByText(/^chat\.errorBanner\.usageLimitReachedWithReset:/)).toBeTruthy();
      expect(screen.getByTitle('chat.errorBanner.retryTitle')).toBeTruthy();
      expect(screen.getByText('Switch model')).toBeTruthy();
    });

    it('repeats a busy notice for a queued message while the turn is retrying', () => {
      const { result } = start();
      const busy = settled({
        error: 'Cannot compact while the session is busy',
        recovery: { kind: 'queue-head', clientId: 'original' },
        tailRecovery: { id: 'busy', action: 'retry', targetClientId: 'original' },
      });
      act(() => push(busy));
      rateLimited();
      expectRetrying(result.current);
      act(() => push(busy));
      expect(result.current.error).toBe('Cannot compact while the session is busy');
      expect(result.current.errorRetryText).toBe('original message');
    });

    it('does not carry details of the settled failure into the retry notice', () => {
      const { result } = start();
      rateLimited();
      act(() => push(settled({
        toolLoop: { kind: 'consecutive', count: 5 },
        outputLimit: { outputTokens: 1024 },
      })));
      expectRetrying(result.current);
      expect(makerChatStore.getSnapshot(SESSION_A)).toMatchObject({ toolLoop: null, outputLimit: null, errorCanContinue: false });
    });

    it('keeps the retry notice after switching tasks and reading the snapshot again', async () => {
      const { result, rerender, unmount } = start();
      rateLimited();
      rerender({ id: SESSION_B });
      expect(result.current.error).toBeNull();
      act(() => push(projection(SESSION_B, {
        error: 'HTTP 404 model_not_found', errorRetryText: 'other task',
        tailRecovery: { id: 'settled-failure', action: 'retry' },
      })));
      expect(result.current.error).toBe('HTTP 404 model_not_found');
      expect(result.current.errorRetryText).toBe('other task');
      unmount();
      reads = [];
      const again = mount();
      expectRetrying(again.result.current);
      await settle(settled());
      expectRetrying(again.result.current);
    });

    it.each<[string, Partial<AgentInputProjection>]>([
      ['the turn has ended', { turnInProgress: false }],
      ['turn progress is unknown', { turnInProgress: undefined }],
      ['a queued message is waiting to be retried', { recovery: { kind: 'queue-head', clientId: 'original' } }],
      ['a usage limit wait is scheduled', { usageLimitWait: { resumeAt: RESET_MS } }],
      ['a network recovery wait is scheduled', { networkRecoveryWait: { expiresAt: RESET_MS, reason: 'network' } }],
      ['automatic resume took over', { autoResumePending: { error: 'other failure' } as AgentInputProjection['autoResumePending'] }],
      ['a credential switch is pending', { credentialSwitchWait: { blockedBySessionIds: [] } }],
    ])('shows the settled failure and its retry when %s', (_label, extra) => {
      const { result } = start();
      rateLimited();
      act(() => push(settled(extra)));
      expectSettled(result.current);
    });

    it('leaves snapshots from a node host unchanged', () => {
      Object.assign((window as unknown as { electronAPI: object }).electronAPI, { hostClientMode: true });
      const { result } = start();
      rateLimited();
      act(() => push(settled()));
      expectSettled(result.current);
    });

    it('keeps showing the settled failure when the running turn is not retrying', () => {
      const { result } = start();
      act(() => push(settled({ queueExpanded: true })));
      expectSettled(result.current);
    });

    it.each<[string, { errorReason?: string; isRecoverable?: boolean }]>([
      ['another reason is given', { errorReason: 'fixture-other-reason' }],
      ['the failure is final', { isRecoverable: false }],
    ])('does not show retry progress in the banner when %s', (_label, override) => {
      const { result } = start();
      rateLimited();
      render(banner({ ...result.current, errorIsRecoverable: override.isRecoverable ?? true, errorReason: override.errorReason ?? result.current.errorReason }));
      expect(screen.queryByText('chat.errorBanner.rateLimitRetrying')).toBeNull();
    });

    it.each([
      { message: 'Could not check this action automatically' },
      { message: 'Side request failed', errorStatus: 500, willRetry: false },
      { message: 'Side service is overloaded' },
      { message: 'Overloaded', errorStatus: 529, willRetry: false },
      { message: 'Server error (auto-retry 1/3)', errorStatus: 500 },
      { message: 'Side request failed (rate-limit-retry 2/10)' },
      { message: 'Could not stop the task', reason: 'permission-tighten-interrupt-failed' },
    ])('shows the settled failure again after a notice that is not a retry (%o)', (notice) => {
      const { result } = start();
      fire('error', { ...notice, isTerminal: false });
      expect(result.current.error).toContain(notice.message);
      const { unmount } = render(banner(result.current));
      expect(screen.queryByText('chat.errorBanner.rateLimitRetrying')).toBeNull();
      unmount();
      act(() => push(settled({ queueExpanded: true })));
      expectSettled(result.current);
    });

    it('shows the settled failure again when a notice follows a retry, and hides it on the next retry', () => {
      const { result } = start();
      rateLimited();
      act(() => push(settled()));
      expectRetrying(result.current);
      fire('error', { message: 'Side service is overloaded', isTerminal: false });
      act(() => push(settled()));
      expectSettled(result.current);
      rateLimited(3);
      act(() => push(settled()));
      expectRetrying(result.current, 3);
    });

    it.each([
      { message: 'Overloaded', errorStatus: 529, retryAttempt: 1, maxRetries: 3 },
      { message: 'rate_limit', sdkError: 'rate_limit', errorStatus: 429 },
    ])('keeps an automatic retry visible until the turn ends (%o)', (retry) => {
      const { result } = start();
      fire('error', { ...retry, isTerminal: false, willRetry: true });
      act(() => push(settled()));
      expect(result.current.error).toContain(retry.message);
      expect(result.current.errorIsRecoverable).toBe(true);
      act(() => push(settled({ turnInProgress: false })));
      expectSettled(result.current);
    });

    it('keeps a pending permission request while the retry notice is shown', () => {
      const { result } = start();
      fire('permission_request', { requestId: 'fixture-request', toolName: 'Bash', input: { command: 'pwd' } });
      expect(makerChatStore.getSnapshot(SESSION_A).pendingPermission?.requestId).toBe('fixture-request');
      rateLimited();
      act(() => push(settled()));
      expectRetrying(result.current);
      expect(makerChatStore.getSnapshot(SESSION_A).pendingPermission?.requestId).toBe('fixture-request');
    });

    it.each(['HTTP 500 new failure', 'HTTP 404 model_not_found'])('lets a new failure replace the retry notice (%s)', (error) => {
      const { result } = start();
      rateLimited();
      act(() => push(settled()));
      act(() => push(settled({ error, tailRecovery: { id: 'new-failure', action: 'retry' } })));
      expect(result.current.error).toBe(error);
      expect(result.current.errorIsRecoverable).toBe(false);
      expect(result.current.errorRetryText).toBe('original message');
    });

    it('forgets the settled failure once a manual retry clears it', () => {
      const { result } = start();
      rateLimited();
      act(() => push(settled({ turnInProgress: false })));
      expectSettled(result.current);
      act(() => push(projection(SESSION_A)));
      expect(result.current.error).toBeNull();
      expect(result.current.errorRetryText).toBeNull();
      rateLimited(1);
      expectRetrying(result.current, 1);
      act(() => push(settled()));
      expectSettled(result.current);
    });

    const localDb = () => (window as unknown as { electronAPI: { localDb: { messages: object; sessions: object } } }).electronAPI.localDb;
    const hide = (extra: Partial<AgentInputProjection> = {}) => {
      const view = start();
      rateLimited();
      act(() => push(settled({ errorPersistId: 'failure-row', ...extra })));
      expectRetrying(view.result.current);
      return view;
    };
    const cancelNextTurn = () => {
      fire('status', { status: 'Thinking', isRunning: true }, 2);
      fire('error', { message: retrying, sdkError: 'rate_limit', errorStatus: 429, isTerminal: false, willRetry: true, retryAttempt: 1, maxRetries: 10 }, 2);
      fire('done', { cancelled: true }, 2);
    };

    it('handles the hidden failure when the retry notice is dismissed', async () => {
      const dismissError = vi.fn(async () => undefined);
      Object.assign(localDb().messages, { dismissError });
      const { result } = hide();
      await act(async () => { void result.current.clearError(); await vi.advanceTimersByTimeAsync(0); });
      expect(dismissError).toHaveBeenCalledExactlyOnceWith(SESSION_A, 'failure-row');
      rateLimited(3);
      fire('done', { cancelled: true });
      expect(result.current.error).toBeNull();
      expect(result.current.errorRetryText).toBeNull();
    });

    it('finds the row of a hidden failure by its text when the notice is dismissed', async () => {
      const dismissError = vi.fn(async () => undefined);
      const messages = [{ id: 'row', sessionId: SESSION_A, clientId: 'history-row', role: 'error', content: 'HTTP 404 model_not_found', createdAt: NOW_ISO }];
      Object.assign(localDb().messages, { dismissError, list: vi.fn(async () => messages), listPage: vi.fn(async () => ({ messages, hasMore: false })) });
      const { result } = start();
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(result.current.messages.map((message) => message.clientId)).toContain('history-row');
      rateLimited();
      act(() => push(settled({ errorPersistId: null })));
      expectRetrying(result.current);
      await act(async () => { void result.current.clearError(); await vi.advanceTimersByTimeAsync(0); });
      expect(dismissError).toHaveBeenCalledExactlyOnceWith(SESSION_A, 'history-row');
    });

    it.each<[string, () => void | Promise<void>]>([
      ['the task is cleared without a reply', async () => {
        const never = () => new Promise(() => undefined);
        const api = (window as unknown as { electronAPI: { maker: { input: object } } }).electronAPI;
        Object.assign(api.maker, { closeSession: vi.fn(async () => undefined) });
        Object.assign(api.maker.input, { clearSession: vi.fn(never) });
        Object.assign(localDb().sessions, { update: vi.fn(async () => ({})) });
        void makerChatStore.clearSession(SESSION_A);
        await vi.advanceTimersByTimeAsync(60_000);
      }],
      ['the account changes', () => cancelRemoteOptimisticSendsForDataOwnerBoundary()],
      ['the turn succeeds', () => {
        fire('text', { text: 'answer', isFinal: true });
        fire('status', { status: 'Done', isRunning: false });
        fire('done', {});
      }],
      ['the turn fails', () => fire('error', { message: 'HTTP 500 new failure', errorStatus: 500, isTerminal: true })],
      ['the turn is stopped', () => {
        const api = (window as unknown as { electronAPI: { maker: { input: object } } }).electronAPI;
        Object.assign(api.maker.input, { stop: vi.fn(() => new Promise(() => undefined)) });
        makerChatStore.stopSession(SESSION_A);
      }],
    ])('forgets the hidden failure once %s', async (_label, finish) => {
      const { result } = hide();
      await act(async () => { await finish(); });
      expect(makerChatStore.getSnapshot(SESSION_A).hiddenFailure).toBeUndefined();
      cancelNextTurn();
      expect(result.current.error).toBeNull();
      expect(result.current.errorRetryText).toBeNull();
    });

    it('forgets the hidden failure when leaving a task whose failure is already in its history', () => {
      let persisted: (value: unknown) => void = () => undefined;
      makerChatStore.__teardownGlobalListeners();
      Object.assign(localDb().messages, { onErrorPersisted: (cb: typeof persisted) => { persisted = cb; return () => undefined; } });
      makerChatStore.initGlobalListeners();
      const view = start();
      act(() => push(settled({ errorPersistId: 'failure-row' })));
      act(() => persisted({ sessionId: SESSION_A, persistId: 'failure-row' }));
      rateLimited();
      act(() => push(settled({ errorPersistId: 'failure-row' })));
      expectRetrying(view.result.current);
      view.unmount();
      fire('done', { cancelled: true });
      expect(makerChatStore.getSnapshot(SESSION_A)).toMatchObject({ error: null, errorRetryText: null });
    });

    it('keeps no queued content with the hidden failure and still restores its retry', () => {
      const item = { clientId: 'original', text: 'fixture body', files: [{ base64: 'fixture-attachment' }], chatMessage: { clientId: 'original', role: 'user', content: 'fixture body' } };
      const { result } = hide({
        pendingQueue: [item], recovery: { kind: 'active-turn', item },
      } as unknown as Partial<AgentInputProjection>);
      const kept = makerChatStore.getSnapshot(SESSION_A).hiddenFailure;
      expect(kept).toMatchObject({ error: 'HTTP 404 model_not_found', errorRetryText: 'original message', errorPersistId: 'failure-row' });
      expect(JSON.stringify(kept)).not.toMatch(/fixture body|fixture-attachment/);
      expect(kept).not.toHaveProperty('pendingQueue');
      expect(kept).not.toHaveProperty('recovery');
      fire('done', { cancelled: true });
      expectSettled(result.current);
      expect(makerChatStore.getSnapshot(SESSION_A)).toMatchObject({ errorCanContinue: true, errorPersistId: 'failure-row' });
      expect(makerChatStore.getSnapshot(SESSION_A).hiddenFailure).toBeUndefined();
    });
  });
});
