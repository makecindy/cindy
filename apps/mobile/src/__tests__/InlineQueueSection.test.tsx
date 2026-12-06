// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { InlineQueueSection, type InlineQueueSectionProps } from '@/session/InlineQueueSection';
import type { InputProjection, QueuedRemoteMessage } from '@/session/types';
import { EMPTY_INPUT_PROJECTION } from '@/session/inputProjection';
import { i18n } from '@/i18n';

vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  const view = (tag: string) => ({ children, onPress, disabled, testID, accessibilityHint, accessibilityState }: {
    children?: ReactNode; onPress?: () => void; disabled?: boolean; testID?: string; accessibilityHint?: string;
    accessibilityState?: { busy?: boolean };
  }) => createElement(tag, { onClick: onPress, disabled, 'data-testid': testID, title: accessibilityHint, 'aria-busy': accessibilityState?.busy }, children);
  return { View: view('div'), ScrollView: view('div'), Text: view('span'), Pressable: view('button'), ActivityIndicator: () => null,
    StyleSheet: { create: (s: unknown) => s, hairlineWidth: 1 } };
});
vi.mock('@/components/AppText', async () => ({ Text: (await import('react-native')).Text }));
vi.mock('lucide-react-native', () => ({ Pause: () => null, Play: () => null, Split: () => null, CircleAlert: () => null, X: () => null, ChevronRight: () => null, ChevronDown: () => null, Info: () => null }));
vi.mock('@/session/SheetModal', () => ({ SheetModal: ({ visible, children }: { visible: boolean; children: ReactNode }) => visible ? children : null }));
vi.mock('@/session/NoticeExplainSheet', () => ({
  NoticeExplainSheet: () => null,
  NoticeExplainButton: () => null,
}));
vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ i18n: { language: 'en' }, t: (key: string, opts?: { seconds?: number; count?: number }) => key === 'message.queue.steerAllExcluded' || key === 'message.queue.steerAllOtherSources' ? `${key} ${opts?.count}` : opts?.seconds === undefined ? key : key + ' ' + opts.seconds }),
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
it('allows clearing an error without retry content', async () => {
  await show({ projection: { ...projection, errorRetryText: null } });
  expect(button('retry').disabled).toBe(true); expect(button('clearError').disabled).toBe(false);
});
// Scheduler failures release the original recovery record. The real error UI
// must activate the manual continuation callback while retaining its busy gate.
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
// #7119 review: a host-confirmed scheduler failure without a retry token must
// obey the existing history-error exclusions. Unit: render the real component;
// previously these three minimal errors exposed a continuation action.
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
// Review #6347: the real error actions must announce in-flight work, separately
// from read-only disabling. Existing tests only checked activation, not VoiceOver
// state. Minimal input: busy=true with a recovery action; unit (RN props -> DOM).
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


const taskMessage = (clientId: string): QueuedRemoteMessage => ({
  clientId, text: clientId, persistedContent: clientId, model: 'model', effort: 'medium', permissionMode: 'ask', workingDir: '/repo',
  createOpts: { agentKind: 'codex', workingDir: '/repo', model: 'model' },
  chatMessage: { clientId, role: 'user', content: clientId, createdAt: '2026-12-04T00:00:00Z' },
  origin: { kind: 'session', senderSessionId: 'sender', displayText: clientId },
});

// Compatibility contract (unit): an older host can report a live turn and queued rows
// without the new capability. Rendering must not offer an unsupported RPC.
it('does not offer batch steer on an older controlled host', async () => {
  const actions = { preview: vi.fn(), execute: vi.fn(), notice: vi.fn() };
  const live = { ...EMPTY_INPUT_PROJECTION, pendingQueue: [taskMessage('a'), taskMessage('b')], queuePaused: false };
  await show({ projection: live, isRunning: true, queueSteerActions: actions });
  expect(host.textContent).not.toContain('message.queue.steerAll');
  // Host eligibility is authoritative even if this window's running status is delayed.
  await show({ projection: { ...live, queueSteerAll: { eligibleCount: 2 } }, isRunning: false, queueSteerActions: actions });
  expect(host.textContent).toContain('message.queue.steerAll');
  // Main's execution-pause and blocking locks can arrive with a previously
  // computed count; don't offer an action the host cannot execute.
  for (const lock of ['execution-pause', 'profile-coexistence']) {
    await show({ projection: { ...live, queueInteractionLocks: [lock], queueSteerAll: { eligibleCount: 2 } }, queueSteerActions: actions });
    expect(host.textContent).not.toContain('message.queue.steerAll');
  }
  await show({ projection: { ...live, pendingQueue: live.pendingQueue.slice(0, 1), queueSteerAll: { eligibleCount: 2 } },
    isRunning: true, queueSteerActions: actions });
  expect(host.textContent).not.toContain('message.queue.steerAll');
  await show({ projection: { ...live, pendingQueue: [live.pendingQueue[0], { ...live.pendingQueue[1], origin: { kind: 'orca' } }], queueSteerAll: { eligibleCount: 2 } },
    isRunning: true, queueSteerActions: actions });
  expect(host.textContent).not.toContain('message.queue.steerAll');
});

