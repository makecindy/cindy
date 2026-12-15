import { MANAGEMENT_KIND_ORDER, groupModelsForManagement } from '@/components/settings/modelManagementPresentation';
// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  buildUnionRows,
  canWriteModelVisibility,
  managementKindOfRow,
  managementKindsOfRow,
  hasPaymentRequiredDisabledRow,
  isCapabilityRow,
  isRowDisabled,
  isRowPaymentRequired,
  loadCollapsedMap,
  modelVisibilityTargets,
} from '@/components/settings/UnifiedModelList';
import { __resetForTest, setModelVisibilityOwner } from '@/state/modelVisibilityPrefs';

import type { CatalogModel, ProviderView } from '@cindy/model-providers';
import { BUNDLED_CATALOG, buildRegistry, buildUserProvider, mergeDiscoveredRuntimeModels, parseModelsListResponse } from '@cindy/model-providers';
import { isGroupedPresentationProvider, selectEffectiveModels } from '../../shared/providerModelPresentation';

function model(id: string, contextWindow = 100_000): CatalogModel {
  return { id, name: id, contextWindow, efforts: [], defaultEffort: null } as CatalogModel;
}

const provider = {
  id: 'p1',
  name: 'P1',
  source: 'user',
  agents: ['claude-code', 'codex'],
  auth: { method: 'api-key' },
  routing: {},
  models: {
    'claude-code': [model('shared'), model('cc-only')],
    codex: [model('shared', 272_000), model('codex-only')],
  },
  connected: true,
} as unknown as ProviderView;

beforeEach(() => {
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      maker: {
        claimLegacyModelVisibilityOwner: () => ({
          dataOwnerId: 'test-owner',
          ownerGeneration: 1,
          canWriteOwnerScoped: true,
          claimed: true,
          claimedByOtherOwner: false,
          canInitialize: true,
          profileOrigin: 'new',
        }),
        syncModelVisibility: async () => undefined,
      },
    },
  });
  setModelVisibilityOwner('test-owner', 1, 'cloud');
});

afterEach(() => {
  __resetForTest();
});

describe('buildUnionRows', () => {
  it('classifies ElevenLabs capability declarations as TTS or other in model management', () => {
    const projected = buildUserProvider({ id: 'elevenlabs-byok', name: 'Speech', runtimes: { codex: {
      baseUrl: 'https://api.elevenlabs.io/v1', models: mergeDiscoveredRuntimeModels([], parseModelsListResponse([
        { model_id: 'eleven_multilingual_v2', can_do_text_to_speech: true },
        { model_id: 'voice-conversion', can_do_text_to_speech: false },
      ])!),
    } } }, { modelRegistry: BUNDLED_CATALOG.modelRegistry });
    const rows = buildUnionRows({ ...projected, connected: true } as ProviderView);
    expect(rows).toHaveLength(2);
    expect(managementKindsOfRow(rows.find(row => row.id === 'eleven_multilingual_v2')!, true)).toEqual(['tts']);
    expect(managementKindsOfRow(rows.find(row => row.id === 'voice-conversion')!, true)).toEqual(['other']);
  });

  it('groups discovered BYOK speech models as TTS and keeps the normal disabled management state', () => {
    const projected = buildUserProvider({ id: 'speech-byok', name: 'Speech', runtimes: { codex: {
      baseUrl: 'https://speech.example.test/v1', models: mergeDiscoveredRuntimeModels([], parseModelsListResponse({ data: [
        { id: 'chat-model', mode: 'chat' },
        { id: 'speech-model', mode: 'audio_speech', native_api: 'openai-audio-speech' },
      ] })!),
    } } }, { modelRegistry: BUNDLED_CATALOG.modelRegistry });
    const view = { ...projected, connected: true } as ProviderView;
    const rows = buildUnionRows(view);
    expect(rows).toHaveLength(2);
    const speech = rows.find(row => row.id === 'speech-model')!;
    expect(managementKindsOfRow(speech, true)).toEqual(['tts']);
    expect(isCapabilityRow(speech, true)).toBe(true);
    expect(isRowDisabled(speech)).toBe(false);
    view.models.codex![1].disabled = true;
    view.audioModels![0].disabled = true;
    expect(isRowDisabled(buildUnionRows(view).find(row => row.id === 'speech-model')!)).toBe(true);
  });

  it('同 id 跨 agent 合并;行序 = 首 agent 目录序 + 后续 agent 独占追加', () => {
    const rows = buildUnionRows(provider);
    expect(rows.map((r) => r.id)).toEqual(['shared', 'cc-only', 'codex-only']);
    const shared = rows[0];
    expect(shared.avail).toEqual(['claude-code', 'codex']);
    expect(shared.byAgent['claude-code']?.contextWindow).toBe(100_000);
    expect(shared.byAgent.codex?.contextWindow).toBe(272_000);
    expect(rows[1].avail).toEqual(['claude-code']);
    expect(rows[2].avail).toEqual(['codex']);
  });

  it('三 Agent 同模型合并为一行并保留独立 PI 开关维度', () => {
    const threeAgent = {
      ...provider,
      agents: ['claude-code', 'codex', 'pi'],
      models: {
        ...provider.models,
        pi: [model('shared', 500_000), model('pi-only')],
      },
    } as ProviderView;
    const rows = buildUnionRows(threeAgent);
    expect(rows.find((row) => row.id === 'shared')?.avail).toEqual(['claude-code', 'codex', 'pi']);
    expect(
      modelVisibilityTargets(
        threeAgent,
        rows.find((row) => row.id === 'shared')!,
        false,
      ).map((target) => target.agent),
    ).toEqual(['claude-code', 'codex', 'pi']);
  });
});

