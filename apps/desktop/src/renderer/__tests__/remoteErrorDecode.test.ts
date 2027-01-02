import { describe, expect, it, vi } from 'vitest';
import { parseAgentErrorCode, pluginPoolUnavailableMessage } from '@cindy/maker-shared/error-redaction';

import { decodeRemoteErrorMessage, remoteErrorMessageForBanner, makerChatStore } from '@/lib/makerChatStore';
import { sharedTaskRecoveryError, sharedTaskRecoveryFor } from '../../shared/sharedTaskRecovery';
import { remoteAgentLimitErrorKey } from '../../shared/remoteAgentLimits';
import { chatRemoteErrorGuidanceKey } from '@/lib/autoReviewUnavailableGuidance';
import { mapIpcErrorToI18nKey } from '@/utils/ipcError';
import { i18n } from '@/i18n';

describe('decodeRemoteErrorMessage', () => {
  it.each(['', "Error invoking remote method 'maker:input:enqueue': Error: [IPC_ERROR] LAZY_CREATE_FAILED: "])(
    'keeps an owner limit on the refused send and accepts one manual send after recovery (%s)', async prefix => {
      const raw = prefix + '[REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED] This provider account has reached its 30-day token usage limit.';
      const id = prefix ? 'owner-limit-wrapped' : 'owner-limit-direct';
      const enqueue = vi.fn().mockRejectedValueOnce(new Error(raw));
      vi.stubGlobal('window', { dispatchEvent: vi.fn(), electronAPI: { maker: { input: { enqueue },
        autoTitle: vi.fn().mockResolvedValue({ applied: true, done: true }) } } });
      try {
        const send = () => makerChatStore.sendMessage(id, 'hello', 'test-model', 'medium', 'auto', '/test');
        expect(await send()).toBe(false);
        expect(makerChatStore.getSnapshot(id).error).toBe(raw);
        expect(decodeRemoteErrorMessage(raw)).toBe(i18n.t('chat.remoteError.REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED'));
        expect(sharedTaskRecoveryFor(raw, 'share:provider')).toBeUndefined();
        expect(enqueue).toHaveBeenCalledOnce();
        enqueue.mockResolvedValueOnce({ sessionId: id, pendingQueue: [], queuePaused: false, error: null });
        expect(await send()).toBe(true);
        expect(makerChatStore.getSnapshot(id).error).toBeFalsy();
        expect(enqueue).toHaveBeenCalledTimes(2);
      } finally { vi.unstubAllGlobals(); }
    },
  );

  it('keeps the member token pause distinct from provider quota recovery', () => {
    const raw = '[REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED] This shared provider has reached the 30-day token usage limit set by the owner.';
    const banner = remoteErrorMessageForBanner(new Error(raw));
    expect(sharedTaskRecoveryFor(banner, 'share:provider')).toBeUndefined();
    expect(banner).toBe(raw);
    expect(sharedTaskRecoveryFor('[REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED] Provider usage limit reached', 'share:provider')).toBeUndefined();
    expect(sharedTaskRecoveryFor('Provider usage limit reached', 'share:provider')).toBe('budget');
  });

  it.each(['TIMEOUT', 'LINK_BUSY', 'UNRESPONSIVE'])('retains remote %s through an enqueue rejection without replay', async cause => {
    const code = `REMOTE_AGENT_${cause}`;
    const raw = `LAZY_CREATE_FAILED: [${code}] transport diagnostic`;
    const enqueue = vi.fn().mockRejectedValue(new Error(raw));
    vi.stubGlobal('window', { dispatchEvent: vi.fn(), electronAPI: { maker: { input: { enqueue },
      autoTitle: vi.fn().mockResolvedValue({ applied: true, done: true }) } } });
    try {
      const id = `remote-transport-${cause}`;
      expect(await makerChatStore.sendMessage(id, 'continue', 'test-model', 'medium', 'auto', '/test')).toBe(false);
      expect(makerChatStore.getSnapshot(id).error).toBe(raw);
      expect(decodeRemoteErrorMessage(raw)).toBe(i18n.t(`chat.remoteError.${code}`));
      expect(sharedTaskRecoveryFor(raw, 'share:provider')).toBe(cause === 'LINK_BUSY' ? 'rate' : 'timeout');
      expect(enqueue).toHaveBeenCalledOnce();
    } finally { vi.unstubAllGlobals(); }
  });
  it.each(['bound account', 'plugin cooldown'])('preserves %s guidance through the actual enqueue rejection', async scenario => {
    const raw = 'LAZY_CREATE_FAILED: ' + (scenario === 'bound account'
      ? '[SUBSCRIPTION_ACCOUNT_LIMITED] waiting for reset\nresetAtMs=1900000000000' : pluginPoolUnavailableMessage('cooling', 1900000000000));
    const enqueue = vi.fn().mockRejectedValue(new Error(raw));
    vi.stubGlobal('window', { dispatchEvent: vi.fn(), electronAPI: { maker: { input: { enqueue },
      autoTitle: vi.fn().mockResolvedValue({ applied: true, done: true }) } } });
    try {
      const id = `local-task-subscription-reject-${scenario}`;
      expect(await makerChatStore.sendMessage(id, 'continue', 'test-model', 'medium', 'auto', '/test')).toBe(false);
      expect(makerChatStore.getSnapshot(id).error).toBe(raw);
      const resetAt = new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium', timeStyle: 'short' }).format(1900000000000);
      expect(decodeRemoteErrorMessage(raw)).toBe(scenario === 'bound account'
        ? i18n.t('chat.subscriptionAccountError.limitedUntil', { resetAt })
        : i18n.t('chat.subscriptionAccountError.poolCooling') + ' ' + i18n.t('chat.subscriptionAccountError.poolRetryUntil', { resetAt }));
    } finally { vi.unstubAllGlobals(); }
  });

  it('preserves recovery reason and stage through the actual enqueue rejection', async () => {
    const error = sharedTaskRecoveryError('capability', 'unsupported');
    const enqueue = vi.fn().mockRejectedValue(error);
    vi.stubGlobal('window', { dispatchEvent: vi.fn(), electronAPI: { maker: { input: { enqueue },
      autoTitle: vi.fn().mockResolvedValue({ applied: true, done: true }) } } });
    try {
      const id = 'local-task-shared-provider-reject';
      expect(await makerChatStore.sendMessage(id, 'continue', 'test-model', 'medium', 'auto', '/test')).toBe(false);
      expect(enqueue).toHaveBeenCalledTimes(1);
      const message = makerChatStore.getSnapshot(id).error!;
      expect(message).toBe(error.message);
      expect(sharedTaskRecoveryFor(message, 'share:provider')).toBe('unsupported');
    } finally { vi.unstubAllGlobals(); }
  });
  it.each([
    ['MCP_APPROVAL_AUTO_BLOCKED', 'Automatic approval review blocked this tool call. No manual rejection was received.'],
    ['MCP_APPROVAL_CONFIRMATION_TIMEOUT', 'The permission request timed out without a confirmed decision. A timeout does not show whether you clicked a button.'],
    ['MCP_APPROVAL_CONFIRMATION_UNAVAILABLE', 'Permission confirmation could not be completed. No manual rejection was received.'],
  ])('explains %s without blaming the user', (code, text) => {
    expect(decodeRemoteErrorMessage(`[${code}] fallback`)).toBe(text);
  });

  it('maps user-facing device-link chat errors to i18n text', () => {
    expect(decodeRemoteErrorMessage('[DEVICE_LINK_CONTROL_DISABLED] device control is disabled locally')).toBe(
      'Control for this device is off; the message was not sent.',
    );
    expect(decodeRemoteErrorMessage('[DEVICE_LINK_MEDIA_TRANSFER_FAILED] upload failed')).toBe(
      'Attachment transfer failed; the message was not sent. Try again.',
    );
  });

  it('maps Electron-wrapped device-link chat errors to i18n text', () => {
    expect(
      decodeRemoteErrorMessage(
        'Error invoking remote method device-link:invoke: Error: [DEVICE_LINK_CONTROL_DISABLED] device control is disabled locally',
      ),
    ).toBe('Control for this device is off; the message was not sent.');
  });

  it('keeps non-chat device-link IPC codes unchanged', () => {
    expect(decodeRemoteErrorMessage('[DEVICE_LINK_ACCESS_REVOKED] access revoked')).toBe(
      '[DEVICE_LINK_ACCESS_REVOKED] access revoked',
    );
  });

  it('summarizes unknown remote codes in the interface language instead of upstream fallback text', () => {
    const summary = i18n.t('ipcError.INTERNAL');
    expect(decodeRemoteErrorMessage('[REMOTE_UNKNOWN] fallback message')).toBe(summary);
    expect(remoteErrorMessageForBanner('[REMOTE_UNKNOWN] fallback message')).toBe(summary);
    expect(summary).not.toContain('fallback message');
  });

  it('keeps an explicit fallback for missing keys that are not error copy', () => {
    expect(i18n.t('not.a.real.key', { defaultValue: 'keep me' })).toBe('keep me');
    expect(i18n.t('models.options.effortLevels.not-a-real-effort', { defaultValue: '' })).toBe('');
  });

  it('keeps known codes available to live and tail banners while other callers still get translated text', () => {
    const raw = '[REMOTE_LOCAL_ONLY_PROVIDER] use a different provider';
    expect(remoteErrorMessageForBanner(raw)).toBe(raw);
    expect(decodeRemoteErrorMessage(raw)).not.toBe(raw);
  });

  it('keeps actionable guidance for lazy-create remote provider failures', () => {
    const raw = 'LAZY_CREATE_FAILED: [REMOTE_COMPAT_MODE_UNSUPPORTED] local provider';
    expect(remoteErrorMessageForBanner(raw)).toBe(raw);
    expect(decodeRemoteErrorMessage(raw)).toBe(i18n.t('chat.remoteError.REMOTE_COMPAT_MODE_UNSUPPORTED'));
  });

  it('explains an SSH Codex source mismatch after lazy creation fails', () => {
    const raw = 'LAZY_CREATE_FAILED: [REMOTE_CODEX_SOURCE_UNSUPPORTED] SSH Codex uses the remote native connection';
    const expected = i18n.t('settings.remote.startSession.unsupportedCodexSource');
    expect(decodeRemoteErrorMessage(raw)).toBe(expected);
    expect(remoteErrorMessageForBanner(raw)).toBe(raw);
  });

  it('preserves the Pi cloud-file startup diagnostic through lazy-create decoding', () => {
    const raw = 'LAZY_CREATE_FAILED: [PI_STARTUP_CLOUD_CONTEXT_FILE] Download ~/Desktop/AGENTS.md in Finder.\npi rpc timeout after 30000ms: set_thinking_level';
    expect(remoteErrorMessageForBanner(raw)).toBe(raw);
  });

  it('maps a missing auto-review confirmation to i18n text, not a user rejection', () => {
    expect(
      decodeRemoteErrorMessage(
        '[AUTO_REVIEW_CONFIRM_UNDELIVERED] Automatic review was unavailable, and the confirmation request was not completed.',
      ),
    ).toBe(
      'Automatic review was unavailable, and the confirmation request was not completed. This is not a user rejection.',
    );
  });
});

