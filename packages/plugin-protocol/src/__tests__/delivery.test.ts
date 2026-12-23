import { pluginHasToolUi } from '../toolUi.js';
import { describe, expect, it } from 'vitest';
import { parsePluginResolveResponse, parsePluginRecommendations, parsePluginCatalogPage } from '../catalog.js';
import {
  PLUGIN_API_SCHEMA_VERSION,
  parseGetPluginResponse,
  parseListPluginsResponse,
  parsePluginDownloadResponse,
  PluginProtocolError,
} from '../delivery.js';
const validManifest = {
  schemaVersion: 2,
  id: 'acme-helper',
  name: 'Acme Helper',
  version: '1.0.0',
  kind: 'chip',
  entry: 'index.js',
  slots: ['tool'],
  tools: [{ name: 'help', description: 'Help with Acme tasks' }],
} as const;
const pluginId = `c${'p'.repeat(24)}`;
const validIcon = {
  mimeType: 'image/png',
  sha256: 'c'.repeat(64),
  sizeBytes: 2048,
  url: 'https://cdn.example.com/plugin-icon.png?signature=example',
  expiresAt: '2026-07-19T00:05:00.000Z',
} as const;
const oidcManifest = {
  ...validManifest,
  tools: undefined,
  slots: ['network'],
  network: {
    hosts: ['api.example.com'],
    secrets: [
      {
        key: 'cindy_identity',
        label: 'Cindy organization identity',
        source: 'oidc-token',
        inject: {
          header: 'Authorization',
          format: 'Bearer {value}',
          hosts: ['api.example.com'],
        },
      },
    ],
  },
} as const;

