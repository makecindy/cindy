// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderShareReceived } from '@cindy/device-link';

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { ProviderShareReceivedSnapshot } from '../../../../shared/providerShare';
import { resetProviderShareStoreForTests, useProviderShareReceived } from '../providerShareStore';

vi.mock('@/lib/remoteCatalogSnapshot', () => ({
  refreshRemoteCatalogSnapshot: vi.fn(async () => undefined),
  wasShareCatalogRecovered: () => false,
}));
vi.mock('@/hooks/useDeviceProviders', () => ({
  hasDeviceProvidersInterest: () => false,
  hasSubscriptionShareCatalog: () => false,
  isSubscriptionShareCatalogStale: () => false,
}));
vi.mock('@/hooks/useAgentCapabilities', () => ({ hasDeviceCapabilitiesInterest: () => false }));
vi.mock('@/hooks/usePluginEngines', () => ({
  evictRemotePluginEngines: vi.fn(),
  hasRemotePluginEngineInterest: () => false,
  markRemotePluginEnginesStale: vi.fn(),
  prefetchRemotePluginEngines: vi.fn(async () => undefined),
}));

const share: ProviderShareReceived = {
  shareId: 's1', memberId: 'm1', providerId: 'anthropic', providerLabel: 'Anthropic', hostDeviceId: 'host',
  deviceName: 'Host', owner: { displayName: 'Owner', avatarUrl: null, region: 'global' },
  status: 'active', hostOnline: true, hostCapable: true,
};

let current: ProviderShareReceived = share;
let pushReceived: ((list: ProviderShareReceived[]) => void) | undefined;
const snapshot = (): ProviderShareReceivedSnapshot => ({
  ownerStamp: { dataOwnerId: 'recipient', ownerGeneration: 1 },
  confirmedRegions: ['global'],
  received: [{ ...current, owner: { ...current.owner } }],
});
const command = vi.fn(async (request: { action: string }) => {
  if (request.action === 'received-snapshot') return snapshot();
  if (request.action === 'received') return [];
  throw new Error(`unexpected ${request.action}`);
});

beforeEach(() => {
  resetProviderShareStoreForTests();
  setDataOwnerGeneration('recipient', 1);
  current = share;
  pushReceived = undefined;
  command.mockClear();
  Object.assign(window, {
    electronAPI: {
      providerShare: {
        command,
        onReceivedChanged: (listener: (list: ProviderShareReceived[]) => void) => {
          pushReceived = listener;
          return () => { pushReceived = undefined; };
        },
      },
    },
  });
});

afterEach(() => {
  cleanup();
  resetProviderShareStoreForTests();
  setDataOwnerGeneration(null);
});

async function push(): Promise<void> {
  const calls = command.mock.calls.length;
  await act(async () => { pushReceived?.([{ ...current }]); });
  await waitFor(() => expect(command.mock.calls.length).toBeGreaterThan(calls));
  await act(async () => { await Promise.resolve(); });
}

describe('provider share received store', () => {
  it('does not notify subscribers when main re-broadcasts the same received shares', async () => {
    let renders = 0;
    const { result } = renderHook(() => {
      renders += 1;
      return useProviderShareReceived();
    });
    await waitFor(() => expect(result.current.received).toHaveLength(1));
    await waitFor(() => expect(pushReceived).toBeTypeOf('function'));
    const settled = result.current;
    const rendersBefore = renders;

    await push();
    await push();
    await push();

    expect(result.current).toBe(settled);
    expect(renders).toBe(rendersBefore);

    current = { ...share, status: 'paused' };
    await push();

    await waitFor(() => expect(result.current.received[0]?.status).toBe('paused'));
    expect(result.current).not.toBe(settled);
    expect(renders).toBeGreaterThan(rendersBefore);
  });
});