describe('remote session limit guidance', () => {
  it.each(['DEVICE_LIMIT', 'TOTAL_LIMIT', 'MEMBER_RELAY_RATE'])('decodes %s inside lazy-create failures', reason => {
    const message = 'LAZY_CREATE_FAILED: [REMOTE_AGENT_BUSY] [' + reason + '] limit reached';
    expect(decodeRemoteErrorMessage(message)).toBe(i18n.t('chat.remoteError.REMOTE_AGENT_' + reason));
    expect(remoteErrorMessageForBanner(message)).toBe(message);
  });

  it.each(['capacity', 'rate'] as const)('does not hijack shared-task %s recovery errors as single-host REMOTE_AGENT_BUSY', reason => {
    const error = sharedTaskRecoveryError('allocation', reason);
    expect(remoteAgentLimitErrorKey(error)).toBeNull();
    expect(decodeRemoteErrorMessage(error.message)).toBe(i18n.t(`sharedTaskRecovery.reason.${reason}`));
    expect(decodeRemoteErrorMessage(error.message)).not.toBe(i18n.t('chat.remoteError.REMOTE_AGENT_BUSY'));
    expect(remoteAgentLimitErrorKey('[REMOTE_AGENT_BUSY] too many sessions')).toBe('chat.remoteError.REMOTE_AGENT_BUSY');
  });
});

