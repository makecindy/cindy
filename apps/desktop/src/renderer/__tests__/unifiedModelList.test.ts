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

import { providerViewToCustomProviderConfig } from '@/lib/customProviders';
import { customProviderSubtitleForDisplay } from '@/lib/providerSubtitle';
import type { CatalogModel, ProviderView } from '@cindy/model-providers';
import { BUNDLED_CATALOG, buildProviderSections, buildRegistry, buildUserProvider, mergeDiscoveredRuntimeModels, parseModelsListResponse } from '@cindy/model-providers';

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
  it('keeps discovered embeddings configurable without offering them to new chats', () => {
    const ids = [
      'bge-m3', 'qwen3.7-text-embedding', 'qwen3.7-text-embedding-flash',
      'jina-embeddings-v3', 'google/embeddinggemma-300m',
      'textembedding-gecko', 'textembedding-gecko-multilingual', 'multimodalembedding@001',
    ];
    const discovered = parseModelsListResponse({ data: [
      ...ids.map(id => ({ id })), { id: 'local-chat', name: 'bge-m3' },
      { id: 'BAAI/bge-m3', mode: 'chat' }, { id: 'bge-reranker-v2-m3', mode: 'rerank' },
      { id: 'other/bge-m3', group: 'image' }, { id: 'embeddings/chat' },
      { id: 'embeddinggemma-300m', mode: 'chat' },
      { id: 'textembedding-gecko@003', mode: 'responses' },
    ] })!;
    const models = mergeDiscoveredRuntimeModels([], discovered);
    const projected = buildUserProvider({ id: 'demo', name: 'Demo', runtimes: {
      'claude-code': { baseUrl: 'https://demo.example.test/v1', models },
    } }, { modelRegistry: BUNDLED_CATALOG.modelRegistry });
    const [view] = buildRegistry({ version: 'test', providers: [projected] }, { demo: true }, {}, {
      disabledModels: { 'demo:bge-m3': true },
    });
    expect(view.embeddingModels?.map(m => m.id)).toEqual(ids);
    expect(view.embeddingModels?.[0].disabled).toBe(true);
    expect(projected.models['claude-code']?.[0].userModelConfig).toEqual(models[0]);
    const rows = buildUnionRows(view);
    for (const id of ids) {
      const row = rows.find(r => r.id === id)!;
      expect(managementKindsOfRow(row, true)).toEqual(['embedding']);
      expect(modelVisibilityTargets(view, row, true)).toEqual([]);
    }
    expect(isRowDisabled(rows.find(r => r.id === 'bge-m3')!)).toBe(true);
    expect(managementKindsOfRow(rows.find(r => r.id === 'bge-reranker-v2-m3')!, true)).toEqual(['rerank']);
    expect(managementKindsOfRow(rows.find(r => r.id === 'other/bge-m3')!, true)).toEqual(['image']);
    const sections = buildProviderSections({
      providers: [view], agent: 'claude-code', isVisible: () => true,
    });
    expect(sections.flatMap(section => section.models.map(m => m.id))).toEqual([
      'local-chat', 'BAAI/bge-m3', 'embeddings/chat', 'embeddinggemma-300m',
      'textembedding-gecko@003',
    ]);
  });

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

it('groups a managed media-only directory without adding chat models', () => {
  const rows = buildUnionRows({ ...provider, source: 'organization', agents: [], models: {},
    byokMediaModels: [
      { id: 'byok-team/img', name: 'Image', mode: 'image_generation', nativeApi: 'tokenhub-si-image', modalities: { input: ['text'], output: ['image'] } },
      { id: 'byok-team/clip', name: 'Video', mode: 'video_generation', nativeApi: 'tokenhub-vega-videos', modalities: { input: ['text'], output: ['video'] } },
      { id: 'byok-team/tts', name: 'TTS', mode: 'audio_speech', nativeApi: 'tokenhub-minimax-tts', modalities: { input: ['text'], output: ['audio'] } },
    ],
  });
  expect(rows.map(row => managementKindOfRow(row, false))).toEqual(['image', 'video', 'tts']);
  expect(rows.every(row => isCapabilityRow(row, false))).toBe(true);
});

it('projects a switched-off managed media model as a disabled row', () => {
  const media = ['img', 'clip'].map(name => ({ id: `byok-team/${name}`, name, mode: 'image_generation' as const, nativeApi: 'tokenhub-si-image',
    modalities: { input: ['text'], output: ['image'] } }));
  const catalog = { ...BUNDLED_CATALOG, providers: [{ ...provider, id: 'byok-team', source: 'organization' as const, agents: [], models: {}, byokMediaModels: media }] };
  const [view] = buildRegistry(catalog, { 'byok-team': true }, {}, { disabledModels: { 'byok-team:byok-team/img': true }, disabledProviders: {} });
  expect(buildUnionRows(view).map(row => [row.id, isRowDisabled(row)])).toEqual([['byok-team/img', true], ['byok-team/clip', false]]);
  expect(media[0]).not.toHaveProperty('disabled');
});

it('leaves a paused managed media model out of the model list', () => {
  const rows = buildUnionRows({ ...provider, source: 'organization', agents: [], models: {},
    byokMediaModels: [
      { id: 'byok-team/img', name: 'Image', mode: 'image_generation', nativeApi: 'tokenhub-si-image', modalities: { input: ['text'], output: ['image'] } },
      { id: 'byok-team/clip', name: 'Video', mode: 'video_generation', nativeApi: 'tokenhub-vega-videos', modalities: { input: ['text'], output: ['video'] }, paused: true },
    ],
  });
  expect(rows.map(row => row.id)).toEqual(['byok-team/img']);
});

it('keeps the two text engines and twelve independent media switches when editing TokenHub', () => {
  const presets = BUNDLED_CATALOG.presets!;
  const preset = presets.find(item => item.id === 'tencent-tokenhub')!;
  const runtimes = Object.fromEntries(Object.entries(preset.runtimes).map(([agent, runtime]) =>
    [agent, { ...runtime, catalogPresetId: preset.id }]));
  const view = { ...buildUserProvider({ id: 'personal', name: preset.name, runtimes }, { presets }), connected: true } as ProviderView;
  expect(customProviderSubtitleForDisplay(view)).toBe('Codex / Pi');
  const rows = buildUnionRows(view);
  expect(rows.filter(row => !isCapabilityRow(row, true))).toHaveLength(2);
  const media = rows.filter(row => isCapabilityRow(row, true));
  expect(media).toHaveLength(12);
  for (const row of media) {
    expect(row.byAgent.pi?.defaultEnabled).toBe(true);
    expect(modelVisibilityTargets(view, row, true)).toEqual([{ agent: 'pi', modelId: row.id }]);
    expect(modelVisibilityTargets(view, row, false)).toEqual([{ agent: 'pi', modelId: row.id }]);
  }
  const saved = providerViewToCustomProviderConfig(view);
  expect(saved.runtimes.pi?.models).toHaveLength(2);
  expect(saved.runtimes.pi).not.toHaveProperty('media');
  expect(buildUserProvider(saved, { presets }).audioModels).toHaveLength(1);
});
