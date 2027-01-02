// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { InlineQueueSection, type InlineQueueSectionProps } from '@/session/InlineQueueSection';
import type { InputProjection } from '@/session/types';
import { ACP_MODEL_NOT_OFFERED_MESSAGE } from '@cindy/maker-shared/error-redaction';
import { i18n } from '@/i18n';

vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  const flatten = (style: unknown) => Object.assign({}, ...[typeof style === 'function' ? style({ pressed: false }) : style]
    .flat(Infinity).filter((part) => typeof part === 'object'));
  const view = (tag: string) => ({ children, onPress, disabled, testID, accessibilityHint, accessibilityState, hitSlop, style }: {
    children?: ReactNode; onPress?: () => void; disabled?: boolean; testID?: string; accessibilityHint?: string;
    accessibilityState?: { busy?: boolean }; hitSlop?: unknown; style?: unknown;
  }) => createElement(tag, { onClick: onPress, disabled, 'data-testid': testID, title: accessibilityHint, 'aria-busy': accessibilityState?.busy,
    'data-hitslop': hitSlop === undefined ? undefined : JSON.stringify(hitSlop),
    'data-style': style === undefined ? undefined : JSON.stringify(flatten(style)) }, children);
  return { View: view('div'), Text: view('span'), Pressable: view('button'), ActivityIndicator: () => null,
    StyleSheet: { create: (s: unknown) => s, hairlineWidth: 1 } };
});
vi.mock('@/components/AppText', async () => ({ Text: (await import('react-native')).Text }));
vi.mock('lucide-react-native', () => ({ Clock3: () => null, Pause: () => null, Play: () => null, Split: () => null, CircleAlert: () => null, X: () => null, ChevronRight: () => null, ChevronDown: () => null, Info: () => null }));
vi.mock('@/session/NoticeExplainSheet', () => ({
  NoticeExplainSheet: () => null,
  NoticeExplainButton: () => null,
}));
vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ i18n: { language: 'en' }, t: (key: string, opts?: { seconds?: number; host?: string; supplier?: string }) =>
    opts?.host ? key + ' ' + opts.host + ' / ' + opts.supplier : opts?.seconds === undefined ? key : key + ' ' + opts.seconds }),
}));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, useTheme: () => ({ colors: tokens.lightColors }),
    useThemedStyles: (make: (colors: typeof tokens.lightColors) => unknown) => make(tokens.lightColors) };
});

let root: Root;
let host: HTMLDivElement;
const retry = vi.fn();
const clear = vi.fn();
const resume = vi.fn();
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.clearAllMocks();
  host = document.createElement('div'); root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));
const projection = { error: 'Usage limit', errorRetryText: 'Try again', queuePaused: true } as InputProjection;
async function show(props: Partial<InlineQueueSectionProps> = {}) {
  await act(async () => root.render(<InlineQueueSection
    projection={projection}
    readOnlyReason={null}
    onRetryError={retry} onClearError={clear} onResume={resume} {...props}
  />));
}
const button = (action: string) => host.querySelector<HTMLButtonElement>(`[data-testid="queue.inline.${action}Button"]`)!;

