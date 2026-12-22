// @vitest-environment jsdom
import { cleanup, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ProviderShareReceived } from '@cindy/device-link';
import { selfDeviceName } from '@/components/settings/deviceLabels';

import { providerShareAgentDeviceId } from '../../provider-share/providerShareFormat';
import { applyDeviceRename } from '../../device-link/useDeviceLinkDeviceList';
import { deviceLinkNameSources, modelGroupLocationNameFrom, routeSourceNameForSelf, useModelGroupLocationName } from '../modelGroupsClient';
import { ModelGroupsTargetContext, type ModelGroupsTarget } from '../modelGroupsTarget';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, options?: { name?: string }) => options?.name ?? key }),
}));
vi.mock('@/hooks/useControllableDevices', () => ({ useSelectableDevices: () => ({ devices: [] }) }));
vi.mock('@/features/provider-share/providerShareStore', async (original) => ({
  ...(await original<typeof import('@/features/provider-share/providerShareStore')>()),
  useProviderShareReceived: () => ({ received: [], loaded: true }),
}));

const instanceShare: ProviderShareReceived = {
  shareId: 'only-on-instance',
  memberId: 'm1',
  providerId: 'xd',
  providerLabel: 'Cindy AI',
  hostDeviceId: 'host-1',
  deviceName: 'Studio',
  owner: { displayName: 'Magi', avatarUrl: null, region: 'global' },
  status: 'active',
  hostOnline: true,
  hostCapable: true,
};

afterEach(cleanup);

describe('smart routing location names on another computer', () => {
  it('uses the renamed source computer for a remote task and keeps the registered name as a fallback', () => {
    const source = { deviceId: 'studio', name: 'Original', selfName: 'Original', platform: 'win32', isSelf: true } as DeviceLinkDeviceView;
    const renamed = applyDeviceRename([source], source.deviceId, 'Editing room');
    const sourceName = routeSourceNameForSelf('render-pc');
    const remoteName = modelGroupLocationNameFrom(deviceLinkNameSources(renamed, sourceName));
    expect(remoteName('studio')).toBe('Editing room');
    expect(modelGroupLocationNameFrom(deviceLinkNameSources(renamed))('studio')).toBe('Original');
    const local = deviceLinkNameSources(renamed, routeSourceNameForSelf(source.deviceId));
    expect(modelGroupLocationNameFrom(local)('studio')).toBe('Original');
    for (const name of ['', 'studio']) {
      const directory = deviceLinkNameSources([{ ...source, name }], sourceName);
      expect(modelGroupLocationNameFrom(directory)('studio')).toBe('Original');
    }
  });

  it('prefers live names and share notes to a saved label and never displays an ID as the fallback', () => {
    const locationName = modelGroupLocationNameFrom(deviceLinkNameSources([
      { deviceId: 'a', name: 'Studio', isSelf: true, selfName: 'System', platform: 'win32' } as DeviceLinkDeviceView,
      { deviceId: 'b', name: 'Studio', isSelf: false, platform: 'darwin' } as DeviceLinkDeviceView,
      { deviceId: 'c', name: 'c', isSelf: false, platform: 'darwin' } as DeviceLinkDeviceView,
    ], selfDeviceName), {
      isReceivedShare: id => id === 'share:mine',
      shareName: id => id === 'share:mine' ? 'My note' : null,
      remoteLocations: [
        { deviceId: 'a', name: 'Controller as seen by host' },
        { deviceId: 'c', name: 'c' },
        { deviceId: 'share:mine', name: 'Host note' },
        { deviceId: 'share:remote', name: 'Remote note' },
      ],
    });
    expect(locationName('a', 'Old')).toBe('Studio (1)');
    expect(locationName('b', 'Old')).toBe('Studio (2)');
    expect(locationName('c', 'Saved')).toBe('Saved');
    expect(locationName('share:mine', 'Old')).toBe('My note');
    expect(locationName('share:remote', 'Old')).toBe('Remote note');
    expect(locationName('missing', 'missing')).toBe(locationName('missing'));
    expect(locationName('missing', 'missing')).not.toContain('missing');
    const hostnameOnly = { deviceId: 'a', name: 'a', isSelf: true, selfName: 'System', platform: 'win32' } as DeviceLinkDeviceView;
    expect(modelGroupLocationNameFrom(deviceLinkNameSources([hostnameOnly], selfDeviceName))('a', 'Old')).toBe('System');
  });

  it('names a share that only the managed computer received instead of calling it unavailable', () => {
    const target = {
      deviceId: 'cloud-device-1',
      useReceivedShares: () => ({ received: [instanceShare], loaded: true }),
    } as unknown as ModelGroupsTarget;
    const wrapper = ({ children }: { children: ReactNode }) => (
      <ModelGroupsTargetContext.Provider value={target}>{children}</ModelGroupsTargetContext.Provider>
    );
    const { result } = renderHook(() => useModelGroupLocationName(), { wrapper });
    const label = result.current(providerShareAgentDeviceId(instanceShare.shareId));
    expect(label).not.toBe('providerShare.picker.unavailable');
    expect(label).toContain('Magi');
  });

  it('resolves own devices including self, plugin engine shares, and remote host shares without numbered fallback placeholders', () => {
    const directory = deviceLinkNameSources([
      { deviceId: 'self-mac', name: 'fallback-mac', selfName: 'Workstation', platform: 'darwin', isSelf: true } as DeviceLinkDeviceView,
      { deviceId: 'office-pc', name: 'Office PC', platform: 'win32', isSelf: false } as DeviceLinkDeviceView,
      { deviceId: 'phone-1', name: 'Office PC', platform: 'ios', isSelf: false } as DeviceLinkDeviceView,
      { deviceId: 'unnamed-a', name: '', platform: 'darwin', isSelf: false } as DeviceLinkDeviceView,
      { deviceId: 'unnamed-b', name: 'unnamed-b', platform: 'darwin', isSelf: false } as DeviceLinkDeviceView,
    ]);
    const locationName = modelGroupLocationNameFrom(directory, {
      shareName: (id) => (id === 'share:plugin-1' ? '来自 Alice 的分享' : id.startsWith('share:') ? '已失效的分享' : null),
      isReceivedShare: (id) => id === 'share:plugin-1',
      remoteLocations: [{ deviceId: 'share:remote-only', name: 'Google Gemini · Bob' }],
    });
    expect(locationName('self-mac')).toBe('Workstation');
    expect(locationName('office-pc')).toBe('Office PC');
    expect(locationName('share:plugin-1')).toBe('来自 Alice 的分享');
    expect(locationName('share:remote-only')).toBe('Google Gemini · Bob');
    expect(locationName('missing-device')).not.toMatch(/\(\d+\)$/);
  });
});
