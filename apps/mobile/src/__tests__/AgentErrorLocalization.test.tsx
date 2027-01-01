// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { readFileSync } from 'node:fs';
import { ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE, canOfferCodexHistoryRecovery, parseAgentErrorCode } from '@cindy/maker-shared/error-redaction';
import { CODEX_MODEL_ACCESS_DENIED_MESSAGE } from '@cindy/maker-shared/model-access-error';
import { REMOTE_RUN_ENDED_REASON, REMOTE_RUN_MANUAL_RECOVERY_REASON } from '@cindy/maker-shared/synthetic-trigger';
import { localizeAgentError, localizeUnclassifiedAgentError, remoteActionErrorI18nKey, unclassifiedAgentErrorI18nKey, requiresAgentErrorConfigurationChange } from '@/session/agentErrorI18n';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import { SUPPORTED_LOCALES } from '@/i18n/locale';
import { boundByokPickerEngines } from '@/session/pluginEngines';
import { InlineQueueSection } from '@/session/InlineQueueSection';
import { normalizeInputProjection } from '@/session/inputProjection';
import { inputProjectionErrorI18nKey } from '@/session/inputProjectionError';
import { SessionTailBanner } from '@/session/SessionTailBanner';
import { AgentErrorDetails } from '@/session/AgentErrorDetails';
import { resolveSessionTailBanner } from '@/session/sessionTailBannerModel';
import { normalizeRemoteMessages } from '@/session/messageNormalize';
import type { InputProjection, RemoteMessage } from '@/session/types';
import { buildErrorDiagnosisPrompt } from '@/session/errorDiagnosisPrompt';
import { describeRemoteError, humanizeOutboxFailureError, humanizeRemoteError } from '@/device-link/remoteStatus';

vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  const view = (tag: string) => ({ children, onPress, disabled, testID, accessibilityState }: {
    children?: ReactNode; onPress?: () => void; disabled?: boolean; testID?: string; accessibilityState?: { expanded?: boolean };
  }) => createElement(tag, { onClick: onPress, disabled, 'data-testid': testID, 'aria-expanded': accessibilityState?.expanded }, children);
  return { View: view('div'), Text: view('span'), Pressable: view('button'), ActivityIndicator: () => null,
    StyleSheet: { create: (s: unknown) => s, hairlineWidth: 1 } };
});
vi.mock('@/components/AppText', async () => ({ Text: (await import('react-native')).Text }));
vi.mock('lucide-react-native', () => ({ Clock3: () => null, Pause: () => null, Play: () => null, CircleAlert: () => null, Split: () => null, X: () => null, ChevronRight: () => null, ChevronDown: () => null, Stethoscope: () => null, Info: () => null }));
vi.mock('@/session/NoticeExplainSheet', async () => {
  const { createElement, useState } = await import('react');
  const { i18n: mobileI18n } = await import('@/i18n');
  return {
    NoticeExplainSheet: ({ visible, content }: { visible: boolean; content: { title: string; summary: string } }) =>
      visible ? createElement('div', { 'data-testid': 'notice-explain-details' }, content.title, ' ', content.summary) : null,
    NoticeExplainButton: ({ content, label }: { content: { title: string; summary: string }; label?: string }) => {
      const [open, setOpen] = useState(false);
      return createElement(
        'div',
        null,
        createElement('button', { 'data-testid': 'agentError.explain', onClick: () => setOpen(true) }, label ?? mobileI18n.t('message.modelMismatch.infoLink')),
        open ? createElement('div', { 'data-testid': 'notice-explain-details' }, content.title, ' ', content.summary) : null,
      );
    },
  };
});
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, useTheme: () => ({ colors: tokens.lightColors }),
    useThemedStyles: (make: (colors: typeof tokens.lightColors) => unknown) => make(tokens.lightColors) };
});
const raw = JSON.stringify({ error: { message: 'X-OpenAI-Internal-Codex-Responses-Lite requires `parallel_tool_calls` to be false.', type: 'invalid_request_error', param: 'parallel_tool_calls', code: 'unsupported_value' } });
let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement('div'); root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));

it('preserves explicit Codex model access denial in live and saved errors', async () => {
  await i18n.changeLanguage('zh-CN');
  const message = CODEX_MODEL_ACCESS_DENIED_MESSAGE;
  const expected = i18n.t('session.tail.modelAccessDenied');
  const error = message + ' (HTTP 403)';
  await act(async () => root.render(<InlineQueueSection
    projection={{ error, errorReason: 'model_unavailable' } as InputProjection}
    readOnlyReason={null} onResume={vi.fn()} onRetryError={vi.fn()} onClearError={vi.fn()} />));
  expect(host.textContent).toContain(expected);
  expect(normalizeRemoteMessages([row(message)])[0]?.body).toBe(expected);
  expect(localizeUnclassifiedAgentError(message)).toBe(expected);
  expect(remoteActionErrorI18nKey(message)).toBe('session.tail.modelAccessDenied');
  expect(describeRemoteError(error)).toBe(expected);
  expect(humanizeRemoteError(message)).toBe(expected);
  expect(humanizeOutboxFailureError(error)).toBe(expected);
  expect(localizeUnclassifiedAgentError('[MODEL_SELECTION_UNAVAILABLE] HTTP 403: Forbidden'))
    .toBe(i18n.t('session.remoteError.MODEL_SELECTION_UNAVAILABLE'));
});

describe.each(SUPPORTED_LOCALES)('an ended remote run in %s', locale => {
  const ended = '[REMOTE_AGENT_UNAVAILABLE] The remote run is no longer available; reconnecting to the original conversation.';
  const manual = '[REMOTE_AGENT_UNAVAILABLE] The remote run has ended. Continue the conversation when the other computer is reachable.';
  const expected = (key: string) => {
    expect(i18n.exists(`session.tail.${key}`, { lngs: [locale], fallbackLng: false })).toBe(true);
    return i18n.t(`session.tail.${key}`);
  };
  const showLive = (projection: Record<string, unknown>) => act(async () => root.render(<InlineQueueSection
    projection={normalizeInputProjection({ sessionId: 's', error: ended, ...projection })}
    readOnlyReason={null} onResume={vi.fn()} onRetryError={vi.fn()} onClearError={vi.fn()} onCancelUsageLimitWait={vi.fn()} />));

  it('promises automatic recovery only while the host is waiting for the computer', async () => {
    await i18n.changeLanguage(locale);
    await showLive({ errorReason: REMOTE_RUN_ENDED_REASON, networkRecoveryWait: { expiresAt: Date.now() + 60_000, reason: 'remote-device' } });
    expect(host.textContent).toContain(expected('remoteRunWaiting'));
    await showLive({ errorReason: REMOTE_RUN_ENDED_REASON });
    expect(host.textContent).toContain(expected('remoteRunEnded'));
    await showLive({ error: manual, errorReason: REMOTE_RUN_MANUAL_RECOVERY_REASON });
    expect(host.textContent).toContain(expected('remoteRunManual'));
    expect(host.textContent).not.toContain(i18n.t('session.remoteError.REMOTE_AGENT_UNAVAILABLE'));
    await showLive({ errorReason: 'remote_agent_closed' });
    expect(host.textContent).toContain(i18n.t('session.remoteError.REMOTE_AGENT_UNAVAILABLE'));
  });

  it('keeps the original notice when the reason comes without the run-ended code', async () => {
    await i18n.changeLanguage(locale);
    for (const [error, networkRecoveryWait] of [
      ['Waiting for the remote device to reconnect', { expiresAt: Date.now() + 60_000, reason: 'remote-device' }],
      ['The original remote run was cancelled.', null],
    ] as const) {
      await showLive({ error, errorReason: REMOTE_RUN_ENDED_REASON, networkRecoveryWait });
      const shown = host.textContent;
      expect(shown).not.toContain(expected('remoteRunWaiting'));
      expect(shown).not.toContain(expected('remoteRunEnded'));
      await showLive({ error, networkRecoveryWait });
      expect(shown).toBe(host.textContent);
      const saved = (reason?: string) => normalizeRemoteMessages([{ ...row(error), content: JSON.stringify({ message: error, reason }) }])[0]?.body;
      expect(saved(REMOTE_RUN_ENDED_REASON)).toBe(saved());
    }
  });

  it('keeps the reason in history and the restored banner', async () => {
    await i18n.changeLanguage(locale);
    const saved = { ...row(ended), content: JSON.stringify({ message: ended, reason: REMOTE_RUN_ENDED_REASON }) };
    expect(normalizeRemoteMessages([saved])[0]?.body).toBe(expected('remoteRunEnded'));
    const state = resolveSessionTailBanner({ messages: [saved], session: null, projection: { error: null, credentialSwitchWait: null },
      isSessionStreaming: false, continuationInFlight: false, sessionMetadataSyncedForConnection: true, interruptAcked: false, hiddenErrorClientIds: new Set() });
    await act(async () => root.render(<SessionTailBanner state={state!} onContinue={vi.fn()} onDismiss={vi.fn()} />));
    expect(host.textContent).toContain(expected('remoteRunEnded'));
  });
});

const row = (text: string): RemoteMessage => ({ id: 'error', clientId: 'error', sessionId: 's', role: 'error', content: JSON.stringify({ message: text }), toolUseId: null, agentMeta: null, createdAt: '2026-09-23T04:13:00Z' });
const clickText = (text: string) => {
  const button = [...host.querySelectorAll('button')].find(b => b.textContent === text);
  expect(button).toBeTruthy(); button!.click();
};

it('keeps the scheduled retry visible, opens the picker without resending and discloses only redacted details', async () => {
  await i18n.changeLanguage('en');
  const error = 'Third-party quota reached. Please switch to Gemini models or upgrade. api_key=private-test-value';
  const wait = { resumeAt: Date.now() + 36 * 3600_000 };
  const change = vi.fn(), cancel = vi.fn(), retry = vi.fn(), clear = vi.fn(), diagnose = vi.fn();
  const render = (usageLimitWait: typeof wait | null, readOnlyReason?: string) => act(async () => {
    root.render(<InlineQueueSection
      projection={{ error, errorReason: 'acp-usage-limit', errorRetryText: 'original', usageLimitWait } as InputProjection}
      readOnlyReason={readOnlyReason} onResume={vi.fn()} onChangeModel={change} onCancelUsageLimitWait={cancel}
      onRetryError={retry} onClearError={clear} onDiagnose={diagnose} />);
  });
  const button = (id: string) => host.querySelector<HTMLButtonElement>(`[data-testid="queue.inline.${id}"]`);
  await render(wait);
  expect(host.textContent).toContain('Third-party model limit reached');
  expect(host.textContent).toContain('Auto-retry');
  expect(host.textContent).not.toContain('Gemini');
  expect(button('clearErrorButton')).toBeNull();
  expect(button('retryButton')).toBeNull();
  await act(async () => button('changeModelButton')!.click());
  expect(change).toHaveBeenCalledOnce();
  expect(retry).not.toHaveBeenCalled();
  expect(cancel).not.toHaveBeenCalled();
  await act(async () => button('waitDetails')!.click());
  expect(button('waitDetails')!.getAttribute('aria-expanded')).toBe('true');
  expect(host.textContent).toContain(i18n.t('session.tail.geminiSwitchSuggestion'));
  expect(host.textContent).toContain('[REDACTED]');
  expect(host.textContent).not.toContain('private-test-value');
  await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="agentError.diagnose"]')!.click());
  expect(diagnose).toHaveBeenCalledWith(expect.objectContaining({ reason: 'acp-usage-limit' }));
  await render(wait, 'Syncing');
  for (const id of ['retryButton', 'changeModelButton', 'cancelUsageLimitWaitButton']) {
    expect(button(id)!.disabled).toBe(true);
  }
  await render(wait);
  await act(async () => button('cancelUsageLimitWaitButton')!.click());
  expect(cancel).toHaveBeenCalledOnce();
  expect(clear).not.toHaveBeenCalled();
  await render(null);
  expect(button('waitDetails')).toBeNull();
  expect(button('cancelUsageLimitWaitButton')).toBeNull();
  await act(async () => button('retryButton')!.click());
  expect(retry).toHaveBeenCalledOnce();
});

