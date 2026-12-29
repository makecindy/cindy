import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelRegistry } from '@cindy/model-providers';

beforeEach(() => {
  vi.resetModules();
});

interface StubModel {
  id: string;
  displayName: string;
  contextWindow: number;
  efforts: string[];
  defaultEffort: string;
  sortOrder?: number;
  defaultEnabled?: boolean;
  newSessionDefault?: ('claude-code' | 'codex' | 'pi')[];
}

type StubByAgent = Partial<Record<'claude-code' | 'codex' | 'pi', StubModel[]>>;

function model(id: string, over: Partial<StubModel> = {}): StubModel {
  return {
    id,
    displayName: id,
    contextWindow: 200_000,
    efforts: ['high'],
    defaultEffort: 'high',
    ...over,
  };
}

function stubCapabilities(byAgent: StubByAgent): void {
  const getCapabilities = vi.fn(async (kind: 'claude-code' | 'codex' | 'pi') => ({
    availableModels: byAgent[kind] ?? [],
    hasFastMode: false,
    effortLevels: [],
    permissionModes: [],
  }));
  vi.stubGlobal('window', { electronAPI: { maker: { getCapabilities } } });
}

async function loadWith(byAgent: StubByAgent) {
  stubCapabilities(byAgent);
  const caps = await import('@/hooks/useAgentCapabilities');
  const md = await import('@/lib/modelDefinitions');
  await caps.preloadAllCapabilities();
  return md;
}

describe('getDefaultModelForVendor', () => {
  it('取 sortOrder 最小的模型，而不是清单里排前面的', async () => {
    const md = await loadWith({
      'claude-code': [
        model('first-in-list', { sortOrder: 30 }),
        model('flagship', { sortOrder: 0 }),
      ],
      codex: [model('gpt-old', { sortOrder: 20 }), model('gpt-new', { sortOrder: 17 })],
    });

    expect(md.getDefaultModelForVendor('cc').id).toBe('flagship');
    expect(md.getDefaultModelForVendor('codex').id).toBe('gpt-new');
  });

  it('跳过默认收起的模型 —— 用户在清单里看不到它', async () => {
    const md = await loadWith({
      'claude-code': [
        model('hidden-legacy', { sortOrder: 1, defaultEnabled: false }),
        model('visible', { sortOrder: 6 }),
      ],
      codex: [],
    });

    expect(md.getDefaultModelForVendor('cc').id).toBe('visible');
  });

  it('整份清单都默认收起时退回纯排序第一，不返回空', async () => {
    const md = await loadWith({
      'claude-code': [
        model('hidden-b', { sortOrder: 9, defaultEnabled: false }),
        model('hidden-a', { sortOrder: 2, defaultEnabled: false }),
      ],
      codex: [],
    });

    expect(md.getDefaultModelForVendor('cc').id).toBe('hidden-a');
  });

  it('缺 sortOrder 的条目排末尾，同序取先出现者', async () => {
    const md = await loadWith({
      'claude-code': [model('no-order'), model('ordered', { sortOrder: 40 })],
      codex: [model('tie-first', { sortOrder: 5 }), model('tie-second', { sortOrder: 5 })],
    });

    expect(md.getDefaultModelForVendor('cc').id).toBe('ordered');
    expect(md.getDefaultModelForVendor('codex').id).toBe('tie-first');
  });

  it('不跨 vendor 串味', async () => {
    const md = await loadWith({
      'claude-code': [model('cc-only', { sortOrder: 50 })],
      codex: [model('codex-only', { sortOrder: 0 })],
    });

    expect(md.getDefaultModelForVendor('cc').id).toBe('cc-only');
    expect(md.getDefaultModelForVendor('codex').id).toBe('codex-only');
  });

  it('不修改 capabilities 缓存的清单顺序（排序必须走副本）', async () => {
    const md = await loadWith({
      'claude-code': [model('b', { sortOrder: 9 }), model('a', { sortOrder: 0 })],
      codex: [],
    });

    md.getDefaultModelForVendor('cc');
    expect(md.getModelsForVendor('cc').map((m) => m.id)).toEqual(['b', 'a']);
  });

  it('capabilities 未加载时给冷启动占位，且与 coldStartModelIdForVendor 同源', async () => {
    stubCapabilities({ 'claude-code': [], codex: [] });
    const md = await import('@/lib/modelDefinitions');

    expect(md.getDefaultModelForVendor('cc').id).toBe(md.coldStartModelIdForVendor('cc'));
    expect(md.getDefaultModelForVendor('codex').id).toBe(md.coldStartModelIdForVendor('codex'));
  });

  it('cc 冷启动占位的 id 与展示名必须是 bundled 目录里排序第一的可见 Claude 型号', async () => {
    stubCapabilities({ 'claude-code': [], codex: [] });
    const { BUNDLED_CATALOG } = await import('@cindy/model-providers');
    const md = await import('@/lib/modelDefinitions');
    const first = Object.entries(bundledMeta(BUNDLED_CATALOG, 'anthropic'))
      .filter(([, v]) => v.modelRef?.startsWith('anthropic/') &&
        v.agents?.includes('claude-code') && v.defaultEnabled !== false)
      .sort(
        ([, a], [, b]) =>
          (a.sortOrder ?? Number.MAX_SAFE_INTEGER) - (b.sortOrder ?? Number.MAX_SAFE_INTEGER),
      )[0];

    expect(first).toBeDefined();
    expect(md.coldStartModelIdForVendor('cc')).toBe(first?.[0]);
    expect(md.getDefaultModelForVendor('cc').label).toBe(first?.[1].name);
  });

  it('codex 冷启动占位必须是目录里属 codex tab、默认可见、非折扣组的模型', async () => {
    stubCapabilities({ 'claude-code': [], codex: [] });
    const { BUNDLED_CATALOG } = await import('@cindy/model-providers');
    const md = await import('@/lib/modelDefinitions');
    const meta = bundledMeta(BUNDLED_CATALOG, 'openai');
    const placeholder = md.coldStartModelIdForVendor('codex');
    const entry = meta[placeholder];

    expect(entry).toBeDefined();
    expect(entry?.agents).toContain('codex');
    expect(entry?.defaultEnabled).not.toBe(false);
    expect(entry?.group).not.toBe('gpt-budget');
    expect(md.getDefaultModelForVendor('codex').label).toBe(entry?.name);
  });
});