describe('buildUnionRows — 桥接命名空间归一', () => {
  it('routing.modelPrefixes 声明的前缀剥掉后合并为一行,byAgent 保留各端真实 id', () => {
    const bridged = {
      id: 'openai',
      name: 'OpenAI',
      source: 'builtin',
      agents: ['claude-code', 'codex'],
      auth: { method: 'oauth' },
      routing: { 'claude-code': { upstream: 'https://x', modelPrefixes: ['chatgpt/'] } },
      models: {
        'claude-code': [model('chatgpt/gpt-5.5')],
        codex: [model('gpt-5.5', 272_000)],
      },
      connected: true,
    } as unknown as ProviderView;
    const rows = buildUnionRows(bridged);
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe('gpt-5.5');
    expect(rows[0].avail).toEqual(['claude-code', 'codex']);
    expect(rows[0].byAgent['claude-code']?.id).toBe('chatgpt/gpt-5.5');
    expect(rows[0].byAgent.codex?.id).toBe('gpt-5.5');
  });
});

describe('停用轴(isRowDisabled / isCapabilityRow)', () => {
  it('任一端条目带 disabled 标志即视为停用行(单一写入口两端一起写)', () => {
    const withDisabled = {
      ...provider,
      models: {
        'claude-code': [{ ...model('shared'), disabled: true }, model('cc-only')],
        codex: [model('shared', 272_000), model('codex-only')],
      },
    } as ProviderView;
    const rows = buildUnionRows(withDisabled);
    expect(isRowDisabled(rows[0])).toBe(true);
    expect(isRowDisabled(rows[1])).toBe(false);
  });

  it('付费锁定的停用行阻止整组 reset，避免批量入口改写其历史 override', () => {
    const withLockedDisabled = {
      ...provider,
      models: {
        ...provider.models,
        codex: [
          ...(provider.models.codex ?? []),
          { ...model('paid-disabled'), availability: 'requires_payment', disabled: true },
        ],
      },
    } as ProviderView;
    const rows = buildUnionRows(withLockedDisabled);

    expect(hasPaymentRequiredDisabledRow(rows)).toBe(true);
    expect(
      hasPaymentRequiredDisabledRow(rows, (row) =>
        row.id === 'paid-disabled' ? false : isRowDisabled(row),
      ),
    ).toBe(false);
  });

  it('专属媒体清单(imageModels/videoModels)合成能力行:可停用、与 agent 清单同 id 去重', () => {
    const withMedia = {
      ...provider,
      imageModels: [
        {
          id: 'gpt-image-2',
          name: 'GPT Image 2',
          modalities: { input: ['text', 'image'], output: ['image'] },
          disabled: true,
          availability: 'requires_payment',
        },
        { id: 'shared', name: '与 agent 清单撞 id(应被去重)' },
      ],
      videoModels: [{ id: 'seedance-fast', name: 'Seedance 快速' }],
      audioModels: [{ id: 'speech', name: 'Speech', mode: 'audio_speech', disabled: true }, { id: 'asr', name: 'ASR', mode: 'audio_transcription' }, { id: 'realtime', name: 'Realtime', mode: 'realtime' }],
    } as ProviderView;
    const rows = buildUnionRows(withMedia);
    for (const [id, mode] of [['speech', 'audio_speech'], ['asr', 'audio_transcription'], ['realtime', 'realtime']]) {
      const row = rows.find((r) => r.id === id)!;
      expect(row.byAgent['claude-code']?.mode).toBe(mode);
      expect(isCapabilityRow(row, false)).toBe(true);
    }
    expect(isRowDisabled(rows.find((r) => r.id === 'speech')!)).toBe(true);
    const image = rows.find((r) => r.id === 'gpt-image-2')!;
    expect(isCapabilityRow(image, false)).toBe(true);
    expect(image.byAgent['claude-code']?.mode).toBe('image_generation');
    expect(image.byAgent['claude-code']?.modalities).toEqual({
      input: ['text', 'image'],
      output: ['image'],
    });
    expect(isRowDisabled(image)).toBe(true);
    expect(isRowPaymentRequired(image)).toBe(true);
    expect(rows.find((r) => r.id === 'seedance-fast')).toBeTruthy();
    expect(
      modelVisibilityTargets(withMedia, image, true),
    ).toEqual([{ agent: 'claude-code', modelId: 'gpt-image-2' }]);
    expect(
      modelVisibilityTargets(withMedia, rows.find((r) => r.id === 'seedance-fast')!, false),
    ).toEqual([{ agent: 'claude-code', modelId: 'seedance-fast' }]);
    expect(rows.filter((r) => r.id === 'shared')).toHaveLength(1);
    expect(
      isCapabilityRow(
        rows.find((r) => r.id === 'shared')!,
        false,
      ),
    ).toBe(false);
  });

  it('向量清单也合成能力行,可停用(否则停用轴有实现无入口)', () => {
    const withEmbedding = {
      ...provider,
      embeddingModels: [
        { id: 'voyage/voyage-4', name: 'Voyage 4' },
        { id: 'voyage/voyage-4-large', name: 'Voyage 4 Large', disabled: true },
      ],
    } as ProviderView;
    const rows = buildUnionRows(withEmbedding);
    const v4 = rows.find((r) => r.id === 'voyage/voyage-4')!;
    expect(isCapabilityRow(v4, false)).toBe(true);
    expect(isRowDisabled(v4)).toBe(false);
    const large = rows.find((r) => r.id === 'voyage/voyage-4-large')!;
    expect(isRowDisabled(large)).toBe(true);
  });

  it('能力模型行按分组判定(image → 能力行;对话厂商/兜底分组 → 否)', () => {
    const withImage = {
      ...provider,
      models: {
        ...provider.models,
        codex: [...(provider.models.codex ?? []), model('gpt-image-2')],
      },
    } as ProviderView;
    const rows = buildUnionRows(withImage);
    expect(
      isCapabilityRow(
        rows.find((r) => r.id === 'gpt-image-2')!,
        false,
      ),
    ).toBe(true);
    expect(
      isCapabilityRow(
        rows.find((r) => r.id === 'shared')!,
        false,
      ),
    ).toBe(false);
  });
});

