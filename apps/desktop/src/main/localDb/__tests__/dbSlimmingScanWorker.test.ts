import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createDbSlimmingScanner, DB_SLIMMING_SCAN_TIMEOUT_MS } from '../dbSlimmingScanWorker';
import { DB_SLIMMING_WORKER_READY_TIMEOUT_MS, DB_SLIMMING_WORKER_TERMINATION_TIMEOUT_MS } from '../dbSlimmingWorkerClient';

vi.mock('electron', () => ({ utilityProcess: { fork: vi.fn() } }));

class ScanProcess extends EventEmitter {
  kill = vi.fn(() => true);
  postMessage = vi.fn();
}

const input = { dbFilePath: 'owner.db', archivedBeforeMs: 1234, includeActiveTasks: false };
const counts = {
  activeTaskCount: 0, deletedTaskCount: 1, archivedTaskCount: 2,
  messageCount: 3, estimatedMessageBytes: 32,
};

function startScan() {
  const controller = new AbortController();
  const reader = { dbPath: input.dbFilePath, signal: controller.signal, reportCorruption: vi.fn() };
  const child = new ScanProcess();
  const fork = vi.fn(() => child);
  const scan = createDbSlimmingScanner(fork);
  const run = () => scan(input, reader);
  const result = run();
  return { child, fork, run, result, controller, reader };
}

describe('database scan process', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('keeps the slot until exit, even after receiving a valid preview', async () => {
    const { child, fork, run, result } = startScan();
    expect(child.postMessage).not.toHaveBeenCalled();
    child.emit('message', { type: 'ready' });
    expect(child.postMessage).toHaveBeenCalledWith({ type: 'scan', input });
    child.emit('message', { type: 'scan-result', counts });
    expect(child.kill).toHaveBeenCalledOnce();
    await expect(run()).rejects.toMatchObject({ code: 'DB_SCAN_BUSY' });
    expect(fork).toHaveBeenCalledOnce();
    child.emit('exit', 0);
    await expect(result).resolves.toEqual(counts);
  });

  it.each(['starting', 'running'])('rejects late results and holds admission until actual exit after timeout while %s', async phase => {
    vi.useFakeTimers();
    const { child, fork, run, result } = startScan();
    if (phase === 'running') child.emit('message', { type: 'ready' });
    const failure = expect(result).rejects.toMatchObject({ code: 'DB_SCAN_TIMEOUT' });
    await vi.advanceTimersByTimeAsync(phase === 'starting' ? DB_SLIMMING_WORKER_READY_TIMEOUT_MS : DB_SLIMMING_SCAN_TIMEOUT_MS);
    expect(child.kill).toHaveBeenCalledOnce();
    child.emit('message', { type: 'scan-result', counts });
    await vi.advanceTimersByTimeAsync(DB_SLIMMING_WORKER_TERMINATION_TIMEOUT_MS);
    await failure;
    await expect(run()).rejects.toMatchObject({ code: 'DB_SCAN_BUSY' });
    child.emit('exit', 1);
    const next = new ScanProcess();
    fork.mockReturnValueOnce(next);
    const retry = run();
    next.emit('message', { type: 'ready' });
    next.emit('message', { type: 'scan-result', counts });
    next.emit('exit', 0);
    await expect(retry).resolves.toEqual(counts);
  });

  it.each([
    ['SQLITE_CORRUPT_INDEX', 'DB_SCAN_CORRUPT'],
    ['SQLITE_LOCKED', 'DB_SCAN_BUSY'],
    ['SQLITE_BUSY_SNAPSHOT', 'DB_SCAN_BUSY'],
    ['SQLITE_IOERR', 'DB_SCAN_READ_FAILED'],
  ])('translates %s without passing native diagnostics to the renderer', async (code, expected) => {
    const { child, result, reader } = startScan();
    child.emit('message', { type: 'ready' });
    child.emit('message', { type: 'scan-error', code, message: 'private details' });
    expect(reader.reportCorruption).toHaveBeenCalledTimes(expected === 'DB_SCAN_CORRUPT' ? 1 : 0);
    child.emit('exit', 0);
    await expect(result).rejects.toMatchObject({ code: expected, message: expect.not.stringContaining('private details') });
  });

  it('stops the old reader when its client is disposed', async () => {
    const { child, result, controller } = startScan();
    controller.abort();
    child.emit('message', { type: 'ready' });
    expect(child.postMessage).not.toHaveBeenCalled();
    expect(child.kill).toHaveBeenCalledOnce();
    child.emit('exit', 1);
    await expect(result).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  });

  it('rejects a malformed count or an unexpected exit without issuing a preview', async () => {
    const first = startScan();
    first.child.emit('message', { type: 'ready' });
    first.child.emit('message', { type: 'scan-result', counts: { ...counts, messageCount: -1 } });
    first.child.emit('exit', 0);
    await expect(first.result).rejects.toMatchObject({ code: 'DB_SCAN_WORKER_FAILED' });
    const second = startScan();
    second.child.emit('exit', 1);
    await expect(second.result).rejects.toMatchObject({ code: 'DB_SCAN_WORKER_FAILED' });
  });
});
