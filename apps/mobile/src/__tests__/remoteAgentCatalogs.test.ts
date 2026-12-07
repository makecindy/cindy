import type { DeviceView } from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers/registry';
import { describe, expect, it, vi } from 'vitest';

import type { ProviderShareCatalogEntry } from '@/device-link/providerShareCatalogCache';
import {
  restoredRemoteAgentUnusable,
  isProviderShareAgentDeviceId,
  providerShareRemoteCatalogs,
  remoteAgentProviders,
  selectRemoteAgentDevices,
} from '@/session/remoteAgentCatalogs';
import { groupSourceFilters, remoteFilterId } from '@/session/remoteSourceFilters';

const catalogEntries = vi.hoisted(() => ({ value: [] as unknown[] }));
vi.mock('@/session/unifiedMobileModels', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  mobileUnifiedEntries: () => catalogEntries.value,
}));

const device = (deviceId: string, patch: Partial<DeviceView> = {}): DeviceView => ({
  deviceId,
  name: deviceId,
  platform: 'darwin',
  appVersion: '1.0.0',
  lastSeenAt: null,
  online: true,
  busy: false,
  remoteControlEnabled: true,
  isSelf: false,
  ...patch,
});

describe('remote Agent catalogs', () => {
  it('lists the other computers the Agent can run on', () => {
    const devices = [
      device('controlled', { name: 'Home Mac' }),
      device('studio', { name: 'Studio Mac' }),
      device('office', { name: 'Office PC', platform: 'win32', busy: true }),
      device('offline', { name: 'Old Laptop', online: false }),
      device('locked', { name: 'Locked PC', remoteControlEnabled: false }),
      device('revoked', { name: 'Revoked PC' }),
      device('phone', { name: 'iPhone', platform: 'ios' }),
      device('self', { name: 'This phone', isSelf: true }),
      device('unnamed', { name: '  ' }),
    ];
    expect(selectRemoteAgentDevices({
      devices,
      controlledDeviceId: 'controlled',
      keepDeviceIds: [],
      revokedDeviceIds: new Set(['revoked']),
    })).toEqual([
      { deviceId: 'unnamed', name: 'another computer', canOpen: true },
      { deviceId: 'office', name: 'Office PC', canOpen: true },
      { deviceId: 'studio', name: 'Studio Mac', canOpen: true },
    ]);
  });

  it('keeps the computer the Agent runs on even when it cannot be reached', () => {
    const selected = selectRemoteAgentDevices({
      devices: [device('controlled'), device('offline', { name: 'Old Laptop', online: false })],
      controlledDeviceId: 'controlled',
      keepDeviceIds: ['offline'],
    });
    expect(selected).toEqual([{ deviceId: 'offline', name: 'Old Laptop', canOpen: false }]);
  });

  it('only offers providers that computer allows to be used remotely', () => {
    const providers = [
      { id: 'allowed', remoteInvocationEnabled: true },
      { id: 'closed', remoteInvocationEnabled: false },
      { id: 'legacy' },
    ] as unknown as ProviderView[];
    expect(remoteAgentProviders(providers).map((provider) => provider.id)).toEqual(['allowed']);
  });

  // Remote-only policy must narrow the picker without mutating the catalog used by same-account remote control.
  it('applies model grants only to remote Agent choices and keeps old hosts compatible', () => {
    const localModels = [{ id: 'small' }, { id: 'large' }];
    const provider = { id: 'allowed', remoteInvocationEnabled: true, models: { codex: localModels } } as unknown as ProviderView;
    expect(remoteAgentProviders([provider])[0]).toBe(provider);
    const restricted = { ...provider, remoteModelIds: ['small'] };
    expect(remoteAgentProviders([restricted])[0].models.codex).toEqual([{ id: 'small' }]);
    expect(restricted.models.codex).toBe(localModels);
    expect(remoteAgentProviders([{ ...restricted, remoteModelIds: [] }])[0].models.codex).toEqual([]);
  });

  it('groups source choices into one block per computer', () => {
    type Filter = { id: string; remote?: { deviceId: string; deviceName: string } };
    const remote = (deviceId: string, deviceName: string, providerId: string): Filter => ({
      id: remoteFilterId(deviceId, providerId),
      remote: { deviceId, deviceName },
    });
    const filters: Filter[] = [
      { id: 'all' },
      { id: 'favorites' },
      remote('studio', 'Studio Mac', 'claude'),
      { id: 'local-provider' },
      remote('office', 'Office PC', 'codex'),
      remote('studio', 'Studio Mac', 'openrouter'),
    ];
    const groups = groupSourceFilters(filters);
    // 「全部」「收藏」在最上面一块，被控电脑自己的来源另一块(2026-11-30 起中间还有「智能路由」那一块，见下一条)。
    expect(groups.pinned.map((item) => item.id)).toEqual(['all', 'favorites']);
    expect(groups.local.map((item) => item.id)).toEqual(['local-provider']);
    expect(groups.devices.map((item) => [item.deviceId, item.name, item.filters.map((f) => f.id)])).toEqual([
      ['studio', 'Studio Mac', [remoteFilterId('studio', 'claude'), remoteFilterId('studio', 'openrouter')]],
      ['office', 'Office PC', [remoteFilterId('office', 'codex')]],
    ]);
    // 远程格 id 不会和本机供应商 id 撞,哪怕供应商 id 相同。
    expect(remoteFilterId('studio', 'local-provider')).not.toBe('local-provider');
    expect(remoteFilterId('a:b', 'c')).not.toBe(remoteFilterId('a', 'b:c'));
  });

  // 2026-11-30 用户裁决：合并后的供应商收在「智能路由」里，合并进去的成员照常单独列出。
  // 失效后果：来源页里合并后的供应商和普通供应商混在一块，分不出在哪里选才是交给路由。
  // 最小输入：一项模型组、一项合并后的供应商(都带 routeBlock)，和一个普通供应商。
  it('puts model groups and merged providers in their own routing block, apart from ordinary providers', () => {
    const groups = groupSourceFilters([
      { id: 'all' }, { id: 'favorites' },
      { id: 'model-groups', routeBlock: true as const }, { id: 'sroute:auto:openai', routeBlock: true as const },
      { id: 'openai' }, { id: 'byok' },
    ]);
    expect(groups.pinned.map((item) => item.id)).toEqual(['all', 'favorites']);
    expect(groups.routes.map((item) => item.id)).toEqual(['model-groups', 'sroute:auto:openai']);
    expect(groups.local.map((item) => item.id)).toEqual(['openai', 'byok']);
  });
});

