// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const toastMocks = vi.hoisted(() => ({
  error: vi.fn(),
  warning: vi.fn(),
}));

vi.mock('@/i18n', () => ({
  i18n: {
    t: vi.fn((key: string, options?: { provider?: string; message?: string }) =>
      key === 'providerError.upstreamToast'
        ? `${options?.provider}: ${options?.message}`
        : key,
    ),
  },
}));

vi.mock('./toast', () => ({ toast: toastMocks }));

import { HIDDEN_ANIMATION_ATTR } from './hiddenAnimationGate';
import {
  handleProviderUpstreamError,
  installProviderUpstreamErrorToastListener,
  isForegroundSession,
  registerForegroundSession,
  type ProviderUpstreamErrorPayload,
} from './providerUpstreamErrorToast';

const cleanups: Array<() => void> = [];

function mountForeground(sessionId: string, shell = document.body): () => void {
  const chat = document.createElement('div');
  shell.append(chat);
  Object.assign(chat, {
    checkVisibility: () => !shell.hidden,
    getBoundingClientRect: () => new DOMRect(0, 0, shell.style.width === '0px' ? 0 : 600, 400),
  });
  const dispose = registerForegroundSession(sessionId, chat);
  cleanups.push(() => {
    dispose();
    chat.remove();
  });
  return dispose;
}

function makePayload(over: Partial<ProviderUpstreamErrorPayload> = {}): ProviderUpstreamErrorPayload {
  return {
    agent: 'codex',
    providerId: 'byok-openai',
    providerName: 'OpenAI-Codex',
    sessionId: 'fg-session',
    code: 'AUTH_INVALID',
    retryable: false,
    status: 401,
    ...over,
  };
}

function setDocumentVisibility(state: DocumentVisibilityState): void {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: state,
  });
}

