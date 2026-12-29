import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REMOTE_DESKTOP_CHANNEL } from '@cindy/device-link';
import { createLowPriorityReadGate, isLowPriorityRead } from './lowPriorityReadGate';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const flush = async () => { for (let i = 0; i < 8; i += 1) await Promise.resolve(); };

describe('lowPriorityReadGate', () => {
  it('only covers refresh reads, never writes or resource actions', () => {
    expect(isLowPriorityRead('git-context:pr-status')).toBe(true);
    expect(isLowPriorityRead('git-context:pr-refs:list-all')).toBe(true);
    expect(isLowPriorityRead('maker:provider:list', [])).toBe(true);
    expect(isLowPriorityRead('maker:provider:list', [{ liveShareCatalog: true }])).toBe(false);
    expect(isLowPriorityRead('maker:get-capabilities')).toBe(true);
    expect(isLowPriorityRead('local-db:sessions:list')).toBe(false);
    expect(isLowPriorityRead('local-db:messages:view')).toBe(false);
    expect(isLowPriorityRead('maker:remote-resources:list')).toBe(true);
    expect(isLowPriorityRead('maker:schedule:list-sidebar-index-runs')).toBe(true);
    expect(isLowPriorityRead('sidebar-settings:get-project-auto-icon')).toBe(true);
    expect(isLowPriorityRead('sidebar-settings:get-project-icon-image')).toBe(true);
    expect(isLowPriorityRead('maker:bot-delegations:list')).toBe(true);
    expect(isLowPriorityRead('maker:side-chat:list:v1')).toBe(true);
    expect(isLowPriorityRead('maker:goal:get-status')).toBe(true);
    expect(isLowPriorityRead('maker:get-session-agent-switch-intent')).toBe(true);
    expect(isLowPriorityRead('maker:provider-share:received-catalogs')).toBe(true);
    expect(isLowPriorityRead('worktree:restore-status')).toBe(true);
    expect(isLowPriorityRead('maker:remote-resources:invoke')).toBe(false);
    expect(isLowPriorityRead('maker:send')).toBe(false);
  });

  it('gates remote-desktop screens polls without gating active viewer or interactive remote-desktop ops', () => {
    expect(isLowPriorityRead(REMOTE_DESKTOP_CHANNEL, [{ op: 'screens' }])).toBe(true);
    for (const args of [
      [{ op: 'capabilities' }],
      [{ op: 'start' }],
      [{ op: 'stop' }],
      [{ op: 'offer' }],
      [{ op: 'answer' }],
      [{ op: 'ice' }],
      [{ op: 'input' }],
      [{ op: 'heartbeat' }],
      [{ op: 'credential', version: 1, kind: 'status' }],
      [{ op: 'frame' }],
      undefined,
      [],
      [null],
      [['screens']],
      ['screens'],
    ]) {
      expect(isLowPriorityRead(REMOTE_DESKTOP_CHANNEL, args)).toBe(false);
    }
  });

  it('never runs more than the limit, and starts the next read as one settles', async () => {
    const gate = createLowPriorityReadGate(2);
    const tasks = [deferred<number>(), deferred<number>(), deferred<number>()];
    const started = tasks.map(() => vi.fn());
    const results = tasks.map((task, index) => gate.run(null, () => {
      started[index]();
      return task.promise;
    }));
    await flush();
    expect(started.map((fn) => fn.mock.calls.length)).toEqual([1, 1, 0]);
    tasks[0].resolve(0);
    await flush();
    expect(started[2]).toHaveBeenCalledTimes(1);
    tasks[1].resolve(1);
    tasks[2].resolve(2);
    await expect(Promise.all(results)).resolves.toEqual([0, 1, 2]);
  });

  it('joins an identical read that is still queued', async () => {
    const gate = createLowPriorityReadGate(1);
    const blocker = deferred<string>();
    const first = gate.run('blocker', () => blocker.promise);
    const task = vi.fn(async () => 'shared');
    const joined = [gate.run('same', task), gate.run('same', task), gate.run('same', task)];
    blocker.resolve('done');
    await first;
    await expect(Promise.all(joined)).resolves.toEqual(['shared', 'shared', 'shared']);
    expect(task).toHaveBeenCalledTimes(1);
  });

  it('does not share a read already on the wire, so a later refresh sees later data', async () => {
    const gate = createLowPriorityReadGate(2);
    const inFlight = deferred<string>();
    const first = gate.run('same', () => inFlight.promise);
    await flush();
    const later = vi.fn(async () => 'fresh');
    await expect(gate.run('same', later)).resolves.toBe('fresh');
    expect(later).toHaveBeenCalledTimes(1);
    inFlight.resolve('stale');
    await expect(first).resolves.toBe('stale');
  });

  it('never coalesces a read without a key', async () => {
    const gate = createLowPriorityReadGate(1);
    const blocker = deferred<void>();
    const first = gate.run(null, () => blocker.promise);
    const task = vi.fn(async () => 1);
    const others = [gate.run(null, task), gate.run(null, task)];
    blocker.resolve();
    await first;
    await Promise.all(others);
    expect(task).toHaveBeenCalledTimes(2);
  });

  it('rejects every joined caller and keeps draining after a failure', async () => {
    const gate = createLowPriorityReadGate(1);
    const blocker = deferred<void>();
    void gate.run(null, () => blocker.promise);
    const failing = gate.run('a', async () => { throw new Error('boom'); });
    const joined = gate.run('a', async () => 'unused');
    const next = gate.run('b', async () => 'next');
    blocker.resolve();
    await expect(failing).rejects.toThrow('boom');
    await expect(joined).rejects.toThrow('boom');
    await expect(next).resolves.toBe('next');
  });

  it('rejects a read that waited past the deadline without ever starting it', async () => {
    vi.useFakeTimers();
    try {
      const gate = createLowPriorityReadGate(1, 1_000);
      const blocker = deferred<void>();
      void gate.run(null, () => blocker.promise);
      const stale = vi.fn(async () => 'late');
      const waiting = gate.run('stale', stale);
      const caught = expect(waiting).rejects.toMatchObject({ code: 'BACKPRESSURE' });
      await vi.advanceTimersByTimeAsync(1_000);
      await caught;
      blocker.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(stale).not.toHaveBeenCalled();
      await expect(gate.run('stale', async () => 'fresh')).resolves.toBe('fresh');
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses instead of growing without bound', async () => {
    const gate = createLowPriorityReadGate(1);
    const blocker = deferred<void>();
    void gate.run(null, () => blocker.promise);
    const queued = Array.from({ length: 256 }, () => gate.run(null, async () => undefined));
    await flush();
    await expect(gate.run(null, async () => undefined)).rejects.toMatchObject({ code: 'BACKPRESSURE' });
    blocker.resolve();
    await Promise.all(queued);
  });
});

it('keeps the downlink clear for the focused read and restores capacity gradually without resetting the hold', async () => {
  vi.useFakeTimers();
  try {
    const gate = createLowPriorityReadGate();
    gate.beginTaskRecovery();
    gate.beginCellularRecovery(() => true);
    const held = deferred<void>();
    const start = vi.fn(() => held.promise);
    const work = Array.from({ length: 4 }, () => gate.run(null, start));
    const release = gate.captureLatestRead()!;
    await vi.advanceTimersByTimeAsync(8_000);
    gate.beginCellularRecovery(() => true);
    expect(start).not.toHaveBeenCalled();
    release();
    await vi.advanceTimersByTimeAsync(249);
    expect(start).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(start).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(250);
    expect(start).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(500);
    expect(start).toHaveBeenCalledTimes(4);
    held.resolve();
    await Promise.all(work);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it('bounds a stalled recovery, ignores previous receipts and does not strand reads after leaving a task', async () => {
  vi.useFakeTimers();
  try {
    const gate = createLowPriorityReadGate();
    gate.beginCellularRecovery(() => true);
    const stale = gate.captureLatestRead()!;
    const read = vi.fn(async () => 1);
    const first = gate.run('a', read);
    await vi.advanceTimersByTimeAsync(12_000);
    gate.beginCellularRecovery(() => true);
    await vi.advanceTimersByTimeAsync(1_499);
    expect(read).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(first).resolves.toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    let focused = true;
    gate.beginCellularRecovery(() => focused);
    const second = gate.run('b', read);
    stale();
    await vi.advanceTimersByTimeAsync(2_100);
    expect(read).toHaveBeenCalledTimes(1);
    focused = false;
    await vi.advanceTimersByTimeAsync(900);
    await expect(second).resolves.toBe(1);
    gate.dispose();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it('releases a list-only recovery quickly and cancels held reads on account change', async () => {
  vi.useFakeTimers();
  try {
    const gate = createLowPriorityReadGate();
    gate.beginCellularRecovery(() => false);
    const task = vi.fn(async () => 1);
    const work = gate.run('a', task);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(task).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(work).resolves.toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    gate.beginCellularRecovery(() => true);
    const late = gate.captureLatestRead()!;
    const next = gate.run(null, task);
    gate.dispose();
    late();
    await expect(next).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
    expect(task).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it('keeps the first bulk read behind the task on resume and restores all slots at two seconds', async () => {
  vi.useFakeTimers();
  try {
    const gate = createLowPriorityReadGate();
    gate.beginTaskRecovery();
    const slow = deferred<void>();
    const start = vi.fn(() => slow.promise);
    const requests = Array.from({ length: 5 }, () => gate.run(null, start));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(start).not.toHaveBeenCalled();
    gate.beginTaskRecovery();
    await vi.advanceTimersByTimeAsync(999);
    expect(start).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(start).toHaveBeenCalledTimes(4);
    slow.resolve();
    await Promise.all(requests);
    expect(start).toHaveBeenCalledTimes(5);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it('drops queued and not yet dispatched reads when the old client is disposed', async () => {
  vi.useFakeTimers();
  try {
    const gate = createLowPriorityReadGate();
    gate.beginTaskRecovery();
    const start = vi.fn(async () => 'old');
    const results = Promise.allSettled([gate.run(null, start), gate.run('a', start), gate.run('a', start)]);
    gate.dispose();
    gate.dispose();
    expect((await results).map(r => r.status)).toEqual(['rejected', 'rejected', 'rejected']);
    await expect(gate.run(null, start)).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
    expect(vi.getTimerCount()).toBe(0);
    expect(start).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

describe('foreground reads without a network transition', () => {
  const prs = { deviceId: 'pr-host', channel: 'git-context:pr-refs:list-all' };
  const groups = { deviceId: 'group-host', channel: 'maker:remote-resources:list' };
  const catalog = { deviceId: 'catalog-host', channel: 'maker:provider:list' };
  const yes = () => true;
  const no = () => false;

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it.each([0, 450, 1_000])('protects the task at %i ms before multiple large replies can fill the link', async tap => {
    const gate = createLowPriorityReadGate();
    const start = vi.fn(async () => 1);
    if (!tap) gate.noteTaskFocus('host', yes, yes);
    const requests = [gate.run('pr', start, prs)];
    await vi.advanceTimersByTimeAsync(50);
    requests.push(gate.run('groups', start, groups));
    await vi.advanceTimersByTimeAsync(50);
    requests.push(gate.run(null, start, catalog));
    if (tap) {
      await vi.advanceTimersByTimeAsync(tap - 100);
      gate.noteTaskFocus('host', yes, yes);
    }
    await vi.advanceTimersByTimeAsync(11_000);
    expect(start).not.toHaveBeenCalled();
    gate.captureLatestRead()!();
    await vi.advanceTimersByTimeAsync(249);
    expect(start).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await Promise.all(requests)).toEqual([1, 1, 1]);
    gate.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gives a catalog one turn before larger lists, without delaying small polls or waiting forever', async () => {
    const gate = createLowPriorityReadGate();
    const pending = deferred<void>();
    const lists = vi.fn(async () => 1);
    const provider = vi.fn(() => pending.promise);
    const work = [gate.run('pr', lists, prs), gate.run(null, provider, catalog), gate.run(null, lists, groups)];
    await expect(gate.run('poll', async () => 'ok', { deviceId: 'other', channel: 'git-context:pr-status' })).resolves.toBe('ok');
    await vi.advanceTimersByTimeAsync(1_500);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(lists).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(lists).toHaveBeenCalledTimes(2);
    pending.resolve();
    await Promise.all(work);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('protects the receipt after an already running catalog, without extending an explicit queue deadline', async () => {
    const gate = createLowPriorityReadGate();
    const leading = deferred<void>();
    const lists = vi.fn(async () => true);
    const requests = [gate.run('pr', lists, prs), gate.run('catalog', () => leading.promise, catalog), gate.run('group', lists, groups)];
    await vi.advanceTimersByTimeAsync(2_500);
    gate.noteTaskFocus('host', yes, yes);
    await vi.advanceTimersByTimeAsync(11_600);
    leading.resolve();
    const shown = gate.captureLatestRead()!;
    await vi.advanceTimersByTimeAsync(1_250);
    shown();
    await vi.advanceTimersByTimeAsync(249);
    expect(lists).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all(requests);
    expect(lists).toHaveBeenCalledTimes(2);
    gate.dispose();
    const capped = createLowPriorityReadGate(1, 1_000);
    const blocker = deferred<void>();
    const first = capped.run(null, () => blocker.promise);
    const failed = expect(capped.run(null, lists, prs)).rejects.toMatchObject({ code: 'BACKPRESSURE' });
    capped.noteTaskFocus('host', yes, yes);
    await vi.advanceTimersByTimeAsync(1_000);
    await failed;
    blocker.resolve();
    await first;
    expect(lists).toHaveBeenCalledTimes(2);
    capped.dispose();
  });

  it('keeps ownership with the latest page sync across overlapping reads, pushes and a new cellular window', async () => {
    const gate = createLowPriorityReadGate();
    gate.noteTaskFocus('visible', yes, no);
    const early = gate.captureLatestRead()!;
    const stale = gate.beginTaskSync('visible', yes)!;
    const start = vi.fn(async () => 1);
    const list = gate.run(null, start, prs);
    gate.notePeerPush(prs.deviceId);
    await vi.advanceTimersByTimeAsync(1_000);
    gate.notePeerPush(prs.deviceId);
    const sync = gate.beginTaskSync('visible', yes)!;
    gate.noteTaskFocus('visible', yes, no);
    early();
    stale();
    gate.captureLatestRead()?.();
    await vi.advanceTimersByTimeAsync(14_000);
    expect(start).not.toHaveBeenCalled();
    gate.beginCellularRecovery(yes);
    sync.sending();
    gate.beginCellularRecovery(yes);
    sync();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(start).not.toHaveBeenCalled();
    const retry = gate.beginTaskSync('visible', yes)!;
    retry(false);
    retry();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(start).not.toHaveBeenCalled();
    gate.beginTaskSync('visible', yes)!();
    await vi.advanceTimersByTimeAsync(250);
    await expect(list).resolves.toBe(1);
    gate.dispose();
  });

  it('stops holding lists once a page sync ends without a result', async () => {
    const summary = vi.fn();
    const gate = createLowPriorityReadGate(undefined, undefined, Date.now, summary);
    const sync = gate.beginTaskSync('visible', yes)!;
    const start = vi.fn(async () => 1);
    const list = gate.run('pr', start, prs);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(start).not.toHaveBeenCalled();
    sync.failed();
    await vi.advanceTimersByTimeAsync(250);
    await expect(list).resolves.toBe(1);
    expect(summary).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ trigger: 'task-sync', releasedBy: 'idle' }));
    gate.dispose();
  });

  it('keeps holding lists when a page sync ends without a result because it was stale or superseded', async () => {
    const gate = createLowPriorityReadGate();
    const sync = gate.beginTaskSync('visible', yes)!;
    const start = vi.fn(async () => 1);
    const list = gate.run('pr', start, prs);
    sync(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(start).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(36_000);
    await expect(list).resolves.toBe(1);
    gate.dispose();
  });

  it('limits even a late large list to 40 seconds from sync start and accepts the next recovery', async () => {
    const summary = vi.fn();
    const gate = createLowPriorityReadGate(undefined, undefined, Date.now, summary);
    const late = gate.beginTaskSync('visible', yes)!;
    await vi.advanceTimersByTimeAsync(39_700);
    const start = vi.fn(async () => 1);
    const list = gate.run('pr', start, prs);
    await vi.advanceTimersByTimeAsync(299);
    expect(start).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(list).resolves.toBe(1);
    expect(summary).toHaveBeenCalledExactlyOnceWith({ trigger: 'task-sync', heldReads: 1, durationMs: 300, releasedBy: 'deadline' });
    await vi.advanceTimersByTimeAsync(1_000);
    gate.beginCellularRecovery(yes);
    const next = gate.run(null, start, groups);
    late();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(start).toHaveBeenCalledOnce();
    gate.captureLatestRead()!();
    await vi.advanceTimersByTimeAsync(250);
    await expect(next).resolves.toBe(1);
    gate.dispose();
  });

  it('reports each pause once, counts coalesced requests once and excludes small polls allowed during the extension', async () => {
    const summary = vi.fn();
    const gate = createLowPriorityReadGate(undefined, undefined, Date.now, summary);
    let current = true;
    const ready = gate.beginTaskSync('visible', () => current)!;
    const read = vi.fn(async () => 1);
    const lists = [gate.run('pr', read, prs), gate.run('pr', read, prs), gate.run(null, read, groups)];
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(gate.run(null, async () => 'poll')).resolves.toBe('poll');
    current = false;
    ready();
    await vi.advanceTimersByTimeAsync(1_500);
    await Promise.all(lists);
    expect(read).toHaveBeenCalledTimes(2);
    expect(summary).toHaveBeenCalledExactlyOnceWith({ trigger: 'task-sync', heldReads: 2, durationMs: 15_500, releasedBy: 'inactive' });
    gate.beginTaskRecovery();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(summary).toHaveBeenLastCalledWith({ trigger: 'foreground', heldReads: 0, durationMs: 2_000, releasedBy: 'deadline' });
    gate.beginCellularRecovery(yes);
    gate.dispose();
    gate.dispose();
    expect(summary).toHaveBeenCalledTimes(3);
    expect(summary).toHaveBeenLastCalledWith({ trigger: 'cellular', heldReads: 0, durationMs: 0, releasedBy: 'disposed' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps a pending read protected across a focus change and ignores stale, repeated and failed completions', async () => {
    const gate = createLowPriorityReadGate();
    gate.noteTaskFocus('first', yes, no);
    const stale = gate.captureLatestRead()!;
    gate.noteTaskFocus('second', yes, no);
    const failed = gate.captureLatestRead()!;
    const latest = gate.captureLatestRead()!;
    const task = vi.fn(async () => 'fresh');
    const list = gate.run(null, task, prs);
    stale();
    failed(false);
    failed();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(task).not.toHaveBeenCalled();
    latest();
    await vi.advanceTimersByTimeAsync(250);
    await expect(list).resolves.toBe('fresh');
    gate.dispose();
  });

  it('limits the exception to one list from a peer that has kept delivering pushes', async () => {
    const gate = createLowPriorityReadGate();
    gate.noteTaskFocus('visible', yes, yes);
    const list = vi.fn(async () => 'held');
    const live = vi.fn(async () => 'live');
    const work = [gate.run(null, list, groups), gate.run(null, live, prs), gate.run(null, live, prs)];
    gate.notePeerPush(prs.deviceId);
    gate.notePeerPush(prs.deviceId);
    await vi.advanceTimersByTimeAsync(1_000);
    gate.notePeerPush('visible');
    gate.notePeerPush(prs.deviceId);
    await flush();
    expect(live).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(900);
    gate.notePeerPush(prs.deviceId);
    await vi.advanceTimersByTimeAsync(900);
    gate.notePeerPush(prs.deviceId);
    expect(live).toHaveBeenCalledTimes(1);
    expect(list).not.toHaveBeenCalled();
    gate.captureLatestRead()!();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await Promise.all(work)).toEqual(['held', 'live', 'live']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not release a promoted cellular hold from a read captured before reconnection', async () => {
    const gate = createLowPriorityReadGate();
    gate.noteTaskFocus('visible', yes, yes);
    const task = vi.fn(async () => 1);
    const list = gate.run('pr', task, prs);
    const stale = gate.captureLatestRead()!;
    gate.beginCellularRecovery(yes);
    stale();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(task).not.toHaveBeenCalled();
    gate.captureLatestRead()!();
    await vi.advanceTimersByTimeAsync(250);
    await expect(list).resolves.toBe(1);
    gate.dispose();
  });

  it.each([100, 300])('protects a second task opened %i ms after the first receipt while preserving the original deadline', async elapsed => {
    const gate = createLowPriorityReadGate();
    gate.noteTaskFocus('first', yes, yes);
    const pending = deferred<void>();
    const first = gate.run(null, () => pending.promise, prs);
    const task = vi.fn(async () => 1);
    const list = gate.run(null, task, groups);
    gate.captureLatestRead()!();
    await vi.advanceTimersByTimeAsync(elapsed);
    gate.noteTaskFocus('second', yes, yes);
    pending.resolve();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(task).not.toHaveBeenCalled();
    gate.captureLatestRead()!();
    await vi.advanceTimersByTimeAsync(250);
    await expect(list).resolves.toBe(1);
    await first;
    gate.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps a second cellular recovery protected from a read captured before it', async () => {
    const gate = createLowPriorityReadGate();
    gate.noteTaskFocus('visible', yes, yes);
    gate.beginCellularRecovery(yes);
    const task = vi.fn(async () => 1);
    const list = gate.run('pr', task, prs);
    const old = gate.captureLatestRead()!;
    gate.beginCellularRecovery(yes);
    const current = gate.captureLatestRead()!;
    old();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(task).not.toHaveBeenCalled();
    current();
    await vi.advanceTimersByTimeAsync(250);
    await expect(list).resolves.toBe(1);
    gate.dispose();
  });

  it('counts a latest read from capture and binds it to the recovery current when it is sent', async () => {
    const gate = createLowPriorityReadGate();
    gate.noteTaskFocus('visible', yes, no);
    const early = gate.captureLatestRead()!;
    gate.beginCellularRecovery(yes);
    const task = vi.fn(async () => 1);
    const list = gate.run('pr', task, prs);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(task).not.toHaveBeenCalled();
    early.sending();
    early();
    await vi.advanceTimersByTimeAsync(250);
    await expect(list).resolves.toBe(1);
    gate.dispose();
  });

  it('waits for every overlapping latest read before releasing lists', async () => {
    const gate = createLowPriorityReadGate();
    gate.noteTaskFocus('visible', yes, no);
    gate.beginCellularRecovery(yes);
    const first = gate.captureLatestRead()!;
    const second = gate.captureLatestRead()!;
    const task = vi.fn(async () => 1);
    const list = gate.run('pr', task, prs);
    first();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(task).not.toHaveBeenCalled();
    second();
    await vi.advanceTimersByTimeAsync(250);
    await expect(list).resolves.toBe(1);
    gate.dispose();
  });

  it('keeps an in-flight latest read pending when the same task is focused again', async () => {
    const gate = createLowPriorityReadGate();
    gate.noteTaskFocus('visible', yes, no);
    gate.beginCellularRecovery(yes);
    const pending = gate.captureLatestRead()!;
    gate.noteTaskFocus('visible', yes, no);
    const task = vi.fn(async () => 1);
    const list = gate.run('pr', task, prs);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(task).not.toHaveBeenCalled();
    pending();
    await vi.advanceTimersByTimeAsync(250);
    await expect(list).resolves.toBe(1);
    gate.dispose();
  });

  it('does not let a success from before a cellular recovery release it after a failed retry', async () => {
    const gate = createLowPriorityReadGate();
    gate.noteTaskFocus('visible', yes, no);
    const stale = gate.captureLatestRead()!;
    gate.beginCellularRecovery(yes);
    const task = vi.fn(async () => 1);
    const list = gate.run('pr', task, prs);
    stale();
    const retry = gate.captureLatestRead()!;
    retry(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(task).not.toHaveBeenCalled();
    gate.captureLatestRead()!();
    await vi.advanceTimersByTimeAsync(250);
    await expect(list).resolves.toBe(1);
    gate.dispose();
  });

  it('keeps an explicit cellular recovery protected from incidental traffic and a previous read', async () => {
    const gate = createLowPriorityReadGate();
    gate.noteTaskFocus('visible', yes, yes);
    const stale = gate.captureLatestRead()!;
    gate.beginCellularRecovery(yes);
    const task = vi.fn(async () => 1);
    const list = gate.run('pr', task, prs);
    stale();
    gate.notePeerPush(prs.deviceId);
    await vi.advanceTimersByTimeAsync(1_000);
    gate.notePeerPush(prs.deviceId);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(task).not.toHaveBeenCalled();
    gate.captureLatestRead()!();
    await vi.advanceTimersByTimeAsync(250);
    await expect(list).resolves.toBe(1);
    gate.dispose();
  });

  it('releases a cached screen with no pending open or read and never delays a lone catalog', async () => {
    const gate = createLowPriorityReadGate();
    await expect(gate.run(null, async () => 1, catalog)).resolves.toBe(1);
    gate.noteTaskFocus('visible', yes, no);
    const task = vi.fn(async () => 2);
    const list = gate.run('pr', task, prs);
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(list).resolves.toBe(2);
    gate.dispose();
  });

  it.each(['open', 'read'] as const)('protects a genuinely pending %s beyond the initial window while small polls continue', async phase => {
    const gate = createLowPriorityReadGate();
    let opening = phase === 'open';
    gate.noteTaskFocus('visible', yes, () => opening);
    const list = vi.fn(async () => true);
    const work = [gate.run('pr', list, prs), gate.run('groups', list, groups)];
    let finish = opening ? undefined : gate.captureLatestRead();
    await vi.advanceTimersByTimeAsync(18_000);
    expect(list).not.toHaveBeenCalled();
    const poll = gate.run(null, async () => 'ok', { deviceId: 'other', channel: 'git-context:pr-status' });
    await expect(poll).resolves.toBe('ok');
    if (opening) {
      opening = false;
      finish = gate.captureLatestRead();
    }
    const other = gate.run(null, list, catalog);
    await vi.advanceTimersByTimeAsync(1_250);
    expect(list).not.toHaveBeenCalled();
    finish!();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await Promise.all([...work, other])).toEqual([true, true, true]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds the long hold even if focus churns or the controller never settles', async () => {
    const gate = createLowPriorityReadGate();
    gate.noteTaskFocus('visible', yes, yes);
    const list = vi.fn(async () => true);
    const work = gate.run('pr', list, prs);
    await vi.advanceTimersByTimeAsync(22_000);
    gate.noteTaskFocus('new', yes, yes);
    await vi.advanceTimersByTimeAsync(17_999);
    expect(list).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(work).resolves.toBe(true);
    gate.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the next handshake ahead of lists through a short retry gap without extending the ceiling', async () => {
    const gate = createLowPriorityReadGate();
    let opening = true;
    gate.noteTaskFocus('visible', yes, () => opening);
    const task = vi.fn(async () => 1);
    const work = gate.run('pr', task, prs);
    await vi.advanceTimersByTimeAsync(30_400);
    opening = false;
    await vi.advanceTimersByTimeAsync(250);
    opening = true;
    await vi.advanceTimersByTimeAsync(3_350);
    opening = false;
    const finish = gate.captureLatestRead()!;
    await vi.advanceTimersByTimeAsync(1_250);
    expect(task).not.toHaveBeenCalled();
    finish();
    await vi.advanceTimersByTimeAsync(250);
    await expect(work).resolves.toBe(1);
    gate.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('releases the next list on screen exit during an extended wait and clears the timers on disposal', async () => {
    const gate = createLowPriorityReadGate();
    let current = true;
    gate.noteTaskFocus('visible', () => current, yes);
    const read = gate.run('pr', async () => 1, prs);
    await vi.advanceTimersByTimeAsync(18_000);
    current = false;
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(read).resolves.toBe(1);
    gate.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps later large lists pending when the user arrives midway through a paced refresh', async () => {
    const gate = createLowPriorityReadGate();
    const catalogReply = deferred<void>();
    const groupsReply = deferred<void>();
    const group = vi.fn(() => groupsReply.promise);
    const pull = vi.fn(async () => 1);
    const work = [gate.run('pr', pull, prs), gate.run('catalog', () => catalogReply.promise, catalog), gate.run('groups', group, groups)];
    await vi.advanceTimersByTimeAsync(3_500);
    catalogReply.resolve();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(group).toHaveBeenCalledOnce();
    expect(pull).not.toHaveBeenCalled();
    gate.noteTaskFocus('visible', yes, yes);
    groupsReply.resolve();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(pull).not.toHaveBeenCalled();
    gate.captureLatestRead()!();
    await vi.advanceTimersByTimeAsync(1_000);
    await Promise.all(work);
    expect(pull).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([0, 150, 1_505])('drops all queued callers when the owner changes at %i ms', async at => {
    const gate = createLowPriorityReadGate();
    const list = vi.fn(async () => true);
    const pending = deferred<void>();
    const work = Promise.allSettled([gate.run('pr', list, prs), gate.run('pr', list, prs), gate.run(null, () => pending.promise, catalog)]);
    await vi.advanceTimersByTimeAsync(at);
    gate.dispose();
    pending.resolve();
    const results = await work;
    expect(results.slice(0, 2).map(x => x.status)).toEqual(['rejected', 'rejected']);
    expect(list).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gates subscription-accounts read, agent:status, list-plugin-engines and model-catalog reads while leaving mutations ungated', () => {
    expect(isLowPriorityRead('maker:subscription-accounts', [{ action: 'read', providerId: 'openai' }])).toBe(true);
    expect(isLowPriorityRead('maker:subscription-accounts', [{ action: 'switch', providerId: 'openai' }])).toBe(false);
    expect(isLowPriorityRead('maker:subscription-accounts', [{ action: 'discover-logins', providerId: 'openai' }])).toBe(false);
    expect(isLowPriorityRead('maker:subscription-accounts', [])).toBe(false);
    expect(isLowPriorityRead('maker:agent:status', [])).toBe(true);
    expect(isLowPriorityRead('maker:list-plugin-engines', [])).toBe(true);
    expect(isLowPriorityRead('maker:model-catalog:read', [{ op: 'locations' }])).toBe(true);
    expect(isLowPriorityRead('maker:model-catalog:read', [{ op: 'read', agentDeviceId: 'host', channel: 'maker:list-plugin-engines', args: [] }])).toBe(true);
    expect(isLowPriorityRead('maker:model-catalog:read', [{ op: 'retry-share-directory', agentDeviceId: 'share:a' }])).toBe(false);
    expect(isLowPriorityRead('maker:model-catalog:read', [{ op: 'read', agentDeviceId: 'host', channel: 'maker:provider:list', args: [{ liveShareCatalog: true }] }])).toBe(false);
  });

  it('strictly holds all four slow metadata reads behind same-device task first paint during recovery and opening', async () => {
    const gate = createLowPriorityReadGate();
    const sync = gate.beginTaskSync('mac-host', yes)!;
    const started: string[] = [];
    const slowReads = [
      gate.run('sub', async () => { started.push('subscription-accounts'); return 1; }, { deviceId: 'mac-host', channel: 'maker:subscription-accounts' }),
      gate.run('status', async () => { started.push('agent:status'); return 2; }, { deviceId: 'mac-host', channel: 'maker:agent:status' }),
      gate.run('engines', async () => { started.push('list-plugin-engines'); return 3; }, { deviceId: 'mac-host', channel: 'maker:list-plugin-engines' }),
      gate.run('catalog', async () => { started.push('model-catalog:read'); return 4; }, { deviceId: 'mac-host', channel: 'maker:model-catalog:read' }),
    ];

    await vi.advanceTimersByTimeAsync(10_000);
    expect(started).toEqual([]);

    sync();
    await vi.advanceTimersByTimeAsync(249);
    expect(started).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(Promise.all(slowReads)).resolves.toEqual([1, 2, 3, 4]);
    expect(started).toHaveLength(4);
    gate.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
});
