import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { GhostNotificationIndex } from '../../cindy-brain/ghostNotificationIndex';
import { setPathWatchBackend } from '../../pathWatch';
import { PathWatchClient } from '../PathWatchClient';
import { PathWatchServer, PROBE_INTERVAL_MS } from '../PathWatchServer';
import type { PathWatchMessage } from '../protocol';

interface Opened { path: string; listener: (event: string, name: string | null) => void; watcher: EventEmitter & { close: ReturnType<typeof vi.fn> } }

let opened: Opened[];
let order: string[];
let posted: PathWatchMessage[];
let streamAlive: boolean;
let missing: Set<string>;
let server: PathWatchServer;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  opened = []; order = []; posted = []; streamAlive = true; missing = new Set(['/missing']);
  vi.spyOn(fs, 'watch').mockImplementation(((target: string, ...rest: unknown[]) => {
    if (missing.has(target)) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
    order.push(`open ${target}`);
    const watcher = Object.assign(new EventEmitter(), { close: vi.fn(() => { order.push(`close ${target}`); }) });
    opened.push({ path: target, listener: rest.at(-1) as Opened['listener'], watcher });
    return watcher;
  }) as never);
  vi.spyOn(fs, 'rmSync').mockImplementation(() => undefined);
  vi.spyOn(fs, 'writeFileSync').mockImplementation(file => {
    const name = String(file).split(/[\\/]/).at(-1)!;
    if (streamAlive) queueMicrotask(() => opened[0]!.listener('rename', name));
  });
  server = new PathWatchServer('/probe', message => { posted.push(message); order.push(`post ${message.type}`); });
  server.start();
  order = [];
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

const settle = () => vi.advanceTimersByTimeAsync(0);

const at = (path: string) => opened.filter(item => item.path === path).at(-1)!;

it('reports a watch as covered only after a later watch on the same stream has closed', async () => {
  server.receive({ op: 'watch', id: 7, path: '/dir', recursive: true });
  await settle();
  expect(order).toEqual(['post alive', 'open /dir', 'open /probe', 'close /probe', 'post covered']);
  expect(posted).toEqual([{ type: 'alive', heartbeat: false, gap: false }, { type: 'covered', ids: [7] }]);
});

it('asks for one catch-up after an unanswered probe, and only once the stream answers again', async () => {
  streamAlive = false;
  await vi.advanceTimersByTimeAsync(PROBE_INTERVAL_MS * 2 - 1);
  expect(posted).toEqual([{ type: 'unanswered' }]);
  streamAlive = true;
  await vi.advanceTimersByTimeAsync(1);
  expect(posted).toEqual([{ type: 'unanswered' }, { type: 'alive', heartbeat: true, gap: true }]);
  await vi.advanceTimersByTimeAsync(PROBE_INTERVAL_MS);
  expect(posted.at(-1)).toEqual({ type: 'alive', heartbeat: true, gap: false });
});

it.each([
  ['opening', { op: 'watch', id: 2, path: '/b', recursive: false }],
  ['closing', { op: 'close', id: 3 }],
] as const)('asks for one catch-up after %s a watch rebuilt the stream under older ones', async (_name, request) => {
  server.receive({ op: 'watch', id: 1, path: '/a', recursive: false });
  server.receive({ op: 'watch', id: 3, path: '/c', recursive: false });
  await vi.advanceTimersByTimeAsync(PROBE_INTERVAL_MS * 2);
  posted.length = 0;
  server.receive(request);
  await vi.advanceTimersByTimeAsync(PROBE_INTERVAL_MS * 2);
  expect(posted.filter(message => message.type === 'alive' && message.gap)).toHaveLength(1);
});

it('ignores a late answer to an earlier probe', async () => {
  await vi.advanceTimersByTimeAsync(PROBE_INTERVAL_MS);
  posted.length = 0;
  streamAlive = false;
  await vi.advanceTimersByTimeAsync(PROBE_INTERVAL_MS);
  opened[0]!.listener('rename', '1');
  await vi.advanceTimersByTimeAsync(PROBE_INTERVAL_MS - 1);
  expect(posted).toEqual([{ type: 'unanswered' }]);
});

