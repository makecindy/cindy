import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createStartupInterruptedNotice } from '../startupInterruptedNotice';
import type { StartupInterruptedActivity, StartupInterruptedTask } from '../taskActivity';

const storageFixture = vi.hoisted(() => ({
  scope: 'fixture-owner',
  filePath: 'fixture-notices.json',
  warn: vi.fn(),
  info: vi.fn(),
}));

vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => storageFixture.scope,
  ownerScopedUserDataPath: () => storageFixture.filePath,
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({
    info: storageFixture.info,
    warn: storageFixture.warn,
    debug: vi.fn(),
    error: vi.fn(),
  }),
}));
vi.mock('../notificationDismissalHost.js', () => ({ retireMobileNotification: vi.fn() }));

afterEach(() => vi.useRealTimers());

const task = (sessionId: string, ...interruptions: string[]): StartupInterruptedTask => ({
  sessionId, title: sessionId, startedAt: 1, direct: true,
  interruptions: interruptions.map(key => [key.split(':')[0], 1]),
});
const activity = (
  tasks: StartupInterruptedTask[], waiting = false, unresolved: string[] | null = tasks.flatMap(item => item.interruptions.map(key => JSON.stringify(key))),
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
    const notice = createStartupInterruptedNotice(send, (_account, finish) => finish(current, allowed),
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
  setCurrent(activity([first], true, [JSON.stringify(['first', 1]), JSON.stringify(['late', 1])]));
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
  secondBoot.update(activity([], true, [JSON.stringify(['worker', 1])]), allowed);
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

it.each(['offline', 'other account'] as const)('does not reopen the notification window after being %s at the cutoff', async () => {
  vi.useFakeTimers();
  const send = vi.fn();
  const refresh = vi.fn(async () => {});
  const notice = createStartupInterruptedNotice(send, refresh, () => [], vi.fn(), vi.fn());
  notice.online('original');
  await vi.advanceTimersByTimeAsync(180_000);
  expect(refresh).toHaveBeenCalledTimes(1);
  notice.online('original');
  notice.update(activity([task('late', 'late:1')]), allowed, 'original');
  expect(send).not.toHaveBeenCalled();
});

it.each([false, true])('retains a 31-day-old active notice until its own interruption resolves (%s)', resolved => {
  const { send, retire, make } = harness();
  const original = task('original', 'original:1');
  const before = make();
  before.online();
  before.update(activity([original]), allowed);
  const id = send.mock.calls[0][0];
  vi.setSystemTime(Date.now() + 31 * 86_400_000);
  const after = make();
  after.online();
  after.update(activity(resolved ? [] : [original]), allowed);
  expect(send).toHaveBeenCalledTimes(1);
  if (resolved) expect(retire).toHaveBeenCalledExactlyOnceWith(id);
  else expect(retire).not.toHaveBeenCalled();
});

it('ignores a cutoff read that returns after its own timeout', async () => {
  vi.useFakeTimers();
  const send = vi.fn();
  let respond!: () => void;
  const notice = createStartupInterruptedNotice(send, (_account, finish) => new Promise<void>(resolve => {
    respond = () => {
      finish(activity([task('too-late', 'too-late:1')]), allowed);
      resolve();
    };
  }), () => [], vi.fn(), vi.fn());
  notice.online();
  await vi.advanceTimersByTimeAsync(182_000);
  respond();
  expect(send).not.toHaveBeenCalled();
});

it('keeps deduplication for 30 days from retirement of an old notice', () => {
  const { send, retire, make } = harness();
  const original = task('original', 'original:1');
  const before = make();
  before.online();
  before.update(activity([original]), allowed);
  const day = 86_400_000;
  vi.setSystemTime(Date.now() + 31 * day);
  before.update(activity([]), allowed);
  expect(retire).toHaveBeenCalledExactlyOnceWith(send.mock.calls[0][0]);
  vi.setSystemTime(Date.now() + 29 * day);
  const after = make();
  after.online();
  after.update(activity([original]), allowed);
  expect(send).toHaveBeenCalledTimes(1);
  vi.setSystemTime(Date.now() + day);
  const expired = make();
  expired.online();
  expired.update(activity([original]), allowed);
  expect(send).toHaveBeenCalledTimes(2);
});

it('never notifies for tasks that are only waiting for a startup question answer', () => {
  const { send, make } = harness();
  const notice = make();
  notice.online();
  notice.update({ ...activity([]), awaitingAnswer: [task('asked', 'asked:1')] }, allowed);
  expect(send).not.toHaveBeenCalled();
});

it('keeps the interruption notice unchanged when a startup question is also waiting', () => {
  const { send, make } = harness();
  const notice = make();
  const broken = task('broken', 'broken:1');
  notice.online();
  notice.update({ ...activity([broken]), awaitingAnswer: [task('asked', 'asked:1')] }, allowed);
  expect(send).toHaveBeenCalledExactlyOnceWith(expect.any(String), [broken]);
});

it('does not persist a notice or close the boot window when sending to phones returns false', () => {
  const { send, make } = harness();
  send.mockReturnValueOnce(false).mockReturnValueOnce(true);
  const notice = make();
  const broken = task('broken', 'broken:1');
  notice.online();
  notice.update(activity([broken]), allowed);
  expect(send).toHaveBeenCalledTimes(1);

  notice.update(activity([broken]), allowed);
  expect(send).toHaveBeenCalledTimes(2);

  const nextBoot = make();
  nextBoot.online();
  nextBoot.update(activity([broken]), allowed);
  expect(send).toHaveBeenCalledTimes(2);
});

it('retains a pending notice when persisting fails after send, retries save on recovery, and still retires it', () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000);
  const send = vi.fn((_id: string, _tasks: readonly StartupInterruptedTask[]) => true);
  const retire = vi.fn();
  let stored: ReturnType<NonNullable<Parameters<typeof createStartupInterruptedNotice>[2]>> = [];
  let failSave = true;
  const make = () =>
    createStartupInterruptedNotice(
      send,
      vi.fn(),
      () => stored,
      next => {
        if (failSave) throw new Error('disk write failed');
        stored = next;
      },
      retire,
    );
  const broken = task('broken-save', 'broken-save:1');
  const firstBoot = make();
  firstBoot.online();
  expect(() => firstBoot.update(activity([broken]), allowed)).toThrow('disk write failed');
  expect(send).toHaveBeenCalledTimes(1);
  const sentId = send.mock.calls[0][0];
  expect(stored).toEqual([]);

  failSave = false;
  firstBoot.update(activity([broken]), allowed);
  expect(send).toHaveBeenCalledTimes(1);
  expect(stored).toEqual([{ id: sentId, interruptions: [JSON.stringify(['broken-save', 1])] }]);
  expect(retire).not.toHaveBeenCalled();

  const restarted = make();
  restarted.online();
  restarted.update(activity([broken]), allowed);
  expect(send).toHaveBeenCalledTimes(1);
  restarted.update(activity([]), allowed);
  expect(retire).toHaveBeenCalledExactlyOnceWith(sentId);

  const send2 = vi.fn((_id: string, _tasks: readonly StartupInterruptedTask[]) => true);
  const retire2 = vi.fn();
  let stored2: ReturnType<NonNullable<Parameters<typeof createStartupInterruptedNotice>[2]>> = [];
  let failSave2 = true;
  const directRetire = createStartupInterruptedNotice(
    send2,
    vi.fn(),
    () => stored2,
    next => {
      if (failSave2) throw new Error('disk write failed');
      stored2 = next;
    },
    retire2,
  );
  const broken2 = task('broken-save-2', 'broken-save-2:1');
  directRetire.online();
  expect(() => directRetire.update(activity([broken2]), allowed)).toThrow('disk write failed');
  const sentId2 = send2.mock.calls[0][0];

  expect(() => directRetire.update(activity([]), allowed)).toThrow('disk write failed');
  expect(retire2).toHaveBeenCalledExactlyOnceWith(sentId2);

  failSave2 = false;
  directRetire.update(activity([]), allowed);
  expect(retire2).toHaveBeenCalledTimes(1);
  expect(stored2).toEqual([{ id: sentId2, interruptions: [JSON.stringify(['broken-save-2', 1])], retiredAt: 1_000 }]);
});

