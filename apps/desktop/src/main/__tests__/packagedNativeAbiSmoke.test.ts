import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const execute = vi.hoisted(() => vi.fn());
vi.mock('electron', () => ({ app: {} }));
vi.mock('../scheduler-host/pre-run-hook.desktop.js', () => ({}));
vi.mock('../scheduler-host/pre-run-hook.js', () => ({ executePreRunHook: execute }));
vi.mock('../localDb/nativeAbiProbe', () => ({}));
vi.mock('../localDb/sqliteVecLoader', () => ({}));

import { runPackagedPosixHookSmoke } from '../packagedNativeAbiSmoke';

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  execute.mockReset();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-smoke-test-'));
  dirs.push(dir);
  execute.mockImplementation(async (input: { signal: AbortSignal }) => {
    const cancel = execute.mock.calls.length === 2;
    fs.writeFileSync(path.join(dir, `descendant-${cancel ? 'cancel' : 'success'}.pid`), cancel ? '12346' : '12345');
    if (cancel) {
      await new Promise<void>(resolve => input.signal.addEventListener('abort', () => resolve(), { once: true }));
      return { status: 'aborted', decision: 'block', aborted: true, timedOut: false };
    }
    return { status: 'passed', decision: 'run', exitCode: 0, stdout: 'packaged-hook-ok\n' };
  });
  return dir;
}

it('requires successful and aborted hooks with reaped descendants', async () => {
  const dir = setup();
  const kill = vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });
  await runPackagedPosixHookSmoke(dir);
  expect(kill).toHaveBeenCalledWith(12345, 0);
  expect(kill).toHaveBeenCalledWith(12346, 0);
  expect(execute.mock.calls[0][0].command).toBe(`cindy-node-script "${path.join(dir, 'hook-success.cjs')}"`);
  expect(execute.mock.calls[1][0].command).toBe(`cindy-node-script "${path.join(dir, 'hook-cancel.cjs')}"`);
  expect(execute.mock.calls[1][0].signal.aborted).toBe(true);
});

it('rejects a failed hook', async () => {
  const dir = setup();
  execute.mockResolvedValue({ status: 'failed', error: 'handshake failed' });
  await expect(runPackagedPosixHookSmoke(dir)).rejects.toThrow('handshake failed');
});

it.each([12345, 12346])('rejects surviving descendant %i', async (survivor) => {
  const dir = setup();
  vi.spyOn(process, 'kill').mockImplementation((pid) => {
    if (pid === survivor) return true;
    throw Object.assign(new Error('gone'), { code: 'ESRCH' });
  });
  await expect(runPackagedPosixHookSmoke(dir)).rejects.toThrow('Hook descendant still exists');
});

it('rejects cleanup errors on cancellation', async () => {
  const dir = setup();
  const normal = execute.getMockImplementation()!;
  execute.mockImplementation(async input => {
    const result = await normal(input);
    return result.status === 'aborted' ? { ...result, error: 'cleanup failed' } : result;
  });
  vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });
  await expect(runPackagedPosixHookSmoke(dir)).rejects.toThrow('cleanup failed');
});

it('clears the cancellation timer when execution rejects', async () => {
  const dir = setup();
  const normal = execute.getMockImplementation()!;
  execute.mockImplementation(async input => {
    if (execute.mock.calls.length === 2) throw new Error('execution failed');
    return normal(input);
  });
  const clear = vi.spyOn(globalThis, 'clearInterval');
  vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });
  await expect(runPackagedPosixHookSmoke(dir)).rejects.toThrow('execution failed');
  expect(clear).toHaveBeenCalledWith(expect.anything());
});
