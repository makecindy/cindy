/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createRef, isValidElement } from 'react';
import type { PluginMarketItem, PluginMarketPage, PluginMarketQuery } from '../../../../shared/pluginMarket';
import type { InstalledGhost } from '../../../../shared/ghost';
import { emptyPluginBrowserCache, PluginCatalogBrowser } from '../PluginCatalogBrowser';
import { GhostPluginIcon } from '../GhostPluginIcon';
import type { PluginCatalogFilter } from '../lib/pluginMarketPresentation';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
let readVisibleRange: ((first: number, last: number) => void) | undefined;
let renderedGrid: Parameters<typeof import('../PluginVirtualGrid').PluginVirtualGrid>[0] | undefined;
let restoredIndex: number | undefined;
vi.mock('../PluginVirtualGrid', async importOriginal => {
  const actual = await importOriginal<typeof import('../PluginVirtualGrid')>();
  return { ...actual, PluginVirtualGrid: (props: Parameters<typeof actual.PluginVirtualGrid>[0]) => {
    readVisibleRange = props.onRange;
    renderedGrid = props;
    if (props.cache?.restore?.index !== undefined) restoredIndex = props.cache.restore.index;
    return <actual.PluginVirtualGrid {...props} />;
  } };
});
const intersections = new Set<() => void>();
beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView = vi.fn();
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) { return this.tagName === 'MAIN' ? 800 : 150; });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return new DOMRect(0, this.tagName === 'MAIN' ? 0 : -(this.closest('main')?.scrollTop ?? 0), 800, this.offsetHeight);
  });
  vi.stubGlobal('IntersectionObserver', class {
    callback: () => void;
    constructor(callback: (entries: unknown[]) => void) { this.callback = () => callback([{ isIntersecting: true }]); }
    observe() { intersections.add(this.callback); }
    disconnect() { intersections.delete(this.callback); }
  });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); intersections.clear(); vi.unstubAllGlobals(); vi.useRealTimers(); readVisibleRange = undefined; renderedGrid = undefined; restoredIndex = undefined; });

function item(index: number): PluginMarketItem {
  return { pluginId: `plugin-${index}`, ghostId: `tool-${index}`, name: `Tool ${index}`, description: null,
    author: null, scope: 'public', publisherKind: 'official', organizationId: null, defaultInstall: false, releaseId: `release-${index}`,
    version: '1.0.0', publishedAt: '2026-11-01T00:00:00Z', icon: null, installState: 'not-installed', enabled: null,
    sourceType: 'server', sourceMarketName: null };
}
function page(start: number, total = 120): PluginMarketPage {
  return { items: Array.from({ length: Math.min(10, total - start) }, (_, i) => item(start + i)),
    counts: start ? null : { all: total, public: total, organization: 0, personal: 0, custom: 0 },
    nextCursor: start + 10 < total ? String(start + 10) : null,
    customSourceNames: [], unavailableCustomSourceNames: [], unavailableReason: null };
}
function fixture(loadPage: (query: PluginMarketQuery) => Promise<PluginMarketPage>,
  renderItem: Parameters<typeof PluginCatalogBrowser>[0]['renderItem'] = item => <article>{item.name}</article>) {
  const cache = { current: emptyPluginBrowserCache() };
  const scroll = createRef<HTMLElement | null>();
  const view = (query = '', visible = true, scope: PluginCatalogFilter = 'all', revision = 'revision', installedGhosts?: InstalledGhost[], installedItems?: PluginMarketItem[], ownerKey = 'owner', reader = loadPage, online = true, catalogKey = '') => <main ref={scroll}><PluginCatalogBrowser cacheRef={cache}
    ownerKey={ownerKey} catalogKey={catalogKey} revision={revision} query={query} scope={scope} onScope={() => {}}
    visible={visible} showOrganization={false} scrollRef={scroll} loadPage={reader} online={online}
    installedGhosts={installedGhosts} installedItems={installedItems}
    renderItem={renderItem} /></main>;
  return { cache, view };
}

function sourceChoice(name: RegExp) {
  return within(screen.getByRole('radiogroup', { name: 'settings.ghosts.page.filtersAria' })).getByRole('radio', { name });
}

it('uses the existing bounded browsing batch for all sources while keeping search compact', async () => {
  const load = vi.fn(async (input: PluginMarketQuery): Promise<PluginMarketPage> => {
    const start = Number(input.cursor ?? 0), end = Math.min(400, start + input.limit!);
    return { ...page(0, 400), items: input.counts ? [] : Array.from({ length: end - start }, (_, index) => item(start + index)),
      nextCursor: end < 400 ? String(end) : null };
  });
  const { cache, view } = fixture(load);
  const mounted = render(view());
  await screen.findByText('Tool 0');
  expect(cache.current.pages.get(0)).toHaveLength(100);
  expect(screen.getAllByRole('article').length).toBeLessThan(30);
  fireEvent.scroll(screen.getByRole('main'), { target: { scrollTop: 5400 } });
  fireEvent.scroll(screen.getByRole('main'), { target: { scrollTop: 5400 } });
  await waitFor(() => expect(cache.current.last).toBe(1));
  expect(load.mock.calls.filter(([input]) => !input.counts).map(([input]) => [input.cursor, input.limit]))
    .toEqual([[null, 100], ['100', 100]]);
  mounted.rerender(view('Tool'));
  await waitFor(() => expect(load).toHaveBeenCalledWith(expect.objectContaining({ query: 'Tool', cursor: null, limit: 10, counts: false })));
});

it('lists plugins the organization added in the team tab and counts them with the organization\'s own', async () => {
  const own: PluginMarketItem = { ...item(0), name: 'Team Tool', scope: 'organization', organizationId: 'org-1', publisherKind: null };
  const added: PluginMarketItem = { ...item(1), name: 'Added Tool', organizationAdopted: true };
  const counts = { all: 5, public: 4, organization: 1, personal: 0, custom: 0, official: 4, community: 0 };
  const load = vi.fn(async (input: PluginMarketQuery): Promise<PluginMarketPage> => ({ ...page(0, 5),
    items: input.counts ? [] : input.scope === 'organization' ? [own, added] : [],
    counts: input.counts === false ? null : { ...counts, organizationAdopted: 1 }, nextCursor: null }));
  const { view } = fixture(load);
  const mounted = render(view('', true, 'organization'));
  await screen.findByText('Added Tool');
  screen.getByText('Team Tool');
  await waitFor(() => expect(sourceChoice(/origin\.organization/).textContent).toMatch(/2$/));
  expect(sourceChoice(/filterAll/).textContent).toMatch(/5$/);
  mounted.unmount();

  const older = vi.fn(async (input: PluginMarketQuery): Promise<PluginMarketPage> => ({ ...page(0, 5),
    items: input.counts ? [] : input.scope === 'organization' ? [own] : [], counts: input.counts === false ? null : counts, nextCursor: null }));
  render(fixture(older).view('', true, 'organization'));
  await screen.findByText('Team Tool');
  await waitFor(() => expect(sourceChoice(/origin\.organization/).textContent).toMatch(/1$/));
});

it('combines category and publisher across cursor pages and keeps unclassified plugins accessible', async () => {
  const load = vi.fn(async (input: PluginMarketQuery) => ({
    ...page(0, 3),
    items: input.cursor ? [{ ...item(2), ghostId: 'new-art-tool', marketCategory: 'creative' }] : [
      { ...item(0), ghostId: 'flux-draw', publisherKind: 'personal' as const }, item(1),
    ],
    nextCursor: input.cursor ? null : 'second',
  }));
  const { view } = fixture(load);
  render(view('', true, 'official'));
  await screen.findByText('Tool 1');
  const categories = within(screen.getByRole('radiogroup', { name: 'settings.ghosts.page.categories.label' }));
  fireEvent.click(categories.getByRole('radio', { name: 'settings.ghosts.page.categories.creative' }));
  expect(screen.queryByText('Tool 0')).toBeNull();
  expect(screen.queryByText('Tool 1')).toBeNull();
  expect(screen.queryByText('settings.ghosts.page.emptyFiltered')).toBeNull();
  act(() => intersections.forEach(show => show()));
  await screen.findByText('Tool 2');
  fireEvent.click(categories.getByRole('radio', { name: 'settings.ghosts.page.categories.other' }));
  await screen.findByText('Tool 1');
  expect(screen.queryByText('Tool 2')).toBeNull();
});

const sortLabel = 'settings.ghosts.page.marketSort.label';
const serverSorts = [
  { key: 'updated', label: '最近更新', metric: { kind: 'date', label: '更新时间' } },
  { key: 'trending', label: '最近热门', metric: { kind: 'count', label: '近 7 天热度' } },
  { key: 'downloads', label: '最多下载', metric: { kind: 'count', label: '下载次数' } },
] satisfies NonNullable<PluginMarketPage['sorts']>;
function sortedBy(input: PluginMarketQuery) {
  return input.sort ? { sort: input.sort === 'default' ? 'updated' : input.sort, sorts: serverSorts } : {};
}
function selectSort(name: string) {
  fireEvent.keyDown(screen.getByRole('combobox', { name: sortLabel }), { key: 'ArrowDown' });
  fireEvent.keyDown(screen.getByRole('option', { name }), { key: 'Enter' });
}

it.each(['s4.search', 'legacy-search'])('hides sorting in search with %s and restores the selected browsing sort', async cursor => {
  const load = vi.fn(async (input: PluginMarketQuery) => {
    const batch = page(input.cursor ? 10 : 0, input.query ? 12 : 1);
    if (input.counts) return batch;
    return { ...batch, ...sortedBy(input), nextCursor: batch.nextCursor ? cursor : null };
  });
  const { cache, view } = fixture(load, (row, metric) => <article>{row.name} · {metric?.label ?? 'no metric'}</article>);
  const mounted = render(view());
  await screen.findByText('Tool 0 · 近 7 天热度');
  selectSort('最多下载');
  await screen.findByText('Tool 0 · 下载次数');
  const list = cache.current;

  mounted.rerender(view('  Tool  '));
  expect(screen.queryByRole('combobox', { name: sortLabel })).toBeNull();
  expect(screen.queryByText('Tool 0 · 下载次数')).toBeNull();
  await waitFor(() => expect(cache.current.metadata).not.toBeNull());
  await act(async () => intersections.forEach(callback => callback()));
  await screen.findByText('Tool 10 · no metric');
  const search = cache.current;
  expect(JSON.parse(search.key)).toEqual([10, 'owner', '', 'Tool', 'all', 'auto']);

  mounted.rerender(view());
  expect(cache.current).toBe(list);
  expect(screen.getByRole('combobox', { name: sortLabel }).textContent).toBe('最多下载');
  expect(screen.getByText('Tool 0 · 下载次数')).toBeTruthy();
  mounted.rerender(view('Tool'));
  expect(cache.current).toBe(search);
  expect(screen.getByText('Tool 10 · no metric')).toBeTruthy();
  const reads = load.mock.calls.map(([input]) => input).filter(input => !input.counts);
  expect(reads.map(input => [input.query, input.sort, input.cursor, input.limit]))
    .toEqual([['', 'trending', null, 100], ['', 'downloads', null, 100], ['Tool', undefined, null, 10], ['Tool', undefined, cursor, 10]]);
  for (const request of reads.filter(input => input.query)) expect(request).not.toHaveProperty('sort');
  expect(load.mock.calls.filter(([input]) => input.counts).map(([input]) => [input.scope, input.sort, input.limit]))
    .toEqual([['all', undefined, 1], ['all', undefined, 1]]);
});

