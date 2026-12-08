import { EventEmitter } from 'node:events';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import { probeBiometry } from '../biometryProbe';

afterEach(() => vi.useRealTimers());

function fixture() {
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: { resume() {} },
    kill: vi.fn(),
  });
  const runtime = { spawn: () => child as unknown as ChildProcessWithoutNullStreams };
  return { child, runtime, binary: '/helper' };
}

it('reads the word the helper prints for this Mac', async () => {
  const f = fixture();
  const probing = probeBiometry(f.binary, f.runtime);
  f.child.stdout.emit('data', Buffer.from('touchid\n'));
  await expect(probing).resolves.toBe('touchid');
  expect(f.child.kill).toHaveBeenCalledOnce();
});

it('gives up at once when an older helper greets instead of answering', async () => {
  vi.useFakeTimers();
  const f = fixture();
  const probing = probeBiometry(f.binary, f.runtime);
  f.child.stdout.emit('data', Buffer.from('ready\n'));
  await expect(probing).resolves.toBeUndefined();
  expect(f.child.kill).toHaveBeenCalledWith('SIGKILL');
});

it('reports an empty answer when the helper never says anything', async () => {
  vi.useFakeTimers();
  const f = fixture();
  const probing = probeBiometry(f.binary, f.runtime);
  await vi.advanceTimersByTimeAsync(5000);
  await expect(probing).resolves.toBeUndefined();
  expect(f.child.kill).toHaveBeenCalledOnce();
});
