import { afterEach, expect, it, vi } from 'vitest';
import type { PluginUsageBucketFormat } from '@cindy/plugin-protocol';
import { PluginUsageBuckets } from '../buckets.js';
import { PluginUsageSendScheduler } from '../sendScheduler.js';

afterEach(() => vi.useRealTimers());

it('flushes accepted V3 counts without mixing purposes or known and unknown outcomes on normal quit', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
  vi.setSystemTime(100);
  const send = vi.fn<ConstructorParameters<typeof PluginUsageBuckets>[0]['send']>(async (_, rows) => ({
    accepted: rows, duplicate: [], rejected: [],
  }));
  const queue = new PluginUsageBuckets({ send, scope: () => 'owner',
    resolveEncoding: async () => ({ format: 'usage-buckets-v3' }) });
  const target = { serverRoot: 'https://market.example', ownerId: 'owner', pluginId: 'plugin', scope: 'public' as const, organizationId: null };
  const admission = queue.admit();
  for (let i = 0; i < 1000; ++i) queue.add(admission, 's', target, 'r', 100, 'tool', 'unspecified', 0);
  queue.add(admission, 's', target, 'r', 100, 'tool', 'unspecified', undefined, undefined, 'unclassified');
  queue.add(admission, 's', target, 'r', 100, 'interaction', 'automatic');
  await queue.flushOnExit();
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]?.[4]).toBe('usage-buckets-v3');
  expect(send.mock.calls[0]?.[1]).toMatchObject([
    { count: 1000, purpose: 'functional', failedCount: 0 },
    { count: 1, purpose: 'unclassified' },
    { count: 1, purpose: 'functional', kind: 'interaction' },
  ]);
  expect(send.mock.calls[0]?.[1][1]).not.toHaveProperty('failedCount');
  queue.stop();
});

it('splits a long service pause without waking every millisecond or sending early', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
  const scheduler = new PluginUsageSendScheduler();
  const root = 'https://market.example';
  const run = vi.fn();
  const delay = 30 * 86_400_000;
  const timer = vi.spyOn(globalThis, 'setTimeout');
  try {
    scheduler.pause(root, 0, Date.now() + delay);
    scheduler.schedule({}, { root, at: performance.now(), run });
    expect(timer.mock.calls.at(-1)?.[1]).toBe(2_147_483_647);
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(1);
  } finally {
    timer.mockRestore();
  }
});

it('coalesces calls by UTC window and release, then drains partial receipts with the same sealed increment', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
  vi.setSystemTime(590_000);
  const send = vi.fn<ConstructorParameters<typeof PluginUsageBuckets>[0]['send']>();
  send.mockImplementation(async (_target, rows) => ({
    accepted: rows.slice(0, send.mock.calls.length === 1 ? 1 : rows.length).map(row => ({ eventId: row.eventId, count: row.count })),
    duplicate: [],
    rejected: [],
  }));
  const queue = new PluginUsageBuckets({ send, scope: () => 'owner', jitter: () => 0 });
  const target = { serverRoot: 'https://market.example', ownerId: 'owner', pluginId: 'plugin', scope: 'public' as const, organizationId: null };
  const admission = queue.admit();
  for (let n = 0; n < 5000; n++) queue.add(admission, 'subject', target, 'v1', 590_000);
  queue.add(admission, 'subject', target, 'v2', 590_000);
  queue.add(admission, 'subject', target, 'v2', 600_000);
  await vi.advanceTimersByTimeAsync(1999);
  expect(send).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(10);
  const rows = send.mock.calls[0]![1];
  expect(rows.map(row => [row.releaseId, row.bucketStart, row.count])).toEqual([
    ['v1', '1970-01-01T00:00:00.000Z', 5000],
    ['v2', '1970-01-01T00:00:00.000Z', 1],
    ['v2', '1970-01-01T00:10:00.000Z', 1],
  ]);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1]![1]).toEqual(rows.slice(1));
});

function harness(resolveEncoding?: ConstructorParameters<typeof PluginUsageBuckets>[0]['resolveEncoding']) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
  vi.setSystemTime(600_001);
  let scope: string | null = 'owner:global';
  const send = vi.fn<ConstructorParameters<typeof PluginUsageBuckets>[0]['send']>(
    async (_target, rows) => ({ accepted: rows.map(({ eventId, count }) => ({ eventId, count })), duplicate: [], rejected: [] }),
  );
  const queue = new PluginUsageBuckets({ send, resolveEncoding, scope: () => scope, jitter: () => 0 });
  const target = { serverRoot: 'https://market.example', ownerId: 'owner', pluginId: 'plugin', scope: 'public' as const, organizationId: null };
  return {
    queue, send, setScope: (value: string | null) => { scope = value; },
    add: (release: string) => queue.add(queue.admit(), 'subject', target, release, 600_001),
    target,
  };
}