it('keeps hand-picked trending apart from automatic trending through a catalog remount', async () => {
  const load = vi.fn(async (input: PluginMarketQuery) => ({ ...page(0, 1), ...sortedBy(input),
    items: [{ ...item(0), name: `order ${input.sort}` }] }));
  const { cache, view } = fixture(load);
  const mounted = render(view());
  await screen.findByText('order trending');
  const automatic = cache.current;
  selectSort('最多下载');
  await screen.findByText('order downloads');
  selectSort('最近热门');
  await screen.findByText('order trending');
  const manual = cache.current;
  mounted.unmount();
  render(view());
  expect(cache.current).toBe(manual);
  expect(cache.current).not.toBe(automatic);
  expect(screen.getByText('order trending')).toBeTruthy();
  expect([...cache.current.variants!.keys()].map(key => JSON.parse(key))).toEqual(expect.arrayContaining([
    [100, 'owner', '', '', 'all', 'auto'], [100, 'owner', '', '', 'all', 'explicit:trending'],
  ]));
});

it('keeps downloads across browsing sources but resets it on each owner or catalog change', async () => {
  const load = vi.fn(async (input: PluginMarketQuery) => ({ ...page(0, 1), ...sortedBy(input),
    items: [{ ...item(0), name: `${input.scope} ${input.query} ${input.sort}` }] }));
  const { cache, view } = fixture(load);
  const mounted = render(view());
  await screen.findByText('all trending');
  selectSort('最多下载');
  await screen.findByText('all downloads');
  mounted.rerender(view('Tool', true, 'official'));
  await screen.findByText('public Tool undefined');
  mounted.rerender(view('', true, 'community'));
  await waitFor(() => expect(cache.current.metadata?.sort).toBe('downloads'));
  expect(JSON.parse(cache.current.key)).toEqual([100, 'owner', '', '', 'public', 'explicit:downloads']);
  mounted.rerender(view('', true, 'organization'));
  await screen.findByText('organization downloads');
  mounted.rerender(view('', true, 'organization', 'revision', undefined, undefined, 'next'));
  await screen.findByText('organization trending');
  selectSort('最多下载');
  await screen.findByText('organization downloads');
  mounted.rerender(view('', true, 'organization', 'revision', undefined, undefined, 'next', load, true, 'en'));
  await screen.findByText('organization trending');
  expect(cache.current.variants!.size).toBe(1);
  const previous = load.mock.calls.filter(([input]) => !input.counts).length;
  mounted.rerender(view('', true, 'organization', 'revision', undefined, undefined, 'next'));
  await waitFor(() => expect(load.mock.calls.filter(([input]) => !input.counts)).toHaveLength(previous + 1));
  expect(load.mock.calls.filter(([input]) => !input.counts).at(-1)?.[0]).toMatchObject({ scope: 'organization', sort: 'trending' });
  expect(load.mock.calls.filter(([input]) => !input.counts).slice(0, 5).map(([input]) => [input.scope, input.sort, input.limit]))
    .toEqual([['all', 'trending', 100], ['all', 'downloads', 100], ['public', undefined, 10], ['public', 'downloads', 100], ['organization', 'downloads', 10]]);
});

it.each(['updated', undefined] as const)('continues with an older server echo of %s and keeps the first-page request automatic', async echo => {
  const load = vi.fn(async (input: PluginMarketQuery) => ({ ...page(input.cursor ? 10 : 0, 12),
    ...(echo && !input.counts ? { sort: echo, sorts: serverSorts } : {}) }));
  const { cache, view } = fixture(load);
  render(view());
  await screen.findByText('Tool 0');
  expect(screen.queryByRole('combobox', { name: sortLabel })?.textContent).toBe(echo && '最近更新');
  await act(async () => intersections.forEach(callback => callback()));
  await screen.findByText('Tool 10');
  await act(async () => { await cache.current.refresh!({ force: true }); });
  expect(load.mock.calls.filter(([input]) => !input.counts).map(([input]) => [input.sort, input.cursor]))
    .toEqual([['trending', null], [echo ?? 'trending', '10'], ['trending', null], [echo ?? 'trending', '10']]);
  expect(screen.queryByText('settings.ghosts.market.unavailable')).toBeNull();
});

it('keeps the search cursor through custom-only pages and sends no sort for the custom source', async () => {
  const load = vi.fn(async (input: PluginMarketQuery) => {
    const start = Number(input.cursor ?? 0);
    const batch = page(start, 21);
    const custom = Boolean(start) || input.scope === 'custom';
    return { ...batch, ...(!input.counts && !custom ? sortedBy(input) : {}),
      items: custom ? batch.items.map(row => ({ ...row, sourceType: 'local-market' as const, sourceMarketName: 'Local' })) : batch.items,
      customSourceNames: ['Local'], nextCursor: input.scope === 'custom' ? null : batch.nextCursor };
  });
  const { cache, view } = fixture(load);
  const mounted = render(view('Tool'));
  await screen.findByText('Tool 0');
  for (const index of [1, 2]) {
    await act(async () => intersections.forEach(callback => callback()));
    await waitFor(() => expect(cache.current.last).toBe(index));
    expect(screen.queryByRole('combobox', { name: sortLabel })).toBeNull();
  }
  await act(async () => { await cache.current.refresh!({ force: true }); });
  const order = [[undefined, null], [undefined, '10'], [undefined, '20']];
  expect(load.mock.calls.filter(([input]) => !input.counts).map(([input]) => [input.sort, input.cursor])).toEqual([...order, ...order]);
  mounted.rerender(view('Tool', true, 'custom'));
  await waitFor(() => expect(load.mock.calls.filter(([input]) => !input.counts).at(-1)?.[0]).toMatchObject({ scope: 'custom', cursor: null }));
  expect(load.mock.calls.filter(([input]) => !input.counts).at(-1)?.[0].sort).toBeUndefined();
  expect(screen.queryByRole('combobox', { name: sortLabel })).toBeNull();
});

it('does not restore a selection from an offline cached echo', async () => {
  const load = vi.fn(async (input: PluginMarketQuery) => ({ ...page(0, 1), ...sortedBy(input) }));
  const { view } = fixture(load);
  const mounted = render(view('', true, 'all', 'revision', undefined, undefined, 'owner', load, false));
  await screen.findByText('Tool 0');
  expect(screen.queryByRole('combobox', { name: sortLabel })).toBeNull();
  mounted.unmount();
  render(view('', true, 'organization'));
  await waitFor(() => expect(load).toHaveBeenCalledWith(expect.objectContaining({ scope: 'organization', counts: false, sort: 'trending' })));
});

it('discards a sorted continuation after clearing search and committing a manual sort', async () => {
  let finish!: (result: PluginMarketPage) => void;
  const continuation = new Promise<PluginMarketPage>(resolve => { finish = resolve; });
  const load = vi.fn(async (input: PluginMarketQuery) => {
    if (input.counts) return page(0, 1);
    if (input.cursor) return continuation;
    const fields = sortedBy(input);
    return { ...page(0, input.query ? 12 : 1), ...fields,
      items: [{ ...item(0), name: `${fields.sort ?? 'relevance'} ${input.query || 'browse'}` }] };
  });
  const { cache, view } = fixture(load);
  const mounted = render(view());
  await screen.findByText('trending browse');
  mounted.rerender(view('old'));
  await screen.findByText('relevance old');
  await waitFor(() => expect(intersections.size).toBe(1));
  await act(async () => intersections.forEach(callback => callback()));
  await waitFor(() => expect(load).toHaveBeenCalledWith(expect.objectContaining({ query: 'old', counts: false, cursor: '10' })));
  mounted.rerender(view('queued'));
  mounted.rerender(view());
  selectSort('最多下载');
  await act(async () => finish({ ...page(10, 12), sort: 'relevance', items: [{ ...item(10), name: 'Obsolete continuation' }] }));
  await screen.findByText('downloads browse');
  expect(screen.queryByText('Obsolete continuation')).toBeNull();
  expect(cache.current.last).toBe(0);
  expect(load.mock.calls.filter(([input]) => !input.counts).map(([input]) => [input.query, input.sort, input.cursor]))
    .toEqual([['', 'trending', null], ['old', undefined, null], ['old', undefined, '10'], ['', 'downloads', null]]);
});

it.each([true, false])('restarts a rejected sorted continuation once across a server rollout (new cursor succeeds: %s)', async succeeds => {
  let upgraded = false;
  const load = vi.fn(async (input: PluginMarketQuery) => {
    if (input.counts) return page(0, 12);
    if (upgraded && input.cursor === 'old') throw new Error('[INVALID_PARAMS] invalid cursor');
    if (!succeeds && input.cursor === 'new') throw new Error('[PLUGIN_LIST_CHANGED] invalid cursor');
    const fields = sortedBy(input);
    return { ...page(input.cursor ? 10 : 0, 12), ...fields, nextCursor: input.cursor ? null : upgraded ? 'new' : 'old',
      items: [{ ...item(input.cursor ? 10 : 0), name: `${upgraded ? 'relevance' : 'updated'} ${input.cursor ? 'tail' : 'head'}` }] };
  });
  const { cache, view } = fixture(load);
  render(view('Tool'));
  await screen.findByText('updated head');
  upgraded = true;
  await act(async () => intersections.forEach(callback => callback()));
  if (succeeds) {
    await screen.findByText('relevance tail');
    expect(screen.queryByText('updated head')).toBeNull();
  } else {
    await screen.findByRole('button', { name: 'commonUi.retry' });
    await act(async () => { await cache.current.refresh!({ force: true }); });
  }
  expect(load.mock.calls.filter(([input]) => !input.counts).map(([input]) => [input.sort, input.cursor]))
    .toEqual([[undefined, null], [undefined, 'old'], [undefined, null], [undefined, 'new']]);
});

it('restarts from the search head when the service returns an unavailable continuation', async () => {
  const load = vi.fn(async (input: PluginMarketQuery): Promise<PluginMarketPage> => {
    if (input.counts) return page(0, 12);
    if (input.cursor === 'old') return { ...page(0, 0), counts: null, unavailableReason: 'unavailable' };
    return { ...page(input.cursor ? 10 : 0, 12), counts: null, nextCursor: input.cursor ? null : 'old' };
  });
  render(fixture(load).view('Tool'));
  await screen.findByText('Tool 0');
  await waitFor(() => expect(intersections.size).toBe(1));
  await act(async () => intersections.forEach(callback => callback()));
  const retry = await screen.findByRole('button', { name: 'commonUi.retry' });
  expect(screen.getByText('Tool 0')).toBeTruthy();
  load.mockImplementation(async input => ({ ...page(input.cursor ? 10 : 0, 12), counts: null,
    nextCursor: input.cursor ? null : 'fresh' }));
  await act(async () => { fireEvent.click(retry); });
  await act(async () => intersections.forEach(callback => callback()));
  await screen.findByText('Tool 10');
  expect(load.mock.calls.filter(([input]) => !input.counts).map(([input]) => [input.sort, input.cursor]))
    .toEqual([[undefined, null], [undefined, 'old'], [undefined, null], [undefined, 'fresh']]);
});