it('keeps the boot window open when the persisted notice file is temporarily unreadable and avoids duplicates on recovery', () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000);
  storageFixture.warn.mockClear();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-interrupted-notice-'));
  const filePath = path.join(tmpDir, 'startup-interrupted-notices.json');
  storageFixture.scope = `scope-${tmpDir}`;
  storageFixture.filePath = filePath;
  try {
    const send = vi.fn((_id: string, _tasks: readonly StartupInterruptedTask[]) => true);
    const alreadySent = task('already-sent', 'already-sent:1');
    const fresh = task('fresh', 'fresh:1');

    const firstBoot = createStartupInterruptedNotice(send, vi.fn());
    firstBoot.online('acct');
    firstBoot.update(activity([alreadySent]), allowed, 'acct');
    expect(send).toHaveBeenCalledTimes(1);
    const savedRaw = fs.readFileSync(filePath, 'utf-8');

    fs.writeFileSync(filePath, '{corrupted-json', 'utf-8');

    const secondBoot = createStartupInterruptedNotice(send, vi.fn());
    secondBoot.online('acct');
    secondBoot.update(activity([alreadySent, fresh]), allowed, 'acct');
    secondBoot.update(activity([alreadySent, fresh]), allowed, 'acct');
    expect(send).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(filePath, 'utf-8')).toBe('{corrupted-json');
    expect(storageFixture.warn).toHaveBeenCalledTimes(1);
    expect(storageFixture.warn).toHaveBeenLastCalledWith(
      'startup interrupted notices settings portable read failed',
      expect.objectContaining({ stage: 'parse' }),
    );
    expect(JSON.stringify(storageFixture.warn.mock.calls)).not.toContain(tmpDir);

    fs.writeFileSync(filePath, savedRaw, 'utf-8');
    secondBoot.update(activity([alreadySent]), allowed, 'acct');
    expect(send).toHaveBeenCalledTimes(1);

    const thirdBoot = createStartupInterruptedNotice(send, vi.fn());
    fs.writeFileSync(filePath, '{corrupted-json', 'utf-8');
    thirdBoot.online('acct');
    thirdBoot.update(activity([alreadySent, fresh]), allowed, 'acct');
    expect(send).toHaveBeenCalledTimes(1);
    expect(storageFixture.warn).toHaveBeenCalledTimes(2);

    fs.writeFileSync(filePath, savedRaw, 'utf-8');
    thirdBoot.update(activity([alreadySent, fresh]), allowed, 'acct');
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][1]).toEqual([fresh]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

it('closes the boot window when the dedupe file is unreadable and the ready batch has no eligible tasks', () => {
  const send = vi.fn((_id: string, _tasks: readonly StartupInterruptedTask[]) => true);
  let stored: ReturnType<NonNullable<Parameters<typeof createStartupInterruptedNotice>[2]>> = null;
  const notice = createStartupInterruptedNotice(send, vi.fn(), () => stored, vi.fn(), vi.fn());
  const current = activity([task('suppressed', 'suppressed:1')]);
  notice.online();
  notice.update(current, () => false);
  expect(send).not.toHaveBeenCalled();

  stored = [];
  notice.update(current, allowed);
  expect(send).not.toHaveBeenCalled();
});