it.each(['usage-buckets-v1', 'usage-buckets-v2', 'usage-buckets-v3'] as const)('preserves the old audience on %s', async format => {
  const { queue, send, target } = harness(async () => ({ format, failedCount: true }));
  const admission = queue.admit();
  queue.add(admission, 's', target, 'r', 100, 'execution', 'user');
  queue.add(admission, 's', target, 'r', 100, 'execution', 'user', undefined, undefined, 'functional', 'market');
  queue.add(admission, 's', target, 'r', 100, 'control-point', 'user', undefined, undefined, 'functional', 'market');
  queue.add(admission, 's', target, 'r', 100, 'control-point', 'user', undefined, undefined, 'functional', 'legacy');
  await queue.flush();
  const rows = send.mock.calls[0]![1];
  if (format === 'usage-buckets-v3') {
    expect(rows).toMatchObject([{ kind: 'execution', count: 1 }, { kind: 'execution', projection: 'market', count: 1 },
      { kind: 'control-point', projection: 'market', count: 1 }, { kind: 'control-point', projection: 'legacy', count: 1 }]);
  } else {
    expect(rows.map(row => row.count)).toEqual(format === 'usage-buckets-v2' ? [1, 1] : [1]);
    for (const row of rows) expect(row).not.toHaveProperty('projection');
  }
  queue.stop();
});

it('preserves V3 dimensions when a server also supports the V2 batch endpoint', async () => {
  const { target, send } = harness();
  const sendBatch = vi.fn();
  const queue = new PluginUsageBuckets({ scope: () => 'owner', jitter: () => 0, send, sendBatch,
    resolveEncoding: async () => ({ format: 'usage-buckets-v3', batch: true }) });
  const admission = queue.admit();
  for (const pluginId of ['one', 'two']) {
    const plugin = { ...target, pluginId };
    queue.add(admission, pluginId, plugin, 'r', Date.now(), 'tool', 'user', 1);
    queue.add(admission, pluginId, plugin, 'r', Date.now(), 'tool', 'user', 0, undefined, 'unclassified');
    queue.add(admission, pluginId, plugin, 'r', Date.now(), 'interaction', 'user');
  }
  await vi.advanceTimersByTimeAsync(7000);
  expect(sendBatch).not.toHaveBeenCalled();
  expect(send.mock.calls.map(([plugin]) => plugin.pluginId)).toEqual(['one', 'two']);
  for (const [, rows, , , format] of send.mock.calls) {
    expect(format).toBe('usage-buckets-v3');
    expect(rows).toMatchObject([
      { count: 1, source: 'user', purpose: 'functional', failedCount: 1 },
      { count: 1, source: 'user', purpose: 'unclassified', failedCount: 0 },
      { count: 1, kind: 'interaction', purpose: 'functional' },
    ]);
  }
  queue.stop();
});

it('keeps new calls out of multi-plugin V2 batches, even at exit', async () => {
  const { target, send } = harness();
  const sendBatch = vi.fn<NonNullable<ConstructorParameters<typeof PluginUsageBuckets>[0]['sendBatch']>>(async (_target, batch) => ({
    format: 'usage-batch-v1', family: 'usage', accepted: batch.items.map(row => row.eventId), duplicate: [], rejected: [],
  }));
  const queue = new PluginUsageBuckets({ scope: () => 'owner', send, sendBatch,
    resolveEncoding: async () => ({ format: 'usage-buckets-v2', batch: true, failedCount: true }) });
  for (const pluginId of ['one', 'two']) {
    const plugin = { ...target, pluginId };
    const admission = queue.admit();
    queue.add(admission, pluginId, plugin, 'r', Date.now(), 'interaction', 'user');
    queue.add(admission, pluginId, plugin, 'r', Date.now(), 'execution', 'user', 1, undefined, 'functional', 'market');
    queue.add(admission, pluginId, plugin, 'r', Date.now(), 'control-point', 'user', undefined, undefined, 'functional', 'legacy');
    queue.add(admission, pluginId, plugin, 'r', Date.now(), 'tool', 'user', 0);
  }
  await queue.flushOnExit();
  expect(send).not.toHaveBeenCalled();
  expect(sendBatch).toHaveBeenCalledOnce();
  const items = sendBatch.mock.calls[0]![1].items;
  expect(items).toMatchObject(['one', 'two'].flatMap(pluginId => [
    { pluginId, kind: 'control-point', count: 1 },
    { pluginId, kind: 'tool', source: 'unspecified', count: 1, failedCount: 0 },
  ]));
  for (const item of items) {
    expect(item).not.toHaveProperty('purpose');
    expect(item).not.toHaveProperty('projection');
  }
});

it('drains the initial multi-plugin backlog before exit and keeps unfinished tools observable', async () => {
  const { queue, send, target } = harness(async () => ({ format: 'usage-buckets-v3' }));
  const admission = queue.admit();
  for (const pluginId of ['one', 'two', 'three', 'four']) queue.add(admission, pluginId, { ...target, pluginId }, 'r', Date.now());
  const settle = queue.add(admission, 'one', { ...target, pluginId: 'one' }, 'r', Date.now(), 'tool', 'user', undefined, vi.fn());
  await vi.advanceTimersByTimeAsync(2_000);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]?.[1]).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(send.mock.calls.map(([entry]) => entry.pluginId)).toEqual(['one', 'two', 'three', 'four']);
  settle?.(1);
  await vi.advanceTimersByTimeAsync(5_000);
  await queue.flushOnExit();
  expect(send.mock.calls[4]?.[1]).toMatchObject([{ count: 1, failedCount: 1 }]);
});

it('drains later bursts of completed work without sending a request for each call', async () => {
  const { queue, send, target } = harness(async () => ({ format: 'usage-buckets-v3' }));
  const add = (pluginId: string) => queue.add(queue.admit(), pluginId, { ...target, pluginId }, 'r', Date.now());
  add('one');
  add('two');
  await vi.advanceTimersByTimeAsync(3_000);
  add('three');
  for (let i = 0; i < 1000; i++) add('four');
  await vi.advanceTimersByTimeAsync(300_000);
  await queue.flushOnExit();
  expect(send.mock.calls.map(([entry, rows]) => [entry.pluginId, rows[0]?.count])).toEqual([
    ['one', 1], ['two', 1], ['three', 1], ['four', 1000],
  ]);
});

