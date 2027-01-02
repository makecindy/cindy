import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SessionInboxFacts } from '../../localDb/sessionInboxFacts';
import { InboxFactsCache } from '../inboxFactsCache';

const active: SessionInboxFacts = { status: 'active', kind: 'task' };
const archived: SessionInboxFacts = { status: 'archived', kind: 'task' };

function setup() {
  const reads: Array<{ ids: readonly string[] } & PromiseWithResolvers<ReadonlyMap<string, SessionInboxFacts>>> = [];
  const onReadFailed = vi.fn();
  const onReadRecovered = vi.fn();
  const cache = new InboxFactsCache({
    read: (ids) => {
      const read = { ids, ...Promise.withResolvers<ReadonlyMap<string, SessionInboxFacts>>() };
      reads.push(read);
      return read.promise;
    },
    databaseEpoch: () => 1,
    refresh: () => cache.sync(sync.mock.lastCall![0]),
    onChanged: vi.fn(),
    onReadFailed,
    onReadRecovered,
  });
  const sync = vi.spyOn(cache, 'sync');
  return { cache, reads, onReadFailed, onReadRecovered };
}

const settle = () => vi.advanceTimersByTimeAsync(0);
const wanted = (...ids: string[]) => new Map(ids.map((id) => [id, 'running']));

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

it.each(['other-succeeds-first', 'other-succeeds-last'] as const)(
  'retries a failed read once on its own when an unrelated read succeeds (%s)', async (order) => {
    const { cache, reads, onReadRecovered } = setup();
    cache.sync(wanted('x'));
    cache.sync(wanted('x', 'y'));
    expect(reads.map((read) => read.ids)).toEqual([['x'], ['y']]);
    const settleOther = () => reads[1]!.resolve(new Map([['y', active]]));
    if (order === 'other-succeeds-first') { settleOther(); await settle(); }
    reads[0]!.reject(new Error('refused'));
    await settle();
    if (order === 'other-succeeds-last') { settleOther(); await settle(); }
    cache.sync(wanted('x', 'y'));
    expect(reads).toHaveLength(2);
    expect(onReadRecovered).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(500);
    expect(reads.map((read) => read.ids)).toEqual([['x'], ['y'], ['x']]);
    reads[2]!.resolve(new Map([['x', archived]]));
    await settle();
    expect([cache.get('x'), cache.get('y')]).toEqual([archived, active]);
    cache.reset();
  });

it('does not delay the current read when a replaced one is refused', async () => {
  const { cache, reads } = setup();
  cache.sync(wanted('x'));
  cache.discard('x');
  cache.sync(wanted('x'));
  reads[0]!.reject(new Error('refused'));
  await settle();
  cache.sync(wanted('x', 'y'));
  expect(reads.map((read) => read.ids)).toEqual([['x'], ['x'], ['y']]);
  reads[1]!.resolve(new Map([['x', archived]]));
  await settle();
  expect(cache.get('x')).toEqual(archived);
  cache.reset();
});

it('reports a refusal streak once a minute and its end once', async () => {
  const { cache, reads, onReadFailed, onReadRecovered } = setup();
  cache.sync(wanted('x'));
  for (let second = 0; second < 50; second += 1) {
    reads.at(-1)!.reject(new Error('refused'));
    await vi.advanceTimersByTimeAsync(1_000);
  }
  expect(onReadFailed).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(10_000);
  reads.at(-1)!.reject(new Error('refused'));
  await vi.advanceTimersByTimeAsync(10_000);
  expect(onReadFailed).toHaveBeenCalledTimes(2);
  reads.at(-1)!.resolve(new Map([['x', active]]));
  await settle();
  expect(onReadRecovered).toHaveBeenCalledTimes(1);
  expect(cache.get('x')).toEqual(active);
});

it('keeps backing off until the refused task itself is read', async () => {
  vi.spyOn(Math, 'random').mockReturnValue(1);
  const { cache, reads, onReadRecovered } = setup();
  cache.sync(wanted('x'));
  for (const delay of [500, 1_000]) {
    reads.at(-1)!.reject(new Error('refused'));
    await vi.advanceTimersByTimeAsync(delay);
  }
  cache.sync(wanted('x', 'y'));
  expect(reads.map((read) => read.ids)).toEqual([['x'], ['x'], ['x'], ['y']]);
  reads[3]!.resolve(new Map([['y', active]]));
  await settle();
  expect(onReadRecovered).not.toHaveBeenCalled();
  reads[2]!.reject(new Error('refused'));
  await vi.advanceTimersByTimeAsync(1_999);
  expect(reads).toHaveLength(4);
  await vi.advanceTimersByTimeAsync(1);
  expect(reads).toHaveLength(5);
  reads[4]!.resolve(new Map([['x', active]]));
  await settle();
  expect(onReadRecovered).toHaveBeenCalledExactlyOnceWith({ attempts: 3 });
});

