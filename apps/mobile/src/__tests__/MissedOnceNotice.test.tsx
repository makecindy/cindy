// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MissedOnceNotice } from '@/session/MissedOnceNotice';

const sheet = vi.hoisted(() => ({ confirm: undefined as ((at: string) => void) | undefined, visible: false }));
vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  const view = (tag: string) => ({ children, onPress, disabled }: { children?: ReactNode; onPress?: () => void; disabled?: boolean }) =>
    createElement(tag, { onClick: onPress, disabled }, children);
  return { View: view('div'), Text: view('span'), Pressable: view('button'), StyleSheet: { create: (s: unknown) => s, hairlineWidth: 1 } };
});
vi.mock('@/components/AppText', async () => ({ Text: (await import('react-native')).Text }));
vi.mock('lucide-react-native', () => ({ CircleAlert: () => null, Info: () => null, X: () => null }));
vi.mock('react-i18next', () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t }) };
});
vi.mock('@/theme', async () => {
  const { lightColors } = await import('@/theme/tokens');
  return { useTheme: () => ({ colors: lightColors }), useThemedStyles: (make: (colors: typeof lightColors) => unknown) => make(lightColors) };
});
vi.mock('@/device-link/remoteStatus', () => ({ humanizeRemoteError: (error: Error) => `failed: ${error.message}` }));
vi.mock('@/session/TaskSnoozeSheet', () => ({
  TaskSnoozeSheet: (props: { visible: boolean; onConfirm(at: string): void }) => {
    sheet.visible = props.visible;
    sheet.confirm = props.onConfirm;
    return null;
  },
}));

const plannedAt = new Date(2026, 11, 29, 15, 5).getTime();
const run = { runId: `once-missed-once-${plannedAt}`, firedAt: plannedAt, scheduleId: 'once', scheduleName: 'Check numbers',
  errorMsg: '[SCHEDULE_ONCE_MISSED] raw detail' };
const schedule = { runNow: vi.fn(), update: vi.fn(), deleteRun: vi.fn() };
const answered = vi.fn();
const text = (key: string) => `session.failedScheduleNotice.${key}`;
let root: Root;
let host: HTMLDivElement;

beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  for (const fn of [...Object.values(schedule), answered]) fn.mockReset();
  schedule.update.mockResolvedValue({ status: 'active' });
  host = document.createElement('div');
  root = createRoot(host);
  await show(schedule);
});
afterEach(() => act(() => root.unmount()));

function show(actions?: typeof schedule) {
  return act(async () => root.render(<MissedOnceNotice run={run} schedule={actions} onAnswered={answered} />));
}
function press(key: string) {
  const button = Array.from(host.querySelectorAll('button')).find((item) => item.textContent === text(key));
  return act(async () => button!.click());
}

it('offers three answers, or only the facts where the task cannot be controlled', async () => {
  expect(Array.from(host.querySelectorAll('button')).map((item) => item.textContent))
    .toEqual([text('missedOnceRun'), text('missedOnceReschedule'), text('missedOnceDrop')]);
  expect(host.textContent).not.toContain('raw detail');
  await show(undefined);
  expect(host.querySelectorAll('button')).toHaveLength(0);
  expect(host.textContent).toContain(text('missedOnce'));
});

it('closes the question once the run started, and keeps it while the task is busy', async () => {
  schedule.runNow.mockResolvedValueOnce({ deferred: true });
  await press('missedOnceRun');
  expect(answered).not.toHaveBeenCalled();
  expect(host.textContent).toContain(text('missedOnceBusy'));
  schedule.runNow.mockResolvedValueOnce({ runId: 'catch-up' });
  await press('missedOnceRun');
  expect(answered).toHaveBeenCalledExactlyOnceWith(run.runId);
  expect(schedule.runNow).toHaveBeenCalledWith('once');
  expect(host.textContent).not.toContain(text('missedOnceBusy'));
});

it('moves it to the picked time', async () => {
  await press('missedOnceReschedule');
  expect(sheet.visible).toBe(true);
  await act(async () => sheet.confirm!(new Date(2027, 0, 4, 9, 30).toISOString()));
  expect(sheet.visible).toBe(false);
  expect(schedule.update).toHaveBeenCalledExactlyOnceWith('once', expect.objectContaining({
    cronExpr: '30 9 4 1 *', recurring: false, intervalMs: null,
  }));
  expect(answered).toHaveBeenCalledExactlyOnceWith(run.runId);
});

it('skips it by removing only the missed run, and shows why an answer did not go through', async () => {
  schedule.deleteRun.mockRejectedValueOnce(new Error('denied'));
  await press('missedOnceDrop');
  expect(host.textContent).toContain('failed: denied');
  expect(answered).not.toHaveBeenCalled();
  schedule.runNow.mockRejectedValueOnce(Object.assign(new Error('target timed out'), { code: 'INVOKE_TIMEOUT' }));
  await press('missedOnceRun');
  expect(host.textContent).toContain('session.recovery.runUnconfirmed');
  schedule.deleteRun.mockResolvedValueOnce(undefined);
  await press('missedOnceDrop');
  expect(schedule.deleteRun).toHaveBeenLastCalledWith(run.runId);
  expect(answered).toHaveBeenCalledExactlyOnceWith(run.runId);
});
