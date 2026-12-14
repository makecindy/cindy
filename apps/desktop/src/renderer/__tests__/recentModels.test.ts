import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';

import * as recentModels from '@/state/recentModels';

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
}

let memStorage: MemLocalStorage;

beforeEach(() => {
  memStorage = new MemLocalStorage();
  vi.stubGlobal('window', { localStorage: memStorage });
  vi.stubGlobal('localStorage', memStorage);
  recentModels.__resetForTest();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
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

function installLocks(): void {
  const tails = new Map<string, Promise<unknown>>();
  vi.stubGlobal('navigator', {
    locks: {
      request: (name: string, callback: () => unknown) => {
        const previous = tails.get(name) ?? Promise.resolve();
        const run = previous.then(() => callback());
        tails.set(
          name,
          run.catch(() => undefined),
        );
        return run;
      },
    },
  });
}

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

async function loadModule() {
  recentModels.__resetForTest();
  return recentModels;
}

const OPUS = { providerId: 'anthropic', modelId: 'claude-opus-5', agent: 'cc' } as const;
const SOL = { providerId: 'openai', modelId: 'gpt-5.6-sol', agent: 'codex' } as const;

describe('recentModels store', () => {
  it('默认空列表,不落盘', async () => {
    const m = await loadModule();
    expect(m.listRecentModels()).toEqual([]);
    expect(memStorage.getItem(m.__STORAGE_KEY)).toBeNull();
  });

  it('记录后倒序陈列,重复记录移到最前并更新时间', async () => {
    const m = await loadModule();
    m.recordRecentModel(OPUS, 1000);
    m.recordRecentModel(SOL, 2000);
    expect(m.listRecentModels().map((item) => item.modelId)).toEqual([
      'gpt-5.6-sol',
      'claude-opus-5',
    ]);

    m.recordRecentModel(OPUS, 3000);
    const items = m.listRecentModels();
    expect(items.map((item) => item.modelId)).toEqual(['claude-opus-5', 'gpt-5.6-sol']);
    expect(items[0]?.usedAt).toBe(3000);
    expect(items).toHaveLength(2);
  });

  it('按副本身份去重:同一模型的不同配置各占一行', async () => {
    const m = await loadModule();
    m.recordRecentModel(OPUS, 1000);
    m.recordRecentModel({ ...OPUS, effort: 'high' }, 2000);
    m.recordRecentModel({ ...OPUS, fast: true }, 3000);
    const items = m.listRecentModels();
    expect(items).toHaveLength(3);
    expect(items.map((item) => `${item.effort ?? '-'}${item.fast ? '+fast' : ''}`)).toEqual([
      '-+fast',
      'high',
      '-',
    ]);
    m.recordRecentModel({ ...OPUS, effort: 'high' }, 4000);
    expect(m.listRecentModels()).toHaveLength(3);
    expect(m.listRecentModels()[0]).toMatchObject({ effort: 'high', usedAt: 4000 });
  });

  it('落盘内容与列表一致,可跨重启恢复(同一 key 重读)', async () => {
    const m = await loadModule();
    m.recordRecentModel(OPUS, 1000);
    const persisted = JSON.parse(memStorage.getItem(m.__STORAGE_KEY) as string) as {
      items: Array<{ modelId: string; usedAt: number }>;
    };
    expect(persisted.items).toEqual([
      { providerId: 'anthropic', modelId: 'claude-opus-5', agent: 'cc', usedAt: 1000 },
    ]);
    m.__resetForTest();
    memStorage.setItem(
      m.__STORAGE_KEY,
      JSON.stringify({
        items: [{ providerId: 'anthropic', modelId: 'claude-opus-5', agent: 'cc', usedAt: 1000 }],
      }),
    );
    expect(m.listRecentModels().map((item) => item.modelId)).toEqual(['claude-opus-5']);
  });

  it('非法入参静默 no-op,不写脏数据', async () => {
    const m = await loadModule();
    m.recordRecentModel({ providerId: '*', modelId: 'x', agent: 'cc' }, 1);
    m.recordRecentModel({ providerId: 'anthropic', modelId: '', agent: 'cc' }, 1);
    m.recordRecentModel({ providerId: 'anthropic', modelId: 'claude-opus-5', agent: 'nope' } as never, 1);
    m.recordRecentModel({ ...OPUS }, Number.NaN);
    expect(m.listRecentModels()).toEqual([]);
    expect(memStorage.getItem(m.__STORAGE_KEY)).toBeNull();
  });

  it('时钟回拨:更旧的 usedAt 不把已有记录的时间往回拧', async () => {
    const m = await loadModule();
    m.recordRecentModel(OPUS, 5000);
    m.recordRecentModel(OPUS, 1000);
    expect(m.listRecentModels()[0]?.usedAt).toBe(5000);
  });

  it('容量裁剪:只保留最近 RECENT_MODELS_KEEP 条', async () => {
    const m = await loadModule();
    for (let i = 0; i < m.RECENT_MODELS_KEEP + 5; i += 1) {
      m.recordRecentModel({ providerId: 'anthropic', modelId: `m-${i}`, agent: 'cc' }, 1000 + i);
    }
    const items = m.listRecentModels();
    expect(items).toHaveLength(m.RECENT_MODELS_KEEP);
    expect(items[0]?.modelId).toBe(`m-${m.RECENT_MODELS_KEEP + 4}`);
    expect(items[items.length - 1]?.modelId).toBe('m-5');
  });

  it('sanitize:损坏 / 越界条目丢弃,重复副本取最新,排序倒序', async () => {
    const m = await loadModule();
    memStorage.setItem(
      m.__STORAGE_KEY,
      JSON.stringify({
        items: [
          null,
          'nope',
          { providerId: '*', modelId: 'reserved', agent: 'cc', usedAt: 9 },
          { providerId: 'anthropic', modelId: '', agent: 'cc', usedAt: 9 },
          { providerId: 'anthropic', modelId: 'claude-opus-5', agent: 'nope', usedAt: 9 },
          { providerId: 'anthropic', modelId: 'claude-opus-5', agent: 'cc', usedAt: 'oops' },
          { providerId: 'anthropic', modelId: 'claude-opus-5', agent: 'cc', usedAt: 100 },
          { providerId: 'anthropic', modelId: 'claude-opus-5', agent: 'cc', usedAt: 300 },
          { providerId: 'anthropic', modelId: 'claude-opus-5', agent: 'cc', effort: 'high', usedAt: 200 },
        ],
      }),
    );
    expect(m.listRecentModels()).toEqual([
      { providerId: 'anthropic', modelId: 'claude-opus-5', agent: 'cc', usedAt: 300 },
      { providerId: 'anthropic', modelId: 'claude-opus-5', agent: 'cc', effort: 'high', usedAt: 200 },
    ]);
  });

  it('写失败后再写成功:磁盘旧快照不能把只存在内存里的那条顶掉', async () => {
    const m = await loadModule();
    m.recordRecentModel(OPUS, 1000);
    vi.spyOn(memStorage, 'setItem').mockImplementationOnce(() => {
      throw new Error('quota');
    });
    m.recordRecentModel(SOL, 2000);
    expect(m.listRecentModels().map((item) => item.modelId)).toEqual([
      'gpt-5.6-sol',
      'claude-opus-5',
    ]);
    m.recordRecentModel({ providerId: 'anthropic', modelId: 'claude-sonnet-5', agent: 'cc' }, 3000);
    expect(
      m
        .listRecentModels()
        .map((item) => item.modelId)
        .sort(),
    ).toEqual(['claude-opus-5', 'claude-sonnet-5', 'gpt-5.6-sol']);
    const persisted = JSON.parse(memStorage.getItem(m.__STORAGE_KEY) as string) as {
      items: Array<{ modelId: string }>;
    };
    expect(persisted.items.map((item) => item.modelId).sort()).toEqual([
      'claude-opus-5',
      'claude-sonnet-5',
      'gpt-5.6-sol',
    ]);
  });

  it('跨窗口迟到覆盖:锁内重放 op-log 把本窗的记录重新断言(两份都留;重复调和幂等)', async () => {
    installLocks();
    installStorageBus();
    const m = await loadModule();
    m.recordRecentModel(OPUS, 1000);
    memStorage.setItem(
      m.__STORAGE_KEY,
      JSON.stringify({
        items: [{ providerId: 'openai', modelId: 'gpt-5.6-sol', agent: 'codex', usedAt: 2000 }],
      }),
    );
    await flushAsync();
    expect(m.listRecentModels().map((item) => item.modelId)).toEqual([
      'gpt-5.6-sol',
      'claude-opus-5',
    ]);
    const diskBefore = memStorage.getItem(m.__STORAGE_KEY);
    memStorage.setItem(
      m.__STORAGE_KEY,
      JSON.stringify({
        items: [
          { providerId: 'openai', modelId: 'gpt-5.6-sol', agent: 'codex', usedAt: 2000 },
          { providerId: 'anthropic', modelId: 'claude-opus-5', agent: 'cc', usedAt: 1000 },
        ],
      }),
    );
    await flushAsync();
    expect(memStorage.getItem(m.__STORAGE_KEY)).toBe(diskBefore);
    expect(m.listRecentModels()).toHaveLength(2);
  });

  it('切换 owner 后旧分区仍按原 key 调和,不写进新分区', async () => {
    installLocks();
    installStorageBus();
    const m = await loadModule();
    m.setRecentModelsOwner('user-a');
    const keyA = `${m.__STORAGE_KEY}:user-a`;
    m.recordRecentModel(OPUS, 1000);
    m.setRecentModelsOwner('user-b');
    memStorage.setItem(
      keyA,
      JSON.stringify({
        items: [{ providerId: 'openai', modelId: 'gpt-5.6-sol', agent: 'codex', usedAt: 2000 }],
      }),
    );
    await flushAsync();
    const persistedA = JSON.parse(memStorage.getItem(keyA) as string) as {
      items: Array<{ modelId: string }>;
    };
    expect(persistedA.items.map((item) => item.modelId).sort()).toEqual([
      'claude-opus-5',
      'gpt-5.6-sol',
    ]);
    expect(memStorage.getItem(`${m.__STORAGE_KEY}:user-b`)).toBeNull();
    expect(m.listRecentModels()).toEqual([]);
  });

  it('storage 事件重读真相,且不采信迟到的旧事件', async () => {
    installStorageBus();
    const m = await loadModule();
    m.recordRecentModel(OPUS, 1000);
    memStorage.setItem(
      m.__STORAGE_KEY,
      JSON.stringify({
        items: [
          { providerId: 'openai', modelId: 'gpt-5.6-sol', agent: 'codex', usedAt: 2000 },
          { providerId: 'anthropic', modelId: 'claude-opus-5', agent: 'cc', usedAt: 1000 },
        ],
      }),
    );
    await Promise.resolve();
    expect(m.listRecentModels().map((item) => item.modelId)).toEqual([
      'gpt-5.6-sol',
      'claude-opus-5',
    ]);
  });

  it('落盘失败静默吞,内存态仍生效', async () => {
    const m = await loadModule();
    vi.spyOn(memStorage, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    expect(() => m.recordRecentModel(OPUS, 1000)).not.toThrow();
    expect(m.listRecentModels().map((item) => item.modelId)).toEqual(['claude-opus-5']);
  });

  it('dataOwnerId 分区隔离:切号后各读各的', async () => {
    const m = await loadModule();
    m.setRecentModelsOwner('user-a');
    m.recordRecentModel(OPUS, 1000);
    m.setRecentModelsOwner('user-b');
    expect(m.listRecentModels()).toEqual([]);
    m.recordRecentModel(SOL, 2000);
    m.setRecentModelsOwner('user-a');
    expect(m.listRecentModels().map((item) => item.modelId)).toEqual(['claude-opus-5']);
    m.setRecentModelsOwner('user-b');
    expect(m.listRecentModels().map((item) => item.modelId)).toEqual(['gpt-5.6-sol']);
  });

  it('host read path: newest-first copies of the current owner only, without timestamps', async () => {
    const m = await loadModule();
    m.setRecentModelsOwner('user-a');
    m.recordRecentModel(OPUS, 1000);
    m.recordRecentModel({ ...SOL, effort: 'high', fast: 'ultrafast' }, 2000);
    const before = memStorage.getItem(`${m.__STORAGE_KEY}:user-a`);
    expect(m.accessHostRecentModels('user-a')).toEqual([{ ...SOL, effort: 'high', fast: 'ultrafast' }, OPUS]);
    expect(memStorage.getItem(`${m.__STORAGE_KEY}:user-a`)).toBe(before);
    expect(() => m.accessHostRecentModels('user-b')).toThrow();
  });
});
