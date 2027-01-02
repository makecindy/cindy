import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  parsePluginManagementProjectState,
  parsePluginManagementProject,
  parsePluginManagementSnapshot,
  readLegacyManagedPlugin,
  readLegacyManagedPlugins,
  hasPluginCatalogPaging,
  parsePluginManagementMarketPage,
  parsePluginManagementDetail,
  parsePluginManagementRecommendations,
} from '../remotePluginManagementClient';

const snapshot = {
  version: 1,
  ghosts: [],
  market: { items: [], customSourceNames: [], unavailableCustomSourceNames: [] },
};
describe('paged Host reads', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('uses only an explicit old-Host parameter rejection as legacy capability discovery', async () => {
    const invoke = vi.fn().mockRejectedValueOnce(Object.assign(new Error('old Host'), { code: 'INVALID_PARAMS' }))
      .mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 'UNAVAILABLE' }))
      .mockResolvedValueOnce({ result: { catalogPaging: true } });
    vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke } } });
    expect(await hasPluginCatalogPaging('target')).toBe(false);
    await expect(hasPluginCatalogPaging('target')).rejects.toThrow('offline');
    expect(await hasPluginCatalogPaging('target')).toBe(true);
    expect(invoke.mock.calls.every(call => JSON.stringify(call).includes('capabilities'))).toBe(true);
  });
  it.each([{}, { sizeBytes: 1200 }])('accepts market responses with optional package size %o', (metadata) => {
    const item = { pluginId: 'market/weather', ghostId: 'weather', releaseId: 'release', name: 'Weather',
      version: '1.0.0', scope: 'public', publisherKind: 'official', sourceType: 'server', ...metadata };
    const market = { ...snapshot.market, items: [item] };
    const detail = { ...item, manifest: { schemaVersion: 3, minCindyVersion: '0.1.61',
      id: 'weather', name: 'Weather', version: '1.0.0', kind: 'chip', entry: 'main.js' } };
    expect(parsePluginManagementSnapshot({ ...snapshot, market }).market.items).toEqual([item]);
    expect(parsePluginManagementMarketPage({ ...market, nextCursor: null, counts: null }).items).toEqual([item]);
    expect(parsePluginManagementRecommendations([item])).toEqual([item]);
    expect(parsePluginManagementDetail(detail)).toEqual(detail);
  });
  it('accepts only unique, bounded public server recommendations', () => {
    const official = { pluginId: 'market/weather', ghostId: 'weather', releaseId: 'release', name: 'Weather',
      scope: 'public', publisherKind: 'official', sourceType: 'server' };
    const community = { ...official, pluginId: 'market/notes', publisherKind: 'personal' };
    const unattributed = { ...official, pluginId: 'market/legacy', publisherKind: null };
    expect(parsePluginManagementRecommendations([official, community, unattributed])).toEqual([official, community, unattributed]);
    for (const change of [
      { scope: 'organization' }, { scope: 'personal' }, { publisherKind: 'unknown' },
      { sourceType: 'local-market' }, { sourceType: 'git-market' },
    ]) expect(() => parsePluginManagementRecommendations([{ ...official, ...change }])).toThrow('INVALID_RESPONSE');
    expect(() => parsePluginManagementRecommendations([official, official])).toThrow('INVALID_RESPONSE');
    expect(() => parsePluginManagementRecommendations(Array.from({ length: 13 }, (_, i) => ({ ...official, pluginId: `market/${i}` }))))
      .toThrow('INVALID_RESPONSE');
  });
  it('rejects invalid source counts while preserving bounded custom grouping metadata', () => {
    const page = { ...snapshot.market, nextCursor: null, counts: { all: 1, public: 0, organization: 0, personal: 0, custom: 1 },
      customSourceNames: ['team'], customSourceCounts: [{ name: 'team', count: 1 }] };
    expect(parsePluginManagementMarketPage(page).customSourceCounts).toEqual(page.customSourceCounts);
    const counts = { ...page.counts, official: 0, community: 0 };
    expect(parsePluginManagementMarketPage({ ...page, counts }).counts).toEqual(counts);
    for (const change of [{ official: 1 }, { community: -1 }, { official: '0' }])
      expect(() => parsePluginManagementMarketPage({ ...page, counts: { ...counts, ...change } })).toThrow('INVALID_RESPONSE');
    expect(() => parsePluginManagementMarketPage({ ...page, customSourceCounts: [{ name: 'other', count: 1 }] })).toThrow('INVALID_RESPONSE');
    expect(() => parsePluginManagementMarketPage({ ...page, counts: { ...page.counts, all: 12 } })).toThrow('INVALID_RESPONSE');
    const publicCounts = { all: 3, public: 2, organization: 0, personal: 0, custom: 1 };
    expect(parsePluginManagementMarketPage({ ...page, counts: { ...publicCounts, organizationAdopted: 2 } }).counts)
      .toEqual({ ...publicCounts, organizationAdopted: 2 });
    for (const organizationAdopted of [-1, 1.5, 3])
      expect(() => parsePluginManagementMarketPage({ ...page, counts: { ...publicCounts, organizationAdopted } })).toThrow('INVALID_RESPONSE');
  });
});
describe('remote project response boundaries', () => {
  it('requires an explicit fixed-share installation capability from the selected Host', () => {
    expect(parsePluginManagementSnapshot(snapshot).localShares).toBeUndefined();
    expect(parsePluginManagementSnapshot({ ...snapshot, localShares: true }).localShares).toBe(true);
    expect(() => parsePluginManagementSnapshot({ ...snapshot, localShares: 'true' })).toThrow('INVALID_RESPONSE');
  });
  it('keeps a recognized reconnect location and drops anything else without rejecting the snapshot', () => {
    const ghost = { instanceKey: 'jira', enabled: true, approval: { state: 'approved', revision: 'r1' }, manifest: {
      schemaVersion: 3, minCindyVersion: '0.1.61', id: 'jira', name: 'Jira', version: '1.0.0', kind: 'chip', entry: 'main.js' } };
    const read = (fields: object) => parsePluginManagementSnapshot({ ...snapshot, ghosts: [{ ...ghost, ...fields }] }).ghosts;
    expect(read({ accountReconnect: 'here' })).toEqual([{ ...ghost, accountReconnect: 'here' }]);
    expect(read({ accountReconnect: 'source' })).toEqual([{ ...ghost, accountReconnect: 'source' }]);
    expect(read({})).toEqual([ghost]);
    for (const accountReconnect of [null, 'elsewhere', { sourcePluginName: 'Private source' }]) {
      expect(read({ accountReconnect })).toEqual([ghost]);
    }
  });
  it('distinguishes old Host capability absence from a supported empty project catalogue', () => {
    expect(parsePluginManagementSnapshot(snapshot).projects).toBeUndefined();
    expect(parsePluginManagementSnapshot({ ...snapshot, projects: [] }).projects).toEqual([]);
  });
  it('accepts optional target display paths and an explicit browser capability while rejecting malformed declarations', () => {
    const project = { id: 'b', name: 'Cindy', path: 'D:\\Projects\\Cindy' };
    expect(parsePluginManagementProject(project)).toEqual(project);
    expect(parsePluginManagementSnapshot({ ...snapshot, projects: [project], projectBrowse: true }).projectBrowse).toBe(true);
    for (const path of [42, '', 'bad\0path', 'x'.repeat(32769)]) {
      expect(() => parsePluginManagementProject({ ...project, path })).toThrow('INVALID_RESPONSE');
      expect(() => parsePluginManagementSnapshot({ ...snapshot, projects: [{ ...project, path }] })).toThrow('INVALID_RESPONSE');
    }
    expect(() => parsePluginManagementSnapshot({ ...snapshot, projectBrowse: 'yes' })).toThrow('INVALID_RESPONSE');
  });
  it.each<unknown[]>([
    [
      { id: 'a', name: 'Cindy' },
      { id: 'a', name: 'Other' },
    ],
    [{ id: '', name: 'Cindy' }],
    [{ id: 'a', name: null }],
  ])('rejects ambiguous or malformed Host project declarations', (projects) => {
    expect(() => parsePluginManagementSnapshot({ ...snapshot, projects })).toThrow(
      'INVALID_RESPONSE',
    );
  });
  it('binds project state to the requested identity and a valid revision before enabling any writes', () => {
    const state = { projectId: 'a', revision: 'a'.repeat(64), disabled: ['_ns__team__notes'] };
    expect(parsePluginManagementProjectState(state, 'a')).toEqual(state);
    expect(() => parsePluginManagementProjectState(state, 'b')).toThrow('INVALID_RESPONSE');
    expect(() => parsePluginManagementProjectState({ ...state, revision: 'stale' }, 'a')).toThrow(
      'INVALID_RESPONSE',
    );
    expect(() => parsePluginManagementProjectState({ ...state, disabled: [true] }, 'a')).toThrow(
      'INVALID_RESPONSE',
    );
  });
});