it('arms the multi-plugin drain when slow tools finish, preserving their outcomes', async () => {
  const { queue, send, target } = harness(async () => ({ format: 'usage-buckets-v3' }));
  const finishes = ['one', 'two', 'three'].map(pluginId =>
    queue.add(queue.admit(), pluginId, { ...target, pluginId }, 'r', Date.now(), 'tool', 'user', undefined, vi.fn()));
  await vi.advanceTimersByTimeAsync(2_000);
  expect(send).not.toHaveBeenCalled();
  finishes.forEach((finish, index) => finish?.(index === 0 ? 1 : 0));
  await vi.advanceTimersByTimeAsync(300_000);
  await queue.flushOnExit();
  expect(send.mock.calls.map(([, rows]) => rows[0])).toMatchObject([
    { count: 1, failedCount: 1 }, { count: 1, failedCount: 0 }, { count: 1, failedCount: 0 },
  ]);
});

it('gives a later session a fresh outcome window after the early queue is empty', async () => {
  const { queue, send, target } = harness(async () => ({ format: 'usage-buckets-v3' }));
  for (const pluginId of ['one', 'two']) queue.add(queue.admit(), pluginId, { ...target, pluginId }, 'r', 10);
  await vi.advanceTimersByTimeAsync(650_000);
  expect(send).toHaveBeenCalledTimes(2);
  const settle = queue.add(queue.admit(), 'new', target, 'r', Date.now(), 'tool', 'user', undefined, vi.fn());
  settle?.(1);
  await queue.flushOnExit();
  expect(send.mock.calls[2]?.[1]).toMatchObject([{ count: 1, failedCount: 1 }]);
});

it('does not wait for rate limiting or send twice when quitting immediately', async () => {
  const { queue, send, target } = harness(async () => ({ format: 'usage-buckets-v3' }));
  for (const pluginId of ['one', 'two', 'three', 'four']) queue.add(queue.admit(), pluginId, { ...target, pluginId }, 'r', 10);
  let finished = false;
  const exiting = queue.flushOnExit().then(() => { finished = true; });
  await vi.advanceTimersByTimeAsync(0);
  expect(finished).toBe(true);
  await exiting;
  await vi.advanceTimersByTimeAsync(601_000);
  expect(send).toHaveBeenCalledTimes(1);
});

it('bounds network delay at exit and aborts an unresponsive sender', async () => {
  const { queue, send, add } = harness();
  send.mockImplementationOnce(() => new Promise(() => {}));
  add('release');
  const closing = queue.flushOnExit();
  await vi.advanceTimersByTimeAsync(250);
  expect(send.mock.calls[0]![2].aborted).toBe(true);
  await closing;
});

it('allows an in-flight upload to finish within the exit budget without posting twice', async () => {
  const { queue, send, add } = harness(async () => ({ format: 'usage-buckets-v3' }));
  send.mockImplementationOnce(async (_, rows) => {
    await new Promise(resolve => setTimeout(resolve, 100));
    return { accepted: rows, duplicate: [], rejected: [] };
  });
  add('release');
  await vi.advanceTimersByTimeAsync(2000);
  const exiting = queue.flushOnExit();
  await vi.advanceTimersByTimeAsync(100);
  await exiting;
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0]![2].aborted).toBe(false);
});

it('does not bypass a shared service pause on exit', async () => {
  const { target, send } = harness();
  const scheduler = new PluginUsageSendScheduler();
  scheduler.startPost(target.serverRoot, 'install');
  const queue = new PluginUsageBuckets({ scope: () => 'owner', send, scheduler });
  queue.add(queue.admit(), 'one', target, 'r', Date.now());
  await queue.flushOnExit();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(send).not.toHaveBeenCalled();
});

it('keeps the send interval while explicitly draining a second plugin', async () => {
  const { queue, send, target } = harness(async () => ({ format: 'usage-buckets-v3' }));
  const admission = queue.admit();
  for (const pluginId of ['one', 'two']) queue.add(admission, pluginId, { ...target, pluginId }, 'r', 10);
  const closing = queue.flush().finally(() => queue.stop());
  await vi.advanceTimersByTimeAsync(4999);
  expect(send).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  await closing;
  expect(send.mock.calls.map(([entry]) => entry.pluginId)).toEqual(['one', 'two']);
  queue.stop();
});

it('keeps rejected V3 IDs frozen across a rollback without blocking later V2 calls', async () => {
  let format: PluginUsageBucketFormat = 'usage-buckets-v3';
  const { queue, send, add } = harness(async () => ({ format }));
  send.mockImplementation(async (_target, rows, _signal, _guard, sentFormat) => {
    if (sentFormat === 'usage-buckets-v3' && (send.mock.calls.length === 1 || format !== sentFormat)) {
      format = 'usage-buckets-v2';
      throw { statusCode: 400 };
    }
    return { accepted: rows, duplicate: [], rejected: [] };
  });
  add('old');
  await vi.advanceTimersByTimeAsync(600_000);
  for (let i = 0; i < 1000; i++) add('new');
  await vi.advanceTimersByTimeAsync(605_000);
  const v2 = send.mock.calls.filter(call => call[4] === 'usage-buckets-v2');
  expect(v2).toHaveLength(1);
  expect(v2[0]![1]).toMatchObject([{ releaseId: 'new', count: 1000 }]);
  expect(v2[0]![1][0]!.eventId).not.toBe(send.mock.calls[0]![1][0]!.eventId);
  format = 'usage-buckets-v3';
  await vi.advanceTimersByTimeAsync(600_000);
  expect(send.mock.calls.at(-1)![4]).toBe(format);
  expect(send.mock.calls.at(-1)![1]).toEqual(send.mock.calls[0]![1]);
  expect(send).toHaveBeenCalledTimes(3);
  queue.stop();
});