it('recognizes wrapped and exhausted third-party quota errors and keeps the Gemini switch suggestion', async () => {
  await i18n.changeLanguage('en');
  const error = 'ACP session/prompt failed (-32603): Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 4h7m52s.';
  const wait = { resumeAt: Date.now() + 36 * 3600_000 };
  const change = vi.fn();
  const [historical] = normalizeRemoteMessages([row(error)]);
  expect(historical.body).toBe(i18n.t('session.tail.thirdPartyUsageLimit'));
  expect(localizeAgentError(undefined, null, 'Third party quota exhausted')).toBe(i18n.t('session.tail.thirdPartyUsageLimit'));
  await act(async () => root.render(<InlineQueueSection
    projection={{ error, errorReason: 'acp-request-failed', errorRetryText: 'original', usageLimitWait: wait } as InputProjection}
    onChangeModel={change} onRetryError={vi.fn()} onClearError={vi.fn()} onResume={vi.fn()} />));
  expect(host.textContent).toContain('Third-party model limit reached');
  await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="queue.inline.waitDetails"]')!.click());
  expect(host.textContent).toContain(i18n.t('session.tail.geminiSwitchSuggestion'));
});

it.each([
  ['history', 'zh-CN', '引擎无法读取对话中的文件或媒体。请新建任务。'],
  ['live', 'zh-CN', '引擎无法读取对话中的文件或媒体。请新建任务。'],
  ['history', 'en', 'The engine couldn’t read a file or media in this conversation. Start a new session.'],
  ['live', 'en', 'The engine couldn’t read a file or media in this conversation. Start a new session.'],
])('explains unreadable ACP media recovery in the %s view in %s', async (kind, locale, summary) => {
  await i18n.changeLanguage(locale);
  const message = 'ACP session/prompt failed (-32603): INVALID_ARGUMENT (code 400): Unable to process input: the file or media data is empty, corrupted, or malformed.';
  if (kind === 'history') {
    const [historical] = normalizeRemoteMessages([row(message)]);
    expect(historical.body).toBe(summary);
  } else {
    await act(async () => root.render(<InlineQueueSection
      projection={{ error: message, errorReason: 'acp-request-failed', errorRetryText: 'original' } as InputProjection}
      onRetryError={vi.fn()} onClearError={vi.fn()} onResume={vi.fn()} />));
    expect(host.textContent).toContain(summary);
  }
});

it('keeps a legacy snapshot deadline in cold history generic', async () => {
  await i18n.changeLanguage('zh-CN');
  const message = 'Snapshot operation deadline exceeded';
  const [historical] = normalizeRemoteMessages([row(message)]);
  expect(historical.body).toBe(i18n.t('session.tail.replyFailed'));
  expect(historical.rawError).toBe(message);
});

it('shows Claude sign-in recovery in both history and the live queue', async () => {
  await i18n.changeLanguage('zh-CN');
  const reason = 'claude-session-login-mismatch';
  const message = 'Claude Code cannot resume this session with the current sign-in.';
  const summary = '当前登录无法继续这个 Claude Code 任务。请切回创建任务时的账号或 API 密钥，或新建任务。';
  const [historical] = normalizeRemoteMessages([{ ...row(message), content: JSON.stringify({ message, reason }) }]);
  expect(historical.body).toBe(summary);
  expect(localizeAgentError(undefined, null, message)).not.toBe(summary);
  await act(async () => root.render(<InlineQueueSection
    projection={{ error: message, errorReason: reason } as InputProjection}
    onRetryError={vi.fn()} onClearError={vi.fn()} onResume={vi.fn()} />));
  expect(host.textContent).toContain(summary);
});

it.each(['openai', 'xd'])('shows confirmed request budget guidance in history and the live queue for %s', async providerId => {
  await i18n.changeLanguage('zh-CN');
  const message = 'This request exceeds the available budget.';
  const reason = 'request_budget_exceeded';
  const summary = '本次请求超出可用预算。请缩短请求，或选择预算更充足的模型后重试。';
  const [historical, ordinary] = normalizeRemoteMessages([
    { ...row(message), content: JSON.stringify({ message, reason, providerId }) },
    { ...row('HTTP 429 Too Many Requests'), id: 'ordinary', clientId: 'ordinary' },
  ]);
  expect(historical.body).toBe(summary);
  expect(ordinary.body).not.toBe(summary);

  await act(async () => root.render(<InlineQueueSection providerId={providerId}
    projection={{ error: message, errorReason: reason } as InputProjection}
    onRetryError={vi.fn()} onClearError={vi.fn()} onResume={vi.fn()} />));
  expect(host.textContent).toContain(summary);
  expect(host.querySelector('[data-testid="agentError.explain"]')).toBeNull();
  await act(async () => clickText(i18n.t('session.tail.showErrorDetails')));
  const explain = host.querySelector<HTMLButtonElement>('[data-testid="agentError.explain"]');
  if (providerId === 'openai') {
    expect(explain).toBeTruthy();
    await act(async () => explain!.click());
    const details = host.querySelector('[data-testid="notice-explain-details"]');
    expect(details?.textContent).toContain(i18n.t('message.errorExplain.providerQuotaExceeded.title'));
    expect(details?.textContent).toContain(summary);
  } else {
    expect(explain).toBeNull();
  }
});

it.each([
  { surface: 'live', startup: false }, { surface: 'tail', startup: false },
  { surface: 'live', startup: true }, { surface: 'tail', startup: true },
] as const)('shows confirmed update cause in the mobile $surface summary (startup=$startup)', async ({ surface, startup }) => {
  await i18n.changeLanguage('zh-CN');
  const message = (startup ? 'LAZY_CREATE_FAILED: ' : '') + ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE;
  const reason = startup ? undefined : 'acp-agent-exited';
  const errorRow = { ...row(message), content: JSON.stringify({ message, reason }) };
  const state = resolveSessionTailBanner({ messages: [errorRow], session: null,
    projection: { error: null, credentialSwitchWait: null }, isSessionStreaming: false,
    continuationInFlight: false, sessionMetadataSyncedForConnection: true,
    interruptAcked: false, hiddenErrorClientIds: new Set() });
  await act(async () => root.render(surface === 'live'
    ? <InlineQueueSection projection={{ error: message, errorReason: reason } as InputProjection}
        onRetryError={vi.fn()} onContinueAfterError={vi.fn()} onClearError={vi.fn()} onResume={vi.fn()} />
    : <SessionTailBanner state={state!} onContinue={vi.fn()} onDismiss={vi.fn()} />));
  const copy = '引擎插件为更新而停止，本轮已中断。插件重启后，可在原任务继续。';
  expect(host.textContent).toContain(copy);
  expect(host.textContent).not.toContain(i18n.t('session.tail.replyFailed'));
  expect(host.textContent).not.toContain(message);
  expect(normalizeRemoteMessages([errorRow])[0]!.body).toBe(copy);
});

it.each(['live', 'tail'] as const)('keeps Pi SDK details out of the %s summary but available for diagnosis', async surface => {
  await i18n.changeLanguage('en');
  const message = '400: image rejected';
  const sdkError = '400 {"error":{"code":"image_limit","message":"image rejected","param":"images"},"request_id":"req_tail"}';
  const errorRow = { ...row(message), content: { message, sdkError } };
  const state = resolveSessionTailBanner({ messages: [errorRow], session: null, projection: { error: null, credentialSwitchWait: null },
    isSessionStreaming: false, continuationInFlight: false, sessionMetadataSyncedForConnection: true,
    interruptAcked: false, hiddenErrorClientIds: new Set() });
  const diagnose = vi.fn();
  await act(async () => root.render(surface === 'live'
    ? <InlineQueueSection projection={{ error: message } as InputProjection} errorDetails={sdkError}
        onRetryError={vi.fn()} onClearError={vi.fn()} onResume={vi.fn()} onDiagnose={diagnose} />
    : <SessionTailBanner state={state!} onContinue={vi.fn()} onDismiss={vi.fn()} onDiagnose={diagnose} />));
  expect(host.textContent).not.toContain('req_tail');
  await act(async () => clickText(i18n.t('session.tail.showErrorDetails')));
  expect(host.textContent).toContain('req_tail');
  expect(host.textContent).toContain('image_limit');
  await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="agentError.diagnose"]')!.click());
  expect(diagnose).toHaveBeenCalledWith(expect.objectContaining({ details: sdkError }));
});

it.each(['live', 'tail'] as const)('keeps silent-stop %s copy neutral and preserves diagnosis', async surface => {
  await i18n.changeLanguage('en');
  const message = '检测到空响应，自动续跑已暂停。自动续跑请求未派发。\nsilentStopFailureCause=dispatch-not-accepted';
  const reason = 'silent-stop-exhausted';
  const errorRow = { ...row(message), content: JSON.stringify({ message, reason, silentStopFailureCause: 'dispatch-not-accepted' }) };
  const state = resolveSessionTailBanner({ messages: [errorRow], session: null, projection: { error: null, credentialSwitchWait: null }, isSessionStreaming: false, continuationInFlight: false, sessionMetadataSyncedForConnection: true, interruptAcked: false, hiddenErrorClientIds: new Set() });
  const diagnose = vi.fn();
  await act(async () => root.render(surface === 'live'
    ? <InlineQueueSection projection={{ error: message, errorReason: reason } as InputProjection} onRetryError={vi.fn()} onContinueAfterError={vi.fn()} onClearError={vi.fn()} onResume={vi.fn()} onDiagnose={diagnose} />
    : <SessionTailBanner state={state!} onContinue={vi.fn()} onDismiss={vi.fn()} onDiagnose={diagnose} />));
  expect(host.textContent).toContain('An empty response was detected. Automatic continuation is paused.');
  expect(host.textContent).not.toContain('dispatch-not-accepted');
  await act(async () => clickText(i18n.t('session.tail.showErrorDetails')));
  expect(host.textContent).toContain('silentStopFailureCause=dispatch-not-accepted');
  await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="agentError.diagnose"]')!.click());
  expect(diagnose).toHaveBeenCalledWith(expect.objectContaining({ details: message, reason }));
});

