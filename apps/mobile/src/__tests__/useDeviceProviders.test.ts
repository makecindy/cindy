import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { PROVIDER_METADATA_TRUST_MS } from '@cindy/device-link';
import * as mod from '@/device-link/deviceProvidersCache';

import type { ProviderView } from '@cindy/model-providers/registry';

const readTextLf = (path: string, encoding: BufferEncoding): string =>
  readFileSync(path, encoding).toString().replace(/\r\n/g, '\n');

beforeEach(() => {
  mod.clearAllDeviceProviders();
});
afterEach(() => { mod.clearAllDeviceProviders(); vi.useRealTimers(); });

it('keeps the host deadline across ordinary/fresh cache reads and retires the mounted payload at expiry', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  const fetcher = vi.fn(async () => ({ ...result('host'), providerContinuity: { stale: true, remainingMs: 1000 } }));
  await mod.fetchDeviceProviders('host', fetcher);
  const generation = mod.getDeviceProvidersGen('host');
  await vi.advanceTimersByTimeAsync(500);
  await mod.fetchDeviceProviders('host', fetcher);
  expect(fetcher).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(501);
  expect(mod.getCachedDeviceProviders('host')).toBeUndefined();
  expect(mod.getDeviceProvidersGen('host')).toBe(generation + 1);
  await expect(mod.fetchDeviceProvidersFresh('host', async () => ({ ...result('host'),
    providerContinuity: { stale: true, remainingMs: 0 } }))).rejects.toThrow('snapshot expired');
  expect(mod.getCachedDeviceProviders('host')).toBeUndefined();
  await mod.fetchDeviceProviders('host', fetcher);
  await expect(mod.fetchDeviceProvidersFresh('host', async () => ({ ...result('host'),
    providerContinuity: { stale: true, remainingMs: 0 } }))).rejects.toThrow('snapshot expired');
  expect(mod.getCachedDeviceProviders('host')).toBeUndefined();
});

it('keeps an unstamped legacy host catalog on its original view lifecycle', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  const fetcher = vi.fn(async () => result('host'));
  await mod.fetchDeviceProviders('host', fetcher);
  await vi.advanceTimersByTimeAsync(PROVIDER_METADATA_TRUST_MS + 1);
  expect(mod.getCachedDeviceProviders('host')?.providers ?? []).toHaveLength(1);
});

it('defers a getter-discovered expiry notification until after the synchronous read', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  const fetcher = vi.fn(async () => ({ ...result('host'),
    providerContinuity: { stale: true, remainingMs: 1000 } }));
  await mod.fetchDeviceProviders('host', fetcher);
  const events = vi.fn();
  const off = mod.subscribeDeviceProvidersGen('host', events);
  try {
    vi.setSystemTime(Date.now() + 1001);
    expect(mod.getCachedDeviceProviders('host')).toBeUndefined();
    expect(events).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(events).toHaveBeenCalledTimes(1);
    expect(events).toHaveBeenCalledWith('evict');
  } finally {
    off();
  }
});

it('does not deliver a deferred expiry to a new owner after clearAll', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  const fetcher = vi.fn(async () => ({ ...result('host'),
    providerContinuity: { stale: true, remainingMs: 1000 } }));
  await mod.fetchDeviceProviders('host', fetcher);
  vi.setSystemTime(Date.now() + 1001);
  expect(mod.getCachedDeviceProviders('host')).toBeUndefined();
  mod.clearAllDeviceProviders();
  const events = vi.fn();
  const off = mod.subscribeDeviceProvidersGen('host', events);
  try {
    await Promise.resolve();
    expect(events).not.toHaveBeenCalled();
  } finally {
    off();
  }
});