it('rebuilds a sorted revision from its own first page and ignores the previous revision continuation', async () => {
  let finish!: (result: PluginMarketPage) => void;
  const pending = new Promise<PluginMarketPage>(resolve => { finish = resolve; });
  const fresh = (input: PluginMarketQuery, start: number) => ({ ...page(start, 21), ...sortedBy(input),
    items: [{ ...item(start), name: `Fresh tool ${start}` }], nextCursor: start < 20 ? `fresh:${start + 10}` : null });
  let changed = false;
  const load = vi.fn(async (input: PluginMarketQuery) => {
    if (input.counts) return page(0, 21);
    if (input.cursor === '20') return pending;
    if (changed) return fresh(input, Number(input.cursor?.split(':')[1] ?? 0));
    return { ...page(Number(input.cursor ?? 0), 21), ...sortedBy(input) };
  });
  const { cache, view } = fixture(load);
  const mounted = render(view('Tool'));
  await screen.findByText('Tool 0');
  await act(async () => intersections.forEach(callback => callback()));
  await waitFor(() => expect(cache.current.last).toBe(1));
  await act(async () => intersections.forEach(callback => callback()));
  changed = true;
  mounted.rerender(view('Tool', true, 'all', 'fresh'));
  await act(async () => finish({ ...page(20, 21), sort: 'relevance', items: [{ ...item(20), name: 'Obsolete tool' }] }));
  await screen.findByText('Fresh tool 10');
  expect(screen.queryByText('Obsolete tool')).toBeNull();
  expect(cache.current.cursors.get(2)).toBe('fresh:20');
  expect([...cache.current.pages.values()].flat().map(row => row.name)).toEqual(['Fresh tool 0', 'Fresh tool 10']);
  expect(load.mock.calls.filter(([input]) => !input.counts).map(([input]) => [input.sort, input.cursor]))
    .toEqual([[undefined, null], [undefined, '10'], [undefined, '20'], [undefined, null], [undefined, 'fresh:10']]);
});

it.each(['trending', 'relevance'])('retries an unavailable %s revision from the first page and continues twice', async sort => {
  const query = sort === 'relevance' ? 'Tool' : '';
  const requestSort = query ? undefined : sort;
  let phase: 'initial' | 'unavailable' | 'recovered' = 'initial';
  const load = vi.fn(async (input: PluginMarketQuery): Promise<PluginMarketPage> => {
    if (input.counts) return page(0, 31);
    if (phase === 'unavailable') return { ...page(0, 0), counts: null, unavailableReason: 'unavailable' };
    const start = Number(input.cursor?.split(':').at(-1) ?? 0);
    const result = page(start, 31);
    return { ...result, ...sortedBy(input), counts: null,
      nextCursor: result.nextCursor ? `${phase}:${result.nextCursor}` : null };
  });
  const { cache, view } = fixture(load);
  const mounted = render(view(query));
  const first = await screen.findByText('Tool 0');
  const intersect = () => act(async () => intersections.forEach(callback => callback()));
  await intersect();
  await waitFor(() => expect(cache.current.last).toBe(1));

  phase = 'unavailable';
  load.mockClear();
  mounted.rerender(view(query, true, 'all', 'changed'));
  await waitFor(() => expect(cache.current.metadata?.unavailableReason).toBe('unavailable'));
  mounted.rerender(view(query, true, 'all', 'changed', undefined, undefined, 'owner', load, false));
  phase = 'recovered';
  mounted.rerender(view(query, true, 'all', 'changed'));
  await intersect();
  expect(screen.getByText('Tool 0')).toBe(first);
  expect(load.mock.calls.filter(([input]) => !input.counts).map(([input]) => input.cursor)).toEqual([null]);
  fireEvent.click(screen.getByRole('button', { name: 'commonUi.retry' }));
  await waitFor(() => expect(cache.current.refreshedRevision).toBe('changed'));
  await intersect();
  await waitFor(() => expect(cache.current.last).toBe(2));
  await intersect();
  await waitFor(() => expect(cache.current.last).toBe(3));
  expect(cache.current.hasNext).toBe(false);
  expect(screen.queryByRole('button', { name: 'commonUi.retry' })).toBeNull();
  expect(load.mock.calls.filter(([input]) => !input.counts).map(([input]) => [input.sort, input.cursor]))
    .toEqual([[requestSort, null], [requestSort, null], [requestSort, 'recovered:10'], [requestSort, 'recovered:20'], [requestSort, 'recovered:30']]);
});

it.each(serverSorts)('uses the echoed $key option metric for visible rows', async ({ key, metric }) => {
  const sortValue = metric.kind === 'date' ? '2026-11-22T15:40:00Z' : 286849;
  const { view } = fixture(async input => ({
    ...page(0, 2),
    ...(input.counts ? {} : { sort: key, sorts: serverSorts, items: [item(0), item(1)].map(entry => ({ ...entry, sortValue })) }),
  }), (entry, rowMetric) => <article>{entry.name} · {rowMetric?.label} · {entry.sortValue}</article>);
  render(view());
  expect(await screen.findByText(`Tool 0 · ${metric.label} · ${sortValue}`)).toBeTruthy();
  expect(screen.getByText(`Tool 1 · ${metric.label} · ${sortValue}`)).toBeTruthy();
});

it('offers sort only after an echo and starts each sort or search at its first page', async () => {
  let legacy = true;
  const load = vi.fn(async (input: PluginMarketQuery) => ({
    ...page(0, 1),
    items: [{ ...item(0), name: legacy ? 'Default order tool' : input.sort === 'trending' ? 'Most used tool' : 'Recently updated tool' }],
    ...(legacy || input.counts ? {} : sortedBy(input)),
  }));
  const oldReader = fixture(load);
  const legacyView = render(oldReader.view());
  await screen.findByText('Default order tool');
  expect(screen.queryByRole('combobox', { name: sortLabel })).toBeNull();
  legacyView.unmount();
  legacy = false;
  load.mockClear();
  const { view } = fixture(load);
  const mounted = render(view());
  const sortTrigger = await screen.findByRole('combobox', { name: sortLabel });
  expect(sourceChoice(/^settings\.ghosts\.page\.filterAll\d*$/).getAttribute('aria-checked')).toBe('true');
  expect(sortTrigger.textContent).toBe('最近热门');
  expect(screen.getByText('Most used tool')).toBeTruthy();
  expect(load).toHaveBeenCalledWith(expect.objectContaining({ sort: 'trending', cursor: null }));
  fireEvent.keyDown(sortTrigger, { key: 'ArrowDown' });
  expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(serverSorts.map(option => option.label));
  fireEvent.keyDown(screen.getByRole('option', { name: '最近更新' }), { key: 'Enter' });
  await screen.findByText('Recently updated tool');
  expect(load).toHaveBeenCalledWith(expect.objectContaining({ sort: 'updated', cursor: null }));
  await waitFor(() => expect(document.activeElement).toBe(sortTrigger));
  expect(sortTrigger.textContent).toBe('最近更新');
  mounted.rerender(view('Tool'));
  await waitFor(() => expect(load).toHaveBeenCalledWith(expect.objectContaining({ cursor: null, query: 'Tool', counts: false })));
  expect(load.mock.calls.find(([input]) => input.query === 'Tool' && !input.counts)?.[0]).not.toHaveProperty('sort');
  expect(screen.queryByRole('combobox', { name: sortLabel })).toBeNull();
});

it('adopts the server fallback and replaces its offered options without rerequesting it', async () => {
  const removed = { key: 'region_mix_2', label: '<b>地区</b>' };
  const added = { key: 'rank_next', label: '新选项' };
  const load = vi.fn(async (input: PluginMarketQuery): Promise<PluginMarketPage> => {
    const firstOrder = input.sort === 'trending' || input.sort === 'updated';
    const result = page(input.cursor ? 10 : 0, 12);
    return input.counts ? result : {
      ...result,
      nextCursor: result.nextCursor ? (firstOrder ? 'old:10' : 'new:10') : null,
      sort: firstOrder ? 'updated' : 'downloads',
      sorts: firstOrder ? [...serverSorts, removed] : [{ ...serverSorts[2], metric: { kind: 'count', label: '综合热度' } }, added],
    };
  });
  const { cache, view } = fixture(load, (entry, metric) => <article>{entry.name} · {metric?.label}</article>);
  render(view());
  const trigger = await screen.findByRole('combobox', { name: sortLabel });
  expect(screen.getByText('Tool 0 · 更新时间')).toBeTruthy();
  act(() => intersections.forEach(callback => callback()));
  await waitFor(() => expect(cache.current.last).toBe(1));
  fireEvent.keyDown(trigger, { key: 'ArrowDown' });
  const option = screen.getByRole('option', { name: removed.label });
  expect(option.textContent).toBe(removed.label);
  expect(option.querySelector('b')).toBeNull();
  fireEvent.click(option);
  await waitFor(() => expect(trigger.textContent).toBe('最多下载'));
  expect(screen.getByText('Tool 0 · 综合热度')).toBeTruthy();
  expect(cache.current.last).toBe(0);
  expect(JSON.parse(cache.current.key)).toEqual([100, 'owner', '', '', 'all', 'explicit:downloads']);
  fireEvent.keyDown(trigger, { key: 'ArrowDown' });
  expect(screen.getAllByRole('option').map(row => row.textContent)).toEqual(['最多下载', added.label]);
  fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' });
  act(() => intersections.forEach(callback => callback()));
  await waitFor(() => expect(cache.current.last).toBe(1));
  expect(load.mock.calls.filter(([input]) => !input.counts).map(([input]) => [input.sort, input.cursor]))
    .toEqual([['trending', null], ['updated', 'old:10'], [removed.key, null], ['downloads', 'new:10']]);
});

it('keeps each plugin once when a sorted cursor returns a moved plugin again', async () => {
  const nextCursor = 'sorted-second-page';
  const load = vi.fn(async (input: PluginMarketQuery) => ({
    ...page(0, 2),
    items: input.cursor ? [{ ...item(0), name: 'Repeated tool' }, item(1)] : [item(0)],
    nextCursor: input.cursor ? null : nextCursor,
    ...sortedBy(input),
  }));
  const { view } = fixture(load);
  render(view());
  await screen.findByText('Tool 0');
  act(() => { for (const intersect of intersections) intersect(); });
  await screen.findByText('Tool 1');
  expect(screen.getAllByText('Tool 0')).toHaveLength(1);
  expect(screen.queryByText('Repeated tool')).toBeNull();
  expect(load.mock.calls.filter(([input]) => !input.counts).map(([input]) => [input.cursor, input.sort]))
    .toEqual([[null, 'trending'], [nextCursor, 'trending']]);
});

it('refreshes a moved sorted item using the cursor returned by the refreshed first page', async () => {
  let moved = false;
  const load = vi.fn(async (input: PluginMarketQuery) => {
    const items = input.cursor === null ? (moved ? [item(2), item(0)] : [item(0), item(1)])
      : input.cursor === 'new:2' ? [item(1), item(3)] : moved ? [item(3)] : [item(2), item(3)];
    return { ...page(0, 4), items, ...sortedBy(input), nextCursor: input.cursor === null ? (moved ? 'new:2' : 'old:2') : null };
  });
  const { cache, view } = fixture(load);
  render(view());
  await screen.findByText('Tool 0');
  await act(async () => intersections.forEach(callback => callback()));
  await screen.findByText('Tool 3');
  moved = true;
  load.mockClear();
  await act(async () => { await cache.current.refresh!({ force: true }); });
  expect(load.mock.calls.filter(([input]) => !input.counts).map(([input]) => input.cursor)).toEqual([null, 'new:2']);
  expect([...cache.current.pages.values()].flat().map(item => item.pluginId)).toEqual(['plugin-2', 'plugin-0', 'plugin-1', 'plugin-3']);
  expect(screen.getByText('Tool 1')).toBeTruthy();
});

async function browseBatches(cache: ReturnType<typeof fixture>['cache'], last: number) {
  await screen.findByText('Tool 0');
  for (let index = 1; index <= last; index++) {
    await act(async () => {
      fireEvent.scroll(screen.getByRole('main'), { target: { scrollTop: index * 750 } });
    });
    if (cache.current.last < index) {
      await waitFor(() => expect(intersections.size).toBe(1));
      await act(async () => intersections.forEach(callback => callback()));
    }
    await waitFor(() => expect(cache.current.last).toBe(index));
  }
}

