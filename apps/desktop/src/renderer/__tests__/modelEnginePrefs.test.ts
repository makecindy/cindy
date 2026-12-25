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
    const run = prev.then(
      async () => {
        await cb();
      },
      async () => {
        await cb();
      },
    );
    this.chains.set(name, run.catch(() => {}));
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

async function loadModule() {
  return await import('@/state/modelEnginePrefs');
}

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

describe('modelEnginePrefs store', () => {
  it('默认空表:没有 override ⇒ 跟随推荐(返回 undefined)', async () => {
    const m = await loadModule();
    expect(m.getModelEngineOverride('anthropic', 'claude-opus-4-8')).toBeUndefined();
    expect(m.hasModelEngineOverride('anthropic', 'claude-opus-4-8')).toBe(false);
    expect(m.hasAnyModelEngineOverride()).toBe(false);
    expect(memStorage.getItem(m.__STORAGE_KEY)).toBeNull();
  });

  it('restores the chosen plugin per provider and model until replaced by a built-in engine', async () => {
    const first = await loadModule();
    first.setModelEngineOverride('qc', 'neon', 'pi');
    first.setModelPluginPreference('qc', 'neon', 'gemini:cli', 'high');
    first.setModelPluginPreference('qc', 'carbon', 'other:cli', null);
    vi.resetModules();
    const next = await loadModule();
    expect(next.getModelPluginPreference('qc', 'neon')).toEqual({ pluginKey: 'gemini:cli', effort: 'high' });
    expect(next.getModelPluginPreference('other', 'neon')).toBeUndefined();
    expect(next.getModelEngineOverride('qc', 'neon')).toBeUndefined();
    next.setModelEnginePrefsOwner('other');
    expect(next.getModelPluginPreference('qc', 'neon')).toBeUndefined();
    next.setModelEnginePrefsOwner(null);
    next.setModelEngineOverride('qc', 'neon', 'pi');
    expect(next.getModelPluginPreference('qc', 'neon')).toBeUndefined();
    expect(next.getModelPluginPreference('qc', 'carbon')).toEqual({ pluginKey: 'other:cli' });
    next.clearModelEngineOverride('qc', 'carbon');
    expect(next.getModelPluginPreference('qc', 'carbon')).toBeUndefined();
  });

  it('set/get 往返 + 同步落盘 + 跨重启恢复', async () => {
    const m1 = await loadModule();
    m1.setModelEngineOverride('xd', 'gpt-5.5', 'cc');
    expect(m1.getModelEngineOverride('xd', 'gpt-5.5')).toBe('cc');
    expect(m1.hasModelEngineOverride('xd', 'gpt-5.5')).toBe(true);
    expect(m1.hasAnyModelEngineOverride()).toBe(true);
    expect(JSON.parse(memStorage.getItem(m1.__STORAGE_KEY) ?? '{}')).toEqual({
      'xd:gpt-5.5': { agent: 'cc' },
    });

    vi.resetModules();
    const m2 = await loadModule();
    expect(m2.getModelEngineOverride('xd', 'gpt-5.5')).toBe('cc');
  });

  it('同一模型在不同来源下互不覆盖', async () => {
    const m = await loadModule();
    m.setModelEngineOverride('xd', 'gpt-5.5', 'cc');
    m.setModelEngineOverride('openai', 'gpt-5.5', 'codex');
    expect(m.getModelEngineOverride('xd', 'gpt-5.5')).toBe('cc');
    expect(m.getModelEngineOverride('openai', 'gpt-5.5')).toBe('codex');
  });

  it('clear = 删 override(恢复推荐),不是写推荐值快照', async () => {
    const m = await loadModule();
    m.setModelEngineOverride('anthropic', 'claude-opus-4-8', 'pi');
    m.clearModelEngineOverride('anthropic', 'claude-opus-4-8');

    expect(m.getModelEngineOverride('anthropic', 'claude-opus-4-8')).toBeUndefined();
    expect(m.hasModelEngineOverride('anthropic', 'claude-opus-4-8')).toBe(false);
    const persisted = JSON.parse(memStorage.getItem(m.__STORAGE_KEY) ?? '{}') as Record<
      string,
      unknown
    >;
    expect('anthropic:claude-opus-4-8' in persisted).toBe(false);

    vi.resetModules();
    const m2 = await loadModule();
    expect(m2.getModelEngineOverride('anthropic', 'claude-opus-4-8')).toBeUndefined();
  });

  it('clear 只删目标条目,不动其它模型的 override', async () => {
    const m = await loadModule();
    m.setModelEngineOverride('xd', 'gpt-5.5', 'cc');
    m.setModelEngineOverride('xd', 'claude-sonnet-5', 'pi');
    m.clearModelEngineOverride('xd', 'gpt-5.5');
    expect(m.getModelEngineOverride('xd', 'gpt-5.5')).toBeUndefined();
    expect(m.getModelEngineOverride('xd', 'claude-sonnet-5')).toBe('pi');
  });

  it("providerId 保留位 '*' 读写两侧都拒绝", async () => {
    const m = await loadModule();
    m.setModelEngineOverride('*', 'gpt-5.5', 'codex');
    expect(m.getModelEngineOverride('*', 'gpt-5.5')).toBeUndefined();
    expect(memStorage.getItem(m.__STORAGE_KEY)).toBeNull();

    m.setModelEngineOverride('xd', 'gpt-5.5', 'codex');
    expect(m.getModelEngineOverride('*', 'gpt-5.5')).toBeUndefined();
    m.clearModelEngineOverride('*', 'gpt-5.5');
    expect(m.getModelEngineOverride('xd', 'gpt-5.5')).toBe('codex');
  });

  it('空 providerId / modelId / 未知引擎的写入被静默忽略', async () => {
    const m = await loadModule();
    m.setModelEngineOverride('', 'gpt-5.5', 'cc');
    m.setModelEngineOverride('xd', '', 'cc');
    m.setModelEngineOverride('xd', 'gpt-5.5', 'orca' as never);
    expect(memStorage.getItem(m.__STORAGE_KEY)).toBeNull();
    expect(m.getModelEngineOverride('xd', 'gpt-5.5')).toBeUndefined();
  });

  it('sanitize:损坏 / 非法条目静默丢弃,合法条目保留', async () => {
    const { __STORAGE_KEY } = await import('@/state/modelEnginePrefs');
    vi.resetModules();
    memStorage.setItem(
      __STORAGE_KEY,
      JSON.stringify({
        'xd:gpt-5.5': { agent: 'cc' },
        'xd:legacy-orca': { agent: 'orca' },
        'xd:bad-shape': 'codex',
        'xd:null-entry': null,
        'xd:no-agent': { effort: 'high' },
        '': { agent: 'cc' },
      }),
    );
    const m = await loadModule();
    expect(m.getModelEngineOverride('xd', 'gpt-5.5')).toBe('cc');
    expect(m.getModelEngineOverride('xd', 'legacy-orca')).toBeUndefined();
    expect(m.getModelEngineOverride('xd', 'bad-shape')).toBeUndefined();
    expect(m.getModelEngineOverride('xd', 'null-entry')).toBeUndefined();
    expect(m.getModelEngineOverride('xd', 'no-agent')).toBeUndefined();
  });

  it('sanitize:整份 JSON 非对象 / 解析失败 → 空表,不抛', async () => {
    const { __STORAGE_KEY } = await import('@/state/modelEnginePrefs');
    vi.resetModules();
    memStorage.setItem(__STORAGE_KEY, '["not","a","map"]');
    const m1 = await loadModule();
    expect(m1.getModelEngineOverride('xd', 'gpt-5.5')).toBeUndefined();

    vi.resetModules();
    memStorage.setItem(__STORAGE_KEY, '{ broken json');
    const m2 = await loadModule();
    expect(m2.getModelEngineOverride('xd', 'gpt-5.5')).toBeUndefined();
  });

  it('dataOwnerId 分区:两个账号各读各的桶', async () => {
    const m = await loadModule();
    m.setModelEnginePrefsOwner('owner-a');
    m.setModelEngineOverride('xd', 'gpt-5.5', 'cc');

    m.setModelEnginePrefsOwner('owner-b');
    expect(m.getModelEngineOverride('xd', 'gpt-5.5')).toBeUndefined();
    m.setModelEngineOverride('xd', 'gpt-5.5', 'codex');
    expect(m.getModelEngineOverride('xd', 'gpt-5.5')).toBe('codex');

    m.setModelEnginePrefsOwner('owner-a');
    expect(m.getModelEngineOverride('xd', 'gpt-5.5')).toBe('cc');

    expect(memStorage.keys().sort()).toEqual([
      `${m.__STORAGE_KEY}:owner-a`,
      `${m.__STORAGE_KEY}:owner-b`,
    ]);
    m.setModelEnginePrefsOwner(null);
    expect(m.getModelEngineOverride('xd', 'gpt-5.5')).toBeUndefined();
  });

  it('切换 owner 通知订阅者', async () => {
    const m = await loadModule();
    const seen = vi.fn();
    m.subscribeModelEnginePrefs(seen);
    m.setModelEnginePrefsOwner('owner-a');
    expect(seen).toHaveBeenCalledTimes(1);
    m.setModelEnginePrefsOwner('owner-a');
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it('订阅者在写入时收到通知,同值写入短路', async () => {
    const m = await loadModule();
    const seen = vi.fn();
    const unsubscribe = m.subscribeModelEnginePrefs(seen);
    m.setModelEngineOverride('xd', 'gpt-5.5', 'cc');
    expect(seen).toHaveBeenCalledTimes(1);
    m.setModelEngineOverride('xd', 'gpt-5.5', 'cc');
    expect(seen).toHaveBeenCalledTimes(1);
    m.clearModelEngineOverride('xd', 'gpt-5.5');
    expect(seen).toHaveBeenCalledTimes(2);
    m.clearModelEngineOverride('xd', 'gpt-5.5');
    expect(seen).toHaveBeenCalledTimes(2);
    unsubscribe();
    m.setModelEngineOverride('xd', 'gpt-5.5', 'pi');
    expect(seen).toHaveBeenCalledTimes(2);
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
    m.subscribeModelEnginePrefs(seen);

    const serialized = JSON.stringify({ 'xd:gpt-5.5': { agent: 'pi' } });
    memStorage.setItem(m.__STORAGE_KEY, serialized);
    onStorage?.({ key: m.__STORAGE_KEY, newValue: serialized } as StorageEvent);
    expect(m.getModelEngineOverride('xd', 'gpt-5.5')).toBe('pi');
    expect(seen).toHaveBeenCalledTimes(1);

    seen.mockClear();
    onStorage?.({
      key: m.__STORAGE_KEY,
      newValue: JSON.stringify({ 'xd:gpt-5.5': { agent: 'codex' } }),
    } as StorageEvent);
    expect(m.getModelEngineOverride('xd', 'gpt-5.5')).toBe('pi');
    expect(seen).not.toHaveBeenCalled();

    memStorage.setItem('unrelated', 'x');
    onStorage?.({ key: 'unrelated', newValue: 'x' } as StorageEvent);
    expect(seen).not.toHaveBeenCalled();
  });

  it('storage 事件按 owner 分区过滤:另一账号桶的变更不影响当前 owner', async () => {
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
    m.setModelEnginePrefsOwner('owner-a');
    m.setModelEngineOverride('xd', 'gpt-5.5', 'cc');
    const seen = vi.fn();
    m.subscribeModelEnginePrefs(seen);

    const otherKey = `${m.__STORAGE_KEY}:owner-b`;
    memStorage.setItem(otherKey, JSON.stringify({ 'xd:gpt-5.5': { agent: 'pi' } }));
    onStorage?.({ key: otherKey, newValue: memStorage.getItem(otherKey) } as StorageEvent);
    expect(seen).not.toHaveBeenCalled();
    expect(m.getModelEngineOverride('xd', 'gpt-5.5')).toBe('cc');
  });

  it('多窗口交错写入:另一窗口的新记录不被本窗口的陈旧缓存覆盖', async () => {
    const m = await loadModule();
    m.setModelEngineOverride('xd', 'gpt-5.5', 'cc');

    memStorage.setItem(
      m.__STORAGE_KEY,
      JSON.stringify({
        'xd:gpt-5.5': { agent: 'cc' },
        'anthropic:claude-opus-5': { agent: 'codex' },
      }),
    );

    m.setModelEngineOverride('openai', 'gpt-5.6', 'pi');
    expect(JSON.parse(memStorage.getItem(m.__STORAGE_KEY) ?? '{}')).toEqual({
      'xd:gpt-5.5': { agent: 'cc' },
      'anthropic:claude-opus-5': { agent: 'codex' },
      'openai:gpt-5.6': { agent: 'pi' },
    });
  });

  it('多窗口交错:clear 只删点名那条,不连带抹掉另一窗口刚加的记录', async () => {
    const m = await loadModule();
    m.setModelEngineOverride('xd', 'gpt-5.5', 'cc');
    memStorage.setItem(
      m.__STORAGE_KEY,
      JSON.stringify({
        'xd:gpt-5.5': { agent: 'cc' },
        'anthropic:claude-opus-5': { agent: 'codex' },
      }),
    );
    m.clearModelEngineOverride('xd', 'gpt-5.5');
    expect(JSON.parse(memStorage.getItem(m.__STORAGE_KEY) ?? '{}')).toEqual({
      'anthropic:claude-opus-5': { agent: 'codex' },
    });
  });

  it('多窗口交错:另一窗口已写成同值时,本窗口短路不再落盘(不制造回滚窗口)', async () => {
    const m = await loadModule();
    m.setModelEngineOverride('xd', 'gpt-5.5', 'cc');
    memStorage.setItem(
      m.__STORAGE_KEY,
      JSON.stringify({
        'xd:gpt-5.5': { agent: 'pi' },
        'anthropic:claude-opus-5': { agent: 'codex' },
      }),
    );
    m.setModelEngineOverride('xd', 'gpt-5.5', 'pi');
    expect(JSON.parse(memStorage.getItem(m.__STORAGE_KEY) ?? '{}')).toEqual({
      'xd:gpt-5.5': { agent: 'pi' },
      'anthropic:claude-opus-5': { agent: 'codex' },
    });
  });

  it('落盘失败静默吞,内存态仍生效', async () => {
    const m = await loadModule();
    const setItem = vi.spyOn(memStorage, 'setItem').mockImplementationOnce(() => {
      throw new Error('quota exceeded');
    });
    expect(() => m.setModelEngineOverride('xd', 'gpt-5.5', 'cc')).not.toThrow();
    expect(m.getModelEngineOverride('xd', 'gpt-5.5')).toBe('cc');
    setItem.mockRestore();
  });

  it('无 window(SSR / 非 renderer 环境)时读写不抛', async () => {
    vi.stubGlobal('window', undefined);
    vi.resetModules();
    const m = await loadModule();
    expect(() => m.setModelEngineOverride('xd', 'gpt-5.5', 'cc')).not.toThrow();
    expect(m.getModelEngineOverride('xd', 'gpt-5.5')).toBe('cc');
  });
});

describe('modelEnginePrefs store · 跨 renderer 并发写', () => {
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
    const a = await import('@/state/modelEnginePrefs');
    vi.resetModules();
    const b = await import('@/state/modelEnginePrefs');
    return { a, b };
  }

  function withStaleRead<T>(raw: string, run: () => T): T {
    const spy = vi.spyOn(memStorage, 'getItem').mockImplementationOnce(() => raw);
    try {
      return run();
    } finally {
      spy.mockRestore();
    }
  }

  function persisted(key: string): Record<string, { agent: string }> {
    return JSON.parse(memStorage.getItem(key) ?? '{}');
  }

  it('双窗口并发写不同模型:后写者的整表覆盖被重放补回,两条都在', async () => {
    const { a, b } = await loadTwoWindows();
    const key = a.__STORAGE_KEY;

    a.setModelEngineOverride('xd', 'gpt-5.5', 'cc');
    withStaleRead('{}', () => b.setModelEngineOverride('anthropic', 'claude-opus-5', 'pi'));
    expect(Object.keys(persisted(key))).toEqual(['anthropic:claude-opus-5']);

    await locks.settle();
    expect(persisted(key)).toEqual({
      'xd:gpt-5.5': { agent: 'cc' },
      'anthropic:claude-opus-5': { agent: 'pi' },
    });
    expect(a.getModelEngineOverride('anthropic', 'claude-opus-5')).toBe('pi');
    expect(b.getModelEngineOverride('xd', 'gpt-5.5')).toBe('cc');
  });

  it('A 改别的模型 + B 恢复推荐交错:被删的 override 不复活', async () => {
    const { a, b } = await loadTwoWindows();
    const key = a.__STORAGE_KEY;
    a.setModelEngineOverride('xd', 'gpt-5.5', 'cc');
    await locks.settle();
    const before = memStorage.getItem(key) ?? '{}';
    afterConcurrencyWindow();

    b.clearModelEngineOverride('xd', 'gpt-5.5');
    withStaleRead(before, () => a.setModelEngineOverride('openai', 'gpt-5.6', 'codex'));
    expect(persisted(key)['xd:gpt-5.5']).toEqual({ agent: 'cc' });

    await locks.settle();
    expect(persisted(key)).toEqual({ 'openai:gpt-5.6': { agent: 'codex' } });
    expect(a.getModelEngineOverride('xd', 'gpt-5.5')).toBeUndefined();
    expect(b.getModelEngineOverride('openai', 'gpt-5.6')).toBe('codex');
  });

  it('两个窗口改同一模型:后一次显式选择胜出,不出现「写了没生效」', async () => {
    const { a, b } = await loadTwoWindows();
    const key = a.__STORAGE_KEY;
    a.setModelEngineOverride('xd', 'gpt-5.5', 'cc');
    withStaleRead('{}', () => b.setModelEngineOverride('xd', 'gpt-5.5', 'pi'));
    await locks.settle();
    expect(persisted(key)).toEqual({ 'xd:gpt-5.5': { agent: 'pi' } });
    expect(b.getModelEngineOverride('xd', 'gpt-5.5')).toBe('pi');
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
    const a = await import('@/state/modelEnginePrefs');
    vi.resetModules();
    const b = await import('@/state/modelEnginePrefs');

    a.setModelEngineOverride('xd', 'gpt-5.5', 'cc');
    const stale = memStorage.getItem(a.__STORAGE_KEY) ?? '{}';
    withStaleRead(stale, () => b.setModelEngineOverride('openai', 'gpt-5.6', 'codex'));
    await locks.settle();
    expect(a.getModelEngineOverride('openai', 'gpt-5.6')).toBe('codex');

    const seen = vi.fn();
    a.subscribeModelEnginePrefs(seen);
    onStorage?.({ key: a.__STORAGE_KEY, newValue: stale } as StorageEvent);
    expect(a.getModelEngineOverride('openai', 'gpt-5.6')).toBe('codex');
    expect(seen).not.toHaveBeenCalled();
  });

  it('navigator.locks 不可用时跳过重放,行为退回「重读基底 + 整表写回」', async () => {
    vi.stubGlobal('navigator', {});
    vi.resetModules();
    const m = await loadModule();
    expect(() => m.setModelEngineOverride('xd', 'gpt-5.5', 'cc')).not.toThrow();
    expect(m.getModelEngineOverride('xd', 'gpt-5.5')).toBe('cc');
    m.clearModelEngineOverride('xd', 'gpt-5.5');
    expect(m.getModelEngineOverride('xd', 'gpt-5.5')).toBeUndefined();
  });

  it('K1 owner 切走不放弃调和:旧分区的并发丢写照样合并', async () => {
    const { a, b } = await loadTwoWindows();
    a.setModelEnginePrefsOwner('owner-a');
    b.setModelEnginePrefsOwner('owner-a');
    const key = `${a.__STORAGE_KEY}:owner-a`;

    a.setModelEngineOverride('xd', 'gpt-5.5', 'cc');
    withStaleRead('{}', () => b.setModelEngineOverride('anthropic', 'claude-opus-5', 'pi'));
    a.setModelEnginePrefsOwner(null);
    await settleAll();

    expect(persisted(key)).toEqual({
      'xd:gpt-5.5': { agent: 'cc' },
      'anthropic:claude-opus-5': { agent: 'pi' },
    });
    expect(a.getModelEngineOverride('xd', 'gpt-5.5')).toBeUndefined();
  });

  it('K2 锁前旧基底的迟到覆盖:事件调和把被抹掉的 override 补回,随后静默', async () => {
    installStorageBus();
    const { a, b } = await loadTwoWindows();
    const key = a.__STORAGE_KEY;

    a.setModelEngineOverride('xd', 'gpt-5.5', 'cc');
    await settleAll();
    withStaleRead('{}', () => b.setModelEngineOverride('anthropic', 'claude-opus-5', 'pi'));
    expect(persisted(key)).toEqual({ 'anthropic:claude-opus-5': { agent: 'pi' } });

    await settleAll();
    expect(persisted(key)).toEqual({
      'xd:gpt-5.5': { agent: 'cc' },
      'anthropic:claude-opus-5': { agent: 'pi' },
    });
    expect(a.getModelEngineOverride('anthropic', 'claude-opus-5')).toBe('pi');
    expect(b.getModelEngineOverride('xd', 'gpt-5.5')).toBe('cc');

    const setItem = vi.spyOn(memStorage, 'setItem');
    await settleAll();
    expect(setItem).not.toHaveBeenCalled();
    setItem.mockRestore();
  });

  it('K2 同款:恢复推荐被别窗的迟到脏写复活后,事件调和再次删掉它', async () => {
    installStorageBus();
    const { a, b } = await loadTwoWindows();
    const key = a.__STORAGE_KEY;

    a.setModelEngineOverride('xd', 'gpt-5.5', 'cc');
    await settleAll();
    const staleBase = memStorage.getItem(key) ?? '{}';

    a.clearModelEngineOverride('xd', 'gpt-5.5');
    expect(persisted(key)).toEqual({});

    withStaleRead(staleBase, () => b.setModelEngineOverride('openai', 'gpt-5.6', 'codex'));
    expect(persisted(key)['xd:gpt-5.5']).toEqual({ agent: 'cc' });

    await settleAll();
    expect(persisted(key)).toEqual({ 'openai:gpt-5.6': { agent: 'codex' } });
    expect(a.getModelEngineOverride('xd', 'gpt-5.5')).toBeUndefined();
    expect(b.getModelEngineOverride('xd', 'gpt-5.5')).toBeUndefined();
  });
});


describe('alias engine preference batch', () => {
  it('writes and deletes all raw IDs while retaining other models', async () => {
    const m = await loadModule();
    m.setModelEngineOverride('p', 'other', 'pi');
    expect(m.editModelEngineOverrides('p', [{ modelId: 'old', agent: 'codex' }, { modelId: 'new', agent: 'codex' }])).toBe(true);
    expect(m.getModelEngineOverride('p', 'old')).toBe('codex');
    expect(m.getModelEngineOverride('p', 'new')).toBe('codex');
    expect(m.editModelEngineOverrides('p', [{ modelId: 'old' }, { modelId: 'new' }])).toBe(true);
    expect(m.getModelEngineOverride('p', 'old')).toBeUndefined();
    expect(m.getModelEngineOverride('p', 'new')).toBeUndefined();
    expect(m.getModelEngineOverride('p', 'other')).toBe('pi');
  });
  it('does not partly update memory when storage fails', async () => {
    const m = await loadModule();
    m.setModelEngineOverride('p', 'old', 'pi');
    vi.spyOn(memStorage, 'setItem').mockImplementation(() => { throw new Error('quota'); });
    expect(m.editModelEngineOverrides('p', [{ modelId: 'old', agent: 'codex' }, { modelId: 'new', agent: 'codex' }])).toBe(false);
    expect(m.getModelEngineOverride('p', 'old')).toBe('pi');
    expect(m.getModelEngineOverride('p', 'new')).toBeUndefined();
  });
});