describe('newSessionDefault（专用默认种子标记）', () => {
  it('被标记的模型优先，即便 sortOrder 不是最小', async () => {
    const md = await loadWith({
      'claude-code': [
        model('flagship-by-order', { sortOrder: 0 }),
        model('deepseek', { sortOrder: 44, newSessionDefault: ['claude-code'] }),
      ],
      codex: [
        model('gpt-first', { sortOrder: 0 }),
        model('deepseek', { sortOrder: 44, newSessionDefault: ['claude-code', 'codex'] }),
      ],
    });

    expect(md.getDefaultModelForVendor('cc').id).toBe('deepseek');
    expect(md.getDefaultModelForVendor('codex').id).toBe('deepseek');
    expect(md.newSessionDefaultModelId('cc')).toBe('deepseek');
    expect(md.newSessionDefaultModelId('codex')).toBe('deepseek');
  });

  it('没有任何标记时逐字节回退到「排序第一可见」', async () => {
    const md = await loadWith({
      'claude-code': [model('a', { sortOrder: 5 }), model('b', { sortOrder: 1 })],
    });

    expect(md.getDefaultModelForVendor('cc').id).toBe('b');
    expect(md.newSessionDefaultModelId('cc')).toBeNull();
  });

  it('标记只对声明的 agent 生效（只标 claude-code 时 codex 不选它）', async () => {
    const md = await loadWith({
      codex: [
        model('gpt-first', { sortOrder: 0 }),
        model('cc-only-default', { sortOrder: 44, newSessionDefault: ['claude-code'] }),
      ],
    });

    expect(md.getDefaultModelForVendor('codex').id).toBe('gpt-first');
    expect(md.newSessionDefaultModelId('codex')).toBeNull();
  });

  it('被标记但默认收起(defaultEnabled:false)时不选，回退排序第一', async () => {
    const md = await loadWith({
      'claude-code': [
        model('visible', { sortOrder: 5 }),
        model('hidden-flagged', {
          sortOrder: 0,
          defaultEnabled: false,
          newSessionDefault: ['claude-code'],
        }),
      ],
    });

    expect(md.getDefaultModelForVendor('cc').id).toBe('visible');
    expect(md.newSessionDefaultModelId('cc')).toBeNull();
  });

  it('多个被标记时按 sortOrder 决胜', async () => {
    const md = await loadWith({
      'claude-code': [
        model('flag-hi', { sortOrder: 40, newSessionDefault: ['claude-code'] }),
        model('flag-lo', { sortOrder: 10, newSessionDefault: ['claude-code'] }),
      ],
    });

    expect(md.getDefaultModelForVendor('cc').id).toBe('flag-lo');
  });

  it('省略 sortOrder 永远排在任意有限数值之后', async () => {
    const md = await loadWith({
      'claude-code': [
        model('flag-omitted', { newSessionDefault: ['claude-code'] }),
        model('flag-large-finite', {
          sortOrder: Number.MAX_SAFE_INTEGER + 1,
          newSessionDefault: ['claude-code'],
        }),
      ],
    });

    expect(md.getDefaultModelForVendor('cc').id).toBe('flag-large-finite');
  });

  it.each([
    {
      label: '相同 sortOrder',
      models: [
        model('flag-first', { sortOrder: 10, newSessionDefault: ['claude-code'] }),
        model('flag-second', { sortOrder: 10, newSessionDefault: ['claude-code'] }),
      ],
    },
    {
      label: '都省略 sortOrder',
      models: [
        model('flag-first', { newSessionDefault: ['claude-code'] }),
        model('flag-second', { newSessionDefault: ['claude-code'] }),
      ],
    },
  ])('$label 时保留 ListModels 响应顺序', async ({ models }) => {
    const md = await loadWith({ 'claude-code': models });

    expect(md.getDefaultModelForVendor('cc').id).toBe('flag-first');
  });

  it('pi 接受 v3 自己的默认标记', async () => {
    const md = await loadWith({
      pi: [
        model('sonnet', { sortOrder: 0 }),
        model('deepseek', { sortOrder: 44, newSessionDefault: ['pi'] }),
      ],
    });

    expect(md.getDefaultModelForVendor('pi').id).toBe('deepseek');
    expect(md.newSessionDefaultModelId('pi')).toBe('deepseek');
  });

  it('pi 不借用 claude-code 的默认标记', async () => {
    const md = await loadWith({
      pi: [
        model('sonnet', { sortOrder: 0 }),
        model('opus', { sortOrder: 44, newSessionDefault: ['claude-code'] }),
      ],
    });

    expect(md.getDefaultModelForVendor('pi').id).toBe('sonnet');
    expect(md.newSessionDefaultModelId('pi')).toBeNull();
  });

  it('pi 未标记时冷启动占位是 claude-sonnet-5-5（不再错落到 cc 的 opus-5）', async () => {
    stubCapabilities({});
    const md = await import('@/lib/modelDefinitions');

    expect(md.coldStartModelIdForVendor('pi')).toBe('claude-sonnet-5-5');
    expect(md.getDefaultModelForVendor('pi').id).toBe('claude-sonnet-5-5');
  });
});

interface BundledMetaEntry {
  modelRef?: string;
  agents?: readonly string[];
  group?: string;
  name?: string;
  sortOrder?: number;
  defaultEnabled?: boolean;
}

function bundledMeta(catalog: { modelRegistry?: ModelRegistry }, providerId: string): Record<string, BundledMetaEntry> {
  const models: Record<string, BundledMetaEntry> = {};
  for (const entry of catalog.modelRegistry?.models ?? []) {
    for (const route of entry.routes) {
      if (route.providerId !== providerId) continue;
      models[route.modelId] = {
        modelRef: entry.modelRef,
        agents: route.agents,
        group: entry.group,
        name: entry.name,
        sortOrder: entry.sortOrder,
        defaultEnabled: entry.defaultEnabled,
      };
    }
  }
  return models;
}