it('keeps the exit slot free when a frozen V3 retry only checks the fallback format', async () => {
  let format: PluginUsageBucketFormat = 'usage-buckets-v3';
  const resolveEncoding = vi.fn(async () => ({ format }));
  const { queue, send, target } = harness(resolveEncoding);
  send.mockImplementationOnce(async () => {
    format = 'usage-buckets-v2';
    throw { statusCode: 400 };
  });
  const add = (pluginId: string) => queue.add(queue.admit(), pluginId, { ...target, pluginId }, 'r', Date.now());
  add('one');
  add('two');
  await vi.advanceTimersByTimeAsync(33_000);
  expect(resolveEncoding).toHaveBeenCalledTimes(3);
  expect(send.mock.calls.map(([plugin, , , , version]) => [plugin.pluginId, version])).toEqual([
    ['one', 'usage-buckets-v3'], ['two', 'usage-buckets-v2'],
  ]);
  add('three');
  await vi.advanceTimersByTimeAsync(1000);
  await queue.flushOnExit();
  expect(send).toHaveBeenCalledTimes(3);
  expect(send.mock.calls[2]![0].pluginId).toBe('three');
  expect(send.mock.calls[2]![4]).toBe('usage-buckets-v2');
  expect(send.mock.calls[2]![1]).toMatchObject([{ kind: 'tool', count: 1 }]);
});

it('renegotiates unsent rows without hot-looping when one V3 batch gets a bad request', async () => {
  let format: PluginUsageBucketFormat = 'usage-buckets-v3';
  const { queue, send, add } = harness(async () => ({ format }));
  send.mockImplementation(async (_target, rows) => {
    if (rows[0]!.releaseId === 'r0') throw { statusCode: 400 };
    return { accepted: rows, duplicate: [], rejected: [] };
  });
  for (let i = 0; i < 105; i++) add('r' + i);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(send.mock.calls.map(([, rows]) => rows.length)).toEqual([100, 5]);
  expect(send.mock.calls[1]![1][0]!.releaseId).toBe('r100');
  format = 'usage-buckets-v2';
  await vi.advanceTimersByTimeAsync(60_000);
  expect(send).toHaveBeenCalledTimes(2);
  queue.stop();
});

it('does not wait for a withdrawn format at exit or replay it after revocation', async () => {
  let format: PluginUsageBucketFormat = 'usage-buckets-v3';
  const { queue, send, add, setScope } = harness(async () => ({ format }));
  send.mockRejectedValueOnce({ statusCode: 400 });
  add('old');
  await vi.advanceTimersByTimeAsync(2_000);
  format = 'usage-buckets-v2';
  await vi.advanceTimersByTimeAsync(61_000);
  await queue.flush();
  setScope(null);
  queue.admit();
  setScope('other');
  format = 'usage-buckets-v3';
  add('current');
  await vi.advanceTimersByTimeAsync(605_000);
  expect(send.mock.calls.map(([, rows]) => rows[0]?.releaseId)).toEqual(['old', 'current']);
  queue.stop();
});

it('freezes V3 on lost response and omits new kinds from subsequent legacy requests', async () => {
  let format: PluginUsageBucketFormat = 'usage-buckets-v3';
  const { queue, send, target } = harness(async () => ({ format }));
  const add = () => {
    const admission = queue.admit();
    queue.add(admission, 'p', target, 'r', 100, 'interaction');
    queue.add(admission, 'p', target, 'r', 100, 'tool', 'user', 0, undefined, 'unclassified');
  };
  send.mockRejectedValueOnce(new Error('lost reply'));
  add();
  await vi.advanceTimersByTimeAsync(600_000);
  format = 'usage-buckets-v2';
  add();
  await vi.advanceTimersByTimeAsync(600_000);
  expect(send.mock.calls.map(call => call[4])).toEqual(['usage-buckets-v3', 'usage-buckets-v3', 'usage-buckets-v2']);
  expect(send.mock.calls[1]![1]).toEqual(send.mock.calls[0]![1]);
  expect(send.mock.calls[2]![1]).toMatchObject([{ kind: 'tool', count: 1 }]);
  expect(send.mock.calls[2]![1][0]).not.toHaveProperty('purpose');
  queue.stop();
});