it('lets the user retry, clear and resume', async () => {
  await show();
  expect(button('retry').disabled).toBe(false);
  expect(button('clearError').disabled).toBe(false);
  expect(button('resume').disabled).toBe(false);
  await act(async () => { button('retry').click(); button('clearError').click(); });
  expect(retry).toHaveBeenCalledOnce(); expect(clear).toHaveBeenCalledOnce();
});
it('keeps readiness and in-flight gates, then re-enables recovery', async () => {
  await show({ readOnlyReason: 'Syncing' });
  expect(button('retry').disabled).toBe(true); expect(button('clearError').title).toBe('Syncing');
  expect(host.querySelector('[data-testid="queue.inline.errorDisabledReason"]')?.textContent).toBe('Syncing');
  await act(async () => { button('retry').click(); button('clearError').click(); });
  expect(retry).not.toHaveBeenCalled(); expect(clear).not.toHaveBeenCalled();
  await show({ busy: true });
  expect(button('retry').disabled).toBe(true); expect(button('clearError').disabled).toBe(true);
  expect(host.textContent).toContain('message.queuePresentation.row.busy');
  await show(); expect(button('retry').disabled).toBe(false);
});
it('follows the host recovery action when the host publishes one', async () => {
  await show({ projection: { ...projection, tailRecovery: { id: 't1', action: 'dismiss' } } });
  expect(button('retry')).toBeNull(); expect(button('clearError').disabled).toBe(false);
  await show({ projection: { ...projection, error: '[REMOTE_COMPAT_MODE_UNSUPPORTED] old', tailRecovery: { id: 't1', action: 'retry', targetClientId: 'c1' } } });
  expect(button('retry').disabled).toBe(false);
  await show({ projection: { ...projection, error: '[REMOTE_COMPAT_MODE_UNSUPPORTED] old' } });
  expect(button('retry')).toBeNull();
  await show({ projection: { ...projection, error: 'thread not found', errorRetryText: null, tailRecovery: { id: 't2', action: 'continue' } },
    onContinueAfterError: vi.fn() });
  expect(button('retry')).toBeNull();
});
it('allows clearing an error without retry content', async () => {
  await show({ projection: { ...projection, errorRetryText: null } });
  expect(button('retry').disabled).toBe(true); expect(button('clearError').disabled).toBe(false);
});
it('continues a settled error without replaying its old scheduled input', async () => {
  const onContinueAfterError = vi.fn();
  const props = { projection: { ...projection, errorRetryText: null }, onContinueAfterError };
  await show(props);
  expect(button('retry').disabled).toBe(false);
  await act(async () => button('retry').click());
  expect(onContinueAfterError).toHaveBeenCalledOnce();
  expect(retry).not.toHaveBeenCalled();
  await show({ ...props, busy: true });
  expect(button('retry').disabled).toBe(true);
  await show({ onContinueAfterError });
  await act(async () => button('retry').click());
  expect(retry).toHaveBeenCalledOnce();
  expect(onContinueAfterError).toHaveBeenCalledOnce();
});

