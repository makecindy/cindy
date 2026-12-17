import { describe, expect, it, vi } from 'vitest';

import type { InstalledGhost } from '../../../../shared/ghost';
import type { PluginMarketSnapshot } from '../../../../shared/pluginMarket';
import { resolveSettingsSearchEntry } from '../settingsSearchCatalog';
import {
  findOfficialWecomPlugin,
  isOfficialWecomPlugin,
  officialWecomMarketRoute,
  officialWecomPluginRoute,
} from '../WecomOrgPluginRow';

function ghost(overrides: Partial<InstalledGhost> & { id?: string; settingsHtml?: string } = {}): InstalledGhost {
  const { id = 'wecom', settingsHtml = 'settings.html', ...rest } = overrides;
  return {
    enabled: true,
    dir: `/plugins/${id}`,
    namespace: null,
    namespaceState: 'confirmed',
    approval: { state: 'approved', revision: 'r1' },
    publishingSource: { kind: 'public-market', pluginId: 'c7235187250e6de49ee15fda2' },
    manifest: { id, name: 'WeCom', version: '1.1.0', ...(settingsHtml ? { settingsHtml } : {}) },
    ...rest,
  } as InstalledGhost;
}

function snapshot(items: Array<Partial<PluginMarketSnapshot['items'][number]>>): PluginMarketSnapshot {
  return {
    items: items as PluginMarketSnapshot['items'],
    unavailableReason: null,
    customSourceNames: [],
    unavailableCustomSourceNames: [],
  } as PluginMarketSnapshot;
}

describe('official WeCom plugin identity', () => {
  it('accepts the root public-market or Cindy-signed install of ghost id wecom', () => {
    expect(isOfficialWecomPlugin(ghost())).toBe(true);
    expect(isOfficialWecomPlugin(ghost({
      publishingSource: { kind: 'unavailable' },
      trust: { level: 'cindy-official', publisherSigned: true, publisherVerified: true, reviewed: true },
    }))).toBe(true);
  });

  it.each([
    ['another ghost id', ghost({ id: 'wecom-helper' })],
    ['an organization copy', ghost({ namespace: 'acme' })],
    ['a local copy', ghost({ namespace: 'local', publishingSource: { kind: 'local', source: 'manual' } })],
    ['an unverified source', ghost({ publishingSource: { kind: 'unavailable' } })],
  ])('rejects %s', (_label, candidate) => {
    expect(isOfficialWecomPlugin(candidate)).toBe(false);
  });

  it('prefers an enabled install and routes to its settings section', () => {
    const asleep = ghost({ enabled: false });
    const awake = ghost({ dir: '/plugins/wecom-awake' });
    expect(findOfficialWecomPlugin([ghost({ id: 'other' }), asleep, awake])).toBe(awake);
    expect(findOfficialWecomPlugin([asleep])).toBe(asleep);
    expect(findOfficialWecomPlugin([ghost({ id: 'other' })])).toBeNull();
    expect(officialWecomPluginRoute(ghost())).toBe('/plugins?ghost=wecom&section=settings&device=local');
    expect(officialWecomPluginRoute(ghost({ settingsHtml: '' }))).toBe('/plugins?ghost=wecom');
  });
});

describe('officialWecomMarketRoute', () => {
  it('opens the Cindy market detail of the public wecom listing', async () => {
    const lookup = vi.fn(async () => snapshot([
      { pluginId: 'org-copy', ghostId: 'wecom', namespace: 'acme', scope: 'organization', sourceType: 'server' },
      { pluginId: 'git-copy', ghostId: 'wecom', namespace: null, scope: 'public', sourceType: 'git-market' },
      { pluginId: 'c7235187250e6de49ee15fda2', ghostId: 'wecom', namespace: null, scope: 'public', sourceType: 'server' },
    ]));
    await expect(officialWecomMarketRoute(lookup)).resolves.toBe('/plugins?market=c7235187250e6de49ee15fda2');
    expect(lookup).toHaveBeenCalledWith(['wecom']);
  });

  it('falls back to the plugin page when the listing is missing or the market is unreachable', async () => {
    await expect(officialWecomMarketRoute(async () => snapshot([]))).resolves.toBe('/plugins');
    await expect(officialWecomMarketRoute(async () => { throw new Error('offline'); })).resolves.toBe('/plugins');
  });
});

describe('open-org-im-settings target', () => {
  it('resolves the host section to the WeCom (organization) card', () => {
    expect(resolveSettingsSearchEntry('im-bot', 'imBot.cindy.wecom')).toMatchObject({
      id: 'imBot.cindy.wecom',
      targetId: 'cindy-im-wecom',
      titleKey: 'settings.tina.prefs.providerWecom',
    });
  });
});
