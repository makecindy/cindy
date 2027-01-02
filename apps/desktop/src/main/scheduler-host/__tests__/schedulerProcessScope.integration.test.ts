import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { expect, it } from 'vitest';
import { observeProcess, SchedulerProcessScope, assertSchedulerProcessScopeOpen } from '../proc-util';

it('shuts down only the children owned by the scheduler scope', async () => {
  const first = new SchedulerProcessScope();
  const second = new SchedulerProcessScope();
  async function start(scope: SchedulerProcessScope) {
    return scope.run(async () => {
      assertSchedulerProcessScopeOpen();
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        detached: process.platform !== 'win32', stdio: 'ignore', windowsHide: true,
      });
      const observed = observeProcess(child, 1000);
      await once(child, 'spawn');
      return { child, observed };
    });
  }
  try {
    const a = await start(first);
    const b = await start(second);
    await first.shutdown(5000);
    expect(await a.observed.physicalCompletion).toMatchObject({ kind: 'exit' });
    expect(first.hasChildren).toBe(false);
    expect(second.hasChildren).toBe(true);
    expect(b.child.exitCode).toBeNull();
    expect(() => first.run(assertSchedulerProcessScopeOpen)).toThrow('scope is closed');
    await second.shutdown(5000);
    expect(await b.observed.physicalCompletion).toMatchObject({ kind: 'exit' });
  } finally {
    await Promise.all([first.shutdown(5000), second.shutdown(5000)]);
  }
}, 15000);