it('explains a legacy compact failure without its discarded details and retains continuation', async () => {
  const onContinueAfterError = vi.fn();
  await show({
    projection: { ...projection, error: 'Error running remote compact task', errorReason: 'context-overflow', errorRetryText: null },
    onContinueAfterError,
  });
  expect(host.textContent).toContain(i18n.t('session.tail.remoteCompactEncryptedContent'));
  expect(button('retry').disabled).toBe(false);
  await act(async () => button('retry').click());
  expect(onContinueAfterError).toHaveBeenCalledOnce();
  expect(retry).not.toHaveBeenCalled();
});
it.each([
  'codex not authenticated: no_credentials',
  'thread not found',
  'invalid_encrypted_content',
])('does not offer continuation for a non-retryable error: %s', async (error) => {
  const onContinueAfterError = vi.fn();
  await show({ projection: { ...projection, error, errorRetryText: null, errorCanContinue: true }, onContinueAfterError });
  expect(button('retry')).toBeNull();
  expect(button('clearError').disabled).toBe(false);
  expect(onContinueAfterError).not.toHaveBeenCalled();
});
it('explains the protected model-window refusal without echoing its wire text or changing the queue actions', async () => {
  const error = '[PRECONDITION_FAILED] target context window could not be verified (synthetic-reason: host-7f3a); runtime selection was not changed';
  const onDiagnose = vi.fn();
  await show({ projection: { ...projection, error }, onDiagnose });
  const notice = host.querySelector('[data-testid="queue.inline.error"]')!;
  expect(notice.textContent).toContain('message.queue.targetModelWindowUnverified');
  expect(notice.textContent).not.toContain('session.remoteError.PRECONDITION_FAILED');
  expect(notice.textContent).not.toContain('session.tail.replyFailed');
  expect(notice.textContent).not.toContain('runtime selection');
  expect(notice.textContent).not.toContain('host-7f3a');
  expect(button('retry').disabled).toBe(false);
  expect(button('clearError').disabled).toBe(false);
  expect(button('resume').disabled).toBe(false);
  expect(host.querySelector('[data-testid="queue.inline.changeModelButton"]')).toBeNull();
  expect(host.querySelector('[data-testid="queue.inline.switchModelAndRetryButton"]')).toBeNull();
  expect(host.querySelector('[data-testid="queue.inline.modelGroupSwitchButton"]')).toBeNull();

  await show({ projection: { ...projection, error: '[PRECONDITION_FAILED] Pi final context window on the execution computer could not be verified; runtime selection was not changed' } });
  expect(host.querySelector('[data-testid="queue.inline.error"]')!.textContent).not.toContain('message.queue.targetModelWindowUnverified');
});
describe('model-window refusal recovery', () => {
  const refusal = '[PRECONDITION_FAILED] target context window could not be verified; runtime selection was not changed';
  const windowRefusal = { ...projection, error: refusal };
  const actionIds = () => [...host.querySelectorAll('[data-testid="queue.inline.error"] button[data-testid]')]
    .map((node) => node.getAttribute('data-testid'));

  it('offers the existing model picker first and keeps retry as the secondary action', async () => {
    const change = vi.fn(), cont = vi.fn(), cancel = vi.fn();
    await show({ projection: windowRefusal, onChangeModel: change, onContinueAfterError: cont, onCancelUsageLimitWait: cancel });
    expect(button('changeModel').textContent).toBe('session.screen.changeModel');
    expect(button('changeModel').disabled).toBe(false);
    expect(button('retry').disabled).toBe(false);
    expect(actionIds().indexOf('queue.inline.changeModelButton')).toBeLessThan(actionIds().indexOf('queue.inline.retryButton'));
    expect(actionIds().filter((id) => id === 'queue.inline.changeModelButton')).toHaveLength(1);
    await act(async () => button('changeModel').click());
    expect(change).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
    expect(cont).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
    await act(async () => button('retry').click());
    expect(retry).toHaveBeenCalledOnce();
    expect(change).toHaveBeenCalledOnce();
  });

  it('stays out of the way without an entry and stays inert while busy or read-only', async () => {
    await show({ projection: windowRefusal });
    expect(button('changeModel')).toBeNull();
    expect(button('retry').disabled).toBe(false);
    const change = vi.fn();
    await show({ projection: windowRefusal, onChangeModel: change, readOnlyReason: 'Syncing' });
    expect(button('changeModel').disabled).toBe(true);
    expect(button('changeModel').title).toBe('Syncing');
    await show({ projection: windowRefusal, onChangeModel: change, busy: true });
    expect(button('changeModel').disabled).toBe(true);
    expect(button('changeModel').getAttribute('aria-busy')).toBe('true');
    await act(async () => button('changeModel').click());
    expect(change).not.toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
  });

  it('keeps a host model-group offer ahead of the generic picker', async () => {
    const change = vi.fn(), switchModel = vi.fn();
    await show({ projection: windowRefusal, onChangeModel: change, modelGroupSwitchOffer: { label: 'Switch to B', onPress: switchModel } });
    expect(button('changeModel')).toBeNull();
    expect(button('modelGroupSwitch')).not.toBeNull();
    expect(button('retry').disabled).toBe(false);
    await act(async () => button('modelGroupSwitch').click());
    expect(switchModel).toHaveBeenCalledOnce();
    expect(change).not.toHaveBeenCalled();
  });

  it.each([
    ['another precondition refusal', { error: '[PRECONDITION_FAILED] Pi final context window on the execution computer could not be verified; runtime selection was not changed' }],
    ['the set-model window gate', { error: '[MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN] target context window or current usage could not be verified; runtime selection was not changed' }],
    ['a plain failure', { error: 'provider unavailable' }],
    ['a provider safety refusal', { error: 'declined', errorReason: 'provider-safety-refusal' }],
  ])('does not add the picker to %s', async (_label, patch) => {
    const change = vi.fn(), switchModel = vi.fn();
    await show({ projection: { ...projection, ...patch } as InputProjection, onChangeModel: change, onSwitchModelAndRetry: switchModel });
    expect(button('changeModel')).toBeNull();
    expect(change).not.toHaveBeenCalled();
  });

  describe.each([
    ['stale catalog', 'The remote model catalog is stale. Select the previous model or retry after the catalog refreshes.', 'message.queue.remoteModelCatalogStale'],
    ['unverified window', 'The target context window could not be verified in the remote catalog. Select the previous model or one with a known context window.', 'message.queue.targetModelWindowUnverified'],
    ['unchecked catalog', 'The remote catalog could not be checked. Select the previous model or one with a known context window.', 'message.queue.remoteModelCatalogUnchecked'],
  ])('named-model refusal for %s', (_label, reason, key) => {
    const named = { ...projection, error: `[PRECONDITION_FAILED] Cannot switch from claude-opus-5-5 to claude-opus-5-6. ${reason}` };

    it('offers the picker before retry and leaves every queue action to the user', async () => {
      const change = vi.fn();
      await show({ projection: named, onChangeModel: change, currentModel: 'claude-opus-5-5', pendingModel: 'claude-opus-5-6' });
      const notice = host.querySelector('[data-testid="queue.inline.error"]')!;
      expect(notice.textContent).toContain(key);
      expect(notice.textContent).toContain('claude-opus-5-5 → claude-opus-5-6');
      expect(notice.textContent).not.toContain('Cannot switch');
      expect(actionIds().filter((id) => id === 'queue.inline.changeModelButton')).toHaveLength(1);
      expect(actionIds().indexOf('queue.inline.changeModelButton')).toBeLessThan(actionIds().indexOf('queue.inline.retryButton'));
      await act(async () => button('changeModel').click());
      expect(change).toHaveBeenCalledOnce();
      expect(retry).not.toHaveBeenCalled();
      expect(clear).not.toHaveBeenCalled();
      expect(resume).not.toHaveBeenCalled();
      await act(async () => { button('retry').click(); button('clearError').click(); button('resume').click(); });
      expect(retry).toHaveBeenCalledOnce();
      expect(clear).toHaveBeenCalledOnce();
      expect(resume).toHaveBeenCalledOnce();
      expect(change).toHaveBeenCalledOnce();
    });

    it('shows the online task and model computer versions only while they differ', async () => {
      const hostDeviceId = 'windows';
      const agentDeviceId = 'linux';
      const devices = [
        { deviceId: 'other', online: true, appVersion: '0.1.200' },
        { deviceId: agentDeviceId, online: true, appVersion: '0.1.198' },
        { deviceId: hostDeviceId, online: true, appVersion: '0.1.192' },
      ];
      const props = { projection: named, hostDeviceId, agentDeviceId, getPresenceSnapshots: () => devices,
        currentModel: 'claude-opus-5-5', pendingModel: 'claude-opus-5-6' };
      await show(props);
      expect(host.textContent).toContain(key);
      expect(host.textContent).toContain('message.queue.remoteModelVersions 0.1.192 / 0.1.198');
      expect(host.textContent).not.toContain('0.1.200');
      await show({ ...props, projection: windowRefusal });
      expect(host.textContent).toContain('message.queue.remoteModelVersions 0.1.192 / 0.1.198');
      await show({ ...props, pendingModel: 'replacement' });
      expect(host.textContent).not.toContain('remoteModelVersions');
      for (const appVersion of ['0.1.192', 'v0.1.192', '', '0.1.198 private']) {
        devices[1]!.appVersion = appVersion;
        await show(props);
        expect(host.textContent).not.toContain('remoteModelVersions');
        expect(host.textContent).toContain(key);
      }
    });

    it('keeps the model pair and picker for a nested catalog target', async () => {
      const currentModel = 'claude-opus-5-6';
      const pendingModel = 'siliconflow-cn/Pro/deepseek-ai/DeepSeek-R1';
      const error = `[PRECONDITION_FAILED] Cannot switch from ${currentModel} to ${pendingModel}. ${reason}`;
      await show({ projection: { ...projection, error }, currentModel, pendingModel, onChangeModel: vi.fn() });
      const notice = host.querySelector('[data-testid="queue.inline.error"]')!;
      expect(notice.textContent).toContain(key);
      expect(notice.textContent).toContain(`${currentModel} → ${pendingModel}`);
      expect(button('changeModel').disabled).toBe(false);
    });

    it('omits stale or redacted model names while keeping the reason', async () => {
      await show({ projection: named, currentModel: 'claude-opus-5-5', pendingModel: 'other' });
      expect(host.textContent).toContain(key);
      expect(host.textContent).not.toMatch(/claude-opus|other/);
      await show({ projection: { ...named, error: named.error.replace('claude-opus-5-6', '[redacted]') },
        currentModel: 'claude-opus-5-5', pendingModel: 'private-model' });
      expect(host.textContent).toContain(key);
      expect(host.textContent).not.toMatch(/claude-opus|redacted|private-model/);
    });

    it('keeps the read-only, busy and model-group rules', async () => {
      const change = vi.fn(), switchModel = vi.fn();
      await show({ projection: named, onChangeModel: change, readOnlyReason: 'Syncing' });
      expect(button('changeModel').disabled).toBe(true);
      expect(button('changeModel').title).toBe('Syncing');
      await show({ projection: named, onChangeModel: change, busy: true });
      expect(button('changeModel').disabled).toBe(true);
      await act(async () => button('changeModel').click());
      expect(change).not.toHaveBeenCalled();
      await show({ projection: named, onChangeModel: change, modelGroupSwitchOffer: { label: 'Switch to B', onPress: switchModel } });
      expect(button('changeModel')).toBeNull();
      expect(button('modelGroupSwitch')).not.toBeNull();
      await show({ projection: named });
      expect(button('changeModel')).toBeNull();
      expect(button('retry').disabled).toBe(false);
    });
  });

  it('leaves the usage-limit wait with its single picker entry', async () => {
    const change = vi.fn();
    await show({ projection: { ...windowRefusal, usageLimitWait: { resumeAt: Date.now() + 3600_000 } }, onChangeModel: change });
    expect(host.querySelectorAll('[data-testid="queue.inline.changeModelButton"]')).toHaveLength(1);
    expect(host.querySelector('[data-testid="queue.inline.usageLimitWait"]')).not.toBeNull();
  });
});
it('announces busy recovery actions without treating read-only as busy', async () => {
  const onRecoverHistory = vi.fn();
  const recovery = () => host.querySelector<HTMLButtonElement>('[data-testid="session.readableHistoryRecovery"]')!;
  await show({ busy: true, onRecoverHistory });
  for (const action of [button('retry'), button('clearError'), recovery()]) {
    expect(action.disabled).toBe(true);
    expect(action.getAttribute('aria-busy')).toBe('true');
  }
  await show({ readOnlyReason: 'Syncing', onRecoverHistory });
  for (const action of [button('retry'), button('clearError'), recovery()]) {
    expect(action.disabled).toBe(true);
    expect(action.getAttribute('aria-busy')).toBe('false');
  }
  await show({ onRecoverHistory });
  expect(recovery().disabled).toBe(false);
  await act(async () => recovery().click());
  expect(onRecoverHistory).toHaveBeenCalledOnce();
});
it('wires queue controls to the session availability gate', () => {
  const source = readFileSync('app/sessions/[sessionId].tsx', 'utf8');
  expect(source).toContain('readOnlyReason={queueAvailabilityReason}');
  expect(source).not.toContain('errorRecoveryReadOnlyReason');
});

