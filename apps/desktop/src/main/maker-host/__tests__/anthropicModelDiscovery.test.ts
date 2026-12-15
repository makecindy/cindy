import path from 'node:path';
import fsp from 'node:fs/promises';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BUNDLED_CATALOG, type Catalog } from '@cindy/model-providers';

const { TEST_USER_DATA } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return { TEST_USER_DATA: mkdtempSync(join(tmpdir(), 'cindy-anthropic-discovery-test-')) };
});

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => TEST_USER_DATA),
    getAppPath: vi.fn(() => TEST_USER_DATA),
    isPackaged: false,
  },
  safeStorage: { isEncryptionAvailable: vi.fn(() => false) },
}));

const authState = vi.hoisted(() => ({ loggedIn: true }));
vi.mock('../claude-native-auth.js', () => ({
  hasClaudeNativeLogin: () => authState.loggedIn,
  hasClaudeNativeLoginUnbound: () => authState.loggedIn,
}));

const poolProbe = vi.hoisted(() => ({
  set: vi.fn(),
  readPool: vi.fn(() => null as import('../../../shared/subscriptionAccounts.js').SubscriptionPoolConfig | null),
  refresh: vi.fn(async () => false),
}));
vi.mock('../../subscription-accounts/store.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../subscription-accounts/store.js')>(),
  readPool: poolProbe.readPool,
}));
vi.mock('../../subscription-accounts/runtime.js', () => ({
  hasConnectedSubscriptionPool: () => false,
  refreshSubscriptionPoolClaudeModels: poolProbe.refresh,
  resetDefaultSubscriptionClaudeDiscovery: vi.fn(),
  setSubscriptionPoolClaudeModelProbe: poolProbe.set,
}));
import { AccountServiceUnreachableError } from '../../subscription-accounts/accountServiceError.js';

import {
  isDegenerateModelListShrink,
  mapAnthropicSdkModels,
  noteAnthropicSdkSupportedModels,
  loadAnthropicModelsFromDiskCache,
  clearAnthropicDiscoveredModels,
  resetAnthropicDiscoveryForTest,
  waitForAnthropicDiscoveryIdleForTest,
  refreshAnthropicModelsFromProbe,
  setAnthropicModelProbe,
  syncAnthropicModelsWithClaudeLogin,
} from '../model-discovery/anthropic.js';
import {
  getActiveCatalog,
  setActiveCatalog,
  setAnthropicDiscoveredModels,
} from '../active-catalog.js';
import {
  onClaudeCliLoginStatusChange,
  peekClaudeCliLoginStatus,
  publishClaudeCliLoginStatus,
  resetClaudeCliLoginStatusForTest,
} from '../claude-native-cli-status.js';

function anthropicIds(): string[] {
  const p = getActiveCatalog().providers.find((x) => x.id === 'anthropic');
  return (p?.models['claude-code'] ?? []).map((m) => m.id);
}

function anthropicModel(id: string) {
  const p = getActiveCatalog().providers.find((x) => x.id === 'anthropic');
  return (p?.models['claude-code'] ?? []).find((m) => m.id === id);
}

afterAll(async () => {
  await fsp.rm(TEST_USER_DATA, { recursive: true, force: true });
});

function bundledWithoutRegistry(): Catalog {
  const catalog = JSON.parse(JSON.stringify(BUNDLED_CATALOG)) as Catalog;
  delete catalog.modelRegistry;
  return catalog;
}

beforeEach(() => {
  setActiveCatalog(bundledWithoutRegistry());
});

afterEach(() => {
  setActiveCatalog(BUNDLED_CATALOG);
});

