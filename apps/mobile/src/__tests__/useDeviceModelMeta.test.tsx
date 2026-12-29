// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  statusByDevice: new Map<string, string>(),
  epochByDevice: new Map<string, number>(),
  defaultStatus: 'online',
  defaultEpoch: 1,
  lastDeviceId: undefined as string | undefined,
  getModelPricing: vi.fn(),
  getApiKeyPresent: vi.fn(),
}));

vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: (deviceId?: string) => {
    h.lastDeviceId = deviceId;
    return {
      status: (deviceId && h.statusByDevice.get(deviceId)) || h.defaultStatus,
      connectionEpoch: (deviceId && h.epochByDevice.get(deviceId)) ?? h.defaultEpoch,
    };
  },
}));

const mockMaker = vi.hoisted(() => ({
  getModelPricing: (...args: unknown[]) => h.getModelPricing(...args),
  getApiKeyPresent: (...args: unknown[]) => h.getApiKeyPresent(...args),
}));

vi.mock('@/device-link/useMobileMakerTransport', () => ({
  useMobileMakerTransport: () => mockMaker,
}));

import { __testing as authOwnerTesting, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import {
  clearAllDeviceModelMeta,
  evictDeviceModelMeta,
} from '@/device-link/deviceModelMetaCache';
import { revokedDevicesStore } from '@/device-link/revokedDevicesStore';
import { setActiveSelfHostedRelay } from '@/device-link/selfHostedRelayRouting';
import { useDeviceApiKeyStatus, useDeviceModelPricing } from '@/device-link/useDeviceModelMeta';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root;
let pricing: ReturnType<typeof useDeviceModelPricing>;
let apiKeyStatus: ReturnType<typeof useDeviceApiKeyStatus>;

function Probe({ deviceId }: { deviceId?: string }) {
  pricing = useDeviceModelPricing(deviceId);
  apiKeyStatus = useDeviceApiKeyStatus(deviceId);
  return null;
}

const PRICING = { 'gpt-5': { inputUsdPerMtok: 2, outputUsdPerMtok: 10 } };

describe('useDeviceModelMeta', () => {
  beforeEach(() => {
    authOwnerTesting.reset();
    revokedDevicesStore.clearAll();
    setActiveSelfHostedRelay(null);
    clearAllDeviceModelMeta();
    h.statusByDevice.clear();
    h.epochByDevice.clear();
    h.defaultStatus = 'online';
    h.defaultEpoch = 1;
    h.lastDeviceId = undefined;
    h.getModelPricing.mockReset().mockResolvedValue(PRICING);
    h.getApiKeyPresent.mockReset().mockResolvedValue({ present: true });
    root = createRoot(document.createElement('div'));
  });

  afterEach(() => {
    act(() => root.unmount());
    clearAllDeviceModelMeta();
    revokedDevicesStore.clearAll();
    setActiveSelfHostedRelay(null);
    authOwnerTesting.reset();
  });

  it('recovers after initial failure when target device reconnects (status / connectionEpoch)', async () => {
    h.statusByDevice.set('devA', 'offline');
    await act(async () => {
      root.render(createElement(Probe, { deviceId: 'devA' }));
    });
    expect(h.lastDeviceId).toBe('devA');
    expect(pricing).toBeNull();
    expect(apiKeyStatus).toBe('unknown');
    expect(h.getModelPricing).not.toHaveBeenCalled();

    h.statusByDevice.set('devA', 'online');
    h.getModelPricing.mockRejectedValueOnce(new Error('timeout'));
    h.getApiKeyPresent.mockRejectedValueOnce(new Error('timeout'));
    await act(async () => {
      root.render(createElement(Probe, { deviceId: 'devA' }));
    });
    expect(pricing).toBeNull();
    expect(apiKeyStatus).toBe('unknown');
    expect(h.getModelPricing).toHaveBeenCalledTimes(1);

    h.epochByDevice.set('devA', 2);
    await act(async () => {
      root.render(createElement(Probe, { deviceId: 'devA' }));
    });
    expect(pricing).toEqual(PRICING);
    expect(apiKeyStatus).toBe('present');
    expect(h.getModelPricing).toHaveBeenCalledTimes(2);
  });

  it('clears mounted state on account/relay switch without firing extra RPC on old maker, and re-fetches on evict', async () => {
    setMobileAuthOwner('user-1', 'global');
    await act(async () => {
      root.render(createElement(Probe, { deviceId: 'devA' }));
    });
    expect(pricing).toEqual(PRICING);
    expect(apiKeyStatus).toBe('present');
    expect(h.getModelPricing).toHaveBeenCalledTimes(1);

    await act(async () => {
      setMobileAuthOwner('user-2', 'global');
    });
    expect(pricing).toBeNull();
    expect(apiKeyStatus).toBe('unknown');
    expect(h.getModelPricing).toHaveBeenCalledTimes(1);

    h.epochByDevice.set('devA', 2);
    await act(async () => {
      root.render(createElement(Probe, { deviceId: 'devA' }));
    });
    expect(pricing).toEqual(PRICING);
    expect(h.getModelPricing).toHaveBeenCalledTimes(2);

    h.getModelPricing.mockResolvedValueOnce({ 'claude-4': { inputUsdPerMtok: 3, outputUsdPerMtok: 15 } });
    await act(async () => {
      evictDeviceModelMeta('devA');
    });
    expect(pricing).toEqual({ 'claude-4': { inputUsdPerMtok: 3, outputUsdPerMtok: 15 } });
    expect(h.getModelPricing).toHaveBeenCalledTimes(3);
  });

  it('keeps only the price display through an outage and a failed reconnect, then accepts a fresh quote', async () => {
    const render = () => root.render(createElement(Probe, { deviceId: 'devA' }));
    await act(async () => { render(); });
    h.statusByDevice.set('devA', 'offline');
    await act(async () => {
      evictDeviceModelMeta('devA', { retainPricing: true });
      render();
    });
    expect(pricing).toEqual(PRICING);
    expect(apiKeyStatus).toBe('unknown');
    expect(h.getModelPricing).toHaveBeenCalledTimes(1);

    h.statusByDevice.set('devA', 'online');
    h.getModelPricing.mockRejectedValueOnce(new Error('timeout'));
    await act(async () => { render(); });
    expect(pricing).toEqual(PRICING);
    expect(h.getModelPricing).toHaveBeenCalledTimes(2);

    h.epochByDevice.set('devA', 2);
    h.getModelPricing.mockResolvedValueOnce({});
    await act(async () => { render(); });
    expect(pricing).toBeNull();
    expect(h.getModelPricing).toHaveBeenCalledTimes(3);
  });

  it('does not refetch on eviction when device access is revoked while relay stays online, and recovers on re-grant', async () => {
    h.statusByDevice.set('devA', 'online');
    await act(async () => {
      root.render(createElement(Probe, { deviceId: 'devA' }));
    });
    expect(pricing).toEqual(PRICING);
    expect(apiKeyStatus).toBe('present');
    expect(h.getModelPricing).toHaveBeenCalledTimes(1);
    expect(h.getApiKeyPresent).toHaveBeenCalledTimes(1);

    await act(async () => {
      revokedDevicesStore.markRevoked('devA');
      evictDeviceModelMeta('devA');
    });
    expect(pricing).toBeNull();
    expect(apiKeyStatus).toBe('unknown');
    expect(h.getModelPricing).toHaveBeenCalledTimes(1);
    expect(h.getApiKeyPresent).toHaveBeenCalledTimes(1);

    await act(async () => {
      evictDeviceModelMeta('devA');
    });
    expect(h.getModelPricing).toHaveBeenCalledTimes(1);
    expect(h.getApiKeyPresent).toHaveBeenCalledTimes(1);

    await act(async () => {
      revokedDevicesStore.clearRevoked('devA');
    });
    expect(pricing).toEqual(PRICING);
    expect(apiKeyStatus).toBe('present');
    expect(h.getModelPricing).toHaveBeenCalledTimes(2);
    expect(h.getApiKeyPresent).toHaveBeenCalledTimes(2);
  });
});