it.each(['usage-buckets-v1', 'usage-buckets-v2'] as const)(
  'keeps historical increments and freezes format/ID through an upgrade or old replica: %s',
  async initial => {
    let format: PluginUsageBucketFormat = initial;
    const { queue, send, target } = harness(async () => ({ format }));
    send.mockRejectedValueOnce({ statusCode: 404 });
    const admission = queue.admit();
    queue.add(admission, 'subject', target, 'release', 600_001, 'tool');
    queue.add(admission, 'subject', target, 'release', 600_001, 'execution');
    queue.add(admission, 'subject', target, 'release', 600_001, 'panel', 'user');
    queue.add(admission, 'subject', target, 'release', 600_001, 'panel', 'automatic');
    await vi.advanceTimersByTimeAsync(600_000);
    const first = send.mock.calls[0]!;
    expect(first[4]).toBe(initial);
    if (initial === 'usage-buckets-v1') {
      expect(first[1]).toEqual([{ eventId: expect.any(String), releaseId: 'release',
        bucketStart: '1970-01-01T00:10:00.000Z', count: 2 }]);
    } else {
      expect(first[1]).toMatchObject([
        { kind: 'tool', source: 'unspecified', count: 1 },
        { kind: 'execution', source: 'unspecified', count: 1 },
        { kind: 'panel', source: 'user', count: 1 },
        { kind: 'panel', source: 'automatic', count: 1 },
      ]);
    }
    format = initial === 'usage-buckets-v1' ? 'usage-buckets-v2' : 'usage-buckets-v1';
    await vi.advanceTimersByTimeAsync(60_000);
    expect(send.mock.calls[1]![1]).toEqual(first[1]);
    expect(send.mock.calls[1]![4]).toBe(initial);
  },
);

it.each([false, true])('seals observed failures only when negotiated (%s)', async failedCount => {
  const { queue, send, target } = harness(async () => ({ format: 'usage-buckets-v2', failedCount }));
  const admission = queue.admit();
  queue.add(admission, 'subject', target, 'release', 600_001, 'tool', 'user', 0);
  queue.add(admission, 'subject', target, 'release', 600_001, 'tool', 'user', 1);
  queue.add(admission, 'subject', target, 'release', 600_001, 'tool', 'user');
  send.mockRejectedValueOnce(new Error('lost reply'));
  await vi.advanceTimersByTimeAsync(600_000);
  const rows = send.mock.calls[0]![1];
  const base = { eventId: expect.any(String), releaseId: 'release', bucketStart: '1970-01-01T00:10:00.000Z',
    kind: 'tool', source: 'user' };
  expect(rows).toEqual(failedCount
    ? [{ ...base, count: 2, failedCount: 1 }, { ...base, count: 1 }]
    : [{ ...base, count: 3 }]);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(send.mock.calls[1]![1]).toEqual(rows);
});

it('keeps the outcome deadline when an earlier batch is still uploading', async () => {
  const { add, queue, send, target } = harness(async () => ({ format: 'usage-buckets-v2', failedCount: true }));
  let finishUpload!: () => void;
  send.mockImplementationOnce(async (_target, rows) => {
    await new Promise<void>(resolve => { finishUpload = resolve; });
    return { accepted: rows.map(({ eventId, count }) => ({ eventId, count })), duplicate: [], rejected: [] };
  });
  add('first');
  await vi.advanceTimersByTimeAsync(600_000);
  const settle = queue.add(queue.admit(), 'subject', target, 'second', Date.now(), 'tool', 'user', undefined, vi.fn());
  await vi.advanceTimersByTimeAsync(600_001);
  expect(send).toHaveBeenCalledOnce();
  settle!(1);
  finishUpload();
  await vi.advanceTimersByTimeAsync(5_001);
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1]?.[1]).toEqual([{
    eventId: expect.any(String), releaseId: 'second', bucketStart: '1970-01-01T00:20:00.000Z',
    kind: 'tool', source: 'user', count: 1,
  }]);
});

it.each([
  { releaseLength: 20, batches: [100, 100, 5] },
  { releaseLength: 1_000, batches: [58, 58, 58, 31] },
])('drains 205 increments under item and actual UTF-8 JSON limits', async ({ releaseLength, batches }) => {
  const { add, send } = harness();
  for (let i = 0; i < 205; i++) add(i + 'x'.repeat(releaseLength));
  await vi.advanceTimersByTimeAsync(610_000);
  expect(send.mock.calls.map(([, rows]) => rows.length)).toEqual(batches);
  for (const [, rows] of send.mock.calls)
    expect(Buffer.byteLength(JSON.stringify({ format: 'usage-buckets-v1', buckets: rows }))).toBeLessThanOrEqual(65_536);
  expect(new Set(send.mock.calls.flatMap(([, rows]) => rows.map(row => row.eventId))).size).toBe(205);
});

it('drops queued and stale work on disable, aborts the in-flight batch and admits only new work after enable', async () => {
  const { add, queue, send, target, setScope } = harness();
  let firstSignal: AbortSignal | undefined;
  send.mockImplementationOnce(async (_target, _rows, signal, guard) => {
    firstSignal = signal;
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    guard();
    throw new Error('unexpected');
  });
  const oldAdmission = queue.admit();
  add('sent');
  await vi.advanceTimersByTimeAsync(600_000);
  add('waiting');
  setScope(null);
  queue.invalidate();
  expect(firstSignal?.aborted).toBe(true);
  setScope('owner:global');
  queue.add(oldAdmission, 'subject', target, 'late-callback', 600_001);
  add('new');
  await vi.advanceTimersByTimeAsync(600_000);
  expect(send.mock.calls.map(([, rows]) => rows.map(row => row.releaseId))).toEqual([['sent'], ['new']]);
});