it('preserves rejected shared history and exposes context handoff recovery', async () => {
  const raw = 'LAZY_CREATE_FAILED: [REMOTE_AGENT_INVALID] this conversation cannot be resumed on this computer';
  const enqueue = vi.fn().mockRejectedValue(new Error(raw));
  vi.stubGlobal('window', { dispatchEvent: vi.fn(), electronAPI: { maker: { input: { enqueue },
    autoTitle: vi.fn().mockResolvedValue({ applied: true, done: true }) } } });
  try {
    const id = 'shared-history-10187';
    expect(await makerChatStore.sendMessage(id, 'continue', 'test-model', 'medium', 'auto', '/test')).toBe(false);
    expect(makerChatStore.getSnapshot(id).error).toBe(raw);
    expect(sharedTaskRecoveryFor(raw, 'share:provider')).toBe('history');
    expect(sharedTaskRecoveryFor(raw, 'same-account-device')).toBeUndefined();
    expect(decodeRemoteErrorMessage(raw)).toBe(i18n.t('chat.remoteError.REMOTE_AGENT_RESUME_UNAVAILABLE'));
    expect(decodeRemoteErrorMessage(raw)).not.toBe(i18n.t('chat.remoteError.REMOTE_AGENT_INVALID'));
    expect(enqueue).toHaveBeenCalledOnce();
  } finally { vi.unstubAllGlobals(); }
});

