/**
 * workdirModelMemory.test.ts
 * ---------------------------------------------------------------------------
 * 依据：新建任务页按本机工作目录记忆模型选择（model-selector-unified.md §0.1：绝不恢复已断开/停用/退役配置）。
 * 覆盖缺口：新增 `state/workdirModelMemory.ts` 负责目录归一化、LRU 持久化、账号分区隔离、
 * 跨窗口同步及实时目录准入校验，现有 `newMakerDraft.test.ts` / `favoriteAnchorMemory.test.ts` 未覆盖。
 * 最小失败输入：1) 托管 worktree 路径与主仓库路径未归一化到同一槽位；2) 供应商断连或模型退役后仍返回可恢复；
 * 3) 切换 dataOwnerId 串号或 101 个目录写入未按 LRU 淘汰。
 * Tier: unit (node)
 */

import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';
import type { ModelGroupsConfig } from '../../shared/modelGroups';

class MemLocalStorage {
  private store = new Map<string, string>();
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

describe('workdirModelMemory · 存储与归一化', () => {
  it('空目录（对话）不落盘；本机项目路径去尾斜杠并将托管 worktree 归并到主仓库槽位', () => {
    m.setWorkdirModelChoice(null, {
      kind: 'builtin',
      vendor: 'cc',
      model: 'claude-sonnet-4-6',
      providerId: 'anthropic',
      effort: 'high',
    });
    expect(m.getWorkdirModelChoice(null)).toBeNull();
    expect(memStorage.getItem(m.__STORAGE_KEY)).toBeNull();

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

    // 清空内存缓存，模拟冷启动从 localStorage 恢复。
    m.__resetForTest();
    expect(m.getWorkdirModelChoice('/Users/dev/repo-a')).toEqual(expectedChoice);
  });

  it('LRU 上限 100 条：第 101 条淘汰最久未写入目录，重写入将目录提回队首，传 null 清除并清理空槽', () => {
    for (let i = 0; i < 100; i += 1) {
      m.setWorkdirModelChoice(`/work/project-${i}`, {
        kind: 'builtin',
        vendor: 'cc',
        model: `model-${i}`,
        providerId: 'anthropic',
      });
    }
    // 重新写入 project-0，将其提到队首；再写入 project-100 时应淘汰 project-1 而保留 project-0。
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

    // 清空并验证删除最后一条时移除 storage key
    memStorage.clear();
    m.__resetForTest();
    m.setWorkdirModelChoice('/work/solo', {
      kind: 'plugin-model',
      pluginModel: { pluginId: 'acme.router', modelId: 'auto' },
    });
    expect(memStorage.getItem(m.__STORAGE_KEY)).not.toBeNull();
    m.setWorkdirModelChoice('/work/solo', null);
    expect(m.getWorkdirModelChoice('/work/solo')).toBeNull();
    expect(memStorage.getItem(m.__STORAGE_KEY)).toBeNull();
  });

  it('按 dataOwnerId 分区隔离，且跨窗口 storage 事件重读 localStorage', () => {
    m.setWorkdirModelMemoryOwner('user-a');
    m.setWorkdirModelChoice('/work/shared-repo', {
      kind: 'builtin',
      vendor: 'cc',
      model: 'claude-sonnet-4-6',
      providerId: 'anthropic',
    });

    m.setWorkdirModelMemoryOwner('user-b');
    expect(m.getWorkdirModelChoice('/work/shared-repo')).toBeNull();
    m.setWorkdirModelChoice('/work/shared-repo', {
      kind: 'builtin',
      vendor: 'codex',
      model: 'gpt-5.4',
      providerId: 'openai',
    });

    const onUpdate = vi.fn();
    const unsub = m.subscribeWorkdirModelMemory(onUpdate);
    const userBKey = `${m.__STORAGE_KEY}:${encodeURIComponent('user-b')}`;
    memStorage.setItem(
      userBKey,
      JSON.stringify({
        slots: [
          {
            workdir: '/work/shared-repo',
            choice: { kind: 'builtin', vendor: 'pi', model: 'pi-fast', providerId: 'openrouter' },
          },
        ],
      }),
    );
    emitCrossWindowStorageEvent(userBKey);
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

  it('损坏 JSON、非法字段与远程 modelGroup 都会被清洗丢弃', () => {
    memStorage.setItem(m.__STORAGE_KEY, '{not-json');
    expect(m.getWorkdirModelChoice('/work/a')).toBeNull();

    m.__resetForTest();
    memStorage.setItem(
      m.__STORAGE_KEY,
      JSON.stringify({
        slots: [
          { workdir: '/work/remote-group', choice: { kind: 'model-group', modelGroup: { type: 'route', id: 'g1', deviceId: 'dev-2' } } },
          { workdir: '/work/bad-vendor', choice: { kind: 'builtin', vendor: 'unknown', model: 'x', providerId: null } },
          { workdir: '/work/valid', choice: { kind: 'model-group', modelGroup: { type: 'route', id: 'g-local' } } },
        ],
      }),
    );
    expect(m.getWorkdirModelChoice('/work/remote-group')).toBeNull();
    expect(m.getWorkdirModelChoice('/work/bad-vendor')).toBeNull();
    expect(m.getWorkdirModelChoice('/work/valid')).toEqual({
      kind: 'model-group',
      modelGroup: { type: 'route', id: 'g-local' },
    });
  });
});

describe('workdirModelMemory · 实时目录可用性校验与提示签名', () => {
  it('绝不恢复已断开、已停用、发现失败或模型退役的历史记忆（model-selector-unified §0.1）', () => {
    const baseContext = {
      providers: [makeProvider()],
      availableVendors: new Set(['cc', 'codex'] as const),
      availableAgentsLoaded: true,
      modelGroupsAllowed: true,
      modelGroupsConfig: {
        ...EMPTY_MODEL_GROUPS,
        routes: [{ id: 'route-1', name: 'Fast Route', strategy: 'order' as const, candidates: [] }],
      },
      pluginModelsAllowed: true,
      pluginModels: [{ pluginId: 'p1', id: 'pm1' }],
      pluginEnginesAllowed: true,
      pluginEngines: [
        {
          providerId: 'plugin-engine:p-eng:main',
          availability: { state: 'available' },
          models: [{ id: 'eng-model-1' }],
        },
      ],
    };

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
        { kind: 'plugin-model', pluginModel: { pluginId: 'p1', modelId: 'pm1' } },
        baseContext,
      ),
    ).toBe(true);
    expect(
      m.isWorkdirModelChoiceSelectable(
        { kind: 'plugin-engine', pluginEngine: { providerId: 'plugin-engine:p-eng:main', modelId: 'eng-model-1' } },
        baseContext,
      ),
    ).toBe(true);
    expect(
      m.isWorkdirModelChoiceSelectable(
        { kind: 'plugin-engine', pluginEngine: { providerId: 'plugin-engine:p-eng:main', modelId: 'removed-model' } },
        baseContext,
      ),
    ).toBe(false);
    expect(
      m.isWorkdirModelChoiceSelectable(
        { kind: 'plugin-engine', pluginEngine: { providerId: 'plugin-engine:p-eng:main', modelId: 'eng-model-1' } },
        {
          ...baseContext,
          pluginEngines: [{ providerId: 'plugin-engine:p-eng:main', availability: { state: 'unavailable' } }],
        },
      ),
    ).toBe(false);
  });

  it('formatWorkdirModelCueSignature 相同配置签名一致，任一可见维度变化则签名改变', () => {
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
  });
});