it('shows a moved sorted plugin once after rereading both evicted pages', async () => {
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(150);
  let moved = false;
  const load = vi.fn(async (input: PluginMarketQuery) => {
    const start = Number(input.cursor ?? 0);
    const batch = page(start, 330);
    const items = !moved ? batch.items
      : start === 0 ? [item(1000), ...batch.items.slice(1)]
      : start === 10 ? [item(0), item(1), ...batch.items.slice(2)]
      : batch.items;
    return { ...batch, ...sortedBy(input), items };
  });
  const { cache, view } = fixture(load);
  render(view());
  await browseBatches(cache, 31);
  expect(cache.current.pages.has(0)).toBe(false);
  expect(cache.current.pages.has(1)).toBe(false);

  moved = true;
  load.mockClear();
  await act(async () => {
    fireEvent.scroll(screen.getByRole('main'), { target: { scrollTop: 0 } });
    readVisibleRange?.(0, 0);
  });
  await act(async () => {
    fireEvent.scroll(screen.getByRole('main'), { target: { scrollTop: 750 } });
    readVisibleRange?.(10, 10);
  });
  expect(load.mock.calls.filter(([input]) => !input.counts).map(([input]) => input.cursor)).toEqual([null, '10']);
  const firstPage = cache.current.pages.get(0)?.map(item => item.pluginId) ?? [];
  const secondPage = cache.current.pages.get(1)?.map(item => item.pluginId) ?? [];
  expect(firstPage).toContain('plugin-1');
  expect(secondPage).toContain('plugin-0');
  expect([...firstPage, ...secondPage].filter(id => id === 'plugin-0')).toHaveLength(1);
  expect([...firstPage, ...secondPage].filter(id => id === 'plugin-1')).toHaveLength(1);
});

it.each(['legacy', 'custom', 'offline'] as const)('refreshes only six pages near the visible position when the catalog is %s', async mode => {
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(150);
  const scope = mode === 'custom' ? 'custom' : 'all';
  const load = vi.fn(async (input: PluginMarketQuery) => {
    const batch = page(Number(input.cursor ?? 0));
    if (input.counts) return batch;
    return mode === 'custom' ? {
      ...batch, items: batch.items.map(row => ({ ...row, sourceType: 'local-market' as const, sourceMarketName: 'Test source' })),
      customSourceNames: ['Test source'],
    } : { ...batch, ...(mode === 'offline' ? sortedBy(input) : {}) };
  });
  const { cache, view } = fixture(load);
  render(view('', true, scope, 'revision', undefined, undefined, 'owner', load, mode !== 'offline'));
  await browseBatches(cache, 9);
  expect(screen.queryByRole('combobox', { name: sortLabel })).toBeNull();
  expect(cache.current.pages.size).toBe(10);
  const earlier = cache.current.pages.get(0);
  act(() => readVisibleRange?.(90, 93));
  load.mockClear();
  await act(async () => { await cache.current.refresh!({ force: true }); });
  expect(load.mock.calls.filter(([input]) => !input.counts).map(([input]) => input.cursor))
    .toEqual(['40', '50', '60', '70', '80', '90']);
  expect(cache.current.pages.get(0)).toBe(earlier);
  expect(cache.current.pages.size).toBe(10);
});

it('refreshes only six nearby pages with a live sort echo', async () => {
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(150);
  const load = vi.fn(async (input: PluginMarketQuery) => ({
    ...page(Number(input.cursor ?? 0)), ...sortedBy(input),
  }));
  const { cache, view } = fixture(load);
  render(view());
  await browseBatches(cache, 9);
  act(() => readVisibleRange?.(90, 93));
  const earlier = cache.current.pages.get(0);
  load.mockClear();
  await act(async () => { await cache.current.refresh!({ force: true }); });
  const reads = load.mock.calls.map(([input]) => input).filter(input => !input.counts);
  expect(reads.map(input => input.cursor)).toEqual(['40', '50', '60', '70', '80', '90']);
  expect(reads.every(input => input.sort === 'trending')).toBe(true);
  expect(cache.current.pages.get(0)).toBe(earlier);
  expect(cache.current.metadata?.sort).toBe('trending');
});

it('publishes new logical offsets when a refreshed sorted page changes size', async () => {
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(150);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(150);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const row = this.closest<HTMLElement>('[data-index]');
    const top = this.tagName === 'MAIN' ? 0 : Number(row?.dataset.index ?? 0) * 150 - (this.closest('main')?.scrollTop ?? 0);
    return new DOMRect(0, top, 800, this.offsetHeight);
  });
  let filtered = false;
  const load = vi.fn(async (input: PluginMarketQuery) => {
    const start = Number(input.cursor ?? 0);
    const batch = page(start, 330);
    return { ...batch, ...sortedBy(input), items: filtered && start === 300 ? batch.items.slice(1) : batch.items };
  });
  const { cache, view } = fixture(load);
  render(view());
  await browseBatches(cache, 32);
  expect([...cache.current.pages.keys()]).toEqual(Array.from({ length: 30 }, (_, index) => index + 3));
  expect(renderedGrid?.count).toBe(330);
  const previous = new Map(cache.current.pages);
  filtered = true;
  await act(async () => { await cache.current.refresh!({ force: true }); });
  expect([...cache.current.pages.keys()]).toEqual([...previous.keys()]);
  for (const [index, batch] of previous) {
    if (index !== 30) expect(cache.current.pages.get(index)).toBe(batch);
  }
  expect(cache.current.sizes.get(0)?.all).toBe(10);
  expect(cache.current.sizes.get(30)?.all).toBe(9);
  expect(renderedGrid?.count).toBe(329);
  expect(restoredIndex).toBe(319);
  const shifted = renderedGrid?.renderItem(319);
  expect(isValidElement<{ item?: PluginMarketItem }>(shifted) && shifted.props.item?.pluginId).toBe('plugin-320');
});

it.each([[false, ''], [true, ''], [true, 'Tool']] as const)('keeps a deep anchor during rebuild (scrolls: %s, query: "%s")', async (scrollsDuringRefresh, query) => {
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(150);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(150);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const row = this.closest<HTMLElement>('[data-index]');
    const top = this.tagName === 'MAIN' ? 0 : Number(row?.dataset.index ?? 0) * 150 - (this.closest('main')?.scrollTop ?? 0);
    return new DOMRect(0, top, 800, this.offsetHeight);
  });
  let installed = false;
  let resumeThirdPage!: () => void;
  const thirdPage = new Promise<void>(resolve => { resumeThirdPage = resolve; });
  const load = vi.fn(async (input: PluginMarketQuery) => {
    const start = Number(input.cursor?.split(':').at(-1) ?? 0);
    if (scrollsDuringRefresh && installed && start === 20) await thirdPage;
    const batch = page(start, 120);
    return { ...batch, ...sortedBy(input),
      nextCursor: batch.nextCursor && installed ? `installed:${batch.nextCursor}` : batch.nextCursor };
  });
  const { cache, view } = fixture(load);
  const mounted = render(view(query));
  await browseBatches(cache, 9);
  const scroll = screen.getByRole('main');
  const scrollTo = (index: number) => act(async () => {
    fireEvent.scroll(scroll, { target: { scrollTop: index * 75 } });
    readVisibleRange?.(index, index + 3);
  });
  await scrollTo(scrollsDuringRefresh ? 40 : 90);
  load.mockClear();
  installed = true;
  mounted.rerender(view(query, true, 'all', 'installed'));
  if (scrollsDuringRefresh) {
    await waitFor(() => expect(load).toHaveBeenCalledWith(expect.objectContaining({ cursor: 'installed:20', counts: false })));
    await scrollTo(90);
    expect(screen.getByText('Tool 90')).toBeTruthy();
    expect(cache.current.refreshedRevision).toBe('revision');
    await act(async () => { resumeThirdPage(); });
  }
  await waitFor(() => expect(cache.current.refreshedRevision).toBe('installed'));
  expect(cache.current.last).toBe(9);
  expect(renderedGrid?.count).toBe(100);
  expect(restoredIndex).toBe(90);
  expect(scroll.scrollTop).toBe(6750);
  expect(screen.getByText('Tool 90')).toBeTruthy();
  expect(cache.current.cursors.get(10)).toBe('installed:100');
  expect(load.mock.calls.filter(([input]) => !input.counts).map(([input]) => input.cursor))
    .toEqual([null, ...Array.from({ length: 9 }, (_, index) => `installed:${(index + 1) * 10}`)]);
});

it('reads an evicted page from the visible sorted list while bounded recovery is pending', async () => {
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(150);
  let rebuilding = false;
  let rejectOldCursor = true;
  let finish!: (result: PluginMarketPage) => void;
  let finishOldPage!: (result: PluginMarketPage) => void;
  const head = new Promise<PluginMarketPage>(resolve => { finish = resolve; });
  const oldPage = new Promise<PluginMarketPage>(resolve => { finishOldPage = resolve; });
  const fresh = (start: number) => {
    const result = page(start, 330);
    return { ...result, sort: 'updated', sorts: serverSorts, nextCursor: result.nextCursor ? `fresh:${result.nextCursor}` : null };
  };
  const load = vi.fn(async (input: PluginMarketQuery) => {
    if (rebuilding && !input.counts) {
      if (rejectOldCursor) {
        rejectOldCursor = false;
        throw new Error('[PLUGIN_LIST_CHANGED] invalid cursor');
      }
      if (input.cursor === null) return head;
      if (input.cursor === '20') return oldPage;
      if (input.cursor?.startsWith('fresh:')) return fresh(Number(input.cursor.slice(6)));
    }
    return { ...page(Number(input.cursor ?? 0), 330), ...sortedBy(input) };
  });
  const { cache, view } = fixture(load);
  render(view());
  await browseBatches(cache, 32);
  const oldCursors = cache.current.cursors;
  expect(cache.current.pages.has(1)).toBe(false);
  rebuilding = true;
  load.mockClear();
  let refresh!: Promise<void>;
  await act(async () => { refresh = cache.current.refresh!({ force: true }); });
  await waitFor(() => expect(load).toHaveBeenCalledWith(expect.objectContaining({ cursor: null, counts: false })));
  await act(async () => {
    fireEvent.scroll(screen.getByRole('main'), { target: { scrollTop: 1050 } });
    readVisibleRange?.(10, 13);
  });
  expect(cache.current.pages.has(1)).toBe(true);
  expect(cache.current.cursors).toBe(oldCursors);
  expect(load).toHaveBeenCalledWith(expect.objectContaining({ cursor: '10', counts: false }));
  await act(async () => {
    readVisibleRange?.(20, 23);
    fireEvent.scroll(screen.getByRole('main'), { target: { scrollTop: 24_000 } });
    readVisibleRange?.(320, 323);
  });
  expect(load).toHaveBeenCalledWith(expect.objectContaining({ cursor: '20', counts: false }));
  await act(async () => { finish(fresh(0)); await refresh; });
  expect(cache.current.cursors).not.toBe(oldCursors);
  expect(cache.current.last).toBe(5);
  expect(cache.current.hasNext).toBe(true);
  expect(cache.current.pages.get(2)?.[0]?.name).toBe('Tool 20');
  await act(async () => {
    finishOldPage({ ...page(20, 330), sort: 'updated', sorts: serverSorts, items: [{ ...item(20), name: 'Obsolete row' }] });
  });
  await waitFor(() => expect(cache.current.pages.get(2)?.[0]?.name).toBe('Tool 20'));
  expect(load).toHaveBeenCalledWith(expect.objectContaining({ cursor: 'fresh:20', counts: false }));
});