describe('plugin delivery contract', () => {
  const candidate = { id: pluginId, ghostId: validManifest.id, name: validManifest.name,
    description: null, author: 'Cindy', publisherKind: 'official', scope: 'public', namespace: null,
    organizationId: null, defaultInstall: false,
    currentRelease: { id: 'release-1', version: '1.0.0', sha256: 'a'.repeat(64), sizeBytes: 42,
      publishedAt: '2026-07-19T00:00:00.000Z', icon: null } };
  it('reads an optional whenToUse from the catalog without changing the schema version', () => {
    const page = (plugin: Record<string, unknown>) => ({ schemaVersion: 2, plugins: [plugin], nextCursor: null, counts: null });
    expect(parsePluginCatalogPage(page(candidate)).plugins[0]).not.toHaveProperty('whenToUse');
    const whenToUse = '读'.repeat(300);
    expect(parsePluginCatalogPage(page({ ...candidate, whenToUse: ` \u202e${whenToUse}\u200f \n` })).plugins[0])
      .toMatchObject({ whenToUse });
    for (const invalid of ['', '  \n', '\u202e\u200f', '读'.repeat(301), null, 42]) {
      expect(parsePluginCatalogPage(page({ ...candidate, whenToUse: invalid })).plugins[0]).not.toHaveProperty('whenToUse');
    }
  });

  it('keeps the organization-adopted mark only when it is true on a public plugin', () => {
    const page = (plugin: Record<string, unknown>) => ({ schemaVersion: 2, plugins: [plugin], nextCursor: null });
    expect(parseListPluginsResponse(page(candidate)).plugins[0]).not.toHaveProperty('organizationAdopted');
    expect(parseListPluginsResponse(page({ ...candidate, organizationAdopted: true })).plugins[0]).toMatchObject({
      scope: 'public', organizationId: null, organizationAdopted: true,
    });
    for (const value of [false, 'true', 1, null, {}]) {
      expect(parseListPluginsResponse(page({ ...candidate, organizationAdopted: value })).plugins[0]).not.toHaveProperty('organizationAdopted');
    }
    const organization = { ...candidate, publisherKind: undefined, scope: 'organization', namespace: 'acme', organizationId: 'org-1' };
    expect(parseListPluginsResponse(page({ ...organization, organizationAdopted: true })).plugins[0]).not.toHaveProperty('organizationAdopted');
    const resolved = parsePluginResolveResponse({ schemaVersion: 2, removals: [],
      results: [{ key: 'a', status: 'available', matchesQuery: true, plugin: { ...candidate, organizationAdopted: true } }] },
      [{ key: 'a', pluginId }]);
    expect(resolved.results[0]).toMatchObject({ status: 'available', plugin: { organizationAdopted: true } });
  });
  it('validates the optional official model filter acknowledgement', () => {
    const page = { schemaVersion: 2, plugins: [candidate], nextCursor: null, counts: null };
    expect(parsePluginCatalogPage(page)).not.toHaveProperty('filterApplied');
    expect(parsePluginCatalogPage({ ...page, filterApplied: 'official-model-engines' }).filterApplied).toBe('official-model-engines');
    expect(() => parsePluginCatalogPage({ ...page, filterApplied: 'unknown' })).toThrow();
    expect(() => parsePluginCatalogPage({ ...page, filterApplied: 'official-model-engines',
      plugins: [{ ...candidate, publisherKind: 'personal' }] })).toThrow();
  });
  it('keeps full catalog counts independent of the page size and rejects legacy removals on read pages', () => {
    const page = { schemaVersion: 2, plugins: [candidate], nextCursor: 'next',
      counts: { all: 200, public: 200, organization: 0, personal: 0 } };
    expect(parsePluginCatalogPage(page).counts).toEqual(page.counts);
    const counts = { ...page.counts, official: 145, community: 0 };
    expect(parsePluginCatalogPage({ ...page, counts }).counts).toEqual(counts);
    for (const change of [{ official: -1 }, { community: '0' }, { community: 56 }])
      expect(() => parsePluginCatalogPage({ ...page, counts: { ...counts, ...change } })).toThrow();
    expect(() => parsePluginCatalogPage({ ...page, removals: [] })).toThrow();
    expect(() => parsePluginCatalogPage({ ...page, counts: { ...page.counts, all: 1 } })).toThrow();
  });
  it('reads the separate count of marketplace plugins an organization added as a subset of public', () => {
    const page = { schemaVersion: 2, plugins: [candidate], nextCursor: null,
      counts: { all: 4, public: 3, organization: 1, personal: 0 } };
    expect(parsePluginCatalogPage(page).counts).not.toHaveProperty('organizationAdopted');
    for (const organizationAdopted of [0, 3])
      expect(parsePluginCatalogPage({ ...page, counts: { ...page.counts, organizationAdopted } }).counts)
        .toEqual({ ...page.counts, organizationAdopted });
    for (const organizationAdopted of [-1, 1.5, '1', null, 4])
      expect(() => parsePluginCatalogPage({ ...page, counts: { ...page.counts, organizationAdopted } })).toThrow();
  });
  it('reads all eligible public recommendations only with public publisher opt-in', () => {
    const response = { schemaVersion: 2, windowStart: '2026-11-08T08:35:00.000Z', windowEnd: '2026-11-09T08:35:00.000Z', plugins: [candidate] };
    const community = { ...candidate, id: `c${'q'.repeat(24)}`, ghostId: 'community-helper', publisherKind: 'personal' };
    const unattributed = { ...candidate, id: `c${'u'.repeat(24)}`, ghostId: 'unattributed-helper', publisherKind: null };
    const omitted = { ...candidate, id: `c${'o'.repeat(24)}`, ghostId: 'legacy-helper', publisherKind: undefined };
    const mixed = { ...response, plugins: [candidate, community, unattributed, omitted] };
    expect(parsePluginRecommendations(response).plugins.map(item => item.id)).toEqual([candidate.id]);
    expect(() => parsePluginRecommendations(mixed)).toThrow();
    const parsed = parsePluginRecommendations(mixed, { publishers: 'public' }).plugins;
    expect(parsed.map(item => item.id)).toEqual([candidate.id, community.id, unattributed.id, omitted.id]);
    expect(parsed[2]?.publisherKind).toBeNull();
    expect(parsed[3]).not.toHaveProperty('publisherKind');
  });
  it('rejects invalid recommendations even when public publishers are enabled', () => {
    const response = { schemaVersion: 2, windowStart: '2026-11-08T08:35:00.000Z', windowEnd: '2026-11-09T08:35:00.000Z', plugins: [candidate] };
    const pool = Array.from({ length: 13 }, (_, i) => ({ ...candidate, id: `c${String(i).padStart(24, '0')}` }));
    expect(parsePluginRecommendations({ ...response, plugins: pool.slice(0, 12) }, { publishers: 'public' }).plugins).toHaveLength(12);
    for (const change of [
      { plugins: [candidate, candidate] },
      { plugins: pool },
      { plugins: [{ ...candidate, publisherKind: 'unknown' }] },
      { plugins: [{ ...candidate, publisherKind: '' }] },
      { plugins: [{ ...candidate, scope: 'personal', publisherKind: null }] },
      { plugins: [{ ...candidate, scope: 'organization', organizationId: 'org-1', publisherKind: null }] },
      { plugins: [{ ...candidate, scope: 'custom' }] },
      { windowStart: '2026-11-02T08:35:00.000Z' },
      { windowEnd: '2026-11-09' },
      { nextCursor: null },
      { schemaVersion: 1 },
    ]) expect(() => parsePluginRecommendations({ ...response, ...change }, { publishers: 'public' })).toThrow();
  });
  it('rejects a logical target response for another namespace or plugin', () => {
    const targets = [{ key: 'wanted', ghostId: candidate.ghostId, namespace: null }];
    const response = { schemaVersion: 2, results: [{ key: 'wanted', status: 'available', plugin: { ...candidate, ghostId: 'another-plugin' }, matchesQuery: true }], removals: [] };
    expect(() => parsePluginResolveResponse(response, targets)).toThrow();
  });
  it('rejects removal notices outside the requested installation targets', () => {
    const response = { schemaVersion: 2, results: [{ key: 'wanted', status: 'unavailable' }], removals: [{
      pluginId: `c${'x'.repeat(24)}`, ghostId: 'another-plugin', namespace: 'acme', scope: 'organization',
      organizationId: 'org-1', action: 'purge', removedAt: '2026-11-09T08:35:00.000Z',
    }] };
    expect(() => parsePluginResolveResponse(response, [{ key: 'wanted', pluginId }])).toThrow();
  });

  it('reads historical parameter sizes without accepting invalid release manifests', () => {
    const schema = (description: string) => ({ type: 'object', description });
    const overhead = JSON.stringify(schema('')).length;
    const parameters = schema('汉'.repeat(6_000));
    expect(JSON.stringify(parameters).length).toBeLessThan(16_384);
    expect(new TextEncoder().encode(JSON.stringify(parameters)).length).toBeGreaterThan(16_384);
    const read = (manifest: unknown) => parseGetPluginResponse({
      schemaVersion: 2,
      plugin: {
        id: pluginId, ghostId: validManifest.id, name: validManifest.name,
        description: null, author: null, scope: 'public', organizationId: null,
        defaultInstall: false,
        currentRelease: {
          id: 'release-1', version: validManifest.version, sha256: 'a'.repeat(64),
          sizeBytes: 60_000, publishedAt: '2026-07-19T00:00:00.000Z', icon: null, manifest,
        },
      },
    }).plugin.currentRelease.manifest;
    const withParameters = (value: unknown) => ({
      ...validManifest, tools: [{ name: 'help', description: 'Help', parameters: value }],
    });
    for (const accepted of [parameters, schema('汉'.repeat(16_384 - overhead))]) {
      expect(read(withParameters(accepted)).tools?.[0]?.parameters).toEqual(accepted);
    }
    expect(() => read(withParameters(schema('a'.repeat(16_385 - overhead))))).toThrow('16KB');
    expect(() => read(withParameters([]))).toThrow('JSON Schema');
    expect(() => read({ ...withParameters(parameters), entry: '../main.js' })).toThrow();
  });

  it('preserves optional cumulative download statistics in list and detail without conflating installs', () => {
    const plugin = {
      id: pluginId, ghostId: validManifest.id, name: validManifest.name,
      description: null, author: null, scope: 'public', organizationId: null,
      defaultInstall: false,
      currentRelease: {
        id: 'release-1', version: validManifest.version, sha256: 'a'.repeat(64),
        sizeBytes: 1024, publishedAt: '2026-07-19T00:00:00.000Z', icon: null,
        manifest: validManifest,
      },
    };
    for (const downloadStatistics of [
      { requestCount: '0', last7DaysRequestCount: '0' },
      { requestCount: '18446744073709551615', last7DaysRequestCount: '12' },
      { requestCount: '123' },
    ]) {
      const withStatistics = { ...plugin, downloadStatistics };
      const list = parseListPluginsResponse({ schemaVersion: 2, plugins: [withStatistics], nextCursor: null });
      const detail = parseGetPluginResponse({ schemaVersion: 2, plugin: withStatistics });
      expect(list.plugins[0]?.downloadStatistics).toEqual(downloadStatistics);
      expect(detail.plugin.downloadStatistics).toEqual(downloadStatistics);
      expect(detail.plugin).not.toHaveProperty('usageStatistics');
    }
    for (const downloadStatistics of [undefined, null, {}, { requestCount: 0 }, { requestCount: '-1' }, { requestCount: '01' }]) {
      const detail = parseGetPluginResponse({ schemaVersion: 2, plugin: { ...plugin, downloadStatistics } });
      expect(detail.plugin).not.toHaveProperty('downloadStatistics');
    }
  });

  it('parses a paginated visible Plugin summary without requiring a manifest', () => {
    const listingIcon = { ...validIcon, thumbnailUrl: 'https://plugins.example.test/icon.png?x-oss-process=resize' };
    const response = parseListPluginsResponse({
      schemaVersion: PLUGIN_API_SCHEMA_VERSION,
      plugins: [
        {
          id: pluginId,
          ghostId: validManifest.id,
          name: validManifest.name,
          description: null,
          author: null,
          scope: 'public',
          organizationId: null,
          defaultInstall: true,
          currentRelease: {
            id: 'release-1',
            version: validManifest.version,
            sha256: 'a'.repeat(64),
            sizeBytes: 1024,
            publishedAt: '2026-07-19T00:00:00.000Z',
            icon: listingIcon,
          },
        },
      ],
      nextCursor: pluginId,
    });
    expect(response.plugins[0]?.name).toBe(validManifest.name);
    expect(response.plugins[0]?.currentRelease.version).toBe(validManifest.version);
    expect(response.plugins[0]?.currentRelease.icon).toEqual(listingIcon);
    expect(response.nextCursor).toBe(pluginId);
  });

  it('accepts legacy v2 releases without icon metadata', () => {
    const response = parseListPluginsResponse({
      schemaVersion: PLUGIN_API_SCHEMA_VERSION,
      plugins: [
        {
          id: pluginId,
          ghostId: validManifest.id,
          name: validManifest.name,
          description: null,
          author: null,
          scope: 'public',
          organizationId: null,
          defaultInstall: false,
          currentRelease: {
            id: 'release-legacy',
            version: validManifest.version,
            sha256: 'a'.repeat(64),
            sizeBytes: 1024,
            publishedAt: '2026-07-19T00:00:00.000Z',
          },
        },
      ],
      nextCursor: null,
    });
    expect(response.plugins[0]?.currentRelease.icon).toBeNull();
  });

  it('rejects non-HTTPS icon URLs and invalid icon hashes', () => {
    const plugin = {
      id: pluginId,
      ghostId: validManifest.id,
      name: validManifest.name,
      description: null,
      author: null,
      scope: 'public',
      organizationId: null,
      defaultInstall: false,
      currentRelease: {
        id: 'release-icon',
        version: validManifest.version,
        sha256: 'a'.repeat(64),
        sizeBytes: 1024,
        publishedAt: '2026-07-19T00:00:00.000Z',
        icon: { ...validIcon, url: 'http://localhost:3391/icon.png' },
      },
    };
    expect(() =>
      parseListPluginsResponse({
        schemaVersion: PLUGIN_API_SCHEMA_VERSION,
        plugins: [plugin],
        nextCursor: null,
      }),
    ).toThrow(PluginProtocolError);
    expect(() =>
      parseListPluginsResponse({
        schemaVersion: PLUGIN_API_SCHEMA_VERSION,
        plugins: [
          {
            ...plugin,
            currentRelease: { ...plugin.currentRelease, icon: { ...validIcon, sha256: 'bad' } },
          },
        ],
        nextCursor: null,
      }),
    ).toThrow(PluginProtocolError);
  });

  it('parses a visible Plugin detail and validates its manifest', () => {
    const detailManifest = {
      ...validManifest,
      slots: ['tool', 'panel', 'badge', 'confirm', 'agent'],
      panel: { html: 'panel.html' },
      agent: { errand: true, schedule: true },
    } as const;
    const response = parseGetPluginResponse({
      schemaVersion: PLUGIN_API_SCHEMA_VERSION,
      plugin: {
        id: pluginId,
        ghostId: detailManifest.id,
        name: detailManifest.name,
        description: null,
        author: null,
        scope: 'public',
        organizationId: null,
        defaultInstall: true,
        currentRelease: {
          id: 'release-1',
          version: detailManifest.version,
          sha256: 'a'.repeat(64),
          sizeBytes: 1024,
          publishedAt: '2026-07-19T00:00:00.000Z',
          manifest: detailManifest,
        },
      },
    });
    expect(response.plugin.currentRelease.manifest.id).toBe(detailManifest.id);
    expect(response.plugin.currentRelease.manifest.slots).toEqual([
      'tool',
      'panel',
      'badge',
      'confirm',
      'agent',
    ]);
    expect(response.plugin.currentRelease.manifest.agent).toEqual({
      errand: true,
      schedule: true,
    });
  });

  it('preserves the version-gated ios-simulator slot in Plugin details', () => {
    const manifest = {
      ...validManifest,
      id: 'simulator-workflow',
      name: 'Simulator Workflow',
      minCindyVersion: '1.2.3',
      slots: ['ios-simulator'],
      tools: undefined,
    } as const;
    const response = parseGetPluginResponse({
      schemaVersion: PLUGIN_API_SCHEMA_VERSION,
      plugin: {
        id: pluginId,
        ghostId: manifest.id,
        name: manifest.name,
        description: null,
        author: null,
        scope: 'public',
        organizationId: null,
        defaultInstall: false,
        currentRelease: {
          id: 'release-simulator',
          version: manifest.version,
          sha256: 'a'.repeat(64),
          sizeBytes: 1024,
          publishedAt: '2026-07-19T00:00:00.000Z',
          manifest,
        },
      },
    });

    expect(response.plugin.currentRelease.manifest.slots).toEqual(['ios-simulator']);
    expect(response.plugin.currentRelease.manifest.minCindyVersion).toBe('1.2.3');
  });

  it('preserves unknown slot declarations for the client capability check', () => {
    const manifest = {
      ...validManifest,
      slots: ['tool', 'vendor-runtime'],
    } as const;
    const response = parseGetPluginResponse({
      schemaVersion: PLUGIN_API_SCHEMA_VERSION,
      plugin: {
        id: pluginId,
        ghostId: manifest.id,
        name: manifest.name,
        description: null,
        author: null,
        scope: 'public',
        organizationId: null,
        defaultInstall: false,
        currentRelease: {
          id: 'release-vendor-runtime',
          version: manifest.version,
          sha256: 'a'.repeat(64),
          sizeBytes: 1024,
          publishedAt: '2026-07-19T00:00:00.000Z',
          manifest,
        },
      },
    });

    expect(response.plugin.currentRelease.manifest.slots).toEqual(['tool', 'vendor-runtime']);
  });

  it('allows oidc-token in organization and public Plugin details, never personal', () => {
    const plugin = {
      id: pluginId,
      ghostId: oidcManifest.id,
      name: oidcManifest.name,
      description: null,
      author: null,
      defaultInstall: false,
      currentRelease: {
        id: 'release-oidc',
        version: oidcManifest.version,
        sha256: 'a'.repeat(64),
        sizeBytes: 1024,
        publishedAt: '2026-07-19T00:00:00.000Z',
        manifest: oidcManifest,
      },
    };

    expect(
      parseGetPluginResponse({
        schemaVersion: PLUGIN_API_SCHEMA_VERSION,
        plugin: { ...plugin, scope: 'organization', organizationId: 'org-1' },
      }).plugin.scope,
    ).toBe('organization');
    const publicDetail = parseGetPluginResponse({
      schemaVersion: PLUGIN_API_SCHEMA_VERSION,
      plugin: { ...plugin, scope: 'public', organizationId: null },
    }).plugin;
    expect(publicDetail.scope).toBe('public');
    expect(publicDetail).not.toHaveProperty('organizationAdopted');
    expect(
      parseGetPluginResponse({
        schemaVersion: PLUGIN_API_SCHEMA_VERSION,
        plugin: { ...plugin, scope: 'public', organizationId: null, organizationAdopted: true },
      }).plugin,
    ).toMatchObject({ scope: 'public', organizationAdopted: true });
    for (const organizationAdopted of [false, 1, 'true', null]) {
      expect(
        parseGetPluginResponse({
          schemaVersion: PLUGIN_API_SCHEMA_VERSION,
          plugin: { ...plugin, scope: 'public', organizationId: null, organizationAdopted },
        }).plugin,
      ).not.toHaveProperty('organizationAdopted');
    }
    expect(() =>
      parseGetPluginResponse({
        schemaVersion: PLUGIN_API_SCHEMA_VERSION,
        plugin: { ...plugin, scope: 'personal', organizationId: null },
      }),
    ).toThrow(/currentRelease\.manifest.*oidc-token.*personal scope/);
  });

  it('keeps availability separate from default installation', () => {
    const response = parseListPluginsResponse({
      schemaVersion: PLUGIN_API_SCHEMA_VERSION,
      plugins: [
        {
          id: pluginId,
          ghostId: validManifest.id,
          name: validManifest.name,
          description: null,
          author: null,
          scope: 'organization',
          organizationId: 'org-1',
          defaultInstall: false,
          currentRelease: {
            id: 'release-1',
            version: validManifest.version,
            sha256: 'b'.repeat(64),
            sizeBytes: 1024,
            publishedAt: '2026-07-19T00:00:00.000Z',
          },
        },
      ],
      nextCursor: null,
    });
    expect(response.plugins).toHaveLength(1);
    expect(response.plugins[0]?.defaultInstall).toBe(false);
  });

  it('parses a personal Plugin without exposing its owner identity', () => {
    const response = parseListPluginsResponse({
      schemaVersion: PLUGIN_API_SCHEMA_VERSION,
      plugins: [
        {
          id: pluginId,
          ghostId: validManifest.id,
          name: validManifest.name,
          description: null,
          author: null,
          scope: 'personal',
          organizationId: null,
          ownerPassportId: 'passport-example',
          defaultInstall: false,
          currentRelease: {
            id: 'release-1',
            version: validManifest.version,
            sha256: 'b'.repeat(64),
            sizeBytes: 1024,
            publishedAt: '2026-07-19T00:00:00.000Z',
          },
        },
      ],
      nextCursor: null,
    });
    expect(response.plugins[0]?.scope).toBe('personal');
    expect(response.plugins[0]?.organizationId).toBeNull();
    expect(response.plugins[0]).not.toHaveProperty('ownerPassportId');
  });

  it('rejects organization ownership metadata that disagrees with scope', () => {
    const plugin = {
      id: pluginId,
      ghostId: validManifest.id,
      name: validManifest.name,
      description: null,
      author: null,
      defaultInstall: false,
      currentRelease: {
        id: 'release-1',
        version: validManifest.version,
        sha256: 'b'.repeat(64),
        sizeBytes: 1024,
        publishedAt: '2026-07-19T00:00:00.000Z',
      },
    };

    expect(() =>
      parseListPluginsResponse({
        schemaVersion: PLUGIN_API_SCHEMA_VERSION,
        plugins: [{ ...plugin, scope: 'public', organizationId: 'org-1' }],
        nextCursor: null,
      }),
    ).toThrow(PluginProtocolError);
    expect(() =>
      parseListPluginsResponse({
        schemaVersion: PLUGIN_API_SCHEMA_VERSION,
        plugins: [{ ...plugin, scope: 'personal', organizationId: 'org-1' }],
        nextCursor: null,
      }),
    ).toThrow(PluginProtocolError);
    expect(() =>
      parseListPluginsResponse({
        schemaVersion: PLUGIN_API_SCHEMA_VERSION,
        plugins: [{ ...plugin, scope: 'organization', organizationId: null }],
        nextCursor: null,
      }),
    ).toThrow(PluginProtocolError);
  });

  it('parses the signed download response used by staging installation', () => {
    expect(
      parsePluginDownloadResponse({
        url: 'https://example.com/plugin.cindy?signature=example',
        expiresAt: '2026-07-19T00:05:00.000Z',
        sha256: 'c'.repeat(64),
        sizeBytes: 1024,
      }),
    ).toEqual({
      url: 'https://example.com/plugin.cindy?signature=example',
      expiresAt: '2026-07-19T00:05:00.000Z',
      sha256: 'c'.repeat(64),
      sizeBytes: 1024,
    });
    expect(() =>
      parsePluginDownloadResponse({
        url: 'http://example.com/plugin.cindy',
        expiresAt: '2026-07-19T00:05:00.000Z',
        sha256: 'c'.repeat(64),
        sizeBytes: 1024,
      }),
    ).toThrow(PluginProtocolError);
    expect(() =>
      parsePluginDownloadResponse({
        url: 'https://example.com/plugin.cindy',
        expiresAt: '0',
        sha256: 'c'.repeat(64),
        sizeBytes: 1024,
      }),
    ).toThrow(PluginProtocolError);
  });

  it('round-trips an opaque list cursor and rejects an empty cursor', () => {
    const cursor = Buffer.from(JSON.stringify({ sortOrder: 7, id: 'plugin-1' })).toString(
      'base64url',
    );
    expect(
      parseListPluginsResponse({
        schemaVersion: PLUGIN_API_SCHEMA_VERSION,
        plugins: [],
        nextCursor: cursor,
      }).nextCursor,
    ).toBe(cursor);
    expect(() =>
      parseListPluginsResponse({
        schemaVersion: PLUGIN_API_SCHEMA_VERSION,
        plugins: [],
        nextCursor: '',
      }),
    ).toThrow(PluginProtocolError);
  });

  it('rejects a detail manifest mismatch', () => {
    expect(() =>
      parseGetPluginResponse({
        schemaVersion: PLUGIN_API_SCHEMA_VERSION,
        plugin: {
          id: pluginId,
          ghostId: validManifest.id,
          name: validManifest.name,
          description: null,
          author: null,
          scope: 'public',
          organizationId: null,
          defaultInstall: true,
          currentRelease: {
            id: 'release-1',
            version: '2.0.0',
            sha256: 'a'.repeat(64),
            sizeBytes: 1024,
            publishedAt: '2026-07-19T00:00:00.000Z',
            manifest: validManifest,
          },
        },
      }),
    ).toThrow(PluginProtocolError);
  });

  it('normalizes missing removals to an empty array', () => {
    const legacy = parseListPluginsResponse({
      schemaVersion: PLUGIN_API_SCHEMA_VERSION,
      plugins: [],
      nextCursor: null,
    });
    expect(legacy.removals).toEqual([]);
    const explicitNull = parseListPluginsResponse({
      schemaVersion: PLUGIN_API_SCHEMA_VERSION,
      plugins: [],
      nextCursor: null,
      removals: null,
    });
    expect(explicitNull.removals).toEqual([]);
  });

  it('parses organization removal notices', () => {
    const removal = {
      pluginId: `c${'r'.repeat(24)}`,
      ghostId: validManifest.id,
      scope: 'organization',
      organizationId: 'org-1',
      action: 'purge',
      removedAt: '2026-08-03T08:00:00.000Z',
    } as const;
    const response = parseListPluginsResponse({
      schemaVersion: PLUGIN_API_SCHEMA_VERSION,
      plugins: [],
      nextCursor: null,
      removals: [removal],
    });
    expect(response.removals).toEqual([removal]);
  });

  it('skips removal notices with unknown actions while keeping known ones', () => {
    const removal = {
      pluginId: `c${'r'.repeat(24)}`,
      ghostId: validManifest.id,
      scope: 'organization',
      organizationId: 'org-1',
      action: 'purge',
      removedAt: '2026-08-03T08:00:00.000Z',
    } as const;
    const response = parseListPluginsResponse({
      schemaVersion: PLUGIN_API_SCHEMA_VERSION,
      plugins: [],
      nextCursor: null,
      removals: [{ ...removal, pluginId: `c${'d'.repeat(24)}`, action: 'disable' }, removal],
    });
    expect(response.removals).toEqual([removal]);
  });

  it('rejects malformed removal notices', () => {
    const removal = {
      pluginId: `c${'r'.repeat(24)}`,
      ghostId: validManifest.id,
      scope: 'organization',
      organizationId: 'org-1',
      action: 'purge',
      removedAt: '2026-08-03T08:00:00.000Z',
    } as const;
    const withRemovals = (removals: unknown) => () =>
      parseListPluginsResponse({
        schemaVersion: PLUGIN_API_SCHEMA_VERSION,
        plugins: [],
        nextCursor: null,
        removals,
      });
    expect(withRemovals({})).toThrow(PluginProtocolError);
    expect(withRemovals([{ ...removal, pluginId: 'INVALID' }])).toThrow(PluginProtocolError);
    expect(withRemovals([{ ...removal, ghostId: 'Bad Ghost Id' }])).toThrow(PluginProtocolError);
    expect(withRemovals([{ ...removal, organizationId: null }])).toThrow(PluginProtocolError);
    expect(withRemovals([{ ...removal, scope: 'public' }])).toThrow(PluginProtocolError);
    expect(withRemovals([{ ...removal, action: 42 }])).toThrow(PluginProtocolError);
    expect(withRemovals([{ ...removal, action: 'x'.repeat(65) }])).toThrow(PluginProtocolError);
    expect(withRemovals([{ ...removal, action: 'disable', removedAt: 'soon' }])).toThrow(
      PluginProtocolError,
    );
  });

  it('rejects detail metadata that differs from its manifest', () => {
    expect(() =>
      parseGetPluginResponse({
        schemaVersion: PLUGIN_API_SCHEMA_VERSION,
        plugin: {
          id: pluginId,
          ghostId: validManifest.id,
          name: 'Stale name',
          description: null,
          author: null,
          scope: 'public',
          organizationId: null,
          defaultInstall: true,
          currentRelease: {
            id: 'release-1',
            version: validManifest.version,
            sha256: 'a'.repeat(64),
            sizeBytes: 1024,
            publishedAt: '2026-07-19T00:00:00.000Z',
            manifest: validManifest,
          },
        },
      }),
    ).toThrow(PluginProtocolError);
  });

  it('normalizes missing or null currentOrganization to null', () => {
    const missing = parseListPluginsResponse({
      schemaVersion: PLUGIN_API_SCHEMA_VERSION,
      plugins: [],
      nextCursor: null,
    });
    expect(missing.currentOrganization).toBeNull();
    const explicitNull = parseListPluginsResponse({
      schemaVersion: PLUGIN_API_SCHEMA_VERSION,
      plugins: [],
      nextCursor: null,
      currentOrganization: null,
    });
    expect(explicitNull.currentOrganization).toBeNull();
  });

  it('parses a registered organization plugin prefix without adding a hyphen', () => {
    const response = parseListPluginsResponse({
      schemaVersion: PLUGIN_API_SCHEMA_VERSION,
      plugins: [],
      nextCursor: null,
      currentOrganization: { organizationId: 'org-1', pluginPrefix: 'acme' },
    });
    expect(response.currentOrganization).toEqual({
      organizationId: 'org-1',
      pluginPrefix: 'acme',
    });
  });

  it('keeps pluginPrefix null when the organization has not registered a prefix', () => {
    const response = parseListPluginsResponse({
      schemaVersion: PLUGIN_API_SCHEMA_VERSION,
      plugins: [],
      nextCursor: null,
      currentOrganization: { organizationId: 'org-1', pluginPrefix: null },
    });
    expect(response.currentOrganization).toEqual({
      organizationId: 'org-1',
      pluginPrefix: null,
    });
  });

  it('enforces the server organizationId length limit of 128 characters', () => {
    const organizationId128 = 'a'.repeat(128);
    const accepted = parseListPluginsResponse({
      schemaVersion: PLUGIN_API_SCHEMA_VERSION,
      plugins: [],
      nextCursor: null,
      currentOrganization: { organizationId: organizationId128, pluginPrefix: null },
    });
    expect(accepted.currentOrganization).toEqual({
      organizationId: organizationId128,
      pluginPrefix: null,
    });

    expect(() =>
      parseListPluginsResponse({
        schemaVersion: PLUGIN_API_SCHEMA_VERSION,
        plugins: [],
        nextCursor: null,
        currentOrganization: { organizationId: 'a'.repeat(129), pluginPrefix: null },
      }),
    ).toThrow(PluginProtocolError);
  });

  it('rejects currentOrganization when the pluginPrefix key is missing', () => {
    expect(() =>
      parseListPluginsResponse({
        schemaVersion: PLUGIN_API_SCHEMA_VERSION,
        plugins: [],
        nextCursor: null,
        currentOrganization: { organizationId: 'org-1' },
      }),
    ).toThrow(PluginProtocolError);
  });

  it('rejects pluginPrefix values outside the server pattern', () => {
    const withPrefix = (pluginPrefix: unknown) => () =>
      parseListPluginsResponse({
        schemaVersion: PLUGIN_API_SCHEMA_VERSION,
        plugins: [],
        nextCursor: null,
        currentOrganization: { organizationId: 'org-1', pluginPrefix },
      });
    expect(withPrefix('a')).toThrow(PluginProtocolError);
    expect(withPrefix('ab')()).toMatchObject({
      currentOrganization: { organizationId: 'org-1', pluginPrefix: 'ab' },
    });
    expect(withPrefix('a'.repeat(16))()).toMatchObject({
      currentOrganization: { pluginPrefix: 'a'.repeat(16) },
    });
    expect(withPrefix('a'.repeat(17))).toThrow(PluginProtocolError);
    expect(withPrefix('acme-')).toThrow(PluginProtocolError);
    expect(withPrefix('Acme')).toThrow(PluginProtocolError);
  });

  it('does not parse currentOrganization on Plugin details', () => {
    const response = parseGetPluginResponse({
      schemaVersion: PLUGIN_API_SCHEMA_VERSION,
      plugin: {
        id: pluginId,
        ghostId: validManifest.id,
        name: validManifest.name,
        description: null,
        author: null,
        scope: 'public',
        organizationId: null,
        defaultInstall: true,
        currentRelease: {
          id: 'release-1',
          version: validManifest.version,
          sha256: 'a'.repeat(64),
          sizeBytes: 1024,
          publishedAt: '2026-07-19T00:00:00.000Z',
          manifest: validManifest,
        },
      },
      currentOrganization: { organizationId: 'org-1', pluginPrefix: 'acme' },
    });
    expect(response).not.toHaveProperty('currentOrganization');
  });

  const namespacePlugin = {
    id: pluginId,
    ghostId: validManifest.id,
    name: validManifest.name,
    description: null,
    author: null,
    scope: 'organization' as const,
    organizationId: 'org-1',
    defaultInstall: false,
    currentRelease: {
      id: 'release-org',
      version: validManifest.version,
      sha256: 'a'.repeat(64),
      sizeBytes: 1024,
      publishedAt: '2026-07-19T00:00:00.000Z',
    },
  };

  it('keeps enterprise namespace distinct from root and validates detail identity', () => {
    const response = parseGetPluginResponse({
      schemaVersion: PLUGIN_API_SCHEMA_VERSION,
      plugin: {
        ...namespacePlugin,
        namespace: 'acme',
        defaultInstall: true,
        currentRelease: {
          ...namespacePlugin.currentRelease,
          id: 'release-namespace',
          manifest: { ...validManifest, namespace: 'acme' },
        },
      },
    });
    expect(response.plugin.namespace).toBe('acme');
    expect(response.plugin.currentRelease.manifest.namespace).toBe('acme');
  });

  it('rejects omitted organization namespace when currentOrganization.orgSlug is present', () => {
    expect(() =>
      parseListPluginsResponse({
        schemaVersion: PLUGIN_API_SCHEMA_VERSION,
        plugins: [namespacePlugin],
        nextCursor: null,
        currentOrganization: { organizationId: 'org-1', orgSlug: 'acme', pluginPrefix: null },
      }),
    ).toThrow(PluginProtocolError);
    expect(
      parseListPluginsResponse({
        schemaVersion: PLUGIN_API_SCHEMA_VERSION,
        plugins: [namespacePlugin],
        nextCursor: null,
        currentOrganization: { organizationId: 'org-1', pluginPrefix: null },
      }).plugins[0],
    ).not.toHaveProperty('namespace');
    expect(
      parseListPluginsResponse({
        schemaVersion: PLUGIN_API_SCHEMA_VERSION,
        plugins: [{ ...namespacePlugin, namespace: 'acme' }],
        nextCursor: null,
        currentOrganization: { organizationId: 'org-1', orgSlug: 'acme', pluginPrefix: null },
      }).plugins[0]?.namespace,
    ).toBe('acme');
  });

  it('rejects a namespace that disagrees with scope or manifest', () => {
    const plugin = {
      ...namespacePlugin,
      scope: 'public',
      organizationId: null,
      currentRelease: {
        ...namespacePlugin.currentRelease,
        id: 'release-root',
        manifest: { ...validManifest, namespace: 'acme' },
      },
    };
    expect(() =>
      parseGetPluginResponse({
        schemaVersion: PLUGIN_API_SCHEMA_VERSION,
        plugin: { ...plugin, namespace: 'acme' },
      }),
    ).toThrow(PluginProtocolError);
    expect(() =>
      parseGetPluginResponse({
        schemaVersion: PLUGIN_API_SCHEMA_VERSION,
        plugin: {
          ...plugin,
          scope: 'organization',
          organizationId: 'org-1',
          namespace: 'acme',
          currentRelease: {
            ...plugin.currentRelease,
            manifest: { ...validManifest, namespace: 'other' },
          },
        },
      }),
    ).toThrow(PluginProtocolError);
  });

  it('accepts additive download identity while preserving legacy responses', () => {
    const legacy = {
      url: 'https://example.com/plugin.cindy?signature=example',
      expiresAt: '2026-07-19T00:05:00.000Z',
      sha256: 'c'.repeat(64),
      sizeBytes: 1024,
    };
    const response = parsePluginDownloadResponse({
      ...legacy,
      pluginId,
      releaseId: 'release-namespace',
      ghostId: validManifest.id,
      namespace: 'acme',
    });
    expect(response.namespace).toBe('acme');
    expect(parsePluginDownloadResponse(legacy)).not.toHaveProperty('namespace');
  });
});

