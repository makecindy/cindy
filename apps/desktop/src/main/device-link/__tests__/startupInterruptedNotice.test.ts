import { afterEach, expect, it, vi } from 'vitest';
import { createStartupInterruptedNotice } from '../startupInterruptedNotice';
import type { StartupInterruptedActivity, StartupInterruptedTask } from '../taskActivity';

vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => 'fixture-owner',
  ownerScopedUserDataPath: () => 'fixture-notices.json',
}));
vi.mock('../notificationDismissalHost.js', () => ({ retireMobileNotification: vi.fn() }));
vi.mock('../../maker-host/override-settings-file.js', () => ({ createOverrideSettingsFile: vi.fn() }));

afterEach(() => vi.useRealTimers());

const task = (sessionId: string, ...interruptions: string[]): StartupInterruptedTask => ({
  sessionId, title: sessionId, startedAt: 1, direct: true, interruptions,
});
const activity = (
  tasks: StartupInterruptedTask[], waiting = false, unresolved: string[] | null = tasks.flatMap(item => item.interruptions),
): StartupInterruptedActivity => ({ waiting, tasks, unresolved });
const allowed = () => true;

function harness() {
  vi.useFakeTimers();
  vi.setSystemTime(1_000);
  const send = vi.fn();
  const retire = vi.fn();
  let stored: ReturnType<NonNullable<Parameters<typeof createStartupInterruptedNotice>[2]>> = [];
  let current = activity([]);
  const make = () => {
    const notice = createStartupInterruptedNotice(send, () => notice.update(current, allowed),
      () => stored, next => { stored = next; }, retire);
    return notice;
  };
  return { send, retire, make, setCurrent: (snapshot: StartupInterruptedActivity) => { current = snapshot; } };
}

it('waits for Device Link and includes both early and later failures when the batch settles', () => {
  const { send, make } = harness();
  const notice = make();
  const first = task('first', 'first:1');
  const second = task('second', 'second:1');
  notice.update(activity([first]), allowed);
  expect(send).not.toHaveBeenCalled();
  notice.online();
  notice.update(activity([first], true), allowed);
  expect(send).not.toHaveBeenCalled();
  notice.update(activity([first, second]), allowed);
  expect(send).toHaveBeenCalledExactlyOnceWith(expect.any(String), [first, second]);
});

it('closes at three minutes with only confirmed failures, even if an online event repeats', async () => {
  const { send, make, setCurrent } = harness();
  const notice = make();
  const first = task('first', 'first:1');
  const late = task('late', 'late:1');
  setCurrent(activity([first], true, ['first:1', 'late:1']));
  notice.online();
  await vi.advanceTimersByTimeAsync(100_000);
  notice.online();
  await vi.advanceTimersByTimeAsync(79_999);
  expect(send).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(send).toHaveBeenCalledExactlyOnceWith(expect.any(String), [first]);
  notice.update(activity([first, late]), allowed);
  expect(send).toHaveBeenCalledTimes(1);
});

it('does not send a late notification if nothing had settled at the deadline', async () => {
  const { send, make, setCurrent } = harness();
  const notice = make();
  setCurrent(activity([], true, null));
  notice.online();
  await vi.advanceTimersByTimeAsync(180_000);
  notice.update(activity([task('late', 'late:1')]), allowed);
  expect(send).not.toHaveBeenCalled();
});

it('does not notify again on restart, or retire the old notice during an automatic wait', () => {
  const { send, retire, make } = harness();
  const original = task('lead', 'lead:1', 'worker:1');
  const firstBoot = make();
  firstBoot.online();
  firstBoot.update(activity([original]), allowed);
  const id = send.mock.calls[0][0];
  const secondBoot = make();
  secondBoot.online();
  secondBoot.update(activity([], true, ['worker:1']), allowed);
  expect(retire).not.toHaveBeenCalled();
  secondBoot.update(activity([task('lead', 'worker:1')]), allowed);
  expect(send).toHaveBeenCalledTimes(1);
  expect(retire).not.toHaveBeenCalled();
  secondBoot.update(activity([]), allowed);
  secondBoot.update(activity([]), allowed);
  expect(retire).toHaveBeenCalledExactlyOnceWith(id);
});

it('keeps the fixed target during partial handling, and never retires another notification', () => {
  const { send, retire, make } = harness();
  const notice = make();
  const second = task('second', 'second:1');
  notice.online();
  notice.update(activity([task('first', 'first:1'), second]), allowed);
  notice.update(activity([second]), allowed);
  expect(send).toHaveBeenCalledTimes(1);
  expect(retire).not.toHaveBeenCalled();
  notice.update(activity([]), allowed);
  expect(retire).toHaveBeenCalledExactlyOnceWith(send.mock.calls[0][0]);
});

it('does not send after the frontmost desktop or viewer suppressed the batch', () => {
  const { send, make } = harness();
  const notice = make();
  const current = activity([task('first', 'first:1')]);
  notice.online();
  notice.update(current, () => false);
  notice.update(current, allowed);
  expect(send).not.toHaveBeenCalled();
});

it('does not send late failures when the database cannot be read at the deadline', async () => {
  vi.useFakeTimers();
  const send = vi.fn();
  const notice = createStartupInterruptedNotice(send, async () => {
    throw new Error('test database unavailable');
  }, () => [], vi.fn(), vi.fn());
  notice.online();
  await vi.advanceTimersByTimeAsync(180_000);
  notice.update(activity([task('late', 'late:1')]), allowed);
  expect(send).not.toHaveBeenCalled();
});

it('allows one notification for each account, without resetting when returning to the same account', () => {
  const { send, make } = harness();
  const notice = make();
  notice.online('account-a');
  notice.update(activity([task('a', 'a:1')]), allowed, 'account-a');
  notice.online('account-b');
  notice.update(activity([task('b', 'b:1')]), allowed, 'account-b');
  notice.online('account-a');
  notice.update(activity([task('another', 'another:1')]), allowed, 'account-a');
  expect(send.mock.calls.map(([, tasks]) => tasks[0].sessionId)).toEqual(['a', 'b']);
});