describe('a send refused while a desktop app uses the Host data', () => {
  it.each([
    ['running', 'HOST_PROFILE_IN_USE_BY_DESKTOP: In use by the desktop app.', 'logic.errors.hostProfileInUseByDesktop'],
    ['at start', 'HOST_PROFILE_IN_USE_BY_DESKTOP_AT_START: Quit that app, then restart the Host.', 'logic.errors.hostProfileInUseByDesktopAtStart'],
  ])('says why and what to do (%s)', async (_label, detail, key) => {
    const raw = `Error invoking remote method 'maker:input:enqueue': Error: [PRECONDITION_FAILED] ${detail}`;
    const enqueue = vi.fn().mockRejectedValue(new Error(raw));
    vi.stubGlobal('window', { dispatchEvent: vi.fn(), electronAPI: { maker: { input: { enqueue },
      autoTitle: vi.fn().mockResolvedValue({ applied: true, done: true }) } } });
    try {
      const id = `host-profile-held-${key}`;
      expect(await makerChatStore.sendMessage(id, 'continue', 'test-model', 'medium', 'auto', '/test')).toBe(false);
      expect(makerChatStore.getSnapshot(id).error).toBe(i18n.t(key));
      expect(i18n.t(key)).not.toBe(key);
      expect(decodeRemoteErrorMessage(raw)).toBe(i18n.t(key));
      expect(enqueue).toHaveBeenCalledOnce();
      enqueue.mockResolvedValue({ sessionId: id, pendingQueue: [], queuePaused: false, error: null });
      expect(await makerChatStore.sendMessage(id, 'retry', 'test-model', 'medium', 'auto', '/test')).toBe(true);
      expect(makerChatStore.getSnapshot(id).error).toBeFalsy();
    } finally { vi.unstubAllGlobals(); }
  });

  it.each([
    "Error invoking remote method 'maker:input:enqueue': Error: [PRECONDITION_FAILED] The Host account is not ready",
    "Error invoking remote method 'maker:input:enqueue': Error: network down",
    "Error invoking remote method 'maker:input:enqueue': Error: [PRECONDITION_FAILED] blocked: HOST_PROFILE_IN_USE_BY_DESKTOP: later",
    '[INTERNAL] HOST_PROFILE_IN_USE_BY_DESKTOP: under another code',
    'LAZY_CREATE_FAILED: [REMOTE_COMPAT_MODE_UNSUPPORTED] local provider',
    'plain failure text',
  ])('passes other errors through as before: %s', raw => {
    expect(remoteErrorMessageForBanner(raw)).toBe(raw);
  });
});

describe('a computer whose Cindy is not running', () => {
  const DIRECT = '这台电脑上的 Cindy 没有运行，请在那台电脑上打开。';
  const AGENT = '运行 Agent 的电脑上的 Cindy 没有运行，请在那台电脑上打开。';
  it.each([
    ['CINDY_UPSTREAM_DISCONNECTED', DIRECT],
    ['[IPC_ERROR] CINDY_UPSTREAM_DISCONNECTED', DIRECT],
    ["Error invoking remote method 'device-link:invoke': Error: CINDY_UPSTREAM_DISCONNECTED", DIRECT],
    ['[REMOTE_AGENT_UNAVAILABLE] CINDY_UPSTREAM_DISCONNECTED\nrequestedTarget=abc; channel=maker:remote-agent:v1', AGENT],
  ])('explains %s', async (raw, text) => {
    await i18n.changeLanguage('zh-CN');
    expect(decodeRemoteErrorMessage(raw)).toBe(text);
    expect(i18n.t(mapIpcErrorToI18nKey(new Error(raw), { namespace: 'settings.any', fallback: 'settings.any.failed' }))).toBe(text);
    expect(i18n.t(chatRemoteErrorGuidanceKey(parseAgentErrorCode(raw)?.code, null, raw)!)).toBe(text);
  });

  it.each([
    'CINDY_APP_UPGRADING',
    "Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_DEVICE_OFFLINE] offline",
    "Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_TIMEOUT] timed out",
  ])('does not claim so for %s', (raw) => {
    expect(decodeRemoteErrorMessage(raw)).not.toContain('没有运行');
    expect(mapIpcErrorToI18nKey(new Error(raw), { fallback: 'x' })).not.toContain('NotRunning');
  });
});
