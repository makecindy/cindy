import { AsyncLocalStorage } from 'node:async_hooks';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { PathWatchClient, PROOF_TIMEOUT_MS, START_TIMEOUT_MS, type PathWatchChild } from '../PathWatchClient';
import { isPathWatchLive } from '../../pathWatch';
import type { PathWatchMessage, PathWatchRequest } from '../protocol';

class FakeChild implements PathWatchChild {
  sent: PathWatchRequest[] = [];
  killed = false;
  private message: (message: PathWatchMessage) => void = () => undefined;
  private exit: (code: number) => void = () => undefined;
  postMessage(message: PathWatchRequest) { this.sent.push(message); }
  onMessage(listener: (message: PathWatchMessage) => void) { this.message = listener; }
  onExit(listener: (code: number) => void) { this.exit = listener; }
  kill() { this.killed = true; }
  emit(message: PathWatchMessage) { this.message(message); }
  emitExit(code: number) { this.exit(code); }
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
afterEach(() => { vi.useRealTimers(); });

async function setup() {
  const children: FakeChild[] = [];
  const probes = new Set<string>();
  const assertReadable = vi.fn();
  const log = { info: vi.fn(), warn: vi.fn() };
  const client = new PathWatchClient({
    ready: Promise.resolve(), assertReadable, log,
    createProbeDir: () => { const dir = `probe-${children.length}`; probes.add(dir); return dir; },
    removeProbeDir: dir => { probes.delete(dir); },
    fork: () => { const child = new FakeChild(); children.push(child); return child; },
  });
  await Promise.resolve();
  await Promise.resolve();
  return { client, children, probes, assertReadable, log };
}

it('forwards names unchanged and asks the caller to re-read once its own watch is in place', async () => {
  const { client, children } = await setup();
  const early = vi.fn();
  const late = vi.fn();
  client.watch('/early', { recursive: true }, early);
  expect(children[0]!.sent).toEqual([{ op: 'watch', id: 1, path: '/early', recursive: true }]);
  children[0]!.emit({ type: 'covered', ids: [1] });
  expect(early.mock.calls).toEqual([['rename', null]]);

  client.watch('/late', {}, late);
  expect(late).not.toHaveBeenCalled();
  children[0]!.emit({ type: 'covered', ids: [2] });
  children[0]!.emit({ type: 'events', events: [{ id: 2, event: 'change', name: 'a.json' }] });
  expect(late.mock.calls).toEqual([['rename', null], ['change', 'a.json']]);
  expect(early).toHaveBeenCalledTimes(1);
  children[0]!.emit({ type: 'alive', heartbeat: true, gap: true });
  expect(early).toHaveBeenCalledTimes(2);
  expect(late).toHaveBeenCalledTimes(3);
});

it('throws an unreadable path synchronously and keeps no intent for it', async () => {
  const { client, children, assertReadable } = await setup();
  assertReadable.mockImplementationOnce(() => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); });
  expect(() => client.watch('/missing', {}, vi.fn())).toThrow('missing');
  expect(children).toHaveLength(0);
});

it.each([
  ['silence after working', PROOF_TIMEOUT_MS, (child: FakeChild) => child.emit({ type: 'alive', heartbeat: true, gap: false })],
  ['silence while starting', START_TIMEOUT_MS, () => undefined],
] as const)('replaces the process after %s, re-registers every open watch and has it re-read', async (_name, timeout, before) => {
  const { client, children, probes } = await setup();
  const kept = vi.fn();
  const closed = vi.fn();
  client.watch('/kept', {}, kept);
  client.watch('/closed', {}, closed).close();
  before(children[0]!);
  kept.mockClear();
  await vi.advanceTimersByTimeAsync(timeout - 1);
  expect(children[0]!.killed).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(children[0]!.killed).toBe(true);
  await vi.advanceTimersByTimeAsync(500);
  expect(children).toHaveLength(2);
  expect(children[1]!.sent).toEqual([{ op: 'watch', id: 1, path: '/kept', recursive: false }]);
  expect([...probes]).toEqual(['probe-1']);

  children[0]!.emit({ type: 'events', events: [{ id: 1, event: 'change', name: 'stale' }] });
  children[0]!.emitExit(0);
  expect(kept).not.toHaveBeenCalled();
  children[1]!.emit({ type: 'covered', ids: [1] });
  expect(kept.mock.calls).toEqual([['rename', null]]);
  expect(closed).not.toHaveBeenCalled();
});

it('stays on the same process while proof keeps arriving', async () => {
  const { client, children } = await setup();
  client.watch('/dir', {}, vi.fn());
  children[0]!.emit({ type: 'covered', ids: [1] });
  for (let beat = 0; beat < 5; beat++) {
    await vi.advanceTimersByTimeAsync(PROOF_TIMEOUT_MS - 1);
    children[0]!.emit({ type: 'alive', heartbeat: true, gap: false });
  }
  expect(children).toHaveLength(1);
});

it('keeps callers registered through stream failures and backs off until a process proves healthy', async () => {
  const { client, children } = await setup();
  const error = vi.fn();
  client.watch('/dir', {}, vi.fn()).on('error', error);
  for (const delay of [500, 1_000, 2_000]) {
    const count = children.length;
    children.at(-1)!.emit({ type: 'stream-failed', code: 'EMFILE' });
    children.at(-1)!.emitExit(1);
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(children).toHaveLength(count);
    await vi.advanceTimersByTimeAsync(1);
    expect(children).toHaveLength(count + 1);
  }
  children.at(-1)!.emit({ type: 'alive', heartbeat: true, gap: false });
  children.at(-1)!.emitExit(1);
  await vi.advanceTimersByTimeAsync(500);
  expect(children).toHaveLength(5);
  expect(error).not.toHaveBeenCalled();
});