it('starts over from the shortest delay once the refused task is no longer needed', async () => {
  vi.spyOn(Math, 'random').mockReturnValue(1);
  const { cache, reads, onReadRecovered } = setup();
  cache.sync(wanted('x'));
  for (const delay of [500, 1_000]) {
    reads.at(-1)!.reject(new Error('refused'));
    await vi.advanceTimersByTimeAsync(delay);
  }
  cache.sync(wanted('y'));
  reads[3]!.reject(new Error('refused'));
  await vi.advanceTimersByTimeAsync(500);
  expect(reads.map((read) => read.ids)).toEqual([['x'], ['x'], ['x'], ['y'], ['y']]);
  expect(onReadRecovered).not.toHaveBeenCalled();
  cache.reset();
});

it('reads new tasks right away when the refused one leaves during its delay', async () => {
  vi.spyOn(Math, 'random').mockReturnValue(1);
  const { cache, reads, onReadRecovered } = setup();
  cache.sync(wanted('x'));
  for (const delay of [500, 1_000, 0]) {
    reads.at(-1)!.reject(new Error('refused'));
    await vi.advanceTimersByTimeAsync(delay);
  }
  cache.sync(wanted('y'));
  expect(reads.map((read) => read.ids)).toEqual([['x'], ['x'], ['x'], ['y']]);
  reads[3]!.resolve(new Map([['y', active]]));
  await vi.advanceTimersByTimeAsync(10_000);
  expect(reads).toHaveLength(4);
  expect(onReadRecovered).not.toHaveBeenCalled();
});

it('reports a different cause even while refusals are being throttled', async () => {
  const { cache, reads, onReadFailed } = setup();
  const failure = (code: string) => new Error(`Failed query ${reads.length}`, { cause: Object.assign(new Error('db'), { code }) });
  cache.sync(wanted('x'));
  for (const code of ['DB_TRANSPORT_NOT_SENT', 'DB_TRANSPORT_NOT_SENT', 'SQLITE_IOERR', 'SQLITE_IOERR']) {
    reads.at(-1)!.reject(failure(code));
    await vi.advanceTimersByTimeAsync(5_000);
  }
  expect(onReadFailed.mock.calls.map(([error]) => error.cause.code)).toEqual(['DB_TRANSPORT_NOT_SENT', 'SQLITE_IOERR']);
  cache.reset();
});

it('re-reads only the edited task right away during the delay, once per edit', async () => {
  vi.spyOn(Math, 'random').mockReturnValue(1);
  const { cache, reads } = setup();
  cache.sync(wanted('x', 'y'));
  reads[0]!.reject(new Error('refused'));
  await settle();
  cache.discard('x');
  cache.sync(wanted('x', 'y', 'z'));
  expect(reads.map((read) => read.ids)).toEqual([['x', 'y'], ['x']]);
  reads[1]!.reject(new Error('refused'));
  await settle();
  cache.sync(wanted('x', 'y', 'z'));
  expect(reads).toHaveLength(2);

  await vi.advanceTimersByTimeAsync(500);
  expect(reads.map((read) => read.ids)).toEqual([['x', 'y'], ['x'], ['x', 'y', 'z']]);
  cache.reset();
});

it('re-reads an edited task right away when the batch it left is refused', async () => {
  const { cache, reads } = setup();
  cache.sync(wanted('x', 'y'));
  cache.sync(wanted('x', 'y', 'z'));
  cache.discard('x');
  cache.sync(wanted('x', 'y', 'z'));
  expect(reads.map((read) => read.ids)).toEqual([['x', 'y'], ['z']]);
  reads[0]!.reject(new Error('refused'));
  await settle();
  expect(reads.map((read) => read.ids)).toEqual([['x', 'y'], ['z'], ['x']]);
  reads[2]!.resolve(new Map([['x', archived]]));
  await settle();
  expect(cache.get('x')).toEqual(archived);
  expect(reads).toHaveLength(3);
  cache.reset();
});
