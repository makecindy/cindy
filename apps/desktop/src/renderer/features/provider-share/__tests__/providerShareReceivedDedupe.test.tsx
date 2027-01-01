// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderShareReceived } from '@cindy/device-link';

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { ProviderShareReceivedSnapshot } from '../../../../shared/providerShare';
import { HIDDEN_ANIMATION_ATTR } from '@/lib/hiddenAnimationGate';
import { resetProviderShareStoreForTests, useProviderShareReceived } from '../providerShareStore';
import { useControlledShareIds } from '../useControlledShareIds';

const engines = vi.hoisted(() => ({
  interested: false,
  markStale: vi.fn(),
  prefetch: vi.fn(async () => undefined),
}));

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
  hasRemotePluginEngineInterest: () => engines.interested,
  markRemotePluginEnginesStale: engines.markStale,
  prefetchRemotePluginEngines: engines.prefetch,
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
  engines.interested = false;
  engines.markStale.mockClear();
  engines.prefetch.mockClear();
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
  document.documentElement.removeAttribute(HIDDEN_ANIMATION_ATTR);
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

  async function setHidden(hidden: boolean): Promise<void> {
    await act(async () => {
      if (hidden) document.documentElement.setAttribute(HIDDEN_ANIMATION_ATTR, 'true');
      else document.documentElement.removeAttribute(HIDDEN_ANIMATION_ATTR);
      await Promise.resolve();
    });
  }

  it('rereads shared plugin engines once after hidden repeats instead of on each one', async () => {
    current = { ...share, providerId: 'acp-plugin:local.demo:demo' };
    engines.interested = true;
    const { result } = renderHook(() => useProviderShareReceived());
    await waitFor(() => expect(result.current.received).toHaveLength(1));
    await waitFor(() => expect(pushReceived).toBeTypeOf('function'));
    engines.prefetch.mockClear();

    await push();
    expect(engines.prefetch).toHaveBeenCalledTimes(1);

    await setHidden(true);
    engines.markStale.mockClear();
    await push();
    await push();
    await push();
    expect(engines.prefetch).toHaveBeenCalledTimes(1);
    expect(engines.markStale).not.toHaveBeenCalled();

    await setHidden(false);
    expect(engines.prefetch).toHaveBeenCalledTimes(2);
  });

  it('asks the task computer for its shared sources once after hidden repeats', async () => {
    const invoke = vi.fn(async () => ({ shares: [], ready: true }));
    Object.assign(window.electronAPI!, { deviceLink: { invoke } });
    const { result } = renderHook(() => {
      const received = useProviderShareReceived();
      return { received, ids: useControlledShareIds('task-host', received.received) };
    });
    await waitFor(() => expect(result.current.received.received).toHaveLength(1));
    await waitFor(() => expect(invoke).toHaveBeenCalled());
    await waitFor(() => expect(pushReceived).toBeTypeOf('function'));
    invoke.mockClear();

    await push();
    expect(invoke).toHaveBeenCalledTimes(1);

    await setHidden(true);
    await push();
    await push();
    await push();
    expect(invoke).toHaveBeenCalledTimes(1);

    await setHidden(false);
    expect(invoke).toHaveBeenCalledTimes(2);
  });
});