it('offers explicit retry from the first page after a second cursor rejection', async () => {
  let firstReads = 0;
  const load = vi.fn(async (input: PluginMarketQuery) => {
    if (input.counts) return page(0, 12);
    if (!input.cursor) {
      firstReads++;
      return { ...page(0, 12), ...sortedBy(input), nextCursor: `chain-${firstReads}` };
    }
    if (firstReads === 1) throw new Error('[PLUGIN_LIST_CHANGED] invalid cursor');
    if (firstReads === 2) throw new Error('[INVALID_PARAMS] invalid cursor');
    return { ...page(10, 12), ...sortedBy(input) };
  });
  const { cache, view } = fixture(load);
  render(view());
  await screen.findByText('Tool 0');
  await act(async () => intersections.forEach(callback => callback()));
  const retry = await screen.findByRole('button', { name: 'commonUi.retry' });
  expect(screen.getByText('settings.ghosts.market.unavailable')).toBeTruthy();
  expect(screen.getByText('Tool 0')).toBeTruthy();
  await act(async () => {
    intersections.forEach(callback => callback());
    await cache.current.refresh!({ force: true });
  });
  expect(firstReads).toBe(2);
  expect(load.mock.calls.filter(([input]) => !input.counts).map(([input]) => input.cursor))
    .toEqual([null, 'chain-1', null, 'chain-2']);
  fireEvent.click(retry);
  await waitFor(() => expect(cache.current.last).toBe(1));
  expect(screen.queryByRole('button', { name: 'commonUi.retry' })).toBeNull();
  expect(load.mock.calls.filter(([input]) => !input.counts).map(([input]) => input.cursor))
    .toEqual([null, 'chain-1', null, 'chain-2', null, 'chain-3']);
});

it('stops after a rebuilt continuation is rejected and retries it on demand', async () => {
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(150);
  let generation = 0;
  let rejected = true;
  const load = vi.fn(async (input: PluginMarketQuery) => {
    if (input.counts) return page(0, 70);
    const start = Number(input.cursor?.split(':').at(-1) ?? 0);
    if (!input.cursor) generation++;
    if (start === 60 && rejected) throw new Error('[PLUGIN_LIST_CHANGED] invalid cursor');
    const batch = page(start, 70);
    return { ...batch, ...sortedBy(input), nextCursor: batch.nextCursor ? `${generation}:${batch.nextCursor}` : null };
  });
  const { cache, view } = fixture(load);
  render(view());
  await browseBatches(cache, 5);
  load.mockClear();
  const intersect = () => act(async () => { intersections.forEach(callback => callback()); });
  const cursors = () => load.mock.calls.filter(([input]) => !input.counts).map(([input]) => input.cursor);
  await intersect();
  await waitFor(() => expect(cache.current.cursors.get(6)).toBe('2:60'));
  await intersect();
  expect(cursors()).toEqual(['1:60', null, '2:10', '2:20', '2:30', '2:40', '2:50', '2:60']);
  const retry = screen.getByRole('button', { name: 'commonUi.retry' });
  await intersect();
  await act(async () => { await cache.current.refresh!({ force: true }); });
  expect(load).toHaveBeenCalledTimes(8);

  rejected = false;
  await act(async () => { fireEvent.click(retry); });
  await intersect();
  expect(cursors().slice(8)).toEqual([null, '3:10', '3:20', '3:30', '3:40', '3:50', '3:60']);
  fireEvent.scroll(screen.getByRole('main'), { target: { scrollTop: 4500 } });
  expect(await screen.findByText('Tool 60')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'commonUi.retry' })).toBeNull();
});

it('shows both server totals before visiting a second public page', async () => {
  const load = vi.fn(async (input: PluginMarketQuery) => ({ ...page(0, 250),
    counts: input.counts ? { all: 250, public: 250, organization: 0, personal: 0, custom: 0, official: 210, community: 39 } : null,
  }));
  const { view } = fixture(load);
  const mounted = render(view('', true, 'official'));
  await screen.findByText('Tool 0');
  await waitFor(() => expect(sourceChoice(/publisherKind.community/).textContent).toMatch(/39$/));
  expect(sourceChoice(/publisherKind.official/).textContent).toMatch(/210$/);
  mounted.rerender(view('', true, 'community'));
  expect(sourceChoice(/publisherKind.community/).textContent).toMatch(/39$/);
  expect(load.mock.calls.some(([input]) => input.cursor)).toBe(false);
  expect(load.mock.calls.filter(([input]) => input.counts)).toHaveLength(1);
});

it('counts both publishers on first entry without a scroll and shares the rows between filters', async () => {
  const official = { ...item(0), publisherKind: 'official' as const };
  const community = { ...item(1), publisherKind: 'personal' as const };
  const unknown = { ...item(2), author: 'Cindy', publisherKind: null };
  const load = vi.fn(async (input: PluginMarketQuery) => ({
    ...page(0, 3), items: input.cursor ? [community] : [official, unknown],
    nextCursor: input.cursor ? null : 'second',
  }));
  const { view } = fixture(load);
  const mounted = render(view('', true, 'official'));
  await screen.findByText(official.name);
  await waitFor(() => expect(sourceChoice(/publisherKind.community/).textContent).toMatch(/1$/));
  expect(screen.queryByText(unknown.name)).toBeNull();
  expect(sourceChoice(/publisherKind.community/).textContent).toMatch(/1$/);
  expect(sourceChoice(/publisherKind.official/).textContent).toMatch(/1$/);
  const reads = load.mock.calls.length;
  mounted.rerender(view('', true, 'community'));
  expect(screen.getByText(community.name)).toBeTruthy();
  expect(screen.queryByText(official.name)).toBeNull();
  mounted.rerender(view('', true, 'official'));
  expect(screen.getByText(official.name)).toBeTruthy();
  expect(load.mock.calls.length).toBe(reads);
  expect(load.mock.calls.filter(([input]) => !input.counts).map(([input]) => input.scope)).toEqual(['public', 'public']);
});

it('shows the first public batch and both exact counts before the first publisher switch', async () => {
  const rows = Array.from({ length: 24 }, (_, i) => ({
    ...item(i), publisherKind: i < 15 ? 'official' as const : i < 23 ? 'personal' as const : null,
  }));
  const load = vi.fn(async (input: PluginMarketQuery) => {
    const start = Number(input.cursor ?? 0);
    const items = rows.slice(start, start + (input.limit ?? 10));
    return { ...page(0, rows.length), items, nextCursor: start + items.length < rows.length ? String(start + items.length) : null,
      counts: input.counts ? page(0, rows.length).counts : null };
  });
  const { cache, view } = fixture(load);
  const mounted = render(view('', true, 'official'));
  await screen.findByText(rows[0]!.name);
  expect(sourceChoice(/publisherKind.official/).textContent).toMatch(/15$/);
  expect(sourceChoice(/publisherKind.community/).textContent).toMatch(/8$/);
  const grid = cache.current.grid;
  mounted.rerender(view('', true, 'community'));
  expect(screen.getByText(rows[15]!.name)).toBeTruthy();
  expect(cache.current.grid).toBe(grid);
  expect(load.mock.calls.filter(([input]) => !input.counts)).toHaveLength(1);
});

it('keeps installed cards in warm market batches and source counts', async () => {
  const load = vi.fn(async () => page(0, 2));
  const { cache, view } = fixture(load, item => <article>{item.name}:{item.installState}</article>);
  const mounted = render(view());
  const row = await screen.findByText('Tool 0:not-installed');
  await waitFor(() => expect(cache.current.counts).toMatchObject({ all: 2, public: 2 }));
  const grid = cache.current.grid;
  mounted.rerender(view('', true, 'all', 'revision', undefined, [{ ...item(0), installState: 'installed' }]));
  expect(screen.getByText('Tool 0:installed')).toBe(row);
  expect(screen.getByText('Tool 1:not-installed')).toBeTruthy();
  expect(cache.current.grid).toBe(grid);
  expect(cache.current.counts).toMatchObject({ all: 2, public: 2 });
  expect([...cache.current.pages.values()].flat().map(item => item.pluginId)).toEqual(['plugin-0', 'plugin-1']);
  expect(load.mock.calls).toHaveLength(2);
});

it('keeps warm catalog cards and decoded images mounted across tab visibility changes', async () => {
  const load = vi.fn(async () => page(0, 1));
  const { view } = fixture(load, item => <article>
    <GhostPluginIcon iconId={item.ghostId} iconName={item.name} iconDataUrl="https://icons.invalid/tool.png" />
    {item.name}
  </article>);
  const mounted = render(view());
  const card = await screen.findByText('Tool 0');
  const image = card.querySelector('img')!;
  expect(image).toBeTruthy();
  fireEvent.load(image);
  const reads = load.mock.calls.length;
  mounted.rerender(view('', false));
  mounted.rerender(view('', true));
  expect(load).toHaveBeenCalledTimes(reads);
  expect(screen.queryByText('ccAgent.common.loading')).toBeNull();
  expect(screen.getByText('Tool 0')).toBe(card);
  expect(screen.getByText('Tool 0').querySelector('img')).toBe(image);
});

it('keeps loaded cards and offset visible while refreshing installation or foreground metadata', async () => {
  const load = vi.fn(async (input: PluginMarketQuery) => page(Number(input.cursor ?? 0), 12));
  const { cache, view } = fixture(load);
  const mounted = render(view());
  await screen.findByText('Tool 0');
  await waitFor(() => expect(intersections.size).toBe(1));
  await act(async () => intersections.forEach(callback => callback()));
  await waitFor(() => expect(cache.current.last).toBe(1));
  cache.current.grid.offset = 640;
  const pages = cache.current.pages;
  mounted.rerender(view('', true, 'all', 'installed-then-focused'));
  expect(cache.current.pages).toBe(pages);
  expect(cache.current.last).toBe(1);
  expect(cache.current.grid.offset).toBe(640);
  expect(screen.getByText('Tool 0')).toBeTruthy();
});

it('keeps the visible early batch resident through a failed and retried cursor rebuild', async () => {
  let changed = false;
  let rebuilding = false;
  let finish!: (value: PluginMarketPage) => void;
  let fail!: (error: Error) => void;
  const load = vi.fn(async (input: PluginMarketQuery) => {
    if (input.counts) return page(0, 90);
    if (changed && input.cursor && !input.cursor.startsWith('new:')) {
      rebuilding = true;
      throw new Error('[PLUGIN_LIST_CHANGED] catalog changed');
    }
    const offset = Number((input.cursor ?? '0').replace('new:', ''));
    const result = page(offset, 90);
    const next = { ...result, counts: null, nextCursor: result.nextCursor && changed ? `new:${result.nextCursor}` : result.nextCursor };
    if (rebuilding && !input.cursor) {
      rebuilding = false;
      return new Promise<PluginMarketPage>((resolve, reject) => { finish = resolve; fail = reject; });
    }
    return next;
  });
  const { cache, view } = fixture(load);
  render(view());
  await screen.findByText('Tool 0');
  for (let index = 1; index <= 8; index++) {
    await waitFor(() => expect(intersections.size).toBe(1));
    await act(async () => intersections.forEach(callback => callback()));
    await waitFor(() => expect(cache.current.last).toBe(index));
  }
  act(() => readVisibleRange?.(0, 3));
  await waitFor(() => expect(cache.current.pages.has(0)).toBe(true));
  changed = true;
  let refresh!: Promise<void>;
  await act(async () => { refresh = cache.current.refresh!({ force: true }); });
  expect(screen.getByText('Tool 0')).toBeTruthy();
  await act(async () => { fail(new Error('temporary rebuild failure')); await refresh; });
  expect(screen.getByText('Tool 0')).toBeTruthy();
  await act(async () => { refresh = cache.current.refresh!({ force: true }); });
  await act(async () => { finish({ ...page(0, 90), counts: null, nextCursor: 'new:10' }); await refresh; });
  expect(cache.current.pages.size).toBe(9);
  expect(cache.current.pages.has(0)).toBe(true);
  expect(cache.current.last).toBe(8);
  expect(cache.current.hasNext).toBe(false);
  expect(screen.getByText('Tool 0')).toBeTruthy();
  expect(cache.current.cursors.get(1)).toBe('new:10');
});