it.each([
  ['codex_compaction_not_converging', '原因尚未确定'],
  ['codex_compaction_not_converging_model_switch', '切回原模型'],
] as const)('explains %s in the live queue, restored tail and history without resending', async (reason, detail) => {
  await i18n.changeLanguage('zh-CN');
  const message = 'Codex kept compacting the context without making progress — 3 compactions over 75s; ' +
    'the latest reported input size was about 286253 tokens. It was interrupted automatically to stop the loop.\n' +
    (reason === 'codex_compaction_not_converging'
      ? 'Compaction did not sufficiently reduce the reported context size. The cause has not been determined.'
      : 'This session switched model from "model-a" to "model-b" mid-conversation, and Codex keeps evaluating the context limit against the previous model\'s window. Switch back to "model-a" to continue here, or start a new task with "model-b".');
  const projection = normalizeInputProjection({
    error: message, errorReason: reason, queuePaused: false,
    pendingQueue: [{ clientId: 'queued', text: '继续', persistedContent: '继续', model: 'gpt-6.3-astra',
      workingDir: '', createOpts: {}, chatMessage: { role: 'user' } }],
  });
  const resume = vi.fn();
  await act(async () => root.render(<InlineQueueSection projection={projection}
    onRetryError={resume} onContinueAfterError={resume} onClearError={vi.fn()} onResume={resume} />));
  const errorRow = { ...row(message), content: JSON.stringify({ message, reason }) };
  const [history] = normalizeRemoteMessages([errorRow]);
  expect(history.body).toContain('Codex 反复压缩上下文');
  expect(history.body).toContain(detail);
  expect(history.body).toContain('排队消息');
  expect(history.body).toContain('只读');
  expect(history.body).toContain('不要重复提交');
  expect(host.textContent).toContain(history.body);
  expect(host.textContent).not.toContain('286253');
  const state = resolveSessionTailBanner({ messages: [errorRow], session: null,
    projection: { error: null, credentialSwitchWait: null }, isSessionStreaming: false,
    continuationInFlight: false, sessionMetadataSyncedForConnection: true,
    interruptAcked: false, hiddenErrorClientIds: new Set() });
  await act(async () => root.render(<SessionTailBanner state={state!} onContinue={resume} onDismiss={vi.fn()} />));
  expect(host.textContent).toContain(history.body);
  expect(host.textContent).not.toContain('286253');
  await act(async () => clickText(i18n.t('session.tail.showErrorDetails')));
  expect(host.textContent).toContain('286253');
  expect(resume).not.toHaveBeenCalled();
});

it('offers continuation for a reconnect stall until automatic recovery takes over', async () => {
  await i18n.changeLanguage('en');
  const reason = 'codex_reconnect_stalled';
  const message = 'The model connection has been retrying for 120s';
  const input = {
    messages: [{ ...row(message), content: { message, reason, reconnectHandoff: 'exhausted' } }], session: null,
    projection: { error: null, credentialSwitchWait: null }, isSessionStreaming: false,
    continuationInFlight: false, sessionMetadataSyncedForConnection: true,
    interruptAcked: false, hiddenErrorClientIds: new Set<string>(),
  };
  const resume = vi.fn();
  const tail = resolveSessionTailBanner(input);
  await act(async () => root.render(<SessionTailBanner state={tail!} onContinue={resume} onDismiss={vi.fn()} />));
  expect(host.textContent).toContain(i18n.t('session.tail.codexReconnectStalled'));
  expect(host.textContent).toContain(i18n.t('session.tail.reconnectAutoResumeExhausted'));
  await act(async () => clickText(i18n.t('session.tail.continueTask')));
  await act(async () => root.render(<InlineQueueSection projection={{ error: message, errorReason: reason, reconnectHandoff: 'disabled' } as InputProjection}
    onRetryError={vi.fn()} onContinueAfterError={resume} onClearError={vi.fn()} onResume={vi.fn()} />));
  await act(async () => clickText(i18n.t('session.tail.continueTask')));
  expect(host.textContent).toContain(i18n.t('session.tail.reconnectAutoResumeDisabled'));
  expect(resume).toHaveBeenCalledTimes(2);
  expect(resolveSessionTailBanner({ ...input,
    projection: { ...input.projection, autoResumePending: { reason, attempt: 1, maxAttempts: 5 } },
  })).toBeNull();
});

it('labels a settled error as a continuation and only offers resend for retained input', async () => {
  await i18n.changeLanguage('en');
  const message = 'Model output contains an unrecoverable tool call. Previously delivered tool calls must not be executed again on retry.';
  const resume = vi.fn(), retry = vi.fn(), clear = vi.fn();
  const show = (error: string, errorRetryText: string | null) => act(async () => root.render(<InlineQueueSection
    projection={{ error, errorRetryText } as InputProjection}
    onRetryError={retry} onContinueAfterError={resume} onClearError={clear} onResume={vi.fn()} />));
  await show(message, null);
  await act(async () => clickText(i18n.t('session.tail.continueTask')));
  expect(resume).toHaveBeenCalledTimes(1);
  expect(retry).not.toHaveBeenCalled();

  const tail = resolveSessionTailBanner({ messages: [row(message)], session: null,
    projection: { error: null, credentialSwitchWait: null }, isSessionStreaming: false,
    continuationInFlight: false, sessionMetadataSyncedForConnection: true,
    interruptAcked: false, hiddenErrorClientIds: new Set<string>() });
  expect(tail?.kind === 'error-tail' && tail.rawError).toBe(message);
  await act(async () => root.render(<SessionTailBanner state={tail!} onContinue={resume} onDismiss={clear} />));
  await act(async () => clickText(i18n.t('session.tail.continueTask')));
  expect(resume).toHaveBeenCalledTimes(2);
  expect(retry).not.toHaveBeenCalled();

  await show('Request failed before sending', 'retained user input');
  await act(async () => clickText(i18n.t('message.queue.retrySend')));
  expect(retry).toHaveBeenCalledOnce();
  expect(resume).toHaveBeenCalledTimes(2);
});

it('offers diagnosis after expanding details with a redacted prompt for the failed session', async () => {
  await i18n.changeLanguage('en');
  const onDiagnose = vi.fn();
  const error = 'Unexpected provider failure; api_key=private-test-value';
  await act(async () => root.render(<SessionTailBanner
    state={{ kind: 'error-tail', text: 'Reply failed', rawError: error, reason: 'tool_use_loop_detected', clientId: 'e', continueKind: 'error', retryable: true }}
    onContinue={vi.fn()} onDismiss={vi.fn()} onDiagnose={onDiagnose} />));
  expect(host.querySelector('[data-testid="agentError.diagnose"]')).toBeNull();
  await act(async () => clickText(i18n.t('session.tail.showErrorDetails')));
  await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="agentError.diagnose"]')!.click());
  const prompt = buildErrorDiagnosisPrompt(i18n.t, 'cindy://session/s1', { ...onDiagnose.mock.calls[0][0], reason: 'unexpected api_key=private-reason-value' });
  expect(prompt).toContain('cindy://session/s1');
  expect(prompt).toContain('Reply failed');
  expect(prompt).toContain('reason: unexpected');
  expect(prompt).not.toContain('private-test-value');
  expect(prompt).not.toContain('private-reason-value');
});

it('shows buddy model setup in the live send error and waits for an explicit retry', async () => {
  await i18n.changeLanguage('zh-CN');
  const retry = vi.fn();
  const error = '[PRECONDITION_FAILED] 请先选择已开启的伙伴模型';
  await act(async () => root.render(<InlineQueueSection
    projection={{ error, errorRetryText: 'original' } as InputProjection}
    onRetryError={retry} onClearError={vi.fn()} onResume={vi.fn()}
  />));
  expect(host.textContent).toContain(i18n.t('session.tail.companionModelRequired'));
  expect(retry).not.toHaveBeenCalled();
  await act(async () => clickText(i18n.t('message.queue.retrySend')));
  expect(retry).toHaveBeenCalledOnce();
});

describe.each(SUPPORTED_LOCALES)('mobile errors in %s', locale => {
  it('distinguishes a Codex compaction stop from a model switch and an unknown error', async () => {
    await i18n.changeLanguage(locale);
    const generic = localizeAgentError('codex_compaction_not_converging', null);
    const switched = localizeAgentError('codex_compaction_not_converging_model_switch', null);
    expect(generic).toContain('Codex');
    expect(switched).toContain('Codex');
    expect(generic).not.toBe(switched);
    expect(generic).toBe(i18n.getResource(locale, 'common', 'session.tail.codexCompactionNotConverging'));
    expect(switched).toBe(i18n.getResource(locale, 'common', 'session.tail.codexCompactionNotConvergingModelSwitch'));
    expect(localizeAgentError(null, null, 'Codex kept compacting the context')).toBeNull();
  });

  it.each(['live', 'tail'] as const)('offers explicit %s recovery without automatically retrying', async surface => {
    await i18n.changeLanguage(locale);
    const recover = vi.fn();
    const retry = vi.fn();
    const dismiss = vi.fn();
    const error = 'stream disconnected before completion: stream closed before response.completed';
    const renderBanner = (busy: boolean) => surface === 'live'
      ? <InlineQueueSection projection={{ error, errorRetryText: 'original' } as InputProjection} busy={busy}
          onRecoverHistory={recover} onRetryError={retry} onClearError={dismiss} onResume={vi.fn()} />
      : <SessionTailBanner state={{ kind: 'error-tail', text: error, rawError: error, clientId: 'e', continueKind: 'error', retryable: true }}
          busy={busy} onRecoverHistory={recover} onContinue={retry} onDismiss={dismiss} />;
    await act(async () => root.render(renderBanner(false)));
    expect(host.textContent).toContain(i18n.t('session.tail.readableHistoryRecoveryDescription'));
    expect(recover).not.toHaveBeenCalled();
    await act(async () => clickText(i18n.t('session.tail.readableHistoryRecovery')));
    expect(recover).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
    await act(async () => root.render(renderBanner(true)));
    const button = host.querySelector<HTMLButtonElement>('[data-testid="session.readableHistoryRecovery"]')!;
    const closeId = surface === 'live' ? 'queue.inline.clearErrorButton' : 'session.tailBanner.dismiss';
    const close = host.querySelector<HTMLButtonElement>(`[data-testid="${closeId}"]`)!;
    expect(close.disabled).toBe(true);
    await act(async () => close.click());
    expect(dismiss).not.toHaveBeenCalled();
    expect(button.disabled).toBe(true);
    await act(async () => button.click());
    expect(recover).toHaveBeenCalledOnce();
    await act(async () => root.render(renderBanner(false)));
    await act(async () => host.querySelector<HTMLButtonElement>(`[data-testid="${closeId}"]`)!.click());
    expect(dismiss).toHaveBeenCalledOnce();
  });

  it.each(['live', 'tail'] as const)('localizes %s, preserves retry and switches locale without another request', async surface => {
    await i18n.changeLanguage(locale);
    for (const key of ['requestFormatError', 'replyFailed', 'showErrorDetails', 'hideErrorDetails', 'retry']) {
      expect(i18n.getResource(locale, 'common', `session.tail.${key}`)).toBeTypeOf('string');
    }
    const retry = vi.fn();
    const state = resolveSessionTailBanner({ messages: [row(raw)], session: null, projection: { error: null, credentialSwitchWait: null }, isSessionStreaming: false, continuationInFlight: false, sessionMetadataSyncedForConnection: true, interruptAcked: false, hiddenErrorClientIds: new Set() });
    expect(state?.kind).toBe('error-tail');
    await act(async () => root.render(surface === 'live'
      ? <InlineQueueSection projection={{ error: raw, errorRetryText: 'original-welcome' } as InputProjection} readOnlyReason={null} onRetryError={retry} onClearError={vi.fn()} onResume={vi.fn()} />
      : <SessionTailBanner state={state!} onContinue={retry} onDismiss={vi.fn()} />));
    expect(host.textContent).toContain(i18n.t('session.tail.requestFormatError'));
    expect(host.textContent).not.toContain('Responses-Lite');
    expect(retry).not.toHaveBeenCalled();
    await act(async () => clickText(i18n.t('session.tail.showErrorDetails')));
    expect(host.textContent).toContain(raw);
    await act(async () => clickText(i18n.t('session.tail.hideErrorDetails')));
    const next = locale === 'en' ? 'ja' : 'en';
    await act(async () => { await i18n.changeLanguage(next); });
    expect(host.textContent).toContain(i18n.t('session.tail.requestFormatError'));
    expect(host.textContent).toContain(i18n.t('session.tail.showErrorDetails'));
    const retryButton = host.querySelector<HTMLButtonElement>(`[data-testid="${surface === 'live' ? 'queue.inline.retryButton' : 'session.tailBanner.continue'}"]`)!;
    await act(async () => retryButton.click());
    expect(retry).toHaveBeenCalledOnce();
  });

  it('names an account usage limit instead of a generic reply failure', async () => {
    await i18n.changeLanguage(locale);
    const summary = i18n.t('session.tail.usageLimitReached');
    expect(summary).not.toBe(i18n.t('session.tail.replyFailed'));
    const [history] = normalizeRemoteMessages([row("You've hit your session limit · resets 1:20am (Asia/Shanghai)")]);
    expect(history.body).toBe(summary);
    await act(async () => root.render(<InlineQueueSection
      projection={{ error: 'rate_limit', errorRetryText: 'original', usageLimitWait: { resumeAt: Date.now() + 3_600_000 } } as InputProjection}
      readOnlyReason={null} onRetryError={vi.fn()} onClearError={vi.fn()} onResume={vi.fn()} />));
    expect(host.textContent).toContain(summary);
    expect(host.textContent).not.toContain(i18n.t('session.tail.replyFailed'));
    expect(host.querySelector('[data-testid="queue.inline.usageLimitWait"]')).toBeTruthy();
  });

  it('localizes plugin-engine quota, overload and auth errors in history and live surfaces', async () => {
    await i18n.changeLanguage(locale);
    const quotaRaw =
      'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h13m2s.';
    const verifyRaw = 'Google account verification is required.';
    const licenseRaw = 'The Google account has no valid license for this product.';
    const sourceRaw = 'The current model source is unavailable.';
    const [quotaByReason, quotaByText, overloaded, authRequired, verification, license, source] = normalizeRemoteMessages([
      { ...row(quotaRaw), id: 'acp-limit', clientId: 'acp-limit', content: JSON.stringify({ message: quotaRaw, reason: 'acp-usage-limit' }) },
      { ...row(quotaRaw), id: 'acp-text', clientId: 'acp-text' },
      { ...row('Upstream busy'), id: 'acp-busy', clientId: 'acp-busy', content: JSON.stringify({ message: 'Upstream busy', reason: 'acp-overloaded' }) },
      { ...row('Sign in again'), id: 'acp-auth', clientId: 'acp-auth', content: JSON.stringify({ message: 'Sign in again', reason: 'acp-auth-required' }) },
      { ...row(verifyRaw), id: 'acp-verify', clientId: 'acp-verify', content: JSON.stringify({ message: verifyRaw, reason: 'acp-auth-required' }) },
      { ...row(licenseRaw), id: 'acp-license', clientId: 'acp-license', content: JSON.stringify({ message: licenseRaw, reason: 'acp-auth-required' }) },
      { ...row(sourceRaw), id: 'acp-source', clientId: 'acp-source', content: JSON.stringify({ message: sourceRaw, reason: 'provider_auth_or_access' }) },
    ]);
    expect(quotaByReason.body).toBe(i18n.t('session.tail.usageLimitReached'));
    expect(quotaByText.body).toBe(i18n.t('session.tail.usageLimitReached'));
    expect(overloaded.body).toBe(i18n.t('interaction.contextSheet.goalStatus.capacityLimited'));
    expect(authRequired.body).toBe(i18n.t('chat.subscriptionAccountError.loginRequired'));
    expect(verification.body).toBe(i18n.t('chat.subscriptionAccountError.verificationRequired'));
    expect(license.body).toBe(i18n.t('chat.subscriptionAccountError.licenseRequired'));
    expect(source.body).toBe(i18n.t('chat.subscriptionAccountError.sourceUnavailable'));
    await act(async () => root.render(<InlineQueueSection
      projection={{ error: quotaRaw, errorReason: 'acp-usage-limit', errorRetryText: 'original' } as InputProjection}
      readOnlyReason={null} onRetryError={vi.fn()} onClearError={vi.fn()} onResume={vi.fn()} />));
    expect(host.textContent).toContain(i18n.t('session.tail.usageLimitReached'));
    expect(host.textContent).not.toContain(i18n.t('session.tail.replyFailed'));
  });

  it('localizes historical errors and only discloses redacted unknown diagnostics', async () => {
    await i18n.changeLanguage(locale);
    const [lite, unknown] = normalizeRemoteMessages([row(raw), { ...row('Provider exploded; api_key=private-test-value'), id: 'unknown', clientId: 'unknown' }]);
    expect(lite.body).toBe(i18n.t('session.tail.requestFormatError'));
    expect(unknown.body).toBe(i18n.t('session.tail.replyFailed'));
    await act(async () => root.render(<AgentErrorDetails message={unknown.rawError!} />));
    expect(host.textContent).not.toContain('Provider exploded');
    await act(async () => clickText(i18n.t('session.tail.showErrorDetails')));
    expect(host.textContent).toContain('Provider exploded');
    expect(host.textContent).toContain('[REDACTED]');
    expect(host.textContent).not.toContain('private-test-value');
  });
});