it('uses a host switch offer ahead of the picker and keeps network waits independent', async () => {
  const change = vi.fn(), switchModel = vi.fn(), cancel = vi.fn();
  const props = { onChangeModel: change, onCancelUsageLimitWait: cancel };
  await show({ ...props, modelGroupSwitchOffer: { label: 'Switch to B', onPress: switchModel },
    projection: { ...projection, usageLimitWait: { resumeAt: Date.now() + 3600_000 } } });
  expect(button('changeModel')).toBeNull();
  await act(async () => button('modelGroupSwitch').click());
  expect(switchModel).toHaveBeenCalledOnce();
  expect(change).not.toHaveBeenCalled();
  await show({ ...props, projection: { ...projection, error: 'network error',
    networkRecoveryWait: { expiresAt: Date.now() + 60000, reason: 'remote-device' } } });
  expect(host.textContent).toContain('message.queue.networkRecoveryRemoteDeviceAutoContinue');
  expect(button('changeModel')).toBeNull();
  await act(async () => button('cancelNetworkRecoveryWait').click());
  expect(cancel).toHaveBeenCalledOnce();
  expect(retry).not.toHaveBeenCalled();
});

it('counts down the executing host’s Gemini retry and offers cancellation', async () => {
  vi.useFakeTimers();
  try {
    const error = JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED',
      message: 'Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_paid_tier_input_token_count. Generate content input tokens per minute limit exceeded. Please retry in 56.6s.' } });
    const props = { projection: { ...projection, error, usageLimitWait: { resumeAt: Date.now() + 56_599 } }, onCancelUsageLimitWait: vi.fn() };
    await show(props);
    expect(host.textContent).toContain(i18n.t('chat.geminiRateLimit.title'));
    expect(host.textContent).toContain('chat.geminiRateLimit.retryIn 57');
    await act(async () => vi.advanceTimersByTime(1000));
    expect(host.textContent).toContain('chat.geminiRateLimit.retryIn 56');
    await act(async () => vi.advanceTimersByTime(55_599));
    expect(host.textContent).not.toContain('chat.geminiRateLimit.retryIn 0');
    expect(host.textContent).toContain('session.recovery.checking');
    const card = host.querySelector('[data-testid="queue.inline.error"]')!;
    expect(card.textContent).toContain('session.recovery.followingPaused');
    expect(card.textContent).not.toContain('message.queue.paused');
    await act(async () => button('resume').click());
    expect(resume).toHaveBeenCalledOnce();
    expect(props.onCancelUsageLimitWait).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    await act(async () => button('cancelUsageLimitWait').click());
    expect(props.onCancelUsageLimitWait).toHaveBeenCalledOnce();
    await show({ ...props, projection: { ...props.projection, usageLimitWait: null, errorReason: 'gemini-input-retry-exhausted' } });
    expect(host.textContent).toContain(i18n.t('chat.geminiRateLimit.exhausted'));
    expect(host.textContent).not.toContain('chat.geminiRateLimit.retryIn');
  } finally { vi.useRealTimers(); }
});