describe('折叠态 v1/v2 → v3 迁移(other 恢复旧语义,新增 ungrouped)', () => {
  const V1 = 'xdt:modelListCollapsedGroups:v1';
  const V2 = 'xdt:modelListCollapsedGroups:v2';
  const V3 = 'xdt:modelListCollapsedGroups:v3';

  afterEach(() => {
    window.localStorage.removeItem(V1);
    window.localStorage.removeItem(V2);
    window.localStorage.removeItem(V3);
  });

  it('v2 的 non-chat 恢复成 other,旧 other 搬到 ungrouped,其余分组原样保留', () => {
    window.localStorage.setItem(
      V2,
      JSON.stringify({ 'non-chat': true, other: false, image: false, china: true }),
    );
    expect(loadCollapsedMap()).toEqual({
      other: true,
      ungrouped: false,
      image: false,
      china: true,
    });
  });

  it('v1 的 other 保留旧语义,不搬到 ungrouped', () => {
    window.localStorage.setItem(V1, JSON.stringify({ other: true, embedding: false }));
    expect(loadCollapsedMap()).toEqual({ other: true, embedding: false });
  });

  it('v2 已存在时优先迁移 v2,不再回读 v1', () => {
    window.localStorage.setItem(V1, JSON.stringify({ other: true }));
    window.localStorage.setItem(V2, JSON.stringify({ image: true }));
    expect(loadCollapsedMap()).toEqual({ image: true });
  });

  it('v3 已存在时直接使用,不再回读旧版本', () => {
    window.localStorage.setItem(V1, JSON.stringify({ other: true }));
    window.localStorage.setItem(V2, JSON.stringify({ other: true }));
    window.localStorage.setItem(V3, JSON.stringify({ ungrouped: true }));
    expect(loadCollapsedMap()).toEqual({ ungrouped: true });
  });

  it('三代都没有 → 空表(全部跟随默认)', () => {
    expect(loadCollapsedMap()).toEqual({});
  });
});