describe('handleProviderUpstreamError', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setDocumentVisibility('visible');
    document.documentElement.removeAttribute(HIDDEN_ANIMATION_ATTR);
    delete (window as Window & { __xdtHiddenAnimationGateLastHidden?: boolean })
      .__xdtHiddenAnimationGateLastHidden;
  });

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
    setDocumentVisibility('visible');
    document.documentElement.removeAttribute(HIDDEN_ANIMATION_ATTR);
    delete (window as Window & { __xdtHiddenAnimationGateLastHidden?: boolean })
      .__xdtHiddenAnimationGateLastHidden;
  });

  it('uses the configured provider display name instead of the internal id for foreground non-retryable errors', () => {
    mountForeground('fg-session');
    handleProviderUpstreamError(makePayload({
      agent: 'claude-code',
      providerId: 'provider-abc',
      providerName: '测试网关',
      sessionId: 'fg-session',
      code: 'AUTH_INVALID',
      retryable: false,
      status: 401,
    }));

    expect(toastMocks.error).toHaveBeenCalledWith('测试网关: providerError.AUTH_INVALID');
    expect(toastMocks.error.mock.calls[0]?.[0]).not.toContain('provider-abc');
    expect(toastMocks.warning).not.toHaveBeenCalled();
  });

  it.each([false, true])('shows guidance only for an explicit input count rejection without copying upstream details (wrapped=%s)', wrapped => {
    mountForeground('fg-session');
    const body = JSON.stringify({ error: { message: 'Invalid input: Maximum of 48 items allowed in input.', id: 'private-note' } });
    const detail = wrapped ? JSON.stringify({ message: 'Proxy - ' + body }) : body;
    handleProviderUpstreamError(makePayload({ code: 'UNKNOWN', status: 400, detail }));
    expect(toastMocks.error).toHaveBeenLastCalledWith('OpenAI-Codex: chat.errorBanner.inputItemLimit');
    handleProviderUpstreamError(makePayload({ code: 'WIRE_INCOMPATIBLE', status: 400, detail }));
    expect(toastMocks.error).toHaveBeenLastCalledWith('OpenAI-Codex: chat.errorBanner.inputItemLimit');
    handleProviderUpstreamError(makePayload({ code: 'UNKNOWN', status: 400, detail: 'Invalid request' }));
    expect(toastMocks.error).toHaveBeenLastCalledWith('OpenAI-Codex: providerError.UNKNOWN');
    handleProviderUpstreamError(makePayload({ code: 'AUTH_INVALID', status: 401, detail }));
    expect(toastMocks.error).toHaveBeenLastCalledWith('OpenAI-Codex: providerError.AUTH_INVALID');
  });

  it('suppresses retryable 5xx responses (500/502/503/504/529) even for the foreground session', () => {
    mountForeground('fg-session');
    for (const [status, code] of [
      [500, 'UPSTREAM_ERROR'],
      [502, 'UPSTREAM_ERROR'],
      [503, 'UPSTREAM_ERROR'],
      [504, 'UPSTREAM_ERROR'],
      [529, 'RATE_LIMITED'],
    ] as const) {
      handleProviderUpstreamError(makePayload({
        sessionId: 'fg-session',
        status,
        code,
        retryable: true,
      }));
    }

    expect(toastMocks.warning).not.toHaveBeenCalled();
    expect(toastMocks.error).not.toHaveBeenCalled();
  });

  it('still alerts on foreground 429 rate limits and non-retryable 500 billing errors', () => {
    mountForeground('fg-session');

    handleProviderUpstreamError(makePayload({
      sessionId: 'fg-session',
      status: 429,
      code: 'RATE_LIMITED',
      retryable: true,
    }));
    handleProviderUpstreamError(makePayload({
      sessionId: 'fg-session',
      status: 500,
      code: 'QUOTA_EXCEEDED',
      retryable: false,
    }));

    expect(toastMocks.warning).toHaveBeenCalledWith('OpenAI-Codex: providerError.RATE_LIMITED');
    expect(toastMocks.error).toHaveBeenCalledWith('OpenAI-Codex: providerError.QUOTA_EXCEEDED');
  });

  it('suppresses errors from background or unattributed sessions', () => {
    mountForeground('fg-session');

    handleProviderUpstreamError(makePayload({ sessionId: 'bg-worker', status: 401, code: 'AUTH_INVALID', retryable: false }));
    handleProviderUpstreamError(makePayload({ sessionId: 'bg-worker', status: 429, code: 'RATE_LIMITED', retryable: true }));
    handleProviderUpstreamError(makePayload({ sessionId: undefined, status: 401, code: 'AUTH_INVALID', retryable: false }));
    handleProviderUpstreamError(makePayload({ sessionId: '   ', status: 401, code: 'AUTH_INVALID', retryable: false }));

    expect(toastMocks.warning).not.toHaveBeenCalled();
    expect(toastMocks.error).not.toHaveBeenCalled();
  });

  it('only alerts from mounted chats while their tool-panel layout leaves them visible', () => {
    const chatShell = document.createElement('main');
    document.body.append(chatShell);
    cleanups.push(() => chatShell.remove());
    mountForeground('fg-session', chatShell);
    const authError = makePayload();
    const rateLimit = makePayload({ status: 429, code: 'RATE_LIMITED', retryable: true });

    chatShell.hidden = true;
    handleProviderUpstreamError(authError);
    chatShell.hidden = false;
    chatShell.style.width = '0px';
    handleProviderUpstreamError(rateLimit);
    expect(toastMocks.error).not.toHaveBeenCalled();
    expect(toastMocks.warning).not.toHaveBeenCalled();

    chatShell.style.width = '';
    handleProviderUpstreamError(authError);
    handleProviderUpstreamError(rateLimit);
    expect(toastMocks.error).toHaveBeenCalledTimes(1);
    expect(toastMocks.warning).toHaveBeenCalledTimes(1);
  });

  it('reference-counts overlapping mounts of the same foreground session and cleans up idempotently', () => {
    const releaseFirst = mountForeground('shared-session');
    const releaseSecond = mountForeground('shared-session');
    expect(isForegroundSession('shared-session')).toBe(true);

    releaseFirst();
    releaseFirst();
    expect(isForegroundSession('shared-session')).toBe(true);
    handleProviderUpstreamError(makePayload({ sessionId: 'shared-session' }));
    expect(toastMocks.error).toHaveBeenCalledTimes(1);

    releaseSecond();
    expect(isForegroundSession('shared-session')).toBe(false);
    handleProviderUpstreamError(makePayload({ sessionId: 'shared-session' }));
    expect(toastMocks.error).toHaveBeenCalledTimes(1);
  });

  it('suppresses toasts when the window is hidden via visibilityState, host hidden flag, or hidden attr', () => {
    mountForeground('fg-session');
    const gateWin = window as Window & { __xdtHiddenAnimationGateLastHidden?: boolean };

    setDocumentVisibility('hidden');
    handleProviderUpstreamError(makePayload({ sessionId: 'fg-session' }));
    expect(toastMocks.error).not.toHaveBeenCalled();

    setDocumentVisibility('visible');
    gateWin.__xdtHiddenAnimationGateLastHidden = true;
    handleProviderUpstreamError(makePayload({ sessionId: 'fg-session' }));
    expect(toastMocks.error).not.toHaveBeenCalled();

    delete gateWin.__xdtHiddenAnimationGateLastHidden;
    document.documentElement.setAttribute(HIDDEN_ANIMATION_ATTR, 'true');
    handleProviderUpstreamError(makePayload({ sessionId: 'fg-session' }));
    expect(toastMocks.error).not.toHaveBeenCalled();

    document.documentElement.removeAttribute(HIDDEN_ANIMATION_ATTR);
    handleProviderUpstreamError(makePayload({ sessionId: 'fg-session' }));
    expect(toastMocks.error).toHaveBeenCalledTimes(1);
  });

  it('installProviderUpstreamErrorToastListener subscribes to IPC events and filters via handleProviderUpstreamError', () => {
    const listeners: Array<(payload: ProviderUpstreamErrorPayload) => void> = [];
    const unsubscribe = vi.fn();
    const prevApi = window.electronAPI;
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      writable: true,
      value: {
        maker: {
          onProviderUpstreamError: (cb: (payload: ProviderUpstreamErrorPayload) => void) => {
            listeners.push(cb);
            return unsubscribe;
          },
        },
      } as unknown as Window['electronAPI'],
    });
    try {
      const dispose = installProviderUpstreamErrorToastListener();
      expect(listeners).toHaveLength(1);
      const emit = listeners[0]!;
      mountForeground('fg-session');
      emit(makePayload({ sessionId: 'bg-session', status: 401 }));
      emit(makePayload({ sessionId: 'fg-session', status: 504, code: 'UPSTREAM_ERROR', retryable: true }));
      expect(toastMocks.error).not.toHaveBeenCalled();
      expect(toastMocks.warning).not.toHaveBeenCalled();

      emit(makePayload({ sessionId: 'fg-session', status: 401 }));
      expect(toastMocks.error).toHaveBeenCalledTimes(1);

      dispose();
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(window, 'electronAPI', {
        configurable: true,
        writable: true,
        value: prevApi,
      });
    }
  });
});
