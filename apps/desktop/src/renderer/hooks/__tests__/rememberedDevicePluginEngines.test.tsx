// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  hasRemotePluginEngineSubscribers,
  prefetchRemotePluginEngines,
  useDevicesPluginEngines,
  useRememberedDevicePluginEngines,
} from '../usePluginEngines';

const engine = {
  key: 'agy-plugin:agy',
  providerId: 'acp-plugin:agy-plugin:agy',
  ghostId: 'agy-plugin',
  harnessId: 'agy',
  name: 'Synthetic agent',
  availability: { state: 'available' },
  models: [{ id: 'gemini-saved', displayName: 'Saved' }],
  permissionModes: [],
  defaultPermissionMode: 'default',
  remoteUse: { supported: true, enabled: true },
};

const reconnect = async (deviceId: string) => {
  if (hasRemotePluginEngineSubscribers(deviceId)) await prefetchRemotePluginEngines(deviceId);
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('useRememberedDevicePluginEngines', () => {
  it('rereads the remembered computer after it reconnects without opening the picker', async () => {
    const remembered = 'remembered-offline';
    const candidate = 'candidate-offline';
    let online = false;
    const invoke = vi.fn(async (_deviceId: string) => {
      if (!online) throw new Error('DEVICE_OFFLINE');
      return [engine];
    });
    vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
    const page = renderHook(({ deviceId }: { deviceId: string | undefined }) => {
      useRememberedDevicePluginEngines(deviceId);
      return useDevicesPluginEngines([remembered, candidate]);
    }, { initialProps: { deviceId: remembered as string | undefined } });
    await act(async () => { await Promise.resolve(); });
    expect(page.result.current.catalogues.get(remembered)).toBeNull();
    expect(page.result.current.settled.get(remembered)).toBe(true);

    online = true;
    await act(async () => { await Promise.all([reconnect(remembered), reconnect(candidate)]); });
    expect(page.result.current.catalogues.get(remembered)).toMatchObject([{ providerId: engine.providerId }]);
    expect(page.result.current.catalogues.get(candidate)).toBeNull();
    expect(invoke.mock.calls.some(([deviceId]) => deviceId === candidate)).toBe(false);

    page.rerender({ deviceId: undefined });
    expect(hasRemotePluginEngineSubscribers(remembered)).toBe(false);
  });
});
