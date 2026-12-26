import { describe, expect, it, vi } from 'vitest';

import type { InstalledGhost } from '../../../../shared/ghost';
import type { PluginMarketSnapshot } from '../../../../shared/pluginMarket';
import { resolveSettingsSearchEntry } from '../settingsSearchCatalog';
import {
  findOfficialOrgImPlugin,
  isOfficialOrgImPlugin,
  officialOrgImMarketRoute,
  officialOrgImPluginRoute,
} from '../OrgImPluginRow';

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
    expect(isOfficialOrgImPlugin(ghost(), 'wecom')).toBe(true);
    expect(isOfficialOrgImPlugin(ghost({
      publishingSource: { kind: 'unavailable' },
      trust: { level: 'cindy-official', publisherSigned: true, publisherVerified: true, reviewed: true },
    }), 'wecom')).toBe(true);
  });

  it.each([
    ['another ghost id', ghost({ id: 'wecom-helper' })],
    ['an organization copy', ghost({ namespace: 'acme' })],
    ['a local copy', ghost({ namespace: 'local', publishingSource: { kind: 'local', source: 'manual' } })],
    ['an unverified source', ghost({ publishingSource: { kind: 'unavailable' } })],
  ])('rejects %s', (_label, candidate) => {
    expect(isOfficialOrgImPlugin(candidate, 'wecom')).toBe(false);
  });

  it('prefers an enabled install and routes to its settings section', () => {
    const asleep = ghost({ enabled: false });
    const awake = ghost({ dir: '/plugins/wecom-awake' });
    expect(findOfficialOrgImPlugin([ghost({ id: 'other' }), asleep, awake], 'wecom')).toBe(awake);
    expect(findOfficialOrgImPlugin([asleep], 'wecom')).toBe(asleep);
    expect(findOfficialOrgImPlugin([ghost({ id: 'other' })], 'wecom')).toBeNull();
    expect(officialOrgImPluginRoute(ghost())).toBe('/plugins?ghost=wecom&section=settings&device=local');
    expect(officialOrgImPluginRoute(ghost({ settingsHtml: '' }))).toBe('/plugins?ghost=wecom');
  });

  it('keeps the WeCom and DingTalk official plugins apart', () => {
    const dingtalk = ghost({ id: 'dingtalk', dir: '/plugins/dingtalk' });
    expect(isOfficialOrgImPlugin(dingtalk, 'dingtalk')).toBe(true);
    expect(isOfficialOrgImPlugin(dingtalk, 'wecom')).toBe(false);
    expect(isOfficialOrgImPlugin(ghost(), 'dingtalk')).toBe(false);
    expect(isOfficialOrgImPlugin(ghost({ id: 'dingtalk', namespace: 'acme' }), 'dingtalk')).toBe(false);
    expect(findOfficialOrgImPlugin([ghost(), dingtalk], 'dingtalk')).toBe(dingtalk);
    expect(officialOrgImPluginRoute(dingtalk)).toBe('/plugins?ghost=dingtalk&section=settings&device=local');
  });
});

describe('officialOrgImMarketRoute', () => {
  it('opens the Cindy market detail of the public wecom listing', async () => {
    const lookup = vi.fn(async () => snapshot([
      { pluginId: 'org-copy', ghostId: 'wecom', namespace: 'acme', scope: 'organization', sourceType: 'server' },
      { pluginId: 'git-copy', ghostId: 'wecom', namespace: null, scope: 'public', sourceType: 'git-market' },
      { pluginId: 'c7235187250e6de49ee15fda2', ghostId: 'wecom', namespace: null, scope: 'public', sourceType: 'server' },
    ]));
    await expect(officialOrgImMarketRoute(lookup, 'wecom')).resolves.toBe('/plugins?market=c7235187250e6de49ee15fda2');
    expect(lookup).toHaveBeenCalledWith(['wecom']);
  });

  it('looks up the public dingtalk listing for the DingTalk (organization) card', async () => {
    const lookup = vi.fn(async () => snapshot([
      { pluginId: 'wecom-listing', ghostId: 'wecom', namespace: null, scope: 'public', sourceType: 'server' },
      { pluginId: 'dingtalk-listing', ghostId: 'dingtalk', namespace: null, scope: 'public', sourceType: 'server' },
    ]));
    await expect(officialOrgImMarketRoute(lookup, 'dingtalk')).resolves.toBe('/plugins?market=dingtalk-listing');
    expect(lookup).toHaveBeenCalledWith(['dingtalk']);
  });

  it('falls back to the plugin page when the listing is missing or the market is unreachable', async () => {
    await expect(officialOrgImMarketRoute(async () => snapshot([]), 'wecom')).resolves.toBe('/plugins');
    await expect(officialOrgImMarketRoute(async () => { throw new Error('offline'); }, 'wecom')).resolves.toBe('/plugins');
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

  it('resolves the host section to the DingTalk (organization) card', () => {
    expect(resolveSettingsSearchEntry('im-bot', 'imBot.cindy.dingtalk')).toMatchObject({
      id: 'imBot.cindy.dingtalk',
      targetId: 'cindy-im-dingtalk',
      titleKey: 'settings.tina.prefs.providerDingtalk',
    });
  });
});