describe.each(SUPPORTED_LOCALES)('known mobile remote errors in %s', locale => {
  it.each([
    ['User instructions changed; retry against the latest authorization.', 'INSTRUCTIONS_CHANGED'],
    ['Plugin or task Auto authorization is no longer active.', 'AUTHORIZATION_INACTIVE'],
    ['Command review needs concrete command text.', 'MISSING_EVIDENCE'],
    ['Reviewer text api_key=private-test-value', null],
  ])('preserves the fixed MCP cause across error surfaces: %s', async (cause, suffix) => {
    await i18n.changeLanguage(locale);
    const error = `[MCP_APPROVAL_AUTO_BLOCKED] Automatic approval review blocked this tool call. No user rejection was received. ${cause}`;
    const key = `session.remoteError.MCP_APPROVAL_AUTO_BLOCKED${suffix ? `_${suffix}` : ''}`;
    const localized = i18n.getResource(locale, 'common', key);
    expect(localized).toBeTypeOf('string');
    expect(unclassifiedAgentErrorI18nKey(error)).toBe(key);
    const [historical] = normalizeRemoteMessages([row(error)]);
    expect(historical.body).toBe(localized);
    expect(historical.errorSummaryKey).toBe(key);
    expect(historical.rawError).toBe(error);
    const state = resolveSessionTailBanner({ messages: [row(error)], session: null,
      projection: { error: null, credentialSwitchWait: null }, isSessionStreaming: false,
      continuationInFlight: false, sessionMetadataSyncedForConnection: true,
      interruptAcked: false, hiddenErrorClientIds: new Set() });
    const retry = vi.fn();
    for (const surface of ['live', 'tail']) {
      await act(async () => root.render(surface === 'live'
        ? <InlineQueueSection projection={{ error, errorRetryText: 'original' } as InputProjection}
            onRetryError={retry} onClearError={vi.fn()} onResume={vi.fn()} />
        : <SessionTailBanner state={state!} onContinue={retry} onDismiss={vi.fn()} />));
      expect(host.textContent).toContain(localized);
      expect(host.textContent).not.toContain('private-test-value');
      expect(host.textContent).not.toContain('No user rejection was received.');
    }
    expect(retry).not.toHaveBeenCalled();
  });
  it('explains guest resume rejection without offering the same failed send', async () => {
    await i18n.changeLanguage(locale);
    const error = 'LAZY_CREATE_FAILED: [REMOTE_AGENT_INVALID] this conversation cannot be resumed on this computer';
    const key = 'session.remoteError.REMOTE_AGENT_RESUME_UNAVAILABLE';
    expect(i18n.exists(key)).toBe(true);
    const [historical] = normalizeRemoteMessages([row(error)]);
    expect(historical.errorSummaryKey).toBe(key);
    expect(historical.body).toBe(i18n.t(key));
    expect(historical.rawError).toBe(error);
    const state = resolveSessionTailBanner({ messages: [row(error)], session: null,
      projection: { error: null, credentialSwitchWait: null }, isSessionStreaming: false,
      continuationInFlight: false, sessionMetadataSyncedForConnection: true,
      interruptAcked: false, hiddenErrorClientIds: new Set() });
    expect(state?.kind === 'error-tail' && state.retryable).toBe(false);
    const retry = vi.fn();
    const clear = vi.fn();
    const projection = { error, errorRetryText: 'original user message' } as InputProjection;
    for (const surface of ['live', 'tail'] as const) {
      await act(async () => root.render(surface === 'live'
        ? <InlineQueueSection projection={projection} onRetryError={retry} onContinueAfterError={retry}
            onClearError={clear} onResume={vi.fn()} />
        : <SessionTailBanner state={state!} onContinue={retry} onDismiss={clear} />));
      expect(host.textContent).toContain(i18n.t(key));
      expect(host.querySelector('[data-testid="queue.inline.retryButton"]')).toBeNull();
      expect(host.querySelector('[data-testid="session.tailBanner.continue"]')).toBeNull();
    }
    expect(projection.errorRetryText).toBe('original user message');
    expect(retry).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
  });
  it('keeps a wrapped member budget pause understandable in history and action errors', async () => {
    await i18n.changeLanguage(locale);
    const message = '403 proxy: [REMOTE_AGENT_MEMBER_BUDGET_PAUSED] technical fallback';
    const key = 'session.remoteError.REMOTE_AGENT_MEMBER_BUDGET_PAUSED';
    expect(requiresAgentErrorConfigurationChange(message)).toBe(true);
    expect(remoteActionErrorI18nKey(message)).toBe(key);
    const [normalized] = normalizeRemoteMessages([row(message)]);
    expect(normalized.body).toBe(i18n.t(key));
    expect(normalized.body).not.toContain('technical fallback');
  });
  it('keeps a wrapped member 30d token limit pause understandable in history and action errors', async () => {
    await i18n.changeLanguage(locale);
    const message = '403 proxy: [REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED] technical fallback';
    const key = 'session.remoteError.REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED';
    expect(requiresAgentErrorConfigurationChange(message)).toBe(true);
    expect(remoteActionErrorI18nKey(message)).toBe(key);
    const [normalized] = normalizeRemoteMessages([row(message)]);
    expect(normalized.body).toBe(i18n.t(key));
    expect(normalized.body).not.toContain('technical fallback');
  });
  it.each(['DEVICE_LIMIT', 'TOTAL_LIMIT', 'MEMBER_RELAY_RATE'])('recognizes wrapped %s errors from the remote computer', async reason => {
    await i18n.changeLanguage(locale);
    const message = `LAZY_CREATE_FAILED: [REMOTE_AGENT_BUSY] [${reason}] upstream diagnostic`;
    const key = `session.remoteError.REMOTE_AGENT_${reason}`;
    expect(i18n.exists(key)).toBe(true);
    if (reason === 'MEMBER_RELAY_RATE') expect(remoteActionErrorI18nKey(message)).toBe(key);
    expect(unclassifiedAgentErrorI18nKey(message)).toBe(key);
    const [normalized] = normalizeRemoteMessages([row(message)]);
    expect(normalized.body).toBe(i18n.t(key));
    expect(normalized.body).not.toContain('upstream diagnostic');
    expect(unclassifiedAgentErrorI18nKey('[REMOTE_AGENT_BUSY] too many tasks')).toBe('session.remoteError.REMOTE_AGENT_BUSY');
  });

  it('explains a remote conversation that could not be resumed instead of a generic reply failure', async () => {
    await i18n.changeLanguage(locale);
    const message = '[REMOTE_AGENT_RESUME_LOST] The earlier conversation on the other computer could not be resumed, so the agent continues without it.';
    const key = 'session.remoteError.REMOTE_AGENT_RESUME_LOST';
    expect(unclassifiedAgentErrorI18nKey(message)).toBe(key);
    expect(i18n.t(key)).not.toBe(i18n.t('session.tail.replyFailed'));
    const [normalized] = normalizeRemoteMessages([row(message)]);
    expect(normalized.body).toBe(i18n.t(key));
  });

  it('localizes a remote fork failure in one-shot action errors', async () => {
    await i18n.changeLanguage(locale);
    expect(remoteActionErrorI18nKey('[IPC_ERROR] [REMOTE_AGENT_FORK_FAILED] the conversation could not be forked'))
      .toBe('session.remoteError.REMOTE_AGENT_FORK_FAILED');
    expect(remoteActionErrorI18nKey('[REMOTE_FUTURE] private diagnostic')).toBeNull();
    expect(remoteActionErrorI18nKey('[NOT_FOUND] message missing')).toBeNull();
  });

  it('has every desktop bracket-code translation without relying on fallback languages', async () => {
    await i18n.changeLanguage(locale);
    const desktop = JSON.parse(readFileSync(`../desktop/src/renderer/i18n/locales/${locale}/common.json`, 'utf8'));
    for (const [code, translation] of Object.entries(desktop.chat.remoteError)) {
      if (!parseAgentErrorCode(`[${code}] diagnostic`)) continue;
      const key = `session.remoteError.${code}`;
      const translated = i18n.getResource(locale, 'common', key);
      expect(translated).toBeTypeOf('string');
      expect(translated.length).toBeGreaterThan(0);
      expect(translated.match(/{{[^}]+}}/g) ?? []).toEqual((translation as string).match(/{{[^}]+}}/g) ?? []);
      expect(unclassifiedAgentErrorI18nKey(`[${code}] diagnostic`)).toBe(key);
    }
    expect(unclassifiedAgentErrorI18nKey('[REMOTE_FUTURE] private diagnostic')).toBe('session.tail.replyFailed');
    expect(unclassifiedAgentErrorI18nKey('[CUSTOM_ERROR] private diagnostic')).toBe('session.tail.replyFailed');
  });

  it('explains a blocked selected route even when its name is unavailable', async () => {
    await i18n.changeLanguage(locale);
    const message = '[MODEL_SELECTION_UNAVAILABLE] Route unavailable: {"name":"","reasons":[]}';
    const expected = i18n.t('models.modelGroups.picker.selectedRouteUnavailable');
    expect(expected).not.toBe('models.modelGroups.picker.selectedRouteUnavailable');
    expect(localizeUnclassifiedAgentError(message)).toBe(expected);
    expect(normalizeRemoteMessages([row(message)])[0]?.body).toBe(expected);
  });

  it.each(['REMOTE_AGENT_TIMEOUT', 'REMOTE_AGENT_LINK_BUSY', 'REMOTE_AGENT_UNRESPONSIVE', 'REMOTE_AGENT_OFFLINE', 'REMOTE_AGENT_ACCESS_DENIED', 'REMOTE_LOCAL_ONLY_PROVIDER', 'DEVICE_LINK_MEDIA_TRANSFER_FAILED', 'DEVICE_LINK_MEDIA_ACCESS_DENIED', 'MCP_APPROVAL_CONFIRMATION_TIMEOUT', 'SSH_HARNESS_SWITCH_UNSUPPORTED', 'MODEL_SELECTION_UNAVAILABLE', 'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN', 'MODEL_CATALOG_UNCONFIRMED', 'HARNESS_SWITCH_NOT_READY', 'SNAPSHOT_DISPATCH_INTENT_TIMEOUT'])(
    'preserves %s guidance across history, live and tail, including language changes', async code => {
      await i18n.changeLanguage(locale);
      const message = `Error invoking remote method 'maker:send': Error: [${code}] upstream diagnostic; api_key=private-test-value`;
      const key = `session.remoteError.${code}`;
      const [historical] = normalizeRemoteMessages([row(message)]);
      expect(historical.body).toBe(i18n.t(key));
      expect(historical.errorSummaryKey).toBe(key);
      expect(historical.rawError).toBe(message);
      const state = resolveSessionTailBanner({ messages: [row(message)], session: null, projection: { error: null, credentialSwitchWait: null }, isSessionStreaming: false, continuationInFlight: false, sessionMetadataSyncedForConnection: true, interruptAcked: false, hiddenErrorClientIds: new Set() });
      expect(state?.kind).toBe('error-tail');
      const retryable = code !== 'REMOTE_LOCAL_ONLY_PROVIDER';
      expect(state?.kind === 'error-tail' && state.retryable).toBe(retryable);
      for (const surface of ['live', 'tail'] as const) {
        await i18n.changeLanguage(locale);
        const retry = vi.fn();
        const clear = vi.fn();
        await act(async () => root.render(surface === 'live'
          ? <InlineQueueSection projection={{ error: message, errorRetryText: 'original user message' } as InputProjection} readOnlyReason={null} onRetryError={retry} onClearError={clear} onResume={vi.fn()} />
          : <SessionTailBanner state={state!} onContinue={retry} onDismiss={clear} />));
        expect(host.textContent).toContain(i18n.t(key));
        expect(host.textContent).not.toContain('upstream diagnostic');
        expect(host.textContent).not.toContain(i18n.t('session.tail.replyFailed'));
        await act(async () => clickText(i18n.t('session.tail.showErrorDetails')));
        expect(host.textContent).toContain('upstream diagnostic');
        expect(host.textContent).not.toContain('private-test-value');
        await act(async () => clickText(i18n.t('session.tail.hideErrorDetails')));
        await act(async () => { await i18n.changeLanguage(locale === 'en' ? 'ja' : 'en'); });
        expect(host.textContent).toContain(i18n.t(key));
        expect(host.textContent).toContain(i18n.t('session.tail.showErrorDetails'));
        const retryButton = host.querySelector<HTMLButtonElement>(`[data-testid="${surface === 'live' ? 'queue.inline.retryButton' : 'session.tailBanner.continue'}"]`);
        if (retryable) {
          expect(retryButton).toBeTruthy();
          await act(async () => retryButton!.click());
          expect(retry).toHaveBeenCalledOnce();
        } else {
          expect(retryButton).toBeNull();
          expect(retry).not.toHaveBeenCalled();
        }
        const clearButton = host.querySelector<HTMLButtonElement>(`[data-testid="${surface === 'live' ? 'queue.inline.clearErrorButton' : 'session.tailBanner.dismiss'}"]`);
        expect(clearButton).toBeTruthy();
        await act(async () => clearButton!.click());
        expect(clear).toHaveBeenCalledOnce();
      }
    },
  );
});