it.each([
  ['resident', 'scope'], ['rebuild', 'scope'], ['rejected', 'scope'],
  ['resident', 'query'], ['resident', 'tab'], ['resident', 'unmount'],
] as const)('stops an obsolete %s refresh after changing %s', async (phase, transition) => {
  let refreshing = false, rebuilding = false, waiting = true;
  let finish!: (value: PluginMarketPage) => void;
  const load = vi.fn(async (input: PluginMarketQuery) => {
    if (!input.counts && refreshing && input.scope === 'all' && !input.query) {
      if (phase === 'rebuild' && !rebuilding) {
        rebuilding = true;
        throw new Error('[PLUGIN_LIST_CHANGED] catalog changed');
      }
      if (!input.cursor && waiting) {
        waiting = false;
        return new Promise<PluginMarketPage>((resolve, reject) => {
          finish = value => phase === 'rejected' ? reject(new Error('[PLUGIN_LIST_CHANGED] catalog changed')) : resolve(value);
        });
      }
    }
    return page(Number(input.cursor ?? 0), 20);
  });
  const { cache, view } = fixture(load);
  const mounted = render(view());
  await screen.findByText('Tool 0');
  await waitFor(() => expect(intersections.size).toBe(1));
  await act(async () => intersections.forEach(callback => callback()));
  await waitFor(() => expect(cache.current.last).toBe(1));
  refreshing = true;
  let refresh!: Promise<void>;
  await act(async () => { refresh = cache.current.refresh!({ force: true }); });
  expect(finish).toBeTypeOf('function');
  if (transition === 'scope') {
    mounted.rerender(view('', true, 'official'));
    mounted.rerender(view());
  } else if (transition === 'query') mounted.rerender(view('changed'));
  else if (transition === 'tab') mounted.rerender(view('', false));
  else mounted.unmount();
  const reads = load.mock.calls.filter(([input]) => !input.counts && input.scope === 'all').length;
  await act(async () => { finish(page(0, 20)); await refresh; });
  expect(load.mock.calls.filter(([input]) => !input.counts && input.scope === 'all')).toHaveLength(reads);
  if (transition !== 'unmount') expect(screen.getByText('Tool 0')).toBeTruthy();
});

it.each(['resolved', 'rejected', 'list-changed', 'latest-failed', 'departed'] as const)(
  'coalesces revisions received during a catalog refresh: %s', async outcome => {
    vi.spyOn(Date, 'now').mockReturnValue(10_000);
    let phase: 'initial' | 'old' | 'latest' = 'initial';
    let finishOld!: (value: PluginMarketPage) => void, failOld!: (error: Error) => void;
    let finishLatest!: (value: PluginMarketPage) => void, failLatest!: (error: Error) => void;
    const old = new Promise<PluginMarketPage>((resolve, reject) => { finishOld = resolve; failOld = reject; });
    const latest = new Promise<PluginMarketPage>((resolve, reject) => { finishLatest = resolve; failLatest = reject; });
    const load = vi.fn(async (input: PluginMarketQuery) => input.counts ? page(0, 2)
      : phase === 'initial' ? page(0, 1) : phase === 'old' ? old : latest);
    const { cache, view } = fixture(load);
    const mounted = render(view());
    await screen.findByText('Tool 0');
    phase = 'old';
    let reading!: Promise<void>;
    await act(async () => { reading = cache.current.refresh!({ force: true }); });
    const reads = () => load.mock.calls.filter(([input]) => !input.counts).length;
    const before = reads();
    phase = 'latest';
    for (const revision of ['uninstall-1', 'source-2', 'uninstall-3']) mounted.rerender(view('', true, 'all', revision));
    expect(reads()).toBe(before);
    if (outcome === 'departed') mounted.rerender(view('', false, 'all', 'uninstall-3'));
    await act(async () => {
      if (outcome === 'rejected' || outcome === 'list-changed') failOld(new Error(outcome === 'list-changed'
        ? '[PLUGIN_LIST_CHANGED] old cursor invalidated' : 'old request failed'));
      else finishOld({ ...page(0, 1), items: [{ ...item(0), name: 'Obsolete response' }] });
    });
    expect(cache.current.refreshedRevision).not.toBe('uninstall-3');
    expect(screen.queryByText('Obsolete response')).toBeNull();
    if (outcome === 'departed') {
      expect(reads()).toBe(before);
      await reading;
      return;
    }
    expect(reads()).toBe(before + 1);
    await act(async () => {
      if (outcome === 'latest-failed') failLatest(new Error('latest request failed'));
      else finishLatest(page(0, 2));
      await reading;
    });
    expect(reads()).toBe(before + 1);
    expect(screen.getByText('Tool 0')).toBeTruthy();
    if (outcome === 'latest-failed') expect(cache.current.refreshedRevision).not.toBe('uninstall-3');
    else { expect(screen.getByText('Tool 1')).toBeTruthy(); expect(cache.current.refreshedRevision).toBe('uninstall-3'); }
  });

it('refreshes resident batches after invalidation even when a scroll page finishes first', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(10_000);
  let phase: 'initial' | 'old-refresh' | 'latest' = 'initial';
  let finish!: (value: PluginMarketPage) => void;
  const old = new Promise<PluginMarketPage>(resolve => { finish = resolve; });
  const freshPage = (offset: number): PluginMarketPage => ({ ...page(offset, 31),
    items: [item(99), ...Array.from({ length: 30 }, (_, index) => item(index))].slice(offset, offset + 10) });
  const load = vi.fn(async (input: PluginMarketQuery) => {
    if (input.counts) return page(0, 31);
    const offset = Number(input.cursor ?? 0);
    if (phase === 'old-refresh' && offset === 0) return old;
    return phase === 'latest' ? freshPage(offset) : page(offset, 31);
  });
  const { cache, view } = fixture(load);
  const mounted = render(view());
  await screen.findByText('Tool 0');
  await waitFor(() => expect(intersections.size).toBe(1));
  await act(async () => intersections.forEach(callback => callback()));
  await waitFor(() => expect(cache.current.last).toBe(1));
  phase = 'old-refresh';
  let refreshing!: Promise<void>;
  await act(async () => { refreshing = cache.current.refresh!({ force: true }); });
  for (const revision of ['uninstall-1', 'sources-2', 'uninstall-3']) mounted.rerender(view('', true, 'all', revision));
  phase = 'latest'; clock.mockReturnValue(20_000);
  await act(async () => intersections.forEach(callback => callback()));
  await waitFor(() => expect(cache.current.pages.has(2)).toBe(true));
  await act(async () => { finish(page(0, 31)); await refreshing; });
  await waitFor(() => expect(cache.current.pages.get(0)?.some(row => row.pluginId === 'plugin-99')).toBe(true));
  expect(cache.current.pages.get(1)?.map(row => row.pluginId)).toEqual(freshPage(10).items.map(row => row.pluginId));
  expect(load.mock.calls.filter(([input]) => !input.counts && !input.cursor)).toHaveLength(3);
  expect(screen.getByText('Tool 99')).toBeTruthy();
});

it.each(['resolved', 'rejected'] as const)('rechecks an invalidated first batch once after it is %s', async outcome => {
  let finish!: (value: PluginMarketPage) => void, fail!: (error: Error) => void;
  const first = new Promise<PluginMarketPage>((resolve, reject) => { finish = resolve; fail = reject; });
  let initial = true;
  const load = vi.fn(async (input: PluginMarketQuery) => {
    if (input.counts) return page(0, 2);
    if (initial) { initial = false; return first; }
    return page(0, 2);
  });
  const { cache, view } = fixture(load);
  const mounted = render(view());
  await waitFor(() => expect(load.mock.calls.filter(([input]) => !input.counts)).toHaveLength(1));
  for (const revision of ['installed-1', 'source-2', 'uninstalled-3']) mounted.rerender(view('', true, 'all', revision));
  expect(load.mock.calls.filter(([input]) => !input.counts)).toHaveLength(1);
  await act(async () => { if (outcome === 'resolved') finish(page(0, 1)); else fail(new Error('obsolete first read failed')); });
  expect(await screen.findByText('Tool 1')).toBeTruthy();
  expect(load.mock.calls.filter(([input]) => !input.counts)).toHaveLength(2);
  expect(cache.current.pages.get(0)?.map(row => row.pluginId)).toEqual(['plugin-0', 'plugin-1']);
});

it('merges successful custom page results while retaining only failed sources', async () => {
  const official = item(0);
  const custom = (index: number, source: string, name: string) => ({ ...item(index), sourceType: 'local-market' as const, sourceMarketName: source, name });
  let response: PluginMarketPage = { ...page(0, 4), counts: null,
    items: [official, custom(1, 'working', 'Working old'), custom(2, 'removed', 'Removed source'), custom(3, 'failed', 'Failed source')],
    customSourceNames: ['working', 'removed', 'failed'] };
  const load = vi.fn(async () => response);
  const { cache, view } = fixture(load);
  render(view());
  const officialCard = await screen.findByText('Tool 0');
  response = { ...response, items: [custom(1, 'working', 'Working updated'), custom(4, 'new-source', 'Added source')],
    unavailableReason: 'official unavailable', customSourceNames: ['working', 'failed', 'new-source'], unavailableCustomSourceNames: ['failed'] };
  await act(async () => { await cache.current.refresh!({ force: true }); });
  expect(screen.getByText('Working updated')).toBeTruthy();
  expect(screen.getByText('Added source')).toBeTruthy();
  expect(screen.getByText('Failed source')).toBeTruthy();
  expect(screen.queryByText('Removed source')).toBeNull();
  expect(screen.getByText('Tool 0')).toBe(officialCard);
  expect(cache.current.metadata?.customSourceNames).toEqual(response.customSourceNames);
  expect(cache.current.metadata?.unavailableReason).toBe('official unavailable');
  response = { ...page(0, 1), counts: null, items: [{ ...official, name: 'Recovered official' }] };
  await act(async () => { await cache.current.refresh!({ force: true }); });
  expect(screen.getByText('Recovered official')).toBeTruthy();
  expect(screen.queryByText('Failed source')).toBeNull();
  expect(cache.current.metadata?.customSourceNames).toEqual([]);
});

it('shows first-page cards without waiting for the independent count', async () => {
  const load = vi.fn((input: PluginMarketQuery) => input.counts
    ? new Promise<PluginMarketPage>(() => {})
    : Promise.resolve({ ...page(0, 1), counts: null }));
  const { view } = fixture(load);
  render(view());
  expect(await screen.findByText('Tool 0')).toBeTruthy();
});

it('updates an installed or uninstalled row in place before the market snapshot refresh', async () => {
  const load = vi.fn(async () => page(0, 1));
  const { view } = fixture(load, item => <article>{item.name}:{item.installState}</article>);
  const mounted = render(view('', true, 'all', 'revision', []));
  const row = await screen.findByText('Tool 0:not-installed');
  const ghost: InstalledGhost = { manifest: { schemaVersion: 2, id: 'tool-0', name: 'Tool 0', version: '1.0.0', kind: 'chip', entry: 'main.js' },
    dir: '/fixture/tool-0', namespace: null, enabled: true, approval: { state: 'approved', revision: 'receipt-test' },
    publishingSource: { kind: 'public-market', pluginId: 'plugin-0' } };
  mounted.rerender(view('', true, 'all', 'revision', [ghost]));
  expect(screen.getByText('Tool 0:installed')).toBe(row);
  const staleSnapshot = [{ ...item(0), installState: 'installed' as const }];
  mounted.rerender(view('', true, 'all', 'revision', [ghost], staleSnapshot));
  mounted.rerender(view('', true, 'all', 'revision', [], staleSnapshot));
  expect(screen.getByText('Tool 0:not-installed')).toBe(row);
  expect(load.mock.calls).toHaveLength(2);
});

