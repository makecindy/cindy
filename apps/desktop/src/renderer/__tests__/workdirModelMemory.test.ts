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

    m.setWorkdirModelChoice('/Users/Dev/Repo', winChoice);
    expect(m.getWorkdirModelChoice('/Users/dev/repo')).toBeNull();
  });

  it('SSH 记忆按账号、主机和大小写敏感的远端路径隔离，且与同路径本机记忆分开', () => {
    const path = '/root/develop/ai-agent-stats';
    const localChoice: WorkdirModelChoice = {
      kind: 'builtin', vendor: 'cc', model: 'claude-sonnet-4-6', providerId: 'anthropic',
    };
    const hostAChoice: WorkdirModelChoice = {
      kind: 'builtin', vendor: 'pi', model: 'gpt-6.1-sol', providerId: 'gl-codex',
    };
    const hostBChoice: WorkdirModelChoice = {
      kind: 'builtin', vendor: 'cc', model: 'claude-opus-5-5', providerId: 'gl-claude',
    };

    m.setWorkdirModelMemoryOwner('account-a');
    m.setWorkdirModelChoice(path, localChoice, { ownerId: 'account-a' });
    m.setWorkdirModelChoice(path, hostAChoice, { ownerId: 'account-a', remoteHostId: 'ssh-a' });
    m.setWorkdirModelChoice(path, hostBChoice, { ownerId: 'account-a', remoteHostId: 'ssh-b' });
    m.setWorkdirModelChoice(path.toUpperCase(), hostBChoice, { ownerId: 'account-a', remoteHostId: 'ssh-a' });

    expect(m.getWorkdirModelChoice(path)).toEqual(localChoice);
    expect(m.getWorkdirModelChoice(path, { remoteHostId: 'ssh-a' })).toEqual(hostAChoice);
    expect(m.getWorkdirModelChoice(path, { remoteHostId: 'ssh-b' })).toEqual(hostBChoice);
    expect(m.getWorkdirModelChoice(path.toUpperCase(), { remoteHostId: 'ssh-a' })).toEqual(hostBChoice);
    expect(m.getWorkdirModelChoice(path.toUpperCase(), { remoteHostId: 'ssh-a' })).not.toEqual(
      m.getWorkdirModelChoice(path, { remoteHostId: 'ssh-a' }),
    );

    m.setWorkdirModelMemoryOwner('account-b');
    expect(m.getWorkdirModelChoice(path, { remoteHostId: 'ssh-a' })).toBeNull();
    m.setWorkdirModelChoice(path, hostBChoice, { ownerId: 'account-b', remoteHostId: 'ssh-a' });
    m.setWorkdirModelMemoryOwner('account-a');
    expect(m.getWorkdirModelChoice(path, { remoteHostId: 'ssh-a' })).toEqual(hostAChoice);
  });

  it('双窗口交错写入不同目录时互不覆盖（独立目录记录，即使未派发 storage 事件也不丢更新）', () => {
    m.setWorkdirModelChoice('/work/base', {
      kind: 'builtin',
      vendor: 'cc',
      model: 'claude-sonnet-4-6',
      providerId: 'anthropic',
    });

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

  it('LRU 上限 100 条：第 101 条淘汰最久未写入目录，重写入刷新时间保留，传 null 清除对应目录键', () => {
    for (let i = 0; i < 100; i += 1) {
      m.setWorkdirModelChoice(`/work/project-${i}`, {
        kind: 'builtin',
        vendor: 'cc',
        model: `model-${i}`,
        providerId: 'anthropic',
      });
    }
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
    expect(memStorage.length).toBe(100);

    memStorage.clear();
    m.__resetForTest();
    m.setWorkdirModelChoice('/work/solo', {
      kind: 'plugin-model',
      pluginModel: { pluginId: 'acme.router', modelId: 'auto' },
    });
    const soloKey = m.workdirModelSlotStorageKey('/work/solo')!;
    expect(memStorage.getItem(soloKey)).not.toBeNull();
    m.setWorkdirModelChoice('/work/solo', null);
    expect(m.getWorkdirModelChoice('/work/solo')).toBeNull();
    expect(memStorage.getItem(soloKey)).toBeNull();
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

    // reset-modules: 模拟第二窗口与页面重载，验证独立模块实例从共享 Storage 读回未被删除的原记录 X
    vi.resetModules();
    const reloaded = await import('../state/workdirModelMemory');
    expect(reloaded.getWorkdirModelChoice(dir)).toEqual(choiceX);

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
    expect(afterLruFailureReload.getWorkdirModelChoice(dir)).toEqual(choiceY);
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

  it('applyWorkdirDraftModel 仅叠加当前项目草稿，不修改全局 savedDraft，换账号或换目录自动失效', async () => {
    const draftStore = await import('../state/newMakerDraft');
    draftStore.__resetForTest();
    const saved = draftStore.getDraft();
    expect(m.applyWorkdirDraftModel(saved, null)).toBe(saved);

    const builtinOverlay = {
      ownerGeneration: 2,
      workdirKey: '/work/repo-b',
      remoteHostId: null,
      kind: 'builtin' as const,
      builtin: {
        vendor: 'codex' as const,
        model: 'gpt-5.4',
        providerId: 'openai',
        effort: 'high' as const,
        fastMode: true as const,
        favoriteUid: 'fav-b',
      },
    };
    const overlaidBuiltin = m.applyWorkdirDraftModel(saved, builtinOverlay);
    expect(overlaidBuiltin.vendor).toBe('codex');
    expect(overlaidBuiltin.lastByVendor.codex).toMatchObject({
      model: 'gpt-5.4',
      providerId: 'openai',
      effort: 'high',
    });
    expect(overlaidBuiltin.sourcePinned).toBe(true);
    expect(overlaidBuiltin.modelChosenByVendor.codex).toBe(true);
    expect(overlaidBuiltin.fastModeByModel['gpt-5.4']).toBe(true);
    expect(saved.vendor).toBe('cc');
    expect(saved.modelChosenByVendor).toEqual({});
    expect(saved.sourcePinned).toBe(false);

    m.setRestoredWorkdirDraftState(builtinOverlay);
    expect(m.getRestoredWorkdirDraftState(2, '/work/repo-b')).toEqual(builtinOverlay);
    expect(m.getRestoredWorkdirDraftState(2, '/work/repo-c')).toBeNull();
    expect(m.getRestoredWorkdirDraftState(2, null)).toBeNull();
    expect(m.getRestoredWorkdirDraftState(3, '/work/repo-b')).toBeNull();
    m.setWorkdirModelMemoryOwner('owner-other');
    expect(m.getRestoredWorkdirDraftState(2, '/work/repo-b')).toBeNull();
  });
});
