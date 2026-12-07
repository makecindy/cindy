/**
 * useDeviceModelMeta —— 模型选择列表元信息的 React 接线(单价表 + 网关 key presence)。
 *
 * 缓存 / 去重 / 代际驱逐核心在 `./deviceModelMetaCache`(纯逻辑、node 可测)。两个 hook 都
 * 优雅降级:旧被控端不识别通道 / 拉取失败 → 单价 null(隐藏价格)、key 状态 'unknown'
 * (折扣版不置灰),与桌面「无价不显示」「宁可放行不误伤」的口径一致,不出 loading 态
 * (数据未到时界面不变化,符合设计规范 7)。
 */
import { useEffect, useState } from 'react';

import { useDeviceLink } from './DeviceLinkContext';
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

/** 被控端视角的模型单价表;null = 还没拿到 / 拉不到(消费方隐藏价格)。enabled=false 时不发 RPC(命中缓存仍返回缓存)。 */
export function useDeviceModelPricing(deviceId?: string, enabled = true): MobileModelPricingMap | null {
  const maker = useMobileMakerTransport(deviceId ?? '');
  const { status, connectionEpoch } = useDeviceLink(deviceId);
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

/** 被控端网关 API key presence;'unknown' = 还没拿到 / 拉不到(消费方不置灰折扣版)。enabled=false 时不发 RPC(命中缓存仍返回缓存)。 */
export function useDeviceApiKeyStatus(deviceId?: string, enabled = true): DeviceApiKeyStatus {
  const maker = useMobileMakerTransport(deviceId ?? '');
  const { status: linkStatus, connectionEpoch } = useDeviceLink(deviceId);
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
