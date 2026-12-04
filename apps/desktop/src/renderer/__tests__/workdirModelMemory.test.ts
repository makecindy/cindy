/**
 * workdirModelMemory.test.ts
 * ---------------------------------------------------------------------------
 * 依据：新建任务页按本机工作目录记忆模型选择（model-selector-unified.md §0.1：绝不恢复已断开/停用/退役配置）。
 * 覆盖缺口：新增 `state/workdirModelMemory.ts` 负责目录归一化（含托管 worktree 折叠与 Windows 大小写比较键）、
 * 独立目录记录持久化（防双窗口交错覆写）、LRU 淘汰、账号分区隔离、合并路由记忆及三态实时目录准入校验。
 * 最小失败输入：1) Windows 路径 `C:/Work/Repo` 与 `c:/work/repo` 落入不同槽位；2) 双窗口无 storage 事件交错写入
 * 不同目录时发生整表覆写丢记录；3) 异步目录加载中误判为不可用；4) 供应商断连或模型退役后仍返回可恢复。
 * Tier: unit (node)
 */

import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';
import type { ModelGroupsConfig } from '../../shared/modelGroups';
import type { WorkdirModelChoice } from '../state/workdirModelMemory';

class MemLocalStorage {
  private store = new Map<string, string>();
  get length(): number {
    return this.store.size;
  }
  key(index: number): string | null {
    const keys = Array.from(this.store.keys());
    return index >= 0 && index < keys.length ? keys[index] : null;
  }
  getItem(k: string): string | null {
    return this.store.has(k) ? (this.store.get(k) as string) : null;
  }
  setItem(k: string, v: string): void {
    this.store.set(k, v);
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

const memStorage = new MemLocalStorage();
const storageHandlers: Array<(event: StorageEvent) => void> = [];

type WorkdirMemoryModule = typeof import('@/state/workdirModelMemory');
let m: WorkdirMemoryModule;

beforeAll(async () => {
  vi.stubGlobal('window', {
    localStorage: memStorage,
    addEventListener: (type: string, listener: EventListenerOrEventListenerObject) => {
      if (type === 'storage' && typeof listener === 'function') {
        storageHandlers.push(listener as (event: StorageEvent) => void);
      }
    },
    removeEventListener: vi.fn(),
  });
  vi.stubGlobal('localStorage', memStorage);
  m = await import('@/state/workdirModelMemory');
});

beforeEach(() => {
  memStorage.clear();
  m.__resetForTest();
});

function emitCrossWindowStorageEvent(key: string): void {
  for (const handler of storageHandlers) {
    handler({ key, storageArea: memStorage } as unknown as StorageEvent);
  }
}

function makeProvider(overrides: Partial<ProviderView> = {}): ProviderView {
  return {
    id: 'anthropic',
    name: 'Anthropic',
    source: 'builtin',
    agents: ['claude-code'],
    auth: { method: 'api-key' },
    routing: { 'claude-code': {} },
    connected: true,
    models: {
      'claude-code': [
        {
          id: 'claude-sonnet-4-6',
          name: 'Claude Sonnet 4.6',
          contextWindow: 200000,
          efforts: ['low', 'medium', 'high'],
          defaultEffort: 'high',
        },
        {
          id: 'claude-old-retired',
          name: 'Retired Claude',
          contextWindow: 200000,
          efforts: ['high'],
          defaultEffort: 'high',
          status: 'retired',
        },
      ],
    },
    ...overrides,
  } as ProviderView;
}

const EMPTY_MODEL_GROUPS: ModelGroupsConfig = {
  routes: [],
  sourceRoutes: [],
};

describe('workdirModelMemory · 存储、路径归一化与跨窗口安全', () => {
  it('空目录（对话）不落盘；本机项目路径去尾斜杠并将托管 worktree 归并到主仓库槽位', () => {
    m.setWorkdirModelChoice(null, {
      kind: 'builtin',
      vendor: 'cc',
      model: 'claude-sonnet-4-6',
      providerId: 'anthropic',
      effort: 'high',
    });
    expect(m.getWorkdirModelChoice(null)).toBeNull();
    expect(memStorage.length).toBe(0);

    m.setWorkdirModelChoice('/Users/dev/repo-a/', {
      kind: 'builtin',
      vendor: 'codex',
      model: 'gpt-5.4',
      providerId: 'openai',
      effort: 'medium',
      fastMode: true,
    });
    const expectedChoice = {
      kind: 'builtin',
      vendor: 'codex',
      model: 'gpt-5.4',
      providerId: 'openai',
      effort: 'medium',
      fastMode: true,
    };
    expect(m.getWorkdirModelChoice('/Users/dev/repo-a')).toEqual(expectedChoice);
    expect(m.getWorkdirModelChoice('/Users/dev/repo-a/.cindy-worktrees/feat-x')).toEqual(expectedChoice);

    // 模拟冷启动直接从 localStorage 恢复。
    m.__resetForTest();
    expect(m.getWorkdirModelChoice('/Users/dev/repo-a')).toEqual(expectedChoice);
  });

  it('Windows 路径在折叠托管 worktree 后复用大小写不敏感比较键，POSIX 路径保留大小写敏感', () => {
    expect(m.normalizeWorkdirMemoryKey('C:\\Work\\Repo\\')).toBe('c:/work/repo');
    expect(m.normalizeWorkdirMemoryKey('c:/work/repo')).toBe('c:/work/repo');
    expect(m.normalizeWorkdirMemoryKey('\\\\?\\C:\\Work\\Repo\\.cindy-worktrees\\feat-a')).toBe('c:/work/repo');
    expect(m.normalizeWorkdirMemoryKey('\\\\Server\\Share\\Repo\\')).toBe('//server/share/repo');
    expect(m.normalizeWorkdirMemoryKey('//server/share/repo')).toBe('//server/share/repo');
    expect(m.normalizeWorkdirMemoryKey('/Users/Dev/Repo')).toBe('/Users/Dev/Repo');
    expect(m.normalizeWorkdirMemoryKey('/Users/dev/repo')).toBe('/Users/dev/repo');

    const winChoice = {
      kind: 'builtin' as const,
      vendor: 'codex' as const,
      model: 'gpt-5.4',
      providerId: 'openai',
    };
    m.setWorkdirModelChoice('C:/Work/Repo', winChoice);
    expect(m.getWorkdirModelChoice('c:\\work\\repo\\')).toEqual(winChoice);
    expect(m.getWorkdirModelChoice('C:\\Work\\Repo\\.cindy-worktrees\\task-1')).toEqual(winChoice);

    // POSIX 大小写不同视为不同目录
    m.setWorkdirModelChoice('/Users/Dev/Repo', winChoice);
    expect(m.getWorkdirModelChoice('/Users/dev/repo')).toBeNull();
  });

  it('双窗口交错写入不同目录时互不覆盖（独立目录记录，即使未派发 storage 事件也不丢更新）', () => {
    // 模拟窗口 A 预热了 /work/base
    m.setWorkdirModelChoice('/work/base', {
      kind: 'builtin',
      vendor: 'cc',
      model: 'claude-sonnet-4-6',
      providerId: 'anthropic',
    });

    // 模拟窗口 B 直接向共享 localStorage 写入 /work/repo-b（且尚未向窗口 A 派发 storage 事件）
    const repoBKey = m.workdirModelSlotStorageKey('/work/repo-b')!;
    memStorage.setItem(
      repoBKey,
      JSON.stringify({
        choice: {
          kind: 'builtin',
          vendor: 'codex',
          model: 'gpt-5.4',
          providerId: 'openai',
        },
        updatedAt: Date.now() + 100,
      }),
    );

    // 窗口 A 接着写入 /work/repo-a，绝不能抹掉窗口 B 刚写入的 /work/repo-b
    m.setWorkdirModelChoice('/work/repo-a', {
      kind: 'plugin-model',
      pluginModel: { pluginId: 'acme.router', modelId: 'auto' },
    });

    expect(m.getWorkdirModelChoice('/work/base')).toMatchObject({ model: 'claude-sonnet-4-6' });
    expect(m.getWorkdirModelChoice('/work/repo-b')).toMatchObject({ vendor: 'codex', model: 'gpt-5.4' });
    expect(m.getWorkdirModelChoice('/work/repo-a')).toEqual({
      kind: 'plugin-model',
      pluginModel: { pluginId: 'acme.router', modelId: 'auto' },
    });
  });

  it('带 expectedVersion 条件写入：同一目录在提交后被另一窗口改选时，晚到回写保留新选择', () => {
    const dir = '/work/same-repo';
    const choiceX: WorkdirModelChoice = {
      kind: 'builtin',
      vendor: 'cc',
      model: 'claude-sonnet-4-6',
      providerId: 'anthropic',
    };
    const choiceY: WorkdirModelChoice = {
      kind: 'builtin',
      vendor: 'codex',
      model: 'gpt-5.4',
      providerId: 'openai',
    };

    // 场景 1：目录原无记录（空版本 e:0），窗口 A 提交前抓取该版本，窗口 B 在途写入 Y，窗口 A 晚到回写 X 不覆盖 Y
    const versionWhenEmpty = m.getWorkdirModelChoiceVersion(dir);
    expect(versionWhenEmpty).toBe('e:0');
    m.setWorkdirModelChoice(dir, choiceY);
    m.setWorkdirModelChoice(dir, choiceX, { expectedVersion: versionWhenEmpty });
    expect(m.getWorkdirModelChoice(dir)).toEqual(choiceY);

    // 场景 2：目录已有记录 Y（版本 s:v1），窗口 A 抓取 v1 后窗口 B 改选 X（版本 s:v2），窗口 A 晚到回写 Y 不覆盖 X
    const versionV1 = m.getWorkdirModelChoiceVersion(dir);
    expect(versionV1?.startsWith('s:')).toBe(true);
    m.setWorkdirModelChoice(dir, choiceX);
    const versionV2 = m.getWorkdirModelChoiceVersion(dir);
    expect(versionV2).not.toBe(versionV1);
    m.setWorkdirModelChoice(dir, choiceY, { expectedVersion: versionV1 });
    expect(m.getWorkdirModelChoice(dir)).toEqual(choiceX);

    // 场景 3：版本未变化时条件写入正常生效
    m.setWorkdirModelChoice(dir, choiceY, { expectedVersion: versionV2 });
    expect(m.getWorkdirModelChoice(dir)).toEqual(choiceY);

    // 场景 4：目录从未记忆（版本 e:0），窗口 A 抓取后，另一窗口先选 Y 再点「恢复推荐」主动清除，
    // 主动清除推进版本（与初始 e:0 区分），窗口 A 晚到回写 X 不得撤销清除
    const clearedDir = '/work/same-repo-cleared';
    const initialVersion = m.getWorkdirModelChoiceVersion(clearedDir);
    expect(initialVersion).toBe('e:0');
    m.setWorkdirModelChoice(clearedDir, choiceY);
    const afterSelectVersion = m.getWorkdirModelChoiceVersion(clearedDir);
    expect(afterSelectVersion?.startsWith('s:')).toBe(true);
    m.setWorkdirModelChoice(clearedDir, null);
    const afterClearVersion = m.getWorkdirModelChoiceVersion(clearedDir);
    expect(afterClearVersion?.startsWith('s:')).toBe(true);
    expect(afterClearVersion).not.toBe(afterSelectVersion);
    expect(afterClearVersion).not.toBe(initialVersion);
    expect(m.getWorkdirModelChoice(clearedDir)).toBeNull();

    m.setWorkdirModelChoice(clearedDir, choiceX, { expectedVersion: initialVersion });
    expect(m.getWorkdirModelChoice(clearedDir)).toBeNull();

    // 清除后再基于新版本提交写入时，仍可正常记入新模型
    m.setWorkdirModelChoice(clearedDir, choiceX, { expectedVersion: afterClearVersion });
    expect(m.getWorkdirModelChoice(clearedDir)).toEqual(choiceX);
  });

  it('有效偏好与清除墓碑分开计容，墓碑淘汰后推进水位仍拦截过时快照', () => {
    // 1. 存满 100 条有效偏好后，在从未记忆的目录点「恢复推荐」不会挤掉任何有效偏好
    for (let i = 0; i < 100; i += 1) {
      m.setWorkdirModelChoice(`/work/project-${i}`, {
        kind: 'builtin',
        vendor: 'cc',
        model: `model-${i}`,
        providerId: 'anthropic',
      });
    }
    for (let i = 0; i < 10; i += 1) {
      m.setWorkdirModelChoice(`/work/never-memorized-${i}`, null);
    }
    for (let i = 0; i < 100; i += 1) {
      expect(m.getWorkdirModelChoice(`/work/project-${i}`)).toMatchObject({
        kind: 'builtin',
        model: `model-${i}`,
      });
    }

    // 2. 有效偏好自身仍受 100 条 LRU 上限约束：重写入 project-0 刷新时间，写第 101 条淘汰 project-1
    m.setWorkdirModelChoice('/work/project-0', {
      kind: 'builtin',
      vendor: 'cc',
      model: 'model-0-updated',
      providerId: 'anthropic',
    });
    m.setWorkdirModelChoice('/work/project-100', {
      kind: 'builtin',
      vendor: 'cc',
      model: 'model-100',
      providerId: 'anthropic',
    });
    expect(m.getWorkdirModelChoice('/work/project-0')).toMatchObject({
      kind: 'builtin',
      model: 'model-0-updated',
    });
    expect(m.getWorkdirModelChoice('/work/project-1')).toBeNull();
    expect(m.getWorkdirModelChoice('/work/project-100')).not.toBeNull();

    // 3. 清除墓碑淘汰后，淘汰水位推进，过时提交快照（e:0）仍被拦截、不会复活已清除的选择
    memStorage.clear();
    m.__resetForTest();
    const targetDir = '/work/tombstone-evicted-dir';
    const snapshotBeforeClear = m.getWorkdirModelChoiceVersion(targetDir);
    expect(snapshotBeforeClear).toBe('e:0');

    const choiceX: WorkdirModelChoice = {
      kind: 'builtin',
      vendor: 'cc',
      model: 'claude-sonnet-4-6',
      providerId: 'anthropic',
    };
    const choiceY: WorkdirModelChoice = {
      kind: 'builtin',
      vendor: 'codex',
      model: 'gpt-5.4',
      providerId: 'openai',
    };
    m.setWorkdirModelChoice(targetDir, choiceY);
    m.setWorkdirModelChoice(targetDir, null);
    const targetKey = m.workdirModelSlotStorageKey(targetDir)!;
    expect(memStorage.getItem(targetKey)).not.toBeNull();

    // 连续清除 105 个其它目录，触发清除墓碑容量淘汰，把 targetDir 的墓碑淘汰出 localStorage
    for (let i = 0; i < 105; i += 1) {
      m.setWorkdirModelChoice(`/work/clear-other-${i}`, null);
    }
    expect(memStorage.getItem(targetKey)).toBeNull();

    // 墓碑被淘汰后，空版本已推进为 e:<watermark>（≠ e:0），旧快照回写 X 仍被拦截
    const versionAfterEviction = m.getWorkdirModelChoiceVersion(targetDir);
    expect(versionAfterEviction?.startsWith('e:')).toBe(true);
    expect(versionAfterEviction).not.toBe(snapshotBeforeClear);
    m.setWorkdirModelChoice(targetDir, choiceX, { expectedVersion: snapshotBeforeClear });
    expect(m.getWorkdirModelChoice(targetDir)).toBeNull();

    // 淘汰后发起的新提交抓取新水位版本，则可正常落盘
    m.setWorkdirModelChoice(targetDir, choiceX, { expectedVersion: versionAfterEviction });
    expect(m.getWorkdirModelChoice(targetDir)).toEqual(choiceX);
  });

  it('配额写入失败、LRU 扫描读失败均不误删有效记录，且配额失败不留下跨窗口分叉的内存影子', async () => {
    const dir = '/work/quota-repo';
    const choiceX: WorkdirModelChoice = {
      kind: 'builtin',
      vendor: 'cc',
      model: 'claude-sonnet-4-6',
      providerId: 'anthropic',
    };
    const choiceY: WorkdirModelChoice = {
      kind: 'builtin',
      vendor: 'codex',
      model: 'gpt-5.4-very-large-selection',
      providerId: 'openai',
      effort: 'xhigh',
      fastMode: true,
    };

    m.setWorkdirModelChoice(dir, choiceX);
    const key = m.workdirModelSlotStorageKey(dir)!;
    const persistedRawX = memStorage.getItem(key);
    expect(persistedRawX).not.toBeNull();

    // 1. 改选更大对象 Y 时 setItem 抛配额异常：不得删除已保存的 X，且不写当前窗口内存影子
    const origSetItem = memStorage.setItem.bind(memStorage);
    const removeSpy = vi.spyOn(memStorage, 'removeItem');
    memStorage.setItem = (k: string, v: string) => {
      if (k === key) throw new Error('QuotaExceededError');
      origSetItem(k, v);
    };
    try {
      m.setWorkdirModelChoice(dir, choiceY);
      expect(removeSpy).not.toHaveBeenCalledWith(key);
      expect(memStorage.getItem(key)).toBe(persistedRawX);
      expect(m.getWorkdirModelChoice(dir)).toEqual(choiceX);
    } finally {
      memStorage.setItem = origSetItem;
      removeSpy.mockRestore();
    }

    // 第二个独立窗口上下文与重载后均仍能从共享 localStorage 读回上一次持久化成功的 X
    // reset-modules: 模拟第二窗口与页面重载，验证独立模块实例从共享 Storage 读回未被删除的原记录 X
    vi.resetModules();
    const reloaded = await import('../state/workdirModelMemory');
    expect(reloaded.getWorkdirModelChoice(dir)).toEqual(choiceX);

    // 2. setItem 成功写入 Y 后，LRU 扫描（storage.key）抛异常：刚写入的 Y 必须保留在持久化存储中
    const origKey = memStorage.key.bind(memStorage);
    memStorage.key = () => {
      throw new Error('storage scan failed');
    };
    try {
      reloaded.setWorkdirModelChoice(dir, choiceY);
    } finally {
      memStorage.key = origKey;
    }
    expect(reloaded.getWorkdirModelChoice(dir)).toEqual(choiceY);

    // reset-modules: 再次验证另一窗口/重载能读到刚才成功写入的 Y，未被 LRU 异常分支误删
    vi.resetModules();
    const afterLruFailureReload = await import('../state/workdirModelMemory');
    expect(afterLruFailureReload.getWorkdirModelChoice(dir)).toEqual(choiceY);

    // 3. 写入另一个目录触发 LRU 扫描时，单条旧目录 getItem 抛错必须跳过（不得误删），而确认损坏的 JSON 仍被清理
    const corruptKey = afterLruFailureReload.workdirModelSlotStorageKey('/work/corrupt-dir')!;
    memStorage.setItem(corruptKey, '{not-valid-json');
    const origGetItem = memStorage.getItem.bind(memStorage);
    const removeSpy2 = vi.spyOn(memStorage, 'removeItem');
    memStorage.getItem = (k: string) => {
      if (k === key) throw new Error('transient getItem failure');
      return origGetItem(k);
    };
    try {
      afterLruFailureReload.setWorkdirModelChoice('/work/other-healthy-dir', choiceX);
      expect(removeSpy2).not.toHaveBeenCalledWith(key);
      expect(memStorage.getItem(corruptKey)).toBeNull();
    } finally {
      memStorage.getItem = origGetItem;
      removeSpy2.mockRestore();
    }
    // getItem 恢复读取后，原目录仍能完整读回 Y
    expect(afterLruFailureReload.getWorkdirModelChoice(dir)).toEqual(choiceY);
  });

  it('有效偏好淘汰同样推进淘汰水位，且配额失败后经另一窗口清除淘汰不会复活过期选择', async () => {
    const choiceX: WorkdirModelChoice = {
      kind: 'builtin',
      vendor: 'cc',
      model: 'claude-sonnet-4-6',
      providerId: 'anthropic',
    };
    const choiceY: WorkdirModelChoice = {
      kind: 'builtin',
      vendor: 'codex',
      model: 'gpt-5.4',
      providerId: 'openai',
    };

    // 场景 A：空目录快照 e:0 → 另一窗口选 Y → 100 条其它有效偏好将 Y 淘汰 → 旧快照回写 X 被拦截且不挤掉 100 条新偏好
    const dirA = '/work/active-evicted-dir';
    const snapshotA = m.getWorkdirModelChoiceVersion(dirA);
    expect(snapshotA).toBe('e:0');

    // reset-modules: 构造独立窗口 B 模块实例，验证跨窗口有效偏好淘汰推进水位
    vi.resetModules();
    const windowB = await import('../state/workdirModelMemory');
    windowB.setWorkdirModelChoice(dirA, choiceY);
    for (let i = 0; i < 100; i += 1) {
      windowB.setWorkdirModelChoice(`/work/newer-active-${i}`, {
        kind: 'builtin',
        vendor: 'cc',
        model: `newer-${i}`,
        providerId: 'anthropic',
      });
    }
    expect(memStorage.getItem(windowB.workdirModelSlotStorageKey(dirA)!)).toBeNull();
    expect(m.getWorkdirModelChoiceVersion(dirA)).not.toBe(snapshotA);

    m.setWorkdirModelChoice(dirA, choiceX, { expectedVersion: snapshotA });
    expect(m.getWorkdirModelChoice(dirA)).toBeNull();
    expect(windowB.getWorkdirModelChoice(dirA)).toBeNull();
    for (let i = 0; i < 100; i += 1) {
      expect(windowB.getWorkdirModelChoice(`/work/newer-active-${i}`)).toMatchObject({ model: `newer-${i}` });
    }

    // 场景 B：窗口 A 在空目录选 X 时遇配额失败（不得留内存影子），同时提交快照；随后配额恢复，
    // 窗口 B 选 Y 并清除、再淘汰清除墓碑；A 迟到回写被拦截，A / B / 新窗口均读到空
    memStorage.clear();
    m.__resetForTest();
    windowB.__resetForTest();
    const dirB = '/work/quota-then-evicted-clear';
    const dirBKey = m.workdirModelSlotStorageKey(dirB)!;
    const origSetItem = memStorage.setItem.bind(memStorage);
    memStorage.setItem = (k: string, v: string) => {
      if (k === dirBKey) throw new Error('QuotaExceededError');
      origSetItem(k, v);
    };
    try {
      m.setWorkdirModelChoice(dirB, choiceX);
    } finally {
      memStorage.setItem = origSetItem;
    }
    const snapshotB = m.getWorkdirModelChoiceVersion(dirB);
    expect(snapshotB).toBe('e:0');
    expect(m.getWorkdirModelChoice(dirB)).toBeNull();

    windowB.setWorkdirModelChoice(dirB, choiceY);
    windowB.setWorkdirModelChoice(dirB, null);
    for (let i = 0; i < 105; i += 1) {
      windowB.setWorkdirModelChoice(`/work/quota-clear-other-${i}`, null);
    }
    expect(memStorage.getItem(dirBKey)).toBeNull();

    m.setWorkdirModelChoice(dirB, choiceX, { expectedVersion: snapshotB });
    expect(m.getWorkdirModelChoice(dirB)).toBeNull();
    expect(windowB.getWorkdirModelChoice(dirB)).toBeNull();

    // reset-modules: 验证第三个全新窗口读取同一共享 Storage 同样为空
    vi.resetModules();
    const windowC = await import('../state/workdirModelMemory');
    expect(windowC.getWorkdirModelChoice(dirB)).toBeNull();
  });

  it('按 dataOwnerId 分区隔离、拒绝过时 ownerId 回写，且跨窗口 storage 事件通知订阅方', () => {
    m.setWorkdirModelMemoryOwner('user-a');
    m.setWorkdirModelChoice('/work/shared-repo', {
      kind: 'builtin',
      vendor: 'cc',
      model: 'claude-sonnet-4-6',
      providerId: 'anthropic',
    });

    m.setWorkdirModelMemoryOwner('user-b');
    expect(m.getWorkdirModelChoice('/work/shared-repo')).toBeNull();
    // 过时的 user-a 异步回写不得写入 user-b 分区
    m.setWorkdirModelChoice(
      '/work/shared-repo',
      { kind: 'builtin', vendor: 'cc', model: 'stale-model', providerId: 'anthropic' },
      { ownerId: 'user-a' },
    );
    expect(m.getWorkdirModelChoice('/work/shared-repo')).toBeNull();

    m.setWorkdirModelChoice(
      '/work/shared-repo',
      { kind: 'builtin', vendor: 'codex', model: 'gpt-5.4', providerId: 'openai' },
      { ownerId: 'user-b' },
    );

    const onUpdate = vi.fn();
    const unsub = m.subscribeWorkdirModelMemory(onUpdate);
    const userBSlotKey = m.workdirModelSlotStorageKey('/work/shared-repo', 'user-b')!;
    memStorage.setItem(
      userBSlotKey,
      JSON.stringify({
        choice: { kind: 'builtin', vendor: 'pi', model: 'pi-fast', providerId: 'openrouter' },
        updatedAt: Date.now() + 200,
      }),
    );
    emitCrossWindowStorageEvent(userBSlotKey);
    unsub();

    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(m.getWorkdirModelChoice('/work/shared-repo')).toMatchObject({
      kind: 'builtin',
      vendor: 'pi',
      model: 'pi-fast',
    });

    m.setWorkdirModelMemoryOwner('user-a');
    expect(m.getWorkdirModelChoice('/work/shared-repo')).toMatchObject({
      kind: 'builtin',
      vendor: 'cc',
      model: 'claude-sonnet-4-6',
    });
  });

  it('损坏 JSON、非法字段与远程 modelGroup 都会被清洗丢弃，同时完整保留合并路由的本地插件引擎与档位', () => {
    const corruptKey = m.workdirModelSlotStorageKey('/work/a')!;
    memStorage.setItem(corruptKey, '{not-json');
    expect(m.getWorkdirModelChoice('/work/a')).toBeNull();

    const remoteGroupKey = m.workdirModelSlotStorageKey('/work/remote-group')!;
    memStorage.setItem(
      remoteGroupKey,
      JSON.stringify({
        choice: { kind: 'model-group', modelGroup: { type: 'route', id: 'g1', deviceId: 'dev-2' } },
        updatedAt: 1,
      }),
    );
    const badVendorKey = m.workdirModelSlotStorageKey('/work/bad-vendor')!;
    memStorage.setItem(
      badVendorKey,
      JSON.stringify({
        choice: { kind: 'builtin', vendor: 'unknown', model: 'x', providerId: null },
        updatedAt: 2,
      }),
    );
    expect(m.getWorkdirModelChoice('/work/remote-group')).toBeNull();
    expect(m.getWorkdirModelChoice('/work/bad-vendor')).toBeNull();

    const mergedRouteChoice = {
      kind: 'model-group' as const,
      modelGroup: { type: 'route' as const, id: 'src:antigravity|gemini-3-pro' },
      pluginEngine: {
        providerId: 'acp-plugin:agy-plugin:agy',
        modelId: 'gemini-3-pro',
        effort: 'high' as const,
      },
    };
    m.setWorkdirModelChoice('/work/merged-route', mergedRouteChoice);
    expect(m.getWorkdirModelChoice('/work/merged-route')).toEqual(mergedRouteChoice);
  });
});

describe('workdirModelMemory · 三态目录可用性校验与提示签名', () => {
  const mergedRouteConfig: ModelGroupsConfig = {
    sourceRoutes: [
      { id: 'src-agy', name: 'Antigravity', strategy: 'order', sources: [{ providerId: 'acp-plugin:agy-plugin:agy' }] },
    ],
    routes: [
      {
        id: 'route-1',
        name: 'Fast Route',
        strategy: 'order',
        candidates: [],
      },
      {
        id: 'src:antigravity|gemini-3-pro',
        name: 'Gemini 3 Pro',
        strategy: 'order',
        parent: { id: 'src-agy', name: 'Antigravity' },
        candidates: [
          {
            agentKind: 'acp',
            providerId: 'acp-plugin:agy-plugin:agy',
            model: 'gemini-3-pro',
          },
        ],
      },
    ],
  };

  it('区分 loading 与 unavailable，且绝不恢复已断开、已停用、发现失败或模型退役的历史记忆（model-selector-unified §0.1）', () => {
    const baseContext = {
      providers: [makeProvider()],
      providersLoaded: true,
      availableVendors: new Set(['cc', 'codex'] as const),
      availableAgentsLoaded: true,
      modelGroupsAllowed: true,
      modelGroupsLoaded: true,
      modelGroupsConfig: mergedRouteConfig,
      pluginModelsAllowed: true,
      pluginModelsLoaded: true,
      pluginModels: [{ pluginId: 'p1', id: 'pm1' }],
      pluginEnginesAllowed: true,
      pluginEnginesLoaded: true,
      pluginEngines: [
        {
          providerId: 'acp-plugin:agy-plugin:agy',
          availability: { state: 'available' },
          models: [{ id: 'gemini-3-pro' }],
        },
      ],
    };

    // 异步加载中返回 loading，而非 unavailable
    expect(
      m.evaluateWorkdirModelChoiceSelectability(
        { kind: 'plugin-model', pluginModel: { pluginId: 'p1', modelId: 'pm1' } },
        { ...baseContext, pluginModels: [], pluginModelsLoaded: false },
      ),
    ).toBe('loading');
    expect(
      m.evaluateWorkdirModelChoiceSelectability(
        { kind: 'plugin-engine', pluginEngine: { providerId: 'acp-plugin:agy-plugin:agy', modelId: 'gemini-3-pro' } },
        { ...baseContext, pluginEngines: [], pluginEnginesLoaded: false },
      ),
    ).toBe('loading');
    expect(
      m.evaluateWorkdirModelChoiceSelectability(
        {
          kind: 'model-group',
          modelGroup: { type: 'route', id: 'src:antigravity|gemini-3-pro' },
          pluginEngine: { providerId: 'acp-plugin:agy-plugin:agy', modelId: 'gemini-3-pro', effort: 'high' },
        },
        { ...baseContext, pluginEngines: [], pluginEnginesLoaded: false },
      ),
    ).toBe('loading');
    expect(
      m.evaluateWorkdirModelChoiceSelectability(
        { kind: 'model-group', modelGroup: { type: 'route', id: 'route-1' } },
        { ...baseContext, modelGroupsConfig: EMPTY_MODEL_GROUPS, modelGroupsLoaded: false },
      ),
    ).toBe('loading');

    // 已就绪但不可用返回 unavailable
    expect(
      m.evaluateWorkdirModelChoiceSelectability(
        { kind: 'plugin-model', pluginModel: { pluginId: 'p1', modelId: 'pm1' } },
        { ...baseContext, pluginModels: [], pluginModelsLoaded: true },
      ),
    ).toBe('unavailable');
    expect(
      m.isWorkdirModelChoiceSelectable(
        { kind: 'builtin', vendor: 'cc', model: 'claude-sonnet-4-6', providerId: 'anthropic' },
        baseContext,
      ),
    ).toBe(true);
    expect(
      m.isWorkdirModelChoiceSelectable(
        { kind: 'builtin', vendor: 'cc', model: 'claude-old-retired', providerId: 'anthropic' },
        baseContext,
      ),
    ).toBe(false);
    expect(
      m.isWorkdirModelChoiceSelectable(
        { kind: 'builtin', vendor: 'cc', model: 'claude-sonnet-4-6', providerId: 'anthropic' },
        { ...baseContext, providers: [makeProvider({ connected: false })] },
      ),
    ).toBe(false);
    expect(
      m.isWorkdirModelChoiceSelectable(
        { kind: 'builtin', vendor: 'cc', model: 'claude-sonnet-4-6', providerId: 'anthropic' },
        { ...baseContext, providers: [makeProvider({ suspended: true })] },
      ),
    ).toBe(false);
    expect(
      m.isWorkdirModelChoiceSelectable(
        { kind: 'builtin', vendor: 'cc', model: 'claude-sonnet-4-6', providerId: 'anthropic' },
        { ...baseContext, availableVendors: new Set(['codex'] as const) },
      ),
    ).toBe(false);
    expect(
      m.isWorkdirModelChoiceSelectable({ kind: 'model-group', modelGroup: { type: 'route', id: 'route-1' } }, baseContext),
    ).toBe(true);
    expect(
      m.isWorkdirModelChoiceSelectable({ kind: 'model-group', modelGroup: { type: 'route', id: 'deleted-route' } }, baseContext),
    ).toBe(false);
    expect(
      m.isWorkdirModelChoiceSelectable(
        { kind: 'plugin-engine', pluginEngine: { providerId: 'acp-plugin:agy-plugin:agy', modelId: 'removed-model' } },
        baseContext,
      ),
    ).toBe(false);
    expect(
      m.isWorkdirModelChoiceSelectable(
        { kind: 'plugin-engine', pluginEngine: { providerId: 'acp-plugin:agy-plugin:agy', modelId: 'gemini-3-pro' } },
        {
          ...baseContext,
          pluginEngines: [{ providerId: 'acp-plugin:agy-plugin:agy', availability: { state: 'unavailable' } }],
        },
      ),
    ).toBe(false);
  });

  it('formatWorkdirModelCueSignature 相同配置签名一致，合并路由与单一插件引擎区分开', () => {
    const base = {
      vendor: 'cc' as const,
      providerId: 'anthropic',
      model: 'claude-sonnet-4-6',
      effort: 'high' as const,
      fastMode: false as const,
    };
    expect(m.formatWorkdirModelCueSignature(base)).toBe(m.formatWorkdirModelCueSignature({ ...base }));
    expect(m.formatWorkdirModelCueSignature({ ...base, model: 'claude-opus-4-6' })).not.toBe(
      m.formatWorkdirModelCueSignature(base),
    );
    expect(m.formatWorkdirModelCueSignature({ ...base, effort: 'low' })).not.toBe(
      m.formatWorkdirModelCueSignature(base),
    );
    expect(m.formatWorkdirModelCueSignature({ ...base, modelGroup: { id: 'r1' } })).not.toBe(
      m.formatWorkdirModelCueSignature(base),
    );
    const pinnedEngineSig = m.formatWorkdirModelCueSignature({
      ...base,
      pluginEngine: { providerId: 'acp-plugin:agy-plugin:agy', modelId: 'gemini-3-pro', effort: 'high' },
    });
    const mergedEngineSig = m.formatWorkdirModelCueSignature({
      ...base,
      modelGroup: { id: 'src:antigravity|gemini-3-pro' },
      pluginEngine: { providerId: 'acp-plugin:agy-plugin:agy', modelId: 'gemini-3-pro', effort: 'high' },
    });
    expect(mergedEngineSig).not.toBe(pinnedEngineSig);
  });
});