describe('provider shares in the remote Agent catalogs', () => {
  const providers = [
    { id: 'anthropic', name: 'Anthropic', remoteInvocationEnabled: true },
    { id: 'closed', name: 'Closed', remoteInvocationEnabled: false },
    { id: 'other', name: 'Other', remoteInvocationEnabled: true },
  ] as unknown as ProviderView[];
  const share = (shareId: string, patch: Partial<ProviderShareCatalogEntry> = {}): ProviderShareCatalogEntry => ({
    agentDeviceId: `share:${shareId}`,
    shareId,
    providerId: 'anthropic',
    providerLabel: "Anthropic",
    ownerName: 'Magi',
    status: 'active',
    hostOnline: true,
    payload: { providers, modelVisibilityOverrides: { 'claude-code:anthropic:claude-x': true } },
    ...patch,
  });
  const build = (input: {
    shares: ProviderShareCatalogEntry[];
    keepDeviceIds?: string[];
    keepOnly?: boolean;
    loaded?: boolean;
  }) => providerShareRemoteCatalogs({
    shares: input.shares,
    loaded: input.loaded ?? true,
    keepDeviceIds: input.keepDeviceIds ?? [],
    keepOnly: input.keepOnly,
    deviceName: (item) => `来自 ${item.ownerName} 的分享`,
    offlineName: (name) => `${name} · 暂时离线`,
    unavailableName: '已不可用的分享',
  });

  it('recognizes share agent locations', () => {
    expect(isProviderShareAgentDeviceId('share:abc')).toBe(true);
    expect(isProviderShareAgentDeviceId('share:')).toBe(false);
    expect(isProviderShareAgentDeviceId('studio')).toBe(false);
    expect(isProviderShareAgentDeviceId(null)).toBe(false);
  });

  it('carries the share and member identity used to favorite the shared provider', () => {
    const favoriteSource = {
      shareId: 'one', memberId: 'member-1', providerId: 'anthropic', owner: { region: 'global' as const },
    };
    const [catalog] = build({ shares: [share('one', { favoriteSource })] });
    expect(catalog.favoriteSource).toEqual(favoriteSource);
    expect(build({ shares: [share('one')] })[0].favoriteSource).toBeUndefined();
  });

  it('lists each reachable share as one more computer with only the shared provider', () => {
    const [catalog] = build({ shares: [share('one')] });
    expect(catalog).toEqual({
      deviceId: 'share:one',
      name: "来自 Magi 的分享",
      status: 'ready',
      shareSource: { providerId: 'anthropic', providerLabel: 'Anthropic', offline: false },
      providers: [providers[0]],
      modelVisibilityOverrides: { 'claude-code:anthropic:claude-x': true },
    });
  });

  // Gap (2026-11-23 用户裁决「保留并标注」): an owner whose computer flapped offline vanished from the
  // picker and came back, so the share blinked. Same rule as Desktop (providerSharePickerState).
  it('omits paused shares unless the task uses them, and keeps offline owners listed and marked', () => {
    const shares = [
      share('paused', { status: 'paused' }),
      share('offline', { hostOnline: false, payload: null }),
      share('ready'),
    ];
    expect(build({ shares }).map((item) => [item.deviceId, item.name, item.offline ?? false])).toEqual([
      ['share:offline', '来自 Magi 的分享 · 暂时离线', true],
      ['share:ready', '来自 Magi 的分享', false],
    ]);
    // 留下来的不可用分享标 offline:恢复出来的新建任务选择据此退回被控电脑默认，收藏也先不显示。
    expect(build({ shares, keepDeviceIds: ['share:paused', 'share:offline'] })
      .map((item) => [item.deviceId, item.status, item.offline ?? false]))
      .toEqual([['share:paused', 'ready', true], ['share:offline', 'error', true], ['share:ready', 'ready', false]]);
  });

  it('only returns kept shares when reading for the model pill', () => {
    expect(build({ shares: [share('one'), share('two')], keepOnly: true, keepDeviceIds: ['share:two', 'studio'] })
      .map((item) => item.deviceId)).toEqual(['share:two']);
    expect(build({ shares: [share('one')], keepOnly: true })).toEqual([]);
  });
  it('keeps an active share with a host-verified bounded catalog selectable while signaling is offline, but never a paused share', () => {
    const cached = { providers, providerContinuity: { stale: true, remainingMs: 60_000 } };
    const catalogs = build({ shares: [share('cached', { hostOnline: false, payload: cached }),
      share('paused', { status: 'paused', hostOnline: false, payload: cached })] });
    expect(catalogs.map(row => row.deviceId)).toEqual(['share:cached']);
    expect(catalogs[0].offline).not.toBe(true);
    expect(catalogs[0].name).toBe('来自 Magi 的分享 · 暂时离线');
    // Without a trusted catalog the row stays listed but cannot be picked.
    expect(build({ shares: [share('expired', { hostOnline: false, payload: null })] })
      .map(row => [row.deviceId, row.offline])).toEqual([['share:expired', true]]);
  });

  it('keeps a removed share the task still points at, once the list is authoritative', () => {
    expect(build({ shares: [], keepDeviceIds: ['share:gone'], loaded: false })).toEqual([]);
    expect(build({ shares: [], keepDeviceIds: ['share:gone'] })).toEqual([
      { deviceId: 'share:gone', name: '已不可用的分享', status: 'error', providers: [] },
    ]);
  });

  it('does not list a share whose catalog lost the remote-use mark', () => {
    const closed = share('closed', {
      payload: { providers: [{ ...providers[0], remoteInvocationEnabled: false } as ProviderView] },
    });
    expect(build({ shares: [closed] })[0].providers).toEqual([]);
  });
});

