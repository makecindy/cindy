/**
 * deviceModelMetaCache 单测:命中 / inflight 去重 / 失败降级(不缓存、不抛)/ 空表收敛 null /
 * evict 代际作废 / clearAll。纯逻辑,node env。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { __testing as authOwnerTesting, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import {
  clearAllDeviceModelMeta,
  evictDeviceModelMeta,
  fetchDeviceApiKeyStatus,
  fetchDeviceModelPricing,
  getCachedDeviceApiKeyStatus,
  getCachedDeviceModelPricing,
  subscribeDeviceApiKeyStatus,
  subscribeDeviceModelPricing,
} from '@/device-link/deviceModelMetaCache';
import { setActiveSelfHostedRelay } from '@/device-link/selfHostedRelayRouting';

const PRICING = { 'gpt-5.5': { inputUsdPerMtok: 3, outputUsdPerMtok: 15 } };

describe('deviceModelMetaCache', () => {
  beforeEach(() => {
    authOwnerTesting.reset();
    setActiveSelfHostedRelay(null);
    clearAllDeviceModelMeta();
  });

  afterEach(() => {
    setActiveSelfHostedRelay(null);
    authOwnerTesting.reset();
    clearAllDeviceModelMeta();
  });

  it('单价表:命中缓存不再 fetch;空表 / 非法形状收敛为 null', async () => {
    const fetcher = vi.fn().mockResolvedValue(PRICING);
    await expect(fetchDeviceModelPricing('devA', fetcher)).resolves.toEqual(PRICING);
    await expect(fetchDeviceModelPricing('devA', fetcher)).resolves.toEqual(PRICING);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(getCachedDeviceModelPricing('devA')).toEqual(PRICING);

    await expect(fetchDeviceModelPricing('devB', vi.fn().mockResolvedValue({}))).resolves.toBeNull();
    expect(getCachedDeviceModelPricing('devB')).toBeNull(); // 空表也缓存(合法结果,无价可示)
  });

  it('key presence:present/absent 映射;失败 → undefined 且不缓存(下次重试)', async () => {
    await expect(
      fetchDeviceApiKeyStatus('devA', vi.fn().mockResolvedValue({ present: true })),
    ).resolves.toBe('present');
    expect(getCachedDeviceApiKeyStatus('devA')).toBe('present');

    const failing = vi.fn().mockRejectedValue(new Error('CHANNEL_NOT_ALLOWED'));
    await expect(fetchDeviceApiKeyStatus('devB', failing)).resolves.toBeUndefined();
    expect(getCachedDeviceApiKeyStatus('devB')).toBeUndefined();
    // 失败未缓存 → 再次调用会重试。
    await expect(
      fetchDeviceApiKeyStatus('devB', vi.fn().mockResolvedValue({ present: false })),
    ).resolves.toBe('absent');
  });

  it('inflight 去重:并发两次只 fetch 一次', async () => {
    let release: (v: { present: boolean }) => void = () => undefined;
    const fetcher = vi.fn(() => new Promise<{ present: boolean }>((r) => { release = r; }));
    const p1 = fetchDeviceApiKeyStatus('devA', fetcher);
    const p2 = fetchDeviceApiKeyStatus('devA', fetcher);
    release({ present: true });
    await expect(p1).resolves.toBe('present');
    await expect(p2).resolves.toBe('present');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('evict:代际作废在途 fetch 的回写且返回 undefined 避免污染 UI', async () => {
    let release: (v: typeof PRICING) => void = () => undefined;
    const fetcher = vi.fn(() => new Promise<typeof PRICING>((r) => { release = r; }));
    const p = fetchDeviceModelPricing('devA', fetcher);
    evictDeviceModelMeta('devA');
    release(PRICING);
    await expect(p).resolves.toBeUndefined();
    expect(getCachedDeviceModelPricing('devA')).toBeUndefined();
  });

  it('clearAll:清空全部设备并作废在途;切号与切自建中转自动清理并通知订阅者', async () => {
    const pricingEvents = vi.fn();
    const keyEvents = vi.fn();
    const offPricing = subscribeDeviceModelPricing('devB', pricingEvents);
    const offKey = subscribeDeviceApiKeyStatus('devA', keyEvents);
    try {
      setMobileAuthOwner('account-a', 'global');
      await fetchDeviceApiKeyStatus('devA', vi.fn().mockResolvedValue({ present: true }));
      await fetchDeviceModelPricing('devB', vi.fn().mockResolvedValue(PRICING));
      expect(pricingEvents).toHaveBeenCalledWith('update');
      expect(keyEvents).toHaveBeenCalledWith('update');

      pricingEvents.mockClear();
      keyEvents.mockClear();
      clearAllDeviceModelMeta();
      expect(getCachedDeviceApiKeyStatus('devA')).toBeUndefined();
      expect(getCachedDeviceModelPricing('devB')).toBeUndefined();
      expect(pricingEvents).toHaveBeenCalledWith('clear');
      expect(keyEvents).toHaveBeenCalledWith('clear');

      await fetchDeviceModelPricing('devB', vi.fn().mockResolvedValue(PRICING));
      pricingEvents.mockClear();
      setMobileAuthOwner('account-b', 'global');
      expect(getCachedDeviceModelPricing('devB')).toBeUndefined();
      expect(pricingEvents).toHaveBeenCalledWith('clear');

      await fetchDeviceApiKeyStatus('devA', vi.fn().mockResolvedValue({ present: true }));
      keyEvents.mockClear();
      setActiveSelfHostedRelay({
        relayId: 'r1',
        name: 'Custom',
        baseUrl: 'https://relay.example.test',
        credential: 'cred',
        signing: null,
      });
      expect(getCachedDeviceApiKeyStatus('devA')).toBeUndefined();
      expect(keyEvents).toHaveBeenCalledWith('clear');
    } finally {
      offPricing();
      offKey();
    }
  });
});