it.each(['REMOTE_LOCAL_ONLY_PROVIDER', 'REMOTE_COMPAT_MODE_UNSUPPORTED', 'REMOTE_LOCAL_ATTACHMENT_UNSUPPORTED', 'DEVICE_LINK_CONTROL_DISABLED'])(
  'does not suggest resending unchanged content for %s', code => {
    expect(requiresAgentErrorConfigurationChange(`[${code}] diagnostic`)).toBe(true);
  },
);
it.each(['REMOTE_DAEMON_CLOSED', 'REMOTE_GATEWAY_ENDPOINT_UNAVAILABLE', 'DEVICE_LINK_MEDIA_TRANSFER_FAILED', 'DEVICE_LINK_MEDIA_ACCESS_DENIED', 'MCP_APPROVAL_CONFIRMATION_TIMEOUT', 'REMOTE_FUTURE'])(
  'preserves retry for recoverable or unclassified %s', code => {
    expect(requiresAgentErrorConfigurationChange(`[${code}] diagnostic`)).toBe(false);
  },
);


describe.each(SUPPORTED_LOCALES)('WeChat auto-review guidance in %s', locale => {
  const message = '[AUTO_REVIEW_UNAVAILABLE] upstream diagnostic; api_key=private-test-value';

  it('asks for direct confirmation on live, tail, and history', async () => {
    await i18n.changeLanguage(locale);
    const wechatKey = 'session.remoteError.AUTO_REVIEW_UNAVAILABLE_WECHAT';
    const genericKey = 'session.remoteError.AUTO_REVIEW_UNAVAILABLE';
    expect(unclassifiedAgentErrorI18nKey(message, 'wechat')).toBe(wechatKey);
    expect(unclassifiedAgentErrorI18nKey(message, 'desktop')).toBe(genericKey);
    const [historical] = normalizeRemoteMessages([row(message)], { sessionSource: 'wechat' });
    expect(historical.body).toBe(i18n.t(wechatKey));
    expect(historical.body).not.toContain('Switch this task');
    expect(historical.errorSummaryKey).toBe(wechatKey);
    const state = resolveSessionTailBanner({
      messages: [row(message)],
      session: { source: 'wechat', activeTurnStartedAt: null, lastTurnEndedAt: null, clearedAt: null },
      projection: { error: null, credentialSwitchWait: null },
      isSessionStreaming: false,
      continuationInFlight: false,
      sessionMetadataSyncedForConnection: true,
      interruptAcked: false,
      hiddenErrorClientIds: new Set(),
    });
    expect(state?.kind).toBe('error-tail');
    if (state?.kind !== 'error-tail') return;
    expect(state.text).toBe(i18n.t(wechatKey));
    await act(async () => root.render(<InlineQueueSection
      projection={{ error: message, errorRetryText: 'original user message' } as InputProjection}
      sessionSource="wechat"
      readOnlyReason={null}
     
      onRetryError={vi.fn()}
      onClearError={vi.fn()}
      onResume={vi.fn()}
    />));
    expect(host.textContent).toContain(i18n.t(wechatKey));
    expect(host.textContent).not.toContain(i18n.t(genericKey));
  });

  it('explains an unreachable shared Codex login instead of an unclassified failure', async () => {
    await i18n.changeLanguage(locale);
    const error =
      'LAZY_CREATE_FAILED: codex not authenticated: codex_shared_auth_link_unavailable';
    const key = 'deviceLink.agentAuth.sharedLinkUnavailable';
    const reason = 'codex_shared_auth_link_unavailable';
    expect(i18n.exists(key)).toBe(true);
    const localized = i18n.t(key, { agent: 'Codex', reason });
    expect(localized).not.toBe(i18n.t('deviceLink.agentAuth.default', { agent: 'Codex', reason }));
    expect(localized).not.toContain(reason);
    const [historical] = normalizeRemoteMessages([row(error)]);
    expect(historical.body).toBe(localized);
    expect(historical.rawError).toBe(error);
    await act(async () => root.render(<InlineQueueSection
      projection={{ error, errorRetryText: 'original' } as InputProjection}
      onRetryError={vi.fn()} onClearError={vi.fn()} onResume={vi.fn()} />));
    expect(host.textContent).toContain(localized);
    expect(host.textContent).not.toContain(reason);
    const state = resolveSessionTailBanner({
      messages: [row(error)], session: null, projection: { error: null, credentialSwitchWait: null },
      isSessionStreaming: false, continuationInFlight: false, sessionMetadataSyncedForConnection: true,
      interruptAcked: false, hiddenErrorClientIds: new Set(),
    });
    expect(state?.kind === 'error-tail' && state.retryable).toBe(true);
    expect(state?.kind === 'error-tail' && state.text).toBe(localized);
    await act(async () => root.render(<SessionTailBanner
      state={state!} onContinue={vi.fn()} onDismiss={vi.fn()} />));
    expect(host.textContent).toContain(localized);
    expect(host.querySelector('[data-testid="session.tailBanner.continue"]')).not.toBeNull();
  });
});