it('shows the steer-unsupported notice only while running with queued items and not paused or aborting', async () => {
  const base = {
    sessionId: 's1',
    pendingQueue: [{ clientId: 'q1' }],
    steerUnsupported: true,
    steeringQueueClientIds: [],
    queuePaused: false,
    queueExpanded: false,
    queueInteractionLocks: [],
    queueEditLocks: [],
    queueAbortPending: false,
    error: null,
    errorRetryText: null,
    credentialSwitchWait: null,
  } as unknown as InputProjection;
  const notice = () => host.querySelector('[data-testid="queue.inline.steerUnsupportedNotice"]');

  await show({ projection: base, isRunning: true });
  expect(notice()?.textContent).toBe('message.queue.steerUnsupportedNotice');

  await show({ projection: base, isRunning: false });
  expect(notice()).toBeNull();

  await show({ projection: { ...base, pendingQueue: [] }, isRunning: true });
  expect(notice()).toBeNull();

  await show({ projection: { ...base, pendingQueue: [{ clientId: 'remote-exec-bg:batch-1' } as never] }, isRunning: true });
  expect(notice()).toBeNull();

  await show({
    projection: { ...base, queuePaused: true, pendingQueue: [{ clientId: 'remote-exec-bg:batch-1' } as never] },
    isRunning: false,
  });
  expect(host.querySelector('[data-testid="queue.inline.pausedBanner"]')).toBeNull();

  await show({ projection: { ...base, queuePaused: true }, isRunning: true });
  expect(notice()).toBeNull();

  await show({ projection: { ...base, queueAbortPending: true }, isRunning: true });
  expect(notice()).toBeNull();

  await show({ projection: { ...base, steerUnsupported: false }, isRunning: true });
  expect(notice()).toBeNull();
});

