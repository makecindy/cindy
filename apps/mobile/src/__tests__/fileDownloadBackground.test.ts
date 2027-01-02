import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  CONTINUED_WORK_DELAY_MS, createFileDownloadBackground, type FileDownloadBackgroundDeps,
} from '@/session/fileDownloadBackground';

const activity = { names: ['a.mp4'], loaded: 10, total: 100 };

function setup({ continued = true, short = true } = {}) {
  let background = false;
  let held = 0;
  let expireContinued: () => void = () => undefined;
  let expireShort: () => void = () => undefined;
  const work = { update: vi.fn(), end: vi.fn() };
  const lease = { granted: short, end: vi.fn() };
  const beginContinued = vi.fn<NonNullable<FileDownloadBackgroundDeps['beginContinued']>>(async (_title, _subtitle, onExpired) => {
    expireContinued = onExpired;
    return work;
  });
  const beginShort = vi.fn<FileDownloadBackgroundDeps['beginShort']>(async onExpiring => {
    expireShort = onExpiring;
    return lease;
  });
  const controller = createFileDownloadBackground({
    isBackground: () => background,
    hold: () => {
      held += 1;
      return () => { held -= 1; };
    },
    ...(continued ? { beginContinued } : {}),
    beginShort,
    describe: ({ names }) => ({ title: 'Downloading', subtitle: names[0]! }),
  });
  return {
    controller, work, lease, beginContinued, beginShort,
    held: () => held,
    expireContinued: () => expireContinued(),
    expireShort: () => expireShort(),
    async leave() { background = true; controller.setBackground(true); await vi.advanceTimersByTimeAsync(0); },
    async back() { background = false; controller.setBackground(false); await vi.advanceTimersByTimeAsync(0); },
  };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it('shows no system progress for a download that finishes quickly', async () => {
  const { controller, beginContinued } = setup();
  controller.setActivity(activity);
  await vi.advanceTimersByTimeAsync(CONTINUED_WORK_DELAY_MS - 1);
  controller.setActivity(null);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(beginContinued).not.toHaveBeenCalled();
});

it('keeps the connection in background until the download ends', async () => {
  const { controller, work, beginShort, held, leave } = setup();
  controller.setActivity(activity);
  await vi.advanceTimersByTimeAsync(CONTINUED_WORK_DELAY_MS);
  expect(work.update).toHaveBeenLastCalledWith('Downloading', 'a.mp4', 10, 100);
  expect(held()).toBe(0);
  await leave();
  expect(held()).toBe(1);
  expect(beginShort).not.toHaveBeenCalled();
  controller.setActivity({ ...activity, loaded: 90 });
  expect(work.update).toHaveBeenLastCalledWith('Downloading', 'a.mp4', 90, 100);
  controller.setActivity(null);
  expect(work.end).toHaveBeenCalledExactlyOnceWith(true);
  expect(held()).toBe(0);
});

it('lets go when the system or the user stops the background download, and asks again on return', async () => {
  const { controller, beginContinued, held, leave, back, expireContinued } = setup();
  controller.setActivity(activity);
  await vi.advanceTimersByTimeAsync(CONTINUED_WORK_DELAY_MS);
  await leave();
  expireContinued();
  expect(held()).toBe(0);
  await back();
  await vi.advanceTimersByTimeAsync(CONTINUED_WORK_DELAY_MS);
  expect(beginContinued).toHaveBeenCalledTimes(2);
});

it('uses the short grant on systems without continued work and releases it on expiry', async () => {
  const { controller, lease, beginShort, held, leave, expireShort } = setup({ continued: false });
  controller.setActivity(activity);
  await leave();
  expect(beginShort).toHaveBeenCalledOnce();
  expect(held()).toBe(1);
  expireShort();
  expect(held()).toBe(0);
  expect(lease.end).toHaveBeenCalledOnce();
});

it('holds nothing when the system grants no time', async () => {
  const { controller, held, leave } = setup({ continued: false, short: false });
  controller.setActivity(activity);
  await leave();
  expect(held()).toBe(0);
});

it('gives back a grant that arrives after the download ended', async () => {
  const { controller, work, beginContinued } = setup();
  let grant: (value: typeof work) => void = () => undefined;
  beginContinued.mockImplementationOnce(() => new Promise(resolve => { grant = resolve; }));
  controller.setActivity(activity);
  await vi.advanceTimersByTimeAsync(CONTINUED_WORK_DELAY_MS);
  controller.setActivity(null);
  grant(work);
  await vi.advanceTimersByTimeAsync(0);
  expect(work.end).toHaveBeenCalledOnce();
  expect(work.update).not.toHaveBeenCalled();
});

it('still asks for continued work when the app is left inside the start delay', async () => {
  const { controller, beginContinued, work, held, leave } = setup();
  controller.setActivity(activity);
  await vi.advanceTimersByTimeAsync(CONTINUED_WORK_DELAY_MS - 100);
  await leave();
  expect(beginContinued).toHaveBeenCalledOnce();
  expect(work.update).toHaveBeenCalledOnce();
  expect(held()).toBe(1);
  await vi.advanceTimersByTimeAsync(CONTINUED_WORK_DELAY_MS * 2);
  expect(beginContinued).toHaveBeenCalledOnce();
});

it('lets the short grant go when continued work arrives later, keeping the connection held', async () => {
  const { controller, work, lease, beginContinued, held, expireShort, leave } = setup();
  let grant: (value: typeof work) => void = () => undefined;
  beginContinued.mockImplementationOnce(() => new Promise(resolve => { grant = resolve; }));
  controller.setActivity(activity);
  await vi.advanceTimersByTimeAsync(CONTINUED_WORK_DELAY_MS - 100);
  await leave();
  expect(held()).toBe(1);
  grant(work);
  await vi.advanceTimersByTimeAsync(0);
  expect(lease.end).toHaveBeenCalledOnce();
  expireShort();
  expect(held()).toBe(0);
  controller.setActivity(null);
});