it('retries locked increments after disconnect without changing the newer fact or crossing regions', async () => {
  const { add, queue, send, setScope } = harness();
  send.mockRejectedValueOnce(new Error('offline'));
  add('v1');
  await vi.advanceTimersByTimeAsync(2500);
  add('v1');
  await vi.advanceTimersByTimeAsync(65_000);
  const rows = send.mock.calls.map(([, batch]) => batch[0]!);
  expect(rows).toHaveLength(3);
  expect(rows[2]).toEqual(rows[0]);
  expect(rows[1]?.eventId).not.toBe(rows[0]?.eventId);
  setScope('owner:cn');
  queue.admit();
  add('v2');
  await vi.advanceTimersByTimeAsync(10_000);
  expect(send.mock.calls.at(-1)?.[1][0]?.releaseId).toBe('v2');
});

it('discards pending increments if the first send observes a different signed-in realm', async () => {
  const { add, send, setScope } = harness();
  add('old');
  setScope('owner:cn');
  await vi.advanceTimersByTimeAsync(5_001);
  expect(send).not.toHaveBeenCalled();
  add('new');
  await vi.advanceTimersByTimeAsync(5_001);
  expect(send.mock.calls.map(([, rows]) => rows.map(row => row.releaseId))).toEqual([['new']]);
});

it('honors Retry-After and retires only known terminal rejections', async () => {
  const { add, send } = harness();
  send.mockImplementationOnce(async () => { throw { statusCode: 429, retryAt: Date.now() + 90_000 }; });
  send.mockImplementationOnce(async (_target, rows) => ({
    accepted: [],
    duplicate: [],
    rejected: [
      { eventId: rows[0]!.eventId, code: 'RELEASE_NOT_DELIVERED' },
      { eventId: rows[1]!.eventId, code: 'FUTURE_CODE' },
    ],
  }));
  add('unavailable');
  add('unknown-fate');
  await vi.advanceTimersByTimeAsync(91_999);
  expect(send).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(10);
  expect(send.mock.calls[1]![1]).toEqual(send.mock.calls[0]![1]);
  await vi.advanceTimersByTimeAsync(61_000);
  expect(send.mock.calls[2]![1]).toEqual(send.mock.calls[0]![1].slice(1));
});

it('reuses the same counter and formatted times for a burst, including an earlier outcome arriving last', async () => {
  const { target } = harness();
  const sendBatch = vi.fn<NonNullable<ConstructorParameters<typeof PluginUsageBuckets>[0]['sendBatch']>>(async (_target, body) => ({
    format: 'usage-batch-v1', family: 'usage', accepted: body.items.map(item => item.eventId), duplicate: [], rejected: [],
  }));
  const queue = new PluginUsageBuckets({ scope: () => 'owner', jitter: () => 0, send: vi.fn(), sendBatch,
    resolveEncoding: async () => ({ format: 'usage-buckets-v2', batch: true, failedCount: true }) });
  const admission = queue.admit();
  const iso = vi.spyOn(Date.prototype, 'toISOString');
  const serialize = vi.spyOn(JSON, 'stringify');
  try {
    for (let i = 0; i < 500; i++) {
      queue.add(admission, 'same', { ...target }, 'v1', 600_100 + i, 'tool', 'user', 0);
    }
    queue.add(admission, 'same', target, 'v1', 600_001, 'tool', 'user', 1);
    const serializations = serialize.mock.calls.length;
    expect(iso.mock.calls.length).toBeLessThanOrEqual(3);
    expect(serializations).toBeLessThanOrEqual(3);
  } finally {
    serialize.mockRestore();
    iso.mockRestore();
  }
  await vi.advanceTimersByTimeAsync(2010);
  expect(sendBatch.mock.calls[0]![1].items).toMatchObject([
    { count: 501, failedCount: 1, firstAt: '1970-01-01T00:10:00.001Z' },
  ]);
});

it('isolates matching increments in different scopes and forgets a cleared counter', async () => {
  const { queue, target, send } = harness();
  const admission = queue.admit();
  const org = { ...target, scope: 'organization' as const, organizationId: 'org' };
  queue.add(admission, 'same', target, 'v1', Date.now());
  queue.add(admission, 'same', org, 'v1', Date.now());
  queue.clearSubject('same');
  queue.add(admission, 'same', org, 'v1', Date.now());
  queue.add(admission, 'same', target, 'v1', Date.now());
  await vi.advanceTimersByTimeAsync(7100);
  expect(send.mock.calls.map(([to, rows]) => [to.scope, rows[0]?.count])).toEqual([['organization', 1], ['public', 1]]);
});

it('reclaims the shared queue budget after sleep before dropping a fresh call', async () => {
  const { target, send } = harness();
  const scheduler = new PluginUsageSendScheduler();
  const queue = new PluginUsageBuckets({ scope: () => 'owner', scheduler, send, jitter: () => 0 });
  const admission = queue.admit();
  const free = scheduler.reserve(2 * 1024 * 1024 - 512)!;
  queue.add(admission, 'old', target, 'v1', Date.now());
  vi.setSystemTime(Date.now() + 30 * 60_000 + 1);
  queue.add(admission, 'fresh', target, 'v'.repeat(128), Date.now());
  await vi.advanceTimersByTimeAsync(2010);
  expect(send.mock.calls.flatMap(([, rows]) => rows.map(row => row.releaseId))).toEqual(['v'.repeat(128)]);
  free();
  expect(scheduler.reserve(2 * 1024 * 1024)).toBeTypeOf('function');
});