it('ordinary toggles preserve opt-in compatibility and can still enable hidden native models', () => {
  const native = { ...model('gpt-6'), defaultEnabled: true };
  const bridge = { ...model('chatgpt/gpt-6'), defaultEnabled: false };
  const row = {
    id: 'gpt-6',
    name: 'GPT-6',
    avail: ['codex', 'claude-code'] as const,
    byAgent: { codex: native, 'claude-code': bridge },
  };
  const mutableRow = { ...row, avail: [...row.avail] };
  expect(modelVisibilityTargets({ ...provider, id: 'openai' }, mutableRow, true)).toEqual([
    { agent: 'codex', modelId: 'gpt-6' },
  ]);
  expect(modelVisibilityTargets({ ...provider, id: 'openai' }, mutableRow, false)).toHaveLength(2);
  native.defaultEnabled = false;
  expect(modelVisibilityTargets({ ...provider, id: 'openai' }, mutableRow, true)).toEqual([
    { agent: 'codex', modelId: 'gpt-6' },
  ]);
});

it('keeps generic audio in its own management category and filter order', () => {
  const audioProvider = {
    ...provider, models: {}, audioModels: [{ id: 'sound', name: 'Sound', mode: 'audio_generation' }],
  } as ProviderView;
  const rows = buildUnionRows(audioProvider);
  expect(rows).toHaveLength(1);
  expect(managementKindOfRow(rows[0]!, true)).toBe('audio');
  expect(MANAGEMENT_KIND_ORDER.filter((kind) => kind === managementKindOfRow(rows[0]!, true))).toEqual(['audio']);
  expect(groupModelsForManagement(rows, 'model', (row) => managementKindOfRow(row, true)).map((group) => group.key)).toEqual(['audio']);
});

it.each([false, true])('aggregates mixed runtime types independent of order (%s)', (reverse) => {
  const mixed = { ...provider, agents: reverse ? ['codex', 'claude-code'] : ['claude-code', 'codex'], models: {
    'claude-code': [{ ...model('shared'), group: 'custom:p1', mode: 'chat' }],
    codex: [{ ...model('shared'), group: 'custom:p1', mode: 'image_generation' }],
  } } as ProviderView;
  const [row] = buildUnionRows(mixed);
  expect(managementKindsOfRow(row!, true)).toEqual(['chat', 'image']);
  expect(isCapabilityRow(row!, true)).toBe(false);
  expect(modelVisibilityTargets(mixed, row!, true)).toEqual([{ agent: 'claude-code', modelId: 'shared' }]);
  expect(modelVisibilityTargets(mixed, row!, false)).toEqual([{ agent: 'claude-code', modelId: 'shared' }]);
});

describe('canWriteModelVisibility', () => {
  it('lets image switches write when only the Images API key is ready', () => {
    expect(
      canWriteModelVisibility({
        connected: false,
        mediaRow: true,
        mediaReady: true,
      }),
    ).toBe(true);
  });

  it('still requires chat connection for conversation model switches', () => {
    expect(
      canWriteModelVisibility({
        connected: false,
        mediaRow: false,
        mediaReady: false,
      }),
    ).toBe(false);
  });
});


