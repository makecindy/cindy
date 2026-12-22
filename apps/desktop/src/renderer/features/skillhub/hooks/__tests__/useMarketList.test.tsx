// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { MARKET_PAGE_SIZE, useMarketList } from '../useMarketList';

const mocks = vi.hoisted(() => ({ skills: [] as SkillhubSkill[], listMarket: vi.fn(), t: (key: string) => key }));
vi.mock('../useSkillhub', () => ({ useSkillhub: () => ({ skills: mocks.skills }) }));
vi.mock('react-i18next', async (original) => ({
  ...await original<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: mocks.t, i18n: { language: 'en' } }),
}));
const item = {
  name: 'google-play-console', authorId: 'creator', authorName: 'Creator', isMine: true, isCreator: true,
  canManage: true, catalogScope: 'market', latestVersion: '1.0.1', publishedAt: '2026-09-20T00:00:00Z',
};
const page = { success: true, items: [item], nextCursor: 'next' };
function mount() { return renderHook(() => useMarketList('all', { initialScope: 'market' })); }
beforeEach(() => {
  setDataOwnerGeneration('owner-a', 1);
  mocks.skills = [];
  mocks.listMarket.mockReset().mockResolvedValue(page);
  vi.stubGlobal('electronAPI', { skillhub: { listMarket: mocks.listMarket } });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it.each(['error', 'throw'])('preserves loaded data on refresh failure (%s), then retries without re-entering', async (failure) => {
  const hook = mount();
  await waitFor(() => expect(hook.result.current.items).toHaveLength(1));
  if (failure === 'error') mocks.listMarket.mockResolvedValueOnce({ success: false, error: 'RATE_LIMITED' });
  else mocks.listMarket.mockRejectedValueOnce(new Error('RATE_LIMITED'));
  act(() => hook.result.current.reload());
  await waitFor(() => expect(hook.result.current.error).toBe('RATE_LIMITED'));
  expect(hook.result.current.items[0]?.name).toBe(item.name);
  expect(hook.result.current.hasMore).toBe(true);
  mocks.listMarket.mockResolvedValueOnce({ ...page, items: [{ ...item, latestVersion: '1.0.2' }] });
  act(() => hook.result.current.reload());
  await waitFor(() => expect(hook.result.current.items[0]?.latestVersion).toBe('1.0.2'));
  expect(hook.result.current.error).toBeNull();
});

it('exposes pagination failures while keeping the current page', async () => {
  const hook = mount();
  await waitFor(() => expect(hook.result.current.items).toHaveLength(1));
  mocks.listMarket.mockResolvedValueOnce({ success: false, error: 'RATE_LIMITED' });
  await act(() => hook.result.current.loadMore());
  expect(hook.result.current.error).toBe('RATE_LIMITED');
  expect(hook.result.current.items).toHaveLength(1);
});

it('does not retain another filter or account list when the next request fails', async () => {
  const hook = mount();
  await waitFor(() => expect(hook.result.current.items).toHaveLength(1));
  mocks.listMarket.mockResolvedValue({ success: false, error: 'offline' });
  act(() => hook.result.current.setCategoryFilter('new-category'));
  await waitFor(() => expect(hook.result.current.error).toBe('offline'));
  expect(hook.result.current.items).toEqual([]);
  mocks.listMarket.mockResolvedValue(page);
  act(() => hook.result.current.reload());
  await waitFor(() => expect(hook.result.current.items).toHaveLength(1));
  mocks.listMarket.mockResolvedValue({ success: false, error: 'offline' });
  setDataOwnerGeneration('owner-b', 2);
  hook.rerender();
  expect(hook.result.current.items).toEqual([]);
  await waitFor(() => expect(hook.result.current.error).toBe('offline'));
  expect(hook.result.current.items).toEqual([]);
});

it('ignores a stale reply from a previous account', async () => {
  let finish!: (value: typeof page) => void;
  mocks.listMarket.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const hook = mount();
  setDataOwnerGeneration('owner-b', 2);
  await act(async () => finish(page));
  mocks.listMarket.mockImplementationOnce(() => new Promise(() => {}));
  hook.rerender();
  expect(hook.result.current.items).toEqual([]);
});

it('derives download updates for the native author copy using list metadata only', async () => {
  mocks.skills = [{
    id: 'authored', kind: 'skill', name: 'local-folder', registrySkillName: item.name,
    absolutePath: '/skills/google-play-console', scope: 'global',
    registryEntry: { version: '1.0.0', origin: 'published', authorId: item.authorId },
  } as SkillhubSkill];
  const hook = mount();
  await waitFor(() => expect(hook.result.current.items[0]).toMatchObject({
    isCreator: true, updateAvailable: true, installedLocally: true,
    installedAbsolutePath: '/skills/google-play-console', installedVersion: '1.0.0',
  }));
  expect(mocks.listMarket).toHaveBeenCalledTimes(1);
});

it.each([
  { isCreator: false }, { isCreator: undefined }, { canManage: false }, { authorId: 'someone-else' },
])('does not merge an unrelated native author copy (%j)', async (overrides) => {
  mocks.skills = [{
    kind: 'skill', name: item.name, absolutePath: '/skills/other', scope: 'global',
    registryEntry: { version: '1.0.0', origin: 'published', authorId: item.authorId },
  } as SkillhubSkill];
  mocks.listMarket.mockResolvedValue({ ...page, items: [{ ...item, ...overrides }] });
  const hook = mount();
  await waitFor(() => expect(hook.result.current.items).toHaveLength(1));
  expect(hook.result.current.items[0]).toMatchObject({ installedLocally: false, updateAvailable: false });
});

it('lists only my own skills under the managed filter and keeps paging past colleagues', async () => {
  const colleague = { ...item, name: 'colleague-skill', authorId: 'colleague', isCreator: false };
  mocks.listMarket
    .mockReset()
    .mockResolvedValueOnce({ success: true, items: [colleague, item], nextCursor: '2' })
    .mockResolvedValueOnce({ success: true, items: [{ ...colleague, name: 'colleague-two' }], nextCursor: '3' })
    .mockResolvedValueOnce({ success: true, items: [{ ...item, name: 'my-second-skill' }], nextCursor: null });
  const hook = renderHook(() => useMarketList('mine', { initialScope: 'market' }));
  await waitFor(() => expect(hook.result.current.loading).toBe(false));
  expect(hook.result.current.items.map((skill) => skill.name)).toEqual([item.name, 'my-second-skill']);
  expect(hook.result.current.hasMore).toBe(false);
  expect(mocks.listMarket).toHaveBeenCalledTimes(3);
  expect(mocks.listMarket.mock.calls.every(([params]) => params.mine === true)).toBe(true);
});

it('still shows colleagues\' skills outside the managed filter', async () => {
  const colleague = { ...item, name: 'colleague-skill', authorId: 'colleague', isMine: false, isCreator: false };
  mocks.listMarket.mockReset().mockResolvedValue({ success: true, items: [colleague, item], nextCursor: null });
  const hook = mount();
  await waitFor(() => expect(hook.result.current.items).toHaveLength(2));
});

it('stops filling the creator page if the server repeats a cursor', async () => {
  const colleague = { ...item, name: 'colleague-skill', isCreator: false };
  mocks.listMarket
    .mockReset()
    .mockResolvedValueOnce({ success: true, items: [colleague], nextCursor: '2' })
    .mockResolvedValueOnce({ success: true, items: [item], nextCursor: '2' })
    .mockResolvedValue({ success: true, items: [], nextCursor: null });
  const hook = renderHook(() => useMarketList('mine', { initialScope: 'market' }));
  await waitFor(() => expect(hook.result.current.loading).toBe(false));
  expect(hook.result.current.items.map((skill) => skill.name)).toEqual([item.name]);
  expect(hook.result.current.hasMore).toBe(false);
  expect(mocks.listMarket).toHaveBeenCalledTimes(2);
});

it('stops filling a creator page after a filter change and keeps the replacement list', async () => {
  const first = Promise.withResolvers<typeof page>();
  const other = { ...item, name: 'new-filter', isCreator: false };
  mocks.listMarket.mockResolvedValueOnce(first.promise)
    .mockResolvedValue({ success: true, items: [other], nextCursor: null });
  const hook = renderHook(() => useMarketList('mine', { initialSearchQuery: 'switch-filter' }));
  act(() => hook.result.current.setVisibility('all'));
  await waitFor(() => expect(hook.result.current.items[0]?.name).toBe(other.name));
  await act(async () => first.resolve(page));
  expect(mocks.listMarket.mock.calls.map(([params]) => params.mine)).toEqual([true, false]);
  expect(hook.result.current.items.map(skill => skill.name)).toEqual([other.name]);
});

it('does not fetch another cursor after unmounting during load more', async () => {
  const next = Promise.withResolvers<typeof page>();
  const items = Array.from({ length: MARKET_PAGE_SIZE }, (_, i) => ({ ...item, name: 'owned-' + i }));
  mocks.listMarket.mockResolvedValueOnce({ ...page, items }).mockResolvedValueOnce(next.promise)
    .mockResolvedValue({ success: true, items: [], nextCursor: null });
  const hook = renderHook(() => useMarketList('mine', { initialSearchQuery: 'unmount-more' }));
  await waitFor(() => expect(hook.result.current.hasMore).toBe(true));
  let loading!: Promise<void>;
  act(() => { loading = hook.result.current.loadMore(); });
  hook.unmount();
  next.resolve({ ...page, nextCursor: 'unused' });
  await loading;
  expect(mocks.listMarket.mock.calls.map(([params]) => params.cursor)).toEqual([undefined, 'next']);
});