// 回归(#6415 review):按记忆恢复的远程选择只检查模型 id 存在、或没读到目录就保留，创建时才失败。
describe('restoredRemoteAgentUnusable', () => {
  const pick = { deviceId: 'studio', agentKind: 'codex' as const, model: 'gpt-x', providerId: 'openai', effort: '', fastMode: false };
  const ready = { deviceId: 'studio', name: 'Studio', status: 'ready' as const, providers: [] };
  const entry = (providerId: string) => ({ providerId, modelId: 'gpt-x', capabilities: {} });
  it('keeps the pick while loading, falls back once the list is settled without it, or it is offline / unreadable', () => {
    expect(restoredRemoteAgentUnusable({ pick, catalog: undefined, settled: false })).toBe(false);
    expect(restoredRemoteAgentUnusable({ pick, catalog: undefined, settled: true })).toBe(true);
    expect(restoredRemoteAgentUnusable({ pick, catalog: { ...ready, status: 'loading' }, settled: true })).toBe(false);
    expect(restoredRemoteAgentUnusable({ pick, catalog: { ...ready, status: 'error' }, settled: true })).toBe(true);
    expect(restoredRemoteAgentUnusable({ pick, catalog: { ...ready, offline: true }, settled: true })).toBe(true);
  });
  it('requires a selectable entry from the remembered source, not just a known model id', () => {
    catalogEntries.value = [entry('openai')];
    expect(restoredRemoteAgentUnusable({ pick, catalog: ready, settled: true })).toBe(false);
    catalogEntries.value = [entry('other')];
    expect(restoredRemoteAgentUnusable({ pick, catalog: ready, settled: true })).toBe(true);
    catalogEntries.value = [];
    expect(restoredRemoteAgentUnusable({ pick, catalog: ready, settled: true })).toBe(true);
  });
});