it('retries a bad path once per interval without rebuilding the stream or repeating the report', async () => {
  server.receive({ op: 'watch', id: 1, path: '/missing', recursive: false });
  server.receive({ op: 'watch', id: 2, path: '/dir', recursive: false });
  await settle();
  expect(posted).toEqual([{ type: 'alive', heartbeat: false, gap: false }, { type: 'path-error', id: 1, code: 'ENOENT' },
    { type: 'covered', ids: [2] }]);
  posted.length = 0; order = [];
  await vi.advanceTimersByTimeAsync(PROBE_INTERVAL_MS * 3);
  expect(posted).toEqual(Array(3).fill({ type: 'alive', heartbeat: true, gap: false }));
  expect(order.filter(step => step.startsWith('open'))).toEqual([]);
  missing.delete('/missing');
  await vi.advanceTimersByTimeAsync(PROBE_INTERVAL_MS);
  expect(posted.at(-1)).toEqual({ type: 'covered', ids: [1] });
});

it('reports a stream failure from any watch', async () => {
  server.receive({ op: 'watch', id: 2, path: '/dir', recursive: false });
  await settle();
  at('/dir').watcher.emit('error', Object.assign(new Error('full'), { code: 'EMFILE' }));
  expect(posted.at(-1)).toEqual({ type: 'stream-failed', code: 'EMFILE' });
});

function linkedClient() {
  const counts = { forked: 0 };
  const client = new PathWatchClient({
    ready: Promise.resolve(), assertReadable: () => undefined, createProbeDir: () => '/probe', removeProbeDir: () => undefined,
    log: { info: vi.fn(), warn: vi.fn() },
    fork: () => {
      counts.forked++;
      opened.length = 0;
      let deliver: (message: PathWatchMessage) => void = () => undefined;
      const linked = new PathWatchServer('/probe', message => deliver(message));
      linked.start();
      return { postMessage: request => linked.receive(request), onMessage: listener => { deliver = listener; }, onExit: () => undefined, kill: () => undefined };
    },
  });
  return { client, counts };
}

it('lets a caller converge after one change was lost in a short outage and nothing changes again', async () => {
  let disk = 'old';
  let seen = '';
  const { client, counts } = linkedClient();
  client.watch('/dir', {}, () => { seen = disk; });
  await settle();
  expect(seen).toBe('old');
  streamAlive = false;
  await vi.advanceTimersByTimeAsync(PROBE_INTERVAL_MS);
  disk = 'new';
  await vi.advanceTimersByTimeAsync(PROBE_INTERVAL_MS - 1);
  streamAlive = true;
  expect(seen).toBe('old');
  await vi.advanceTimersByTimeAsync(1);
  expect(seen).toBe('new');
  expect(counts.forked).toBe(1);
});

it('asks older watches to catch up when a watch is opened and closed within one batch', async () => {
  server.receive({ op: 'watch', id: 1, path: '/a', recursive: false });
  await vi.advanceTimersByTimeAsync(PROBE_INTERVAL_MS);
  posted.length = 0;
  server.receive({ op: 'watch', id: 2, path: '/b', recursive: false });
  server.receive({ op: 'close', id: 2 });
  await settle();
  expect(posted.filter(message => message.type === 'covered')).toEqual([]);
  await vi.advanceTimersByTimeAsync(PROBE_INTERVAL_MS * 2);
  expect(posted.filter(message => message.type === 'alive' && message.gap)).toHaveLength(1);
});

it('makes the plugin index scan again for a one-time event between a missed probe and recovery', async () => {
  let clock = 0;
  const advance = async (ms: number) => { clock += ms; await vi.advanceTimersByTimeAsync(ms); };
  const { client } = linkedClient();
  const restore = setPathWatchBackend(client.watch);
  const scan = vi.fn(async () => []);
  const index = new GhostNotificationIndex({ roots: () => ['/content', '/state'], scan, now: () => clock });
  try {
    await index.read();
    await advance(15_000);
    await index.read();
    await index.read();
    const cached = scan.mock.calls.length;
    streamAlive = false;
    await advance(40_999);
    await index.read();
    expect(scan).toHaveBeenCalledTimes(cached + 1);
    client.watch('/late', {}, vi.fn());
    await advance(2_000);
    await index.read();
    expect(scan).toHaveBeenCalledTimes(cached + 2);
    streamAlive = true;
    await advance(PROBE_INTERVAL_MS);
    await index.read();
    const recovered = scan.mock.calls.length;
    await index.read();
    expect(scan).toHaveBeenCalledTimes(recovered);
  } finally { index.dispose(); restore(); client.dispose(); }
});
