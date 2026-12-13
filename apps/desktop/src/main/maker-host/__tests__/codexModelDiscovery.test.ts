import path from 'node:path';
import os from 'node:os';
import fsp from 'node:fs/promises';
import type { CodexModelListItem } from '@cindy/maker-core';

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../nativeProviderAuthBinding.js', () => ({ isNativeProviderAuthBound: () => true }));
vi.mock('electron', () => ({ app: { getPath: () => path.join(os.tmpdir(), 'cindy-codex-model-discovery-test') } }));
vi.mock('../../userDataPath.js', () => ({ getUserDataDir: () => path.join(os.tmpdir(), 'cindy-codex-model-discovery-test'), userDataPath: (...parts: string[]) => path.join(os.tmpdir(), 'cindy-codex-model-discovery-test', ...parts) }));
vi.mock('node:fs/promises', () => ({ default: { readFile: vi.fn() } }));

import {
  isCodexModelsCacheStale,
  isDesktopCodexModelsCacheStale,
  mapCodexModelsToCatalog,
  mapCodexAppServerModelsToCatalog,
  readCodexDiscoveredModels,
  readCodexDiscoveredModelsForAuthRefresh,
} from '../codex-model-discovery.js';

const SAMPLE = {
  models: [
    {
      slug: 'gpt-5.5',
      display_name: 'GPT-5.5',
      description: 'Frontier model.',
      visibility: 'list',
      supported_in_api: true,
      context_window: 272000,
      default_reasoning_level: 'medium',
      priority: 7,
      supported_reasoning_levels: [
        { effort: 'low' },
        { effort: 'medium' },
        { effort: 'high' },
        { effort: 'xhigh' },
      ],
      service_tiers: [{ id: 'priority', name: 'Fast', description: '1.5x speed, increased usage' }],
    },
    {
      slug: 'gpt-5.4',
      display_name: 'GPT-5.4',
      visibility: 'list',
      supported_in_api: true,
      context_window: 272000,
      default_reasoning_level: 'medium',
      priority: 16,
      supported_reasoning_levels: [
        { effort: 'low' },
        { effort: 'medium' },
        { effort: 'high' },
        { effort: 'xhigh' },
      ],
      service_tiers: [],
    },
    {
      slug: 'gpt-5.6',
      display_name: 'GPT-5.6',
      visibility: 'list',
      supported_in_api: true,
      context_window: 400000,
      default_reasoning_level: 'high',
      priority: 3,
      supported_reasoning_levels: [
        { effort: 'low' },
        { effort: 'high' },
        { effort: 'xhigh' },
        { effort: 'max' },
        { effort: 'ultra' },
      ],
    },
    {
      slug: 'gpt-5.3-codex-spark',
      display_name: 'Spark',
      visibility: 'list',
      supported_in_api: false,
      context_window: 128000,
      supported_reasoning_levels: [{ effort: 'high' }],
    },
    {
      slug: 'codex-auto-review',
      display_name: 'Auto Review',
      visibility: 'hide',
      supported_in_api: true,
      context_window: 272000,
      supported_reasoning_levels: [{ effort: 'medium' }],
    },
  ],
};
const OAUTH_AUTH = JSON.stringify({ tokens: { access_token: 'oauth-token' } });

