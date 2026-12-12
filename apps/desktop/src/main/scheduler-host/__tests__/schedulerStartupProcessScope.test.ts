import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { expect, it, vi } from 'vitest';
import { createSchedulerHost, type SchedulerHostRuntime, type SchedulerHostStartDeps } from '../index';
import { ownProcess } from '../proc-util';

const startup = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock('../scheduler-startup-lifecycle', () => ({ runSchedulerStartup: startup.run }));

it('clears the published scheduler when startup notification fails and permits a fresh retry', async () => {
  const onStarted = vi.fn().mockImplementationOnce(() => { throw new Error('notification failed'); });
  const runtime = {
    createStorage: () => ({}),
    createRunners: () => ({
      notifier: { notify: async () => {} },
      promptRunner: { attachScheduler: () => {}, validateModelSelection: async () => {}, fire: async () => ({ sessionId: '' }) },
      scriptRunner: { attachScheduler: () => {}, fire: async () => ({ sessionId: '' }) },
    }),
    isPassive: () => true, dialogueWorkspaceRoots: () => [], onStarted,
    runInBackground: <T>(work: () => T) => work(), projectAutomations: false,
    beforeReset: async () => {},
  } as unknown as SchedulerHostRuntime<SchedulerHostStartDeps>;
  const host = createSchedulerHost(runtime);
  const deps = { getDb: () => ({}), maker: {}, logger: {} } as unknown as SchedulerHostStartDeps;
  startup.run.mockImplementation(async (_generation, _getGeneration, hooks) => hooks.create());
  try {
    await expect(host.startScheduler(deps)).rejects.toThrow('notification failed');
    expect(host.getSchedulerIfInitialized()).toBeNull();
    await expect(host.startScheduler(deps)).resolves.toBeDefined();
    expect(onStarted).toHaveBeenCalledTimes(2);
    await host.resetScheduler();
  } finally {
    startup.run.mockReset();
  }
});

it('retains an unconfirmed scope from a failed startup until reset can release it', async () => {
  vi.useFakeTimers();
  const child = Object.assign(new EventEmitter(), { pid: 123 });
  let empty = false;
  const terminate = vi.fn();
  const runtime = {
    createStorage: () => ({}),
    createRunners: () => ({
      notifier: { notify: async () => {} },
      promptRunner: {
        attachScheduler: () => {}, validateModelSelection: async () => {},
        fire: async () => {
          ownProcess({ child: child as unknown as ChildProcess, scopeEmpty: () => empty, terminate });
          child.emit('exit', 0, null);
          return { sessionId: '' };
        },
      },
      scriptRunner: { attachScheduler: () => {}, fire: async () => ({ sessionId: '' }) },
    }),
    isPassive: () => true, dialogueWorkspaceRoots: () => [], onStarted: () => {},
    runInBackground: <T>(work: () => T) => work(), projectAutomations: false,
    beforeReset: async () => {},
  } as unknown as SchedulerHostRuntime<SchedulerHostStartDeps>;
  const host = createSchedulerHost(runtime);
  const deps = { getDb: () => ({}), maker: {}, logger: {} } as unknown as SchedulerHostStartDeps;
  startup.run.mockImplementationOnce(async (_generation, _getGeneration, hooks) => {
    const scheduler = hooks.create();
    await scheduler.runner.fire({ id: 'schedule' }, {
      runId: 'run', firedAt: 1, signal: new AbortController().signal,
    });
    throw new Error('startup failed');
  }).mockImplementationOnce(async (_generation, _getGeneration, hooks) => hooks.create());
  try {
    const first = host.startScheduler(deps);
    const rejected = expect(first).rejects.toThrow('startup failed');
    await vi.advanceTimersByTimeAsync(2000);
    await rejected;
    await expect(host.startScheduler(deps)).rejects.toThrow('release was not confirmed');
    const reset = host.resetScheduler();
    empty = true;
    await vi.advanceTimersByTimeAsync(100);
    await reset;
    await expect(host.startScheduler(deps)).resolves.toBeDefined();
    expect(terminate).toHaveBeenCalled();
    await host.resetScheduler();
  } finally {
    child.emit('close', 0, null);
    vi.useRealTimers();
    startup.run.mockReset();
  }
});