it('keeps a retry until the exact deadline and frees only expired slots when the queue is full', async () => {
  const { target, send } = harness();
  const scheduler = new PluginUsageSendScheduler();
  const queue = new PluginUsageBuckets({ scope: () => 'owner', scheduler, send, jitter: () => 0 });
  const start = Date.now();
  const admission = queue.admit();
  send.mockRejectedValueOnce(new Error('offline'));
  queue.add(admission, 'a', target, 'old', start);
  await vi.advanceTimersByTimeAsync(2010);
  const slots = Array.from({ length: 4095 }, () => scheduler.reserve(1)!);
  vi.setSystemTime(start + 30 * 60_000);
  expect(scheduler.reserve(1)).toBeUndefined();
  vi.setSystemTime(start + 30 * 60_000 + 1);
  queue.add(admission, 'a', target, 'fresh', Date.now());
  expect(scheduler.reserve(1)).toBeUndefined();
  await vi.advanceTimersByTimeAsync(40_000);
  expect(send.mock.calls.map(([, rows]) => rows.map(row => row.releaseId))).toEqual([['old'], ['fresh']]);
  for (const release of slots) release();
  expect(scheduler.reserve(2 * 1024 * 1024)).toBeTypeOf('function');
});

it('merges out-of-order segments into a full first batch and sends every remaining release once', async () => {
  const { target } = harness();
  vi.setSystemTime(680_000);
  const sendBatch = vi.fn<NonNullable<ConstructorParameters<typeof PluginUsageBuckets>[0]['sendBatch']>>(async (_target, body) => ({
    format: 'usage-batch-v1', family: 'usage', accepted: body.items.map(item => item.eventId), duplicate: [], rejected: [],
  }));
  const queue = new PluginUsageBuckets({ scope: () => 'owner', jitter: () => 0, send: vi.fn(), sendBatch,
    resolveEncoding: async () => ({ format: 'usage-buckets-v2', batch: true, failedCount: true }) });
  const admission = queue.admit();
  for (let i = 0; i < 205; i++) queue.add(admission, 'a', target, String(i), Date.now(), 'tool', 'user', 0);
  queue.add(admission, 'a', target, '0', 600_001, 'tool', 'user', 1);
  await vi.advanceTimersByTimeAsync(15_000);
  const batches = sendBatch.mock.calls.map(([, body]) => body.items);
  expect(batches.map(rows => rows.length)).toEqual([100, 100, 5]);
  expect(batches[0]![0]).toMatchObject({ releaseId: '0', count: 2, failedCount: 1, firstAt: '1970-01-01T00:10:00.001Z' });
  expect(batches.flat().map(row => row.releaseId)).toEqual(Array.from({ length: 205 }, (_, i) => String(i)));
});

it('sends a simultaneous short burst across twenty plugins as one prompt batch', async () => {
  const { target } = harness();
  const sendBatch = vi.fn<NonNullable<ConstructorParameters<typeof PluginUsageBuckets>[0]['sendBatch']>>(async (_target, body) => ({
    format: 'usage-batch-v1' as const, family: 'usage' as const,
    accepted: body.items.map((item: { eventId: string }) => item.eventId), duplicate: [], rejected: [],
  }));
  const oldSend = vi.fn();
  const queue = new PluginUsageBuckets({ scope: () => 'owner', jitter: () => 0,
    resolveEncoding: async () => ({ format: 'usage-buckets-v2', batch: true }), send: oldSend, sendBatch });
  for (let index = 0; index < 20; index++) {
    const plugin = { ...target, pluginId: `fixture-${index}` };
    queue.add(queue.admit(), plugin.pluginId, plugin, 'release', Date.now(), 'tool', 'user', 0);
  }
  await vi.advanceTimersByTimeAsync(2_010);
  expect(sendBatch).toHaveBeenCalledOnce();
  expect(sendBatch.mock.calls[0]![1].items).toHaveLength(20);
  expect(oldSend).not.toHaveBeenCalled();
});

it('retries an attempted new batch after a 404 without encoding it again for an older replica', async () => {
  const { target } = harness();
  const oldSend = vi.fn<ConstructorParameters<typeof PluginUsageBuckets>[0]['send']>(
    async (_target, rows) => ({ accepted: rows.map(({ eventId, count }) => ({ eventId, count })), duplicate: [], rejected: [] }),
  );
  const sendBatch = vi.fn<NonNullable<ConstructorParameters<typeof PluginUsageBuckets>[0]['sendBatch']>>()
    .mockRejectedValueOnce({ statusCode: 404 }).mockImplementation(async (_target, body) => ({
      format: 'usage-batch-v1', family: 'usage', accepted: body.items.map(item => item.eventId), duplicate: [], rejected: [],
    }));
  let supportsBatch = true;
  const queue = new PluginUsageBuckets({ scope: () => 'owner', jitter: () => 0, send: oldSend, sendBatch,
    resolveEncoding: async () => ({ format: 'usage-buckets-v2', batch: supportsBatch }) });
  queue.add(queue.admit(), 'plugin-one', target, 'first', Date.now());
  await vi.advanceTimersByTimeAsync(2010);
  const first = sendBatch.mock.calls[0]![1];
  supportsBatch = false;
  queue.add(queue.admit(), 'plugin-two', target, 'fresh', Date.now());
  await vi.advanceTimersByTimeAsync(40_000);
  expect(sendBatch.mock.calls[1]![1]).toEqual(first);
  expect(oldSend.mock.calls.flatMap(([, rows]) => rows.map(row => row.releaseId))).toEqual(['fresh']);
  expect(oldSend.mock.calls.flatMap(([, rows]) => rows.map(row => row.eventId))).not.toContain(first.items[0]!.eventId);
});

