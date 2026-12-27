import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PtyManager, type ExitPayload } from '../ptyManager';
import { createControlledWindowsTerminal } from './fixtures/controlledWindowsTerminal';
import { trackImmediateStop, type ImmediateStopTracker } from './fixtures/trackImmediateStop';

const ID = 'immediate';
const owner = { isDestroyed: () => false, once: () => {} };

function stopRightAfterCreate() {
  const terminal = createControlledWindowsTerminal();
  const exits: ExitPayload['exit'][] = [];
  let stop: ImmediateStopTracker | undefined;
  const manager = new PtyManager<typeof owner>({
    platform: 'win32',
    spawn: (...args) => {
      const pty = terminal.spawn(...args);
      stop = trackImmediateStop(pty);
      return pty;
    },
    sink: { emitData: () => {}, emitExit: (_owner, { exit }) => { exits.push(exit); } },
  });
  manager.create({ id: ID, cwd: tmpdir(), owner, program: { command: 'node.exe', args: [] } });
  manager.stop(ID);
  return { terminal, exits, manager, outcome: () => stop?.outcome(), exitCount: () => stop?.exitCount() };
}

function expectReleasedOnce({ terminal, exits, manager, exitCount }: ReturnType<typeof stopRightAfterCreate>) {
  expect(exits).toHaveLength(1);
  expect(manager.unexitedCount()).toBe(0);
  manager.dispose(ID);
  expect(exits).toHaveLength(1);
  expect(exitCount()).toBe(1);
  expect(terminal.native.kill).toHaveBeenCalledTimes(1);
  expect(terminal.sockets.map((socket) => socket.destroyed)).toEqual([true, true]);
  expect(terminal.workers).toHaveLength(1);
  expect(terminal.workers[0].terminate).toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
}

describe('stopping a Windows terminal right after creating it', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('cancels the start when the output worker needs more than two seconds, even if it becomes ready later', async () => {
    const run = stopRightAfterCreate();
    const { terminal, exits, outcome } = run;

    await vi.advanceTimersByTimeAsync(1999);
    expect(outcome()).toBe('connecting');
    expect(terminal.native.kill).not.toHaveBeenCalled();
    expect(exits).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    expect(exits).toEqual([{ code: null, signal: null }]);
    expect(terminal.innerPid()).toBe(0);
    expect(outcome()).toBe('cancelled');

    terminal.outputWorkerReady();
    terminal.outputConnected();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(terminal.native.connect).not.toHaveBeenCalled();
    expect(outcome()).toBe('cancelled');
    expectReleasedOnce(run);
  });

  it('stops the started process when the output worker is ready in time', async () => {
    const run = stopRightAfterCreate();
    const { terminal, exits, outcome } = run;

    await vi.advanceTimersByTimeAsync(1500);
    terminal.outputWorkerReady();
    terminal.outputConnected();
    expect(terminal.native.connect).toHaveBeenCalledTimes(1);
    expect(terminal.native.kill).toHaveBeenCalledTimes(1);
    expect(outcome()).toBe('running');
    expect(exits).toHaveLength(0);

    terminal.processExited(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(outcome()).toBe('exited');
    expect(exits).toEqual([{ code: 1, signal: null }]);
    expectReleasedOnce(run);
  });

  it('keeps reporting a running process until it exits when the output pipe never connects', async () => {
    const run = stopRightAfterCreate();
    const { terminal, exits, outcome } = run;

    await vi.advanceTimersByTimeAsync(1999);
    terminal.outputWorkerReady();
    await vi.advanceTimersByTimeAsync(1);
    expect(terminal.native.kill).toHaveBeenCalledTimes(1);
    expect(exits).toHaveLength(1);
    expect(outcome()).toBe('running');

    terminal.processExited(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(outcome()).toBe('exited');
    expectReleasedOnce(run);
  });

  it('does not mistake a failed native close for a cancelled start', async () => {
    const run = stopRightAfterCreate();
    run.terminal.native.kill.mockImplementationOnce(() => { throw new Error('native close failed'); });

    await vi.advanceTimersByTimeAsync(10_000);
    expect(run.terminal.innerPid()).toBe(0);
    expect(run.outcome()).toBe('failed');
    expectReleasedOnce(run);
  });

  it('does not mistake a failed output worker for a cancelled start', async () => {
    const run = stopRightAfterCreate();

    run.terminal.outputWorkerFailed();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(run.terminal.native.connect).not.toHaveBeenCalled();
    expect(run.outcome()).toBe('failed');
    expectReleasedOnce(run);
  });
});