it('enables both native Claude and Pi while leaving Codex compatibility opt-in', () => {
  const entry = { ...model('anthropic/claude-test'), api: 'anthropic-messages' as const,
    nativeApi: 'anthropic-messages' as const, defaultEnabled: false };
  const p = { ...provider, agents: ['claude-code', 'codex', 'pi'] as ProviderView['agents'], models: { 'claude-code': [entry], codex: [entry], pi: [entry] } };
  const row = buildUnionRows(p)[0]!;
  expect(modelVisibilityTargets(p, row, true)).toEqual([
    { agent: 'claude-code', modelId: entry.id },
    { agent: 'pi', modelId: entry.id },
  ]);
  expect(modelVisibilityTargets(p, row, false)).toHaveLength(3);
});

it('enabling an imported Gemini row enables every engine whose API the supplier serves', () => {
  const entry = { ...model('google/gemini-3.8-flash'), nativeApi: 'google-generative-ai' as const, defaultEnabled: false };
  const p = { ...provider, agents: ['claude-code', 'codex', 'pi'] as ProviderView['agents'], models: {
    'claude-code': [{ ...entry, api: 'anthropic-messages' as const }],
    codex: [{ ...entry, api: 'openai-responses' as const }],
    pi: [{ ...entry, api: 'openai-completions' as const }],
  } };
  const row = buildUnionRows(p)[0]!;
  expect(modelVisibilityTargets(p, row, true)).toHaveLength(3);
  expect(modelVisibilityTargets(p, row, false)).toHaveLength(3);
});

it('groups and filters decision, OCR and image editing as distinct management kinds', () => {
  const p = { ...provider, agents: ['codex'], models: { codex: [
    { ...model('jev'), mode: 'evaluation' }, { ...model('ocr'), mode: 'ocr' }, { ...model('edit'), mode: 'image_edit' },
  ] } } as ProviderView;
  const rows = buildUnionRows(p);
  expect(rows.map(row => managementKindOfRow(row, true))).toEqual(['decision', 'other', 'image']);
  expect(rows.every(row => isCapabilityRow(row, true))).toBe(true);
  expect(groupModelsForManagement(rows, 'model', row => managementKindOfRow(row, true)).map(group => group.key)).toEqual(['image', 'decision', 'other']);
});

describe('admitted model alias management', () => {
  const aliases = (): ProviderView => ({ ...provider,
    models: { codex: ['new', 'old'].map((id) => ({ ...model(id), selectionAliasKey: 'new' })),
      'claude-code': [{ ...model('new'), selectionAliasKey: 'new' }] },
  });
  it('retains all real members as visibility and disable targets', () => {
    const rows = buildUnionRows(aliases(), () => ({}));
    expect(rows).toHaveLength(1);
    expect(rows[0].aliasRows?.map((r) => r.id).sort()).toEqual(['new', 'old']);
    expect(modelVisibilityTargets(aliases(), rows[0], true)).toEqual(expect.arrayContaining([
      { agent: 'codex', modelId: 'old' }, { agent: 'codex', modelId: 'new' },
      { agent: 'claude-code', modelId: 'new' },
    ]));
  });
  it('does not merge different prices/windows or conflicting user settings', () => {
    const p = aliases();
    p.models.codex![0].contextWindow = 1;
    expect(buildUnionRows(p, () => ({}))).toHaveLength(2);
    expect(buildUnionRows(aliases(), (_, id) => ({ fast: id === 'old' }))).toHaveLength(2);
  });
});

it('shows decision and rerank rows with the saved disable state and no chat membership', () => {
  const catalog = { ...BUNDLED_CATALOG, providers: [{ ...BUNDLED_CATALOG.providers[0], id: 'example',
    models: {}, evaluationModels: [
      { id: 'example-decision', name: 'Decision', mode: 'evaluation' },
      { id: 'example-rerank', name: 'Rerank', mode: 'rerank' },
    ] }] };
  const [view] = buildRegistry(catalog, { example: true }, {}, { disabledModels: { 'example:example-rerank': true }, disabledProviders: {} });
  const rows = buildUnionRows(view);
  expect(rows.map(row => managementKindOfRow(row, false))).toEqual(['decision', 'rerank']);
  expect(rows.every(row => isCapabilityRow(row, false))).toBe(true);
  expect(isRowDisabled(rows[1])).toBe(true);
  expect(view.models).toEqual({});
});

