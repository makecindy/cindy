// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { toLocalDateTimeValue } from '@cindy/maker-shared/task-snooze-options';
import { UnreadFailedScheduleBanner } from '@/components/chat/UnreadFailedScheduleBanner';
import { toast } from '@/lib/toast';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, params?: { name?: string }) => (params?.name ? `${key} ${params.name}` : key) }),
}));
vi.mock('@/cindy-brain/useInstalledGhosts', () => ({ readInstalledGhostsSnapshot: () => [] }));
vi.mock('@/lib/toast', () => ({ toast: { info: vi.fn(), error: vi.fn(), success: vi.fn() } }));

const plannedAt = new Date(2026, 11, 29, 15, 5).getTime();
const runId = `once-missed-once-${plannedAt}`;
const schedule = {
  runNow: vi.fn(),
  update: vi.fn(),
  deleteRun: vi.fn(),
  markRunRead: vi.fn(),
};
const invoke = vi.fn();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(2027, 0, 2, 12, 0) });
  for (const fn of [...Object.values(schedule), invoke]) fn.mockReset().mockResolvedValue(undefined);
  schedule.update.mockResolvedValue({ status: 'active' });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { maker: { schedule }, deviceLink: { invoke } },
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

function show(deviceId?: string) {
  render(<UnreadFailedScheduleBanner dataOwnerId="owner" sessionId="task" deviceId={deviceId}
    latestFailedRun={{ runId, scheduleId: 'once', scheduleName: 'Check numbers', firedAt: plannedAt,
      errorMsg: '[SCHEDULE_ONCE_MISSED] raw detail' }} />);
}
const press = async (name: string) => {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
};

it('offers the three answers and no way to hide the question', () => {
  show();
  const notice = screen.getByTestId('missed-once-schedule-banner');
  expect(notice.textContent).toContain('chat.unreadFailedScheduleBanner.missedOnce');
  expect(notice.textContent).toContain('scheduler.missedOnce.detail Check numbers');
  expect(notice.textContent).not.toContain('raw detail');
  expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual([
    'scheduler.missedOnce.runNow', 'scheduler.missedOnce.reschedule', 'scheduler.missedOnce.drop',
  ]);
  expect(schedule.markRunRead).not.toHaveBeenCalled();
});

it('runs it now, and says so when the busy task did not take it', async () => {
  show();
  await press('scheduler.missedOnce.runNow');
  expect(schedule.runNow).toHaveBeenCalledExactlyOnceWith('once');
  expect(toast.info).not.toHaveBeenCalled();
  schedule.runNow.mockResolvedValue({ runId: 'later', deferred: true });
  await press('scheduler.missedOnce.runNow');
  expect(toast.info).toHaveBeenCalledExactlyOnceWith('scheduler.missedOnce.busy');
});

it('skips it by removing only the missed run', async () => {
  show();
  await press('scheduler.missedOnce.drop');
  expect(schedule.deleteRun).toHaveBeenCalledExactlyOnceWith(runId);
  expect(schedule.runNow).not.toHaveBeenCalled();
  expect(schedule.update).not.toHaveBeenCalled();
});

it('moves it to the picked time and refuses a past or too distant one', async () => {
  show();
  await press('scheduler.missedOnce.reschedule');
  const input = screen.getByLabelText<HTMLInputElement>('scheduler.missedOnce.newTime');
  expect(input.value).toBe(toLocalDateTimeValue(new Date(2027, 0, 2, 15, 5)));
  const save = () => screen.getByRole<HTMLButtonElement>('button', { name: 'scheduler.missedOnce.save' });
  for (const value of ['2027-01-02T11:59', '2028-01-02T12:00', '']) {
    fireEvent.change(input, { target: { value } });
    expect(save().disabled).toBe(true);
  }
  fireEvent.change(input, { target: { value: '2027-01-04T09:30' } });
  await press('scheduler.missedOnce.save');
  await waitFor(() => expect(schedule.update).toHaveBeenCalledExactlyOnceWith('once', {
    cronExpr: '30 9 4 1 *', timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    recurring: false, manual: false, intervalMs: null,
  }));
  expect(toast.error).not.toHaveBeenCalled();
});

it('refuses a picked time that passed while the dialog stayed open', async () => {
  show();
  await press('scheduler.missedOnce.reschedule');
  const input = screen.getByLabelText<HTMLInputElement>('scheduler.missedOnce.newTime');
  fireEvent.change(input, { target: { value: '2027-01-02T12:30' } });
  vi.setSystemTime(new Date(2027, 0, 2, 12, 31));
  await press('scheduler.missedOnce.save');
  expect(schedule.update).not.toHaveBeenCalled();
  expect(toast.error).toHaveBeenCalledWith('ccAgent.sidebar.inbox.invalidTime');
});

it('answers on the computer that owns the task and reports a failed answer', async () => {
  show('other-mac');
  invoke.mockRejectedValue(new Error('offline'));
  await press('scheduler.missedOnce.drop');
  expect(invoke).toHaveBeenCalledWith('other-mac', 'maker:schedule:delete-run', [runId]);
  expect(schedule.deleteRun).not.toHaveBeenCalled();
  expect(toast.error).toHaveBeenCalledOnce();
  expect(screen.getByTestId('missed-once-schedule-banner')).toBeTruthy();
});
