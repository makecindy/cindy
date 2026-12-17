import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';

class MemLocalStorage {
  private store = new Map<string, string>();
  onWrite: ((key: string) => void) | null = null;
  getItem(k: string): string | null {
    return this.store.has(k) ? (this.store.get(k) as string) : null;
  }
  setItem(k: string, v: string): void {
    this.store.set(k, v);
    this.onWrite?.(k);
  }
  removeItem(k: string): void {
    this.store.delete(k);
  }
  clear(): void {
    this.store.clear();
  }
  keys(): string[] {
    return Array.from(this.store.keys());
  }
}

class MemLockManager {
  private chains = new Map<string, Promise<void>>();
  request(name: string, cb: () => unknown): Promise<void> {
    const prev = this.chains.get(name) ?? Promise.resolve();
    const run = prev.then(async () => {
      await cb();
    }, async () => {
      await cb();
    });
    const settled = run.catch(() => {});
    this.chains.set(name, settled);
    return run;
  }
  async settle(): Promise<void> {
    for (let i = 0; i < 5; i += 1) {
      await Promise.all([...this.chains.values()]);
      await Promise.resolve();
    }
  }
}

let memStorage: MemLocalStorage;

beforeEach(() => {
  memStorage = new MemLocalStorage();
  vi.stubGlobal('window', { localStorage: memStorage });
  vi.stubGlobal('localStorage', memStorage);
  vi.resetModules();
});

function installStorageBus(): void {
  const handlers: Array<(event: StorageEvent) => void> = [];
  vi.stubGlobal('window', {
    localStorage: memStorage,
    addEventListener: (type: string, listener: EventListenerOrEventListenerObject) => {
      if (type === 'storage' && typeof listener === 'function') {
        handlers.push(listener as (event: StorageEvent) => void);
      }
    },
    removeEventListener: vi.fn(),
  });
  memStorage.onWrite = (key: string) => {
    queueMicrotask(() => {
      for (const handler of handlers) handler({ key } as StorageEvent);
    });
  };
}

async function loadModule() {
  return await import('@/state/modelFavorites');
}

const OPUS = { providerId: 'anthropic', modelId: 'claude-opus-4-8', agent: 'cc' } as const;