it('keeps backing off when every new process answers first and then fails to start the stream', async () => {
  const { client, children } = await setup();
  client.watch('/dir', {}, vi.fn());
  for (const delay of [500, 1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) {
    const count = children.length;
    children.at(-1)!.emit({ type: 'alive', heartbeat: false, gap: false });
    children.at(-1)!.emit({ type: 'stream-failed', code: 'EMFILE' });
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(children).toHaveLength(count);
    await vi.advanceTimersByTimeAsync(1);
    expect(children).toHaveLength(count + 1);
  }
});

it('does not count finished requests as proof of health', async () => {
  const { client, children } = await setup();
  client.watch('/dir', {}, vi.fn());
  children[0]!.emit({ type: 'alive', heartbeat: true, gap: false });
  for (let elapsed = 0; elapsed < PROOF_TIMEOUT_MS; elapsed += 15_000) {
    children[0]!.emit({ type: 'covered', ids: [1] });
    await vi.advanceTimersByTimeAsync(15_000);
  }
  expect(children[0]!.killed).toBe(true);
});

it('says a watch is live only while a process covers it, so caches stop trusting it in between', async () => {
  const { client, children } = await setup();
  const watcher = client.watch('/dir', {}, vi.fn());
  expect(isPathWatchLive(watcher)).toBe(false);
  children[0]!.emit({ type: 'path-error', id: 1, code: 'EACCES' });
  expect(isPathWatchLive(watcher)).toBe(false);
  children[0]!.emit({ type: 'covered', ids: [1] });
  expect(isPathWatchLive(watcher)).toBe(true);
  children[0]!.emitExit(1);
  expect(isPathWatchLive(watcher)).toBe(false);
  await vi.advanceTimersByTimeAsync(500);
  expect(isPathWatchLive(watcher)).toBe(false);
  children[1]!.emit({ type: 'covered', ids: [1] });
  expect(isPathWatchLive(watcher)).toBe(true);
});

it('restores only the folders that are really covered once missed probes are made up for', async () => {
  const { client, children } = await setup();
  const covered = client.watch('/covered', {}, vi.fn());
  const broken = client.watch('/broken', {}, vi.fn());
  const child = children[0]!;
  child.emit({ type: 'path-error', id: 2, code: 'EACCES' });
  child.emit({ type: 'unanswered' });
  child.emit({ type: 'covered', ids: [1] });
  child.emit({ type: 'alive', heartbeat: false, gap: false });
  expect([covered, broken].map(isPathWatchLive)).toEqual([false, false]);
  child.emit({ type: 'alive', heartbeat: true, gap: true });
  expect([covered, broken].map(isPathWatchLive)).toEqual([true, false]);
});

it('runs each listener in the async context that opened the watch', async () => {
  const { client, children } = await setup();
  const scope = new AsyncLocalStorage<string>();
  const seen: unknown[] = [];
  scope.run('opener', () => client.watch('/dir', {}, () => { seen.push(scope.getStore()); }));
  scope.run('other', () => children[0]!.emit({ type: 'events', events: [{ id: 1, event: 'change', name: 'a' }] }));
  expect(seen).toEqual(['opener']);
});

it('closes at once, emits close once, and drops events already on their way', async () => {
  const { client, children } = await setup();
  const listener = vi.fn();
  const closed = vi.fn();
  const watcher = client.watch('/dir', {}, listener);
  watcher.once('close', closed);
  watcher.close();
  watcher.close();
  expect(closed).not.toHaveBeenCalled();
  await new Promise<void>(resolve => process.nextTick(resolve));
  expect(closed).toHaveBeenCalledOnce();
  children[0]!.emit({ type: 'events', events: [{ id: 1, event: 'change', name: 'late' }] });
  children[0]!.emit({ type: 'alive', heartbeat: true, gap: true });
  expect(listener).not.toHaveBeenCalled();
  expect(children[0]!.sent.at(-1)).toEqual({ op: 'close', id: 1 });
});

it('waits for the app to be ready and starts nothing when every watch closed before that', async () => {
  const readyGate = Promise.withResolvers<void>();
  const child = new FakeChild();
  const forkOnce = vi.fn(() => child);
  const early = new PathWatchClient({ ready: readyGate.promise, assertReadable: () => undefined, createProbeDir: () => 'p',
    removeProbeDir: () => undefined, fork: forkOnce, log: { info: vi.fn(), warn: vi.fn() } });
  early.watch('/dir', {}, vi.fn());
  expect(forkOnce).not.toHaveBeenCalled();
  readyGate.resolve();
  await readyGate.promise;
  await Promise.resolve();
  expect(child.sent).toEqual([{ op: 'watch', id: 1, path: '/dir', recursive: false }]);

  const idleGate = Promise.withResolvers<void>();
  const fork = vi.fn();
  const idle = new PathWatchClient({ ready: idleGate.promise, assertReadable: () => undefined, createProbeDir: () => 'p',
    removeProbeDir: () => undefined, fork, log: { info: vi.fn(), warn: vi.fn() } });
  idle.watch('/dir', {}, vi.fn()).close();
  idleGate.resolve();
  await idleGate.promise;
  await Promise.resolve();
  expect(fork).not.toHaveBeenCalled();
});

it('never restarts after quit, even with a restart already scheduled', async () => {
  const { client, children, probes } = await setup();
  client.watch('/dir', {}, vi.fn());
  children[0]!.emitExit(1);
  client.dispose();
  client.watch('/another', {}, vi.fn());
  await vi.advanceTimersByTimeAsync(START_TIMEOUT_MS);
  expect(children).toHaveLength(1);
  expect(probes.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});
