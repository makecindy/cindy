import { useEffect, useState } from 'react';

import { useDeviceLinkPeerConnection } from './deviceLinkStateStore';
import type { MobileModelPricingMap } from './mobileMakerTransport';
import {
  fetchDeviceApiKeyStatus,
  fetchDeviceModelPricing,
  getCachedDeviceApiKeyStatus,
  getCachedDeviceModelPricing,
  subscribeDeviceApiKeyStatus,
  subscribeDeviceModelPricing,
  type DeviceApiKeyStatus,
} from './deviceModelMetaCache';
import { revokedDevicesStore, useRevokedDevices } from './revokedDevicesStore';
import { useMobileMakerTransport } from './useMobileMakerTransport';

export type { DeviceApiKeyStatus } from './deviceModelMetaCache';

export function useDeviceModelPricing(deviceId?: string, enabled = true): MobileModelPricingMap | null {
  const maker = useMobileMakerTransport(deviceId ?? '');
  const { status, connectionEpoch } = useDeviceLinkPeerConnection(deviceId);
  const revokedDevices = useRevokedDevices();
  const revoked = !!deviceId && revokedDevices.has(deviceId);
  const [evictRevision, setEvictRevision] = useState(0);
  const [pricing, setPricing] = useState<MobileModelPricingMap | null>(
    deviceId && !revoked ? getCachedDeviceModelPricing(deviceId) ?? null : null,
  );

  useEffect(() => {
    if (!deviceId) return;
    return subscribeDeviceModelPricing(deviceId, (reason) => {
      setPricing(getCachedDeviceModelPricing(deviceId) ?? null);
      if (reason === 'evict' && !revokedDevicesStore.has(deviceId)) {
        setEvictRevision((rev) => rev + 1);
      }
    });
  }, [deviceId]);

  useEffect(() => {
    if (!deviceId || revoked) {
      setPricing(null);
      return;
    }
    const cached = getCachedDeviceModelPricing(deviceId);
    if (cached !== undefined) {
      setPricing(cached);
      return;
    }
    setPricing(null);
    if (!enabled || status !== 'online') return;
    let cancelled = false;
    void fetchDeviceModelPricing(deviceId, () => maker.getModelPricing()).then((res) => {
      if (!cancelled && res !== undefined) setPricing(res);
    });
    return () => {
      cancelled = true;
    };
  }, [deviceId, enabled, maker, status, connectionEpoch, evictRevision, revoked]);

  return pricing;
}

export function useDeviceApiKeyStatus(deviceId?: string, enabled = true): DeviceApiKeyStatus {
  const maker = useMobileMakerTransport(deviceId ?? '');
  const { status: linkStatus, connectionEpoch } = useDeviceLinkPeerConnection(deviceId);
  const revokedDevices = useRevokedDevices();
  const revoked = !!deviceId && revokedDevices.has(deviceId);
  const [evictRevision, setEvictRevision] = useState(0);
  const [status, setStatus] = useState<DeviceApiKeyStatus>(
    deviceId && !revoked ? getCachedDeviceApiKeyStatus(deviceId) ?? 'unknown' : 'unknown',
  );

  useEffect(() => {
    if (!deviceId) return;
    return subscribeDeviceApiKeyStatus(deviceId, (reason) => {
      setStatus(getCachedDeviceApiKeyStatus(deviceId) ?? 'unknown');
      if (reason === 'evict' && !revokedDevicesStore.has(deviceId)) {
        setEvictRevision((rev) => rev + 1);
      }
    });
  }, [deviceId]);

  useEffect(() => {
    if (!deviceId || revoked) {
      setStatus('unknown');
      return;
    }
    const cached = getCachedDeviceApiKeyStatus(deviceId);
    if (cached !== undefined) {
      setStatus(cached);
      return;
    }
    setStatus('unknown');
    if (!enabled || linkStatus !== 'online') return;
    let cancelled = false;
    void fetchDeviceApiKeyStatus(deviceId, () => maker.getApiKeyPresent()).then((res) => {
      if (!cancelled && res !== undefined) setStatus(res);
    });
    return () => {
      cancelled = true;
    };
  }, [deviceId, enabled, maker, linkStatus, connectionEpoch, evictRevision, revoked]);

  return status;
}
