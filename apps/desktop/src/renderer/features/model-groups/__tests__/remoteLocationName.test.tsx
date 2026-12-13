// @vitest-environment jsdom
import { cleanup, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ProviderShareReceived } from '@cindy/device-link';

import { providerShareAgentDeviceId } from '../../provider-share/providerShareFormat';
import { useModelGroupLocationName } from '../modelGroupsClient';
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
});
