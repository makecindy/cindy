import { describe, expect, it, vi } from 'vitest';
import { createCompanionStore, readCompanionKeyVersions, readCompanionRowsWithVersions, STORE_OFF_RETRY_MS } from '../store.js';
import type { CompanionApi } from '../types.js';
import { rejection } from './fakes.js';

const actor = 'actor-1';
const entry = (key: string, revision: number) => ({
  key, revision, hash: `hash-${revision}`, size: 1, deleted: false, value: key,
});
const methods = ['revisions', 'values'] as const;

function paginatedStore(pages: Array<{ cursor: unknown; hasMore: boolean; entries?: ReturnType<typeof entry>[] }>, enabled = () => true) {
  const requests: string[] = [];
  const routes: string[] = [];
  const api: CompanionApi = async <T>(route: string, method?: string, _body?: unknown, actorId?: string) => {
    expect(method).toBe('GET');
    expect(actorId).toBe(actor);
    routes.push(route);
    if (route.startsWith('/preferences')) return [] as T;
    const query = new URLSearchParams(route.split('?')[1]);
    requests.push(query.get('after') ?? '');
    const page = pages.at(requests.length - 1);
    return (page ? { entries: [], ...page } : { entries: [], hasMore: false }) as T;
  };
  return { store: createCompanionStore(api, { enabled }), api, requests, routes };
}

describe.each(methods)('companion store %s pagination', method => {
  it.each([
    { cursors: ['0'], requests: ['0'] },
    { cursors: ['c1', 'c1'], requests: ['0', 'c1'] },
    { cursors: ['c1', 'c2', 'c1'], requests: ['0', 'c1', 'c2'] },
    { cursors: [''], requests: ['0'] },
    { cursors: [1], requests: ['0'] },
    { cursors: [undefined], requests: ['0'] },
  ])('rejects progress cursor $cursors on the offending page', async ({ cursors, requests: expected }) => {
    const { store, requests } = paginatedStore(cursors.map((cursor, i) => ({
      cursor, hasMore: true, entries: [entry(`key-${i}`, i + 1)],
    })));
    await expect(store[method](actor)).rejects.toThrow('COMPANION_STORE_CURSOR_INVALID');
    expect(requests).toEqual(expected);
    expect(store.active()).toBe(true);
    await expect(store[method](actor)).resolves.toEqual(method === 'values' ? [] : new Map());
    expect(requests).toEqual([...expected, '0']);
  });

  it.each(['c2', ''])('merges three pages and ignores the terminal cursor (%s)', async cursor => {
    const { store, requests } = paginatedStore([
      { cursor: 'c1', hasMore: true, entries: [entry('a', 1)] },
      { cursor: 'c2', hasMore: true, entries: [entry('b', 2)] },
      { cursor, hasMore: false, entries: [entry('c', 3)] },
    ]);
    const result = await store[method](actor);
    expect(requests).toEqual(['0', 'c1', 'c2']);
    expect(result).toEqual(method === 'revisions'
      ? new Map(['a', 'b', 'c'].map((key, i) => [key, { revision: i + 1, hash: `hash-${i + 1}` }]))
      : ['a', 'b', 'c'].map((key, i) => ({ key, value: key, revision: i + 1 })));
  });
});

it.each(methods)('propagates %s cursor errors through the combined readers', async method => {
  const { store, api, requests, routes } = paginatedStore([
    { cursor: 'c1', hasMore: true, entries: [entry('a', 1)] },
    { cursor: 'c1', hasMore: true, entries: [entry('b', 2)] },
  ]);
  const read = method === 'revisions'
    ? readCompanionKeyVersions(api, store, actor, ['a'])
    : readCompanionRowsWithVersions(api, store, actor);
  await expect(read).rejects.toThrow('COMPANION_STORE_CURSOR_INVALID');
  expect(requests).toEqual(['0', 'c1']);
  expect(routes.some(route => route.startsWith('/preferences'))).toBe(false);
});

it('still cools down and recovers after a disabled store response', async () => {
  vi.useFakeTimers();
  try {
    let disabled = true;
    const api: CompanionApi = async <T>(route: string) => {
      if (route.startsWith('/preferences')) return [] as T;
      if (disabled) throw rejection(404, 'COMPANION_STORE_DISABLED');
      return { entries: [entry('a', 1)], cursor: '', hasMore: false } as T;
    };
    const store = createCompanionStore(api, { enabled: () => true });
    expect((await readCompanionKeyVersions(api, store, actor, ['a'])).get('a')).toEqual({
      prefRevision: 0, storeRevision: 0,
    });
    await vi.advanceTimersByTimeAsync(STORE_OFF_RETRY_MS - 1);
    expect(store.active()).toBe(false);
    disabled = false;
    await vi.advanceTimersByTimeAsync(1);
    expect(store.active()).toBe(true);
    expect((await readCompanionKeyVersions(api, store, actor, ['a'])).get('a')).toEqual({
      prefRevision: 0, storeRevision: 1,
    });
  } finally {
    vi.useRealTimers();
  }
});