it('deducts a slow upstream read once and never extends a short budget', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  const fetcher = vi.fn(async () => {
    await new Promise((resolve) => setTimeout(resolve, 400));
    return { ...result('host'), providerContinuity: { stale: false, remainingMs: 1000 } };
  });
  const pending = mod.fetchDeviceProviders('host', fetcher);
  await vi.advanceTimersByTimeAsync(400);
  await pending;
  await vi.advanceTimersByTimeAsync(599);
  expect(mod.getCachedDeviceProviders('host')?.providers ?? []).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(2);
  expect(mod.getCachedDeviceProviders('host')).toBeUndefined();
});

type Providers = { providers: ProviderView[] };
const result = (deviceId: string): Providers =>
  ({ providers: [{ id: `${deviceId}-xd` } as ProviderView] });

describe('useDeviceProviders deviceId-aware cache', () => {
  it.each(['CHANNEL_NOT_ALLOWED', 'ACCESS_REVOKED', 'SHARE_PAUSED', 'PRECONDITION_FAILED'])('%s retires only that device cache without publishing an empty success', async code => {
    await mod.fetchDeviceProviders('dev-1', async () => result('dev-1'));
    await mod.fetchDeviceProviders('dev-2', async () => result('dev-2'));
    const otherGen = mod.getDeviceProvidersGen('dev-2');
    const readyListener = vi.fn();
    mod.subscribeDeviceProviders('dev-1', readyListener);
    await expect(mod.fetchDeviceProvidersFresh('dev-1', async () => {
      throw new Error(`[${code}] unavailable`);
    })).rejects.toThrow(code);
    expect(mod.getCachedDeviceProviders('dev-1')).toBeUndefined();
    expect(readyListener).not.toHaveBeenCalled();
    expect(mod.getCachedDeviceProviders('dev-2')).toEqual(result('dev-2'));
    expect(mod.getDeviceProvidersGen('dev-2')).toBe(otherGen);
  });

  it('keeps the bounded cache for a transient fresh failure and replaces it on the next success', async () => {
    await mod.fetchDeviceProviders('dev-1', async () => result('dev-1-old'));
    await expect(mod.fetchDeviceProvidersFresh('dev-1', async () => {
      throw new Error('[DEVICE_LINK_TIMEOUT] no invoke-result');
    })).rejects.toThrow('DEVICE_LINK_TIMEOUT');
    expect(mod.getCachedDeviceProviders('dev-1')).toEqual(result('dev-1-old'));
    await mod.fetchDeviceProvidersFresh('dev-1', async () => result('dev-1-new'));
    expect(mod.getCachedDeviceProviders('dev-1')).toEqual(result('dev-1-new'));
  });

  it('首次 fetch 调用注入的 fetcher', async () => {
    const fetcher = vi.fn(async () => result('dev-1'));
    const providers = await mod.fetchDeviceProviders('dev-1', fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(providers).toEqual({ providers: [{ id: 'dev-1-xd' }] });
  });

  it('被控端回传 modelVisibilityOverrides 时原样入缓存(手机据此过滤模型列表)', async () => {
    const overrides = { 'codex:xd:gpt-5.4': false };
    const fetcher = vi.fn(async () => ({ ...result('dev-1'), modelVisibilityOverrides: overrides }));
    const payload = await mod.fetchDeviceProviders('dev-1', fetcher);
    expect(payload.modelVisibilityOverrides).toEqual(overrides);
    expect(mod.getCachedDeviceProviders('dev-1')?.modelVisibilityOverrides).toEqual(overrides);
  });

  it('缓存命中:同设备二次 fetch 不再发请求', async () => {
    const fetcher = vi.fn(async () => result('dev-1'));
    await mod.fetchDeviceProviders('dev-1', fetcher);
    await mod.fetchDeviceProviders('dev-1', fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('fetchDeviceProvidersFresh:缓存命中也执行 fetcher 访问工作站,成功后回写缓存(codex P2)', async () => {
    const fetcher = vi.fn(async () => result('dev-1-new'));
    await mod.fetchDeviceProviders('dev-1', vi.fn(async () => result('dev-1-old')));
    expect(mod.getCachedDeviceProviders('dev-1')).toEqual({ providers: [{ id: 'dev-1-old-xd' }] });
    const fresh = await mod.fetchDeviceProvidersFresh('dev-1', fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fresh).toEqual({ providers: [{ id: 'dev-1-new-xd' }] });
    expect(mod.getCachedDeviceProviders('dev-1')).toEqual({ providers: [{ id: 'dev-1-new-xd' }] });
  });

  it('fetchDeviceProvidersFresh 失败:不覆盖缓存,抛错由调用方回退', async () => {
    await mod.fetchDeviceProviders('dev-1', vi.fn(async () => result('dev-1-old')));
    await expect(mod.fetchDeviceProvidersFresh('dev-1', () => Promise.reject(new Error('down'))))
      .rejects.toThrow('down');
    expect(mod.getCachedDeviceProviders('dev-1')).toEqual({ providers: [{ id: 'dev-1-old-xd' }] });
  });

  it('fresh failure invalidates the pending read and reports the error without retrying other failures', async () => {
    let release!: (v: Providers) => void;
    const ordinary = mod.fetchDeviceProviders('dev-1', () => new Promise<Providers>((r) => { release = r; }));
    const error = new Error('transient down');
    const listener = vi.fn();
    mod.subscribeDeviceProvidersError('dev-1', listener);
    const freshFetcher = vi.fn().mockRejectedValue(error);
    await expect(mod.fetchDeviceProvidersFresh('dev-1', freshFetcher)).rejects.toThrow('transient down');
    expect(freshFetcher).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(error);
    release(result('obsolete'));
    await ordinary;
    expect(mod.getCachedDeviceProviders('dev-1')).toBeUndefined();
    await mod.fetchDeviceProviders('dev-1', async () => result('recovered'));
    expect(mod.getCachedDeviceProviders('dev-1')).toEqual(result('recovered'));
  });

  it('fetchDeviceProvidersFresh 无普通在途时不推进代际:守卫 genAt 校验可直接采信(codex P2)', async () => {
    const genBefore = mod.getDeviceProvidersGen('dev-1');
    const fetcher = vi.fn(async () => result('dev-1'));
    await mod.fetchDeviceProvidersFresh('dev-1', fetcher);
    expect(mod.getDeviceProvidersGen('dev-1')).toBe(genBefore);
  });

  it('fetchDeviceProvidersFresh 有普通在途时推进代际:旧普通请求后返回不回写覆盖 fresh(greptile P1)', async () => {
    const ordinaryResolvers: Array<(v: Providers) => void> = [];
    const ordinary = vi.fn(() => new Promise<Providers>((r) => ordinaryResolvers.push(r)));
    const ordinaryP = mod.fetchDeviceProviders('dev-1', ordinary);
    const freshResolvers: Array<(v: Providers) => void> = [];
    const freshFetcher = vi.fn(() => new Promise<Providers>((r) => freshResolvers.push(r)));
    const freshP = mod.fetchDeviceProvidersFresh('dev-1', freshFetcher);
    expect(freshFetcher).toHaveBeenCalledTimes(1);
    freshResolvers.forEach((r) => r(result('dev-1-fresh')));
    await freshP;
    expect(mod.getCachedDeviceProviders('dev-1')).toEqual({ providers: [{ id: 'dev-1-fresh-xd' }] });
    ordinaryResolvers.forEach((r) => r(result('dev-1-stale')));
    await ordinaryP;
    expect(mod.getCachedDeviceProviders('dev-1')).toEqual({ providers: [{ id: 'dev-1-fresh-xd' }] });
  });

  it('foreground fetchDeviceProvidersFresh does not join a pending background fresh read and rejects stale late writes', async () => {
    let resolveBackground!: (v: Providers) => void;
    const bgFetcher = vi.fn(() => new Promise<Providers>((r) => { resolveBackground = r; }));
    const bgP = mod.fetchDeviceProvidersFresh('dev-1', bgFetcher);
    expect(bgFetcher).toHaveBeenCalledTimes(1);

    let resolveForeground!: (v: Providers) => void;
    const fgFetcher = vi.fn(() => new Promise<Providers>((r) => { resolveForeground = r; }));
    const fgP1 = mod.fetchDeviceProvidersFresh('dev-1', fgFetcher, { background: false });
    const fgP2 = mod.fetchDeviceProvidersFresh('dev-1', fgFetcher, { background: false });

    expect(fgFetcher).toHaveBeenCalledTimes(1);
    resolveForeground(result('dev-1-foreground'));
    await expect(Promise.all([fgP1, fgP2])).resolves.toEqual([
      { providers: [{ id: 'dev-1-foreground-xd' }] },
      { providers: [{ id: 'dev-1-foreground-xd' }] },
    ]);
    expect(mod.getCachedDeviceProviders('dev-1')).toEqual({ providers: [{ id: 'dev-1-foreground-xd' }] });

    resolveBackground(result('dev-1-background-late'));
    await bgP;
    expect(mod.getCachedDeviceProviders('dev-1')).toEqual({ providers: [{ id: 'dev-1-foreground-xd' }] });
  });

  it('clearAll 纳入 fresh-only 在途设备:登出后 fresh 响应不回写跨账号残留(greptile/copilot P1)', async () => {
    const freshResolvers: Array<(v: Providers) => void> = [];
    const freshFetcher = vi.fn(() => new Promise<Providers>((r) => freshResolvers.push(r)));
    const freshP = mod.fetchDeviceProvidersFresh('dev-1', freshFetcher);
    mod.clearAllDeviceProviders();
    freshResolvers.forEach((r) => r(result('dev-1-old-account')));
    await freshP;
    expect(mod.getCachedDeviceProviders('dev-1')).toBeUndefined();
  });

  it('clearAll:不向 payload 订阅者推送空载荷(防误标就绪),仅代际失效(codex review P2)', async () => {
    const f1 = vi.fn(async () => result('dev-1'));
    await mod.fetchDeviceProviders('dev-1', f1);
    const subscriber = vi.fn();
    const unsub = mod.subscribeDeviceProviders('dev-1', subscriber);
    mod.clearAllDeviceProviders();
    expect(subscriber).not.toHaveBeenCalled();
    unsub();
  });

  it('inflight 去重:同设备并发只发一次', async () => {
    const fetcher = vi.fn(async () => result('dev-1'));
    await Promise.all([
      mod.fetchDeviceProviders('dev-1', fetcher),
      mod.fetchDeviceProviders('dev-1', fetcher),
    ]);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('key 隔离:dev-1 / dev-2 各拉各的,互不影响', async () => {
    const f1 = vi.fn(async () => result('dev-1'));
    const f2 = vi.fn(async () => result('dev-2'));
    await mod.fetchDeviceProviders('dev-1', f1);
    await mod.fetchDeviceProviders('dev-2', f2);
    expect(f1).toHaveBeenCalledTimes(1);
    expect(f2).toHaveBeenCalledTimes(1);
    await mod.fetchDeviceProviders('dev-2', f2);
    expect(f2).toHaveBeenCalledTimes(1);
  });

  it('缓存所属连接代际持久化到模块级:组件卸载不丢,旧设备仍判重连(codex P1)', async () => {
    const src = readTextLf(resolve(process.cwd(), 'src/device-link/useDeviceProviders.ts'), 'utf8');
    const cacheSrc = readTextLf(resolve(process.cwd(), 'src/device-link/deviceProvidersCache.ts'), 'utf8');
    expect(src).toContain('const prevEpoch = getDeviceFetchEpoch(deviceId);');
    expect(src).toContain('const reconnected = prevEpoch !== undefined && prevEpoch !== connectionEpoch;');
    expect(src).toContain('markDeviceFetchEpoch(deviceId, connectionEpoch);');
    expect(src).toContain('const cachedAtEpoch = getDeviceFetchEpoch(deviceId);');
    expect(src).toContain('cachedAtEpoch !== undefined && cachedAtEpoch !== connectionEpoch) return null;');
    const reconnectedBlock = src.slice(
      src.indexOf('const prevEpoch = getDeviceFetchEpoch(deviceId);'),
      src.indexOf('const prevEpoch = getDeviceFetchEpoch(deviceId);') + 300,
    );
    expect(reconnectedBlock).not.toContain('markDeviceFetchEpoch');
    expect(cacheSrc).toContain('const deviceFetchEpoch = new Map<string, number>();');
    expect(cacheSrc).toContain('export function markDeviceFetchEpoch(deviceId: string, epoch: number): void');
    expect(cacheSrc).toContain('export function getDeviceFetchEpoch(deviceId: string): number | undefined');
    expect(src).not.toMatch(/prevEpochRef|prevEpochsRef/);
  });

  it('多 peer 故障隔离:dev-1 fresh 拉取失败,dev-2 缓存零感知(fault-radius 三问)', async () => {
    const dev2Fetcher = vi.fn(async () => result('dev-2'));
    await mod.fetchDeviceProviders('dev-2', dev2Fetcher);
    const dev2Gen = mod.getDeviceProvidersGen('dev-2');
    await expect(mod.fetchDeviceProvidersFresh('dev-1', vi.fn(async () => {
      throw new Error('NETWORK_DOWN');
    }))).rejects.toThrow('NETWORK_DOWN');
    await mod.fetchDeviceProviders('dev-2', vi.fn(async () => result('dev-2-should-not-be-used')));
    expect(dev2Fetcher).toHaveBeenCalledTimes(1);
    expect(mod.getCachedDeviceProviders('dev-2')).toEqual({ providers: [{ id: 'dev-2-xd' }] });
    expect(mod.getDeviceProvidersGen('dev-2')).toBe(dev2Gen);
  });

  it('驱逐:evict 后同设备重新拉取;只清该设备(dev-2 仍命中缓存)', async () => {
    const f1 = vi.fn(async () => result('dev-1'));
    const f2 = vi.fn(async () => result('dev-2'));
    await mod.fetchDeviceProviders('dev-1', f1);
    await mod.fetchDeviceProviders('dev-2', f2);
    mod.evictDeviceProviders('dev-1');
    await mod.fetchDeviceProviders('dev-1', f1);
    await mod.fetchDeviceProviders('dev-2', f2);
    expect(f1).toHaveBeenCalledTimes(2);
    expect(f2).toHaveBeenCalledTimes(1);
  });

  it('evict 在途 fetch → 结果丢弃,不复活缓存', async () => {
    const resolvers: Array<(v: Providers) => void> = [];
    const fetcher = vi.fn(() => new Promise<Providers>((r) => resolvers.push(r)));

    const p = mod.fetchDeviceProviders('dev-1', fetcher);
    mod.evictDeviceProviders('dev-1');
    resolvers.forEach((r) => r(result('dev-1-stale')));
    await p;

    const p2 = mod.fetchDeviceProviders('dev-1', fetcher);
    resolvers.forEach((r) => r(result('dev-1-fresh')));
    await p2;
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('reject(旧版被控端不识别通道)→ 不缓存,下次重试', async () => {
    const fetcher = vi.fn(async () => {
      throw new Error("channel 'maker:provider:list' not allowed remotely");
    });
    await expect(mod.fetchDeviceProviders('dev-old', fetcher)).rejects.toThrow();
    await expect(mod.fetchDeviceProviders('dev-old', fetcher)).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('clearAll:登出后全部设备缓存清空,各自重拉(防跨账号串数据)', async () => {
    const f1 = vi.fn(async () => result('dev-1'));
    const f2 = vi.fn(async () => result('dev-2'));
    await mod.fetchDeviceProviders('dev-1', f1);
    await mod.fetchDeviceProviders('dev-2', f2);
    expect(mod.getCachedDeviceProviders('dev-1')).toEqual({ providers: [{ id: 'dev-1-xd' }] });

    mod.clearAllDeviceProviders();
    expect(mod.getCachedDeviceProviders('dev-1')).toBeUndefined();
    expect(mod.getCachedDeviceProviders('dev-2')).toBeUndefined();

    await mod.fetchDeviceProviders('dev-1', f1);
    await mod.fetchDeviceProviders('dev-2', f2);
    expect(f1).toHaveBeenCalledTimes(2);
    expect(f2).toHaveBeenCalledTimes(2);
  });

  it('clearAll 在途 fetch → 结果丢弃,不复活缓存(代际作废)', async () => {
    const resolvers: Array<(v: Providers) => void> = [];
    const fetcher = vi.fn(() => new Promise<Providers>((r) => resolvers.push(r)));

    const p = mod.fetchDeviceProviders('dev-1', fetcher);
    mod.clearAllDeviceProviders();
    resolvers.forEach((r) => r(result('dev-1-stale')));
    await p;

    expect(mod.getCachedDeviceProviders('dev-1')).toBeUndefined();
    const p2 = mod.fetchDeviceProviders('dev-1', fetcher);
    resolvers.forEach((r) => r(result('dev-1-fresh')));
    await p2;
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('新快照只通知对应 deviceId 的已挂载订阅者', async () => {
    const dev1 = vi.fn();
    const dev2 = vi.fn();
    const off1 = mod.subscribeDeviceProviders('dev-1', dev1);
    const off2 = mod.subscribeDeviceProviders('dev-2', dev2);

    await mod.fetchDeviceProviders('dev-1', async () => result('dev-1'));
    expect(dev1).toHaveBeenCalledWith({ providers: [{ id: 'dev-1-xd' }] });
    expect(dev2).not.toHaveBeenCalled();

    off1();
    off2();
  });

  it('revision 后新请求先完成、旧请求后完成时只通知新快照', async () => {
    const resolvers: Array<(value: Providers) => void> = [];
    const fetcher = vi.fn(() => new Promise<Providers>((resolve) => resolvers.push(resolve)));
    const listener = vi.fn();
    mod.subscribeDeviceProviders('dev-1', listener);

    const stale = mod.fetchDeviceProviders('dev-1', fetcher);
    mod.evictDeviceProviders('dev-1');
    const fresh = mod.fetchDeviceProviders('dev-1', fetcher);
    resolvers[1](result('fresh'));
    await fresh;
    resolvers[0](result('stale'));
    await stale;

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenLastCalledWith({ providers: [{ id: 'fresh-xd' }] });
    expect(mod.getCachedDeviceProviders('dev-1')).toEqual({ providers: [{ id: 'fresh-xd' }] });
  });

  it('getDeviceProvidersGen:evict / clearAll 自增代际,其他设备不受影响(codex P2 ready 代际)', async () => {
    const used = 'generation-used', untouched = 'generation-untouched';
    const gen0 = mod.getDeviceProvidersGen(used);
    mod.evictDeviceProviders(used);
    expect(mod.getDeviceProvidersGen(used)).toBe(gen0 + 1);
    await mod.fetchDeviceProviders(used, async () => result(used));
    expect(mod.getDeviceProvidersGen(used)).toBe(gen0 + 1);
    mod.evictDeviceProviders(used);
    expect(mod.getDeviceProvidersGen(used)).toBe(gen0 + 2);
    const gen2 = mod.getDeviceProvidersGen(untouched);
    mod.clearAllDeviceProviders();
    expect(mod.getDeviceProvidersGen(used)).toBe(gen0 + 3);
    expect(mod.getDeviceProvidersGen(untouched)).toBe(gen2);
  });

  it('subscribeDeviceProvidersGen:evict/clearAll 主动通知,fetch 完成不通知(codex P2)', async () => {
    const dev1 = vi.fn();
    const dev2 = vi.fn();
    const off1 = mod.subscribeDeviceProvidersGen('dev-1', dev1);
    const off2 = mod.subscribeDeviceProvidersGen('dev-2', dev2);

    await mod.fetchDeviceProviders('dev-1', async () => result('dev-1'));
    expect(dev1).not.toHaveBeenCalled();

    mod.evictDeviceProviders('dev-1');
    expect(dev1).toHaveBeenCalledWith('evict');
    expect(dev2).not.toHaveBeenCalled();

    mod.evictDeviceProviders('dev-2');
    dev1.mockClear();
    dev2.mockClear();
    const cacheAtNotify: unknown[] = [];
    const offProbe = mod.subscribeDeviceProvidersGen('dev-1', () => {
      cacheAtNotify.push(mod.getCachedDeviceProviders('dev-1'));
    });
    mod.clearAllDeviceProviders();
    expect(dev1).toHaveBeenCalledWith('clear');
    expect(dev2).toHaveBeenCalledWith('clear');
    expect(cacheAtNotify).toContain(undefined);
    offProbe();

    off1();
    off2();
    mod.evictDeviceProviders('dev-1');
    expect(dev1).toHaveBeenCalledTimes(1);
  });

  it('fresh 作废普通在途:代际通知原因 fresh-invalidate(fresh 自身恢复,hook 不得重拉)', async () => {
    const listener = vi.fn();
    const off = mod.subscribeDeviceProvidersGen('dev-1', listener);
    const resolvers: Array<(v: Providers) => void> = [];
    const fetcher = vi.fn(() => new Promise<Providers>((r) => resolvers.push(r)));
    const freshResolvers: Array<(v: Providers) => void> = [];
    const freshFetcher = vi.fn(() => new Promise<Providers>((r) => freshResolvers.push(r)));
    void mod.fetchDeviceProviders('dev-1', fetcher);
    void mod.fetchDeviceProvidersFresh('dev-1', freshFetcher);
    expect(listener).toHaveBeenCalledWith('fresh-invalidate');
    freshResolvers.forEach((r) => r(result('dev-1-fresh')));
    await new Promise((r) => setTimeout(r, 0));
    resolvers.forEach((r) => r(result('dev-1-stale')));
    await new Promise((r) => setTimeout(r, 0));
    expect(mod.getCachedDeviceProviders('dev-1')?.providers[0]?.id).toBe('dev-1-fresh-xd');
    off();
  });
});

describe('provider catalog error classification', () => {
  it.each([
    [new Error('[MODEL_VISIBILITY_NOT_READY] waiting'), false],
    [new Error('[INTERNAL] mentions CHANNEL_NOT_ALLOWED'), false],
    [new Error('MODEL_VISIBILITY_NOT_READY: raw error'), false],
    [new Error('[CHANNEL_NOT_ALLOWED] unavailable'), true],
    [Object.assign(new Error('unavailable'), { code: 'CHANNEL_NOT_ALLOWED' }), true],
  ])('allows legacy fallback only for a typed unsupported error: %s', async (error, expected) => {
    expect(mod.isDeviceProvidersUnsupportedError(error)).toBe(expected);
  });
});

it('uses host display order in cached and fresh reads without mutating the wire catalog', async () => {
  const providers = ['a','b','c'].map(id => ({id})) as ProviderView[];
  const first = await mod.fetchDeviceProviders('order-host', async()=>({providers,providerOrder:['b','missing','b','a']}));
  expect(first.providers.map(p=>p.id)).toEqual(['b','a','c']);
  expect(providers.map(p=>p.id)).toEqual(['a','b','c']);
  const fresh = await mod.fetchDeviceProvidersFresh('order-host', async()=>({providers,providerOrder:['c']}));
  expect(fresh.providers.map(p=>p.id)).toEqual(['c','a','b']);
  expect(mod.getCachedDeviceProviders('order-host')?.providers.map(p=>p.id)).toEqual(['c','a','b']);
});

describe('requestRemoteProviderModelsAutoRefresh', () => {
  beforeEach(() => {
    mod.clearAllDeviceProviders();
  });

  it('ignores a late refusal from before peer recovery', async () => {
    let refuse!: (error: Error) => void;
    const pending = new Promise<void>((_, reject) => { refuse = reject; });
    const first = mod.requestRemoteProviderModelsAutoRefresh('host', 1, () => pending);
    await Promise.resolve();
    mod.clearRemoteProviderAutoRefreshUnsupported('host');
    refuse(new Error('[CHANNEL_NOT_ALLOWED] unsupported'));
    await first;
    const refresh = vi.fn(async () => undefined);
    expect(await mod.requestRemoteProviderModelsAutoRefresh('host', 1, refresh)).toBe(true);
    expect(refresh).toHaveBeenCalledOnce();
  });

  it('keeps successful refresh cooldowns and other computers’ refusals on peer recovery', async () => {
    const refresh = vi.fn(async () => undefined);
    const unsupported = vi.fn(async () => { throw new Error('[CHANNEL_NOT_ALLOWED] unsupported'); });
    await mod.requestRemoteProviderModelsAutoRefresh('other', 1, unsupported);
    await mod.requestRemoteProviderModelsAutoRefresh('host', 1, refresh);
    mod.clearRemoteProviderAutoRefreshUnsupported('host');
    await mod.requestRemoteProviderModelsAutoRefresh('host', 1, refresh);
    await mod.requestRemoteProviderModelsAutoRefresh('other', 1, refresh);
    expect(refresh).toHaveBeenCalledOnce();
  });

  it('throttles repeated opens, skips scoped peers, caches unsupported per epoch, and resets on clearAll', async () => {
    let now = 1_000;
    const trigger = vi.fn(async () => undefined);
    const { providerShareHostPeer, sharedTaskHostPeer } = await import('@cindy/device-link');

    await expect(mod.requestRemoteProviderModelsAutoRefresh('share:team', 1, trigger, () => now)).resolves.toBe(false);
    await expect(mod.requestRemoteProviderModelsAutoRefresh(providerShareHostPeer('s1', 'host'), 1, trigger, () => now)).resolves.toBe(false);
    await expect(mod.requestRemoteProviderModelsAutoRefresh(sharedTaskHostPeer('t1', 'host'), 1, trigger, () => now)).resolves.toBe(false);
    expect(trigger).not.toHaveBeenCalled();

    await expect(mod.requestRemoteProviderModelsAutoRefresh('mac-1', 1, trigger, () => now)).resolves.toBe(true);
    expect(trigger).toHaveBeenCalledTimes(1);

    now += mod.REMOTE_PROVIDER_AUTO_REFRESH_MIN_INTERVAL_MS - 1;
    await expect(mod.requestRemoteProviderModelsAutoRefresh('mac-1', 1, trigger, () => now)).resolves.toBe(false);
    expect(trigger).toHaveBeenCalledTimes(1);

    now += 1;
    await expect(mod.requestRemoteProviderModelsAutoRefresh('mac-1', 1, trigger, () => now)).resolves.toBe(true);
    expect(trigger).toHaveBeenCalledTimes(2);

    const unsupported = vi.fn(async () => {
      throw new Error('[CHANNEL_NOT_ALLOWED] unsupported');
    });
    await expect(mod.requestRemoteProviderModelsAutoRefresh('old-mac', 1, unsupported, () => now)).resolves.toBe(false);
    now += mod.REMOTE_PROVIDER_AUTO_REFRESH_MIN_INTERVAL_MS * 2;
    await expect(mod.requestRemoteProviderModelsAutoRefresh('old-mac', 1, unsupported, () => now)).resolves.toBe(false);
    expect(unsupported).toHaveBeenCalledTimes(1);

    await expect(mod.requestRemoteProviderModelsAutoRefresh('old-mac', 2, trigger, () => now)).resolves.toBe(true);
    expect(trigger).toHaveBeenCalledTimes(3);

    mod.clearAllDeviceProviders();
    await expect(mod.requestRemoteProviderModelsAutoRefresh('mac-1', 1, trigger, () => now)).resolves.toBe(true);
    expect(trigger).toHaveBeenCalledTimes(4);
  });
});
