// @vitest-environment jsdom
import { CODEX_MODEL_ACCESS_DENIED_MESSAGE } from '@cindy/maker-shared/model-access-error';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FailedScheduleNotice } from '@/session/FailedScheduleNotice';
const storage = vi.hoisted(() => new Map<string, string>());
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: vi.fn(async (key: string) => storage.get(key) ?? null),
  setItem: vi.fn(async (key: string, value: string) => { storage.set(key, value); }),
} }));
vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  const view = (tag: string) => ({ children, onPress }: { children?: ReactNode; onPress?: () => void }) => createElement(tag, { onClick: onPress }, children);
  return { View: view('div'), Text: view('span'), Pressable: view('button'), StyleSheet: { create: (s: unknown) => s, hairlineWidth: 1 } };
});
vi.mock('@/components/AppText', async () => ({ Text: (await import('react-native')).Text }));
vi.mock('lucide-react-native', () => ({ CircleAlert: () => null, X: () => null, ChevronDown: () => null, ChevronRight: () => null, Stethoscope: () => null }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/theme', async () => {
  const { lightColors } = await import('@/theme/tokens');
  return { iconSize: { sm: 12 }, iconStroke: { regular: 1.5 }, useTheme: () => ({ colors: lightColors }), useThemedStyles: (make: (colors: typeof lightColors) => unknown) => make(lightColors) };
});
let root: Root;
let host: HTMLDivElement;
const run = { runId: 'run1', firedAt: 10 };
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  storage.clear(); host = document.createElement('div'); root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));
async function show(source = 'owner/host/task', value = run) {
  await act(async () => root.render(<FailedScheduleNotice key={source} source={source} run={value} />));
}
it('names the automation and check on a blocked run without expanding its output', async () => {
  await act(async () => root.render(<FailedScheduleNotice source="owner/device/task"
    run={{ ...run, failureKind: 'precheck', preRunBlocked: true, scheduleName: 'Release monitor',
      precheckContext: { script: 'watch.mjs', failures: 4, code: 'HTTP 404' }, errorMsg: 'private output' }} />));
  expect(host.textContent).toContain('session.failedScheduleNotice.preRunBlocked');
  expect(host.textContent).toMatch(/Release monitor.*watch.mjs[\s\S]*HTTP 404.*checkStreak/);
  expect(host.textContent).not.toContain('private output');
});
it('opens only the failed automation and keeps the diagnostic collapsed', async () => {
  const open = vi.fn();
  await act(async () => root.render(<FailedScheduleNotice source="owner/device/task" onOpenAutomation={open}
    run={{ ...run, failureKind: 'execution', scheduleId: 'schedule-2', scheduleName: 'Daily', errorMsg: 'private output' }} />));
  expect(host.textContent).toContain('Daily');
  expect(host.textContent).not.toContain('private output');
  expect(open).not.toHaveBeenCalled();
  const action = Array.from(host.querySelectorAll('button')).find(button => button.textContent === 'session.recovery.reviewAutomation');
  await act(async () => action!.click());
  expect(open).toHaveBeenCalledExactlyOnceWith('schedule-2');
});

it('shows a rate-limit explanation', async () => {
  await act(async () => root.render(<FailedScheduleNotice source="owner/device/task"
    run={{ ...run, failureKind: 'rate-limit', scheduleId: 'schedule' }} />));
  expect(host.textContent).toContain('session.failedScheduleNotice.rateLimited');
});
it('keeps dismissal local and shows a newer failed run', async () => {
  await show(); expect(host.querySelector('button')).not.toBeNull();
  await act(async () => host.querySelector('button')!.click());
  expect(host.textContent).toBe('');
  await act(async () => root.render(null)); await show(); expect(host.textContent).toBe('');
  await show('owner/host/task', { runId: 'run2', firedAt: 11 }); expect(host.querySelector('button')).not.toBeNull();
});
it('does not share dismissal across accounts, devices or tasks', async () => {
  await show(); await act(async () => host.querySelector('button')!.click());
  for (const source of ['other/host/task', 'owner/other/task', 'owner/host/other']) {
    await show(source); expect(host.querySelector('button')).not.toBeNull();
  }
});

it('discards an old account preference read after switching source', async () => {
  let finish!: (value: string) => void;
  vi.mocked(AsyncStorage.getItem).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  await show('old/host/task');
  expect(host.textContent).toBe('');
  await show('new/host/task');
  await act(async () => finish(JSON.stringify(run)));
  expect(host.querySelector('button')).not.toBeNull();
});
it('can close for the current view even if preference storage fails', async () => {
  vi.mocked(AsyncStorage.setItem).mockRejectedValueOnce(new Error('storage unavailable'));
  await show();
  await act(async () => host.querySelector('button')!.click());
  expect(host.textContent).toBe('');
});

it('discloses the recorded error and keeps it out of dismissal preferences', async () => {
  const onDiagnose = vi.fn();
  await act(async () => root.render(<FailedScheduleNotice source="owner/device/task"
    run={{ ...run, errorMsg: 'provider mismatch api_key=private-test-value' }} onDiagnose={onDiagnose} />));
  const click = async (text: string) => act(async () => {
    const button = [...host.querySelectorAll('button')].find(b => b.textContent === text);
    expect(button).toBeTruthy(); button!.click();
  });
  expect(host.textContent).not.toContain('provider mismatch');
  await click('session.tail.showErrorDetails');
  expect(host.textContent).toContain('provider mismatch');
  expect(host.textContent).not.toContain('private-test-value');
  await click('session.tail.diagnose');
  expect(onDiagnose).toHaveBeenCalledWith(expect.objectContaining({ details: expect.stringContaining(`runId: ${run.runId}\nfiredAt: ${new Date(run.firedAt).toISOString()}\nprovider mismatch`) }));
  await act(async () => host.querySelector('button')!.click());
  expect(storage.get('scheduleFailureDismissal:owner/device/task')).toBe(JSON.stringify(run));
});

it('shows Codex model access denial in the failed schedule notice', async () => {
  await act(async () => root.render(<FailedScheduleNotice source="owner/device/task"
    run={{ ...run, failureKind: 'execution', errorMsg: CODEX_MODEL_ACCESS_DENIED_MESSAGE + ' (HTTP 403)' }} />));
  expect(host.textContent).toContain('session.tail.modelAccessDenied');
  expect(host.textContent).not.toContain('MODEL_SELECTION_UNAVAILABLE');
});

it('surfaces localized subscription quota guidance instead of generic failed text', async () => {
  const futureReset = Date.now() + 86_400_000;
  await act(async () => root.render(<FailedScheduleNotice source="owner/device/task"
    run={{ ...run, failureKind: 'execution', errorMsg: `[SUBSCRIPTION_ACCOUNT_LIMITED] waiting\nresetAtMs=${futureReset}` }} />));
  expect(host.textContent).toContain('chat.subscriptionAccountError.limitedUntil');
});