it('shows plugin cooldown and viewer-local retry time in the mobile queue', async () => {
  await i18n.changeLanguage('zh-CN');
  const until = Date.now() + 120_000;
  const error = `LAZY_CREATE_FAILED: [PLUGIN_ENGINE_POOL_UNAVAILABLE] cooling\nresetAtMs=${until}\nCause: Error: No subscription account is available`;
  await act(async () => root.render(<InlineQueueSection
    projection={{ error, errorRetryText: 'original' } as InputProjection}
    onRetryError={vi.fn()} onClearError={vi.fn()} onResume={vi.fn()} />));
  expect(host.textContent).toContain('订阅账号正在冷却');
  expect(host.textContent).toContain(new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(until));
  expect(host.textContent).not.toContain('PLUGIN_ENGINE_POOL_UNAVAILABLE');
});

it('explains a mixed subscription pool failure in the mobile queue', async () => {
  await i18n.changeLanguage('zh-CN');
  const until = Date.now() + 3_600_000;
  const error = `LAZY_CREATE_FAILED: [SUBSCRIPTION_POOL_MODEL_LIMITED] diagnostic\nresetAtMs=${until}\notherAccountSignedOut=true`;
  await act(async () => root.render(<InlineQueueSection
    projection={{ error, errorRetryText: 'original' } as InputProjection}
    onRetryError={vi.fn()} onClearError={vi.fn()} onResume={vi.fn()} />));
  expect(host.textContent).toContain('当前模型的订阅额度已达上限');
  expect(host.textContent).toContain(new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(until));
  expect(host.textContent).toContain('另有订阅账号已退出登录');
  expect(host.textContent).not.toContain('LAZY_CREATE_FAILED');
});

