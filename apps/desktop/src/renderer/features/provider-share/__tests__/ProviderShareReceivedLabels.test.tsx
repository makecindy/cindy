// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderShareReceived } from '@cindy/device-link';

import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { evictDeviceProviders, getCachedDeviceProviders, prefetchDeviceProviders } from '@/hooks/useDeviceProviders';
import { invalidateRemoteCatalogSnapshots } from '@/lib/remoteCatalogSnapshot';
import {
  receivedSharesForDisplay,
  refreshProviderShareReceived,
  resetProviderShareStoreForTests,
  useProviderShareReceived,
} from '../providerShareStore';

const share: ProviderShareReceived = {
  shareId: 'shared', memberId: 'member', providerId: 'anthropic', providerLabel: 'Original',
  hostDeviceId: 'host', deviceName: 'Computer', owner: { displayName: 'Owner', avatarUrl: null, region: 'global' },
  status: 'active', hostOnline: true, hostCapable: true,
};
const deviceId = 'share:shared';
const provider = (name: string, id = share.providerId) => ({ id, name, models: {}, agents: ['claude-code'], connected: true });
const invoke = vi.fn();
let received: ProviderShareReceived[];

beforeEach(() => {
  setDataOwnerGeneration('guest', 1);
  received = [share];
  invoke.mockReset().mockResolvedValue({ providers: [] });
  Object.assign(window, { electronAPI: {
    deviceLink: { invoke },
    providerShare: {
      onReceivedChanged: () => () => undefined,
      command: async ({ action }: { action: string }) => {
        if (action !== 'received-snapshot') throw new Error('Unexpected share command');
        const { dataOwnerId, generation } = getDataOwnerGeneration();
        return { received, confirmedRegions: ['global'], ownerStamp: { dataOwnerId, ownerGeneration: generation } };
      },
    },
  } });
});

afterEach(() => {
  cleanup();
  resetProviderShareStoreForTests();
  invalidateRemoteCatalogSnapshots();
  setDataOwnerGeneration(null);
});

async function mount() {
  const { result } = renderHook(useProviderShareReceived);
  await waitFor(() => expect(result.current.loaded).toBe(true));
  return {
    shares: () => result.current.received,
    labels: () => {
      const catalogs = new Map([deviceId, 'share:neighbor'].map(key =>
        [key, getCachedDeviceProviders(key, { allowRetainedDisplay: true })] as const));
      return receivedSharesForDisplay(result.current.received, catalogs).map(item => item.providerLabel);
    },
    update: async (next: ProviderShareReceived[]) => {
      received = next;
      await act(async () => { refreshProviderShareReceived(); });
    },
  };
}

describe('received share display labels', () => {
  it('uses only the matching share and provider, scrubs identity and leaves the received snapshot intact', async () => {
    received = [share, { ...share, shareId: 'neighbor', memberId: 'other' }];
    const view = await mount();
    expect(view.labels()).toEqual(['Original', 'Original']);
    expect(invoke).not.toHaveBeenCalled();
    invoke.mockResolvedValueOnce({ providers: [provider('Wrong', 'other'), {
      ...provider('Team Gateway (guest@example.com)'), subscriptionAccount: { identity: 'guest@example.com' },
    }] });
    await prefetchDeviceProviders(deviceId);
    expect(view.labels()).toEqual(['Team Gateway', 'Original']);
    expect(view.shares()[0].providerLabel).toBe('Original');
    evictDeviceProviders(deviceId, { retainDisplaySnapshot: true });
    expect(view.labels()).toEqual(['Original', 'Original']);
  });

  it.each([
    { providers: [] },
    { providers: [provider('Unrelated', 'other')] },
    { providers: [provider('  ')] },
    { providers: [provider('old')], providerContinuity: { stale: true, remainingMs: 60000 } },
  ])('falls back without an authoritative matching name ($providers.0.name)', async payload => {
    const view = await mount();
    invoke.mockResolvedValueOnce(payload);
    await prefetchDeviceProviders(deviceId);
    expect(view.labels()).toEqual(['Original']);
  });

  it.each([{ hostOnline: false }, { hostCapable: false }, { status: 'paused' as const }])(
    'does not promote an unavailable share (%o)', async state => {
      received = [{ ...share, ...state }];
      const view = await mount();
      invoke.mockResolvedValueOnce({ providers: [provider('Unavailable')] });
      await prefetchDeviceProviders(deviceId);
      expect(view.labels()).toEqual(['Original']);
    },
  );

  it('rejects a late read across label changes and accepts a subsequent catalog until withdrawal', async () => {
    const view = await mount();
    let finish!: (value: unknown) => void;
    invoke.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const late = prefetchDeviceProviders(deviceId);
    const renamed = { ...share, providerLabel: 'Service update' };
    await view.update([renamed]);
    finish({ providers: [provider('Older')] });
    await late;
    await view.update([{ ...renamed, deviceName: 'Another name' }]);
    expect(view.labels()).toEqual(['Service update']);
    evictDeviceProviders(deviceId);
    invoke.mockResolvedValueOnce({ providers: [provider('Newest')] });
    await prefetchDeviceProviders(deviceId);
    expect(view.labels()).toEqual(['Newest']);
    await view.update([]);
    expect(view.labels()).toEqual([]);
    await view.update([{ ...share, memberId: 'replacement' }]);
    expect(view.labels()).toEqual(['Original']);
  });

  it('discards an old response after revocation even when the same share and provider return', async () => {
    const view = await mount();
    let finish!: (value: unknown) => void;
    invoke.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const old = prefetchDeviceProviders(deviceId);
    await view.update([]);
    await view.update([{ ...share, memberId: 'new-member' }]);
    invoke.mockResolvedValueOnce({ providers: [provider('New membership')] });
    await prefetchDeviceProviders(deviceId);
    finish({ providers: [provider('Old membership')] });
    await old;
    expect(view.labels()).toEqual(['New membership']);
  });

  it.each(['guest', 'other'])('rejects previous-generation cached and pending reads for %s', async owner => {
    const view = await mount();
    invoke.mockResolvedValueOnce({ providers: [provider('Private to old guest')] });
    await prefetchDeviceProviders(deviceId);
    expect(view.labels()).toEqual(['Private to old guest']);
    setDataOwnerGeneration(owner, 2);
    await view.update([share]);
    expect(view.labels()).toEqual(['Original']);
    evictDeviceProviders(deviceId);
    let finish!: (value: unknown) => void;
    invoke.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const late = prefetchDeviceProviders(deviceId);
    setDataOwnerGeneration(owner, 3);
    await view.update([share]);
    finish({ providers: [provider('Late')] });
    await late;
    expect(view.labels()).toEqual(['Original']);
  });
});
