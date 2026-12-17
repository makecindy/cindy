import { describe, expect, it } from 'vitest';

import type { GhostManifest, InstalledGhost } from '../../../shared/ghost';
import type { PluginMarketItem } from '../../../shared/pluginMarket';
import { LEGACY_SCAFFOLD_ICON_SHA256 } from '../../features/plugin/__tests__/fixtures/legacyScaffoldIcon';
import {
  filterGhostPluginItems,
  ghostFallbackIconKind,
  ghostWebviewOwnerKey,
  ghostPrimaryAction,
  marketPresentationForInstalledGhost,
  nextOpenPanelIdForOwner,
  sortGhostPluginItemsByRecentUse,
  installedVisibleCount,
  sortInstalledForDisplay,
  toGhostPluginDetail,
  toGhostPluginListItem,
  type GhostPluginListItem,
} from '../../features/plugin/lib/ghostPluginViewModel';

function manifest(overrides: Partial<GhostManifest> = {}): GhostManifest {
  return {
    schemaVersion: 2,
    id: 'xd-mivo',
    name: 'XD Mivo',
    version: '1.5.10',
    author: 'XD',
    description: 'Generate media assets.',
    whenToUse: 'When the user needs media generation.',
    kind: 'chip',
    entry: 'main.js',
    card: {},
    tools: [
      { name: 'submit_gen_image', description: 'Generate an image.' },
      { name: 'download_file', description: 'Download a file.' },
    ],
    network: {
      hosts: ['aigc.example.com'],
      secrets: [
        {
          key: 'mivo_api_key',
          label: 'Mivo API Key',
          source: 'user',
          inject: { header: 'Authorization', format: 'Bearer {value}' },
        },
      ],
    },
    command: 'xd-mivo',
    ...overrides,
  };
}

function installed(overrides: Partial<InstalledGhost> = {}): InstalledGhost {
  return {
    manifest: manifest(),
    dir: '/tmp/cindy-brain/xd-mivo',
    enabled: true,
    approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
    ...overrides,
  };
}

function marketItem(overrides: Partial<PluginMarketItem> = {}): PluginMarketItem {
  return {
    pluginId: `c${'a'.repeat(24)}`,
    ghostId: 'xd-mivo',
    name: 'Mivo Studio',
    description: 'Latest market description.',
    author: 'Xindong Design',
    scope: 'public',
    organizationId: null,
    defaultInstall: false,
    releaseId: 'release-1',
    version: '1.5.10',
    publishedAt: '2026-07-27T00:00:00.000Z',
    sourceType: 'server',
    sourceMarketName: null,
    icon: {
      mimeType: 'image/png',
      sha256: 'a'.repeat(64),
      sizeBytes: 128,
      url: 'https://plugin.example.invalid/mivo.png?signature=new',
      expiresAt: '2026-07-27T01:00:00.000Z',
    },
    installState: 'installed',
    enabled: true,
    ...overrides,
  };
}