it('exposes all 5 Magpie model kinds in UnifiedModelList rows and grouped presentation sections', () => {
  const discovered = parseModelsListResponse({
    object: 'list',
    data: [
      { id: 'auto/default', display_name: 'Auto Default', kind: 'chat', owned_by: 'magpie', magpie_label: 'Auto Default · Magpie' },
      { id: 'openai/gpt-5', display_name: 'GPT-5', kind: 'chat', owned_by: 'openai', magpie_label: 'GPT-5 · OpenAI' },
      { id: 'openai/gpt-image-1', display_name: 'GPT Image 1', kind: 'image', owned_by: 'openai', magpie_label: 'GPT Image 1 · OpenAI' },
      { id: 'openai/sora-2', display_name: 'Sora 2', kind: 'video', owned_by: 'openai', magpie_label: 'Sora 2 · OpenAI' },
      { id: 'openai/tts-1', display_name: 'TTS 1', kind: 'speech', owned_by: 'openai', magpie_label: 'TTS 1 · OpenAI' },
      { id: 'openai/whisper-1', display_name: 'Whisper 1', kind: 'transcription', owned_by: 'openai', magpie_label: 'Whisper 1 · OpenAI' },
    ],
  }, 'http://127.0.0.1:3425/v1/models?kind=all')!;

  const chatOnly = discovered.filter((item) => !item.discoveredMetadata?.mode || item.discoveredMetadata.mode === 'chat');
  const projected = buildUserProvider(
    {
      id: 'magpie',
      name: 'Magpie',
      auth: { method: 'apiKey' },
      runtimes: {
        'claude-code': {
          baseUrl: 'http://127.0.0.1:3425',
          modelsUrl: 'http://127.0.0.1:3425/v1/models?kind=all',
          wireProtocol: 'anthropic-messages',
          catalogPresetId: 'magpie',
          models: mergeDiscoveredRuntimeModels([], chatOnly),
        },
        codex: {
          baseUrl: 'http://127.0.0.1:3425/v1',
          modelsUrl: 'http://127.0.0.1:3425/v1/models?kind=all',
          wireProtocol: 'openai-responses',
          catalogPresetId: 'magpie',
          models: mergeDiscoveredRuntimeModels([], chatOnly),
        },
        pi: {
          baseUrl: 'http://127.0.0.1:3425/v1',
          modelsUrl: 'http://127.0.0.1:3425/v1/models?kind=all',
          wireProtocol: 'openai-chat',
          imageApi: 'openai-images',
          videoApi: 'openai-videos',
          catalogPresetId: 'magpie',
          models: mergeDiscoveredRuntimeModels([], discovered),
        },
      },
    },
    { presets: BUNDLED_CATALOG.presets },
  );

  const view = { ...projected, connected: true } as ProviderView;
  expect(isGroupedPresentationProvider(view)).toBe(true);
  const rows = buildUnionRows(view);
  expect(rows.map((row) => row.id)).toEqual([
    'auto/default',
    'openai/gpt-5',
    'openai/gpt-image-1',
    'openai/sora-2',
    'openai/tts-1',
    'openai/whisper-1',
  ]);
  expect(managementKindsOfRow(rows.find((row) => row.id === 'openai/gpt-5')!, true)).toEqual(['chat']);
  expect(managementKindsOfRow(rows.find((row) => row.id === 'openai/gpt-image-1')!, true)).toEqual(['image']);
  expect(managementKindsOfRow(rows.find((row) => row.id === 'openai/sora-2')!, true)).toEqual(['video']);
  expect(managementKindsOfRow(rows.find((row) => row.id === 'openai/tts-1')!, true)).toEqual(['tts']);
  expect(managementKindsOfRow(rows.find((row) => row.id === 'openai/whisper-1')!, true)).toEqual(['stt']);

  const effective = selectEffectiveModels({
    items: rows,
    getModel: (row) => row.byokOnlyModel ?? row.byAgent[row.avail[0]]!,
  });
  expect(effective.orderedModels.map((row) => row.id)).toEqual([
    'auto/default',
    'openai/gpt-5',
    'openai/gpt-image-1',
    'openai/sora-2',
    'openai/tts-1',
    'openai/whisper-1',
  ]);
});
