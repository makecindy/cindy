// @vitest-environment jsdom

import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CODEX_RESUME_NOT_READY_WIRE_MESSAGE } from '@cindy/maker-shared/agent-input-projection';
import { ACP_BYOK_MODEL_RELAY_REVOKED_MESSAGE, ACP_BYOK_MODEL_RELAY_REVOKED_REASON, ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE, TURN_OUTCOME_UNKNOWN_MESSAGE, TURN_OUTCOME_UNKNOWN_REASON } from '@cindy/maker-shared/error-redaction';
import { sharedTaskHostPeer } from '@cindy/device-link';
import type { PluginEngineView } from '../../../../shared/pluginEngines';

import { ErrorBanner } from '../ErrorBanner';
import { ErrorTailErrorBanner } from '../InterruptedTurnBanner';
import { ErrorMessageCard } from '../ErrorMessageCard';
import { useCodexAuth } from '@/hooks/useCodexAuth';
import { useCodexSessionExpiredPrompt } from '@/hooks/useCodexSessionExpiredPrompt';
import {
  CLAUDE_GATEWAY_OPUS_PLAN_MISMATCH_REASON,
  CLAUDE_SUBSCRIPTION_OPUS_PLAN_MISMATCH_REASON,
} from '../../../../shared/claudeGatewayError';

Object.defineProperty(HTMLElement.prototype, 'checkVisibility', {
  configurable: true,
  value(this: HTMLElement) {
    for (let element: HTMLElement | null = this; element; element = element.parentElement) {
      const style = getComputedStyle(element);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
    }
    return true;
  },
});

type AuthStateChangedPayload = {
  agentKind: 'claude-code' | 'codex';
  authenticated: boolean;
  identity?: string;
  expiresAt?: number;
  errorReason?: string;
  authSource?: 'oauth' | 'api-key';
  credentialScope?: 'system-shared' | 'instance-isolated' | 'unknown';
  recoveryRequiredReason?: string;
};

const mocks = vi.hoisted(() => ({
  engines: [] as PluginEngineView[],
  settingsHtml: undefined as string | undefined,
  confirm: vi.fn(),
  confirmThree: vi.fn(),
  getState: vi.fn(),
  triggerLogin: vi.fn(),
  cancelLogin: vi.fn(),
  logout: vi.fn(),
  onStateChanged: vi.fn(),
  onLoginProgress: vi.fn(),
  getCodexRateLimits: vi.fn(),
  consumeReset: vi.fn(),
  openChatGPTApp: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  runtimeRoute: vi.fn(() => ({ authInjection: 'env-key' as const })),
  stateChangedListeners: new Set<(payload: AuthStateChangedPayload) => void>(),
}));

function emitCodexStateChanged(payload: Omit<AuthStateChangedPayload, 'agentKind'>): void {
  for (const listener of mocks.stateChangedListeners) {
    listener({ agentKind: 'codex', ...payload });
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

vi.mock('@/lib/makerChatStore', () => ({
  decodeRemoteErrorMessage: (message: string) => message,
  remoteErrorI18nKey: () => undefined,
  remoteErrorMessageForBanner: (message: string) => message,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { seconds?: number; tool?: string; code?: string; keys?: string }) => {
      if (options?.seconds !== undefined) return key + ' ' + options.seconds;
      if (key.startsWith('logic.errors.toolUseLoopDetectedDetail') && options) {
        return key + ' ' + (options.tool ?? options.code ?? options.keys ?? '');
      }
      return key;
    },
    i18n: { language: 'en', exists: (key: string) => [
      'chat.remoteError.REMOTE_AGENT_GROUP_USAGE_LIMIT',
      'chat.remoteError.REMOTE_AGENT_RESUME_UNAVAILABLE',
      'chat.remoteError.REMOTE_AGENT_INVALID',
      'chat.remoteError.REMOTE_AGENT_OFFLINE',
    ].includes(key) },
  }),
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: mocks.confirm, confirmThree: mocks.confirmThree }),
}));

vi.mock('@/hooks/usePluginEngines', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/hooks/usePluginEngines')>(),
  usePluginEngines: (enabled: boolean) => enabled ? mocks.engines : [],
  usePluginEngineIdentity: (providerId: string | undefined) => ({
    name: mocks.engines.find(engine => providerId?.split('@')[0] === engine.providerId)?.name ?? 'Plugin engine',
  }),
}));

vi.mock('@/cindy-brain/useInstalledGhosts', () => ({
  useInstalledGhostByInstance: () => ({ manifest: { settingsHtml: mocks.settingsHtml } }),
}));

vi.mock('@/hooks/useCodexRuntimeRoute', () => ({
  useCodexRuntimeRoute: mocks.runtimeRoute,
}));

vi.mock('@/lib/toast', () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError },
}));

it.each(['live', 'tail', 'history'])('shows the ordered recovery stop alongside the original %s error', surface => {
  const message = 'ACP session/prompt failed (-32603): Temporary upstream failure';
  const modelGroupRecoveryStop = {
    stop: 'candidates-exhausted',
    candidates: [
      { modelName: 'DeepSeek', reason: 'limited' },
      { modelName: 'OpenCode', reason: 'retryLimit' },
      { modelName: 'Go', reason: 'unavailable' },
      { modelName: 'HY4', reason: 'limited' },
    ],
  } as const;
  const retry = vi.fn();
  const { rerender } = render(surface === 'live'
    ? <ErrorBanner agentKind="acp" error={message} modelGroupRecoveryStop={modelGroupRecoveryStop} retryText="original" onRetry={retry} />
    : surface === 'tail'
      ? <ErrorTailErrorBanner errorText={message} modelGroupRecoveryStop={modelGroupRecoveryStop} onContinue={retry} onDismiss={vi.fn()} />
      : <ErrorMessageCard message={message} modelGroupRecoveryStop={modelGroupRecoveryStop} />);
  expect(screen.getByText('modelGroups.recovery.exhausted')).toBeTruthy();
  expect(screen.getAllByRole('listitem').map(row => row.textContent)).toEqual([
    '1. DeepSeek · modelGroups.why.limited', '2. OpenCode · modelGroups.recovery.retryLimit',
    '3. Go · modelGroups.why.unavailable', '4. HY4 · modelGroups.why.limited',
  ]);
  fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
  expect(screen.getByText(message)).toBeTruthy();
  rerender(<ErrorMessageCard message={message} modelGroupRecoveryStop={{ stop: 'recovery-budget-exhausted', budget: 'episode' }} />);
  expect(screen.getByText('modelGroups.recovery.budget')).toBeTruthy();
  expect(screen.queryByText('modelGroups.recovery.exhausted')).toBeNull();
  expect(screen.queryByRole('listitem')).toBeNull();
});