describe('mapAnthropicSdkModels', () => {
  it('映射 value/displayName/efforts/fastMode;能力字段在场 = SDK 是权威', () => {
    const out = mapAnthropicSdkModels([
      {
        value: 'claude-opus-4-8',
        displayName: 'Opus 4.8',
        description: 'Most capable',
        supportsEffort: true,
        supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
        supportsFastMode: true,
      },
      {
        value: 'claude-haiku-4-5',
        displayName: 'Haiku 4.5',
        description: 'Fastest',
        supportsEffort: false,
      },
    ]);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ hasEffortInfo: true, hasFastModeInfo: true });
    expect(out[0].model).toMatchObject({
      id: 'claude-opus-4-8',
      name: 'Opus 4.8',
      group: 'anthropic',
      sortOrder: 0,
      contextWindow: 1_000_000,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      defaultEffort: 'high',
      supportsFastMode: true,
    });
    expect(out[1]).toMatchObject({ hasEffortInfo: true, hasFastModeInfo: false });
    expect(out[1].model).toMatchObject({
      id: 'claude-haiku-4-5',
      contextWindow: 200_000,
      efforts: [],
      defaultEffort: null,
      supportsFastMode: false,
    });
    expect(out[1].model.defaultEnabled).toBeUndefined();
  });

  it('能力字段全缺席 = 未知:目录基线优先,两项来源都为 false', () => {
    const out = mapAnthropicSdkModels([
      { value: 'claude-opus-4-8', displayName: 'Opus 4.8' },
      { value: 'claude-haiku-4-5', displayName: 'Haiku 4.5' },
    ]);
    expect(out[0]).toMatchObject({ hasEffortInfo: false, hasFastModeInfo: false });
    expect(out[0].model).toMatchObject({
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      defaultEffort: 'high',
      supportsFastMode: false,
    });
    expect(out[1].model).toMatchObject({ efforts: [] });
    expect(out[1].model.defaultEnabled).toBeUndefined();
  });

  it('SDK 未下发窗口时使用目录中的官方窗口', () => {
    setActiveCatalog(BUNDLED_CATALOG);

    const out = mapAnthropicSdkModels([
      { value: 'claude-opus-5', displayName: 'Opus 5' },
      { value: 'claude-opus-4-5', displayName: 'Opus 4.5' },
      { value: 'claude-sonnet-4-5', displayName: 'Sonnet 4.5' },
    ]);
    expect(out.map(({ model }) => [model.id, model.contextWindow])).toEqual([
      ['claude-opus-5', 1_000_000],
      ['claude-opus-4-5', 200_000],
      ['claude-sonnet-4-5', 200_000],
    ]);
    expect(out.every(({ model }) => model.contextWindowVerified === true)).toBe(true);
  });

  it('未知新模型的启发式窗口不标记为已核实(不得拿它收敛上报值)', () => {
    const out = mapAnthropicSdkModels([
      { value: 'claude-sonnet-9-unknown', displayName: 'Sonnet 9' },
      { value: 'claude-haiku-9-unknown', displayName: 'Haiku 9' },
      { value: 'claude-haiku-4-9-unknown', displayName: 'Haiku 4.9' },
    ]);
    expect(out[0].model.contextWindow).toBe(1_000_000);
    expect(out[0].model.contextWindowVerified).toBeUndefined();
    expect(out[1].model.contextWindow).toBe(1_000_000);
    expect(out[1].model.contextWindowVerified).toBeUndefined();
    expect(out[2].model.contextWindow).toBe(200_000);
    expect(out[2].model.contextWindowVerified).toBeUndefined();
  });

  it('active registry 快照提供窗口和 effort 基线', () => {
    const catalog = bundledWithoutRegistry();
    catalog.modelRegistry = {
      schemaVersion: 1,
      updatedAt: '2026-07-31T00:00:00.000Z',
      models: [
        {
          id: 'anthropic/claude-sonnet-4-5',
          name: 'Remote Sonnet 4.5',
          contextWindow: 200_000,
          efforts: [],
          routes: [{
            providerId: 'anthropic',
            modelId: 'claude-sonnet-4-5',
            agents: ['claude-code'],
          }],
        },
        {
          id: 'anthropic/claude-opus-5',
          name: 'Opus 5',
          contextWindow: 1_000_000,
          efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
          defaultEffort: 'high',
          routes: [{
            providerId: 'anthropic',
            modelId: 'claude-opus-5',
            agents: ['claude-code'],
          }],
        },
      ],
    };
    setActiveCatalog(catalog);

    const out = mapAnthropicSdkModels([
      { value: 'claude-sonnet-4-5', displayName: 'Sonnet 4.5' },
      { value: 'claude-opus-5', displayName: 'Opus 5' },
    ]);

    expect(out.map(({ model }) => ({
      id: model.id,
      contextWindow: model.contextWindow,
      efforts: model.efforts,
    }))).toEqual([
      { id: 'claude-sonnet-4-5', contextWindow: 200_000, efforts: [] },
      {
        id: 'claude-opus-5',
        contextWindow: 1_000_000,
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      },
    ]);
  });

  it('supportsEffort=true 但缺档位清单:使用目录基线,不解读为不可调', () => {
    const out = mapAnthropicSdkModels([
      { value: 'claude-opus-4-8', displayName: 'Opus', supportsEffort: true },
    ]);
    expect(out[0]).toMatchObject({ hasEffortInfo: true, hasFastModeInfo: false });
    expect(out[0].model.efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
  });

  it('只声明 fastMode 时 effort 仍使用目录基线,两项来源独立', () => {
    const out = mapAnthropicSdkModels([
      { value: 'claude-opus-4-8', displayName: 'Opus', supportsFastMode: true },
    ]);
    expect(out[0]).toMatchObject({ hasEffortInfo: false, hasFastModeInfo: true });
    expect(out[0].model).toMatchObject({
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      supportsFastMode: true,
    });
  });

  it('目录未知且能力缺席时,新模型(含 Haiku 5 起)先开放 5 档,Haiku 4 及更早仍保持 0 档', () => {
    const out = mapAnthropicSdkModels([
      { value: 'claude-opus-6', displayName: 'Opus 6' },
      { value: 'claude-haiku-5', displayName: 'Haiku 5' },
      { value: 'claude-haiku-4-6', displayName: 'Haiku 4.6' },
    ]);
    expect(out[0]).toMatchObject({ hasEffortInfo: false });
    for (const entry of out.slice(0, 2)) {
      expect(entry.model).toMatchObject({
        contextWindow: 1_000_000,
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultEffort: 'high',
      });
    }
    expect(out[2].model).toMatchObject({
      contextWindow: 200_000,
      efforts: [],
      defaultEffort: null,
    });
  });

  it('过滤别名与非 claude id(规则 10:禁止裸别名进目录);dated id 归一去重', () => {
    const out = mapAnthropicSdkModels([
      { value: 'opus', displayName: 'Opus' },
      { value: 'opusplan', displayName: 'Opus Plan' },
      { value: 'claude-sonnet-5-20260301', displayName: 'Sonnet 5' },
      { value: 'claude-sonnet-5', displayName: 'Sonnet 5 dup' },
    ]);
    expect(out.map((e) => e.model.id)).toEqual(['claude-sonnet-5']);
    expect(out[0].model.name).toBe('Sonnet 5');
  });

  it('SDK 系列简称按说明里的版本解析为目录已登记的具体 id,名称取目录', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    const out = mapAnthropicSdkModels([
      { value: 'default', displayName: 'Default (recommended)', description: 'Opus 5.5 with 1M context · Most capable' },
      { value: 'opus[1m]', displayName: 'Opus (1M context)', description: 'Opus 5.5 with 1M context · Best for everyday, complex tasks' },
      { value: 'claude-fable-5-1[1m]', displayName: 'Fable', description: 'Fable 5.1 · Most capable for your hardest and longest-running tasks' },
      { value: 'sonnet', displayName: 'Sonnet', description: 'Sonnet 5 · Efficient for routine tasks' },
      { value: 'haiku', displayName: 'Haiku', description: 'Haiku 4.5 · Fastest for quick answers' },
      { value: 'claude-opus-4-5', displayName: 'Opus 4.5', description: 'Newer version available' },
    ]);
    expect(out.map(({ model }) => [model.id, model.name])).toEqual([
      ['claude-opus-5-5', 'Opus 5.5'],
      ['claude-fable-5-1', 'Fable 5.1'],
      ['claude-sonnet-5', 'Sonnet 5'],
      ['claude-haiku-4-5', 'Haiku 4.5'],
      ['claude-opus-4-5', 'Opus 4.5'],
    ]);
    expect(out[0]!.model.discoveredMetadata?.name).toBeUndefined();
    expect(out[1]!.model.discoveredMetadata?.name).toBeUndefined();
    expect(out[4]!.model.discoveredMetadata?.name).toBe('Opus 4.5');
  });

  it('目录未登记的新版本照样显示,id 与名称按说明里的版本生成(不被显示成已登记的旧版本)', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    const out = mapAnthropicSdkModels([
      { value: 'fable', displayName: 'Fable', description: 'Fable 9.9 · Newest' },
      { value: 'claude-fable-5-1', displayName: 'Fable', description: 'Fable 5.1 · Previous' },
    ]);
    expect(out.map(({ model }) => [model.id, model.name])).toEqual([
      ['claude-fable-9-9', 'Fable 9.9'],
      ['claude-fable-5-1', 'Fable 5.1'],
    ]);
    expect(out[0]!.model.contextWindowVerified).toBeUndefined();

    const explicit = mapAnthropicSdkModels([
      { value: 'claude-fable-9-9[1m]', displayName: 'Fable', description: 'Fable 9.9 · Newest' },
    ]);
    expect(explicit.map(({ model }) => [model.id, model.name])).toEqual([
      ['claude-fable-9-9', 'Fable 9.9'],
    ]);
  });

  it('名称里只有上下文长度(1M)时不当作版本号,改用目录名称或按 id 推导', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    const out = mapAnthropicSdkModels([
      { value: 'opus[1m]', displayName: 'Opus (1M context)', description: 'Opus 5.6 with 1M context · Most capable' },
      { value: 'sonnet[1m]', displayName: 'Sonnet (1M context)', description: 'Sonnet 9.9 with 1M context · New' },
    ]);
    expect(out.map(({ model }) => [model.id, model.name])).toEqual([
      ['claude-opus-5-6', 'Opus 5.6'],
      ['claude-sonnet-9-9', 'Sonnet 9.9'],
    ]);
    expect(out[0]!.model).toMatchObject({
      contextWindow: 1_000_000,
      contextWindowVerified: true,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      defaultEffort: 'high',
    });
    expect(out[1]!.model.contextWindowVerified).toBeUndefined();
    expect(out.every(({ model }) => model.discoveredMetadata?.name === undefined)).toBe(true);
  });

  it('目录已登记的 Opus 5.6 与 Sonnet 5.6 在 SDK 省略能力字段时继承官方窗口与五档推理', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    const out = mapAnthropicSdkModels([
      { value: 'default', resolvedModel: 'claude-opus-5-6[1m]', displayName: 'Default (recommended)' },
      { value: 'sonnet', resolvedModel: 'claude-sonnet-5-6', displayName: 'Sonnet' },
    ]);
    expect(out.map(({ model }) => ({
      id: model.id,
      name: model.name,
      contextWindow: model.contextWindow,
      contextWindowVerified: model.contextWindowVerified,
      efforts: model.efforts,
      defaultEffort: model.defaultEffort,
    }))).toEqual([
      {
        id: 'claude-opus-5-6',
        name: 'Opus 5.6',
        contextWindow: 1_000_000,
        contextWindowVerified: true,
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultEffort: 'high',
      },
      {
        id: 'claude-sonnet-5-6',
        name: 'Sonnet 5.6',
        contextWindow: 1_000_000,
        contextWindowVerified: true,
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultEffort: 'high',
      },
    ]);
  });

  it('简称与说明的系列不符、版本多于两段或缺说明时放弃,不猜', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    const out = mapAnthropicSdkModels([
      { value: 'opus', displayName: 'Opus', description: 'Sonnet 5 · Best for everyday tasks' },
      { value: 'sonnet', displayName: 'Sonnet', description: 'Sonnet 5.0.1 · Patch' },
      { value: 'haiku', displayName: 'Haiku' },
      { value: 'opusplan', displayName: 'Opus Plan', description: 'Opus 5.5 in plan mode' },
    ]);
    expect(out).toEqual([]);
  });

  it('[1m] 长上下文后缀归一并去重(顶栏误报「已断开」回归):目录基线按裸 id 命中', () => {
    const out = mapAnthropicSdkModels([
      { value: 'claude-fable-5[1m]', displayName: 'Fable 5' },
      { value: 'claude-fable-5', displayName: 'Fable 5 dup' },
      { value: 'claude-opus-4-8-20260401[1m]', displayName: 'Opus 4.8' },
    ]);
    expect(out.map((e) => e.model.id)).toEqual(['claude-fable-5', 'claude-opus-4-8']);
    expect(out[0].model.name).toBe('Fable 5');
    expect(out[0].model.efforts).toContain('xhigh');
  });

  it('坏输入安全:非数组 / 空条目 / 缺 value 全部跳过', () => {
    expect(mapAnthropicSdkModels(null)).toEqual([]);
    expect(mapAnthropicSdkModels([null, {}, { value: '' }, 42])).toEqual([]);
  });

  it('defaultEffort:含 high 取 high,否则取最后一档', () => {
    const out = mapAnthropicSdkModels([
      { value: 'claude-x', displayName: 'X', supportedEffortLevels: ['low', 'medium'] },
    ]);
    expect(out[0].model.defaultEffort).toBe('medium');
  });
});