it('shows provider-group model cooling with model name and local reset time without claiming full-pool exhaustion', async () => {
  const until = Date.now() + 4 * 86_400_000;
  const error = `LAZY_CREATE_FAILED: [REMOTE_AGENT_GROUP_COOLING] provider group members for this model are cooling down\nmodel=claude-fable-5-2\nresetAtMs=${until}`;
  await i18n.changeLanguage('zh-CN');
  await act(async () => root.render(<InlineQueueSection
    projection={{ error, errorRetryText: 'original' } as InputProjection}
    onRetryError={vi.fn()} onClearError={vi.fn()} onResume={vi.fn()} />));
  expect(host.textContent).toContain('claude-fable-5-2');
  expect(host.textContent).toContain('正在冷却');
  expect(host.textContent).toContain(new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(until));
  expect(host.textContent).not.toContain('REMOTE_AGENT_GROUP_COOLING');
  expect(host.textContent).not.toContain('resetAtMs=');
  expect(host.textContent).not.toContain('已达上限');

  await i18n.changeLanguage('en');
  const enText = localizeUnclassifiedAgentError(error);
  expect(enText).toContain('claude-fable-5-2');
  expect(enText).toContain('cooling down');
  expect(enText).toContain(new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' }).format(until));
  expect(enText).not.toContain('usage limit');
});

it('localizes bound-account exhaustion and old ambiguous startup errors', async () => {
  await i18n.changeLanguage('zh-CN');
  const error = 'LAZY_CREATE_FAILED: [SUBSCRIPTION_ACCOUNT_LIMITED] diagnostic\nresetAtMs=1900000000000';
  const text = localizeUnclassifiedAgentError(error);
  expect(text).toContain('用量已达上限');
  expect(text).not.toContain('不会自动换号');
  expect(text).not.toContain('需要重新登录');
  expect(text).not.toContain('resetAtMs=');
  const [normalized] = normalizeRemoteMessages([row(error)]);
  expect(normalized.body).toBe(text);
  await act(async () => root.render(<InlineQueueSection
    projection={{ error, errorRetryText: 'original' } as InputProjection}
    busy={false} onRetryError={vi.fn()} onClearError={vi.fn()} onResume={vi.fn()} />));
  expect(host.textContent).toContain(text);
  expect(host.textContent).not.toContain('LAZY_CREATE_FAILED');
  expect(localizeUnclassifiedAgentError('LAZY_CREATE_FAILED: The task subscription account requires login or quota reset'))
    .toBe(i18n.t('chat.subscriptionAccountError.legacy'));
});

it.each(['live', 'tail'] as const)('explains rejected shared history on mobile %s without unchanged retry', async surface => {
  await i18n.changeLanguage('zh-CN');
  const error = 'LAZY_CREATE_FAILED: [REMOTE_AGENT_INVALID] this conversation cannot be resumed on this computer';
  const retry = vi.fn();
  const state = resolveSessionTailBanner({ messages: [row(error)], session: null, projection: { error: null, credentialSwitchWait: null }, isSessionStreaming: false, continuationInFlight: false, sessionMetadataSyncedForConnection: true, interruptAcked: false, hiddenErrorClientIds: new Set() });
  expect(state?.kind === 'error-tail' && state.retryable).toBe(false);
  expect(requiresAgentErrorConfigurationChange(error)).toBe(true);
  expect(unclassifiedAgentErrorI18nKey(error)).toBe('session.remoteError.REMOTE_AGENT_RESUME_UNAVAILABLE');
  await act(async () => root.render(surface === 'live'
    ? <InlineQueueSection projection={{ error, errorRetryText: 'original' } as InputProjection}
        onRetryError={retry} onClearError={vi.fn()} onResume={vi.fn()} />
    : <SessionTailBanner state={state!} onContinue={retry} onDismiss={vi.fn()} />));
  expect(host.textContent).toContain(i18n.t('session.remoteError.REMOTE_AGENT_RESUME_UNAVAILABLE'));
  expect(host.textContent).not.toContain(i18n.t('session.remoteError.REMOTE_AGENT_INVALID'));
  expect(host.querySelector('[data-testid="queue.inline.retryButton"]')).toBeNull();
  expect([...host.querySelectorAll('button')].some(button => button.textContent === i18n.t('session.tail.retry'))).toBe(false);
  expect(retry).not.toHaveBeenCalled();
});

it.each(['live', 'tail'] as const)('renders quota guidance in the mobile %s surface', async surface => {
  await i18n.changeLanguage('zh-CN');
  const message = '[AUTO_REVIEW_UNAVAILABLE_QUOTA] PRIVATE_PROVIDER_BODY';
  const state = resolveSessionTailBanner({ messages: [row(message)], session: null,
    projection: { error: null, credentialSwitchWait: null }, isSessionStreaming: false, continuationInFlight: false,
    sessionMetadataSyncedForConnection: true, interruptAcked: false, hiddenErrorClientIds: new Set() });
  await act(async () => root.render(surface === 'live'
    ? <InlineQueueSection projection={{ error: message } as InputProjection} onRetryError={vi.fn()} onClearError={vi.fn()} onResume={vi.fn()} />
    : <SessionTailBanner state={state!} onContinue={vi.fn()} onDismiss={vi.fn()} />));
  expect(host.textContent).toContain(i18n.t('session.remoteError.AUTO_REVIEW_UNAVAILABLE_QUOTA'));
  expect(host.textContent).not.toMatch(/PRIVATE_PROVIDER_BODY|完全访问/);
  expect(normalizeRemoteMessages([row(message)])[0].body).toBe(i18n.t('session.remoteError.AUTO_REVIEW_UNAVAILABLE_QUOTA'));
});

it.each([
  ['live', 'stream disconnected before completion: stream closed before response.completed', true],
  ['tail', 'stream disconnected before completion: stream closed before response.completed', true],
  ['live', 'The request failed during streaming.', false],
  ['tail', 'The request failed during streaming.', false],
] as const)('classifies Codex stream-interrupt as streamInterrupted with explain on mobile %s (%s)', async (surface, error, expectsHistoryRecovery) => {
  await i18n.changeLanguage('zh-CN');
  const state = resolveSessionTailBanner({
    messages: [row(error)], session: null, projection: { error: null, credentialSwitchWait: null },
    isSessionStreaming: false, continuationInFlight: false, sessionMetadataSyncedForConnection: true,
    interruptAcked: false, hiddenErrorClientIds: new Set(),
  });
  const recoveryError = surface === 'live' ? error : (state?.kind === 'error-tail' ? state.rawError ?? state.text : '');
  const onRecoverHistory = canOfferCodexHistoryRecovery({ message: recoveryError, agentKind: 'codex' })
    ? vi.fn()
    : undefined;
  await act(async () => root.render(surface === 'live'
    ? <InlineQueueSection projection={{ error, errorRetryText: 'original' } as InputProjection}
        onRecoverHistory={onRecoverHistory} onRetryError={vi.fn()} onClearError={vi.fn()} onResume={vi.fn()} />
    : <SessionTailBanner state={state!} onRecoverHistory={onRecoverHistory} onContinue={vi.fn()} onDismiss={vi.fn()} />));
  expect(host.textContent).toContain(
    i18n.t(surface === 'live' ? 'session.tail.streamInterrupted' : 'session.tail.streamInterruptedRetry'),
  );
  expect(host.textContent).not.toContain(i18n.t('session.tail.replyFailed'));
  expect(Boolean(host.querySelector('[data-testid="session.readableHistoryRecovery"]'))).toBe(expectsHistoryRecovery);
  if (expectsHistoryRecovery) {
    expect(host.textContent).toContain(i18n.t('session.tail.readableHistoryRecoveryDescription'));
  } else {
    expect(host.textContent).not.toContain(i18n.t('session.tail.readableHistoryRecoveryDescription'));
  }
  await act(async () => clickText(i18n.t('session.tail.showErrorDetails')));
  expect(host.querySelector('[data-testid="agentError.explain"]')).not.toBeNull();
  expect(normalizeRemoteMessages([row(error)])[0].body).toBe(i18n.t('session.tail.streamInterrupted'));
});

it.each([
  'stream disconnected before completion: stream closed before response.completed',
  'The request failed during streaming.',
])('keeps Codex stream-interrupt with HTTP 502/503/504 on the mobile network path: %s', async message => {
  await i18n.changeLanguage('zh-CN');
  expect(localizeAgentError(undefined, null, `  ${message}  \n`)).toBe(i18n.t('session.tail.streamInterrupted'));
  for (const status of [502, 503, 504]) {
    expect(localizeAgentError(undefined, null, `${message} (HTTP ${status})`)).toBe(i18n.t('session.tail.networkUnreachable'));
  }
});

it('shows certificate guidance on mobile for remote history and live errors', async () => {
  await i18n.changeLanguage('zh-CN');
  const error = 'Connection error.: unable to get local issuer certificate (UNABLE_TO_GET_ISSUER_CERT_LOCALLY)';
  await act(async () => root.render(<InlineQueueSection projection={{ error } as InputProjection}
    onRetryError={vi.fn()} onClearError={vi.fn()} onResume={vi.fn()} />));
  expect(host.textContent).toContain(i18n.t('session.tail.certificateError'));
  expect(normalizeRemoteMessages([row(error)])[0].body).toBe(i18n.t('session.tail.certificateError'));
});

it('shows an unsent Pi restore timeout only for the recovered queue head', async () => {
  await i18n.changeLanguage('zh-CN');
  const timeout = 'LAZY_CREATE_FAILED: pi rpc timeout after 60000ms: switch_session';
  const pendingQueue = [{ clientId: 'first' }, { clientId: 'second' }];
  const recovery = { kind: 'queue-head', clientId: 'first' };
  const render = async (error: string, owner: unknown, queue = pendingQueue) => {
    await act(async () => root.render(<InlineQueueSection
      projection={{ error, recovery: owner, pendingQueue: queue, errorRetryText: 'original' } as InputProjection}
      onRetryError={vi.fn()} onClearError={vi.fn()} onResume={vi.fn()} />));
  };
  await render(timeout, recovery);
  expect(host.textContent).toContain('Pi 恢复任务超时。消息未发送，仍在队列。');
  await act(async () => clickText(i18n.t('session.tail.showErrorDetails')));
  expect(host.textContent).toContain(timeout);
  for (const owner of [undefined, { kind: 'active-turn', item: pendingQueue[0] }, { ...recovery, clientId: 'second' }]) {
    await render(timeout, owner);
    expect(host.textContent).toContain('回复未完成');
  }
  await render(timeout, recovery, []);
  expect(host.textContent).toContain('回复未完成');
  await render(timeout.replace('switch_session', 'get_state'), recovery);
  expect(host.textContent).toContain('回复未完成');
});

describe('Pi catalog miss on a retryable user queue head', () => {
  const error = "LAZY_CREATE_FAILED: Model 'chatgpt/gpt-6.3-astra' is unavailable in the current Pi catalog.";
  const state = (id = 'a') => ({
    error, queuePaused: false, pendingQueue: [{ clientId: id }], errorRetryText: 'original',
    recovery: { kind: 'queue-head', clientId: id }, tailRecovery: { id: 't', targetClientId: id, action: 'retry' },
  });
  const retry = vi.fn();
  const openPicker = vi.fn();
  const button = () => host.querySelector<HTMLButtonElement>('[data-testid="queue.inline.changeModelButton"]');
  const show = async (overrides: Record<string, unknown> = {}, opts: {busy?: boolean; readOnlyReason?: string; onChangeModel?: () => void} = {}) => {
    await act(async () => root.render(<InlineQueueSection projection={{ ...state(), ...overrides } as unknown as InputProjection}
      onChangeModel={openPicker} onRetryError={retry} onClearError={vi.fn()} onResume={vi.fn()} {...opts} />));
  };

  it.each(['LAZY_CREATE_FAILED', 'REHYDRATE_FAILED'])('keeps Pi pool guidance outside queue recovery (%s)', code => {
    const wrapped = error.replace('LAZY_CREATE_FAILED', code);
    expect(localizeAgentError(undefined, null, wrapped)).toBe(i18n.t('chat.subscriptionAccountError.poolUnavailable'));
    expect(localizeUnclassifiedAgentError(wrapped)).toBe(i18n.t('chat.subscriptionAccountError.poolUnavailable'));
  });

  it.each([
    error,
    error + ' Choose a different model for this task.',
    error.replace('LAZY_CREATE_FAILED', 'REHYDRATE_FAILED'),
    error.replace('LAZY_CREATE_FAILED', 'REHYDRATE_FAILED') + ' Choose a different model for this task.',
  ])('opens the picker without retrying: %s', async message => {
    retry.mockClear();
    openPicker.mockClear();
    await show({ error: message });
    expect(host.textContent).toContain(i18n.t('models.unified.draftModelUnavailable'));
    expect(button()?.disabled).toBe(false);
    await act(async () => button()?.click());
    expect(openPicker).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="queue.inline.retryButton"]')?.click());
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it.each(['   ', '__xdt_queue_retry__:a'])('preserves the host’s opaque retry token: %j', async errorRetryText => {
    await show({ errorRetryText });
    expect(button()).not.toBeNull();
  });

  it('allows a held predecessor only with per-message holds', async () => {
    const pendingQueue = [{ clientId: 'held', held: true }, { clientId: 'a' }];
    await show({ pendingQueue, queueHoldPerMessage: true });
    expect(button()).not.toBeNull();
    await show({ pendingQueue });
    expect(button()).toBeNull();
  });

  it.each([
    { error: 'Upstream said: ' + error }, { error: error + '\n' },
    { error: 'Upstream said: ' + error.replace('LAZY_CREATE_FAILED', 'REHYDRATE_FAILED') },
    { recovery: null }, { recovery: { kind: 'active-turn', clientId: 'a' } },
    { pendingQueue: [{ clientId: 'a', held: true }] }, { pendingQueue: [{ clientId: 'x' }, { clientId: 'a' }] },
    { pendingQueue: [] }, { tailRecovery: null }, { tailRecovery: { id: 't', action: 'dismiss' } },
    { tailRecovery: { id: ' ', action: 'retry', targetClientId: 'a' } },
    { tailRecovery: { id: 't', action: 'retry', targetClientId: 'other' } },
    { pendingQueue: [{ clientId: 'a' }, { clientId: 'a' }] },
    { errorRetryText: null }, state('remote-exec-bg:test'), state('question-reply:answered:fixture:1'),
  ])('does not offer switching for a different or unowned failure: %j', async overrides => {
    await show(overrides);
    expect(button()).toBeNull();
    expect(host.textContent).not.toContain(i18n.t('models.unified.draftModelUnavailable'));
  });

  it('respects the existing busy, read-only, and picker capability gates', async () => {
    for (const opts of [{ busy: true }, { readOnlyReason: 'view only' }]) {
      await show({}, opts);
      expect(button()?.disabled).toBe(true);
    }
    await show({}, { onChangeModel: undefined });
    expect(button()).toBeNull();
  });
});

describe('Pi restore timeout on the failed queue head', () => {
  const request = 'pi rpc timeout after 60000ms: switch_session';
  const rehydrate = `REHYDRATE_FAILED: ${request}`;
  const lazy = `LAZY_CREATE_FAILED: ${request}`;
  const unsent = 'Pi 恢复任务超时。消息未发送，仍在队列。';
  const generic = '回复未完成';
  const owner = (clientId: unknown) => ({ kind: 'queue-head', clientId });
  const held = (clientId: string) => ({ clientId, held: true });
  const show = async (projection: Record<string, unknown>, readOnlyReason: string | null = null) => {
    await act(async () => root.render(<InlineQueueSection
      projection={{ errorRetryText: 'original', queueHoldPerMessage: true, ...projection } as unknown as InputProjection} readOnlyReason={readOnlyReason}
      onRetryError={vi.fn()} onClearError={vi.fn()} onResume={vi.fn()} />));
  };
  const buttons = () => [...host.querySelectorAll('button')].map(button => [button.dataset.testid, button.textContent, button.disabled]);
  beforeEach(async () => { await i18n.changeLanguage('zh-CN'); });

  it.each([
    ['rehydrate at the front', rehydrate, [{ clientId: 'a' }, { clientId: 'b' }], 'a'],
    ['lazy create behind a held row', lazy, [held('h'), { clientId: 'a' }], 'a'],
    ['rehydrate behind several held rows', rehydrate, [held('h1'), held('h2'), { clientId: 'a' }, { clientId: 'b' }], 'a'],
    ['the failed row held alone', rehydrate, [held('a')], 'a'],
    ['the failed row held with an ordinary row after it', lazy, [held('a'), { clientId: 'b' }], 'a'],
    ['the failed row and the row in front both held', rehydrate, [held('h'), held('a'), { clientId: 'b' }], 'a'],
  ])('says the message is still queued: %s', async (_label, error, pendingQueue, clientId) => {
    await show({ error, pendingQueue, recovery: owner(clientId) });
    expect(host.textContent).toContain(unsent);
    expect(host.textContent).not.toContain(generic);
    await act(async () => clickText(i18n.t('session.tail.showErrorDetails')));
    expect(host.textContent).toContain(error);
  });

  it.each([
    ['an ordinary row in front', [{ clientId: 'x' }, { clientId: 'a' }], owner('a')],
    ['an ordinary row between held and failed rows', [held('h'), { clientId: 'x' }, { clientId: 'a' }], owner('a')],
    ['a row that is not explicitly held', [{ clientId: 'x', held: 'true' }, { clientId: 'a' }], owner('a')],
    ['the failed row held behind an ordinary row', [{ clientId: 'x' }, held('a')], owner('a')],
    ['only other held rows', [held('h')], owner('a')],
    ['a different id', [{ clientId: 'a' }], owner('A')],
    ['an active turn', [{ clientId: 'a' }], { kind: 'active-turn', clientId: 'a', item: { clientId: 'a' } }],
    ['no recovery', [{ clientId: 'a' }], null],
    ['a malformed recovery', [{ clientId: 'a' }], 'queue-head'],
    ['a recovery without an id', [{ clientId: 'a' }], { kind: 'queue-head' }],
    ['matching empty ids', [{ clientId: '' }], owner('')],
    ['an empty queue', [], owner('a')],
  ])('keeps the generic message with %s', async (_label, pendingQueue, recovery) => {
    for (const error of [lazy, rehydrate]) {
      await show({ error, pendingQueue, recovery });
      expect(host.textContent).toContain(generic);
      expect(host.textContent).not.toContain(unsent);
    }
  });

  it.each([undefined, false])('trusts held rows in front only when the host supports per-message holds: %s', async queueHoldPerMessage => {
    for (const error of [lazy, rehydrate]) {
      await show({ error, queueHoldPerMessage, pendingQueue: [held('h'), { clientId: 'a' }], recovery: owner('a') });
      expect(host.textContent).toContain(generic);
      for (const first of [{ clientId: 'a' }, held('a')]) {
        await show({ error, queueHoldPerMessage, pendingQueue: [first, { clientId: 'b' }], recovery: owner('a') });
        expect(host.textContent).toContain(unsent);
      }
    }
  });

  it('keeps the queued claim while the user holds and releases the failed row', async () => {
    const current = { error: rehydrate, errorRetryText: 'original' as string | null, recovery: owner('a'), tailRecovery: { id: 't', action: 'retry', targetClientId: 'a' } };
    const paused = { ...current, errorRetryText: null, tailRecovery: { id: 't', action: 'dismiss' } };
    for (const projection of [
      { ...current, pendingQueue: [held('h'), { clientId: 'a' }] },
      { ...paused, pendingQueue: [held('h'), held('a')] },
      { ...current, pendingQueue: [held('h'), { clientId: 'a' }] },
    ]) {
      await show(projection);
      expect(host.textContent).toContain(unsent);
      expect(Boolean(host.querySelector('[data-testid="queue.inline.retryButton"]'))).toBe(projection.errorRetryText !== null);
    }
    await show({ ...paused, pendingQueue: [{ clientId: 'h' }, held('a')] });
    expect(host.textContent).toContain(generic);
  });

  it.each([undefined, null, 'a', {}, { length: 1, 0: { clientId: 'a' } }, [null, { clientId: 'a' }], ['a']].map(queue => [queue]))('treats a malformed queue as unknown: %j', pendingQueue => {
    expect(inputProjectionErrorI18nKey(rehydrate, { recovery: owner('a'), pendingQueue, queueHoldPerMessage: true } as unknown as InputProjection)).toBeNull();
  });

  it.each([
    ...['get_state', 'prompt', 'steer', 'set_model', 'switch_session_extra'].map(name => `REHYDRATE_FAILED: pi rpc timeout after 60000ms: ${name}`),
    request,
    `[REHYDRATE_FAILED] ${request}`,
    `SEND_FAILED: ${request}`,
    `rehydrate_failed: ${request}`,
    `LAZY_CREATE_FAILED: REHYDRATE_FAILED: ${request}`,
    `Upstream said REHYDRATE_FAILED: ${request}`,
    `${rehydrate} (retrying)`,
    `${rehydrate}\n`,
    'REHYDRATE_FAILED: pi rpc timeout after ms: switch_session',
    'REHYDRATE_FAILED: pi startup failed and process cleanup remains unconfirmed: synthetic close failure',
  ])('keeps the generic message for another failure: %s', async error => {
    await show({ error, pendingQueue: [held('h'), { clientId: 'a' }], recovery: owner('a') });
    expect(host.textContent).toContain(generic);
    expect(host.textContent).not.toContain(unsent);
  });

  it('drops the queued claim when the queue or recovery moves on before the error clears', async () => {
    const current = { error: rehydrate, pendingQueue: [held('h'), { clientId: 'a' }, { clientId: 'b' }], recovery: owner('a') };
    for (const later of [
      { pendingQueue: [held('h'), { clientId: 'b' }] },
      { pendingQueue: [{ clientId: 'h' }, { clientId: 'a' }] },
      { recovery: null },
      { recovery: { kind: 'active-turn', item: { clientId: 'a' } } },
    ]) {
      await show(current);
      expect(host.textContent).toContain(unsent);
      await show({ ...current, ...later });
      expect(host.textContent).toContain(generic);
      expect(host.textContent).not.toContain(unsent);
    }
    await show({ ...current, error: null });
    expect(host.textContent).toBe('');
  });

  it.each([
    ['retry', { tailRecovery: { id: 't', action: 'retry', targetClientId: 'a' } }, null, false],
    ['dismiss only', { tailRecovery: { id: 't', action: 'dismiss' } }, null, undefined],
    ['nothing to retry', { errorRetryText: null }, null, true],
    ['read only', {}, 'Syncing', true],
  ] as const)('leaves the available actions unchanged: %s', async (_label, state, readOnlyReason, retryDisabled) => {
    const base = { pendingQueue: [held('h'), { clientId: 'a' }], recovery: owner('a'), ...state };
    await show({ ...base, error: rehydrate.replace('switch_session', 'get_state') }, readOnlyReason);
    const expected = buttons();
    await show({ ...base, error: rehydrate }, readOnlyReason);
    expect(buttons()).toEqual(expected);
    expect(host.querySelector<HTMLButtonElement>('[data-testid="queue.inline.retryButton"]')?.disabled).toBe(retryDisabled);
  });
});

it.each(['live', 'tail'] as const)('offers switch-model-and-retry on mobile %s safety refusal and unlocks plain Retry after switching model', async surface => {
  await i18n.changeLanguage('zh-CN');
  const error = 'This content was flagged for possible cybersecurity risk.';
  const retry = vi.fn();
  const switchModelAndRetry = vi.fn();
  const modelGroupSwitch = vi.fn();
  const state = resolveSessionTailBanner({
    messages: [{ ...row(error), content: { message: error, reason: 'provider-safety-refusal' } }],
    session: null,
    projection: { error: null, credentialSwitchWait: null },
    isSessionStreaming: false,
    continuationInFlight: false,
    sessionMetadataSyncedForConnection: true,
    interruptAcked: false,
    hiddenErrorClientIds: new Set(),
  });
  expect(state?.kind === 'error-tail' && state.retryable).toBe(false);

  await act(async () => root.render(surface === 'live'
    ? <InlineQueueSection
        projection={{ error, errorReason: 'provider-safety-refusal', errorRetryText: 'blocked-prompt' } as InputProjection}
        onRetryError={retry}
        onClearError={vi.fn()}
        onResume={vi.fn()}
        onSwitchModelAndRetry={switchModelAndRetry}
        modelGroupSwitchOffer={{ label: '换到 Claude Opus 4.6 继续', onPress: modelGroupSwitch }}
      />
    : <SessionTailBanner
        state={state!}
        onContinue={retry}
        onDismiss={vi.fn()}
        onSwitchModelAndRetry={switchModelAndRetry}
        modelGroupSwitchOffer={{ label: '换到 Claude Opus 4.6 继续', onPress: modelGroupSwitch }}
      />));

  expect(host.textContent).toContain(i18n.t('session.tail.providerSafetyRefusal'));
  expect(host.querySelector(surface === 'live' ? '[data-testid="queue.inline.retryButton"]' : '[data-testid="session.tailBanner.continue"]')).toBeNull();
  const switchBtn = host.querySelector(surface === 'live'
    ? '[data-testid="queue.inline.switchModelAndRetryButton"]'
    : '[data-testid="session.tailBanner.switchModelAndRetry"]');
  expect(switchBtn).not.toBeNull();
  await act(async () => { (switchBtn as HTMLButtonElement).click(); });
  expect(switchModelAndRetry).toHaveBeenCalledOnce();

  const groupBtn = host.querySelector(surface === 'live'
    ? '[data-testid="queue.inline.modelGroupSwitchButton"]'
    : '[data-testid="session.tailBanner.modelGroupSwitch"]');
  expect(groupBtn).not.toBeNull();
  await act(async () => { (groupBtn as HTMLButtonElement).click(); });
  expect(modelGroupSwitch).toHaveBeenCalledOnce();

  await act(async () => root.render(surface === 'live'
    ? <InlineQueueSection
        projection={{ error, errorReason: 'provider-safety-refusal', errorRetryText: 'blocked-prompt' } as InputProjection}
        onRetryError={retry}
        onClearError={vi.fn()}
        onResume={vi.fn()}
        onSwitchModelAndRetry={switchModelAndRetry}
        modelSwitchedSinceRefusal
      />
    : <SessionTailBanner
        state={state!}
        onContinue={retry}
        onDismiss={vi.fn()}
        onSwitchModelAndRetry={switchModelAndRetry}
        modelSwitchedSinceRefusal
      />));

  expect(host.querySelector(surface === 'live'
    ? '[data-testid="queue.inline.switchModelAndRetryButton"]'
    : '[data-testid="session.tailBanner.switchModelAndRetry"]')).toBeNull();
  const unlockedRetry = host.querySelector(surface === 'live'
    ? '[data-testid="queue.inline.retryButton"]'
    : '[data-testid="session.tailBanner.continue"]');
  expect(unlockedRetry).not.toBeNull();
  await act(async () => { (unlockedRetry as HTMLButtonElement).click(); });
  expect(retry).toHaveBeenCalledOnce();
});


it('guides plugin-managed sign-in to the task computer without showing plugin details', async () => {
  await i18n.changeLanguage('en');
  const providerId = 'acp-plugin:fixture:droid@byok-fixture';
  const [engine] = boundByokPickerEngines('computer', { version: 1, routes: [{
    providerId: 'byok-fixture', routeProviderId: providerId, modelId: 'example', modelName: 'Example',
    engineName: 'Fixture Engine', efforts: [], defaultEffort: null, permissionModes: [],
    defaultPermissionMode: 'ask', pluginOwnLogin: true,
  }] });
  const message = 'Fixture plugin diagnostic should be hidden';
  const projection = { error: message, errorReason: 'acp-auth-required' } as InputProjection;
  const actions = { onResume: vi.fn(), onRetryError: vi.fn(), onClearError: vi.fn(), onDiagnose: vi.fn() };
  const render = (routeProviderId: string) => root.render(
    <InlineQueueSection {...actions} projection={projection} providerId={routeProviderId} boundByokLoginEngine={engine} />,
  );

  await act(async () => render(providerId));
  expect(host.textContent).toContain('On the computer running Fixture Engine, open its settings and sign in. Then try again.');
  expect(host.textContent).not.toContain(message);
  expect(host.querySelector('[aria-expanded]')).toBeNull();

  await act(async () => render('acp-plugin:ordinary:droid'));
  expect(host.textContent).toContain(i18n.t('chat.subscriptionAccountError.loginRequired'));
});

describe.each(SUPPORTED_LOCALES)('attachment transfer reasons in %s', locale => {
  const genericKey = 'session.remoteError.DEVICE_LINK_MEDIA_TRANSFER_FAILED';
  const reasons = ['download_timeout', 'download_empty', 'download_failed', 'download_http_403', 'download_http_503',
    'integrity_mismatch', 'peer_denied', 'peer_cancelled', 'peer_unavailable', 'local_storage_failed',
    'source_unavailable', 'media_backend_unavailable'];
  const failure = (reason: string) => `[DEVICE_LINK_MEDIA_TRANSFER_FAILED] Attachment transfer failed (${reason})`;

  it.each(reasons)('explains %s on every surface and keeps retry, dismiss and details', async reason => {
    await i18n.changeLanguage(locale);
    const message = failure(reason);
    const key = `${genericKey}_${reason.toUpperCase()}`;
    const copy = i18n.getResource(locale, 'common', key);
    expect(copy).toBeTypeOf('string');
    expect(copy).not.toBe(i18n.t(genericKey));
    expect(copy).not.toContain(reason);
    for (const wrapped of [message, `[IPC_ERROR] ${message}`, `Error invoking remote method 'maker:send': Error: ${message}`]) {
      expect(unclassifiedAgentErrorI18nKey(wrapped)).toBe(key);
      expect(remoteActionErrorI18nKey(wrapped)).toBe(key);
      expect(humanizeRemoteError(wrapped)).toBe(copy);
      expect(describeRemoteError(wrapped)).toBe(copy);
      expect(humanizeOutboxFailureError(wrapped)).toBe(copy);
      expect(requiresAgentErrorConfigurationChange(wrapped)).toBe(false);
    }
    expect(humanizeOutboxFailureError(copy)).toBe(copy);
    const [historical] = normalizeRemoteMessages([row(message)]);
    expect(historical).toMatchObject({ body: copy, errorSummaryKey: key, rawError: message });
    const state = resolveSessionTailBanner({ messages: [row(message)], session: null, projection: { error: null, credentialSwitchWait: null }, isSessionStreaming: false, continuationInFlight: false, sessionMetadataSyncedForConnection: true, interruptAcked: false, hiddenErrorClientIds: new Set() });
    expect(state).toMatchObject({ kind: 'error-tail', text: copy, retryable: true });
    const retry = vi.fn();
    const clear = vi.fn();
    await act(async () => root.render(<InlineQueueSection
      projection={{ error: message, errorRetryText: 'original user message' } as InputProjection}
      readOnlyReason={null} onRetryError={retry} onClearError={clear} onResume={vi.fn()} />));
    expect(host.textContent).toContain(copy);
    expect(host.textContent).not.toContain(reason);
    await act(async () => clickText(i18n.t('session.tail.showErrorDetails')));
    expect(host.textContent).toContain(message);
    expect(retry).not.toHaveBeenCalled();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="queue.inline.retryButton"]')!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="queue.inline.clearErrorButton"]')!.click());
    expect(retry).toHaveBeenCalledOnce();
    expect(clear).toHaveBeenCalledOnce();
  });

  it('gives each reason its own copy', () => {
    const copies = reasons.map(reason => i18n.getResource(locale, 'common', `${genericKey}_${reason.toUpperCase()}`));
    expect(new Set(copies).size).toBe(reasons.length);
  });

  it.each([
    '[DEVICE_LINK_MEDIA_TRANSFER_FAILED] Attachment transfer failed',
    failure('unknown'), failure('download_http_500'), failure('PEER_DENIED'), failure('peer_denied_private'), failure('constructor'),
    `${failure('peer_denied')} api_key=private-test-value`,
    '[DEVICE_LINK_MEDIA_TRANSFER_FAILED] private-path (peer_denied)',
    `[DEVICE_LINK_MEDIA_TRANSFER_FAILED] upstream said: ${failure('peer_denied')}`,
  ])('keeps the generic copy for old or untrusted detail %s', async message => {
    await i18n.changeLanguage(locale);
    expect(unclassifiedAgentErrorI18nKey(message)).toBe(genericKey);
    expect(remoteActionErrorI18nKey(message)).toBe(genericKey);
    expect(humanizeOutboxFailureError(message)).toBe(i18n.t(genericKey));
    expect(humanizeRemoteError(message)).toBe(i18n.t(genericKey));
  });

  it('does not classify a reason under another code or without a code', () => {
    expect(unclassifiedAgentErrorI18nKey('Attachment transfer failed (peer_denied)')).toBe('session.tail.replyFailed');
    expect(remoteActionErrorI18nKey('[NOT_FOUND] Attachment transfer failed (peer_denied)')).toBeNull();
    expect(unclassifiedAgentErrorI18nKey('[DEVICE_LINK_MEDIA_ACCESS_DENIED] Attachment transfer failed (peer_denied)'))
      .toBe('session.remoteError.DEVICE_LINK_MEDIA_ACCESS_DENIED');
  });
});