describe('ErrorBanner OpenAI connection recovery', () => {
  it('offers model selection for an empty companion chain without leaking the refusal code', () => {
    const select = vi.fn();
    const retry = vi.fn();
    render(<ErrorBanner error="[PRECONDITION_FAILED] 请先选择已开启的伙伴模型"
      retryText="original queued input" onRetry={retry} onReselectFailedModel={select} />);
    expect(screen.getByText('chat.errorBanner.companionModelRequired')).toBeTruthy();
    expect(screen.queryByText(/PRECONDITION_FAILED/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'chat.errorBanner.retry' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'chat.forkRecovery.selectModel' }));
    expect(select).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
  });

  it.each(['live', 'tail'] as const)('offers a route change for %s rejected shared history', surface => {
    const raw = 'LAZY_CREATE_FAILED: [REMOTE_AGENT_INVALID] this conversation cannot be resumed on this computer';
    const recover = vi.fn();
    const retry = vi.fn();
    render(surface === 'live'
      ? <ErrorBanner error={raw} agentKind="codex" agentDeviceId="share:one" retryText="original"
          onRetry={retry} onChooseComputer={recover} />
      : <ErrorTailErrorBanner errorText={raw} agentKind="codex" agentDeviceId="share:one"
          onContinue={retry} onDismiss={vi.fn()} onChooseComputer={recover} />);
    expect(screen.getByText('chat.remoteError.REMOTE_AGENT_RESUME_UNAVAILABLE')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'chat.errorBanner.retry' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'sharedTaskRecovery.choose' }));
    expect(recover).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
  });
  it.each([['original input', false], [null, false], ['original input', true], [null, true]] as const)(
    'explains rejected guest resume with retry text %s (Pi refusal=%s)', (retryText, piRefusal) => {
    const retry = vi.fn();
    const continueAfterError = vi.fn();
    const error = piRefusal
      ? '[REMOTE_AGENT_INVALID] This conversation cannot be resumed on this computer.'
      : 'LAZY_CREATE_FAILED: [REMOTE_AGENT_INVALID] this conversation cannot be resumed on this computer';
    render(<ErrorBanner error={error} retryText={retryText} onRetry={retry}
      onContinueAfterError={continueAfterError} agentKind="codex" agentDeviceId="shared-computer" />);
    expect(screen.getByText('chat.remoteError.REMOTE_AGENT_RESUME_UNAVAILABLE')).toBeTruthy();
    expect(screen.queryByText('chat.remoteError.REMOTE_AGENT_INVALID')).toBeNull();
    expect(screen.queryByRole('button', { name: 'chat.errorBanner.retry' })).toBeNull();
    expect(retry).not.toHaveBeenCalled();
    expect(continueAfterError).not.toHaveBeenCalled();
  });
  it.each([['original input'], [null]])(
    'offers one explicit resend of the failed input after the task is rerouted (retry text %s)', async (retryText) => {
      const retry = vi.fn();
      const resend = vi.fn();
      const continueAfterError = vi.fn();
      render(<ErrorBanner error="LAZY_CREATE_FAILED: [REMOTE_AGENT_INVALID] this conversation cannot be resumed on this computer"
        retryText={retryText} onRetry={retry} onContinueAfterError={continueAfterError}
        onResendAfterReroute={resend} agentKind="codex" agentDeviceId="share:one" />);
      expect(retry).not.toHaveBeenCalled();
      expect(resend).not.toHaveBeenCalled();
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'chat.errorBanner.retry' }));
      });
      expect(retry.mock.calls.length + resend.mock.calls.length).toBe(1);
      expect(continueAfterError).not.toHaveBeenCalled();
    });
  it.each([
    '[REMOTE_AGENT_INVALID] invalid request',
    '[REMOTE_AGENT_OFFLINE] connection timed out',
  ])('keeps existing guidance and retry for %s', error => {
    render(<ErrorBanner error={error} retryText="original input" onRetry={vi.fn()} />);
    expect(screen.queryByText('chat.remoteError.REMOTE_AGENT_RESUME_UNAVAILABLE')).toBeNull();
    expect(screen.getByRole('button', { name: 'chat.errorBanner.retry' })).toBeTruthy();
  });
  it.each(['', 'LAZY_CREATE_FAILED: ', "Error invoking remote method 'send': Error: [IPC_ERROR] LAZY_CREATE_FAILED: "])(
    'shows the Pi cloud-file recovery hint without expanding details through %s', (prefix) => {
      const hint = 'Download ~/Desktop/AGENTS.md in Finder; this cloud-only file may delay Pi startup.';
      const timeout = 'pi rpc timeout after 30000ms: set_thinking_level';
      render(<ErrorBanner agentKind="pi" error={`${prefix}[PI_STARTUP_CLOUD_CONTEXT_FILE] ${hint}\n${timeout}`} onRetry={vi.fn()} />);
      expect(screen.getByText(hint)).toBeDefined();
      expect(screen.queryByText(timeout)).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'chat.errorBanner.networkShowRaw' }));
      expect(screen.getByText((text) => text.includes(timeout))).toBeDefined();
    },
  );

  it.each(['oauth_not_bound', 'no_oauth'])('localizes a rejected local Codex login (%s)', async reason => {
    mocks.getState.mockResolvedValue({ authenticated: false, errorReason: reason });
    render(<MemoryRouter><ErrorBanner error={`LAZY_CREATE_FAILED: codex not authenticated: ${reason}`}
      agentKind="codex" providerId="openai" retryText="original input" onRetry={vi.fn()} /></MemoryRouter>);
    await act(async () => {});
    expect(screen.getByText('chat.errorBanner.codexAuthMissingLocal')).toBeTruthy();
    expect(screen.queryByText((text) => text.includes(reason))).toBeNull();
  });
  it.each([false, true])('restores generic authentication retry after verification (remount=%s)', async remount => {
    const retry = vi.fn();
    mocks.getState.mockResolvedValue({ authenticated: false });
    const banner = <MemoryRouter><ErrorBanner error="401 Unauthorized" agentKind="codex"
      providerId="openai" retryText="original input" onRetry={retry} /></MemoryRouter>;
    const view = render(banner);
    await act(async () => {});
    expect(screen.queryByRole('button', { name: 'chat.errorBanner.retry' })).toBeNull();
    const verification = deferred<unknown>();
    mocks.getCodexRateLimits.mockImplementationOnce(() => verification.promise);
    const restored = { authenticated: true, authSource: 'oauth' as const };
    mocks.getState.mockResolvedValue(restored);
    if (remount) {
      view.unmount();
      render(banner);
    } else {
      await act(async () => emitCodexStateChanged(restored));
    }
    await waitFor(() => expect(mocks.getCodexRateLimits).toHaveBeenCalledOnce());
    expect(screen.queryByRole('button', { name: 'chat.errorBanner.retry' })).toBeNull();
    await act(async () => verification.resolve({ rateLimits: null }));
    fireEvent.click(await screen.findByRole('button', { name: 'chat.errorBanner.retry' }));
    expect(retry).toHaveBeenCalledExactlyOnceWith('original input');
    expect(screen.getByText('chatgptAuthRecovery.recovered')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'logic.confirm.goToSettings' })).toBeNull();
  });
  const streamClosed = 'stream disconnected before completion: stream closed before response.completed';
  it.each([undefined, 'controlled-device'])('offers manual recovery and keeps retry on device %s', async deviceLinkDeviceId => {
    const recover = vi.fn();
    const retry = vi.fn();
    render(<ErrorBanner error={streamClosed} agentKind="codex" deviceLinkDeviceId={deviceLinkDeviceId}
      silentEncryptedRetryEnabled onForkStripEncrypted={recover} onRetry={retry} retryText="original" />);
    expect(recover).not.toHaveBeenCalled();
    expect(screen.getByText('chat.errorBanner.readableHistoryRecoveryDescription')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'chat.errorBanner.retry' }));
    expect(retry).toHaveBeenCalledWith('original');
    expect(recover).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'chat.errorBanner.readableHistoryRecovery' }));
    expect(recover).toHaveBeenCalledOnce();
  });

  it.each(['live', 'tail'] as const)('offers readable-history recovery beside retry for a text encrypted-content failure on the %s banner', surface => {
    const recover = vi.fn();
    const retry = vi.fn();
    render(surface === 'live'
      ? <ErrorBanner error="Encrypted content could not be decrypted or parsed." agentKind="codex" retryText="original"
          silentEncryptedRetryEnabled onForkStripEncrypted={recover} onRetry={retry} />
      : <ErrorTailErrorBanner errorText="Encrypted content could not be decrypted or parsed." agentKind="codex"
          silentEncryptedRetryEnabled onForkStripEncrypted={recover} onContinue={retry} onDismiss={vi.fn()} />);
    expect(screen.getByText('chat.errorBanner.invalidEncryptedContent')).toBeTruthy();
    expect(screen.getByText('chat.errorBanner.readableHistoryRecoveryDescription')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'chat.errorBanner.retry' }));
    expect(retry).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: 'chat.errorBanner.forkStripEncrypted' }));
    expect(recover).toHaveBeenCalledOnce();
  });

  it.each(['live', 'tail'] as const)('keeps manual encrypted-history recovery without retry on the %s banner', surface => {
    const recover = vi.fn();
    render(surface === 'live'
      ? <ErrorBanner error="invalid_encrypted_content" agentKind="codex" retryText="original"
          onForkStripEncrypted={recover} onRetry={vi.fn()} />
      : <ErrorTailErrorBanner errorText="invalid_encrypted_content" agentKind="codex"
          onForkStripEncrypted={recover} onContinue={vi.fn()} onDismiss={vi.fn()} />);
    expect(screen.queryByRole('button', { name: 'chat.errorBanner.retry' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'chat.errorBanner.forkStripEncrypted' }));
    expect(recover).toHaveBeenCalledOnce();
  });

  it.each(['live', 'tail'] as const)('keeps retry without local fork for remote agent encrypted-content failure on the %s banner', surface => {
    const recover = vi.fn();
    const retry = vi.fn();
    render(surface === 'live'
      ? <ErrorBanner error="Encrypted content could not be decrypted or parsed." agentKind="codex" agentDeviceId="remote-agent"
          retryText="original" onForkStripEncrypted={recover} onRetry={retry} />
      : <ErrorTailErrorBanner errorText="Encrypted content could not be decrypted or parsed." agentKind="codex" agentDeviceId="remote-agent"
          onForkStripEncrypted={recover} onContinue={retry} onDismiss={vi.fn()} />);
    expect(screen.queryByRole('button', { name: 'chat.errorBanner.forkStripEncrypted' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'chat.errorBanner.readableHistoryRecovery' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'chat.errorBanner.retry' }));
    expect(retry).toHaveBeenCalledOnce();
    expect(recover).not.toHaveBeenCalled();
  });

  it.each(['live', 'tail'] as const)('keeps retry when no history recovery callback is available on the %s banner', surface => {
    const retry = vi.fn();
    render(surface === 'live'
      ? <ErrorBanner error="Encrypted content could not be decrypted or parsed." agentKind="codex"
          retryText="original" onRetry={retry} />
      : <ErrorTailErrorBanner errorText="Encrypted content could not be decrypted or parsed." agentKind="codex"
          onContinue={retry} onDismiss={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'chat.errorBanner.retry' }));
    expect(retry).toHaveBeenCalledOnce();
  });

  it.each(['live', 'persisted'])('preserves a hidden %s error when Escape exits sidebar maximize', (kind) => {
    const dismiss = vi.fn();
    const retry = vi.fn();
    const exitMaximize = vi.fn();
    const banner = kind === 'live'
      ? <ErrorBanner error="hidden error" onRetry={retry} onCancel={dismiss} dismissOnEscape />
      : <ErrorTailErrorBanner errorText="hidden error" onContinue={retry} onDismiss={dismiss} dismissOnEscape />;
    const { rerender } = render(<main style={{ display: 'none' }}>{banner}</main>);
    window.addEventListener('keydown', exitMaximize);
    try {
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(exitMaximize).toHaveBeenCalledOnce();
      expect(dismiss).not.toHaveBeenCalled();
      expect(retry).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', exitMaximize);
    }
    rerender(<main>{banner}</main>);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(dismiss).toHaveBeenCalledOnce();
  });

  it.each([
    { isRecoverable: true }, { remoteHostId: 'ssh' }, { agentDeviceId: 'hosted' },
    { deviceLinkDeviceId: sharedTaskHostPeer('shared-task', 'owner-device') },
    { agentKind: 'cc' as const }, { onForkStripEncrypted: undefined },
    { error: 'Connection reset' },
  ])('hides manual history recovery when unavailable: %s', props => {
    render(<ErrorBanner error={streamClosed} agentKind="codex" onRetry={vi.fn()}
      onForkStripEncrypted={vi.fn()} {...props} />);
    expect(screen.queryByRole('button', { name: 'chat.errorBanner.readableHistoryRecovery' })).toBeNull();
  });

  it('offers the same recovery for a persisted error and disables it while pending', () => {
    const recover = vi.fn();
    const retry = vi.fn();
    const { rerender } = render(<ErrorTailErrorBanner errorText={streamClosed} agentKind="codex" onContinue={retry}
      onDismiss={vi.fn()} onForkStripEncrypted={recover} forkStripEncryptedRunning />);
    const button = screen.getByRole('button', { name: 'chat.errorBanner.readableHistoryRecovery' });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(button);
    expect(recover).not.toHaveBeenCalled();
    const retryButton = screen.getByRole('button', { name: 'chat.errorBanner.retry' }) as HTMLButtonElement;
    expect(retryButton.disabled).toBe(true);
    fireEvent.click(retryButton);
    expect(retry).not.toHaveBeenCalled();
    rerender(<ErrorTailErrorBanner errorText={streamClosed} agentKind="codex" onContinue={retry}
      onDismiss={vi.fn()} onForkStripEncrypted={recover} />);
    fireEvent.click(screen.getByRole('button', { name: 'chat.errorBanner.retry' }));
    expect(retry).toHaveBeenCalledOnce();
  });

  it('blocks live retry until recovery settles and restores it on recovery failure', async () => {
    const retry = vi.fn();
    const pending = deferred<void>();
    function Harness() {
      const [busy, setBusy] = useState(false);
      return <ErrorBanner error={streamClosed} agentKind="codex" retryText="original" onRetry={retry}
        forkStripEncryptedRunning={busy} onForkStripEncrypted={async () => {
          setBusy(true);
          try { await pending.promise; } catch { }
          finally { setBusy(false); }
        }} />;
    }
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'chat.errorBanner.readableHistoryRecovery' }));
    const retryButton = screen.getByRole('button', { name: 'chat.errorBanner.retry' }) as HTMLButtonElement;
    expect(retryButton.disabled).toBe(true);
    fireEvent.click(retryButton);
    expect(retry).not.toHaveBeenCalled();
    await act(async () => pending.reject(new Error('recovery unavailable')));
    expect(retryButton.disabled).toBe(false);
    fireEvent.click(retryButton);
    expect(retry).toHaveBeenCalledWith('original');
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.stateChangedListeners.clear();
    mocks.confirm.mockResolvedValue(true);
    mocks.confirmThree.mockResolvedValue('confirm');
    mocks.getState.mockResolvedValue({
      authenticated: false,
      errorReason: 'refresh_token_reused',
    });
    mocks.triggerLogin.mockImplementation(async () => {
      const result = {
        authenticated: true,
        identity: 'user@example.com',
        authSource: 'oauth' as const,
      };
      mocks.getState.mockResolvedValue(result);
      emitCodexStateChanged(result);
      return result;
    });
    mocks.cancelLogin.mockResolvedValue(undefined);
    mocks.logout.mockResolvedValue(undefined);
    mocks.getCodexRateLimits.mockResolvedValue({
      account: { email: null, accountId: null, planType: null },
      rateLimits: {}, rateLimitsByLimitId: null, rateLimitResetCredits: null, resetOffer: null,
    });
    mocks.openChatGPTApp.mockResolvedValue({ success: true });
    mocks.consumeReset.mockResolvedValue({ outcome: 'reset', rateLimits: null });
    mocks.onStateChanged.mockImplementation(
      (listener: (payload: AuthStateChangedPayload) => void) => {
        mocks.stateChangedListeners.add(listener);
        return () => mocks.stateChangedListeners.delete(listener);
      },
    );
    mocks.onLoginProgress.mockReturnValue(() => undefined);
    (
      window as unknown as {
        electronAPI: {
          maker: {
            auth: {
              getState: typeof mocks.getState;
              triggerLogin: typeof mocks.triggerLogin;
              cancelLogin: typeof mocks.cancelLogin;
              logout: typeof mocks.logout;
              onStateChanged: typeof mocks.onStateChanged;
              onLoginProgress: typeof mocks.onLoginProgress;
            };
            usage: { getCodexRateLimits: typeof mocks.getCodexRateLimits; consumeCodexRateLimitReset: typeof mocks.consumeReset };
          };
          openChatGPTApp: typeof mocks.openChatGPTApp;
        };
      }
    ).electronAPI = {
      maker: {
        auth: {
          getState: mocks.getState,
          triggerLogin: mocks.triggerLogin,
          cancelLogin: mocks.cancelLogin,
          logout: mocks.logout,
          onStateChanged: mocks.onStateChanged,
          onLoginProgress: mocks.onLoginProgress,
        },
        usage: { getCodexRateLimits: mocks.getCodexRateLimits, consumeCodexRateLimitReset: mocks.consumeReset },
      },
      openChatGPTApp: mocks.openChatGPTApp,
    };
  });

  it.each(['live', 'persisted'])('dismisses only the active %s error from the composer with Escape', (kind) => {
    const dismiss = vi.fn();
    const inactiveDismiss = vi.fn();
    const retry = vi.fn();
    const { unmount } = render(<>
      <textarea aria-label="composer" />
      <ErrorBanner error="inactive error" onRetry={retry} onCancel={inactiveDismiss} />
      {kind === 'live'
        ? <ErrorBanner error="active error" onRetry={retry} onCancel={dismiss} dismissOnEscape />
        : <ErrorTailErrorBanner errorText="active error" onContinue={retry} onDismiss={dismiss} dismissOnEscape />}
    </>);
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });
    expect(dismiss).toHaveBeenCalledOnce();
    expect(inactiveDismiss).not.toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
    unmount();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(dismiss).toHaveBeenCalledOnce();
  });

  it.each([
    { key: 'Enter' }, { key: 'Escape', repeat: true },
    { key: 'Escape', isComposing: true }, { key: 'Escape', keyCode: 229 },
    { key: 'Escape', altKey: true }, { key: 'Escape', ctrlKey: true },
    { key: 'Escape', metaKey: true }, { key: 'Escape', shiftKey: true },
  ])('does not dismiss errors for an unrelated or composing key: %s', (event) => {
    const dismiss = vi.fn();
    render(<ErrorBanner error="error" onRetry={vi.fn()} onCancel={dismiss} dismissOnEscape />);
    fireEvent.keyDown(window, event);
    expect(dismiss).not.toHaveBeenCalled();
  });

  it('lets a composer consume Escape before dismissing the error', () => {
    const dismiss = vi.fn();
    render(<>
      <textarea onKeyDown={(event) => event.preventDefault()} />
      <ErrorBanner error="error" onRetry={vi.fn()} onCancel={dismiss} dismissOnEscape />
    </>);
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });
    expect(dismiss).not.toHaveBeenCalled();
  });

  it.each(['dialog', 'alertdialog', 'menu', 'listbox', 'morph'])('lets the %s layer handle Escape first', (layer) => {
    const dismiss = vi.fn();
    const banner = <ErrorBanner error="error" onRetry={vi.fn()} onCancel={dismiss} dismissOnEscape />;
    const { rerender } = render(<>
      {banner}
      {layer === 'morph' ? <div data-morph-side="bottom" /> : <div role={layer} />}
    </>);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(dismiss).not.toHaveBeenCalled();
    rerender(banner);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(dismiss).toHaveBeenCalledOnce();
  });

  it.each([false, true])('explains an unknown Codex outcome without any resend control (attachments=%s)', attachments => {
    const props = { agentKind: 'codex' as const, errorReason: TURN_OUTCOME_UNKNOWN_REASON, failedInputHasAttachments: attachments };
    const copy = attachments ? 'chat.errorBanner.turnOutcomeUnknownWithAttachments' : 'chat.errorBanner.turnOutcomeUnknown';
    const resend = vi.fn();
    const live = render(<ErrorBanner {...props} error={TURN_OUTCOME_UNKNOWN_MESSAGE} retryText="original"
      onRetry={resend} onContinueAfterError={resend} onCancel={vi.fn()} />);
    expect(screen.getByText(copy)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /retry|continue/i })).toBeNull();
    live.unmount();
    const restored = render(<ErrorTailErrorBanner {...props} errorText={TURN_OUTCOME_UNKNOWN_MESSAGE}
      onContinue={resend} onDismiss={vi.fn()} />);
    expect(screen.getByText(copy)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /retry|continue/i })).toBeNull();
    restored.unmount();
    render(<MemoryRouter><ErrorMessageCard message={TURN_OUTCOME_UNKNOWN_MESSAGE} reason={TURN_OUTCOME_UNKNOWN_REASON} /></MemoryRouter>);
    expect(screen.getByText('chat.errorBanner.turnOutcomeUnknown')).toBeTruthy();
  });

  it('shows Retry for enterprise BYOK model revocation and calls onRetry once', () => {
    const onRetry = vi.fn();
    render(<ErrorBanner agentKind="acp" errorReason={ACP_BYOK_MODEL_RELAY_REVOKED_REASON}
      error={ACP_BYOK_MODEL_RELAY_REVOKED_MESSAGE} retryText="original" onRetry={onRetry} />);
    expect(screen.getByText('chat.errorBanner.byokModelRelayRevoked')).toBeTruthy();
    expect(onRetry).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'chat.errorBanner.retry' }));
    expect(onRetry).toHaveBeenCalledExactlyOnceWith('original');
  });

  it.each([
    { update: true, reason: 'acp-agent-exited', prefix: '' },
    { update: false, reason: 'acp-agent-exited', prefix: '' },
    { update: true, reason: undefined, prefix: 'LAZY_CREATE_FAILED: ' },
    { update: true, reason: undefined, prefix: 'REHYDRATE_FAILED: ' },
  ].flatMap(row => [false, true].map(inputNotDispatched => ({ ...row, inputNotDispatched }))))('shows only confirmed update cause in the live summary ($prefix$reason, unsent=$inputNotDispatched)', ({ update, reason, prefix, inputNotDispatched }) => {
    render(<ErrorBanner agentKind="acp" errorReason={reason} error={prefix + (update
      ? ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE : 'The agent process ended unexpectedly.')} inputNotDispatched={inputNotDispatched} onRetry={vi.fn()} />);
    expect(screen.getByText(update
      ? 'chat.errorBanner.acpPluginUpdateInterrupted' : inputNotDispatched
        ? 'chat.errorBanner.messageNotSent' : 'chat.errorBanner.replyFailed')).toBeTruthy();
    expect(screen.queryByText(update
      ? 'chat.errorBanner.replyFailed' : 'chat.errorBanner.acpPluginUpdateInterrupted')).toBeNull();
  });

  const mediaError = 'ACP session/prompt failed (-32603): mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824';

  const unreadable = 'ACP session/prompt failed (-32603): INVALID_ARGUMENT (code 400): Unable to process input: the file or media data is empty, corrupted, or malformed.';

  it.each(['live', 'restored', 'history'])('explains how to recover from unreadable ACP media (%s)', kind => {
    const props = { agentKind: 'acp' as const, sessionSource: 'desktop' as const, errorReason: 'acp-request-failed' };
    const retry = vi.fn();
    render(kind === 'live'
      ? <ErrorBanner {...props} error={unreadable} onRetry={retry} retryText="describe the clip" />
      : kind === 'restored'
        ? <ErrorTailErrorBanner {...props} errorText={unreadable} onContinue={vi.fn()} onDismiss={vi.fn()} />
        : <MemoryRouter><ErrorMessageCard message={unreadable} /></MemoryRouter>);
    expect(screen.getByText('chat.errorBanner.acpUnreadableMedia')).toBeTruthy();
    if (kind === 'live') {
      fireEvent.click(screen.getByRole('button', { name: 'chat.errorBanner.retry' }));
      expect(retry).toHaveBeenCalledExactlyOnceWith('describe the clip');
    }
  });

  it.each(['live', 'restored', 'history'])('directs an unreadable Feishu ACP task to a new session on desktop (%s)', kind => {
    const props = { agentKind: 'acp' as const, sessionSource: 'feishu', errorReason: 'acp-request-failed' };
    const { container } = render(kind === 'live'
      ? <ErrorBanner {...props} error={unreadable} onRetry={vi.fn()} retryText="previous request" />
      : kind === 'restored'
        ? <ErrorTailErrorBanner {...props} errorText={unreadable} onContinue={vi.fn()} onDismiss={vi.fn()} />
        : <MemoryRouter><ErrorMessageCard message={unreadable} sessionSource={props.sessionSource} /></MemoryRouter>);
    expect(container.textContent).toContain('chat.errorBanner.acpUnreadableMediaNewTask');
  });

  it.each([
    [unreadable, 'acp-usage-limit'],
    [unreadable.replace(/Unable to process input:.*/, 'Request contains an invalid argument.'), 'acp-request-failed'],
    [`User quoted: ${unreadable}`, 'acp-request-failed'],
  ])('does not suggest media recovery for %s with reason %s', (error, errorReason) => {
    render(<ErrorBanner agentKind="acp" error={error} errorReason={errorReason} onRetry={vi.fn()} />);
    expect(screen.queryByText('chat.errorBanner.acpUnreadableMedia')).toBeNull();
  });

  it.each(['live', 'restored'])('offers a text continuation for an inline media error without resending the old prompt (%s)', async kind => {
    const retry = vi.fn();
    const resume = vi.fn(async () => {});
    const props = { agentKind: 'acp' as const, sessionSource: 'desktop' as const, errorReason: 'acp-request-failed' };
    render(kind === 'live'
      ? <ErrorBanner {...props} error={mediaError} onRetry={retry} retryText="image prompt" onContinueAfterError={resume} />
      : <ErrorTailErrorBanner {...props} errorText={mediaError} onContinue={resume} onDismiss={vi.fn()} />);
    expect(screen.getByText('chat.errorBanner.acpInlineMediaLimit')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'chat.errorBanner.retry' })).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'chat.errorBanner.continueWithText' })); });
    expect(resume).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
  });

  it.each(['cc', 'codex', 'pi'] as const)('keeps the ordinary tail continuation after switching from ACP to %s', async agentKind => {
    const resume = vi.fn(async () => {});
    render(<ErrorTailErrorBanner agentKind={agentKind} sessionSource="desktop" errorText={mediaError}
      errorReason="acp-request-failed" onContinue={resume} onDismiss={vi.fn()} />);
    expect(screen.getByText('chat.errorBanner.acpInlineMediaLimit')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'chat.errorBanner.continueWithText' })).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'chat.errorBanner.retry' })); });
    expect(resume).toHaveBeenCalledOnce();
  });

  it('does not replay an unresolved or remote ACP media error through ordinary retry', () => {
    const continuation = vi.fn(async () => {});
    const props = { errorText: mediaError, onContinue: continuation, onDismiss: vi.fn() };
    const { rerender } = render(<ErrorTailErrorBanner {...props} />);
    expect(screen.queryByRole('button', { name: 'chat.errorBanner.retry' })).toBeNull();
    rerender(<ErrorTailErrorBanner {...props} agentKind="acp" agentDeviceId="peer" sessionSource="desktop" />);
    expect(screen.queryByRole('button', { name: 'chat.errorBanner.retry' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'chat.errorBanner.continueWithText' })).toBeNull();
    expect(continuation).not.toHaveBeenCalled();
  });

  it('explains inline media history without offering a local action for a remote task or rewriting quota errors', () => {
    const { rerender } = render(<ErrorBanner agentKind="acp" sessionSource="desktop" agentDeviceId="peer"
      error={mediaError} onContinueAfterError={vi.fn()} onRetry={vi.fn()} />);
    expect(screen.getByText('chat.errorBanner.acpInlineMediaLimit')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'chat.errorBanner.continueWithText' })).toBeNull();
    rerender(<MemoryRouter><ErrorMessageCard message={mediaError} /></MemoryRouter>);
    expect(screen.getByText('chat.errorBanner.acpInlineMediaLimit')).toBeTruthy();
    rerender(<ErrorBanner agentKind="acp" sessionSource="desktop" error={mediaError} errorReason="acp-usage-limit" onRetry={vi.fn()} />);
    expect(screen.queryByText('chat.errorBanner.acpInlineMediaLimit')).toBeNull();
  });

  it('localizes Antigravity executor missing-tool-step failures in ErrorBanner and keeps Retry enabled', () => {
    const onRetry = vi.fn();
    render(
      <ErrorBanner
        agentKind="acp"
        errorReason="acp-request-failed"
        error="ACP session/prompt failed (-32603): agent executor error: expected tool step at index 250, got CORTEX_STEP_TYPE_UNSPECIFIED"
        retryText="original"
        onRetry={onRetry}
      />,
    );
    expect(screen.getByText('chat.errorBanner.acpExecutorStepInterrupted')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'chat.errorBanner.retry' }));
    expect(onRetry).toHaveBeenCalledExactlyOnceWith('original');
  });

  it.each([
    ['[SUBSCRIPTION_ACCOUNT_LIMITED] diagnostic', 'limited'],
    ['[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] diagnostic', 'loginRequired'],
    ['The task subscription account requires login or quota reset', 'legacy'],
    ['The agent needs you to sign in before it can start a session', 'loginRequired'],
  ])('localizes subscription startup failure %s', (message, key) => {
    const error = `LAZY_CREATE_FAILED: ${message}`;
    render(<ErrorBanner error={error} retryText="original" onRetry={vi.fn()} agentKind="cc" />);
    expect(screen.getByText(`chat.subscriptionAccountError.${key}`)).toBeTruthy();
    expect(screen.queryByText(error)).toBeNull();
  });

  const engineProvider = 'acp-plugin:ghost-1:agy~ab12cd34';
  const boundProvider = 'acp-plugin:org:example:worker@enterprise';
  const boundEngine: PluginEngineView = {
    key: 'org:example:worker', providerId: 'acp-plugin:org:example:worker',
    ghostId: 'org:example', name: 'Example Worker', harnessId: 'worker',
    availability: { state: 'available' }, models: [], permissionModes: [], defaultPermissionMode: 'ask',
    byokModelRelay: true, boundByokModels: { enterprise: ['test-model'] },
  };
  beforeEach(() => {
    mocks.engines = [{
      ...boundEngine, key: 'ghost-1:agy~ab12cd34', providerId: engineProvider,
      accounts: { methods: [{ id: 'browser', label: 'Browser', kind: 'browser' }] },
    }, boundEngine];
    mocks.settingsHtml = 'settings.html';
  });

  it.each([
    ['settings', 'settings.html', '/plugins?ghost=org%3Aexample&section=settings&device=local'],
    ['details', undefined, '/plugins?ghost=org%3Aexample'],
  ])('opens plugin %s for an engine that manages its own login', (_target, settingsHtml, path) => {
    mocks.settingsHtml = settingsHtml;
    const error = 'LAZY_CREATE_FAILED: The agent needs you to sign in before it can start a session';
    function Where() {
      const { pathname, search } = useLocation();
      return <span>{pathname + search}</span>;
    }
    render(<MemoryRouter><ErrorBanner error={error} providerId={boundProvider} onRetry={vi.fn()} /><Where /></MemoryRouter>);
    expect(screen.getByText('chat.errorBanner.pluginLoginRequired')).toBeTruthy();
    expect(screen.queryByText('chat.subscriptionAccountError.loginRequired')).toBeNull();
    expect(screen.queryByText(error)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'chat.errorBanner.openPluginSettings' }));
    expect(screen.getByText(path)).toBeTruthy();
  });

  it.each([
    ['local settings', true, 'settings.html', 'open-plugin-settings', true],
    ['no settings page', true, undefined, 'open-plugin-settings', false],
    ['remote settings', false, 'settings.html', 'open-plugin-settings', false],
    ['missing action', true, 'settings.html', undefined, false],
  ] as const)('displays the localized plugin message and validates the settings action for %s',
    (_name, canOpenPluginSettings, settingsHtml, action, showSettings) => {
      mocks.settingsHtml = settingsHtml;
      const url = 'https://example.invalid/connection';
      function Location() {
        const { pathname, search } = useLocation();
        return <span>{pathname + search}</span>;
      }
      render(<MemoryRouter>
        <ErrorMessageCard reason="acp-action-required" message="Default guidance"
          providerId={boundProvider} canOpenPluginSettings={canOpenPluginSettings}
          actionRequired={{ action, userMessages: { en: `Review ${url}` } }} onRetry={vi.fn()} />
        <Location />
      </MemoryRouter>);
      expect(screen.getByText(`Example Worker: Review ${url}`)).toBeTruthy();
      expect(screen.queryByRole('link', { name: url })).toBeNull();
      expect(screen.getByRole('button', { name: 'chat.errorBanner.retry' })).toBeTruthy();
      const button = screen.queryByRole('button', { name: 'chat.errorBanner.openNamedPluginSettings' });
      expect(Boolean(button)).toBe(showSettings);
      if (button) {
        fireEvent.click(button);
        expect(screen.getByText('/plugins?ghost=org%3Aexample&section=settings&device=local')).toBeTruthy();
      }
    });

  it('renders acp-policy-refusal directly without retry or model-switch controls', () => {
    render(<MemoryRouter><ErrorMessageCard message="Policy declined this guest turn." reason="acp-policy-refusal"
      providerId={boundProvider} canOpenPluginSettings onRetry={vi.fn()} onReselectFailedModel={vi.fn()} /></MemoryRouter>);
    expect(screen.getByText('Policy declined this guest turn.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'chat.errorBanner.retry' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'chat.errorBanner.chooseAnotherModel' })).toBeNull();
  });

  it('localizes a recorded plugin login error without adding a generic retry', () => {
    render(<MemoryRouter><ErrorMessageCard message="Plugin diagnostic" reason="acp-auth-required"
      providerId={boundProvider} canOpenPluginSettings onRetry={vi.fn()} /></MemoryRouter>);
    expect(screen.getByText('chat.errorBanner.pluginLoginRequired')).toBeTruthy();
    expect(screen.queryByText('Plugin diagnostic')).toBeNull();
    expect(screen.queryByRole('button', { name: 'chat.errorBanner.networkShowRaw' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'chat.errorBanner.retry' })).toBeNull();
    expect(screen.getByRole('button', { name: 'chat.errorBanner.openPluginSettings' })).toBeTruthy();
  });
  it.each([
    ['runtime auth-required', 'The agent needs you to sign in again.', 'acp-auth-required', engineProvider, undefined, true],
    ['startup login-required', 'LAZY_CREATE_FAILED: [SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] diagnostic', undefined, engineProvider, undefined, true],
    ['session open auth-required', 'LAZY_CREATE_FAILED: The agent needs you to sign in before it can start a session', undefined, engineProvider, undefined, true],
    ['source unavailable', 'The current model source is unavailable.', 'provider_auth_or_access', engineProvider, undefined, false],
    ['verification', 'Google account verification is required.', 'acp-auth-required', engineProvider, undefined, false],
    ['shared task', 'The agent needs you to sign in again.', 'acp-auth-required', boundProvider, sharedTaskHostPeer('shared-task', 'owner-device'), false],
    ['remote BYOK task', 'The agent needs you to sign in again.', 'acp-auth-required', boundProvider, 'other-computer', false],
    ['unknown engine', 'LAZY_CREATE_FAILED: [SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] diagnostic', undefined, 'acp-plugin:missing:engine', undefined, true],
    ['remote task', 'The agent needs you to sign in again.', 'acp-auth-required', engineProvider, 'other-computer', false],
    ['built-in provider', 'LAZY_CREATE_FAILED: [SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] diagnostic', undefined, 'anthropic', undefined, false],
  ] as const)('plugin engine sign-in action for %s', (_case, error, reason, providerId, agentDeviceId, offered) => {
    function Where() {
      const location = useLocation();
      return <span data-testid="where">{location.pathname + location.search}</span>;
    }
    render(<MemoryRouter><ErrorBanner error={error} errorReason={reason} providerId={providerId}
      agentDeviceId={agentDeviceId} onRetry={vi.fn()} retryText="original" /><Where /></MemoryRouter>);
    const action = screen.queryByRole('button', { name: 'chat.errorBanner.pluginEngineSignIn' });
    expect(screen.queryByRole('button', { name: 'chat.errorBanner.openPluginSettings' })).toBeNull();
    if (!offered) {
      expect(action).toBeNull();
      return;
    }
    expect(screen.getByText('chat.subscriptionAccountError.loginRequired')).toBeTruthy();
    fireEvent.click(action!);
    expect(screen.getByTestId('where').textContent).toBe(providerId === engineProvider
      ? '/settings?tab=providers&pluginEngine=ghost-1%3Aagy%7Eab12cd34'
      : '/settings?tab=providers&pluginEngine=missing%3Aengine');
  });

  it('localizes the Codex resume preflight marker without exposing the host envelope', () => {
    const error = `LAZY_CREATE_FAILED: ${CODEX_RESUME_NOT_READY_WIRE_MESSAGE}`;
    render(
      <ErrorBanner error={error} retryText="retry this turn" onRetry={vi.fn()} agentKind="codex" />,
    );

    expect(screen.getByText('chat.errorBanner.codexResumeNotReady')).toBeTruthy();
    expect(screen.queryByText(error)).toBeNull();
  });

  it.each(['LAZY_CREATE_FAILED', 'REHYDRATE_FAILED'])('explains the unavailable Pi gateway source after %s', code => {
    const error = `${code}: pi not authenticated: cindy_gateway_key_unavailable`;
    const { rerender } = render(
      <MemoryRouter><ErrorBanner error={error} agentKind="pi" inputNotDispatched onRetry={vi.fn()} /></MemoryRouter>,
    );
    expect(screen.getByText('newChat.sourceDisconnected.description')).toBeTruthy();
    rerender(<MemoryRouter><ErrorMessageCard message={error} /></MemoryRouter>);
    expect(screen.getByText('newChat.sourceDisconnected.description')).toBeTruthy();
    rerender(<MemoryRouter><ErrorBanner error={error + '_unknown'} agentKind="pi" inputNotDispatched onRetry={vi.fn()} /></MemoryRouter>);
    expect(screen.getByText('chat.errorBanner.messageNotSent')).toBeTruthy();
    expect(screen.queryByText('newChat.sourceDisconnected.description')).toBeNull();
  });

  it.each([
    ['codex_shared_auth_link_unavailable', 'chat.errorBanner.codexSharedAuthLinkUnavailable', 'local'],
    ['user_disconnected', 'chat.errorBanner.codexTaskLoginDisconnected', 'browser'],
  ])('opens the expected Codex login for %s', async (reason, message, mode) => {
    const error = `LAZY_CREATE_FAILED: codex not authenticated: ${reason}`;
    render(
      <MemoryRouter>
        <ErrorBanner error={error} retryText="retry this turn" onRetry={vi.fn()} agentKind="codex" />
      </MemoryRouter>,
    );

    expect(screen.getByText(message)).toBeTruthy();
    expect(screen.queryByText('chat.errorBanner.replyFailed')).toBeNull();
    expect(screen.queryByText(error)).toBeNull();
    expect(screen.getByRole('button', { name: 'chat.errorBanner.retry' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'chatgptAuthRecovery.relogin' }));
    await waitFor(() =>
      expect(mocks.triggerLogin).toHaveBeenCalledWith(
        'codex',
        mode === 'browser'
          ? { ownerId: expect.any(String) }
          : { ownerId: expect.any(String), mode },
      ),
    );
  });

  it.each([{ remoteHostId: 'ssh-host' }, { deviceLinkDeviceId: 'device-1' }, { agentDeviceId: 'agent-device' }])(
    'keeps the local recovery action off a remote Codex session (%p)',
    remote => {
      render(
        <ErrorBanner
          error="LAZY_CREATE_FAILED: codex not authenticated: codex_shared_auth_link_unavailable"
          retryText="retry this turn"
          onRetry={vi.fn()}
          agentKind="codex"
          {...remote}
        />,
      );

      expect(screen.getByText('chat.errorBanner.codexSharedAuthLinkUnavailable')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'chatgptAuthRecovery.relogin' })).toBeNull();
    },
  );

  it('keeps the generic copy for an ordinary unauthenticated Codex session', () => {
    render(
      <ErrorBanner
        error="LAZY_CREATE_FAILED: codex not authenticated: no_oauth"
        retryText="retry this turn"
        onRetry={vi.fn()}
        agentKind="codex"
      />,
    );

    expect(screen.queryByText('chat.errorBanner.codexSharedAuthLinkUnavailable')).toBeNull();
    expect(screen.getByText('chat.errorBanner.replyFailed')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'chatgptAuthRecovery.relogin' })).toBeNull();
  });

  it.each([
    [{ providerId: 'openai' }, true],
    [{}, false],
    [{ providerId: 'custom-key' }, false],
    [{ providerId: 'openai', remoteHostId: 'ssh-host' }, false],
    [{ providerId: 'openai', deviceLinkDeviceId: 'device-1' }, false],
    [{ providerId: 'openai', agentDeviceId: 'share:fixture' }, false],
  ] as const)('routes recovery for an unsent Codex input to its model source (%j)', (source, localAction) => {
    function Location() {
      return <output>{useLocation().search}</output>;
    }
    const onRetry = vi.fn();
    render(<MemoryRouter><ErrorBanner error="LAZY_CREATE_FAILED: codex not authenticated: no_oauth"
      agentKind="codex" queuedSendRecovery inputNotDispatched retryText="original message" onRetry={onRetry}
      getRecoveryClientId={() => 'original-id'} {...source} errorSourceProviderId={'providerId' in source ? source.providerId : null}
      failedLocalCodexProviderId={localAction ? 'openai' : undefined} /><Location /></MemoryRouter>);
    expect(screen.getByText('chat.errorBanner.codexStartupAuthBlocked')).toBeTruthy();
    expect(screen.queryByText('newChat.pendingQueue.queued')).toBeNull();
    expect(screen.queryByRole('button', { name: 'chatgptAuthRecovery.relogin' })).toBeNull();
    const settings = screen.queryByRole('button', { name: 'logic.confirm.goToSettings' });
    if (localAction) {
      fireEvent.click(settings!);
      expect(screen.getByText('?tab=providers&connect=openai')).toBeTruthy();
    } else {
      expect(settings).toBeNull();
    }
    expect(onRetry).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'chat.errorBanner.retry' }));
    expect(onRetry.mock.calls).toEqual([['original message', 'original-id']]);
  });

  it.each([{}, { providerId: 'openai', agentDeviceId: 'other-computer' }])(
    'keeps the original authorization guidance after switching to local OpenAI (%j)', original => {
      const props = { agentKind: 'codex', error: 'LAZY_CREATE_FAILED: codex not authenticated: no_oauth',
        inputNotDispatched: true, queuedSendRecovery: true, retryText: 'original', onRetry: vi.fn(),
        failedLocalCodexProviderId: undefined } as const;
      const first = render(<MemoryRouter><ErrorBanner {...props} {...original} /></MemoryRouter>);
      first.unmount();
      render(<MemoryRouter><ErrorBanner {...props} providerId="openai" errorSourceProviderId="openai" /></MemoryRouter>);
      expect(screen.getByText('chat.errorBanner.codexStartupAuthBlocked')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'logic.confirm.goToSettings' })).toBeNull();
    },
  );

  it('shows the authorization guidance for an unsent rehydrate failure and retries the same input', () => {
    const onRetry = vi.fn();
    render(<MemoryRouter><ErrorBanner error="REHYDRATE_FAILED: codex not authenticated: no_oauth"
      agentKind="codex" providerId="openai" errorSourceProviderId="openai" queuedSendRecovery inputNotDispatched
      retryText="original message" onRetry={onRetry} getRecoveryClientId={() => 'original-id'} /></MemoryRouter>);
    expect(screen.getByText('chat.errorBanner.codexStartupAuthBlocked')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'logic.confirm.goToSettings' })).toBeNull();
    expect(onRetry).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'chat.errorBanner.retry' }));
    expect(onRetry.mock.calls).toEqual([['original message', 'original-id']]);
  });

  it.each([
    { error: 'codex not authenticated: no_oauth' },
    { error: 'REHYDRATE_FAILED codex not authenticated: no_oauth' },
    { error: 'upstream: REHYDRATE_FAILED: codex not authenticated: no_oauth' },
    { error: '[IPC_ERROR] REHYDRATE_FAILED: codex not authenticated: no_oauth' },
    { error: 'REHYDRATE_FAILED: codex not authenticated: no_oauth (retry)' },
    { error: 'REHYDRATE_FAILED: codex not authenticated: no_credentials' },
    { error: 'RESTART_FAILED: codex not authenticated: no_oauth' },
    { error: 'REHYDRATE_FAILED: codex not authenticated: no_oauth', inputNotDispatched: false },
    { error: 'REHYDRATE_FAILED: codex not authenticated: no_oauth', isRecoverable: true },
    { error: 'REHYDRATE_FAILED: codex not authenticated: no_oauth', agentKind: 'pi' as const },
  ])('does not infer startup authorization guidance from %j', props => {
    render(<MemoryRouter><ErrorBanner agentKind="codex" inputNotDispatched queuedSendRecovery
      retryText="original message" onRetry={vi.fn()} {...props} /></MemoryRouter>);
    expect(screen.queryByText('chat.errorBanner.codexStartupAuthBlocked')).toBeNull();
  });

  it('replaces an unsettled account boundary error with retry guidance', () => {
    const error =
      'LAZY_CREATE_FAILED: Ghost skill projection is not stable for the active owner';
    const onRetry = vi.fn();
    render(
      <ErrorBanner error={error} retryText="retry this turn" onRetry={onRetry} agentKind="codex" />,
    );

    expect(screen.getByText('chat.errorBanner.accountBoundaryPending')).toBeTruthy();
    expect(screen.queryByText(error)).toBeNull();
    expect(screen.getByRole('button', { name: 'chat.errorBanner.retry' })).toBeTruthy();
  });

  it('uses cause-neutral Codex app-server retirement copy and does not suggest switching models', () => {
    render(
      <ErrorBanner
        error="app-server force-retired: Codex desktop auth login"
        errorReason="app-server-force-retired"
        retryText="retry this turn"
        onRetry={vi.fn()}
        agentKind="codex"
        modelId="codex/gpt-5.6-sol"
      />,
    );

    expect(screen.getByText('chat.errorBanner.codexAppServerRetired')).toBeTruthy();
    expect(screen.queryByText('chat.errorBanner.codexAppServerRestarted')).toBeNull();
    expect(screen.queryByText('app-server force-retired: Codex desktop auth login')).toBeNull();
    expect(screen.getByRole('button', { name: 'chat.errorBanner.retry' })).toBeTruthy();
  });

  it.each([
    { label: 'SSH', remoteHostId: 'ssh-1' },
    { label: 'device-link', deviceLinkDeviceId: 'device-1' },
  ])(
    'uses neutral force-retired copy for $label Codex sessions',
    ({ remoteHostId, deviceLinkDeviceId }) => {
      render(
        <ErrorBanner
          error="app-server force-retired: CodexAgent auth invalidated: remote credentials changed"
          errorReason="app-server-force-retired"
          retryText="retry this turn"
          onRetry={vi.fn()}
          agentKind="codex"
          modelId="gpt-5.6-sol"
          remoteHostId={remoteHostId}
          deviceLinkDeviceId={deviceLinkDeviceId}
        />,
      );

      expect(screen.getByText('chat.errorBanner.codexAppServerRetired')).toBeTruthy();
      expect(screen.queryByText('chat.errorBanner.codexAppServerRestarted')).toBeNull();
      expect(screen.getByRole('button', { name: 'chat.errorBanner.retry' })).toBeTruthy();
    },
  );

  it('opens ChatGPT App without starting Cindy OAuth for an invalidated system-shared login', async () => {
    mocks.getState.mockResolvedValue({
      authenticated: false,
      errorReason: 'token_revoked',
      credentialScope: 'system-shared',
    });
    render(
      <ErrorBanner
        error="token_revoked"
        retryText="retry this turn"
        onRetry={vi.fn()}
        agentKind="codex"
        modelId="gpt-5.4"
        providerId="openai"
      />,
    );

    expect(await screen.findByText('chatgptAuthRecovery.systemSharedInvalidated')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'chatgptAuthRecovery.openApp' }));

    await waitFor(() => expect(mocks.openChatGPTApp).toHaveBeenCalledOnce());
    expect(mocks.triggerLogin).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'chat.errorBanner.retry' })).toBeNull();
  });

  it('keeps the recovery action disabled until the credential source is known', async () => {
    const initialState = deferred<AuthStateChangedPayload>();
    mocks.getState.mockImplementationOnce(() => initialState.promise);
    render(
      <ErrorBanner
        error="token_revoked"
        retryText="retry this turn"
        onRetry={vi.fn()}
        agentKind="codex"
        modelId="gpt-5.4"
        providerId="openai"
      />,
    );

    const checkingButton = screen.getByRole('button', {
      name: 'chatgptAuthRecovery.checking',
    }) as HTMLButtonElement;
    expect(checkingButton.disabled).toBe(true);
    fireEvent.click(checkingButton);
    expect(mocks.triggerLogin).not.toHaveBeenCalled();
    expect(mocks.openChatGPTApp).not.toHaveBeenCalled();

    await act(async () => {
      initialState.resolve({
        agentKind: 'codex',
        authenticated: false,
        errorReason: 'token_revoked',
        credentialScope: 'system-shared',
      });
      await initialState.promise;
    });
    expect(await screen.findByRole('button', { name: 'chatgptAuthRecovery.openApp' })).toBeTruthy();
  });

  it('does not restore retry on a fresh mount until the replacement account probe succeeds', async () => {
    const verification = deferred<{ rateLimits: null; resetOffer: null }>();
    mocks.getState
      .mockResolvedValueOnce({
        authenticated: true,
        identity: 'user@example.com',
        authSource: 'oauth',
        credentialScope: 'system-shared',
        recoveryRequiredReason: 'token_revoked',
      })
      .mockResolvedValueOnce({
        authenticated: true,
        identity: 'user@example.com',
        authSource: 'oauth',
        credentialScope: 'system-shared',
      });
    mocks.getCodexRateLimits.mockImplementationOnce(() => verification.promise);
    render(
      <ErrorBanner
        error="token_revoked"
        retryText="retry this turn"
        onRetry={vi.fn()}
        agentKind="codex"
        modelId="gpt-5.4"
        providerId="openai"
      />,
    );

    expect(await screen.findByText('chatgptAuthRecovery.systemSharedInvalidated')).toBeTruthy();
    expect(screen.queryByText('chatgptAuthRecovery.recovered')).toBeNull();
    expect(screen.queryByRole('button', { name: 'chat.errorBanner.retry' })).toBeNull();

    await act(async () => {
      verification.resolve({ rateLimits: null, resetOffer: null });
      await verification.promise;
    });
    expect(await screen.findByText('chatgptAuthRecovery.recovered')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'chat.errorBanner.retry' })).toBeTruthy();
  });

  it('opens the ChatGPT App instead of starting Cindy OAuth for system-shared recovery', async () => {
    mocks.getState.mockResolvedValue({
      authenticated: false,
      errorReason: 'token_revoked',
      credentialScope: 'system-shared',
    });
    render(
      <ErrorBanner
        error="token_revoked"
        retryText="retry this turn"
        onRetry={vi.fn()}
        agentKind="codex"
        modelId="gpt-5.4"
        providerId="openai"
      />,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'chatgptAuthRecovery.openApp' }));

    await waitFor(() => expect(mocks.openChatGPTApp).toHaveBeenCalledOnce());
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(mocks.triggerLogin).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'chatgptAuthRecovery.openApp' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'chat.errorBanner.retry' })).toBeNull();
  });

  it('does not start Cindy OAuth after opening ChatGPT App for system-shared recovery', async () => {
    mocks.getState.mockResolvedValue({
      authenticated: false,
      errorReason: 'token_revoked',
      credentialScope: 'system-shared',
    });
    render(
      <ErrorBanner
        error="token_revoked"
        retryText="retry this turn"
        onRetry={vi.fn()}
        agentKind="codex"
        modelId="gpt-5.4"
        providerId="openai"
      />,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'chatgptAuthRecovery.openApp' }));

    await waitFor(() => expect(mocks.openChatGPTApp).toHaveBeenCalledOnce());
    expect(mocks.triggerLogin).not.toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'chatgptAuthRecovery.openApp' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'chat.errorBanner.retry' })).toBeNull();
  });

  it('uses Cindy OAuth for an invalidated instance-isolated login', async () => {
    mocks.getState.mockResolvedValue({
      authenticated: false,
      errorReason: 'token_revoked',
      credentialScope: 'instance-isolated',
    });
    render(
      <ErrorBanner
        error="token_revoked"
        retryText="retry this turn"
        onRetry={vi.fn()}
        agentKind="codex"
        modelId="gpt-5.4"
        providerId="openai"
      />,
    );

    expect(await screen.findByText('chatgptAuthRecovery.instanceIsolatedInvalidated')).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: 'chatgptAuthRecovery.relogin' }));

    await waitFor(() => expect(mocks.triggerLogin).toHaveBeenCalledOnce());
    expect(mocks.openChatGPTApp).not.toHaveBeenCalled();
  });

  it('waits for an explicit inline action and restores retry after success', async () => {
    const { rerender } = render(
      <ErrorBanner
        error="refresh_token_reused"
        retryText="retry this turn"
        onRetry={vi.fn()}
        agentKind="codex"
        modelId="gpt-5.4"
        providerId="openai"
      />,
    );

    expect(screen.getByText('chatgptAuthRecovery.unknownInvalidated')).toBeTruthy();
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.triggerLogin).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'chat.errorBanner.retry' })).toBeNull();

    fireEvent.click(await screen.findByRole('button', { name: 'chatgptAuthRecovery.relogin' }));

    await waitFor(() =>
      expect(mocks.triggerLogin).toHaveBeenCalledWith(
        'codex',
        expect.objectContaining({ ownerId: expect.any(String) }),
      ),
    );
    expect(mocks.confirm).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith('logic.toasts.codexConnected'),
    );
    expect(await screen.findByText('chatgptAuthRecovery.recovered')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'chat.errorBanner.retry' })).toBeTruthy();

    act(() => {
      emitCodexStateChanged({ authenticated: false, errorReason: 'token_invalidated' });
      rerender(
        <ErrorBanner
          error="token_invalidated"
          retryText="retry another turn"
          onRetry={vi.fn()}
          agentKind="codex"
          modelId="gpt-5.4"
          providerId="openai"
        />,
      );
    });
    expect(screen.getByText('chatgptAuthRecovery.unknownInvalidated')).toBeTruthy();
    expect(screen.queryByText('chatgptAuthRecovery.recovered')).toBeNull();
    expect(screen.queryByRole('button', { name: 'chat.errorBanner.retry' })).toBeNull();
  });

  it('keeps the reconnect action after user cancellation without showing an error toast', async () => {
    mocks.triggerLogin.mockResolvedValue({
      authenticated: false,
      errorReason: 'login_cancelled',
    });
    render(
      <ErrorBanner
        error="token_revoked"
        retryText="retry this turn"
        onRetry={vi.fn()}
        agentKind="codex"
        modelId="gpt-5.4"
      />,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'chatgptAuthRecovery.relogin' }));

    await waitFor(() =>
      expect(mocks.triggerLogin).toHaveBeenCalledWith(
        'codex',
        expect.objectContaining({ ownerId: expect.any(String) }),
      ),
    );
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(screen.getByText('chatgptAuthRecovery.unknownInvalidated')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'chatgptAuthRecovery.relogin' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'chat.errorBanner.retry' })).toBeNull();
  });

  it('keeps the reconnect action and shows actionable copy after timeout', async () => {
    mocks.triggerLogin.mockResolvedValue({
      authenticated: false,
      errorReason: 'login_timeout',
    });
    render(
      <ErrorBanner
        error="token_invalidated"
        retryText="retry this turn"
        onRetry={vi.fn()}
        agentKind="codex"
        modelId="gpt-5.4"
      />,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'chatgptAuthRecovery.relogin' }));

    await waitFor(() => {
      expect(mocks.toastError).toHaveBeenCalledWith('settings.connections.codex.toast.loginFailed');
    });
    expect(screen.getByText('chatgptAuthRecovery.unknownInvalidated')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'chatgptAuthRecovery.relogin' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'chat.errorBanner.retry' })).toBeNull();
  });

  it('uses the same inline recovery for Claude models backed by ChatGPT', async () => {
    render(
      <ErrorBanner
        error="bridge auth unavailable for chatgpt/ (subscription login may have expired)"
        retryText="retry this turn"
        onRetry={vi.fn()}
        agentKind="cc"
        modelId="chatgpt/gpt-5.4"
      />,
    );

    expect(screen.getByText('chatgptAuthRecovery.unknownInvalidated')).toBeTruthy();
    expect(mocks.confirm).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: 'chatgptAuthRecovery.relogin' }));

    await waitFor(() =>
      expect(mocks.triggerLogin).toHaveBeenCalledWith(
        'codex',
        expect.objectContaining({ ownerId: expect.any(String) }),
      ),
    );
    expect(await screen.findByText('chatgptAuthRecovery.recovered')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'chat.errorBanner.retry' })).toBeTruthy();
  });

  it('classifies the wrapped thread/resume refresh-token failure as reconnect, not retry', async () => {
    render(
      <ErrorBanner
        error="LAZY_CREATE_FAILED: Failed to resume Codex thread: Error: codex app-server thread/resume error -32600: failed to load configuration: Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again."
        retryText="retry this turn"
        onRetry={vi.fn()}
        agentKind="codex"
        modelId="gpt-5.4"
        providerId="openai"
      />,
    );

    expect(screen.getByText('chatgptAuthRecovery.unknownInvalidated')).toBeTruthy();
    expect(await screen.findByRole('button', { name: 'chatgptAuthRecovery.relogin' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'chat.errorBanner.retry' })).toBeNull();
  });

  it('does not classify a non-OpenAI provider error as ChatGPT reconnect', () => {
    render(
      <ErrorBanner
        error="token_revoked"
        retryText="retry this turn"
        onRetry={vi.fn()}
        agentKind="codex"
        modelId="xai/grok-4"
        providerId="xai"
      />,
    );

    expect(screen.getByText('chat.errorBanner.replyFailed')).toBeTruthy();
    expect(screen.queryByText('token_revoked')).toBeNull();
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    expect(screen.getByText('token_revoked')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'chatgptAuthRecovery.relogin' })).toBeNull();
    expect(screen.getByRole('button', { name: 'chat.errorBanner.retry' })).toBeTruthy();
    expect(mocks.getState).not.toHaveBeenCalled();
    expect(mocks.stateChangedListeners.size).toBe(0);
  });

  it('does not redirect an explicit custom provider OAuth failure to ChatGPT reconnect', () => {
    render(
      <ErrorBanner
        error="token_revoked"
        retryText="retry this turn"
        onRetry={vi.fn()}
        agentKind="codex"
        modelId="custom-model"
        providerId="custom-oauth"
      />,
    );

    expect(screen.getByText('chat.errorBanner.replyFailed')).toBeTruthy();
    expect(screen.queryByText('token_revoked')).toBeNull();
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    expect(screen.getByText('token_revoked')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'chatgptAuthRecovery.relogin' })).toBeNull();
    expect(screen.getByRole('button', { name: 'chat.errorBanner.retry' })).toBeTruthy();
    expect(mocks.getState).not.toHaveBeenCalled();
    expect(mocks.stateChangedListeners.size).toBe(0);
  });

  it.each([
    {
      label: 'device-link Codex',
      agentKind: 'codex' as const,
      error: 'token_invalidated',
      modelId: 'gpt-5.4',
      providerId: 'openai',
      deviceLinkDeviceId: 'device-1',
    },
    {
      label: 'device-link Claude ChatGPT bridge',
      agentKind: 'cc' as const,
      error: 'bridge auth unavailable for chatgpt/ (subscription login may have expired)',
      modelId: 'chatgpt/gpt-5.4',
      providerId: 'openai',
      deviceLinkDeviceId: 'device-1',
    },
    {
      label: 'SSH Claude ChatGPT bridge',
      agentKind: 'cc' as const,
      error: 'bridge auth unavailable for chatgpt/ (subscription login may have expired)',
      modelId: 'chatgpt/gpt-5.4',
      providerId: 'openai',
      remoteHostId: 'ssh-1',
    },
  ])('does not reconnect the controller for a $label failure', (props) => {
    render(<ErrorBanner {...props} retryText="retry this turn" onRetry={vi.fn()} />);

    expect(screen.getByText('chat.errorBanner.replyFailed')).toBeTruthy();
    expect(screen.queryByText(props.error)).toBeNull();
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    expect(screen.getByText(props.error)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'chatgptAuthRecovery.relogin' })).toBeNull();
    expect(screen.getByRole('button', { name: 'chat.errorBanner.retry' })).toBeTruthy();
    expect(mocks.getState).not.toHaveBeenCalled();
    expect(mocks.stateChangedListeners.size).toBe(0);
    if (props.agentKind === 'codex') {
      expect(mocks.runtimeRoute).toHaveBeenLastCalledWith({ enabled: false });
    }
  });

  it('restores retry after reconnect succeeds from the settings auth hook', async () => {
    const settingsAuth = renderHook(() => useCodexAuth());
    render(
      <ErrorBanner
        error="refresh_token_reused"
        retryText="retry this turn"
        onRetry={vi.fn()}
        agentKind="codex"
        modelId="gpt-5.4"
      />,
    );

    await waitFor(() => expect(settingsAuth.result.current.state.kind).toBe('reconnect-required'));
    expect(screen.getByText('chatgptAuthRecovery.unknownInvalidated')).toBeTruthy();
    expect(mocks.triggerLogin).not.toHaveBeenCalled();

    await act(async () => {
      await expect(settingsAuth.result.current.triggerLogin()).resolves.toBe('authenticated');
    });

    expect(await screen.findByText('chatgptAuthRecovery.recovered')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'chat.errorBanner.retry' })).toBeTruthy();
    expect(mocks.triggerLogin).toHaveBeenCalledOnce();
  });

  it('does not reuse recovered state after auth observation was disabled by another error', async () => {
    const refreshedState = deferred<AuthStateChangedPayload>();
    mocks.getState
      .mockResolvedValueOnce({
        authenticated: true,
        identity: 'user@example.com',
        authSource: 'oauth',
      })
      .mockResolvedValueOnce({
        authenticated: true,
        identity: 'user@example.com',
        authSource: 'oauth',
      })
      .mockImplementationOnce(() => refreshedState.promise);
    const { rerender } = render(
      <ErrorBanner
        error="refresh_token_reused"
        retryText="retry this turn"
        onRetry={vi.fn()}
        agentKind="codex"
        modelId="gpt-5.4"
      />,
    );

    expect(await screen.findByText('chatgptAuthRecovery.recovered')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'chat.errorBanner.retry' })).toBeTruthy();

    rerender(
      <ErrorBanner
        error="unrelated failure"
        retryText="retry this turn"
        onRetry={vi.fn()}
        agentKind="codex"
        modelId="gpt-5.4"
      />,
    );
    expect(mocks.stateChangedListeners.size).toBe(0);
    emitCodexStateChanged({ authenticated: false, errorReason: 'token_revoked' });

    rerender(
      <ErrorBanner
        error="token_revoked"
        retryText="retry another turn"
        onRetry={vi.fn()}
        agentKind="codex"
        modelId="gpt-5.4"
      />,
    );

    expect(screen.getByText('chatgptAuthRecovery.unknownInvalidated')).toBeTruthy();
    expect(screen.queryByText('chatgptAuthRecovery.recovered')).toBeNull();
    expect(screen.queryByRole('button', { name: 'chat.errorBanner.retry' })).toBeNull();

    await act(async () => {
      refreshedState.resolve({
        agentKind: 'codex',
        authenticated: false,
        errorReason: 'token_revoked',
      });
      await refreshedState.promise;
    });
    expect(screen.getByText('chatgptAuthRecovery.unknownInvalidated')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'chat.errorBanner.retry' })).toBeNull();
  });

  it('joins an OAuth flow already started from the settings auth hook', async () => {
    const login = deferred<{ authenticated: boolean; authSource: 'oauth' }>();
    mocks.triggerLogin.mockImplementation(() => login.promise);
    const settingsAuth = renderHook(() => useCodexAuth());
    await waitFor(() => expect(settingsAuth.result.current.state.kind).toBe('reconnect-required'));

    let settingsOutcome!: ReturnType<typeof settingsAuth.result.current.triggerLogin>;
    act(() => {
      settingsOutcome = settingsAuth.result.current.triggerLogin();
    });

    render(
      <ErrorBanner
        error="refresh_token_reused"
        retryText="retry this turn"
        onRetry={vi.fn()}
        agentKind="codex"
        modelId="gpt-5.4"
      />,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'chatgptAuthRecovery.relogin' }));

    await waitFor(() => expect(mocks.triggerLogin).toHaveBeenCalledOnce());
    await act(async () => {
      mocks.getState.mockResolvedValue({ authenticated: true, authSource: 'oauth' });
      emitCodexStateChanged({ authenticated: true, authSource: 'oauth' });
      login.resolve({ authenticated: true, authSource: 'oauth' });
      await expect(settingsOutcome).resolves.toBe('authenticated');
    });

    expect(await screen.findByText('chatgptAuthRecovery.recovered')).toBeTruthy();
    expect(mocks.triggerLogin).toHaveBeenCalledWith(
      'codex',
      expect.objectContaining({ ownerId: expect.any(String) }),
    );
  });

  it('cancels an owned reconnect when its prompt owner unmounts', async () => {
    const login = deferred<AuthStateChangedPayload>();
    mocks.triggerLogin.mockImplementation(() => login.promise);
    const prompt = renderHook(() => useCodexSessionExpiredPrompt({ confirmBeforeLogin: false }));

    act(() => {
      expect(prompt.result.current('token_revoked')).toBe(true);
    });
    await waitFor(() =>
      expect(mocks.triggerLogin).toHaveBeenCalledWith(
        'codex',
        expect.objectContaining({ ownerId: expect.any(String) }),
      ),
    );

    prompt.unmount();
    expect(mocks.cancelLogin).toHaveBeenCalledOnce();
    expect(mocks.cancelLogin).toHaveBeenCalledWith('codex', {
      releaseOwner: true,
      ownerId: expect.any(String),
    });

    await act(async () => {
      login.resolve({
        agentKind: 'codex',
        authenticated: false,
        errorReason: 'login_cancelled',
      });
      await login.promise;
    });
  });

  it('does not start reconnect after unmount while confirmation is pending', async () => {
    const confirmation = deferred<boolean>();
    mocks.confirm.mockImplementationOnce(() => confirmation.promise);
    const prompt = renderHook(() => useCodexSessionExpiredPrompt());

    act(() => {
      expect(prompt.result.current('token_revoked')).toBe(true);
    });
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledOnce());

    prompt.unmount();
    await act(async () => {
      confirmation.resolve(true);
      await confirmation.promise;
    });

    expect(mocks.triggerLogin).not.toHaveBeenCalled();
    expect(mocks.cancelLogin).not.toHaveBeenCalled();
  });

  it('uses the existing single confirmation before opening ChatGPT App for voice recovery', async () => {
    mocks.getState.mockResolvedValue({
      authenticated: false,
      errorReason: 'token_revoked',
      credentialScope: 'system-shared',
    });
    const prompt = renderHook(() => useCodexSessionExpiredPrompt());

    act(() => {
      expect(prompt.result.current('token_revoked')).toBe(true);
    });

    await waitFor(() =>
      expect(mocks.confirmThree).toHaveBeenCalledWith({
        title: 'chatgptAuthRecovery.title',
        description: 'chatgptAuthRecovery.systemSharedInvalidated',
        confirmText: 'chatgptAuthRecovery.openApp',
        tertiaryText: 'chatgptAuthRecovery.relogin',
        cancelText: 'chatgptAuthRecovery.later',
        maxWidth: 520,
        autoFocusConfirm: true,
      }),
    );
    await waitFor(() => expect(mocks.openChatGPTApp).toHaveBeenCalledOnce());
    expect(mocks.triggerLogin).not.toHaveBeenCalled();
  });

  it('cleans the inline lease so the same voice error can recover again', async () => {
    mocks.getState.mockResolvedValue({
      authenticated: false,
      errorReason: 'token_revoked',
      credentialScope: 'system-shared',
    });
    const onInlineRecoveryRequired = vi.fn();
    const onPromptClosed = vi.fn();
    const prompt = renderHook(() =>
      useCodexSessionExpiredPrompt({
        onInlineRecoveryRequired,
        onPromptClosed,
      }),
    );

    act(() => {
      expect(prompt.result.current('token_revoked')).toBe(true);
    });

    await waitFor(() =>
      expect(onInlineRecoveryRequired).toHaveBeenCalledWith('token_revoked', 'system-shared'),
    );
    expect(onPromptClosed).toHaveBeenCalledOnce();

    act(() => {
      expect(prompt.result.current('token_revoked')).toBe(true);
    });
    await waitFor(() => expect(onInlineRecoveryRequired).toHaveBeenCalledTimes(2));
    expect(onPromptClosed).toHaveBeenCalledTimes(2);
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.confirmThree).not.toHaveBeenCalled();
    expect(mocks.openChatGPTApp).not.toHaveBeenCalled();
  });

  it('offers only the ChatGPT App when dev policy blocks OAuth writes', async () => {
    mocks.getState.mockResolvedValue({
      authenticated: false,
      errorReason: 'token_revoked',
      credentialScope: 'system-shared',
      oauthWritesBlocked: true,
    });
    const prompt = renderHook(() => useCodexSessionExpiredPrompt());

    act(() => {
      expect(prompt.result.current('token_revoked')).toBe(true);
    });

    await waitFor(() => expect(mocks.openChatGPTApp).toHaveBeenCalledOnce());
    expect(mocks.triggerLogin).not.toHaveBeenCalled();
  });

  it('starts Cindy login when an authenticated system-shared hint cannot be verified', async () => {
    mocks.getState.mockResolvedValue({
      authenticated: true,
      identity: 'user@example.com',
      authSource: 'oauth',
      credentialScope: 'system-shared',
    });
    mocks.getCodexRateLimits.mockRejectedValueOnce(new Error('network unavailable'));
    const prompt = renderHook(() => useCodexSessionExpiredPrompt());

    act(() => {
      expect(prompt.result.current('token_revoked')).toBe(true);
    });

    await waitFor(() =>
      expect(mocks.confirmThree).toHaveBeenCalledWith({
        title: 'chatgptAuthRecovery.title',
        description: 'chatgptAuthRecovery.systemSharedInvalidated',
        confirmText: 'chatgptAuthRecovery.openApp',
        tertiaryText: 'chatgptAuthRecovery.relogin',
        cancelText: 'chatgptAuthRecovery.later',
        maxWidth: 520,
        autoFocusConfirm: true,
      }),
    );
    await waitFor(() => expect(mocks.openChatGPTApp).toHaveBeenCalledOnce());
    expect(mocks.triggerLogin).not.toHaveBeenCalled();
  });

  it('localizes malformed tool markup in live and historical errors', () => {
    const message = '模型输出了格式错误的工具调用块';
    render(
      <>
        <ErrorBanner error={message} errorReason="malformed-tool-markup" onRetry={vi.fn()} />
        <ErrorMessageCard message={message} reason="malformed-tool-markup" />
      </>,
    );
    expect(screen.getAllByText('logic.errors.malformedToolMarkup')).toHaveLength(2);
    expect(screen.queryByText(message)).toBeNull();
  });

  it('localizes event-loop terminal errors from the stable reason key', () => {
    render(
      <ErrorBanner
        error="Session event loop stopped unexpectedly without a terminal event"
        errorReason="session_event_loop_crashed"
        retryText="retry this turn"
        onRetry={vi.fn()}
      />,
    );

    expect(screen.getByText('logic.errors.sessionInterrupted')).toBeTruthy();
    expect(
      screen.queryByText('Session event loop stopped unexpectedly without a terminal event'),
    ).toBeNull();
  });

  it('localizes tool-loop terminal errors and keeps guard details out of the copy', () => {
    const raw = '上游模型 m 连续 3 次 Edit 调用因同类参数错误(missing_required_field)被拒';
    render(
      <ErrorBanner
        error={raw}
        errorReason="tool_use_loop_detected"
        toolLoop={{ kind: 'contract', count: 3 }}
        retryText="retry this turn"
        onRetry={vi.fn()}
      />,
    );

    expect(screen.getByText('logic.errors.toolUseLoopDetectedWithCount')).toBeTruthy();
    expect(screen.queryByText(raw)).toBeNull();
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    expect(document.querySelector('pre')?.textContent).toBe(raw);
  });

  it('shows failed tool and invalid-args reason in expandable tool-loop details', () => {
    render(
      <ErrorBanner
        error="tool_use_loop_detected: missing_required_field PRIVATE_RAW"
        errorReason="tool_use_loop_detected"
        toolLoop={{
          kind: 'consecutive',
          count: 4,
          invalidArgs: {
            toolName: 'mcp:cindy_helper:call_tool',
            errorCode: 'INVALID_ARGS',
            missing: ['args'],
            hint: 'PRIVATE_HINT',
            sessionId: 'PRIVATE_SESSION',
          },
        } as never}
        retryText="retry this turn"
        onRetry={vi.fn()}
      />,
    );

    expect(screen.getByText('logic.errors.toolUseLoopDetectedConsecutiveWithCount')).toBeTruthy();
    expect(screen.queryByText(/mcp:cindy_helper:call_tool/)).toBeNull();
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    const details = document.querySelector('pre')?.textContent ?? '';
    expect(details).toContain('mcp:cindy_helper:call_tool');
    expect(details).toContain('INVALID_ARGS');
    expect(details).toContain('args');
    expect(details).not.toContain('PRIVATE_');
    expect(details).not.toContain('missing_required_field');
  });

  it('describes a detection-window loop count instead of calling it failures', () => {
    render(
      <ErrorBanner
        error="tool_use_loop_detected: pingpong"
        errorReason="tool_use_loop_detected"
        toolLoop={{ kind: 'pingpong', count: 12 }}
        retryText="retry this turn"
        onRetry={vi.fn()}
      />,
    );

    expect(screen.getByText('logic.errors.toolUseLoopDetectedPingPongWithCount')).toBeTruthy();
    expect(screen.queryByText('logic.errors.toolUseLoopDetectedWithCount')).toBeNull();
  });

  it('counts down a Gemini minute limit from the host deadline and clears the countdown on cancellation', () => {
    vi.useFakeTimers();
    try {
      const error = JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED',
      message: 'Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_paid_tier_input_token_count. Generate content input tokens per minute limit exceeded. Please retry in 56.6s.' } });
      const props = { error, agentKind: 'pi' as const, retryText: 'hello', onRetry: vi.fn(), onCancelUsageLimitWait: vi.fn() };
      const { rerender } = render(<ErrorBanner {...props} usageLimitWait={{ resumeAt: Date.now() + 56_599 }} />);
      expect(screen.getByText('chat.geminiRateLimit.title')).toBeTruthy();
      expect(screen.getByText('chat.geminiRateLimit.retryIn 57')).toBeTruthy();
      act(() => vi.advanceTimersByTime(1000));
      expect(screen.getByText('chat.geminiRateLimit.retryIn 56')).toBeTruthy();
      rerender(<ErrorBanner {...props} usageLimitWait={null} errorReason="gemini-input-retry-exhausted" />);
      expect(screen.queryByText(/chat.geminiRateLimit.retryIn/)).toBeNull();
      expect(screen.getByText('chat.geminiRateLimit.exhausted')).toBeTruthy();
    } finally { vi.useRealTimers(); }
  });

  it('shows the automatic continuation time and a cancel action only while waiting', () => {
    const onCancelUsageLimitWait = vi.fn();
    const { rerender } = render(
      <ErrorBanner
        error="usageLimitExceeded"
        retryText="retry this turn"
        onRetry={vi.fn()}
        agentKind="codex"
        usageLimitWait={{ resumeAt: Date.now() + 60 * 60 * 1000 }}
        onCancelUsageLimitWait={onCancelUsageLimitWait}
        usageLimitRecovery={{ resetAtMs: null, isAccountUsageLimit: true }}
      />,
    );

    expect(screen.getByText('chat.errorBanner.codexUsageLimit')).toBeTruthy();
    expect(screen.getByText('chat.errorBanner.usageLimitAutoContinueAt')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'chat.errorBanner.retry' })).toBeTruthy();
    fireEvent.click(
      screen.getByRole('button', { name: 'chat.errorBanner.usageLimitAutoContinueCancel' }),
    );
    expect(onCancelUsageLimitWait).toHaveBeenCalledOnce();

    rerender(
      <ErrorBanner
        error="usageLimitExceeded"
        retryText="retry this turn"
        onRetry={vi.fn()}
        agentKind="codex"
        usageLimitWait={null}
        onCancelUsageLimitWait={onCancelUsageLimitWait}
      />,
    );
    expect(screen.queryByText('chat.errorBanner.usageLimitAutoContinueAt')).toBeNull();
    expect(
      screen.queryByRole('button', { name: 'chat.errorBanner.usageLimitAutoContinueCancel' }),
    ).toBeNull();
  });

  it('shows network-recovery auto-continue copy for network and remote-device waits while keeping manual Retry and Cancel', () => {
    const onCancel = vi.fn();
    const { rerender } = render(
      <ErrorBanner
        error="Configured outbound proxy http://127.0.0.1:54620 is unreachable (ECONNREFUSED)."
        retryText="retry this turn"
        onRetry={vi.fn()}
        agentKind="codex"
        networkRecoveryWait={{ expiresAt: Date.now() + 3_600_000, reason: 'network' }}
        onCancelUsageLimitWait={onCancel}
      />,
    );

    expect(screen.getByText('chat.errorBanner.networkRecoveryAutoContinue')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'chat.errorBanner.retry' })).toBeTruthy();
    fireEvent.click(
      screen.getByRole('button', { name: 'chat.errorBanner.usageLimitAutoContinueCancel' }),
    );
    expect(onCancel).toHaveBeenCalledOnce();

    rerender(
      <ErrorBanner
        error="[REMOTE_AGENT_DEVICE_UNREACHABLE] Computer is offline"
        retryText="retry this turn"
        onRetry={vi.fn()}
        agentKind="codex"
        networkRecoveryWait={{ expiresAt: Date.now() + 3_600_000, reason: 'remote-device' }}
        onCancelUsageLimitWait={onCancel}
      />,
    );
    expect(screen.getByText('chat.errorBanner.networkRecoveryRemoteDeviceAutoContinue')).toBeTruthy();
  });

  it.each([[true, 1], [false, 0]] as const)('retries through the existing path only after a model group switch applied=%s', async (applied, retries) => {
    const retry = vi.fn();
    const onSwitch = vi.fn(async () => applied);
    render(<ErrorBanner error="usageLimitExceeded" retryText="retry this turn" onRetry={retry} agentKind="cc"
      usageLimitWait={{ resumeAt: Date.now() + 60 * 60 * 1000 }} onCancelUsageLimitWait={vi.fn()}
      usageLimitRecovery={{ resetAtMs: null, isAccountUsageLimit: true }}
      modelGroupSwitch={{ label: 'modelGroups.switchOffer.action', onSwitch }} />);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'modelGroups.switchOffer.action' })));
    expect(onSwitch).toHaveBeenCalledOnce();
    expect(retry).toHaveBeenCalledTimes(retries);
    if (retries) expect(retry).toHaveBeenCalledWith('retry this turn');
    expect(screen.getByText('chat.errorBanner.usageLimitAutoContinueAt')).toBeTruthy();
  });

  it('does not resume the turn from retry while a plugin group switch is still continuing it', async () => {
    let finishSwitch!: (switched: boolean) => void;
    const onSwitch = vi.fn(() => new Promise<boolean>(resolve => { finishSwitch = resolve; }));
    const retry = vi.fn();
    render(<ErrorBanner error="Something went wrong" retryText="retry this turn" onRetry={retry} agentKind="acp"
      providerGroupSwitch={{ label: 'providerGroup.pluginSwitchContinue', onSwitch }} />);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'providerGroup.pluginSwitchContinue' })));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'chat.errorBanner.retry' })));
    await act(async () => finishSwitch(true));
    expect(onSwitch).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
  });

  it.each([['failed-before-switch'], [null]] as const)(
    'captures recovery clientId (%s) before awaiting model group switch',
    async (initialRecoveryId) => {
      let liveRecoveryId: string | null = initialRecoveryId;
      const retry = vi.fn();
      const onSwitch = vi.fn(async () => {
        liveRecoveryId = 'unattended-during-switch';
        return true;
      });
      render(
        <ErrorBanner
          error="usageLimitExceeded"
          retryText="retry this turn"
          onRetry={retry}
          getRecoveryClientId={() => liveRecoveryId}
          agentKind="cc"
          usageLimitWait={{ resumeAt: Date.now() + 60 * 60 * 1000 }}
          onCancelUsageLimitWait={vi.fn()}
          usageLimitRecovery={{ resetAtMs: null, isAccountUsageLimit: true }}
          modelGroupSwitch={{ label: 'modelGroups.switchOffer.action', onSwitch }}
        />,
      );
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'modelGroups.switchOffer.action' })));
      expect(onSwitch).toHaveBeenCalledOnce();
      expect(retry).toHaveBeenCalledExactlyOnceWith('retry this turn', initialRecoveryId);
    },
  );

  describe('when the Claude history belongs to another account', () => {
    const refusal = "Nothing was sent: this session can't continue on your current sign-in. To continue it here, sign in again.";
    const button = (name: string) => screen.queryByRole('button', { name });

    it.each([
      ['a recorded reason', 'Claude Code cannot resume this session.', 'claude-session-login-mismatch'],
      ['the original wording', refusal, undefined],
    ])('keeps retry for signing back in until switching back is possible, from %s', (_name, error, errorReason) => {
      const banner = (modelGroupSwitch?: { label: string; onSwitch: () => Promise<boolean> }) => (
        <ErrorBanner error={error} errorReason={errorReason} retryText="unsent message" onRetry={vi.fn()} agentKind="cc"
          modelGroupSwitch={modelGroupSwitch} />
      );
      const view = render(banner());
      expect(screen.getByText('chat.errorBanner.claudeSessionLoginMismatch')).toBeTruthy();
      expect(button('chat.errorBanner.retry')).toBeTruthy();
      expect(button('chat.errorBanner.claudeSessionOwnerContinueInCopy')).toBeNull();
      view.rerender(banner({ label: 'switch back', onSwitch: async () => true }));
      expect(button('switch back')).toBeTruthy();
      expect(button('chat.errorBanner.retry')).toBeNull();
    });

    it.each([[true, 1], [false, 0]])('sends the message again once only after switching back (%s)', async (applied, sends) => {
      const retry = vi.fn();
      const onSwitch = vi.fn(async () => applied);
      render(<ErrorBanner error={refusal} retryText="unsent message" onRetry={retry} agentKind="cc"
        getRecoveryClientId={() => 'unsent-id'} modelGroupSwitch={{ label: 'switch back', onSwitch }} />);
      await act(async () => fireEvent.click(button('switch back')!));
      expect(onSwitch).toHaveBeenCalledOnce();
      expect(retry).toHaveBeenCalledTimes(sends);
      if (sends) expect(retry).toHaveBeenCalledWith('unsent message', 'unsent-id');
    });

    it('can switch back when there is no message to send again', async () => {
      const onSwitch = vi.fn(async () => true);
      render(<ErrorBanner error={refusal} onRetry={vi.fn()} agentKind="cc" modelGroupSwitch={{ label: 'switch back', onSwitch }} />);
      await act(async () => fireEvent.click(button('switch back')!));
      expect(onSwitch).toHaveBeenCalledOnce();
    });

    it('continues in a copy only on request and stays usable after a failure', async () => {
      const retry = vi.fn();
      const copy = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(undefined);
      render(<ErrorTailErrorBanner errorText={refusal} agentKind="cc" onContinue={retry} onDismiss={vi.fn()} onContinueInCopy={copy} />);
      expect(copy).not.toHaveBeenCalled();
      await act(async () => fireEvent.click(button('chat.errorBanner.claudeSessionOwnerContinueInCopy')!));
      await act(async () => fireEvent.click(button('chat.errorBanner.claudeSessionOwnerContinueInCopy')!));
      expect(copy).toHaveBeenCalledTimes(2);
      expect(retry).not.toHaveBeenCalled();
    });

    it('keeps the copy action away from unrelated errors', () => {
      render(<ErrorBanner error="Something went wrong" retryText="message" onRetry={vi.fn()} agentKind="cc" onContinueInCopy={vi.fn()} />);
      expect(button('chat.errorBanner.claudeSessionOwnerContinueInCopy')).toBeNull();
      expect(button('chat.errorBanner.retry')).toBeTruthy();
    });
  });

  it('offers a confirmed reset at a local ChatGPT limit without retrying the turn', async () => {
    const key = '00000000-0000-4000-8000-000000000001';
    mocks.getCodexRateLimits.mockResolvedValue({
      account: { email: 'te***@example.test', accountId: '…123456', planType: 'plus' },
      rateLimits: { primary: { usedPercent: 100 } }, rateLimitsByLimitId: null,
      rateLimitResetCredits: { availableCount: 2, credits: null },
      resetOffer: { idempotencyKey: key, expiresAt: null, validUntil: Date.now() + 60_000 },
    });
    const retry = vi.fn();
    render(<ErrorBanner error="usageLimitExceeded" retryText="retry this turn" onRetry={retry}
      agentKind="codex" providerId="openai" usageLimitRecovery={{ resetAtMs: null, isAccountUsageLimit: true }} />);
    const action = await screen.findByRole('button', { name: 'codexResets.limitAction' });
    expect(mocks.consumeReset).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(action));
    expect(mocks.consumeReset).toHaveBeenCalledExactlyOnceWith(key, 'openai');
    expect(retry).not.toHaveBeenCalled();
  });

  it.each([{ remoteHostId: 'ssh-host' }, { deviceLinkDeviceId: 'other-device' }, { agentDeviceId: 'agent-device' }])(
    'does not offer local reset credits in a remote task %j', async (remote) => {
      render(<ErrorBanner error="usageLimitExceeded" retryText="retry this turn" onRetry={vi.fn()}
        agentKind="codex" providerId="openai" usageLimitRecovery={{ resetAtMs: null, isAccountUsageLimit: true }} {...remote} />);
      await act(async () => {});
      expect(screen.queryByRole('button', { name: 'codexResets.limitAction' })).toBeNull();
      expect(mocks.getCodexRateLimits).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      name: 'an armed automatic continuation',
      error: 'rate_limit',
      wait: { resumeAt: Date.now() + 60 * 60 * 1000 },
      recovery: null,
      expected: 'chat.errorBanner.usageLimitReached',
    },
    {
      name: 'explicit limit text with a known reset',
      error: "You've hit your session limit · resets 1:20am (Asia/Shanghai)",
      wait: null,
      recovery: { resetAtMs: Date.now() + 60 * 60 * 1000 },
      expected: 'chat.errorBanner.usageLimitReachedWithReset',
    },
  ])('names the account usage limit for $name and keeps the raw error in details', ({ error, wait, recovery, expected }) => {
    render(<ErrorBanner error={error} retryText="retry this turn" onRetry={vi.fn()} agentKind="cc"
      usageLimitWait={wait} onCancelUsageLimitWait={vi.fn()} usageLimitRecovery={recovery} />);
    expect(screen.getByText(expected)).toBeTruthy();
    expect(screen.queryByText('chat.errorBanner.replyFailed')).toBeNull();
    expect(screen.getByRole('button', { name: 'chat.errorBanner.retry' })).toBeTruthy();
    expect(screen.queryByText(error)).toBeNull();
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    expect(screen.getByText(error)).toBeTruthy();
  });

  it('keeps group quota waits without reading the previous local account reset credits', async () => {
    render(<ErrorBanner error="[REMOTE_AGENT_GROUP_USAGE_LIMIT] usage_limit_reached"
      retryText="retry this turn" onRetry={vi.fn()} agentKind="codex" providerId="openai"
      usageLimitRecovery={{ resetAtMs: null, isAccountUsageLimit: true }}
      usageLimitWait={{ resumeAt: Date.now() + 60 * 60 * 1000 }} onCancelUsageLimitWait={vi.fn()} />);
    await act(async () => {});
    expect(screen.getByText('chat.remoteError.REMOTE_AGENT_GROUP_USAGE_LIMIT')).toBeTruthy();
    expect(screen.getByText('chat.errorBanner.usageLimitAutoContinueAt')).toBeTruthy();
    expect(mocks.getCodexRateLimits).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'codexResets.limitAction' })).toBeNull();
  });

  it('queries reset credits for errorSourceProviderId after switching away and skips created subscription pool providers', async () => {
    const key = '00000000-0000-4000-8000-000000000002';
    mocks.getCodexRateLimits.mockResolvedValue({
      account: { email: 'te***@example.test', accountId: '…123456', planType: 'plus' },
      rateLimits: { primary: { usedPercent: 100 } }, rateLimitsByLimitId: null,
      rateLimitResetCredits: { availableCount: 1, credits: null },
      resetOffer: { idempotencyKey: key, expiresAt: null, validUntil: Date.now() + 60_000 },
    });
    const listProviders = vi.fn(async () => ({
      providers: [
        {
          id: 'openai-sub-a1b2c3d4',
          name: 'OpenAI · two',
          source: 'builtin',
          connected: true,
          agents: ['codex'],
          auth: { method: 'oauth' },
          subscriptionPool: 'openai',
          routing: {},
          models: {},
        },
      ],
    }));
    Object.assign(window.electronAPI.maker, {
      listProviders,
      onProvidersChanged: () => () => {},
    });

    const first = render(
      <ErrorBanner
        error="usageLimitExceeded"
        retryText="retry"
        onRetry={vi.fn()}
        agentKind="codex"
        providerId="xd"
        errorSourceProviderId="openai"
        usageLimitRecovery={{ resetAtMs: null, isAccountUsageLimit: true }}
      />,
    );
    const action = await screen.findByRole('button', { name: 'codexResets.limitAction' });
    expect(mocks.getCodexRateLimits).toHaveBeenCalledWith();
    expect(mocks.getCodexRateLimits).not.toHaveBeenCalledWith('xd');
    await act(async () => fireEvent.click(action));
    expect(mocks.consumeReset).toHaveBeenCalledExactlyOnceWith(key, 'openai');
    first.unmount();

    mocks.getCodexRateLimits.mockClear();
    render(
      <ErrorBanner
        error="usageLimitExceeded"
        retryText="retry"
        onRetry={vi.fn()}
        agentKind="codex"
        providerId="openai-sub-a1b2c3d4"
        usageLimitRecovery={{ resetAtMs: null, isAccountUsageLimit: true }}
      />,
    );
    await act(async () => {});
    expect(mocks.getCodexRateLimits).not.toHaveBeenCalled();
  });

  it('explains an organization Codex limit and keeps the raw 429 response available', () => {
    const rawError =
      'API Error: Request rejected (429) · {"error":{"type":"usage_limit_reached","plan_type":"business","resets_at":1788220709}}';
    render(
      <ErrorBanner
        error={rawError}
        retryText="retry this turn"
        onRetry={vi.fn()}
        agentKind="codex"
        usageLimitRecovery={{
          resetAtMs: Date.parse('2026-08-31T23:58:29.000Z'),
          isAccountUsageLimit: true,
          planType: 'business',
        }}
      />,
    );

    expect(screen.getByText('chat.errorBanner.codexOrganizationUsageLimitWithReset')).toBeTruthy();
    expect(screen.queryByText(rawError)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'chat.errorBanner.networkShowRaw' }));
    expect(screen.getByText(rawError)).toBeTruthy();
  });

  it('falls back to the no-reset-time copy for an out-of-range reset timestamp', () => {
    render(
      <ErrorBanner
        error="usageLimitExceeded"
        retryText="retry this turn"
        onRetry={vi.fn()}
        agentKind="codex"
        usageLimitRecovery={{
          resetAtMs: Number.MAX_VALUE,
          isAccountUsageLimit: true,
          planType: 'business',
        }}
      />,
    );

    expect(screen.getByText('chat.errorBanner.codexOrganizationUsageLimit')).toBeTruthy();
    expect(screen.queryByText('chat.errorBanner.codexOrganizationUsageLimitWithReset')).toBeNull();
  });

  it('keeps a transient Codex 429 on its normal rate-limit path', () => {
    const rawError = 'Too many requests (429)';
    render(
      <ErrorBanner
        error={rawError}
        retryText="retry this turn"
        onRetry={vi.fn()}
        agentKind="codex"
        usageLimitRecovery={{ resetAtMs: null }}
      />,
    );

    expect(screen.getByText('chat.errorBanner.replyFailed')).toBeTruthy();
    expect(screen.queryByText(rawError)).toBeNull();
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    expect(screen.getByText(rawError)).toBeTruthy();
    expect(screen.queryByText('chat.errorBanner.codexUsageLimit')).toBeNull();
  });

  it('rebuilds the organization usage-limit hint for a persisted error tail', () => {
    const rawError =
      'API Error: Request rejected (429) · {"error":{"type":"usage_limit_reached","plan_type":"business"}}';
    render(
      <ErrorTailErrorBanner
        errorText={rawError}
        onContinue={vi.fn()}
        onDismiss={vi.fn()}
        agentKind="codex"
      />,
    );

    expect(screen.getByText('chat.errorBanner.codexOrganizationUsageLimit')).toBeTruthy();
    expect(screen.queryByText(rawError)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'chat.errorBanner.networkShowRaw' }));
    expect(screen.getByText(rawError)).toBeTruthy();
  });

  it('names another agent usage limit without relabeling it as a Codex account limit', () => {
    render(
      <ErrorBanner
        error="You've hit your Claude session limit"
        retryText="retry this turn"
        onRetry={vi.fn()}
        agentKind="cc"
        usageLimitRecovery={{ resetAtMs: null }}
      />,
    );

    expect(screen.getByText('chat.errorBanner.usageLimitReachedNoReset')).toBeTruthy();
    expect(screen.queryByText('chat.errorBanner.replyFailed')).toBeNull();
    expect(screen.queryByText("You've hit your Claude session limit")).toBeNull();
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    expect(screen.getByText("You've hit your Claude session limit")).toBeTruthy();
    expect(screen.queryByText('chat.errorBanner.codexUsageLimit')).toBeNull();
  });

  it('does not misattribute a scheduled ACP or Anthropic usage limit to Codex when the UI projects a Codex baseline', () => {
    const resetAtMs = Date.UTC(2026, 11, 18, 5, 56, 0);
    const { rerender } = render(
      <ErrorBanner
        error="Third-party quota reached. Please upgrade your subscription to increase your limits. Resets in 89h10m12s."
        errorReason="acp-usage-limit"
        errorSourceProviderId="acp-plugin:_root__cindy-antigravity-acp:agy"
        providerId="openai-0b90b56c"
        agentKind="codex"
        usageLimitRecovery={{ resetAtMs, isAccountUsageLimit: true }}
        usageLimitWait={{ resumeAt: resetAtMs + 60_000 }}
        onRetry={vi.fn()}
      />,
    );

    expect(screen.getByText('chat.errorBanner.usageLimitReached')).toBeTruthy();
    expect(screen.queryByText('chat.errorBanner.codexUsageLimitWithReset')).toBeNull();
    expect(screen.queryByText('chat.errorBanner.codexUsageLimit')).toBeNull();
    expect(mocks.getCodexRateLimits).not.toHaveBeenCalled();

    rerender(
      <ErrorBanner
        error="Third-party quota reached. Please upgrade your subscription to increase your limits. Resets in 89h10m12s."
        errorReason="acp-usage-limit"
        providerId="openai-0b90b56c"
        agentKind="codex"
        usageLimitRecovery={{ resetAtMs, isAccountUsageLimit: true }}
        onRetry={vi.fn()}
      />,
    );

    expect(screen.getByText('chat.errorBanner.usageLimitReachedWithReset')).toBeTruthy();
    expect(screen.queryByText('chat.errorBanner.codexUsageLimitWithReset')).toBeNull();
    expect(mocks.getCodexRateLimits).not.toHaveBeenCalled();

    rerender(
      <ErrorBanner
        error="You've hit your Claude session limit"
        errorSourceProviderId="anthropic"
        providerId="openai-0b90b56c"
        agentKind="codex"
        usageLimitRecovery={{ resetAtMs, isAccountUsageLimit: true }}
        onRetry={vi.fn()}
      />,
    );

    expect(screen.getByText('chat.errorBanner.usageLimitReachedWithResetWithProvider')).toBeTruthy();
    expect(screen.queryByText('chat.errorBanner.codexUsageLimitWithReset')).toBeNull();
    expect(mocks.getCodexRateLimits).not.toHaveBeenCalled();
  });

  it('replaces the misleading Claude Pro error with its XD Gateway attribution', () => {
    render(
      <ErrorBanner
        error="Claude Opus is not available with the Claude Pro plan. Run /logout and /login."
        errorReason={CLAUDE_GATEWAY_OPUS_PLAN_MISMATCH_REASON}
        retryText="retry this turn"
        onRetry={vi.fn()}
        agentKind="cc"
        modelId="claude-opus-5"
      />,
    );

    expect(screen.getByText('chat.errorBanner.claudeGatewayOpusPlanMismatch')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'chat.errorBanner.retry' })).toBeNull();
    expect(
      screen.queryByRole('button', { name: 'chat.errorBanner.switchClaudeSubscription' }),
    ).toBeNull();
  });

  it('replaces unsupported Claude slash-command advice for subscription errors', () => {
    render(
      <ErrorBanner
        error="Claude Opus is not available with the Claude Pro plan. Run /logout and /login."
        errorReason={CLAUDE_SUBSCRIPTION_OPUS_PLAN_MISMATCH_REASON}
        retryText="retry this turn"
        onRetry={vi.fn()}
        agentKind="cc"
        modelId="claude-opus-5"
      />,
    );

    expect(screen.getByText('chat.errorBanner.claudeSubscriptionOpusPlanMismatch')).toBeTruthy();
    expect(screen.queryByText(/logout|login/i)).toBeNull();
    expect(screen.getByRole('button', { name: 'chat.errorBanner.retry' })).toBeTruthy();
  });

  it('switches the conversation to Claude.ai through the explicit recovery action', async () => {
    const switching = deferred<void>();
    const onSwitchToClaudeSubscription = vi.fn(() => switching.promise);
    render(
      <ErrorBanner
        error="Claude Opus is not available with the Claude Pro plan."
        errorReason={CLAUDE_GATEWAY_OPUS_PLAN_MISMATCH_REASON}
        retryText="retry this turn"
        onRetry={vi.fn()}
        onSwitchToClaudeSubscription={onSwitchToClaudeSubscription}
        agentKind="cc"
        modelId="claude-opus-5"
      />,
    );

    fireEvent.click(
      screen.getByRole('button', { name: 'chat.errorBanner.switchClaudeSubscription' }),
    );
    expect(onSwitchToClaudeSubscription).toHaveBeenCalledOnce();
    expect(
      (
        screen.getByRole('button', {
          name: 'chat.errorBanner.switchingClaudeSubscription',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);

    await act(async () => {
      switching.resolve();
      await switching.promise;
    });
    expect(
      (
        screen.getByRole('button', {
          name: 'chat.errorBanner.switchClaudeSubscription',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(false);
  });

  it('restores the Claude.ai recovery action when switching fails', async () => {
    const onSwitchToClaudeSubscription = vi.fn(async () => {
      throw new Error('route update failed');
    });
    render(
      <ErrorBanner
        error="Claude Opus is not available with the Claude Pro plan."
        errorReason={CLAUDE_GATEWAY_OPUS_PLAN_MISMATCH_REASON}
        retryText="retry this turn"
        onRetry={vi.fn()}
        onSwitchToClaudeSubscription={onSwitchToClaudeSubscription}
        agentKind="cc"
        modelId="claude-opus-5"
      />,
    );

    fireEvent.click(
      screen.getByRole('button', { name: 'chat.errorBanner.switchClaudeSubscription' }),
    );

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        'chat.errorBanner.claudeSubscriptionSwitchFailed',
      ),
    );
    expect(
      (
        screen.getByRole('button', {
          name: 'chat.errorBanner.switchClaudeSubscription',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(false);
  });

  it('shows model access guidance instead of authentication advice for a custom provider', () => {
    render(
      <ErrorBanner
        error="Failed to authenticate. API Error: 403 user not allowed to access model"
        errorReason="user_model_access_denied"
        agentKind="cc"
        providerId="custom-provider"
        modelId="claude-opus-5"
        retryText="retry after changing access"
        onRetry={vi.fn()}
      />,
    );
    expect(screen.getByText('chat.errorBanner.modelAccessDenied')).toBeTruthy();
    expect(screen.queryByText(/Failed to authenticate/)).toBeNull();
  });

  it('localizes MODEL_IMAGE_INPUT_UNSUPPORTED cleanly without leaking raw marker text', () => {
    render(
      <ErrorBanner
        error="[MODEL_IMAGE_INPUT_UNSUPPORTED] Image input is not enabled for the current model."
        agentKind="codex"
        retryText="describe the screenshot"
        onRetry={vi.fn()}
      />,
    );
    expect(screen.getByText('ipcError.MODEL_IMAGE_INPUT_UNSUPPORTED')).toBeTruthy();
    expect(screen.queryByText(/MODEL_IMAGE_INPUT_UNSUPPORTED\]/)).toBeNull();
  });
});


describe('output-limit guidance', () => {
  it('shows the same guidance without usage in live and historical Codex errors', () => {
    render(<ErrorBanner agentKind="codex" error="limit" errorReason="output-limit" onRetry={vi.fn()} />);
    render(<ErrorMessageCard message="limit" reason="output-limit" />);
    expect(screen.getAllByText('logic.errors.outputLimit')).toHaveLength(2);
  });

  it.each([131064, 1000])('renders reasoning-aware usage and guidance (%s)', (reasoningTokens) => {
    render(<ErrorBanner error="limit" errorReason="output-limit" outputLimit={{ outputTokens: 131072, reasoningTokens }} onRetry={vi.fn()} />);
    const expected = reasoningTokens === 131064 ? 'logic.errors.outputLimitReasoning' : 'logic.errors.outputLimit';
    expect(screen.getByText(`logic.errors.outputLimitUsage ${expected}`)).toBeTruthy();
  });
});

describe('Codex fallback metadata mismatch', () => {
  const error =
    'LAZY_CREATE_FAILED: Codex native fallback metadata changed; update the bundled compatibility descriptor';

  it('reports a startup failure instead of a queued message and keeps Retry', () => {
    const retry = vi.fn();
    render(
      <ErrorBanner
        error={error}
        retryText="original input"
        queuedSendRecovery
        onRetry={retry}
        agentKind="codex"
      />,
    );

    expect(screen.getByText('chat.errorBanner.codexFallbackMetadataStale')).toBeTruthy();
    expect(screen.getByText('chat.errorBanner.codexFallbackMetadataStaleRecovery')).toBeTruthy();
    expect(screen.queryByText('newChat.pendingQueue.queued')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'chat.errorBanner.networkShowRaw' }));
    expect(screen.getByText((text) => text.includes('update the bundled compatibility descriptor'))).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'chat.errorBanner.retry' }));
    expect(retry).toHaveBeenCalledExactlyOnceWith('original input');
  });

  it('does not claim updating local Codex helps a remote task', () => {
    render(
      <ErrorBanner
        error={error}
        retryText="original input"
        queuedSendRecovery
        onRetry={vi.fn()}
        agentKind="codex"
        agentDeviceId="device-1"
      />,
    );

    expect(screen.queryByText('chat.errorBanner.codexFallbackMetadataStale')).toBeNull();
    expect(screen.queryByText('chat.errorBanner.codexFallbackMetadataStaleRecovery')).toBeNull();
  });

  it('leaves other queue-head failures on the queued presentation', () => {
    render(
      <ErrorBanner
        error="Codex runtime cleanup failed: app-server exit was not confirmed after SIGKILL"
        retryText="original input"
        queuedSendRecovery
        onRetry={vi.fn()}
        agentKind="codex"
      />,
    );

    expect(screen.getByText('newChat.pendingQueue.queued')).toBeTruthy();
    expect(screen.queryByText('chat.errorBanner.codexFallbackMetadataStale')).toBeNull();
  });
});
