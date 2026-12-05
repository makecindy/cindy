/**
 * 测试价值
 * - 生产入口与可观察结果:createModelNameCache 的 setScope / record / get / clearScope,
 *   观察冷启动(新实例读回存储)时能否拿到可读名、隔离边界与失败降级。
 * - Bug／规则依据:冷启动或新建远端任务首帧露出原始模型 ID(对标 xdanger/cindy#141);
 *   credentials-and-local-storage.md 账号隔离与登出清理。
 * - 现有覆盖缺口:此前两端都没有持久化的模型展示名,没有对应测试。
 * - 最小失败输入:`constructor` / `__proto__` 模型 ID、两个供应商同一模型 ID 不同名、
 *   换账号后旧代次写入、setItem 抛 QuotaExceededError、201 条不同模型。
 * - tier:unit(纯内存 fake 存储,无真实 I/O)。
 */
import { describe, expect, it } from 'vitest';

import { createModelNameCache, type ModelNameCacheStorage } from '../modelNameCache';

class MemoryStorage implements ModelNameCacheStorage {
  readonly data = new Map<string, string>();
  failWrites = false;
  failReads = false;
  getItem(key: string) {
    if (this.failReads) throw new Error('SecurityError');
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    if (this.failWrites) throw Object.assign(new Error('quota'), { name: 'QuotaExceededError' });
    this.data.set(key, value);
  }
  removeItem(key: string) { this.data.delete(key); }
}

class AsyncMemoryStorage implements ModelNameCacheStorage {
  readonly data = new Map<string, string>();
  async getItem(key: string) { return this.data.get(key) ?? null; }
  async setItem(key: string, value: string) { this.data.set(key, value); }
  async removeItem(key: string) { this.data.delete(key); }
}

const PREFIX = 'test.modelNames.v1.';
const opus = { deviceId: 'mac-a', providerId: 'cindy', agentKind: 'claude-code', modelId: 'claude-opus-5-5' };