it('does not revive an attempted increment after monotonic expiration during a wall clock rollback', async () => {
  const { queue, send, target } = harness();
  send.mockImplementationOnce(async () => { throw { statusCode: 429, retryAt: Date.now() + 31 * 60_000 }; });
  queue.add(queue.admit(), 'subject', target, 'first', Date.now());
  await vi.advanceTimersByTimeAsync(2010);
  expect(send).toHaveBeenCalledOnce();
  vi.setSystemTime(Date.now() - 60 * 60_000);
  await vi.advanceTimersByTimeAsync(32 * 60_000);
  expect(send).toHaveBeenCalledOnce();
});

it('skips unsupported v1 panels without losing a different plugin’s next tool', async () => {
  const { queue, target, send } = harness(async () => ({ format: 'usage-buckets-v1' }));
  const admission = queue.admit();
  queue.add(admission, 'first', target, 'panel', Date.now(), 'panel');
  queue.add(admission, 'second', { ...target, pluginId: 'second' }, 'tool', Date.now(), 'tool');
  await vi.advanceTimersByTimeAsync(10_000);
  expect(send.mock.calls.map(([to, rows]) => [to.pluginId, rows.map(row => row.releaseId)])).toEqual([['second', ['tool']]]);
});

it('closes all pending Host outcomes at the first shared bucket deadline', async () => {
  const { target, send } = harness();
  const queue = new PluginUsageBuckets({ scope: () => 'owner', send, fixedBucketWindow: true, jitter: () => 0,
    resolveEncoding: async () => ({ format: 'usage-buckets-v2', failedCount: true }) });
  const admission = queue.admit();
  queue.add(admission, 'same', target, 'release', Date.now(), 'execution');
  await vi.advanceTimersByTimeAsync(540_000);
  const expire = vi.fn();
  const finish = queue.add(admission, 'same', target, 'release', Date.now(), 'tool', 'user', undefined, expire);
  await vi.advanceTimersByTimeAsync(120_000);
  finish!(1);
  expect(expire).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0]![1].map(row => row.count)).toEqual([1, 1]);
  expect(send.mock.calls[0]![1][1]).not.toHaveProperty('failedCount');
  await vi.advanceTimersByTimeAsync(600_000);
  expect(send).toHaveBeenCalledOnce();
});

it.each([0, 599_900])('keeps new Host calls out of an older window still waiting for its send slot (offset %i)', async offset => {
  const { target, send } = harness();
  vi.setSystemTime(602_000);
  const queue = new PluginUsageBuckets({ scope: () => 'owner', send, fixedBucketWindow: true, jitter: () => 0,
    resolveEncoding: async () => ({ format: 'usage-buckets-v2', failedCount: true }) });
  const admission = queue.admit();
  const second = { ...target, pluginId: 'second' };
  queue.add(admission, 'first', target, 'release', Date.now(), 'execution');
  await vi.advanceTimersByTimeAsync(offset);
  queue.add(admission, 'second', second, 'release', Date.now(), 'tool', 'user', 0);
  await vi.advanceTimersByTimeAsync(600_500 - offset);
  const finish = queue.add(admission, 'second', second, 'release', Date.now(), 'tool', 'user', undefined, vi.fn());
  finish!(0);
  await vi.advanceTimersByTimeAsync(599_999);
  expect(send.mock.calls.map(([to, rows]) => [to.pluginId, rows.map(row => row.count)])).toEqual([
    ['plugin', [1]], ['second', [1]],
  ]);
  await vi.advanceTimersByTimeAsync(1);
  expect(send).toHaveBeenCalledTimes(3);
  expect(send.mock.calls[2]![0]).toEqual(second);
  expect(send.mock.calls[2]![1]).toMatchObject([{ count: 1, failedCount: 0 }]);
});

it('keeps a full Host batch pending until its fixed deadline', async () => {
  const { target, send } = harness();
  const queue = new PluginUsageBuckets({ scope: () => 'owner', send, fixedBucketWindow: true, jitter: () => 0 });
  const admission = queue.admit();
  for (let n = 0; n < 100; n++) queue.add(admission, 'subject', target, String(n), Date.now());
  await vi.advanceTimersByTimeAsync(599_999);
  expect(send).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0]![1]).toHaveLength(100);
});

it('uses its granted send slot before an install can age a fresh unsent increment out of the same bucket', async () => {
  const { target, send } = harness();
  const scheduler = new PluginUsageSendScheduler();
  const queue = new PluginUsageBuckets({ scope: () => 'owner', send, scheduler, jitter: () => 0,
    resolveEncoding: async () => {
      scheduler.schedule({}, { root: target.serverRoot, mode: 'install', at: performance.now(),
        run: () => scheduler.startPost(target.serverRoot, 'install') });
      return { format: 'usage-buckets-v2' };
    } });
  const admission = queue.admit();
  scheduler.pause(target.serverRoot, 1_799_900);
  queue.add(admission, 'same', target, 'v1', Date.now());
  await vi.advanceTimersByTimeAsync(480_000);
  queue.add(admission, 'same', target, 'v1', Date.now());
  await vi.advanceTimersByTimeAsync(1_330_000);
  expect(send.mock.calls.flatMap(([, rows]) => rows.map(row => row.count))).toEqual([2]);
});