describe('mapCodexModelsToCatalog', () => {
  it.each([
    { service_tiers: [{ id: 'priority' }, { id: 'ultrafast' }] },
    { additional_speed_tiers: ['fast', 'ultrafast'] },
  ])('reads both native cache speed declarations: %j', fields => {
    const [model] = mapCodexModelsToCatalog({ models: [{ slug: 'gpt-6.1-sol',
      visibility: 'list', supported_in_api: true, ...fields }] });
    expect(model).toMatchObject({ supportsFastMode: true, supportsUltrafastMode: true });
    expect(model.discoveredMetadata?.supportsFastMode).toBe(true);
  });

  it('retains native maximum and explicit image capability separately from defaults', () => {
    const [model] = mapCodexModelsToCatalog({
      models: [
        {
          ...SAMPLE.models[0],
          context_window: 272000,
          max_context_window: 872000,
          input_modalities: ['text', 'image'],
        },
      ],
    });
    expect(model).toMatchObject({
      contextWindow: 272000,
      contextWindowMax: 872000,
      contextWindowVerified: true,
      supportsImageInput: true,
      discoveredMetadata: { supportsImageInput: true },
    });
    const [textOnly] = mapCodexModelsToCatalog({
      models: [
        {
          ...SAMPLE.models[0],
          input_modalities: ['text'],
        },
      ],
    });
    expect(textOnly.supportsImageInput).toBe(false);
    expect(textOnly.discoveredMetadata?.supportsImageInput).toBe(false);
    expect(textOnly.contextWindowMax).toBeUndefined();
  });

  it.each([undefined, 0, -1, NaN, Infinity, 2.5, 128000])(
    'does not claim an invalid maximum (%s)',
    (maximum) => {
      const [model] = mapCodexModelsToCatalog({
        models: [
          {
            ...SAMPLE.models[0],
            max_context_window: maximum,
          },
        ],
      });
      expect(model.contextWindowMax).toBeUndefined();
    },
  );

  it.each([0, -1, NaN, Infinity, 2.5])(
    'does not mark an invalid working window verified (%s)',
    (window) => {
      const [model] = mapCodexModelsToCatalog({
        models: [
          {
            ...SAMPLE.models[0],
            context_window: window,
          },
        ],
      });
      expect(model.contextWindowVerified).toBeUndefined();
    },
  );

  it('adapts a stale native default to supported efforts without selecting an unsupported tier', () => {
    const [model] = mapCodexModelsToCatalog({
      models: [
        {
          ...SAMPLE.models[0],
          default_reasoning_level: 'ultra',
          supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }],
        },
      ],
    });
    expect(model.defaultEffort).toBe('medium');
  });

  it('只留 visibility:list && supported_in_api:true,保留规范 slug', () => {
    const out = mapCodexModelsToCatalog(SAMPLE);
    expect(out.map((m) => m.id)).toEqual(['gpt-5.5', 'gpt-5.4', 'gpt-5.6']);
    expect(out.find((m) => m.id.includes('spark'))).toBeUndefined();
    expect(out.find((m) => m.id.includes('auto-review'))).toBeUndefined();
  });

  it('cache 即使把内部 ID 标成 list/api:true 也过滤 codex-auto-review', () => {
    const out = mapCodexModelsToCatalog({
      models: [
        {
          slug: 'codex-auto-review',
          display_name: 'GPT-5.6-Luna',
          visibility: 'list',
          supported_in_api: true,
          supported_reasoning_levels: [{ effort: 'medium' }],
        },
      ],
    });

    expect(out).toEqual([]);
  });

  it('真实 gpt-5.6-luna 即使与内部别名同展示名也在 cache/live 两路保留', () => {
    const cache = mapCodexModelsToCatalog({
      models: [
        {
          slug: 'gpt-5.6-luna',
          display_name: 'GPT-5.6-Luna',
          visibility: 'list',
          supported_in_api: true,
          supported_reasoning_levels: [{ effort: 'high' }],
        },
      ],
    });
    const live = mapCodexAppServerModelsToCatalog([
      {
        id: 'gpt-5.6-luna',
        model: 'gpt-5.6-luna',
        displayName: 'GPT-5.6-Luna',
        description: '',
        hidden: false,
        supportedReasoningEfforts: [{ reasoningEffort: 'high', description: '' }],
        defaultReasoningEffort: 'high',
        additionalSpeedTiers: [],
        serviceTiers: [],
        isDefault: false,
      },
    ] as CodexModelListItem[]);

    expect(cache.map((model) => model.id)).toEqual(['gpt-5.6-luna']);
    expect(live.map((model) => model.id)).toEqual(['gpt-5.6-luna']);
  });

  it('未来新模型(gpt-5.6)自动纳入并带正确 capability —— 印证"下周出 5.6 零手改"', () => {
    const m56 = mapCodexModelsToCatalog(SAMPLE).find((m) => m.id === 'gpt-5.6');
    expect(m56).toBeDefined();
    expect(m56).toMatchObject({
      id: 'gpt-5.6',
      name: 'GPT-5.6',
      group: 'gpt',
      contextWindow: 400000,
      efforts: ['low', 'high', 'xhigh', 'max', 'ultra'],
      defaultEffort: 'high',
      status: 'active',
      defaultEnabled: true,
    });
    expect(m56!.effortDisplayNames).toEqual({ xhigh: 'Extra High' });
  });

  it('service_tiers distinguishes supported, explicitly unsupported, and unknown', () => {
    const out = mapCodexModelsToCatalog(SAMPLE);
    expect(out.find((m) => m.id === 'gpt-5.5')?.supportsFastMode).toBe(true);
    expect(out.find((m) => m.id === 'gpt-5.4')?.supportsFastMode).toBe(false);
    expect(out.find((m) => m.id === 'gpt-5.6')?.supportsFastMode).toBeUndefined();
  });

  it('display name 保持纯净,保留模型自报的全部合法 effort(含 max/ultra),sortOrder 直接取 priority(账号顺序)', () => {
    const out = mapCodexModelsToCatalog(SAMPLE);
    expect(out.every((m) => !m.name.includes('订阅'))).toBe(true);
    expect(out.find((m) => m.id === 'gpt-5.6')?.efforts).toEqual([
      'low',
      'high',
      'xhigh',
      'max',
      'ultra',
    ]);
    expect(out.find((m) => m.id === 'gpt-5.6')?.sortOrder).toBe(3);
    expect(out.find((m) => m.id === 'gpt-5.5')?.sortOrder).toBe(7);
    expect(out.find((m) => m.id === 'gpt-5.4')?.sortOrder).toBe(16);
  });

  it('只放行 CODEX_EFFORTS 白名单内的档(含 max/ultra),未知 effort id 仍被过滤', () => {
    const out = mapCodexModelsToCatalog({
      models: [
        {
          slug: 'gpt-5.7',
          display_name: 'GPT-5.7',
          visibility: 'list',
          supported_in_api: true,
          context_window: 400000,
          default_reasoning_level: 'high',
          supported_reasoning_levels: [
            { effort: 'high' },
            { effort: 'max' },
            { effort: 'ultra' },
            { effort: 'giga' },
          ],
        },
      ],
    });
    expect(out[0].efforts).toEqual(['high', 'max', 'ultra']);
  });

  it('不再写死隐藏例外:gpt-5.4-mini 发现时同样默认可见(是否收起只看模型目录)', () => {
    const out = mapCodexModelsToCatalog({
      models: [
        {
          slug: 'gpt-5.4-mini',
          display_name: 'GPT-5.4-Mini',
          visibility: 'list',
          supported_in_api: true,
          context_window: 272000,
          priority: 23,
          supported_reasoning_levels: [{ effort: 'high' }],
        },
      ],
    });
    expect(out[0].defaultEnabled).toBe(true);
  });

  it('坏输入(非对象 / 无 models / 空)→ 空数组,不抛', () => {
    expect(mapCodexModelsToCatalog(null)).toEqual([]);
    expect(mapCodexModelsToCatalog({})).toEqual([]);
    expect(mapCodexModelsToCatalog({ models: 'nope' })).toEqual([]);
    expect(
      mapCodexModelsToCatalog({
        models: [{ slug: 'x', visibility: 'list', supported_in_api: true }],
      })[0].efforts,
    ).toEqual([]);
  });
});