it('shows how many messages are paused once only paused messages are left', async () => {
  const base = {
    sessionId: 's1',
    pendingQueue: [{ clientId: 'q1', held: true }, { clientId: 'q2' }],
    queueHoldPerMessage: true,
    steeringQueueClientIds: [],
    queuePaused: false,
    queueExpanded: false,
    queueInteractionLocks: [],
    queueEditLocks: [],
    queueAbortPending: false,
    error: null,
    errorRetryText: null,
    credentialSwitchWait: null,
  } as unknown as InputProjection;
  const notice = () => host.querySelector('[data-testid="queue.inline.heldNotice"]');
  const allHeld = [{ clientId: 'q1', held: true }, { clientId: 'q2', held: true }] as never[];

  await show({ projection: base, isRunning: false });
  expect(notice()).toBeNull();

  await show({ projection: { ...base, pendingQueue: allHeld }, isRunning: false });
  expect(notice()?.textContent).toBe('message.queue.heldCount');

  await show({ projection: { ...base, queueHoldPerMessage: false, pendingQueue: allHeld }, isRunning: false });
  expect(notice()).toBeNull();

  await show({ projection: { ...base, queuePaused: true, pendingQueue: allHeld }, isRunning: false });
  expect(notice()).toBeNull();
  expect(host.querySelector('[data-testid="queue.inline.pausedBanner"]')).not.toBeNull();
});

