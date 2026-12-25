// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __testing as dataOwnerTesting, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useAgentCapabilities } from '@/hooks/useAgentCapabilities';
import { useDeviceProviders } from '@/hooks/useDeviceProviders';
import { useDevicesProviders } from '@/hooks/useDevicesProviders';
import { useDevicesPluginEngines } from '@/hooks/usePluginEngines';
import {
  invalidateRemoteCatalogSnapshots,
  refreshRemoteCatalogSnapshot,
} from '@/lib/remoteCatalogSnapshot';
import { usePluginDeviceDirectory } from '@/features/plugin/PluginDevicePicker';

const mockState = vi.hoisted(() => ({
  devices: [
    {
      deviceId: 'peer-1',
      name: 'Studio Mac',
      isSelf: false,
      online: true,
      controlEnabled: true,
      remoteControlEnabled: true,
      platform: 'darwin',
    },
  ],
}));

vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  useDeviceLinkDeviceList: () => mockState.devices,
}));

beforeEach(() => {
  setDataOwnerGeneration('owner-ux', 1);
  invalidateRemoteCatalogSnapshots();
});

afterEach(() => {
  cleanup();
  invalidateRemoteCatalogSnapshots();
  dataOwnerTesting.reset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Desktop UX deadlock recovery', () => {
  it('settles mounted provider and capability hooks out of loading on retireOnly eviction and owner invalidation', async () => {
    const invoke = vi.fn(async (_device: string, channel: string) => (
      channel === 'maker:provider:list'
        ? { providers: [{ id: 'openai', name: 'OpenAI', agents: ['codex'], connected: true, models: { codex: [] }, routing: { codex: {} } }] }
        : { availableModels: [], hasFastMode: true, effortLevels: [], permissionModes: [] }
    ));
    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      electronAPI: { deviceLink: { invoke } },
    });

    const singleProviders = renderHook(() => useDeviceProviders('dev-retire'));
    const multiProviders = renderHook(() => useDevicesProviders(['dev-retire'], { retainDisplaySnapshot: true }));
    const caps = renderHook(() => useAgentCapabilities('codex', 'dev-retire'));

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(singleProviders.result.current.loading).toBe(false);
    expect(singleProviders.result.current.providers).toHaveLength(1);
    expect(multiProviders.result.current.get('dev-retire')?.loading).toBe(false);
    expect(multiProviders.result.current.get('dev-retire')?.providers).toHaveLength(1);
    expect(caps.result.current.loading).toBe(false);
    expect(caps.result.current.capabilities?.hasFastMode).toBe(true);

    await act(async () => {
      await refreshRemoteCatalogSnapshot(
        'dev-retire',
        { providerContinuity: { stale: true, remainingMs: 0 } },
        { retireOnly: true },
      );
    });
    expect(singleProviders.result.current.loading).toBe(false);
    expect(singleProviders.result.current.providers).toEqual([]);
    expect(singleProviders.result.current.error).toBeTruthy();
    expect(multiProviders.result.current.get('dev-retire')?.loading).toBe(false);
    expect(multiProviders.result.current.get('dev-retire')?.providers).toEqual([]);
    expect(multiProviders.result.current.get('dev-retire')?.error).toBeTruthy();
    expect(caps.result.current.loading).toBe(false);
    expect(caps.result.current.capabilities).toBeNull();
    expect(caps.result.current.error).toBeTruthy();

    await act(async () => {
      invalidateRemoteCatalogSnapshots();
    });
    expect(singleProviders.result.current.loading).toBe(false);
    expect(multiProviders.result.current.get('dev-retire')?.loading).toBe(false);
    expect(caps.result.current.loading).toBe(false);
  });

  it('clears pickerReadAt throttle after a failed remote plugin engine read so immediate retry executes', async () => {
    const invoke = vi.fn()
      .mockRejectedValueOnce(new Error('[DEVICE_LINK_TIMEOUT] timed out'))
      .mockResolvedValueOnce([
        {
          key: 'demo:eng',
          providerId: 'acp-plugin:demo:eng',
          ghostId: 'demo',
          harnessId: 'eng',
          name: 'Demo Engine',
          availability: { state: 'available' },
          models: [{ id: 'm1', displayName: 'M1', efforts: ['high'] }],
          permissionModes: [],
          defaultPermissionMode: 'default',
        },
      ]);
    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      electronAPI: {
        deviceLink: {
          invoke,
          getState: vi.fn(async () => ({ linkStatus: 'online', directDataDeviceIds: [] })),
          onStatusChanged: vi.fn(() => () => {}),
          onPresenceChanged: vi.fn(() => () => {}),
          onPeerLinkReset: vi.fn(() => () => {}),
          onPeerLinkReopened: vi.fn(() => () => {}),
        },
      },
    });

    const hook = renderHook(() => useDevicesPluginEngines(['dev-engine'], false));
    await act(async () => {
      hook.result.current.read('dev-engine');
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(hook.result.current.catalogues.get('dev-engine')).toBeNull();

    await act(async () => {
      hook.result.current.read('dev-engine');
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(hook.result.current.catalogues.get('dev-engine')).toHaveLength(1);
  });

  it('recovers usePluginDeviceDirectory after initial getState failure and honors directDataDeviceIds', async () => {
    vi.useFakeTimers();
    const getState = vi.fn()
      .mockRejectedValueOnce(new Error('IPC not ready'))
      .mockResolvedValueOnce({ linkStatus: 'connecting', directDataDeviceIds: ['peer-1'] });
    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      electronAPI: {
        deviceLink: {
          getState,
          onStatusChanged: vi.fn(() => () => {}),
        },
      },
    });

    const hook = renderHook(() => usePluginDeviceDirectory({ deviceId: 'peer-1', name: 'Studio Mac' }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(getState).toHaveBeenCalledTimes(1);
    expect(hook.result.current.online).toBe(false);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
      await Promise.resolve();
    });
    expect(getState).toHaveBeenCalledTimes(2);
    expect(hook.result.current.online).toBe(true);
  });
});