describe('ghostPluginViewModel', () => {
  it('maps iconless Plugins to restrained functional fallback symbols', () => {
    expect(ghostFallbackIconKind('Lizi Mivo', 'lizi-mivo')).toBe('media');
    expect(ghostFallbackIconKind('Cindy Mermaid', 'cindy-mermaid')).toBe('diagram');
    expect(ghostFallbackIconKind('XD Feishu', 'xd-feishu')).toBe('communication');
    expect(ghostFallbackIconKind('Local Weather', 'local-weather')).toBe('generic');
  });

  it('matches search text against name, description, and id', () => {
    const items = [
      {
        id: 'xd-mivo',
        ghostId: 'xd-mivo',
        name: 'XD Mivo',
        description: 'media',
        version: '1',
        enabled: true,
        canUse: true,
        approvalState: 'approved',
        builtin: false,
        tabPanel: false,
        hasMainView: false,
        mainViewTitle: null,
            },
      {
        id: 'lizi-mivo',
        ghostId: 'lizi-mivo',
        name: 'Lizi Mivo',
        description: 'media',
        version: '1',
        enabled: true,
        canUse: true,
        approvalState: 'approved',
        builtin: false,
        tabPanel: false,
        hasMainView: false,
        mainViewTitle: null,
            },
      {
        id: 'slack',
        ghostId: 'slack',
        name: 'Cindy Slack',
        description: 'messages',
        version: '1',
        enabled: true,
        canUse: true,
        approvalState: 'approved',
        builtin: false,
        tabPanel: false,
        hasMainView: false,
        mainViewTitle: null,
            },
    ] satisfies GhostPluginListItem[];

    const searched = filterGhostPluginItems(items, 'miv');

    expect(searched.map((item) => item.id)).toEqual(['xd-mivo', 'lizi-mivo']);
  });

  it('sorts used Plugins newest-first and keeps untouched Plugins stable', () => {
    const items = [{ id: 'first' }, { id: 'second' }, { id: 'third' }, { id: 'fourth' }];

    expect(
      sortGhostPluginItemsByRecentUse(items, ['third', 'missing', 'first']).map((item) => item.id),
    ).toEqual(['third', 'first', 'second', 'fourth']);
  });

  describe('sortInstalledForDisplay', () => {
    it('sorts purely by max(updatedAt, installedAt) descending', () => {
      const items = [
        { id: 'old-install', name: 'Old', installedAt: 100 },
        { id: 'updated-latest', name: 'Updated', installedAt: 150, updatedAt: 500 },
        { id: 'installed-newer-than-update', name: 'Reinstalled', installedAt: 400, updatedAt: 200 },
        { id: 'update-only', name: 'Update Only', updatedAt: 300 },
        { id: 'missing-time', name: 'Missing' },
      ];

      expect(sortInstalledForDisplay(items, { locale: 'en' }).map((item) => item.id)).toEqual([
        'updated-latest',
        'installed-newer-than-update',
        'update-only',
        'old-install',
        'missing-time',
      ]);
    });

    it('ignores status flags such as retirement, disabled, approval, and oauth state', () => {
      const items = [
        {
          id: 'retired-unread',
          name: 'A',
          installedAt: 100,
          retirement: { featureId: 'ios-simulator' as const, unread: true },
        },
        { id: 'normal-newer', name: 'Z', installedAt: 300 },
        { id: 'disabled-mid', name: 'M', installedAt: 200 },
      ];

      expect(sortInstalledForDisplay(items, { locale: 'en' }).map((item) => item.id)).toEqual([
        'normal-newer',
        'disabled-mid',
        'retired-unread',
      ]);
    });

    it('breaks equal or missing timestamps by localized display name, origin, then stable order', () => {
      const items = [
        { id: 'invalid-nan', name: 'Zeta', installedAt: Number.NaN, updatedAt: -10 },
        { id: 'public-helper', name: 'Helper', origin: 'public' as const, installedAt: 0 },
        { id: 'local-helper', name: 'Helper', origin: 'local' as const },
        { id: 'org-helper', name: 'Helper', origin: 'organization' as const },
        { id: 'alpha', name: 'Alpha' },
      ];

      expect(sortInstalledForDisplay(items, { locale: 'en' }).map((item) => item.id)).toEqual([
        'alpha',
        'local-helper',
        'org-helper',
        'public-helper',
        'invalid-nan',
      ]);
    });

    it('keeps original order for minimal items without names or timestamps', () => {
      const items = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }];
      expect(sortInstalledForDisplay(items).map((item) => item.id)).toEqual(['a', 'b', 'c', 'd']);
    });
  });

  describe('installedVisibleCount (unread never folded)', () => {
    const items = Array.from({ length: 12 }, (_, index) => ({ id: `p-${index}` }));

    it('keeps the base cap when unread count is within it', () => {
      expect(installedVisibleCount(items, new Map([['p-0', 9]]), 8)).toBe(8);
      expect(installedVisibleCount(items, new Map(), 8)).toBe(8);
    });

    it('expands the window to cover every unread plugin beyond the cap', () => {
      const unread = new Map(Array.from({ length: 10 }, (_, i) => [`p-${i}`, i]));
      expect(installedVisibleCount(items, unread, 8)).toBe(10);
    });

    it('ignores unread ids that are not in the installed list', () => {
      expect(installedVisibleCount(items, new Map([['not-installed', 1]]), 8)).toBe(8);
    });
  });

  it('uses the physical storage part as the instance id', () => {
    const item = toGhostPluginListItem(
      installed({
        manifest: manifest({ id: 'helper' }),
        namespace: 'acme',
        dir: '/tmp/cindy-brain/_ns/acme/helper',
      }),
    );
    expect(item).toMatchObject({
      id: '_ns__acme__helper',
      ghostId: 'helper',
    });
  });

  it('carries the organization-added mark only for a verified public market installation', () => {
    const adopted = installed({ publishingSource: { kind: 'public-market', pluginId: `c${'a'.repeat(24)}` }, organizationAdopted: true });
    expect(toGhostPluginListItem(adopted)).toMatchObject({ origin: 'public', organizationAdopted: true });
    expect(toGhostPluginListItem(installed({ publishingSource: { kind: 'public-market', pluginId: `c${'a'.repeat(24)}` } })))
      .not.toHaveProperty('organizationAdopted');
    expect(toGhostPluginListItem(installed({ publishingSource: { kind: 'local', source: 'manual' }, organizationAdopted: true })))
      .not.toHaveProperty('organizationAdopted');
  });

  it('maps install-record facts onto the list item', () => {
    const item = toGhostPluginListItem(installed());

    expect(item).toMatchObject({
      id: 'xd-mivo',
      ghostId: 'xd-mivo',
      name: 'XD Mivo',
      enabled: true,
      canUse: true,
          version: '1.5.10',
    });
  });

  it('projects main-view metadata without overriding the existing panel action', () => {
    const item = toGhostPluginListItem(
      installed({
        enabled: false,
        approval: { state: 'invalid' },
        manifest: manifest({
          slots: ['main-view', 'panel'],
          minCindyVersion: '1.2.3',
          mainView: { html: 'main-view.html', title: 'Workspace' },
          panel: { html: 'panel.html', position: 'tab' },
        }),
      }),
    );

    expect(item).toMatchObject({ hasMainView: true, mainViewTitle: 'Workspace', enabled: false });
    expect(ghostPrimaryAction(item)).toBe('panel');
  });

  it('overlays exact installed market presentation without changing runtime facts', () => {
    const ghost = installed({
      iconDataUrl: 'data:image/png;base64,OLD',
      enabled: false,
    });
    const presentation = marketPresentationForInstalledGhost(ghost, marketItem());

    expect(toGhostPluginListItem(ghost, presentation)).toMatchObject({
      id: 'xd-mivo',
      name: 'Mivo Studio',
      description: 'Latest market description.',
      iconDataUrl: 'https://plugin.example.invalid/mivo.png?signature=new',
      version: '1.5.10',
      enabled: false,
      canUse: true,
    });
    const detail = toGhostPluginDetail(ghost, presentation);
    expect(detail.author).toBeNull();
    expect(detail.permissions.map((item) => item.kind)).toEqual([
      'network',
      'network',
      'tool',
      'tool',
      'command',
      'card',
      'code',
    ]);
  });

  it('treats a server market null icon as an explicit presentation override', () => {
    const ghost = installed({ iconDataUrl: 'data:image/png;base64,OLD' });
    const presentation = marketPresentationForInstalledGhost(ghost, marketItem({ icon: null }));

    expect(presentation).not.toBeNull();
    expect(toGhostPluginListItem(ghost, presentation)).not.toHaveProperty('iconDataUrl');
  });

  it('treats the historical scaffold icon hash as an absent installed market icon', () => {
    const ghost = installed({ iconDataUrl: 'data:image/png;base64,LOCAL' });
    const item = marketItem();
    const presentation = marketPresentationForInstalledGhost(
      ghost,
      { ...item, icon: { ...item.icon!, sha256: LEGACY_SCAFFOLD_ICON_SHA256 } },
    );

    expect(presentation).not.toBeNull();
    expect(toGhostPluginListItem(ghost, presentation)).not.toHaveProperty('iconDataUrl');
    expect(toGhostPluginDetail(ghost, presentation)).not.toHaveProperty('iconDataUrl');
  });

  it.each(['git-market', 'local-market'] as const)('uses the installed package icon for an exact %s mapping', (sourceType) => {
    const ghost = installed({ iconDataUrl: 'data:image/png;base64,LOCAL' });
    const presentation = marketPresentationForInstalledGhost(
      ghost,
      marketItem({
        sourceType,
        sourceMarketName: 'community-plugins',
        icon: null,
      }),
    );

    expect(toGhostPluginListItem(ghost, presentation)).toMatchObject({
      iconDataUrl: 'data:image/png;base64,LOCAL',
    });
    expect(toGhostPluginDetail(ghost, presentation)).toMatchObject({
      iconDataUrl: 'data:image/png;base64,LOCAL',
    });
  });

  it.each([
    ['local market miss', null],
    ['not installed', marketItem({ installState: 'not-installed' })],
    ['source conflict', marketItem({ installState: 'conflict' })],
    ['pending update', marketItem({ installState: 'update-available', version: '1.6.0' })],
    ['unresolved same-version provenance', marketItem({ installState: 'update-available' })],
    ['version mismatch', marketItem({ version: '1.6.0' })],
    ['ghost ID mismatch', marketItem({ ghostId: 'another-plugin' })],
  ] as const)('keeps local presentation for %s', (_label, item) => {
    const ghost = installed({ iconDataUrl: 'data:image/png;base64,LOCAL' });
    const presentation = marketPresentationForInstalledGhost(ghost, item);

    expect(presentation).toBeNull();
    expect(toGhostPluginListItem(ghost, presentation)).toMatchObject({
      name: 'XD Mivo',
      description: 'Generate media assets.',
      iconDataUrl: 'data:image/png;base64,LOCAL',
    });
  });

  it('keeps disabled state and does not invent marketplace fields', () => {
    const item = toGhostPluginListItem(installed({ enabled: false }));

    expect(item.enabled).toBe(false);
    expect(item).not.toHaveProperty('installCount');
    expect(item).not.toHaveProperty('usageCount');
    expect(item).not.toHaveProperty('certified');
    expect(item).not.toHaveProperty('whenToUse');
  });

  it('carries the Host approval state so the list can explain an unrunnable install', () => {
    expect(toGhostPluginListItem(installed()).approvalState).toBe('approved');
    expect(
      toGhostPluginListItem(installed({ approval: { state: 'legacy-unapproved' } })).approvalState,
    ).toBe('legacy-unapproved');
    expect(toGhostPluginDetail(installed({ approval: { state: 'invalid' } })).approvalState).toBe(
      'invalid',
    );
  });

  it('derives detail permissions and runtime declarations from the manifest', () => {
    const detail = toGhostPluginDetail(installed());

    expect(detail.contents).toEqual(['code', 'slotTool', 'slotCard', 'slotNetwork']);
    expect(detail.tools.map((tool) => tool.name)).toEqual(['submit_gen_image', 'download_file']);
    expect(detail.panelMinWidth).toBeNull();
    expect(detail.installDir).toBe('/tmp/cindy-brain/xd-mivo');
    expect(detail.canUse).toBe(true);
    expect(detail).not.toHaveProperty('manifest');
    expect(detail.permissions.map((item) => item.kind)).toEqual([
      'network',
      'network',
      'tool',
      'tool',
      'command',
      'card',
      'code',
    ]);
  });

  it('does not render absent optional capabilities as empty fake sections', () => {
    const detail = toGhostPluginDetail(
      installed({
        manifest: manifest({
          author: undefined,
          description: undefined,
          tools: undefined,
          network: undefined,
          command: undefined,
          card: undefined,
        }),
      }),
    );

    expect(detail.author).toBeNull();
    expect(detail.description).toBe('');
    expect(detail.tools).toEqual([]);
    expect(detail.canUse).toBe(false);
    expect(detail.permissions.map((item) => item.kind)).toEqual(['code']);
  });

  it('derives the real panel field without exposing the raw manifest', () => {
    const detail = toGhostPluginDetail(
      installed({
        manifest: manifest({
          panel: { html: 'panel.html', minWidth: 360 },
          cindy: { image: ['generate', 'edit'], video: ['generate'] },
        }),
      }),
    );

    expect(detail.panelMinWidth).toBe(360);
    expect(detail).not.toHaveProperty('manifest');
  });
});

describe('plugin webview owner isolation', () => {
  it('gives each data owner its own webview host key and stays stable within one', () => {
    const cloudA = ghostWebviewOwnerKey('cloud', 'owner-a');
    const cloudB = ghostWebviewOwnerKey('cloud', 'owner-b');
    const local = ghostWebviewOwnerKey('local', null);

    expect(new Set([cloudA, cloudB, local]).size).toBe(3);
    expect(ghostWebviewOwnerKey('cloud', 'owner-a')).toBe(cloudA);
  });

  it('closes an open panel when the data owner changes, keeps it otherwise', () => {
    const a = ghostWebviewOwnerKey('cloud', 'owner-a');
    const b = ghostWebviewOwnerKey('cloud', 'owner-b');

    expect(nextOpenPanelIdForOwner(a, b, 'ghost-shared')).toBeNull();
    expect(
      nextOpenPanelIdForOwner(a, ghostWebviewOwnerKey('local', null), 'ghost-shared'),
    ).toBeNull();
    expect(nextOpenPanelIdForOwner(a, a, 'ghost-shared')).toBe('ghost-shared');
    expect(nextOpenPanelIdForOwner(a, a, null)).toBeNull();
  });
});