describe('older Host plugin presentation', () => {
  afterEach(() => vi.unstubAllGlobals());
  const item = {
    ref: { collectionId: 'plugins', kind: 'plugin', id: '_ns__team__notes' },
    revision: 'r1',
    display: {
      title: { fallback: 'Notes', translations: { 'zh-CN': '笔记' } },
      subtitle: 'Read and organize notes',
      avatar: { kind: 'asset', value: 'data:image/png;base64,aWNvbg==', fallbackText: 'N' },
      status: { label: 'disabled' },
    },
    actions: [{ id: 'enable', label: 'Enable' }],
  };
  function host(response: unknown) {
    const invoke = vi.fn(async () => response);
    vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke } } });
    return invoke;
  }
  it('keeps the selected Host instance, icon, localized name and actual enable state', async () => {
    const invoke = host({ items: [item] });
    const rows = await readLegacyManagedPlugins('old-host', 'zh-CN');
    expect(rows).toEqual([
      {
        id: '_ns__team__notes',
        name: '笔记',
        description: 'Read and organize notes',
        iconDataUrl: item.display.avatar.value,
        enabled: false,
      },
    ]);
    expect(invoke.mock.calls[0]).toMatchObject([
      'old-host',
      expect.any(String),
      [{ client: { locale: 'zh-CN' } }],
    ]);
  });
  it('reads structured detail facts instead of discarding everything except fallback text', async () => {
    const facts = {
      tools: [{ name: 'read_notes', description: 'Read saved notes' }],
      permissions: [{ title: 'Read notes', description: 'Only the declared notes service' }],
      details: [{ key: 'author', title: 'Author', value: 'Example Team' }],
    };
    const invoke = host({
      ...item,
      blocks: [
        { id: 'about', primitive: 'markdown', fallbackMarkdown: 'Full plugin description' },
        { id: 'version', primitive: 'status', fallbackMarkdown: '1.2.3' },
        { id: 'capabilities', primitive: 'plugin-capabilities', fallbackMarkdown: '', data: facts },
      ],
    });
    expect(await readLegacyManagedPlugin('old-host', item.ref.id, 'zh-CN')).toEqual({
      id: item.ref.id,
      name: '笔记',
      description: 'Full plugin description',
      iconDataUrl: item.display.avatar.value,
      enabled: false,
      version: '1.2.3',
      ...facts,
    });
    expect(invoke.mock.calls[0]).toMatchObject([
      'old-host',
      expect.any(String),
      [
        {
          client: { locale: 'zh-CN', primitives: expect.arrayContaining(['plugin-capabilities']) },
        },
      ],
    ]);
  });
  it('leaves absent metadata and enable status unknown rather than fabricating facts', async () => {
    host({ ...item, display: { title: 'Notes' }, actions: [], blocks: [] });
    const detail = await readLegacyManagedPlugin('old-host', item.ref.id);
    expect(detail).toMatchObject({ name: 'Notes', id: item.ref.id });
    expect(detail.enabled).toBeUndefined();
    expect(detail.version).toBeUndefined();
    expect(detail.details).toBeUndefined();
    expect(detail.permissions).toBeUndefined();
    expect(detail.tools).toBeUndefined();
  });
  it('rejects another resource kind or collection with the same id', async () => {
    host({ ...item, ref: { ...item.ref, collectionId: 'bots' }, blocks: [] });
    await expect(readLegacyManagedPlugin('old-host', item.ref.id)).rejects.toThrow(
      'INVALID_RESPONSE',
    );
  });
  it('ignores invalid optional detail groups without losing the readable plugin', async () => {
    host({
      ...item,
      blocks: [
        {
          id: 'capabilities',
          primitive: 'plugin-capabilities',
          fallbackMarkdown: '',
          data: {
            tools: [{ name: 1 }],
            permissions: [{ title: null }],
            details: [{ key: 'author', value: [] }],
          },
        },
      ],
    });
    const detail = await readLegacyManagedPlugin('old-host', item.ref.id);
    expect(detail.name).toBe('Notes');
    expect(detail.tools).toBeUndefined();
    expect(detail.permissions).toBeUndefined();
    expect(detail.details).toBeUndefined();
  });
  it('keeps readable fields when an optional action list has an invalid shape', async () => {
    host({ items: [{ ...item, actions: {}, display: { title: 'Notes' } }] });
    expect(await readLegacyManagedPlugins('old-host')).toEqual([
      { id: item.ref.id, name: 'Notes', description: '' },
    ]);
  });
});