it('shows the paused banner for execution-pause and disables Resume when a blocking lock coexists', async () => {
  const base = {
    sessionId: 's1',
    pendingQueue: [{ clientId: 'q1' }],
    steerUnsupported: true,
    steeringQueueClientIds: [],
    queuePaused: false,
    queueExpanded: false,
    queueInteractionLocks: ['execution-pause'],
    queueEditLocks: [],
    queueAbortPending: false,
    error: null,
    errorRetryText: null,
    credentialSwitchWait: null,
  } as unknown as InputProjection;

  await show({ projection: base, isRunning: true });
  expect(host.querySelector('[data-testid="queue.inline.pausedBanner"]')).not.toBeNull();
  expect(host.querySelector('[data-testid="queue.inline.steerUnsupportedNotice"]')).toBeNull();
  expect(button('resume').disabled).toBe(false);
  await act(async () => button('resume').click());
  expect(resume).toHaveBeenCalledOnce();

  await show({
    projection: { ...base, queueInteractionLocks: ['execution-pause', 'profile-coexistence'] },
    isRunning: false,
  });
  expect(host.querySelector('[data-testid="queue.inline.pausedBanner"]')).not.toBeNull();
  expect(button('resume').disabled).toBe(true);
  expect(button('resume').title).toBe('message.queuePresentation.row.interactionLocked');

  await show({ projection: { ...base, pendingQueue: [] }, isRunning: false });
  expect(host.querySelector('[data-testid="queue.inline.pausedBanner"]')).toBeNull();
});

const paused = {
  sessionId: 's1',
  pendingQueue: [{ clientId: 'q1' }],
  queueInteractionLocks: ['execution-pause'],
  queueAbortPending: false,
  error: null,
  errorRetryText: null,
  credentialSwitchWait: null,
} as unknown as InputProjection;
const hitSlopOf = (el: HTMLElement) => JSON.parse(el.dataset.hitslop ?? 'null') as { top?: number; bottom?: number } | null;
const minHeightOf = (el: HTMLElement) => (JSON.parse(el.dataset.style ?? '{}') as { minHeight?: number }).minHeight ?? 0;