describe('modelFavorites store', () => {
  it('默认空列表,不预置任何条目', async () => {
    const m = await loadModule();
    expect(m.listModelFavorites()).toEqual([]);
    expect(memStorage.getItem(m.__STORAGE_KEY)).toBeNull();
  });

  it('add:返回锚点 uid + 同步落盘 + 跨重启恢复', async () => {
    const m1 = await loadModule();
    const uid = m1.addModelFavorite({ ...OPUS, effort: 'high', fast: true });
    expect(uid).toBeTruthy();
    expect(m1.listModelFavorites()).toEqual([
      { uid, providerId: 'anthropic', modelId: 'claude-opus-4-8', agent: 'cc', effort: 'high', fast: true },
    ]);
    expect(m1.getModelFavorite(uid)?.effort).toBe('high');
    expect(JSON.parse(memStorage.getItem(m1.__STORAGE_KEY) ?? 'null')).toMatchObject({
      uidSeq: 2,
      items: [{ uid, effort: 'high', fast: true }],
    });

    vi.resetModules();
    const m2 = await loadModule();
    expect(m2.listModelFavorites()).toHaveLength(1);
    expect(m2.getModelFavorite(uid)).toMatchObject({ agent: 'cc', effort: 'high', fast: true });
  });

  it('keeps Fast and Ultrafast as different favorite configurations', async () => {
    const m = await loadModule();
    const model = { providerId: 'openai', modelId: 'gpt-6-astra', agent: 'codex' as const };
    const fast = m.addModelFavorite({ ...model, fast: true });
    const ultra = m.addModelFavorite({ ...model, fast: 'ultrafast' });
    expect(ultra).not.toBe(fast);
    expect(m.getModelFavorite(ultra)?.fast).toBe('ultrafast');
    m.updateModelFavorite(fast, { fast: 'ultrafast' });
    expect(m.getModelFavorite(fast)?.fast).toBe('ultrafast');
  });

  it('add:effort / fast 缺省不写「等于默认」的快照', async () => {
    const m = await loadModule();
    const uid = m.addModelFavorite({ ...OPUS, fast: undefined as never });
    const item = m.getModelFavorite(uid);
    expect(item).toEqual({ uid, providerId: 'anthropic', modelId: 'claude-opus-4-8', agent: 'cc' });
    expect('effort' in (item ?? {})).toBe(false);
    expect('fast' in (item ?? {})).toBe(false);
  });

  it('去重:完全相同的配置复用已有 uid;任一维不同则另建副本', async () => {
    const m = await loadModule();
    const first = m.addModelFavorite({ ...OPUS, effort: 'high' });
    const same = m.addModelFavorite({ ...OPUS, effort: 'high' });
    expect(same).toBe(first);
    expect(m.listModelFavorites()).toHaveLength(1);

    const lower = m.addModelFavorite({ ...OPUS, effort: 'low' });
    expect(lower).not.toBe(first);
    const pi = m.addModelFavorite({ ...OPUS, agent: 'pi', effort: 'high' });
    const fast = m.addModelFavorite({ ...OPUS, effort: 'high', fast: true });
    const inherited = m.addModelFavorite({ ...OPUS });
    expect(new Set([first, lower, pi, fast, inherited]).size).toBe(5);
    expect(m.listModelFavorites()).toHaveLength(5);
  });

  it('add:非法入参不落盘', async () => {
    const m = await loadModule();
    expect(m.addModelFavorite({ ...OPUS, providerId: '' })).toBe('');
    expect(m.addModelFavorite({ ...OPUS, modelId: '  ' })).toBe('');
    expect(m.addModelFavorite({ ...OPUS, agent: 'orca' as never })).toBe('');
    expect(m.listModelFavorites()).toEqual([]);
    expect(memStorage.getItem(m.__STORAGE_KEY)).toBeNull();
  });

  it("providerId 保留位 '*' 被拒绝(读写两侧)", async () => {
    const m = await loadModule();
    expect(m.addModelFavorite({ ...OPUS, providerId: '*' })).toBe('');
    expect(m.listModelFavorites()).toEqual([]);

    vi.resetModules();
    memStorage.setItem(
      m.__STORAGE_KEY,
      JSON.stringify({
        uidSeq: 3,
        items: [
          { uid: 'fav-1', providerId: '*', modelId: 'claude-opus-4-8', agent: 'cc' },
          { uid: 'fav-2', providerId: 'anthropic', modelId: 'claude-opus-4-8', agent: 'cc' },
        ],
      }),
    );
    const m2 = await loadModule();
    expect(m2.listModelFavorites()).toEqual([
      { uid: 'fav-2', providerId: 'anthropic', modelId: 'claude-opus-4-8', agent: 'cc' },
    ]);
  });

  it('add:effort 非法只丢该字段,条目仍建(调用层回落推荐档)', async () => {
    const m = await loadModule();
    const uid = m.addModelFavorite({ ...OPUS, effort: '最大' as never });
    expect(m.getModelFavorite(uid)).toEqual({
      uid,
      providerId: 'anthropic',
      modelId: 'claude-opus-4-8',
      agent: 'cc',
    });
  });

  it('update:就地改本条(引擎 / 深度 / Fast),不影响其它条目', async () => {
    const m = await loadModule();
    const a = m.addModelFavorite({ ...OPUS, effort: 'high' });
    const b = m.addModelFavorite({ ...OPUS, effort: 'low' });

    m.updateModelFavorite(a, { agent: 'pi', effort: 'max', fast: true });
    expect(m.getModelFavorite(a)).toEqual({
      uid: a,
      providerId: 'anthropic',
      modelId: 'claude-opus-4-8',
      agent: 'pi',
      effort: 'max',
      fast: true,
    });
    expect(m.getModelFavorite(b)).toMatchObject({ agent: 'cc', effort: 'low' });

    m.updateModelFavorite(a, { effort: null, fast: false });
    const updated = m.getModelFavorite(a);
    expect('effort' in (updated ?? {})).toBe(false);
    expect('fast' in (updated ?? {})).toBe(false);

    expect(m.listModelFavorites().map((item) => item.uid)).toEqual([a, b]);
  });

  it('update:非法 effort 按清除处理;未知 uid / 无变化短路', async () => {
    const m = await loadModule();
    const uid = m.addModelFavorite({ ...OPUS, effort: 'high' });
    const seen = vi.fn();
    m.subscribeModelFavorites(seen);

    m.updateModelFavorite(uid, { effort: 'Maximum' as never });
    expect('effort' in (m.getModelFavorite(uid) ?? {})).toBe(false);
    expect(seen).toHaveBeenCalledTimes(1);

    m.updateModelFavorite(uid, { agent: 'cc' });
    expect(seen).toHaveBeenCalledTimes(1);
    m.updateModelFavorite('fav-999', { effort: 'low' });
    expect(seen).toHaveBeenCalledTimes(1);
    expect(m.listModelFavorites()).toHaveLength(1);
  });

  it('remove:按 uid 删除,uid 序号不回收', async () => {
    const m = await loadModule();
    const a = m.addModelFavorite({ ...OPUS, effort: 'high' });
    const b = m.addModelFavorite({ ...OPUS, effort: 'low' });
    m.removeModelFavorite(a);
    expect(m.listModelFavorites().map((item) => item.uid)).toEqual([b]);
    expect(m.getModelFavorite(a)).toBeUndefined();

    const c = m.addModelFavorite({ ...OPUS, effort: 'high' });
    expect(c).not.toBe(a);
    expect(c).not.toBe(b);

    const before = m.listModelFavorites();
    m.removeModelFavorite('fav-999');
    expect(m.listModelFavorites()).toBe(before);
  });

  it('sanitize:形状非法条目丢弃,合法条目保留', async () => {
    const { __STORAGE_KEY } = await loadModule();
    vi.resetModules();
    memStorage.setItem(
      __STORAGE_KEY,
      JSON.stringify({
        uidSeq: 5,
        items: [
          { uid: 'fav-1', providerId: 'anthropic', modelId: 'claude-opus-4-8', agent: 'cc' },
          null,
          'not-an-object',
          { uid: 'fav-2', providerId: 'anthropic', agent: 'cc' },
          { uid: 'fav-3', providerId: 'xd', modelId: 'gpt-5.5', agent: 'orca' },
          { uid: 'fav-4', providerId: 'xd', modelId: 'gpt-5.5' },
          { uid: 'fav-5', providerId: 'xd', modelId: 'gpt-5.5', agent: 'codex', effort: 'super' },
        ],
      }),
    );
    const m = await loadModule();
    expect(m.listModelFavorites()).toEqual([
      { uid: 'fav-1', providerId: 'anthropic', modelId: 'claude-opus-4-8', agent: 'cc' },
      { uid: 'fav-5', providerId: 'xd', modelId: 'gpt-5.5', agent: 'codex' },
    ]);
  });

  it('sanitize:补齐缺失 / 重复的 uid,且新 uid 不与既有锚点相撞', async () => {
    const { __STORAGE_KEY } = await loadModule();
    vi.resetModules();
    memStorage.setItem(
      __STORAGE_KEY,
      JSON.stringify({
        uidSeq: 1,
        items: [
          { uid: 'fav-7', providerId: 'xd', modelId: 'a', agent: 'cc' },
          { providerId: 'xd', modelId: 'b', agent: 'cc' },
          { uid: 'fav-7', providerId: 'xd', modelId: 'c', agent: 'cc' },
          { uid: '', providerId: 'xd', modelId: 'd', agent: 'cc' },
        ],
      }),
    );
    const m = await loadModule();
    const uids = m.listModelFavorites().map((item) => item.uid);
    expect(uids[0]).toBe('fav-7');
    expect(new Set(uids).size).toBe(4);
    expect(m.listModelFavorites().map((item) => item.modelId)).toEqual(['a', 'b', 'c', 'd']);

    const next = m.addModelFavorite({ providerId: 'xd', modelId: 'e', agent: 'cc' });
    expect(uids).not.toContain(next);
  });

  it('sanitize:整份 JSON 非对象 / items 非数组 / 解析失败 → 空列表,不抛', async () => {
    const { __STORAGE_KEY } = await loadModule();

    vi.resetModules();
    memStorage.setItem(__STORAGE_KEY, '[1,2,3]');
    expect((await loadModule()).listModelFavorites()).toEqual([]);

    vi.resetModules();
    memStorage.setItem(__STORAGE_KEY, JSON.stringify({ uidSeq: 'x', items: 'nope' }));
    expect((await loadModule()).listModelFavorites()).toEqual([]);

    vi.resetModules();
    memStorage.setItem(__STORAGE_KEY, '{ broken json');
    expect((await loadModule()).listModelFavorites()).toEqual([]);
  });

  it('dataOwnerId 分区:两个账号各读各的收藏', async () => {
    const m = await loadModule();
    m.setModelFavoritesOwner('owner-a');
    const a = m.addModelFavorite({ ...OPUS, effort: 'high' });

    m.setModelFavoritesOwner('owner-b');
    expect(m.listModelFavorites()).toEqual([]);
    m.addModelFavorite({ providerId: 'xd', modelId: 'gpt-5.5', agent: 'codex' });
    expect(m.listModelFavorites().map((item) => item.modelId)).toEqual(['gpt-5.5']);

    m.setModelFavoritesOwner('owner-a');
    expect(m.listModelFavorites().map((item) => item.uid)).toEqual([a]);
    expect(m.listModelFavorites().map((item) => item.modelId)).toEqual(['claude-opus-4-8']);

    expect(memStorage.keys().sort()).toEqual([
      `${m.__STORAGE_KEY}:owner-a`,
      `${m.__STORAGE_KEY}:owner-b`,
    ]);
    m.setModelFavoritesOwner(null);
    expect(m.listModelFavorites()).toEqual([]);
  });

  it('切换 owner 通知订阅者,同一 owner 重复设置短路', async () => {
    const m = await loadModule();
    const seen = vi.fn();
    m.subscribeModelFavorites(seen);
    m.setModelFavoritesOwner('owner-a');
    expect(seen).toHaveBeenCalledTimes(1);
    m.setModelFavoritesOwner('owner-a');
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it('storage 事件:重读共享真相,迟到的旧事件不回滚本窗口新值', async () => {
    let onStorage: ((event: StorageEvent) => void) | undefined;
    vi.stubGlobal('window', {
      localStorage: memStorage,
      addEventListener: (type: string, listener: EventListenerOrEventListenerObject) => {
        if (type === 'storage' && typeof listener === 'function') {
          onStorage = listener as (event: StorageEvent) => void;
        }
      },
      removeEventListener: vi.fn(),
    });
    vi.resetModules();

    const m = await loadModule();
    const seen = vi.fn();
    m.subscribeModelFavorites(seen);

    const serialized = JSON.stringify({
      uidSeq: 2,
      items: [{ uid: 'fav-1', providerId: 'xd', modelId: 'gpt-5.5', agent: 'codex', effort: 'high' }],
    });
    memStorage.setItem(m.__STORAGE_KEY, serialized);
    onStorage?.({ key: m.__STORAGE_KEY, newValue: serialized } as StorageEvent);
    expect(m.listModelFavorites()).toEqual([
      { uid: 'fav-1', providerId: 'xd', modelId: 'gpt-5.5', agent: 'codex', effort: 'high' },
    ]);
    expect(seen).toHaveBeenCalledTimes(1);

    seen.mockClear();
    onStorage?.({
      key: m.__STORAGE_KEY,
      newValue: JSON.stringify({ uidSeq: 1, items: [] }),
    } as StorageEvent);
    expect(m.listModelFavorites()).toHaveLength(1);
    expect(seen).not.toHaveBeenCalled();

    onStorage?.({ key: `${m.__STORAGE_KEY}:owner-b`, newValue: '{}' } as StorageEvent);
    expect(seen).not.toHaveBeenCalled();
  });

  it('storage 事件:seeded 单独变化也要同步(否则本窗口会重复投种子收藏)', async () => {
    let onStorage: ((event: StorageEvent) => void) | undefined;
    vi.stubGlobal('window', {
      localStorage: memStorage,
      addEventListener: (type: string, listener: EventListenerOrEventListenerObject) => {
        if (type === 'storage' && typeof listener === 'function') {
          onStorage = listener as (event: StorageEvent) => void;
        }
      },
      removeEventListener: vi.fn(),
    });
    vi.resetModules();

    const m = await loadModule();
    const seen = vi.fn();
    m.subscribeModelFavorites(seen);
    m.addModelFavorite({ ...OPUS });
    seen.mockClear();

    const shared = JSON.parse(memStorage.getItem(m.__STORAGE_KEY)!) as Record<string, unknown>;
    memStorage.setItem(m.__STORAGE_KEY, JSON.stringify({ ...shared, seeded: true }));
    onStorage?.({ key: m.__STORAGE_KEY } as StorageEvent);
    expect(seen).toHaveBeenCalledTimes(1);

    m.seedDefaultFavorite({ providerId: 'xd', modelId: 'deepseek-v4-pro', agent: 'codex' });
    expect(m.listModelFavorites().map((item) => item.modelId)).toEqual([OPUS.modelId]);
  });

  it('多窗口交错写入:另一窗口刚加的收藏不被本窗口的陈旧缓存覆盖', async () => {
    const m = await loadModule();
    const mine = m.addModelFavorite({ ...OPUS, effort: 'high' });
    expect(mine).toBe('fav-1');

    memStorage.setItem(
      m.__STORAGE_KEY,
      JSON.stringify({
        uidSeq: 3,
        items: [
          { uid: 'fav-1', ...OPUS, effort: 'high' },
          { uid: 'fav-2', providerId: 'xd', modelId: 'gpt-5.5', agent: 'codex' },
        ],
      }),
    );

    const later = m.addModelFavorite({ ...OPUS, effort: 'low' });
    expect(later).toBe('fav-3');
    const persisted = JSON.parse(memStorage.getItem(m.__STORAGE_KEY) ?? '{}');
    expect(persisted.items.map((i: { uid: string }) => i.uid)).toEqual([
      'fav-1',
      'fav-2',
      'fav-3',
    ]);
    expect(persisted.uidSeq).toBe(4);
  });

  it('多窗口交错:去重按新鲜基底判(另一窗口已存的同配置不再堆一条)', async () => {
    const m = await loadModule();
    m.addModelFavorite({ ...OPUS, effort: 'high' });
    memStorage.setItem(
      m.__STORAGE_KEY,
      JSON.stringify({
        uidSeq: 3,
        items: [
          { uid: 'fav-1', ...OPUS, effort: 'high' },
          { uid: 'fav-2', providerId: 'xd', modelId: 'gpt-5.5', agent: 'codex' },
        ],
      }),
    );
    expect(m.addModelFavorite({ providerId: 'xd', modelId: 'gpt-5.5', agent: 'codex' })).toBe(
      'fav-2',
    );
    const persisted = JSON.parse(memStorage.getItem(m.__STORAGE_KEY) ?? '{}');
    expect(persisted.items).toHaveLength(2);
  });

  it('多窗口交错:删除 / 编辑不抹掉另一窗口刚加的条目', async () => {
    const m = await loadModule();
    m.addModelFavorite({ ...OPUS, effort: 'high' });
    memStorage.setItem(
      m.__STORAGE_KEY,
      JSON.stringify({
        uidSeq: 3,
        items: [
          { uid: 'fav-1', ...OPUS, effort: 'high' },
          { uid: 'fav-2', providerId: 'xd', modelId: 'gpt-5.5', agent: 'codex' },
        ],
      }),
    );
    m.updateModelFavorite('fav-1', { effort: 'low' });
    let persisted = JSON.parse(memStorage.getItem(m.__STORAGE_KEY) ?? '{}');
    expect(persisted.items).toHaveLength(2);
    expect(persisted.items[0].effort).toBe('low');

    m.removeModelFavorite('fav-1');
    persisted = JSON.parse(memStorage.getItem(m.__STORAGE_KEY) ?? '{}');
    expect(persisted.items.map((i: { uid: string }) => i.uid)).toEqual(['fav-2']);
  });

  it('多窗口交错:另一窗口投放的 seeded 标记不被本窗口的写入抹掉', async () => {
    const m = await loadModule();
    m.addModelFavorite({ ...OPUS });
    memStorage.setItem(
      m.__STORAGE_KEY,
      JSON.stringify({
        uidSeq: 3,
        items: [
          { uid: 'fav-1', ...OPUS },
          { uid: 'fav-2', providerId: 'xd', modelId: 'deepseek-v4-pro', agent: 'codex' },
        ],
        seeded: true,
      }),
    );
    m.addModelFavorite({ ...OPUS, effort: 'low' });
    const persisted = JSON.parse(memStorage.getItem(m.__STORAGE_KEY) ?? '{}');
    expect(persisted.seeded).toBe(true);
    expect(persisted.items).toHaveLength(3);
    m.seedDefaultFavorite({ providerId: 'xd', modelId: 'deepseek-v4-pro', agent: 'codex' });
    expect(
      JSON.parse(memStorage.getItem(m.__STORAGE_KEY) ?? '{}').items,
    ).toHaveLength(3);
  });

  it('落盘失败静默吞,内存态仍生效', async () => {
    const m = await loadModule();
    const setItem = vi.spyOn(memStorage, 'setItem').mockImplementationOnce(() => {
      throw new Error('quota exceeded');
    });
    let uid = '';
    expect(() => {
      uid = m.addModelFavorite({ ...OPUS, effort: 'high' });
    }).not.toThrow();
    expect(m.getModelFavorite(uid)).toMatchObject({ effort: 'high' });
    setItem.mockRestore();
  });

  it('无 window(SSR / 非 renderer 环境)时读写不抛', async () => {
    vi.stubGlobal('window', undefined);
    vi.resetModules();
    const m = await loadModule();
    let uid = '';
    expect(() => {
      uid = m.addModelFavorite({ ...OPUS });
    }).not.toThrow();
    expect(m.getModelFavorite(uid)).toBeDefined();
  });

  describe('seedDefaultFavorite(官方默认推荐的一次性种子收藏)', () => {
    const SEED = { providerId: 'xd', modelId: 'deepseek-v4-pro', agent: 'codex' } as const;

    it('收藏为空且从未投放 → 投放一条,即列表首条', async () => {
      const m = await loadModule();
      m.seedDefaultFavorite({ ...SEED });
      const items = m.listModelFavorites();
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject(SEED);
    });

    it('取消种子收藏后不复种(seeded 标记落盘,跨重启仍生效)', async () => {
      let m = await loadModule();
      m.seedDefaultFavorite({ ...SEED });
      const uid = m.listModelFavorites()[0]!.uid;
      m.removeModelFavorite(uid);
      m.seedDefaultFavorite({ ...SEED });
      expect(m.listModelFavorites()).toEqual([]);
      vi.resetModules();
      m = await loadModule();
      m.seedDefaultFavorite({ ...SEED });
      expect(m.listModelFavorites()).toEqual([]);
    });

    it('已有收藏的用户不投放,只落标记(不动用户整理过的列表)', async () => {
      const m = await loadModule();
      m.addModelFavorite({ ...OPUS });
      m.seedDefaultFavorite({ ...SEED });
      const items = m.listModelFavorites();
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject(OPUS);
      m.removeModelFavorite(items[0]!.uid);
      m.seedDefaultFavorite({ ...SEED });
      expect(m.listModelFavorites()).toEqual([]);
    });

    it('后续普通增删不清 seeded 标记(add 落盘后重投仍 no-op)', async () => {
      const m = await loadModule();
      m.seedDefaultFavorite({ ...SEED });
      m.addModelFavorite({ ...OPUS });
      const seedUid = m.listModelFavorites()[0]!.uid;
      m.removeModelFavorite(seedUid);
      m.seedDefaultFavorite({ ...SEED });
      expect(m.listModelFavorites().map((item) => item.modelId)).toEqual([OPUS.modelId]);
    });

    it('非法配置 no-op 且不落标记(下次合法投放仍生效)', async () => {
      const m = await loadModule();
      m.seedDefaultFavorite({ providerId: '', modelId: 'x', agent: 'codex' });
      expect(m.listModelFavorites()).toEqual([]);
      m.seedDefaultFavorite({ ...SEED });
      expect(m.listModelFavorites()).toHaveLength(1);
    });
  });
});

describe('modelFavorites store · 跨 renderer 并发写', () => {
  let locks: MemLockManager;
  let clockOffset = 0;
  let nowSpy: ReturnType<typeof vi.spyOn> | null = null;

  beforeEach(() => {
    locks = new MemLockManager();
    vi.stubGlobal('navigator', { locks });
    clockOffset = 0;
    const realNow = Date.now.bind(Date);
    nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + clockOffset);
  });

  afterEach(() => {
    nowSpy?.mockRestore();
    nowSpy = null;
    memStorage.onWrite = null;
  });

  function afterConcurrencyWindow(): void {
    clockOffset += 30_000;
  }

  async function settleAll(): Promise<void> {
    for (let i = 0; i < 20; i += 1) {
      await locks.settle();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  async function loadTwoWindows() {
    vi.resetModules();
    const a = await import('@/state/modelFavorites');
    vi.resetModules();
    const b = await import('@/state/modelFavorites');
    return { a, b };
  }

  const EMPTY_RAW = JSON.stringify({ uidSeq: 1, items: [] });

  function withStaleRead<T>(raw: string, run: () => T): T {
    const spy = vi.spyOn(memStorage, 'getItem').mockImplementationOnce(() => raw);
    try {
      return run();
    } finally {
      spy.mockRestore();
    }
  }

  function persisted(key: string): { uidSeq: number; items: ModelFavoriteRow[]; seeded?: true } {
    return JSON.parse(memStorage.getItem(key) ?? '{}');
  }
  interface ModelFavoriteRow {
    uid: string;
    providerId: string;
    modelId: string;
    agent: string;
    effort?: string;
    fast?: true;
  }

  it('双窗口并发新增:后写者的整表覆盖被重放补回,两条都在', async () => {
    const { a, b } = await loadTwoWindows();
    const key = a.__STORAGE_KEY;

    const uidA = a.addModelFavorite({ ...OPUS, effort: 'high' });
    expect(uidA).toBe('fav-1');
    const uidB = withStaleRead(EMPTY_RAW, () =>
      b.addModelFavorite({ providerId: 'xd', modelId: 'gpt-5.5', agent: 'codex' }),
    );
    expect(uidB).toBe('fav-1');
    expect(persisted(key).items).toHaveLength(1);

    await locks.settle();
    const items = persisted(key).items;
    expect(items).toHaveLength(2);
    expect(items.map((i) => i.modelId).sort()).toEqual(['claude-opus-4-8', 'gpt-5.5']);
    expect(new Set(items.map((i) => i.uid)).size).toBe(2);
    expect(a.listModelFavorites()).toHaveLength(2);
    expect(b.listModelFavorites()).toHaveLength(2);
  });

  it('A 编辑 + B 删除交错:条目最终不存在(整表写回不再让已删条目复活)', async () => {
    const { a, b } = await loadTwoWindows();
    const key = a.__STORAGE_KEY;
    a.addModelFavorite({ ...OPUS, effort: 'high' });
    a.addModelFavorite({ providerId: 'xd', modelId: 'gpt-5.5', agent: 'codex' });
    await locks.settle();
    const before = memStorage.getItem(key);
    afterConcurrencyWindow();

    b.removeModelFavorite('fav-1');
    withStaleRead(before!, () => a.updateModelFavorite('fav-1', { effort: 'low' }));
    expect(persisted(key).items.map((i) => i.uid)).toEqual(['fav-1', 'fav-2']);

    await locks.settle();
    expect(persisted(key).items.map((i) => i.uid)).toEqual(['fav-2']);
    expect(a.getModelFavorite('fav-1')).toBeUndefined();
    expect(b.getModelFavorite('fav-1')).toBeUndefined();
  });

  it('B 删除 + A 新增交错:新增保留,删除也不被顶回来', async () => {
    const { a, b } = await loadTwoWindows();
    const key = a.__STORAGE_KEY;
    a.addModelFavorite({ ...OPUS, effort: 'high' });
    await locks.settle();
    const before = memStorage.getItem(key);
    afterConcurrencyWindow();

    b.removeModelFavorite('fav-1');
    withStaleRead(before!, () =>
      a.addModelFavorite({ providerId: 'xd', modelId: 'gpt-5.5', agent: 'codex' }),
    );
    await locks.settle();

    const items = persisted(key).items;
    expect(items.map((i) => i.modelId)).toEqual(['gpt-5.5']);
    expect(a.listModelFavorites().map((item) => item.modelId)).toEqual(['gpt-5.5']);
    expect(b.listModelFavorites().map((item) => item.modelId)).toEqual(['gpt-5.5']);
  });

  it('种子收藏并发:标记只落一次,另一窗口同时新增的收藏不被吞', async () => {
    const { a, b } = await loadTwoWindows();
    const key = a.__STORAGE_KEY;

    const uidB = b.addModelFavorite({ ...OPUS });
    withStaleRead(EMPTY_RAW, () =>
      a.seedDefaultFavorite({ providerId: 'xd', modelId: 'deepseek-v4-pro', agent: 'codex' }),
    );
    await locks.settle();

    const state = persisted(key);
    expect(state.seeded).toBe(true);
    expect(state.items.map((i) => i.modelId).sort()).toEqual([
      'claude-opus-4-8',
      'deepseek-v4-pro',
    ]);
    expect(b.getModelFavorite(uidB) ?? b.listModelFavorites().find((i) => i.modelId === OPUS.modelId))
      .toBeTruthy();

    a.seedDefaultFavorite({ providerId: 'xd', modelId: 'deepseek-v4-pro', agent: 'codex' });
    b.seedDefaultFavorite({ providerId: 'xd', modelId: 'deepseek-v4-pro', agent: 'codex' });
    await locks.settle();
    expect(persisted(key).items).toHaveLength(2);
  });

  it('重放与 storage 事件不互相回滚:迟到的旧事件仍被重读挡下', async () => {
    let onStorage: ((event: StorageEvent) => void) | undefined;
    vi.stubGlobal('window', {
      localStorage: memStorage,
      addEventListener: (type: string, listener: EventListenerOrEventListenerObject) => {
        if (type === 'storage' && typeof listener === 'function') {
          onStorage = listener as (event: StorageEvent) => void;
        }
      },
      removeEventListener: vi.fn(),
    });
    vi.resetModules();
    const a = await import('@/state/modelFavorites');
    vi.resetModules();
    const b = await import('@/state/modelFavorites');

    a.addModelFavorite({ ...OPUS, effort: 'high' });
    const stale = memStorage.getItem(a.__STORAGE_KEY);
    withStaleRead(stale!, () =>
      b.addModelFavorite({ providerId: 'xd', modelId: 'gpt-5.5', agent: 'codex' }),
    );
    await locks.settle();
    expect(a.listModelFavorites()).toHaveLength(2);

    const seen = vi.fn();
    a.subscribeModelFavorites(seen);
    onStorage?.({ key: a.__STORAGE_KEY, newValue: stale } as StorageEvent);
    expect(a.listModelFavorites()).toHaveLength(2);
    expect(seen).not.toHaveBeenCalled();
  });

  it('navigator.locks 不可用时跳过重放,行为退回「重读基底 + 整表写回」', async () => {
    vi.stubGlobal('navigator', {});
    vi.resetModules();
    const m = await import('@/state/modelFavorites');
    const uid = m.addModelFavorite({ ...OPUS, effort: 'high' });
    expect(uid).toBe('fav-1');
    expect(m.listModelFavorites()).toHaveLength(1);
    expect(() => m.removeModelFavorite(uid)).not.toThrow();
    expect(m.listModelFavorites()).toEqual([]);
  });

  it('K1 owner 切走不放弃调和:旧分区的并发丢写照样合并', async () => {
    const { a, b } = await loadTwoWindows();
    a.setModelFavoritesOwner('owner-a');
    b.setModelFavoritesOwner('owner-a');
    const key = `${a.__STORAGE_KEY}:owner-a`;

    a.addModelFavorite({ ...OPUS, effort: 'high' });
    withStaleRead(EMPTY_RAW, () =>
      b.addModelFavorite({ providerId: 'xd', modelId: 'gpt-5.5', agent: 'codex' }),
    );
    a.setModelFavoritesOwner(null);
    await settleAll();

    const items = persisted(key).items;
    expect(items.map((i) => i.modelId).sort()).toEqual(['claude-opus-4-8', 'gpt-5.5']);
    expect(a.listModelFavorites()).toEqual([]);
  });

  it('K2 锁前旧基底的迟到覆盖:事件调和把被抹掉的 op 补回,随后静默', async () => {
    installStorageBus();
    const { a, b } = await loadTwoWindows();
    const key = a.__STORAGE_KEY;

    const staleBase = EMPTY_RAW;
    a.addModelFavorite({ ...OPUS, effort: 'high' });
    await settleAll();
    expect(persisted(key).items).toHaveLength(1);

    withStaleRead(staleBase, () =>
      b.addModelFavorite({ providerId: 'xd', modelId: 'gpt-5.5', agent: 'codex' }),
    );
    expect(persisted(key).items.map((i) => i.modelId)).toEqual(['gpt-5.5']);

    await settleAll();
    const items = persisted(key).items;
    expect(items.map((i) => i.modelId).sort()).toEqual(['claude-opus-4-8', 'gpt-5.5']);
    expect(a.listModelFavorites()).toHaveLength(2);
    expect(b.listModelFavorites()).toHaveLength(2);

    const setItem = vi.spyOn(memStorage, 'setItem');
    await settleAll();
    expect(setItem).not.toHaveBeenCalled();
    setItem.mockRestore();
  });

  it('K2 同款:删除被别窗的迟到脏写复活后,事件调和再次断言删除', async () => {
    installStorageBus();
    const { a, b } = await loadTwoWindows();
    const key = a.__STORAGE_KEY;

    a.addModelFavorite({ ...OPUS, effort: 'high' });
    await settleAll();
    const staleBase = memStorage.getItem(key)!;

    a.removeModelFavorite('fav-1');
    await settleAll();
    expect(persisted(key).items).toEqual([]);

    withStaleRead(staleBase, () =>
      b.addModelFavorite({ providerId: 'xd', modelId: 'gpt-5.5', agent: 'codex' }),
    );
    expect(persisted(key).items.map((i) => i.uid)).toContain('fav-1');

    await settleAll();
    expect(persisted(key).items.map((i) => i.modelId)).toEqual(['gpt-5.5']);
    expect(a.getModelFavorite('fav-1')).toBeUndefined();
    expect(b.getModelFavorite('fav-1')).toBeUndefined();
  });

  it('add + update 折叠:调和不会插出第二份副本', async () => {
    installStorageBus();
    const { a, b } = await loadTwoWindows();
    const key = a.__STORAGE_KEY;

    const uid = a.addModelFavorite({ ...OPUS, effort: 'high' });
    a.updateModelFavorite(uid, { effort: 'low', fast: true });
    await settleAll();

    withStaleRead(EMPTY_RAW, () =>
      b.addModelFavorite({ providerId: 'xd', modelId: 'gpt-5.5', agent: 'codex' }),
    );
    await settleAll();

    const items = persisted(key).items;
    expect(items).toHaveLength(2);
    const restored = items.find((i) => i.modelId === OPUS.modelId);
    expect(restored).toMatchObject({ effort: 'low', fast: true });
  });

  it('op-log 容量上限:超出上限后只有最近的 100 条参与调和', async () => {
    installStorageBus();
    const { a, b } = await loadTwoWindows();
    const key = a.__STORAGE_KEY;

    const total = 120;
    for (let i = 0; i < total; i += 1) {
      a.addModelFavorite({ providerId: 'xd', modelId: `m-${i}`, agent: 'codex' });
    }
    await settleAll();
    expect(persisted(key).items).toHaveLength(total);

    withStaleRead(EMPTY_RAW, () =>
      b.addModelFavorite({ providerId: 'xd', modelId: 'gpt-5.5', agent: 'codex' }),
    );
    await settleAll();

    const restored = persisted(key)
      .items.map((i) => i.modelId)
      .filter((id) => id.startsWith('m-'));
    expect(restored).toHaveLength(100);
    expect(restored).toContain(`m-${total - 1}`);
    expect(restored).not.toContain('m-0');
    expect(restored).not.toContain('m-19');
    expect(restored).toContain('m-20');
  });
});