describe('mapCodexAppServerModelsToCatalog', () => {
  it('only exposes Ultrafast when the account advertises that tier', () => {
    const base = {
      id: 'gpt-6-astra', model: 'gpt-6-astra', displayName: 'GPT-6 Astra',
      description: '', hidden: false, supportedReasoningEfforts: [],
      defaultReasoningEffort: 'high', additionalSpeedTiers: [], isDefault: false,
    };
    const available = mapCodexAppServerModelsToCatalog([{
      ...base, serviceTiers: [{ id: 'ultrafast', name: 'Ultrafast', description: '' }],
    } as CodexModelListItem]);
    const unavailable = mapCodexAppServerModelsToCatalog([{
      ...base, serviceTiers: [],
    } as CodexModelListItem]);
    expect(available[0]?.supportsUltrafastMode).toBe(true);
    expect(unavailable[0]?.supportsUltrafastMode).toBe(false);
  });
  it('live 即使把内部 ID 标成 hidden:false 也过滤 codex-auto-review', () => {
    const out = mapCodexAppServerModelsToCatalog([
      {
        id: 'codex-auto-review',
        model: 'codex-auto-review',
        displayName: 'GPT-5.6-Luna',
        description: '',
        hidden: false,
        supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: '' }],
        defaultReasoningEffort: 'medium',
        additionalSpeedTiers: [],
        serviceTiers: [],
        isDefault: false,
      },
    ] as CodexModelListItem[]);

    expect(out).toEqual([]);
  });

  it('保留 app-server 顺序、过滤隐藏/重复项并映射 effort 与 fast tier', () => {
    const out = mapCodexAppServerModelsToCatalog([
      {
        id: 'gpt-5.6',
        model: 'gpt-5.6',
        displayName: 'GPT-5.6',
        description: 'Newest',
        hidden: false,
        supportedReasoningEfforts: [
          { reasoningEffort: 'low', description: '' },
          { reasoningEffort: 'xhigh', description: '' },
        ],
        defaultReasoningEffort: 'xhigh',
        additionalSpeedTiers: [],
        serviceTiers: [{ id: 'priority', name: 'Fast', description: '' }],
        isDefault: true,
      },
      {
        id: 'hidden',
        model: 'hidden',
        displayName: 'Hidden',
        description: '',
        hidden: true,
        supportedReasoningEfforts: [],
        defaultReasoningEffort: 'medium',
        additionalSpeedTiers: [],
        serviceTiers: [],
        isDefault: false,
      },
      {
        id: 'duplicate',
        model: 'gpt-5.6',
        displayName: 'Duplicate',
        description: '',
        hidden: false,
        supportedReasoningEfforts: [],
        defaultReasoningEffort: 'medium',
        additionalSpeedTiers: [],
        serviceTiers: [],
        isDefault: false,
      },
      {
        id: 'gpt-5.4-mini',
        model: 'gpt-5.4-mini',
        displayName: 'GPT-5.4 Mini',
        description: '',
        hidden: false,
        supportedReasoningEfforts: [{ reasoningEffort: 'high', description: '' }],
        defaultReasoningEffort: 'high',
        additionalSpeedTiers: [],
        serviceTiers: [],
        isDefault: false,
      },
    ] as CodexModelListItem[]);

    expect(out.map((model) => model.id)).toEqual(['gpt-5.6', 'gpt-5.4-mini']);
    expect(out[0]).toMatchObject({
      contextWindow: 272_000,
      efforts: ['low', 'xhigh'],
      defaultEffort: 'xhigh',
      supportsFastMode: true,
      sortOrder: 0,
    });
    expect(out[1].defaultEnabled).toBe(true);
    expect(out[1].sortOrder).toBe(3);
    expect(out.every((model) => model.contextWindowVerified === undefined)).toBe(true);
  });
});