it('does not render unchanged cards or signed-url renewals and renders only a changed card', async () => {
  let name = 'Tool 1', signature = 'first';
  const renderItem = vi.fn((item: PluginMarketItem) => <article>{item.name}</article>);
  const load = vi.fn(async () => ({ ...page(0, 2), items: [
    { ...item(0), usageStatistics: { usageCount: '4', asOf: signature }, icon: { sha256: 'a'.repeat(64), mimeType: 'image/png', sizeBytes: 12,
      url: `https://icons.invalid/${signature}`, expiresAt: '2099-01-01T00:00:00.000Z' } },
    { ...item(1), name },
  ] }));
  const { cache, view } = fixture(load, renderItem);
  render(view());
  await screen.findByText('Tool 0');
  await waitFor(() => expect(cache.current.refresh).toBeDefined());
  const before = renderItem.mock.calls.length;
  signature = 'second';
  await act(async () => { await cache.current.refresh!({ force: true }); });
  expect(renderItem).toHaveBeenCalledTimes(before);
  expect(cache.current.pages.get(0)?.[0].icon?.url).toBe('https://icons.invalid/first');
  cache.current.countsAt = 0;
  const requestsBeforeRenewal = load.mock.calls.length;
  await act(async () => { await cache.current.refresh!({ force: true, renewIcons: true }); });
  expect(load.mock.calls.length - requestsBeforeRenewal).toBe(1);
  expect(cache.current.pages.get(0)?.[0].icon?.url).toBe('https://icons.invalid/second');
  expect(renderItem).toHaveBeenCalledTimes(before + 1);
  name = 'Changed tool';
  await act(async () => { await cache.current.refresh!({ force: true }); });
  expect(screen.getByText('Changed tool')).toBeTruthy();
  expect(renderItem).toHaveBeenCalledTimes(before + 2);
});

it('publishes renewed image props when renewal joins an in-flight catalog refresh', async () => {
  const value = (url: string): PluginMarketPage => ({ ...page(0, 1), items: [{ ...item(0),
    icon: { sha256: 'a'.repeat(64), mimeType: 'image/png', sizeBytes: 12, url, expiresAt: '2030-01-01T00:00:00Z' } }] });
  let hold = false;
  let finish!: (value: PluginMarketPage) => void;
  const load = vi.fn(async (input: PluginMarketQuery) => !input.counts && hold
    ? new Promise<PluginMarketPage>(resolve => { finish = resolve; }) : value('https://icons.invalid/old'));
  const { cache, view } = fixture(load, item => <article>{item.name}
    <GhostPluginIcon iconId={item.ghostId} iconName={item.name} iconDataUrl={item.icon?.url} />
  </article>);
  render(view());
  const card = await screen.findByText('Tool 0');
  const image = card.querySelector('img')!;
  expect(image.getAttribute('src')).toBe('https://icons.invalid/old');
  fireEvent.error(image);
  expect(card.querySelector('img')).toBeNull();
  hold = true;
  let ordinary!: Promise<void>;
  act(() => { ordinary = cache.current.refresh!({ force: true }); });
  await waitFor(() => expect(finish).toBeDefined());
  const renewal = cache.current.refresh!({ force: true, renewIcons: true });
  await act(async () => { finish(value('https://icons.invalid/new')); await Promise.all([ordinary, renewal]); });
  expect(cache.current.pages.get(0)?.[0].icon?.url).toBe('https://icons.invalid/new');
  expect(card.querySelector('img')?.getAttribute('src')).toBe('https://icons.invalid/new');
  expect(load.mock.calls.filter(([input]) => !input.counts)).toHaveLength(2);
});

it('keeps visible batches while rebuilding an invalid continuation in the background', async () => {
  let changed = false;
  let release: ((page: PluginMarketPage) => void) | undefined;
  const load = vi.fn(async (input: PluginMarketQuery) => {
    if (input.counts) return page(0, 12);
    if (input.cursor === '10' && !changed) { changed = true; throw new Error('[PLUGIN_LIST_CHANGED] changed'); }
    if (changed && !input.cursor) return new Promise<PluginMarketPage>(resolve => { release = resolve; });
    return page(Number(input.cursor ?? 0), 12);
  });
  const { cache, view } = fixture(load);
  render(view());
  await screen.findByText('Tool 0');
  await waitFor(() => expect(intersections.size).toBe(1));
  await act(async () => intersections.forEach(callback => callback()));
  await waitFor(() => expect(release).toBeDefined());
  expect(screen.getByText('Tool 0')).toBeTruthy();
  await act(async () => { release!(page(0, 12)); });
  await waitFor(() => expect(cache.current.last).toBe(1));
  expect(cache.current.pages.size).toBe(2);
  expect(cache.current.error).toBeNull();
});

it('keeps fallback custom plugins unique across resident batches during an outage refresh', async () => {
  let unavailable = false;
  const custom = [20, 21].map(index => ({ ...item(index), name: `Custom ${index}`,
    sourceType: 'local-market' as const, sourceMarketName: 'Working source' }));
  const load = vi.fn(async (input: PluginMarketQuery) => input.counts ? page(0, 22) : unavailable
    ? { ...page(0, 2), items: custom, counts: null, unavailableReason: 'official unavailable', customSourceNames: ['Working source'] }
    : { ...page(Number(input.cursor ?? 0), 22), counts: null, customSourceNames: ['Working source'] });
  const { cache, view } = fixture(load);
  render(view());
  const firstCard = await screen.findByText('Tool 0');
  await waitFor(() => expect(intersections.size).toBe(1));
  await act(async () => intersections.forEach(callback => callback()));
  await waitFor(() => expect(cache.current.last).toBe(1));
  unavailable = true;
  await act(async () => { await cache.current.refresh!({ force: true }); });
  const items = [...cache.current.pages.values()].flat();
  expect(items.filter(row => row.pluginId === 'plugin-20')).toHaveLength(1);
  expect(items.filter(row => row.pluginId === 'plugin-21')).toHaveLength(1);
  expect(items).toHaveLength(22);
  expect([...cache.current.sizes.values()].reduce((sum, size) => sum + size.all, 0)).toBe(22);
  expect(items.filter(row => row.sourceType === 'server')).toHaveLength(20);
  expect(screen.getByText('Tool 0')).toBe(firstCard);
});

it('updates source group headings together with refreshed custom cards', async () => {
  let middleSource = 'Source A';
  const load = vi.fn(async () => ({ ...page(0, 3),
    customSourceNames: ['Source A', 'Source B', 'Source C'],
    items: [item(0), item(1), item(2)].map((item, index) => ({ ...item,
      sourceType: 'git-market' as const, sourceMarketName: index === 2 ? 'Source B' : index === 1 ? middleSource : 'Source A' })),
  }));
  const { cache, view } = fixture(load);
  render(view('', true, 'custom'));
  await screen.findByRole('heading', { name: 'Source B' });
  expect(screen.queryByRole('heading', { name: 'Source C' })).toBeNull();
  middleSource = 'Source C';
  await act(async () => { await cache.current.refresh!({ force: true }); });
  expect(screen.getByRole('heading', { name: 'Source C' })).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'Source B' })).toBeTruthy();
});

it.each(['unknown', 'failed'])('throttles %s counts across tab and scope switches', async state => {
  const load = vi.fn(async (input: PluginMarketQuery) => {
    if (state === 'failed' && input.counts) throw new Error('count unavailable');
    return { ...page(0, 1), counts: null };
  });
  const { view } = fixture(load);
  const mounted = render(view());
  await screen.findByText('Tool 0');
  mounted.rerender(view('', false));
  mounted.rerender(view('', true));
  mounted.rerender(view('', true, 'official'));
  await screen.findByText('Tool 0');
  expect(load.mock.calls.filter(([input]) => input.counts === true)).toHaveLength(1);
});

it('defers the hidden market read until visible and reuses its page on later tab switches', async () => {
  vi.useFakeTimers();
  const load = vi.fn(async () => page(0, 1));
  const { view } = fixture(load);
  const mounted = render(view('', false));
  await act(async () => { await vi.runOnlyPendingTimersAsync(); });
  expect(load).not.toHaveBeenCalled();
  mounted.rerender(view('', true));
  await act(async () => { await vi.runOnlyPendingTimersAsync(); });
  expect(screen.getByText('Tool 0')).toBeTruthy();
  mounted.rerender(view('', false));
  mounted.rerender(view('', true));
  await act(async () => { await vi.runOnlyPendingTimersAsync(); });
  expect(load).toHaveBeenCalledTimes(2);
});

it.each(['', 'Tool'])('excludes installed plugins only during search for query "%s", retaining conflicts', async query => {
  vi.useFakeTimers();
  const installed = [
    { ...item(0), installState: 'installed' as const },
    { ...item(1), installState: 'update-available' as const },
  ];
  const available = [item(2), { ...item(3), installState: 'conflict' as const }];
  const load = vi.fn(async (input: PluginMarketQuery) => {
    const items = input.excludeInstalled ? available : [...installed, ...available];
    return { ...page(0, 4), items, nextCursor: null,
      counts: { all: items.length, public: items.length, organization: 0, personal: 0, custom: 0 } };
  });
  const { cache, view } = fixture(load);
  const mounted = render(view(query));
  await act(async () => { await vi.runOnlyPendingTimersAsync(); });
  expect(Boolean(screen.queryByText('Tool 0'))).toBe(!query);
  expect(Boolean(screen.queryByText('Tool 1'))).toBe(!query);
  expect(screen.getByText('Tool 2')).toBeTruthy();
  expect(screen.getByText('Tool 3')).toBeTruthy();
  const expectedCount = query ? 2 : 4;
  expect(cache.current.counts).toMatchObject({ all: expectedCount, public: expectedCount });
  expect(load).toHaveBeenCalledTimes(2);
  expect(load.mock.calls.every(([input]) => input.excludeInstalled === Boolean(query))).toBe(true);
  if (!query) {
    const browseCache = cache.current;
    mounted.rerender(view('Tool'));
    expect(screen.getByText('Tool 2')).toBeTruthy();
    expect(screen.queryByText('Tool 0')).toBeNull();
    expect(screen.queryByText('Tool 1')).toBeNull();
    expect(browseCache.pages.get(0)).toHaveLength(4);
  }
});

it('reuses search-wide counts across source filters and recounts for a new search', async () => {
  const load = vi.fn(async (query: PluginMarketQuery) => ({ ...page(0), counts: query.counts === false ? null : page(0).counts }));
  const { cache, view } = fixture(load);
  const mounted = render(view());
  await screen.findByText('Tool 0');
  mounted.rerender(view('', true, 'official'));
  await waitFor(() => expect(load).toHaveBeenCalledTimes(3));
  expect(load).toHaveBeenLastCalledWith(expect.objectContaining({ scope: 'public', counts: false }));
  expect(cache.current.counts?.all).toBe(120);
  mounted.rerender(view('new search', true, 'official'));
  await waitFor(() => expect(load).toHaveBeenCalledTimes(5));
  expect(load).toHaveBeenLastCalledWith(expect.objectContaining({ query: 'new search', counts: true }));
});

