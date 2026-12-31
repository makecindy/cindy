import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __testing as dataOwnerTesting, getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import * as capabilities from '@/hooks/useAgentCapabilities';
import * as providers from '@/hooks/useDeviceProviders';
import { invalidateRemoteCatalogSnapshots, refreshDiscoveredCatalogRoutes } from '@/lib/remoteCatalogSnapshot';
import { setControlledLocationsAuthority } from '@/lib/routedCatalogAvailability';
import { CONTROLLED_MODEL_CATALOG_CHANNEL, modelCatalogKey } from '../../shared/controlledModelCatalog';

beforeEach(() => {
  invalidateRemoteCatalogSnapshots();
  vi.clearAllMocks();
});

afterEach(() => {
  dataOwnerTesting.reset();
  vi.unstubAllGlobals();
});

describe('routed catalog suppression errors', () => {
  it('keeps the deterministic refusal error when a focus refresh settles a suppressed route', async () => {
    setDataOwnerGeneration('owner-1', 1);
    const host = 'task-host';
    const route = modelCatalogKey('share:a', host)!;
    const refusal = '[REMOTE_AGENT_SHARE_PAUSED] the owner has paused this share';
    const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
      if (channel === CONTROLLED_MODEL_CATALOG_CHANNEL) {
        const request = args[0] as { channel?: string };
        if (request?.channel === 'maker:provider:list' || request?.channel === 'maker:get-capabilities') {
          throw new Error(refusal);
        }
      }
      throw new Error('unexpected invoke');
    });
    vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke } } });

    setControlledLocationsAuthority(getDataOwnerGeneration(), host, new Set(['share:a']));
    const providerEvents: providers.DeviceProvidersEvent[] = [];
    const capabilityEvents: capabilities.DeviceCapabilitiesEvent[] = [];
    const offProviders = providers.subscribeDeviceProviders(route, (event) => { providerEvents.push(event); });
    const offCapabilities = capabilities.subscribeDeviceCapabilities(route, 'codex', (event) => { capabilityEvents.push(event); });
    try {
      await Promise.all([
        providers.prefetchDeviceProviders(route),
        capabilities.prefetchDeviceCapabilities(route, ['codex']),
      ]);
      expect(providerEvents.at(-1)).toMatchObject({ status: 'error', error: expect.stringContaining('REMOTE_AGENT_SHARE_PAUSED') });
      expect(capabilityEvents.at(-1)).toMatchObject({ status: 'error', error: expect.stringContaining('REMOTE_AGENT_SHARE_PAUSED') });

      refreshDiscoveredCatalogRoutes(host);

      expect(providerEvents.at(-1)).toMatchObject({ status: 'error', error: expect.stringContaining('REMOTE_AGENT_SHARE_PAUSED') });
      expect(capabilityEvents.at(-1)).toMatchObject({ status: 'error', error: expect.stringContaining('REMOTE_AGENT_SHARE_PAUSED') });
    } finally {
      offProviders();
      offCapabilities();
    }
  });
});
