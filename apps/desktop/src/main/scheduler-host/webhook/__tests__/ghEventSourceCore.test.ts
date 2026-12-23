import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { spawn } from 'node:child_process';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createGhEventSource } from '../ghEventSourceCore';

const URL = 'https://github.com/acme/app/pull/1';

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: string | null = null;
  kill = vi.fn(() => true);
  finish(code: number | null) {
    this.exitCode = code;
    this.emit('exit', code);
    this.emit('close', code);
  }
}

function setup(binary = vi.fn(async () => '/managed/gh')) {
  const children: FakeChild[] = [];
  const spawned = vi.fn<(...args: unknown[]) => FakeChild>(() => {
    const child = new FakeChild();
    children.push(child);
    return child;
  });
  const warn = vi.fn();
  const onSignal = vi.fn();
  const source = createGhEventSource({
    binary, env: () => ({ HOME: '/home' }), logger: { warn }, spawn: spawned as unknown as typeof spawn,
  });
  const stop = source(URL, onSignal);
  return { children, spawned, warn, onSignal, stop, binary };
}

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const event = (type: string) => `${JSON.stringify({ type: `com.github.pull_request.${type}.v1`, data: {} })}\n`;

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] }); });
afterEach(() => { vi.useRealTimers(); });

it('listens with the managed binary and maps attach and event lines to signals', async () => {
  const { children, spawned, onSignal } = setup();
  await tick();
  const [binary, args, options] = spawned.mock.calls[0]! as [string, string[], { env: unknown }];
  expect(binary).toBe('/managed/gh');
  expect(args).toEqual(expect.arrayContaining(['listen', '--follow', '--timeout', '--resource', URL]));
  expect(args.at(-1)!.split(',')).toHaveLength(6);
  expect(options.env).toEqual({ HOME: '/home' });

  const child = children[0]!;
  child.stderr.write('Listening for events.\nChanges made before this point are not reported.\n');
  await vi.waitFor(() => expect(onSignal).toHaveBeenCalledTimes(1));
  const review = event('review.submitted');
  child.stdout.write(review.slice(0, 20));
  child.stdout.write(`${review.slice(20)}not json\nnull\n${event('unknown')}${event('state.changed')}${event('head.changed')}`);
  await vi.waitFor(() => expect(onSignal).toHaveBeenCalledTimes(4));
  expect(onSignal.mock.calls.map(([signal]) => signal)).toEqual(['attached', 'review', 'state', 'activity']);
});

it('backs off on repeated failures, then retries hourly, warning once', async () => {
  const { children, spawned, warn } = setup();
  await tick();
  for (const delay of [5_000, 30_000, 120_000, 3_600_000, 3_600_000]) {
    const count = spawned.mock.calls.length;
    children.at(-1)!.finish(1);
    await tick(delay - 1);
    expect(spawned).toHaveBeenCalledTimes(count);
    await tick(1);
    expect(spawned).toHaveBeenCalledTimes(count + 1);
  }
  expect(warn).toHaveBeenCalledOnce();
});

it('renews at once when the bounded run ends normally', async () => {
  const { children, spawned, warn } = setup();
  await tick();
  children[0]!.finish(8);
  await tick(1_000);
  expect(spawned).toHaveBeenCalledTimes(2);
  expect(warn).not.toHaveBeenCalled();
});

it('starts the backoff over only after a listener stayed attached', async () => {
  const { children, spawned, onSignal } = setup();
  await tick();
  children[0]!.finish(1);
  await tick(5_000);
  children[1]!.stderr.write('Listening for events.\n');
  await vi.waitFor(() => expect(onSignal).toHaveBeenCalledTimes(1));
  children[1]!.finish(1);
  await tick(5_000);
  expect(spawned).toHaveBeenCalledTimes(2);
  await tick(25_000);
  expect(spawned).toHaveBeenCalledTimes(3);
  children[2]!.stderr.write('Listening for events.\n');
  await vi.waitFor(() => expect(onSignal).toHaveBeenCalledTimes(2));
  await tick(60_000);
  children[2]!.finish(1);
  await tick(5_000);
  expect(spawned).toHaveBeenCalledTimes(4);
});

it('treats a failed download or spawn as a retryable failure', async () => {
  const binary = vi.fn(async () => '/managed/gh');
  binary.mockRejectedValueOnce(new Error('offline'));
  const { children, spawned } = setup(binary);
  await tick();
  expect(spawned).not.toHaveBeenCalled();
  await tick(5_000);
  children[0]!.emit('error', new Error('EACCES'));
  children[0]!.emit('close', -13);
  await tick(30_000);
  expect(spawned).toHaveBeenCalledTimes(2);
});

it('repeats the stop signal until gh exits and never restarts or kills it hard', async () => {
  const { children, spawned, onSignal, stop } = setup();
  await tick();
  const child = children[0]!;
  stop();
  await tick(5_000);
  expect(child.kill.mock.calls).toEqual([['SIGTERM'], ['SIGTERM']]);
  child.stdout.write(event('head.changed'));
  child.finish(null);
  await tick(3_600_000);
  expect(child.kill).toHaveBeenCalledTimes(2);
  expect(spawned).toHaveBeenCalledOnce();
  expect(onSignal).not.toHaveBeenCalled();
});

it('does not start gh when stopped while the binary is still being prepared', async () => {
  let ready!: (binary: string) => void;
  const { spawned, stop } = setup(vi.fn(() => new Promise<string>((resolve) => { ready = resolve; })));
  stop();
  ready('/managed/gh');
  await tick(5_000);
  expect(spawned).not.toHaveBeenCalled();
});