it('advances at the sentinel and retains up to thirty visible batches', async () => {
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(150);
  const load = vi.fn(async (query: PluginMarketQuery) => {
    const start = Number(query.cursor ?? 0);
    const result = page(start, 100_000);
    return { ...result, ...sortedBy(query),
      items: start === 70 ? [item(0), ...result.items.slice(1)] : result.items,
      ...(query.counts === false ? { counts: null } : {}) };
  });
  const { cache, view } = fixture(load);
  render(view());
  await screen.findByText('Tool 0');
  expect(load).toHaveBeenCalledTimes(2);
  expect(load).toHaveBeenCalledWith(expect.objectContaining({ limit: 100, cursor: null, counts: false }));
  expect(cache.current.counts?.all).toBe(100_000);
  expect(screen.getAllByRole('article').length).toBeLessThanOrEqual(6);
  for (let index = 1; index <= 31; index++) {
    fireEvent.scroll(screen.getByRole('main'), { target: { scrollTop: index * 750 } });
    act(() => intersections.forEach(callback => { callback(); callback(); }));
    await waitFor(() => expect(cache.current.last).toBe(index));
    if (index === 7) {
      expect(cache.current.pages.has(0)).toBe(true);
      expect(cache.current.pages.get(7)?.some(item => item.pluginId === 'plugin-0')).toBe(false);
      act(() => readVisibleRange?.(0, 3));
      expect(load).toHaveBeenCalledTimes(9);
    }
  }
  expect(load).toHaveBeenCalledTimes(33);
  expect(cache.current.pages.size).toBe(30);
  expect(cache.current.pages.has(0)).toBe(false);
  expect(cache.current.pages.get(7)?.some(item => item.pluginId === 'plugin-0')).toBe(false);
  expect(cache.current.sizes.get(7)?.all).toBe(9);
  expect(cache.current.counts?.all).toBe(100_000);
  act(() => readVisibleRange?.(0, 3));
  await waitFor(() => expect(cache.current.pages.has(0)).toBe(true));
  expect(load).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: null, counts: false }));
  expect(cache.current.counts?.all).toBe(100_000);
});

it('renders short filtered pages contiguously after an empty page with a continuation', async () => {
  const load = vi.fn(async (query: PluginMarketQuery) => query.cursor === null
    ? { ...page(0), items: [], nextCursor: '10' }
    : { ...page(10, 12), nextCursor: null });
  const { cache, view } = fixture(load);
  render(view());
  await waitFor(() => expect(cache.current.metadata).not.toBeNull());
  await waitFor(() => expect(intersections.size).toBeGreaterThan(0));
  act(() => intersections.forEach(callback => callback()));
  await screen.findByText('Tool 10');
  expect(screen.getByText('Tool 11')).toBeTruthy();
  expect(screen.getAllByRole('article')).toHaveLength(2);
  expect(screen.queryByText('Tool 0')).toBeNull();
});

it('coalesces queued item searches while counts run independently', async () => {
  vi.useFakeTimers();
  const responses = new Map<string, (page: PluginMarketPage) => void>();
  const load = vi.fn((query: PluginMarketQuery) => query.counts ? Promise.resolve(page(0, 1))
    : new Promise<PluginMarketPage>(resolve => responses.set(query.query ?? '', resolve)));
  const itemReads = () => load.mock.calls.filter(([input]) => input.counts === false);
  const { view } = fixture(load);
  const mounted = render(view('old'));
  await act(async () => { await vi.advanceTimersByTimeAsync(250); });
  expect(responses.has('old')).toBe(true);
  mounted.rerender(view('intermediate'));
  await act(async () => { await vi.advanceTimersByTimeAsync(250); });
  expect(itemReads()).toHaveLength(1);
  mounted.rerender(view('new'));
  await act(async () => { await vi.advanceTimersByTimeAsync(250); });
  expect(itemReads()).toHaveLength(1);
  await act(async () => { responses.get('old')!({ ...page(0, 1), items: [{ ...item(0), name: 'Old result' }] }); });
  expect(responses.has('intermediate')).toBe(false);
  expect(responses.has('new')).toBe(true);
  expect(itemReads()).toHaveLength(2);
  await act(async () => { responses.get('new')!({ ...page(0, 1), items: [{ ...item(1), name: 'New result' }] }); });
  expect(screen.queryByText('Old result')).toBeNull();
  expect(screen.getByText('New result')).toBeTruthy();
  expect(load).toHaveBeenLastCalledWith(expect.objectContaining({ query: 'new', excludeInstalled: true }));
});

it('reads the current query when returning to it while its obsolete request is still pending', async () => {
  vi.useFakeTimers();
  const responses: Array<(page: PluginMarketPage) => void> = [];
  const load = vi.fn((query: PluginMarketQuery) => query.counts ? Promise.resolve(page(0, 1))
    : new Promise<PluginMarketPage>(resolve => responses.push(resolve)));
  const itemReads = () => load.mock.calls.filter(([input]) => input.counts === false);
  const { cache, view } = fixture(load);
  const mounted = render(view('same'));
  await act(async () => { await vi.advanceTimersByTimeAsync(250); });
  mounted.rerender(view('other'));
  await act(async () => { await vi.advanceTimersByTimeAsync(250); });
  mounted.rerender(view('same'));
  await act(async () => { await vi.advanceTimersByTimeAsync(250); });
  expect(itemReads()).toHaveLength(1);
  await act(async () => { responses[0](page(0, 1)); });
  expect(itemReads()).toHaveLength(2);
  await act(async () => { responses[1](page(0, 1)); });
  expect(cache.current.counts?.all).toBe(1);
  expect(screen.getByText('Tool 0')).toBeTruthy();
});

it('retries a failed page and reuses the same query after a detail return', async () => {
  const load = vi.fn().mockRejectedValueOnce(new Error('unavailable')).mockResolvedValue(page(0, 1));
  const { cache, view } = fixture(load);
  const mounted = render(view());
  fireEvent.click(await screen.findByRole('button', { name: 'commonUi.retry' }));
  await screen.findByText('Tool 0');
  mounted.unmount();
  render(view());
  await screen.findByText('Tool 0');
  expect(cache.current.counts?.all).toBe(1);
  expect(load).toHaveBeenCalledTimes(3);
});

it('keeps cards while a source loads and reuses unchanged warm source cards', async () => {
  let finish!: (value: PluginMarketPage) => void;
  const load = vi.fn((input: PluginMarketQuery) => input.scope === 'public'
    ? new Promise<PluginMarketPage>(resolve => { finish = resolve; }) : Promise.resolve(page(0, 2)));
  const rendered = vi.fn((row: PluginMarketItem) => <article>{row.name}</article>);
  const { cache, view } = fixture(load, rendered);
  const mounted = render(view());
  const original = await screen.findByText('Tool 0');
  await act(async () => {});
  vi.useFakeTimers();
  mounted.rerender(view('', true, 'official'));
  expect(screen.queryByText('Tool 0')).toBe(original);
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(screen.getByText('Tool 0')).toBe(original);
  expect(screen.getByText('ccAgent.common.loading')).toBeTruthy();
  await act(async () => { finish(page(0, 2)); });
  expect(screen.getByText('Tool 0')).toBe(original);
  expect(screen.queryByText('ccAgent.common.loading')).toBeNull();
  const reads = load.mock.calls.length, renders = rendered.mock.calls.length;
  for (const scope of ['all', 'official', 'all', 'official'] as const) {
    mounted.rerender(view('', true, scope));
    expect(screen.getByText('Tool 0')).toBe(original);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  }
  expect(load).toHaveBeenCalledTimes(reads);
  expect(rendered).toHaveBeenCalledTimes(renders);
  expect(cache.current.pages.size).toBe(1);
});

it('evicts the least recently used source after four keys and isolates a new owner', async () => {
  const load = vi.fn(async (input: PluginMarketQuery) => page(Number(input.cursor ?? 0), 1));
  const { cache, view } = fixture(load);
  const mounted = render(view()); await screen.findByText('Tool 0');
  await act(async () => {});
  vi.useFakeTimers();
  for (const scope of ['official', 'organization', 'custom', 'all'] as const) {
    mounted.rerender(view('', true, scope));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.queryByText('Tool 0')).toBeTruthy();
    expect(cache.current.variants!.size).toBeLessThanOrEqual(4);
  }
  const beforeWarm = load.mock.calls.length;
  mounted.rerender(view('', true, 'official')); await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(load).toHaveBeenCalledTimes(beforeWarm);
  mounted.rerender(view('Tool', true, 'all'));
  await act(async () => { await vi.advanceTimersByTimeAsync(250); });
  expect(load.mock.calls.some(([input]) => input.query === 'Tool')).toBe(true);
  const beforeEvicted = load.mock.calls.length;
  mounted.rerender(view('', true, 'organization'));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(load.mock.calls.length).toBeGreaterThan(beforeEvicted);
  mounted.rerender(view('', true, 'all', 'revision', undefined, undefined, 'another-owner', () => new Promise<PluginMarketPage>(() => {})));
  expect(screen.queryByText('Tool 0')).toBeNull();
});

it('keeps usable cards on a failed source and shares its pending count across sources', async () => {
  let counts!: (value: PluginMarketPage) => void;
  const load = vi.fn((input: PluginMarketQuery) => input.counts
    ? new Promise<PluginMarketPage>(resolve => { counts = resolve; })
    : input.scope === 'public' ? Promise.reject(new Error('temporary source failure'))
      : Promise.resolve({ ...page(0, 1), counts: null }));
  const { cache, view } = fixture(load);
  const mounted = render(view()); const original = await screen.findByText('Tool 0');
  await waitFor(() => expect(counts).toBeDefined());
  vi.useFakeTimers(); mounted.rerender(view('', true, 'official'));
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(screen.getByText('Tool 0')).toBe(original);
  expect(screen.getByRole('button', { name: 'commonUi.retry' })).toBeTruthy();
  expect(screen.queryByText('ccAgent.common.loading')).toBeNull();
  await act(async () => { counts(page(0, 1)); });
  expect(cache.current.counts?.all).toBe(1);
  expect(load.mock.calls.filter(([input]) => input.counts)).toHaveLength(1);
});

it('defers hidden prewarm page reads, counts, and refreshes until the idle callback runs', async () => {
  vi.useFakeTimers();
  const idleCallbacks = new Map<number, IdleRequestCallback>();
  let nextIdleId = 1;
  const requestIdle = vi.fn((callback: IdleRequestCallback) => {
    const id = nextIdleId++;
    idleCallbacks.set(id, callback);
    return id;
  });
  const cancelIdle = vi.fn((id: number) => {
    idleCallbacks.delete(id);
  });
  vi.stubGlobal('requestIdleCallback', requestIdle);
  vi.stubGlobal('cancelIdleCallback', cancelIdle);

  const load = vi.fn(async (input: PluginMarketQuery) => page(Number(input.cursor ?? 0), 1));
  const cache = { current: emptyPluginBrowserCache() };
  const scroll = createRef<HTMLElement | null>();
  const renderBrowser = (visible: boolean, revision = 'rev-1') => (
    <main ref={scroll}>
      <PluginCatalogBrowser
        cacheRef={cache}
        ownerKey="owner"
        revision={revision}
        query=""
        scope="all"
        onScope={() => {}}
        visible={visible}
        prewarm
        showOrganization={false}
        scrollRef={scroll}
        loadPage={load}
        online
        renderItem={entry => <article>{entry.name}</article>}
      />
    </main>
  );

  const mounted = render(renderBrowser(false, 'rev-1'));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(requestIdle).toHaveBeenCalledTimes(1);
  expect(load).not.toHaveBeenCalled();

  mounted.rerender(renderBrowser(false, 'rev-2'));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(load).not.toHaveBeenCalled();

  await act(async () => {
    const callbacks = [...idleCallbacks.values()];
    idleCallbacks.clear();
    callbacks.forEach(callback => callback({ didTimeout: false, timeRemaining: () => 50 }));
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(load.mock.calls.some(([input]) => input.counts === false)).toBe(true);
  expect(load.mock.calls.some(([input]) => input.counts === true)).toBe(true);

  const afterFirstIdle = load.mock.calls.length;
  mounted.rerender(renderBrowser(false, 'rev-3'));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(load).toHaveBeenCalledTimes(afterFirstIdle);

  mounted.rerender(renderBrowser(true, 'rev-3'));
  expect(cancelIdle).toHaveBeenCalled();
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(load.mock.calls.length).toBeGreaterThan(afterFirstIdle);
});