describe('readCodexDiscoveredModels', () => {
  beforeEach(() => {
    vi.mocked(fsp.readFile).mockReset();
  });

  it('已登录但 XDMaker 自管 cache 不可读时返回 null,让调用方决定保留或清空', async () => {
    vi.mocked(fsp.readFile)
      .mockResolvedValueOnce(OAUTH_AUTH)
      .mockRejectedValueOnce(new Error('missing'));
    await expect(readCodexDiscoveredModels()).resolves.toBeNull();
  });

  it('结构有效的空 cache 返回 [],与读取失败区分', async () => {
    vi.mocked(fsp.readFile)
      .mockResolvedValueOnce(OAUTH_AUTH)
      .mockResolvedValueOnce(JSON.stringify({ models: [] }));
    await expect(readCodexDiscoveredModels()).resolves.toEqual([]);
  });

  it('没有 XDMaker OAuth 时忽略结构有效的旧 cache,不把上一账号模型重新发布', async () => {
    vi.mocked(fsp.readFile)
      .mockRejectedValueOnce(new Error('auth missing'))
      .mockResolvedValueOnce(JSON.stringify(SAMPLE));

    await expect(readCodexDiscoveredModels()).resolves.toEqual([]);
    expect(fsp.readFile).toHaveBeenCalledTimes(1);
  });
});