describe('isDegenerateModelListShrink(退化快照护栏,纯函数)', () => {
  it('骤减(一次少 2 条以上且掉到不足现值一半)判退化;增长 / 持平 / 首次 / 单步递减放行', () => {
    expect(isDegenerateModelListShrink(7, 1)).toBe(true);
    expect(isDegenerateModelListShrink(5, 2)).toBe(true);
    expect(isDegenerateModelListShrink(3, 1)).toBe(true);
    expect(isDegenerateModelListShrink(0, 1)).toBe(false);
    expect(isDegenerateModelListShrink(3, 7)).toBe(false);
    expect(isDegenerateModelListShrink(7, 7)).toBe(false);
    expect(isDegenerateModelListShrink(7, 6)).toBe(false);
    expect(isDegenerateModelListShrink(2, 1)).toBe(false);
    expect(isDegenerateModelListShrink(4, 2)).toBe(false);
  });
});

describe('noteAnthropicSdkSupportedModels(登录态门控 + 合并纪律)', () => {
  const fetchSpy = vi.fn(async () => {
    throw new Error('anthropic model discovery must not perform HTTP requests');
  });

  beforeEach(() => {
    resetAnthropicDiscoveryForTest();
    setAnthropicDiscoveredModels([]);
    authState.loggedIn = true;
    fetchSpy.mockClear();
    vi.stubGlobal('fetch', fetchSpy);
  });

  afterEach(async () => {
    await clearAnthropicDiscoveredModels();
    await waitForAnthropicDiscoveryIdleForTest();
    expect(fetchSpy).not.toHaveBeenCalled();
    resetAnthropicDiscoveryForTest();
    setAnthropicDiscoveredModels([]);
    vi.unstubAllGlobals();
    await fsp.rm(TEST_USER_DATA, { recursive: true, force: true });
  });

  it.each([
    ['Connection error', true],
    ['Request timed out: supportedModels probe', true],
    ['cli exited', false],
  ])('preserves the pool probe failure category: %s', async (message, unreachable) => {
    const failure = new Error(message);
    setAnthropicModelProbe(async () => { throw failure; });
    const wrapped = poolProbe.set.mock.calls.at(-1)![0];
    const result = wrapped({}, []);
    if (unreachable) await expect(result).rejects.toBeInstanceOf(AccountServiceUnreachableError);
    else await expect(result).rejects.toBe(failure);
    setAnthropicModelProbe(null);
  });

  it('dispatches to pool discovery only when this test supplies a pool', async () => {
    const standaloneProbe = vi.fn(async () => true);
    setAnthropicModelProbe(standaloneProbe);
    poolProbe.readPool.mockReturnValue({ strategy: 'order', accounts: [] });
    poolProbe.refresh.mockResolvedValueOnce(true);
    try {
      await expect(refreshAnthropicModelsFromProbe()).resolves.toBe(true);
      expect(poolProbe.refresh).toHaveBeenLastCalledWith(true);
      expect(standaloneProbe).not.toHaveBeenCalled();
    } finally {
      poolProbe.readPool.mockReturnValue(null);
    }
    await expect(refreshAnthropicModelsFromProbe()).resolves.toBe(true);
    expect(standaloneProbe).toHaveBeenCalledOnce();
  });

  it('主动探测接受 SDK resolvedModel 并保留 Fable 5.2 的 Fast 能力', async () => {
    setAnthropicModelProbe(async (onModels) => {
      onModels([
        { value: 'fable', resolvedModel: 'claude-fable-5-2', displayName: 'Fable 5.2',
          description: 'For your toughest challenges', supportsFastMode: true },
        { value: 'claude-fable-5-1', displayName: 'Fable 5.1' },
      ]);
      return true;
    });
    await expect(refreshAnthropicModelsFromProbe()).resolves.toBe(true);
    await waitForAnthropicDiscoveryIdleForTest();
    expect(anthropicIds()).toEqual(['claude-fable-5-2', 'claude-fable-5-1']);
    expect(anthropicModel('claude-fable-5-2')).toMatchObject({ name: 'Fable 5.2', supportsFastMode: true });
  });

  it('主动探测按发起时的授权世代生效:探测期间换号,旧账号的迟到清单不写入', async () => {
    setAnthropicModelProbe(async (onModels) => {
      onModels([{ value: 'claude-opus-4-8', displayName: 'Opus 4.8' }]);
      return true;
    });
    await expect(refreshAnthropicModelsFromProbe()).resolves.toBe(true);
    expect(anthropicIds()).toEqual(['claude-opus-4-8']);

    setAnthropicModelProbe(async (onModels) => {
      await clearAnthropicDiscoveredModels();
      onModels([{ value: 'claude-opus-4-8', displayName: 'Account A Opus 4.8' }]);
      return true;
    });
    await expect(refreshAnthropicModelsFromProbe()).resolves.toBe(false);
    await waitForAnthropicDiscoveryIdleForTest();
    expect(anthropicIds()).toEqual([]);
    const cache = path.join(TEST_USER_DATA, 'model-discovery', 'anthropic-models.json');
    await expect(fsp.access(cache)).rejects.toMatchObject({ code: 'ENOENT' });
    setAnthropicModelProbe(null);
  });

  it('探测被注销(maker 重置)后,旧探测的迟到结果不生效,新探测也不复用它', async () => {
    let deliverOld!: () => void;
    setAnthropicModelProbe(
      (onModels) =>
        new Promise<boolean>((resolve) => {
          deliverOld = () => {
            onModels([{ value: 'claude-opus-4-8', displayName: 'Opus 4.8' }]);
            resolve(true);
          };
        }),
    );
    const oldFlight = refreshAnthropicModelsFromProbe();
    setAnthropicModelProbe(null);
    await expect(refreshAnthropicModelsFromProbe()).resolves.toBe(false);

    const freshProbe = vi.fn(async (onModels: (models: unknown[]) => void) => {
      onModels([{ value: 'claude-sonnet-4-5', displayName: 'Sonnet 4.5' }]);
      return true;
    });
    setAnthropicModelProbe(freshProbe);
    await expect(refreshAnthropicModelsFromProbe()).resolves.toBe(true);
    expect(freshProbe).toHaveBeenCalledTimes(1);

    deliverOld();
    await expect(oldFlight).resolves.toBe(false);
    expect(anthropicIds()).toEqual(['claude-sonnet-4-5']);
    setAnthropicModelProbe(null);
  });

  it('终端里直接换号(不经登出):先清旧账号清单与在途探测,再为新账号读取', async () => {
    let deliverA!: () => void;
    const probe = vi.fn<(onModels: (models: unknown[]) => void) => Promise<boolean>>();
    probe.mockImplementationOnce(
      (onModels) =>
        new Promise<boolean>((resolve) => {
          deliverA = () => {
            onModels([{ value: 'claude-opus-4-8', displayName: 'Account A Opus 4.8' }]);
            resolve(true);
          };
        }),
    );
    probe.mockImplementationOnce(async (onModels) => {
      onModels([{ value: 'claude-sonnet-4-5', displayName: 'Sonnet 4.5' }]);
      return true;
    });
    setAnthropicModelProbe(probe);

    syncAnthropicModelsWithClaudeLogin({ loggedIn: true, email: 'a@example.test' });
    await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(1));
    syncAnthropicModelsWithClaudeLogin({ loggedIn: true, email: 'b@example.test' });
    await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(anthropicIds()).toEqual(['claude-sonnet-4-5']));

    deliverA();
    await waitForAnthropicDiscoveryIdleForTest();
    expect(anthropicIds()).toEqual(['claude-sonnet-4-5']);
    setAnthropicModelProbe(null);
  });

  it('keeps display-name changes out of model discovery while preserving login changes', async () => {
    resetClaudeCliLoginStatusForTest();
    const display = vi.fn();
    const stopDisplay = onClaudeCliLoginStatusChange(display);
    const stopModels = onClaudeCliLoginStatusChange(syncAnthropicModelsWithClaudeLogin, {
      includeDisplayNameChanges: false,
    });
    let modelId = 'claude-opus-4-8';
    const probe = vi.fn(async (onModels: (models: unknown[]) => void) => {
      onModels([{ value: modelId }]);
      return true;
    });
    setAnthropicModelProbe(probe);
    const status = { loggedIn: true, email: 'a@example.test', subscriptionType: 'pro',
      planTier: 'pro', authMethod: 'claude.ai', planDisplayName: 'Ultra' };
    try {
      publishClaudeCliLoginStatus(status);
      await waitForAnthropicDiscoveryIdleForTest();
      expect(anthropicIds()).toEqual(['claude-opus-4-8']);
      for (const planDisplayName of [undefined, 'Ultra']) {
        publishClaudeCliLoginStatus({ ...status, planDisplayName });
        await waitForAnthropicDiscoveryIdleForTest();
        expect(peekClaudeCliLoginStatus()?.planDisplayName).toBe(planDisplayName);
        expect(anthropicIds()).toEqual(['claude-opus-4-8']);
      }
      expect(display).toHaveBeenCalledTimes(3);
      expect(probe).toHaveBeenCalledTimes(1);

      const upgraded = { ...status, subscriptionType: 'max', planTier: 'max_20x' };
      publishClaudeCliLoginStatus(upgraded);
      await waitForAnthropicDiscoveryIdleForTest();
      expect(probe).toHaveBeenCalledTimes(2);

      modelId = 'claude-sonnet-4-5';
      publishClaudeCliLoginStatus({ ...upgraded, email: 'b@example.test' });
      await vi.waitFor(() => expect(anthropicIds()).toEqual(['claude-sonnet-4-5']));
      expect(probe).toHaveBeenCalledTimes(3);

      authState.loggedIn = false;
      publishClaudeCliLoginStatus({ loggedIn: false });
      await waitForAnthropicDiscoveryIdleForTest();
      expect(anthropicIds()).toEqual([]);
    } finally {
      stopDisplay();
      stopModels();
      resetClaudeCliLoginStatusForTest();
      setAnthropicModelProbe(null);
    }
  });

  it('同一账号的重复登录态变化不清空清单', async () => {
    const probe = vi.fn(async (onModels: (models: unknown[]) => void) => {
      onModels([{ value: 'claude-sonnet-4-5', displayName: 'Sonnet 4.5' }]);
      return true;
    });
    setAnthropicModelProbe(probe);
    syncAnthropicModelsWithClaudeLogin({ loggedIn: true, email: 'a@example.test' });
    await vi.waitFor(() => expect(anthropicIds()).toEqual(['claude-sonnet-4-5']));
    probe.mockImplementationOnce(() => new Promise<boolean>(() => {}));
    syncAnthropicModelsWithClaudeLogin({ loggedIn: true, email: 'a@example.test' });
    await waitForAnthropicDiscoveryIdleForTest();
    expect(anthropicIds()).toEqual(['claude-sonnet-4-5']);
    setAnthropicModelProbe(null);
  });

  it('未登录 Claude.ai 时不注入(登出击穿 / 纯网关用户长清单,review P1 回归)', () => {
    authState.loggedIn = false;
    noteAnthropicSdkSupportedModels([
      { value: 'claude-opus-4-8', displayName: 'Opus 4.8', supportsEffort: true, supportedEffortLevels: ['low', 'high'] },
    ]);
    expect(anthropicIds()).toEqual([]);
  });

  it('已登录时注入并生效到 active catalog', () => {
    noteAnthropicSdkSupportedModels([
      { value: 'claude-opus-4-8', displayName: 'Opus 4.8', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'] },
    ]);
    expect(anthropicIds()).toEqual(['claude-opus-4-8']);
  });

  it('直接换号边界先清旧账号清单与缓存,新账号发现失败也不继承(review P1 回归)', async () => {
    noteAnthropicSdkSupportedModels([
      { value: 'claude-opus-4-8', displayName: 'Account A Opus' },
    ]);
    await waitForAnthropicDiscoveryIdleForTest();
    const cache = path.join(TEST_USER_DATA, 'model-discovery', 'anthropic-models.json');
    await expect(fsp.access(cache)).resolves.toBeUndefined();

    await clearAnthropicDiscoveredModels();

    expect(anthropicIds()).toEqual([]);
    await expect(fsp.access(cache)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('SDK 捕获落盘后重启可从磁盘缓存恢复,逐字段明确来源一起恢复', async () => {
    noteAnthropicSdkSupportedModels([
      {
        value: 'claude-fable-5',
        displayName: 'Fable 5',
        supportsEffort: true,
        supportedEffortLevels: ['low', 'high'],
        supportsFastMode: true,
      },
    ]);
    await waitForAnthropicDiscoveryIdleForTest();
    const cacheFile = path.join(TEST_USER_DATA, 'model-discovery', 'anthropic-models.json');
    const persisted = JSON.parse(await fsp.readFile(cacheFile, 'utf-8')) as Record<string, unknown>;
    expect(persisted.explicitEffortModelIds).toEqual(['claude-fable-5']);
    expect(persisted.explicitFastModeModelIds).toEqual(['claude-fable-5']);
    expect(persisted).not.toHaveProperty('pendingShrink');

    resetAnthropicDiscoveryForTest();
    setAnthropicDiscoveredModels([]);
    expect(anthropicIds()).toEqual([]);
    await loadAnthropicModelsFromDiskCache();
    expect(anthropicModel('claude-fable-5')).toMatchObject({
      name: 'Fable 5',
      efforts: ['low', 'high'],
      supportsFastMode: true,
    });
  });

  it('旧版缓存里只有系列名的型号名称在恢复时改用目录名称', async () => {
    setActiveCatalog(BUNDLED_CATALOG);
    const cacheDir = path.join(TEST_USER_DATA, 'model-discovery');
    await fsp.mkdir(cacheDir, { recursive: true });
    await fsp.writeFile(
      path.join(cacheDir, 'anthropic-models.json'),
      JSON.stringify({
        fetchedAt: '2026-09-26T10:58:52.989Z',
        models: [
          {
            id: 'claude-fable-5-1',
            discoveredMetadata: { name: 'Fable', description: 'Fable 5.1 · Most capable' },
            name: 'Fable',
            group: 'anthropic',
            contextWindow: 1_000_000,
            efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
            defaultEffort: 'high',
            supportsFastMode: false,
            status: 'active',
          },
        ],
      }),
      'utf-8',
    );

    await loadAnthropicModelsFromDiskCache();
    expect(anthropicModel('claude-fable-5-1')?.name).toBe('Fable 5.1');
  });

  it('未连接本机 Claude Code 登录时不加载残留磁盘缓存', async () => {
    const cacheDir = path.join(TEST_USER_DATA, 'model-discovery');
    await fsp.mkdir(cacheDir, { recursive: true });
    await fsp.writeFile(
      path.join(cacheDir, 'anthropic-models.json'),
      JSON.stringify({
        fetchedAt: '2026-07-19T00:00:00.000Z',
        models: [
          {
            id: 'claude-opus-4-8',
            name: 'Opus 4.8',
            group: 'anthropic',
            sortOrder: 0,
            contextWindow: 1_000_000,
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'high',
            supportsFastMode: false,
            status: 'active',
          },
        ],
      }),
      'utf-8',
    );

    authState.loggedIn = false;
    await loadAnthropicModelsFromDiskCache();
    expect(anthropicIds()).toEqual([]);

    authState.loggedIn = true;
    await loadAnthropicModelsFromDiskCache();
    expect(anthropicIds()).toEqual(['claude-opus-4-8']);
  });

  it('登出删除排在旧 SDK 在途持久化之后,缓存不会死灰复燃(review P1 回归)', async () => {
    const originalWriteFile = fsp.writeFile.bind(fsp);
    let releaseWrite!: () => void;
    let signalWriteStarted!: () => void;
    const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; });
    const writeStarted = new Promise<void>((resolve) => { signalWriteStarted = resolve; });
    const writeSpy = vi.spyOn(fsp, 'writeFile').mockImplementationOnce(async (...args) => {
      signalWriteStarted();
      await writeGate;
      return originalWriteFile(...args);
    });

    try {
      noteAnthropicSdkSupportedModels([
        { value: 'claude-opus-4-8', displayName: 'Account A Opus' },
      ]);
      await writeStarted;
      authState.loggedIn = false;
      const clearPromise = clearAnthropicDiscoveredModels();
      releaseWrite();
      await clearPromise;
      await waitForAnthropicDiscoveryIdleForTest();

      const cache = path.join(TEST_USER_DATA, 'model-discovery', 'anthropic-models.json');
      expect(anthropicIds()).toEqual([]);
      await expect(fsp.access(cache)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      releaseWrite();
      writeSpy.mockRestore();
    }
  });

  it('磁盘缓存脏 id 自愈:历史缓存里的 [1m] 后缀 id 加载时归一化 + 去重 + 记账跟随', async () => {
    const cacheDir = path.join(TEST_USER_DATA, 'model-discovery');
    await fsp.mkdir(cacheDir, { recursive: true });
    const dirtyModel = (id: string, name: string, sortOrder: number) => ({
      id,
      name,
      group: 'anthropic',
      sortOrder,
      contextWindow: 1_000_000,
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'high',
      supportsFastMode: false,
      status: 'active',
    });
    await fsp.writeFile(
      path.join(cacheDir, 'anthropic-models.json'),
      JSON.stringify({
        fetchedAt: '2026-07-30T00:00:00.000Z',
        models: [
          dirtyModel('claude-fable-5[1m]', 'Fable 5', 0),
          dirtyModel('claude-fable-5', 'Fable 5 dup', 1),
          dirtyModel('claude-opus-4-8', 'Opus 4.8', 2),
        ],
        explicitWindows: { 'claude-fable-5[1m]': 800_000 },
        explicitEffortModelIds: ['claude-fable-5[1m]'],
      }),
      'utf-8',
    );

    await loadAnthropicModelsFromDiskCache();
    expect(anthropicIds()).toEqual(['claude-fable-5', 'claude-opus-4-8']);
    expect(anthropicModel('claude-fable-5')?.name).toBe('Fable 5');

    noteAnthropicSdkSupportedModels([{ value: 'claude-fable-5[1m]', displayName: 'Fable 5' }]);
    expect(anthropicModel('claude-fable-5')).toMatchObject({
      contextWindow: 400_000,
      contextWindowMax: 800_000,
    });
    expect(anthropicModel('claude-fable-5')?.efforts).toEqual(['low', 'medium', 'high']);
  });

  it('退化捕获只合并同 id 能力、不缩减清单;正常演进照常生效', () => {
    noteAnthropicSdkSupportedModels([
      { value: 'claude-fable-5', displayName: 'Fable 5' },
      { value: 'claude-opus-4-8', displayName: 'Opus 4.8' },
      { value: 'claude-sonnet-5', displayName: 'Sonnet 5' },
      { value: 'claude-haiku-4-5', displayName: 'Haiku 4.5' },
    ]);
    expect(anthropicIds()).toHaveLength(4);
    noteAnthropicSdkSupportedModels([
      {
        value: 'claude-fable-5',
        displayName: 'Fable',
        supportsFastMode: true,
      },
    ]);
    expect(anthropicIds()).toHaveLength(4);
    expect(anthropicModel('claude-fable-5')).toMatchObject({
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      defaultEffort: 'high',
      supportsFastMode: true,
    });
    noteAnthropicSdkSupportedModels([
      {
        value: 'claude-fable-5',
        displayName: 'Fable',
        supportsEffort: true,
        supportedEffortLevels: ['low', 'medium', 'high', 'xhigh'],
      },
    ]);
    expect(anthropicIds()).toHaveLength(4);
    expect(anthropicModel('claude-fable-5')).toMatchObject({
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'high',
      supportsFastMode: true,
    });
    expect(anthropicModel('claude-opus-4-8')?.efforts).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
    expect(fetchSpy).not.toHaveBeenCalled();
    noteAnthropicSdkSupportedModels([{ value: 'claude-fable-5', displayName: 'Fable' }]);
    expect(anthropicIds()).toHaveLength(4);
    expect(anthropicModel('claude-fable-5')?.efforts).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
    ]);
    noteAnthropicSdkSupportedModels([
      { value: 'claude-fable-5', displayName: 'Fable 5' },
      { value: 'claude-opus-4-8', displayName: 'Opus 4.8' },
      { value: 'claude-sonnet-5', displayName: 'Sonnet 5' },
    ]);
    expect(anthropicIds()).toHaveLength(3);
    expect(anthropicModel('claude-fable-5')?.efforts).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
    ]);
  });

  it('无能力信息的捕获不打回已精化条目的档位 / fast(合并纪律)', () => {
    noteAnthropicSdkSupportedModels([
      {
        value: 'claude-opus-4-8',
        displayName: 'Opus 4.8',
        supportsEffort: true,
        supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
        supportsFastMode: true,
      },
    ]);
    noteAnthropicSdkSupportedModels([{ value: 'claude-opus-4-8', displayName: 'Opus 4.8' }]);
    expect(anthropicModel('claude-opus-4-8')).toMatchObject({
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      defaultEffort: 'high',
      supportsFastMode: true,
    });
  });

  it('磁盘恢复即用当前目录基线替换旧版缓存的三档合成值', async () => {
    const cacheDir = path.join(TEST_USER_DATA, 'model-discovery');
    const cacheFile = path.join(cacheDir, 'anthropic-models.json');
    await fsp.mkdir(cacheDir, { recursive: true });
    await fsp.writeFile(
      cacheFile,
      JSON.stringify({
        fetchedAt: '2026-07-22T00:00:00.000Z',
        models: [
          {
            id: 'claude-fable-5',
            name: 'Fable from stale cache',
            group: 'anthropic',
            sortOrder: 0,
            contextWindow: 1_000_000,
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'high',
            supportsFastMode: false,
            status: 'active',
          },
        ],
        explicitCapabilityModelIds: ['claude-fable-5'],
      }),
      'utf-8',
    );
    await loadAnthropicModelsFromDiskCache();
    expect(anthropicModel('claude-fable-5')?.efforts).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);

    noteAnthropicSdkSupportedModels([{ value: 'claude-fable-5', displayName: 'Fable 5' }]);
    await waitForAnthropicDiscoveryIdleForTest();

    expect(anthropicModel('claude-fable-5')).toMatchObject({
      name: 'Fable 5',
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      defaultEffort: 'high',
    });
    const persisted = JSON.parse(await fsp.readFile(cacheFile, 'utf-8')) as {
      explicitEffortModelIds?: unknown;
      explicitFastModeModelIds?: unknown;
      models: Array<{ id: string; efforts: string[] }>;
    };
    expect(persisted.models.find((model) => model.id === 'claude-fable-5')?.efforts).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
    expect(persisted.explicitEffortModelIds).toEqual([]);
    expect(persisted.explicitFastModeModelIds).toEqual([]);
  });

  it('SDK fast-only 捕获跨重启只更新 fast,保留已持久化的明确 effort', async () => {
    const cacheDir = path.join(TEST_USER_DATA, 'model-discovery');
    const cacheFile = path.join(cacheDir, 'anthropic-models.json');
    await fsp.mkdir(cacheDir, { recursive: true });
    await fsp.writeFile(
      cacheFile,
      JSON.stringify({
        fetchedAt: '2026-07-22T00:00:00.000Z',
        models: [
          {
            id: 'claude-fable-5',
            name: 'Fable from SDK',
            group: 'anthropic',
            sortOrder: 0,
            contextWindow: 1_000_000,
            efforts: ['low', 'medium', 'high', 'xhigh'],
            defaultEffort: 'high',
            supportsFastMode: true,
            status: 'active',
          },
        ],
        explicitEffortModelIds: ['claude-fable-5', 'claude-removed-model'],
        explicitFastModeModelIds: ['claude-fable-5', 'claude-removed-model'],
      }),
      'utf-8',
    );
    await loadAnthropicModelsFromDiskCache();

    noteAnthropicSdkSupportedModels([
      { value: 'claude-fable-5', displayName: 'Fable 5', supportsFastMode: false },
    ]);
    await waitForAnthropicDiscoveryIdleForTest();

    expect(anthropicModel('claude-fable-5')).toMatchObject({
      name: 'Fable 5',
      efforts: ['low', 'medium', 'high', 'xhigh'],
      supportsFastMode: false,
    });
    const persisted = JSON.parse(await fsp.readFile(cacheFile, 'utf-8')) as {
      explicitEffortModelIds?: unknown;
      explicitFastModeModelIds?: unknown;
    };
    expect(persisted.explicitEffortModelIds).toEqual(['claude-fable-5']);
    expect(persisted.explicitFastModeModelIds).toEqual(['claude-fable-5']);
  });

  it('磁盘缓存会按当前目录修正未明确声明的旧窗口', async () => {
    setActiveCatalog(BUNDLED_CATALOG);

    const cacheDir = path.join(TEST_USER_DATA, 'model-discovery');
    await fsp.mkdir(cacheDir, { recursive: true });
    await fsp.writeFile(
      path.join(cacheDir, 'anthropic-models.json'),
      JSON.stringify({
        fetchedAt: '2026-07-19T00:00:00.000Z',
        models: [
          {
            id: 'claude-sonnet-4-5',
            name: 'Sonnet 4.5',
            group: 'anthropic',
            sortOrder: 0,
            contextWindow: 1_000_000,
            efforts: [],
            defaultEffort: null,
            supportsFastMode: false,
            status: 'active',
          },
        ],
      }),
      'utf-8',
    );

    await loadAnthropicModelsFromDiskCache();

    expect(anthropicModel('claude-sonnet-4-5')?.contextWindow).toBe(200_000);
  });

  it('磁盘缓存按当前目录刷新非明确 effort,同时保留明确能力', async () => {
    const cacheDir = path.join(TEST_USER_DATA, 'model-discovery');
    await fsp.mkdir(cacheDir, { recursive: true });
    await fsp.writeFile(
      path.join(cacheDir, 'anthropic-models.json'),
      JSON.stringify({
        fetchedAt: '2026-07-22T00:00:00.000Z',
        models: [
          {
            id: 'claude-sonnet-5',
            name: 'Sonnet 5',
            group: 'anthropic',
            sortOrder: 0,
            contextWindow: 1_000_000,
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'high',
            supportsFastMode: false,
            status: 'active',
          },
          {
            id: 'claude-opus-5',
            name: 'Opus 5',
            group: 'anthropic',
            sortOrder: 1,
            contextWindow: 1_000_000,
            efforts: ['low', 'high'],
            defaultEffort: 'high',
            supportsFastMode: false,
            status: 'active',
          },
        ],
        explicitEffortModelIds: ['claude-opus-5'],
      }),
      'utf-8',
    );

    await loadAnthropicModelsFromDiskCache();

    expect(anthropicModel('claude-sonnet-5')).toMatchObject({
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      defaultEffort: 'high',
    });
    expect(anthropicModel('claude-opus-5')).toMatchObject({
      efforts: ['low', 'high'],
      defaultEffort: 'high',
    });
  });

  it('磁盘缓存恢复 explicitWindows:重启后 SDK 捕获不把旧版 HTTP 明说窗口打回猜测值(review P2 回归)', async () => {
    const cacheDir = path.join(TEST_USER_DATA, 'model-discovery');
    await fsp.mkdir(cacheDir, { recursive: true });
    await fsp.writeFile(
      path.join(cacheDir, 'anthropic-models.json'),
      JSON.stringify({
        fetchedAt: '2026-07-19T00:00:00.000Z',
        models: [
          {
            id: 'claude-opus-4-8',
            name: 'Opus 4.8',
            group: 'anthropic',
            sortOrder: 0,
            contextWindow: 900_000,
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'high',
            supportsFastMode: false,
            status: 'active',
          },
        ],
        explicitWindows: { 'claude-opus-4-8': 900_000 },
      }),
      'utf-8',
    );
    await loadAnthropicModelsFromDiskCache();
    expect(anthropicModel('claude-opus-4-8')).toMatchObject({
      contextWindow: 400_000,
      contextWindowMax: 900_000,
    });
    noteAnthropicSdkSupportedModels([
      { value: 'claude-opus-4-8', displayName: 'Opus 4.8', supportsEffort: true, supportedEffortLevels: ['low', 'high'] },
    ]);
    expect(anthropicModel('claude-opus-4-8')).toMatchObject({
      contextWindow: 400_000,
      contextWindowMax: 900_000,
      efforts: ['low', 'high'],
    });
  });

  it('磁盘缓存重载抹掉旧 provenance,不让启发式窗口冒充已核实', async () => {
    const cacheDir = path.join(TEST_USER_DATA, 'model-discovery');
    await fsp.mkdir(cacheDir, { recursive: true });
    await fsp.writeFile(
      path.join(cacheDir, 'anthropic-models.json'),
      JSON.stringify({
        fetchedAt: '2026-07-19T00:00:00.000Z',
        models: [
          {
            id: 'claude-haiku-removed-from-catalog',
            name: 'Haiku (removed)',
            group: 'anthropic',
            sortOrder: 0,
            contextWindow: 200_000,
            contextWindowVerified: true,
            efforts: [],
            defaultEffort: null,
            supportsFastMode: false,
            status: 'active',
          },
        ],
      }),
      'utf-8',
    );
    await loadAnthropicModelsFromDiskCache();

    const reloaded = anthropicModel('claude-haiku-removed-from-catalog');
    expect(reloaded?.contextWindow).toBe(200_000);
    expect(reloaded?.contextWindowVerified).toBeUndefined();
  });

  it('SDK 重映射不得擦掉旧缓存 HTTP 明说窗口的 provenance(目录未覆盖的新模型)', async () => {
    const cacheDir = path.join(TEST_USER_DATA, 'model-discovery');
    await fsp.mkdir(cacheDir, { recursive: true });
    await fsp.writeFile(
      path.join(cacheDir, 'anthropic-models.json'),
      JSON.stringify({
        fetchedAt: '2026-07-19T00:00:00.000Z',
        models: [
          {
            id: 'claude-brandnew-9',
            name: 'Brand New 9',
            group: 'anthropic',
            sortOrder: 0,
            contextWindow: 640_000,
            contextWindowVerified: true,
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'high',
            supportsFastMode: false,
            status: 'active',
          },
        ],
        explicitWindows: { 'claude-brandnew-9': 640_000 },
      }),
      'utf-8',
    );
    await loadAnthropicModelsFromDiskCache();
    expect(anthropicModel('claude-brandnew-9')).toMatchObject({
      contextWindow: 400_000,
      contextWindowMax: 640_000,
      contextWindowVerified: true,
    });

    noteAnthropicSdkSupportedModels([
      { value: 'claude-brandnew-9', displayName: 'Brand New 9', supportsEffort: true, supportedEffortLevels: ['low', 'high'] },
    ]);
    expect(anthropicModel('claude-brandnew-9')).toMatchObject({
      contextWindow: 400_000,
      contextWindowMax: 640_000,
      contextWindowVerified: true,
      efforts: ['low', 'high'],
    });
  });
});

describe('Claude 5.5 目录基线', () => {
  it('Haiku 5.5 / Sonnet 5.5 能力缺席时取目录五档(默认 high)', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    const out = mapAnthropicSdkModels([
      { value: 'claude-haiku-5-5', displayName: 'Haiku 5.5' },
      { value: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5' },
    ]);
    for (const entry of out) {
      expect(entry.model).toMatchObject({
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultEffort: 'high',
        contextWindow: 1_000_000,
      });
    }
  });
});
