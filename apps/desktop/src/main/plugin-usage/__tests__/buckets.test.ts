import { afterEach, expect, it, vi } from 'vitest';
import type { PluginUsageBucketFormat } from '@cindy/plugin-protocol';
import { PluginUsageBuckets } from '../buckets.js';

afterEach(() => vi.useRealTimers());

it('flushes accepted V3 counts without mixing purposes or known and unknown outcomes on normal quit', async () => {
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
  await queue.flush();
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
  await vi.advanceTimersByTimeAsync(599_999);
  expect(send).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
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

it('drains the initial multi-plugin backlog before exit and keeps unfinished tools observable', async () => {
  const { queue, send, target } = harness(async () => ({ format: 'usage-buckets-v3' }));
  const admission = queue.admit();
  for (const pluginId of ['one', 'two', 'three', 'four']) queue.add(admission, pluginId, { ...target, pluginId }, 'r', 10);
  const settle = queue.add(admission, 'one', { ...target, pluginId: 'one' }, 'r', 10, 'tool', 'user', undefined, vi.fn());
  await vi.advanceTimersByTimeAsync(1_000);
  expect(send).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(3_000);
  expect(send.mock.calls.map(([entry]) => entry.pluginId)).toEqual(['one', 'two', 'three', 'four']);
  settle?.(1);
  await vi.advanceTimersByTimeAsync(1_000);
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

it('keeps the send interval while explicitly draining a second plugin', async () => {
  const { queue, send, target } = harness(async () => ({ format: 'usage-buckets-v3' }));
  const admission = queue.admit();
  for (const pluginId of ['one', 'two']) queue.add(admission, pluginId, { ...target, pluginId }, 'r', 10);
  const closing = queue.flush().finally(() => queue.stop());
  await vi.advanceTimersByTimeAsync(999);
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

it('renegotiates unsent rows without hot-looping when one V3 batch gets a bad request', async () => {
  let format: PluginUsageBucketFormat = 'usage-buckets-v3';
  const { queue, send, add } = harness(async () => ({ format }));
  send.mockImplementation(async (_target, rows) => {
    if (rows[0]!.releaseId === 'r0') throw { statusCode: 400 };
    return { accepted: rows, duplicate: [], rejected: [] };
  });
  for (let i = 0; i < 105; i++) add('r' + i);
  await vi.advanceTimersByTimeAsync(605_000);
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
  await vi.advanceTimersByTimeAsync(600_000);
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
    send.mockRejectedValueOnce({ statusCode: 400 });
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
  await vi.advanceTimersByTimeAsync(1_001);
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

it('retries locked increments after disconnect and discards old work on a region change', async () => {
  const { add, queue, send, setScope } = harness();
  send.mockRejectedValueOnce(new Error('offline'));
  add('v1');
  await vi.advanceTimersByTimeAsync(600_000);
  add('v1');
  await vi.advanceTimersByTimeAsync(60_000);
  expect(send.mock.calls[1]![1]).toEqual(send.mock.calls[0]![1]);
  setScope('owner:cn');
  queue.admit();
  add('v2');
  await vi.advanceTimersByTimeAsync(600_000);
  expect(send.mock.calls.map(([, rows]) => rows.map(row => row.releaseId))).toEqual([['v1'], ['v1'], ['v2']]);
});

it('honors Retry-After and retires only known terminal rejections', async () => {
  const { add, send } = harness();
  send.mockImplementationOnce(async () => { throw { retryAt: Date.now() + 90_000 }; });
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
  await vi.advanceTimersByTimeAsync(689_999);
  expect(send).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(send.mock.calls[1]![1]).toEqual(send.mock.calls[0]![1]);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(send.mock.calls[2]![1]).toEqual(send.mock.calls[0]![1].slice(1));
});