describe('isCodexModelsCacheStale', () => {
  const now = Date.parse('2026-12-03T00:00:00Z');
  const cache = (clientVersion: unknown, fetchedAt: unknown) => ({
    client_version: clientVersion,
    fetched_at: fetchedAt,
    models: [],
  });
  it.each([
    ['当前版本写的新 cache', cache('0.167.2', '2026-12-02T17:09:36Z'), false],
    ['比当前版本更新的 cache', cache('0.168.0', '2026-12-02T17:09:36Z'), false],
    ['旧版 Codex 写的 cache', cache('0.159.2', '2026-12-02T17:09:36Z'), true],
    ['超过一天的 cache', cache('0.167.2', '2026-12-01T23:59:59Z'), true],
    ['缺少版本', cache(undefined, '2026-12-02T17:09:36Z'), true],
    ['缺少时间', cache('0.167.2', undefined), true],
  ])('%s', (_name, raw, stale) => {
    expect(isCodexModelsCacheStale(raw, '0.167.2', now)).toBe(stale);
  });

  it('读不到 Cindy 自管 cache 时按过期处理', async () => {
    vi.mocked(fsp.readFile).mockReset().mockRejectedValueOnce(new Error('missing'));
    await expect(isDesktopCodexModelsCacheStale('0.167.2')).resolves.toBe(true);
  });
});

describe('readCodexDiscoveredModelsForAuthRefresh', () => {
  it('鉴权边界 cache miss / 读取异常都清成空快照,不沿用上一账号模型', async () => {
    await expect(
      readCodexDiscoveredModelsForAuthRefresh(vi.fn().mockResolvedValue(null)),
    ).resolves.toEqual([]);
    await expect(
      readCodexDiscoveredModelsForAuthRefresh(vi.fn().mockRejectedValue(new Error('locked'))),
    ).resolves.toEqual([]);
  });

  it('鉴权边界读到有效快照时原样交给 active-catalog', async () => {
    const discovered = mapCodexModelsToCatalog(SAMPLE);
    await expect(
      readCodexDiscoveredModelsForAuthRefresh(vi.fn().mockResolvedValue(discovered)),
    ).resolves.toBe(discovered);
  });
});

it('does not put an unknown working default above an explicit smaller maximum', () => {
  const [model] = mapCodexModelsToCatalog({
    models: [
      {
        slug: 'small-test',
        display_name: 'Small',
        visibility: 'list',
        supported_in_api: true,
        max_context_window: 64_000,
      },
    ],
  });
  expect(model).toMatchObject({ contextWindow: 64_000, contextWindowMax: 64_000 });
  expect(model.contextWindowVerified).not.toBe(true);
});

