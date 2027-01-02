import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { expect, it, vi } from 'vitest';
import { assertSchedulerProcessScopeOpen, observeProcess, ownProcess, SchedulerProcessScope } from '../proc-util';
import { ScheduleProcessScopes } from '../schedule-process-scopes';

it('reclaims completed runs by schedule while preserving exempt and unrelated runs, including late registration', async () => {
  const root = new SchedulerProcessScope();
  const scopes = new ScheduleProcessScopes(root);
  const start = async (schedule: string, run: string) => scopes.run(schedule, run, async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      detached: process.platform !== 'win32', stdio: 'ignore', windowsHide: true,
    });
    const owner = observeProcess(child, 1000);
    await once(child, 'spawn');
    return { child, owner };
  });
  let triggerLate!: () => void;
  let late!: ReturnType<typeof start>;
  try {
    const a = await start('a', 'finished');
    const exempt = await start('a', 'exempt');
    const other = await start('b', 'other');
    scopes.run('a', 'late', () => {
      late = new Promise<void>(resolve => { triggerLate = resolve; }).then(() => startLate());
    });
    function startLate() {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        detached: process.platform !== 'win32', stdio: 'ignore', windowsHide: true,
      });
      const owner = observeProcess(child, 1000);
      return Promise.resolve({ child, owner });
    }
    await scopes.release('a', new Set(['exempt']));
    expect((await a.owner.physicalCompletion).kind).toBe('exit');
    expect(exempt.child.exitCode).toBeNull();
    expect(other.child.exitCode).toBeNull();
    triggerLate();
    const delayed = await late;
    await delayed.owner.physicalCompletion;
    await scopes.release('a', new Set());
    expect((await exempt.owner.physicalCompletion).kind).toBe('exit');
    expect(other.child.exitCode).toBeNull();
  } finally {
    await scopes.shutdown();
    await root.shutdown(5000);
  }
}, 15000);

it('rejects work in an existing child scope after the parent closes', async () => {
  const root = new SchedulerProcessScope();
  const scopes = new ScheduleProcessScopes(root);
  let resume!: () => void;
  const work = scopes.run('a', 'run', () => new Promise<void>(resolve => { resume = resolve; }).then(() => {
    assertSchedulerProcessScopeOpen();
  }));
  await root.shutdown();
  resume();
  await expect(work).rejects.toThrow('scope is closed');
});

it('retains only scopes with unconfirmed child ownership', async () => {
  const root = new SchedulerProcessScope();
  const scopes = new ScheduleProcessScopes(root);
  const occupied = (scopes as unknown as { occupied: Set<SchedulerProcessScope> }).occupied;
  scopes.run('a', 'empty', () => {});
  expect(occupied.size).toBe(0);
  const child = Object.assign(new EventEmitter(), { pid: 123 });
  scopes.run('a', 'run', () => ownProcess(child as unknown as ChildProcess));
  expect(occupied.size).toBe(1);
  child.emit('exit', 0, null);
  child.emit('close', 0, null);
  await vi.waitFor(() => expect(occupied.size).toBe(0));
});

it('retains unconfirmed ownership for a later release retry', async () => {
  vi.useFakeTimers();
  try {
    const root = new SchedulerProcessScope();
    const scopes = new ScheduleProcessScopes(root);
    const child = Object.assign(new EventEmitter(), { pid: 123 });
    let empty = false;
    const terminate = vi.fn();
    scopes.run('a', 'run', () => ownProcess({ child: child as unknown as ChildProcess, scopeEmpty: () => empty, terminate }));
    child.emit('exit', 0, null);
    const first = scopes.release('a', new Set());
    const rejected = expect(first).rejects.toThrow('release was not confirmed');
    await vi.advanceTimersByTimeAsync(2000);
    await rejected;
    expect(root.hasChildren).toBe(true);
    const retry = scopes.release('a', new Set());
    empty = true;
    await vi.advanceTimersByTimeAsync(100);
    await retry;
    expect(terminate).toHaveBeenCalledTimes(2);
    expect(root.hasChildren).toBe(false);
    child.emit('close', 0, null);
  } finally {
    vi.useRealTimers();
  }
});