describe('model name cache', () => {
  it('serves the last catalog name on the first synchronous read after a restart', async () => {
    const storage = new MemoryStorage();
    const first = createModelNameCache({ storage, keyPrefix: PREFIX });
    first.setScope('owner-1');
    expect(first.record(opus, 'Claude Opus 5.5')).toBe(true);
    await first.flush();

    const restarted = createModelNameCache({ storage, keyPrefix: PREFIX });
    restarted.setScope('owner-1');
    // 同步存储:setScope 返回后立刻可读,首帧不需要等待。
    expect(restarted.get(opus)).toBe('Claude Opus 5.5');
    // 权威目录改名后刷新为新名字。
    restarted.record(opus, 'Claude Opus 5.5 (1M)');
    await restarted.flush();
    const again = createModelNameCache({ storage, keyPrefix: PREFIX });
    again.setScope('owner-1');
    expect(again.get(opus)).toBe('Claude Opus 5.5 (1M)');
  });

  it('isolates devices, accounts and explicit sources', async () => {
    const storage = new MemoryStorage();
    const cache = createModelNameCache({ storage, keyPrefix: PREFIX });
    cache.setScope('owner-1');
    cache.record({ ...opus, providerId: 'vendor-a', modelId: 'shared-id' }, 'Vendor A Model');
    cache.record({ ...opus, providerId: 'vendor-b', modelId: 'shared-id' }, 'Vendor B Model');
    cache.record({ ...opus, providerId: undefined, pluginId: 'acme', modelId: 'plugin-model' }, 'Acme Fast');

    expect(cache.get({ ...opus, providerId: 'vendor-a', modelId: 'shared-id' })).toBe('Vendor A Model');
    // 显式来源只精确命中:没有记录过的供应商,哪怕同 ID 也不借名字。
    expect(cache.get({ ...opus, providerId: 'vendor-c', modelId: 'shared-id' })).toBeUndefined();
    // 跟随默认路由但各来源名字不一致:不猜。
    expect(cache.get({ ...opus, providerId: null, modelId: 'shared-id' })).toBeUndefined();
    // 插件归属与供应商互不相通。
    expect(cache.get({ ...opus, providerId: 'acme', modelId: 'plugin-model' })).toBeUndefined();
    expect(cache.get({ ...opus, providerId: undefined, pluginId: 'acme', modelId: 'plugin-model' })).toBe('Acme Fast');
    // 另一台设备 / 本机不共用。
    expect(cache.get({ ...opus, deviceId: 'mac-b', providerId: 'vendor-a', modelId: 'shared-id' })).toBeUndefined();
    expect(cache.get({ ...opus, deviceId: null, providerId: 'vendor-a', modelId: 'shared-id' })).toBeUndefined();

    // 跟随默认路由、所有来源名字一致时可以采用。
    cache.record(opus, 'Claude Opus 5.5');
    expect(cache.get({ ...opus, providerId: null })).toBe('Claude Opus 5.5');

    await cache.flush();
    cache.setScope('owner-2');
    expect(cache.get(opus)).toBeUndefined();
  });

  it('checks a cached default name against explicit sources for the same model', () => {
    const cache = createModelNameCache({ keyPrefix: PREFIX });
    cache.setScope('owner-1');
    const defaultRoute = { ...opus, providerId: null };
    cache.record(defaultRoute, 'Default name');
    cache.record(opus, 'Default name');
    expect(cache.get(defaultRoute)).toBe('Default name');

    cache.record({ ...opus, providerId: 'other' }, 'Other name');
    expect(cache.get(defaultRoute)).toBeUndefined();
  });

  it('treats prototype-like ids as ordinary keys', async () => {
    const storage = new MemoryStorage();
    const cache = createModelNameCache({ storage, keyPrefix: PREFIX });
    cache.setScope('__proto__');
    for (const id of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      expect(cache.get({ modelId: id, deviceId: id, providerId: id, agentKind: id })).toBeUndefined();
      cache.record({ modelId: id, deviceId: id, providerId: id, agentKind: id }, `Name ${id}`);
    }
    await cache.flush();
    const restarted = createModelNameCache({ storage, keyPrefix: PREFIX });
    restarted.setScope('__proto__');
    expect(restarted.get({ modelId: 'constructor', deviceId: 'constructor', providerId: 'constructor', agentKind: 'constructor' }))
      .toBe('Name constructor');
    expect(restarted.get({ modelId: '__proto__', deviceId: '__proto__', providerId: '__proto__', agentKind: '__proto__' }))
      .toBe('Name __proto__');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('drops writes from a previous generation and clears the signed-out account', async () => {
    const storage = new MemoryStorage();
    const cache = createModelNameCache({ storage, keyPrefix: PREFIX });
    cache.setScope('owner-1');
    const staleGeneration = cache.getGeneration();
    cache.record(opus, 'Claude Opus 5.5');
    await cache.flush();

    cache.setScope('owner-2');
    // 换账号前捕获的代次:旧账号目录的回写不能落到新账号下。
    expect(cache.record(opus, 'Old Account Name', staleGeneration)).toBe(false);
    expect(cache.get(opus)).toBeUndefined();
    void cache.clearScope('owner-1');
    await cache.flush();
    expect(storage.data.has(PREFIX + 'owner-1')).toBe(false);
    expect([...storage.data.keys()].some((key) => key.includes('owner-2'))).toBe(false);

    // 清理当前账号:内存立即失效,在途写入作废。
    cache.record(opus, 'Owner 2 Name');
    const before = cache.getGeneration();
    void cache.clearScope('owner-2');
    expect(cache.getGeneration()).toBeGreaterThan(before);
    await cache.flush();
    expect(cache.get(opus)).toBeUndefined();
    expect(storage.data.size).toBe(0);
  });

  it('keeps names in memory when storage throws and never rewrites unreadable data', async () => {
    const storage = new MemoryStorage();
    const cache = createModelNameCache({ storage, keyPrefix: PREFIX });
    cache.setScope('owner-1');
    storage.failWrites = true;
    expect(() => cache.record(opus, 'Claude Opus 5.5')).not.toThrow();
    await cache.flush();
    expect(cache.get(opus)).toBe('Claude Opus 5.5');
    // 存储恢复后下一次写入补上。
    storage.failWrites = false;
    cache.record({ ...opus, modelId: 'claude-sonnet-5-5' }, 'Claude Sonnet 5.5');
    await cache.flush();
    const restarted = createModelNameCache({ storage, keyPrefix: PREFIX });
    restarted.setScope('owner-1');
    expect(restarted.get(opus)).toBe('Claude Opus 5.5');

    const saved = storage.data.get(PREFIX + 'owner-1');
    storage.failReads = true;
    const unreadable = createModelNameCache({ storage, keyPrefix: PREFIX });
    expect(() => unreadable.setScope('owner-1')).not.toThrow();
    unreadable.record(opus, 'Replacement');
    await unreadable.flush();
    expect(unreadable.get(opus)).toBe('Replacement');
    expect(storage.data.get(PREFIX + 'owner-1')).toBe(saved);

    storage.failReads = false;
    storage.data.set(PREFIX + 'owner-1', '{not json');
    const corrupt = createModelNameCache({ storage, keyPrefix: PREFIX });
    corrupt.setScope('owner-1');
    expect(corrupt.get(opus)).toBeUndefined();
  });

  it('bounds entries and bytes by evicting the oldest names', async () => {
    const storage = new MemoryStorage();
    const cache = createModelNameCache({ storage, keyPrefix: PREFIX, maxEntries: 200, maxBytes: 16 * 1024 });
    cache.setScope('owner-1');
    for (let i = 0; i <= 200; i += 1) cache.record({ ...opus, modelId: `model-${i}` }, `Model ${i}`);
    await cache.flush();
    const raw = storage.data.get(PREFIX + 'owner-1')!;
    expect(raw.length).toBeLessThanOrEqual(16 * 1024);
    const restarted = createModelNameCache({ storage, keyPrefix: PREFIX });
    restarted.setScope('owner-1');
    expect(restarted.get({ ...opus, modelId: 'model-200' })).toBe('Model 200');
    expect(restarted.get({ ...opus, modelId: 'model-0' })).toBeUndefined();

    // 未变化的重复写入不落盘。
    let writes = 0;
    const counting = { ...storage, getItem: (k: string) => storage.getItem(k), removeItem: (k: string) => storage.removeItem(k),
      setItem: (k: string, v: string) => { writes += 1; storage.setItem(k, v); } };
    const quiet = createModelNameCache({ storage: counting, keyPrefix: PREFIX });
    quiet.setScope('owner-1');
    quiet.record({ ...opus, modelId: 'model-200' }, 'Model 200');
    await quiet.flush();
    expect(writes).toBe(0);
    // 模型 ID 本身不是可读名,不写入。
    expect(quiet.record({ ...opus, modelId: 'raw-slug' }, 'raw-slug')).toBe(false);
  });

  it('hydrates async storage without letting a stale read land in the next account', async () => {
    const storage = new AsyncMemoryStorage();
    storage.data.set(PREFIX + 'owner-1', JSON.stringify({ v: 1, entries: [[JSON.stringify(['mac-a', 'p', 'cindy', 'claude-code', 'claude-opus-5-5']), 'Claude Opus 5.5']] }));
    const cache = createModelNameCache({ storage, keyPrefix: PREFIX });
    let notified = 0;
    cache.subscribe(() => { notified += 1; });
    cache.setScope('owner-1');
    expect(cache.get(opus)).toBeUndefined();
    // 读取还没完成就切到另一个账号:owner-1 的内容不能出现在 owner-2 下。
    cache.setScope('owner-2');
    await cache.flush();
    expect(cache.get(opus)).toBeUndefined();

    cache.setScope('owner-1');
    // 读取完成前写入的新名字优先于已保存的旧名字。
    cache.record({ ...opus, modelId: 'claude-sonnet-5-5' }, 'Claude Sonnet 5.5');
    await cache.flush();
    expect(cache.get(opus)).toBe('Claude Opus 5.5');
    expect(cache.get({ ...opus, modelId: 'claude-sonnet-5-5' })).toBe('Claude Sonnet 5.5');
    expect(notified).toBeGreaterThan(0);
    expect(JSON.parse(storage.data.get(PREFIX + 'owner-1')!).entries).toHaveLength(2);
  });
});