it.each([null, 'legacy', [], { ui: { resources: [{ uri: 'ui://help', file: '../page.html' }], tools: { help: {} } } }])(
  'reads historical release mcpApps without granting UI: %j', mcpApps => {
    const plugin = { id: pluginId, ghostId: validManifest.id, name: validManifest.name, description: null, author: null,
      scope: 'public', organizationId: null, defaultInstall: false,
      currentRelease: { id: 'release-1', version: validManifest.version, sha256: 'a'.repeat(64), sizeBytes: 1024,
        publishedAt: '2026-07-19T00:00:00.000Z', icon: null, manifest: { ...validManifest, mcpApps } } };
    const parsed = parseGetPluginResponse({ schemaVersion: 2, plugin }).plugin.currentRelease.manifest;
    expect(parsed.mcpApps).toEqual(mcpApps);
    expect(parsed.tools).toEqual(validManifest.tools);
    expect(pluginHasToolUi(parsed)).toBe(false);
    expect(() => parseGetPluginResponse({ schemaVersion: 2, plugin: { ...plugin,
      currentRelease: { ...plugin.currentRelease, manifest: { ...plugin.currentRelease.manifest, entry: '../main.js' } } } })).toThrow();
  },
);

describe('Plugin detail readme', () => {
  const manifest = { ...validManifest, readme: { en: 'README.md' } };
  const detail = (readme: unknown) =>
    parseGetPluginResponse({
      schemaVersion: PLUGIN_API_SCHEMA_VERSION,
      plugin: {
        id: pluginId,
        ghostId: manifest.id,
        name: manifest.name,
        description: null,
        author: null,
        scope: 'public',
        organizationId: null,
        defaultInstall: false,
        currentRelease: {
          id: 'release-1',
          version: manifest.version,
          sha256: 'a'.repeat(64),
          sizeBytes: 1024,
          publishedAt: '2026-07-19T00:00:00.000Z',
          manifest,
        },
        readme,
      },
    }).plugin;

  it('parses a declared readme and drops a malformed one without failing the detail', () => {
    const image = { ...validIcon, path: 'assets/shot.png' };
    expect(detail({ path: 'README.md', markdown: '# Hi', images: [image] }).readme).toEqual({
      path: 'README.md',
      markdown: '# Hi',
      images: [image],
    });
    const undeclared = detail({ path: 'OTHER.md', markdown: '# Hi', images: [] });
    expect(undeclared.currentRelease.manifest.id).toBe(manifest.id);
    expect(undeclared).not.toHaveProperty('readme');
    expect(detail(undefined)).not.toHaveProperty('readme');
  });
});
