import { describe, expect, it } from 'vitest';
import type { TFunction } from 'i18next';
import { buildUnavailableViaSources } from '../providerUseSelector';
import type { DeviceLinkDeviceView } from '../../../../shared/deviceLinkIpc';
import type { ProviderUseView } from '../../../../shared/providerUseView';

const t = ((key: string, values?: Record<string, unknown>) => {
  const device = String(values?.device ?? '');
  if (key === 'newChat.modelSelector.providerUse.offline') return `${device} 离线`;
  if (key === 'newChat.modelSelector.providerUse.notOpen') return `${device} 没有开放`;
  if (key === 'newChat.modelSelector.providerUse.unavailable') return `${device} 现在用不了`;
  if (key === 'settings.providers.use.unknownComputer') return '已移除的电脑';
  return key;
}) as unknown as TFunction;

const device = (deviceId: string, name: string, online: boolean): DeviceLinkDeviceView => ({
  deviceId,
  name,
  platform: 'darwin',
  appVersion: '1.0.0',
  lastSeenAt: null,
  online,
  busy: false,
  remoteControlEnabled: true,
  controlEnabled: true,
  isSelf: false,
});

const baseView = (overrides: Partial<ProviderUseView> = {}): ProviderUseView => ({
  enabled: true,
  known: true,
  signedIn: true,
  forced: null,
  ready: true,
  selfDeviceId: 'laptop',
  devices: [
    { deviceId: 'studio', name: 'Mac Studio', platform: 'darwin', self: false, addedAt: 1 },
    { deviceId: 'laptop', name: 'MacBook', platform: 'darwin', self: true, addedAt: 2 },
  ],
  entries: [
    {
      key: 'k-anthropic',
      kind: 'builtin',
      name: 'Anthropic',
      family: 'anthropic',
      cells: {
        studio: { mode: 'direct', via: [], source: 'cell', status: 'ready', canDirect: true },
        laptop: { mode: 'via', via: ['studio'], source: 'cell', canDirect: true },
      },
    },
    {
      key: 'k-relay',
      kind: 'api',
      name: '中转 D',
      cells: {
        studio: { mode: 'direct', via: [], source: 'cell', status: 'serving-closed', canDirect: true },
        laptop: { mode: 'via', via: ['studio'], source: 'cell', canDirect: false },
      },
    },
  ],
  ...overrides,
});

describe('buildUnavailableViaSources', () => {
  it('returns nothing when the switch is off', () => {
    expect(buildUnavailableViaSources({
      view: baseView({ enabled: false }),
      deviceList: [device('studio', 'Mac Studio', false)],
      authoritative: true,
      t,
    })).toEqual([]);
  });

  it('marks via providers with offline reason when the target computer goes offline', () => {
    const items = buildUnavailableViaSources({
      view: baseView(),
      deviceList: [device('studio', 'Mac Studio', false)],
      authoritative: true,
      t,
    });
    expect(items.map((item) => [item.name, item.reason])).toEqual([
      ['Anthropic', 'Mac Studio 离线'],
      ['中转 D', 'Mac Studio 离线'],
    ]);
  });

  it('marks via providers with not-open reason when the target computer is online but remote access is closed', () => {
    const items = buildUnavailableViaSources({
      view: baseView(),
      deviceList: [device('studio', 'Mac Studio', true)],
      authoritative: true,
      t,
    });
    expect(items.map((item) => [item.name, item.reason])).toEqual([
      ['中转 D', 'Mac Studio 没有开放'],
    ]);
  });

  it('omits removed computers once the device list is authoritative', () => {
    expect(buildUnavailableViaSources({
      view: baseView(),
      deviceList: [],
      authoritative: true,
      t,
    })).toEqual([]);
  });
});