// Unit: host drops eligibility as soon as the first row starts steering; the
// pending execute response must still produce the partial-success notice.
it('retains the batch confirmation until execution settles even if eligibility drops', async () => {
  const live = { ...EMPTY_INPUT_PROJECTION, pendingQueue: [taskMessage('a'), taskMessage('b')], queuePaused: false, queueSteerAll: { eligibleCount: 2 } };
  let finish!: (value: { steered: number; remaining: number }) => void;
  const actions = { preview: vi.fn(async () => ({ token: 'turn', rows: [{ clientId: 'a', reason: null }, { clientId: 'b', reason: null }] })), execute: vi.fn(() => new Promise<{ steered: number; remaining: number }>(resolve => { finish = resolve; })), notice: vi.fn() };
  const click = async (label: string) => act(async () => { [...host.querySelectorAll('button')].find(b => b.textContent === label)!.click(); });
  await show({ projection: live, queueSteerActions: actions });
  await click('message.queue.steerAll');
  await click('message.queue.steerAllConfirm');
  await show({ projection: { ...live, queueSteerAll: { eligibleCount: 0 } }, queueSteerActions: actions });
  expect(host.textContent).toContain('message.queue.steerAllConfirm');
  await act(async () => finish({ steered: 1, remaining: 1 }));
  expect(actions.notice).toHaveBeenCalledWith('message.queue.steerAllResult');
  expect(host.textContent).not.toContain('message.queue.steerAllConfirm');
});

// Unit: real InlineQueueSection → preview sheet → execute. #15364 mixed-queue
// dogfood showed 0 remaining despite a queued user row. Existing coverage only
// checked task rows. Minimum input: task/user/task, host offers both task rows.
it('counts the user message that stays queued without selecting it for steering', async () => {
  const user = { ...taskMessage('user-message'), origin: undefined };
  const live = { ...EMPTY_INPUT_PROJECTION, pendingQueue: [taskMessage('a'), user, taskMessage('b')], queuePaused: false, queueSteerAll: { eligibleCount: 2 } };
  const actions = { preview: vi.fn(async () => ({ token: 'turn', rows: [{ clientId: 'a', reason: null }, { clientId: 'b', reason: null }] })), execute: vi.fn(async () => ({ steered: 2, remaining: 0 })), notice: vi.fn() };
  const click = async (label: string) => act(async () => { [...host.querySelectorAll('button')].find(b => b.textContent === label)!.click(); });
  await show({ projection: live, queueSteerActions: actions });
  await click('message.queue.steerAll');
  expect(host.textContent).toContain('message.queue.steerAllExcluded 1');
  expect(host.textContent).toContain('message.queue.steerAllOtherSources 1');
  await click('message.queue.steerAllConfirm');
  expect(actions.execute).toHaveBeenCalledExactlyOnceWith('turn', ['a', 'b']);
});

// Unit: real InlineQueueSection and confirmation sheet, #15364 dogfood:
// existing queue tests do not cover Auto-review's multi-message limitation.
it.each([
  ['auto', 2, true],
  ['auto', 1, false],
  ['ask', 2, false],
  ['bypassPermissions', 2, false],
] as const)('shows the Auto-review notice only for multiple eligible rows (%s, %s)', async (permissionMode, count, visible) => {
  const live = { ...EMPTY_INPUT_PROJECTION, pendingQueue: [taskMessage('a'), taskMessage('b')], queuePaused: false, queueSteerAll: { eligibleCount: 2 } };
  const actions = { preview: vi.fn(async () => ({ token: 'turn', rows: [{ clientId: 'a', reason: null }, { clientId: 'b', reason: count === 2 ? null : 'pending' as const }] })), execute: vi.fn(), notice: vi.fn() };
  await show({ projection: live, queueSteerActions: actions, permissionMode });
  await act(async () => { [...host.querySelectorAll('button')].find(b => b.textContent === 'message.queue.steerAll')!.click(); });
  expect(host.textContent).toContain('message.queue.steerAllConfirm');
  expect(host.textContent?.includes('message.queue.steerAllAutoReviewNotice')).toBe(visible);
});

// Unit: an execution-paused queue with visible pending items must surface the
// paused banner + Resume action (and suppress steer-unsupported notice), while
// disabling Resume if another blocking lock (e.g. profile-coexistence) is held.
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