it('gives the paused-queue Resume pill a 44 pt tall hit area without resizing it', async () => {
  await show({ projection: paused });
  expect(host.querySelector('[data-testid="queue.inline.pausedBanner"]')).not.toBeNull();
  const { top = 0, bottom = 0 } = hitSlopOf(button('resume')) ?? {};
  expect(top + bottom).toBeGreaterThanOrEqual(14);
  expect(minHeightOf(button('resume')) + top + bottom).toBeGreaterThanOrEqual(44);
});

it('leaves the 44 pt auto-continue resume action without hit slop', async () => {
  await show({ projection: { ...paused, error: 'network error',
    networkRecoveryWait: { expiresAt: Date.now() + 60000, reason: 'remote-device' } } });
  expect(host.querySelector('[data-testid="queue.inline.pausedBanner"]')).not.toBeNull();
  expect(hitSlopOf(button('resume'))).toBeNull();
  expect(minHeightOf(button('resume'))).toBeGreaterThanOrEqual(44);
});

describe('ACP model not offered notice', () => {
  const refusal = { ...projection, error: `LAZY_CREATE_FAILED: ${ACP_MODEL_NOT_OFFERED_MESSAGE}` };
  const noticeButtons = () => [...host.querySelectorAll('[data-testid="queue.inline.error"] button[data-testid]')]
    .map((node) => node.getAttribute('data-testid'));

  it.each([
    ['task owner', { onChangeModel: vi.fn(), onSwitchModelAndRetry: vi.fn() }],
    ['shared-task guest', {}],
  ])('explains the refusal to a %s with the same actions as a plain failure', async (_label, props) => {
    await show({ projection: { ...projection, error: 'provider unavailable' }, ...props });
    const plainButtons = noticeButtons();
    await show({ projection: refusal, ...props });
    const notice = host.querySelector('[data-testid="queue.inline.error"]')!;
    expect(notice.textContent).toContain('message.queue.acpModelNotOffered');
    expect(notice.textContent).not.toContain('session.tail.replyFailed');
    expect(noticeButtons()).toEqual(plainButtons);
    expect(button('changeModel')).toBeNull();
    expect(button('resume').disabled).toBe(false);
    await act(async () => button('retry').click());
    expect(retry).toHaveBeenCalledOnce();
    expect(clear).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
  });

  it('keeps an empty engine catalog on the generic notice', async () => {
    await show({ projection: { ...projection, error: 'LAZY_CREATE_FAILED: The plugin engine did not load any available models when starting this session' } });
    const notice = host.querySelector('[data-testid="queue.inline.error"]')!;
    expect(notice.textContent).toContain('session.tail.replyFailed');
    expect(notice.textContent).not.toContain('message.queue.acpModelNotOffered');
  });

  it('displays sanitized acp-policy-refusal explanation without retry or model-switch controls', async () => {
    await show({
      projection: {
        ...projection,
        error: 'Policy declined guest turn: quota exceeded or unauthorized.',
        errorReason: 'acp-policy-refusal',
        errorRetryText: 'original prompt',
        tailRecovery: { id: 'rec-1', action: 'retry' },
      },
      onChangeModel: vi.fn(),
      onSwitchModelAndRetry: vi.fn(),
      modelGroupSwitchOffer: { label: 'Switch model', onPress: vi.fn() },
    });
    const notice = host.querySelector('[data-testid="queue.inline.error"]')!;
    expect(notice.textContent).toContain('Policy declined guest turn: quota exceeded or unauthorized.');
    expect(button('retry')).toBeNull();
    expect(button('switchModelAndRetry')).toBeNull();
    expect(button('modelGroupSwitch')).toBeNull();
    expect(button('changeModel')).toBeNull();
  });
});
