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
    onChanged: vi.fn(),
    onReadFailed,
    onReadRecovered,
  });
  return { cache, reads, onReadFailed, onReadRecovered };
}

const settle = () => vi.advanceTimersByTimeAsync(0);
const wanted = (...ids: string[]) => new Map(ids.map((id) => [id, 'running']));

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it.each(['other-succeeds-first', 'other-succeeds-last'] as const)(
  'retries a failed read once on its own when an unrelated read succeeds (%s)', async (order) => {
    const { cache, reads } = setup();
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
  reads.at(-1)!.resolve(new Map([['x', active]]));
  await settle();
  expect(onReadRecovered).toHaveBeenCalledTimes(1);
  expect(cache.get('x')).toEqual(active);
});