describe('Codex audio input capability discovery', () => {
  it('reads supportsAudioInput from models_cache input_modalities and live app-server inputModalities', () => {
    const cache = mapCodexModelsToCatalog({
      models: [
        {
          slug: 'gpt-6.3-astra',
          display_name: 'GPT-6.3 Astra',
          visibility: 'list',
          supported_in_api: true,
          context_window: 272_000,
          input_modalities: ['text', 'image', 'audio'],
          supported_reasoning_levels: [{ effort: 'high' }],
        },
        {
          slug: 'gpt-6.2-sol',
          display_name: 'GPT-6.2 Sol',
          visibility: 'list',
          supported_in_api: true,
          context_window: 272_000,
          input_modalities: ['text', 'image'],
          supported_reasoning_levels: [{ effort: 'high' }],
        },
      ],
    });
    expect(cache[0]).toMatchObject({
      id: 'gpt-6.3-astra',
      supportsImageInput: true,
      supportsAudioInput: true,
      discoveredMetadata: { supportsImageInput: true, supportsAudioInput: true },
    });
    expect(cache[1]).toMatchObject({
      id: 'gpt-6.2-sol',
      supportsImageInput: true,
      supportsAudioInput: false,
      discoveredMetadata: { supportsImageInput: true, supportsAudioInput: false },
    });

    const live = mapCodexAppServerModelsToCatalog([
      {
        id: 'gpt-6.3-astra',
        model: 'gpt-6.3-astra',
        displayName: 'GPT-6.3 Astra',
        description: '',
        hidden: false,
        supportedReasoningEfforts: [{ reasoningEffort: 'high', description: '' }],
        defaultReasoningEffort: 'high',
        additionalSpeedTiers: [],
        serviceTiers: [],
        inputModalities: ['text', 'image', 'audio'],
        isDefault: true,
      },
      {
        id: 'gpt-6.2-sol',
        model: 'gpt-6.2-sol',
        displayName: 'GPT-6.2 Sol',
        description: '',
        hidden: false,
        supportedReasoningEfforts: [{ reasoningEffort: 'high', description: '' }],
        defaultReasoningEffort: 'high',
        additionalSpeedTiers: [],
        serviceTiers: [],
        isDefault: false,
      },
    ]);
    expect(live[0]).toMatchObject({
      id: 'gpt-6.3-astra',
      supportsImageInput: true,
      supportsAudioInput: true,
      discoveredMetadata: { supportsImageInput: true, supportsAudioInput: true },
    });
    expect(live[1]?.supportsAudioInput).toBeUndefined();
    expect(live[1]?.discoveredMetadata?.supportsAudioInput).toBeUndefined();
  });
});

describe('Codex persistent reasoning effort discovery', () => {
  it('retains persistent effort from both models_cache and live app-server discovery without defaulting to it', () => {
    const cache = mapCodexModelsToCatalog({
      models: [
        {
          slug: 'gpt-6.3-astra',
          display_name: 'GPT-6.3 Astra',
          visibility: 'list',
          supported_in_api: true,
          context_window: 272_000,
          default_reasoning_level: 'high',
          supported_reasoning_levels: [
            { effort: 'low' },
            { effort: 'medium' },
            { effort: 'high' },
            { effort: 'xhigh' },
            { effort: 'ultra' },
            { effort: 'persistent' },
            { effort: 'unknown-tier' },
          ],
        },
      ],
    });
    expect(cache[0]?.efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'ultra', 'persistent']);
    expect(cache[0]?.defaultEffort).toBe('high');

    const live = mapCodexAppServerModelsToCatalog([
      {
        id: 'gpt-6.3-astra',
        model: 'gpt-6.3-astra',
        displayName: 'GPT-6.3 Astra',
        description: '',
        hidden: false,
        supportedReasoningEfforts: [
          { reasoningEffort: 'low', description: '' },
          { reasoningEffort: 'high', description: '' },
          { reasoningEffort: 'ultra', description: '' },
          { reasoningEffort: 'persistent', description: '' },
        ],
        defaultReasoningEffort: 'high',
        additionalSpeedTiers: [],
        serviceTiers: [],
        isDefault: true,
      },
    ]);
    expect(live[0]?.efforts).toEqual(['low', 'high', 'ultra', 'persistent']);
    expect(live[0]?.defaultEffort).toBe('high');
  });
});
