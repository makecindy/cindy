import { describe, it, expect } from 'vitest';

import { BUNDLED_CATALOG, parseCatalog, presetDisplayName, sanitizePresets, sortPresetsForRegion } from '../catalog.js';
import { providerPresetOAuthRuntimes } from '../providerPresetOAuth.js';
import { mergeWithBundled } from '../source.js';
import bundledProviders from '../../catalog/providers.json';
import { buildUserProvider } from '../user-provider.js';
import { projectRegistryV5 } from '../modelInterfaceContract.js';
import type { AgentKind, Catalog } from '../types.js';

function minimalCatalog(extra?: Partial<Catalog>): Catalog {
  return {
    version: 'test',
    providers: [
      {
        id: 'p1',
        name: 'P1',
        source: 'builtin',
        agents: ['claude-code'],
        auth: { method: 'apiKey' },
        routing: { 'claude-code': { upstream: 'https://x.example', authStrategy: 'api-key-header' } },
        models: {
          'claude-code': [
            { id: 'm1', name: 'M1', contextWindow: 1000, efforts: [], defaultEffort: null },
          ],
        },
      },
    ],
    ...extra,
  };
}

const VALID_PRESET = {
  id: 'openrouter',
  name: 'OpenRouter',
  runtimes: {
    'claude-code': { baseUrl: 'https://openrouter.ai/api/v1', models: [{ id: 'a', name: 'A' }] },
  },
};

it('keeps the Ainestra Cloud discovery preset when the server directory omits it', () => {
  const merged = mergeWithBundled(minimalCatalog({ presets: [VALID_PRESET] }));
  const baseUrl = 'https://api.ainestracloud.com/v1';
  const modelsUrl = 'https://api.ainestracloud.com/v1/models';
  expect(merged.presets?.find(candidate => candidate.id === 'ainestra-cloud')).toMatchObject({
    name: 'Ainestra Cloud',
    docsUrl: 'https://docs.ainestracloud.com/clients/ide-sdk/',
    runtimes: {
      'claude-code': { baseUrl, modelsUrl, wireProtocol: 'openai-responses', models: [] },
      codex: { baseUrl, modelsUrl, wireProtocol: 'openai-responses', models: [] },
      pi: { baseUrl, modelsUrl, wireProtocol: 'openai-chat', models: [] },
    },
  });
});

it('keeps the TrustedRouter discovery preset when the server directory omits it', () => {
  const merged = mergeWithBundled(minimalCatalog({ presets: [VALID_PRESET] }));
  const baseUrl = 'https://api.trustedrouter.com/v1';
  const modelsUrl = 'https://api.trustedrouter.com/v1/models';
  expect(merged.presets?.find(candidate => candidate.id === 'trustedrouter')).toMatchObject({
    name: 'TrustedRouter',
    docsUrl: 'https://trustedrouter.com/docs/agent-setup',
    runtimes: {
      'claude-code': { baseUrl, modelsUrl, wireProtocol: 'openai-responses', models: [] },
      codex: { baseUrl, modelsUrl, wireProtocol: 'openai-responses', models: [] },
      pi: { baseUrl, modelsUrl, wireProtocol: 'openai-chat', models: [] },
    },
  });
});

it('uses the Voight bundled preset when the server directory omits it', () => {
  const merged = mergeWithBundled(minimalCatalog({ presets: [VALID_PRESET] }));
  const origin = 'https://gateway.voight.xyz';
  const modelsUrl = `${origin}/v1/models`;
  const preset = merged.presets?.find(candidate => candidate.id === 'voight');
  expect(preset?.runtimes).toEqual({
    'claude-code': { baseUrl: origin, modelsUrl, wireProtocol: 'anthropic-messages', models: [] },
    codex: { baseUrl: `${origin}/v1`, modelsUrl, wireProtocol: 'openai-responses', models: [] },
    pi: { baseUrl: `${origin}/v1`, modelsUrl, wireProtocol: 'openai-chat', models: [] },
  });
});

it('uses the MartLLM bundled preset when the server directory omits it', () => {
  const merged = mergeWithBundled(minimalCatalog({ presets: [VALID_PRESET] }));
  const origin = 'https://api.martllm.com';
  const modelsUrl = `${origin}/v1/models`;
  const preset = merged.presets?.find(candidate => candidate.id === 'martllm');
  expect(preset?.runtimes).toEqual({
    'claude-code': { baseUrl: origin, modelsUrl, wireProtocol: 'anthropic-messages', models: [] },
    codex: { baseUrl: `${origin}/v1`, modelsUrl, wireProtocol: 'openai-responses', models: [] },
    pi: { baseUrl: `${origin}/v1`, modelsUrl, wireProtocol: 'openai-chat', models: [] },
  });
});

it('uses the QuickSilver Pro preset for all three runtimes when the remote catalog omits it', () => {
  const merged = mergeWithBundled(minimalCatalog({ presets: [VALID_PRESET] }));
  const preset = merged.presets?.find(candidate => candidate.id === 'quicksilverpro');
  const origin = 'https://api.quicksilverpro.io';
  const modelsUrl = origin + '/v1/models';
  expect(preset?.name).toBe('QuickSilver Pro');
  expect(preset?.runtimes).toEqual({
    'claude-code': { baseUrl: origin, modelsUrl, wireProtocol: 'anthropic-messages', models: [] },
    codex: { baseUrl: origin + '/v1', modelsUrl, wireProtocol: 'openai-responses', models: [] },
    pi: { baseUrl: origin + '/v1', modelsUrl, wireProtocol: 'openai-chat', models: [] },
  });
});

describe('StepFun presets', () => {
  it.each([
    ['stepfun', 'https://api.stepfun.com', 'https://api.stepfun.com/v1/models'],
    ['stepfun-plan-cn', 'https://api.stepfun.com/step_plan', undefined],
  ])('keeps the %s Pi Messages route and Step 5 reasoning choices after catalog parsing',
    (id, baseUrl, modelsUrl) => {
      const preset = BUNDLED_CATALOG.presets?.find(candidate => candidate.id === id);
      expect(preset?.regionHint).toBe('cn');
      expect(Object.keys(preset?.runtimes ?? {})).toEqual(['claude-code', 'pi']);
      expect(preset?.runtimes['claude-code']?.baseUrl).toBe(baseUrl);
      expect(preset?.runtimes['claude-code']?.models[0]).not.toHaveProperty('reasoningEfforts');
      expect(preset?.runtimes.pi).toMatchObject({
        baseUrl,
        wireProtocol: 'anthropic-messages',
        models: [{
          id: 'step-5',
          reasoning: true,
          reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        }],
      });
      expect(preset?.runtimes.pi?.modelsUrl).toBe(modelsUrl);
    },
  );
});

describe('sanitizePresets', () => {
  it('materializes the legacy Pi Messages protocol only for the exact Claude endpoint', () => {
    const legacy = {
      ...VALID_PRESET,
      id: 'legacy-pi-messages',
      runtimes: {
        'claude-code': {
          baseUrl: 'https://provider.example/anthropic/',
          models: [{ id: 'm', name: 'M' }],
        },
        pi: {
          baseUrl: 'https://provider.example/anthropic',
          models: [{ id: 'm', name: 'M' }],
        },
      },
    };
    expect(sanitizePresets([legacy])[0]?.runtimes.pi?.wireProtocol).toBe('anthropic-messages');

    const differentEndpoint = {
      ...legacy,
      id: 'unconfigured-pi',
      runtimes: {
        ...legacy.runtimes,
        pi: { ...legacy.runtimes.pi, baseUrl: 'https://provider.example/v1' },
      },
    };
    expect(sanitizePresets([differentEndpoint])[0]?.runtimes.pi?.wireProtocol).toBeUndefined();

    const explicit = {
      ...legacy,
      id: 'explicit-pi',
      runtimes: {
        ...legacy.runtimes,
        pi: { ...legacy.runtimes.pi, wireProtocol: 'openai-responses' as const },
      },
    };
    expect(sanitizePresets([explicit])[0]?.runtimes.pi?.wireProtocol).toBe('openai-responses');
  });

  it('preserves valid per-model piApi only for supported PI protocol names', () => {
    const valid = {
      ...VALID_PRESET,
      id: 'pi-api',
      runtimes: {
        pi: {
          baseUrl: 'https://example.com/v1',
          wireProtocol: 'openai-responses' as const,
          models: [
            {
              id: 'deepseek-v4-pro',
              name: 'DeepSeek V4 Pro',
              piApi: 'openai-responses' as const,
            },
          ],
        },
      },
    };
    expect(sanitizePresets([valid])).toEqual([valid]);
    expect(sanitizePresets([
      {
        ...valid,
        id: 'bad-pi-api',
        runtimes: {
          pi: {
            ...valid.runtimes.pi,
            models: [{ id: 'x', name: 'X', piApi: 'claude-v1' }],
          },
        },
      },
    ])).toEqual([]);
  });

  it('accepts Pi official catalog provider ids only on Pi runtimes', () => {
    const valid = {
      ...VALID_PRESET,
      id: 'pi-catalog',
      runtimes: {
        pi: {
          baseUrl: 'https://api.deepseek.com',
          piCatalogProviderId: 'deepseek',
          models: [{ id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' }],
        },
      },
    };
    expect(sanitizePresets([valid])).toEqual([valid]);
    expect(sanitizePresets([{
      ...valid,
      id: 'wrong-runtime',
      runtimes: { codex: valid.runtimes.pi },
    }])).toEqual([]);
    expect(sanitizePresets([{
      ...valid,
      id: 'bad-id',
      runtimes: { pi: { ...valid.runtimes.pi, piCatalogProviderId: '../xai' } },
    }])).toEqual([]);
  });
  it('accepts explicit Pi reasoning metadata and rejects ambiguous capability declarations', () => {
    const piReasoning = {
      ...VALID_PRESET,
      id: 'pi-reasoning',
      runtimes: {
        pi: {
          baseUrl: 'https://example.com/v1',
          wireProtocol: 'openai-responses',
          models: [
            {
              id: 'reasoner',
              name: 'Reasoner',
              reasoning: true,
              reasoningEfforts: ['low', 'high', 'xhigh'],
              reasoningDefaultEffort: 'high',
            },
          ],
        },
      },
    };
    expect(sanitizePresets([piReasoning])).toEqual([piReasoning]);
    expect(
      sanitizePresets([{
        ...piReasoning,
        id: 'invalid-default-effort',
        runtimes: {
          pi: {
            ...piReasoning.runtimes.pi,
            models: [{
              id: 'reasoner',
              name: 'Reasoner',
              reasoning: true,
              reasoningEfforts: ['low', 'high'],
              reasoningDefaultEffort: 'max',
            }],
          },
        },
      }]),
    ).toEqual([]);
    expect(
      sanitizePresets([
        {
          ...piReasoning,
          id: 'missing-efforts',
          runtimes: {
            pi: {
              ...piReasoning.runtimes.pi,
              models: [{ id: 'reasoner', name: 'Reasoner', reasoning: true }],
            },
          },
        },
      ]),
    ).toEqual([]);
    expect(
      sanitizePresets([
        {
          ...piReasoning,
          id: 'wrong-runtime',
          runtimes: {
            codex: {
              baseUrl: 'https://example.com/v1',
              models: [
                {
                  id: 'reasoner',
                  name: 'Reasoner',
                  reasoning: true,
                  reasoningEfforts: ['high'],
                },
              ],
            },
          },
        },
      ]),
    ).toEqual([]);
  });

  it('保留合法条目、丢弃坏条目，不抛错', () => {
    const out = sanitizePresets([
      VALID_PRESET,
      null,
      42,
      { id: '', name: 'x', runtimes: {} },
      { id: 'no-runtime', name: 'X', runtimes: {} },
      { id: 'bad-agent', name: 'X', runtimes: { gemini: { baseUrl: 'https://x', models: [] } } },
      { id: 'bad-model', name: 'X', runtimes: { codex: { baseUrl: 'https://x', models: [{ id: '' }] } } },
    ]);
    expect(out.map((p) => p.id)).toEqual(['openrouter']);
  });

  it('按 id 去重（first-wins）', () => {
    const out = sanitizePresets([VALID_PRESET, { ...VALID_PRESET, name: 'Dup' }]);
    expect(out).toHaveLength(1);
    expect(out[0]!.name).toBe('OpenRouter');
  });

  it('非数组输入返回空数组', () => {
    expect(sanitizePresets(undefined)).toEqual([]);
    expect(sanitizePresets({})).toEqual([]);
  });

  it('modelsUrl 合法保留；非法（空串 / 非字符串 / 非 http(s)）剥字段不淘汰整条', () => {
    const rt = (modelsUrl: unknown) => ({
      'claude-code': {
        baseUrl: 'https://x.example/anthropic',
        models: [{ id: 'a', name: 'A' }],
        modelsUrl,
      },
    });
    const out = sanitizePresets([
      { id: 'with-url', name: 'X', runtimes: rt('https://x.example/v1/models') },
      { id: 'bad-empty', name: 'X', runtimes: rt('') },
      { id: 'bad-type', name: 'X', runtimes: rt(42) },
      { id: 'bad-proto', name: 'X', runtimes: rt('ftp://x.example/models') },
    ]);
    expect(out.map((p) => p.id)).toEqual(['with-url', 'bad-empty', 'bad-type', 'bad-proto']);
    expect(out[0]!.runtimes['claude-code']?.modelsUrl).toBe('https://x.example/v1/models');
    for (const p of out.slice(1)) {
      expect(p.runtimes['claude-code']?.modelsUrl).toBeUndefined();
    }
  });

  it.each(['user@', ':secret@', 'user:secret@', 'us%65r:s%65cret@'])(
    'strips credential-bearing modelsUrl without dropping the preset: %s',
    (userinfo) => {
      const preset = {
        ...VALID_PRESET,
        runtimes: {
          codex: {
            baseUrl: 'https://x.example/v1',
            models: [{ id: 'm', name: 'M' }],
            modelsUrl: `https://${userinfo}x.example/v1/models`,
          },
        },
      };
      const out = sanitizePresets([preset]);
      expect(out).toHaveLength(1);
      expect(out[0]?.runtimes.codex).toEqual({
        baseUrl: 'https://x.example/v1',
        models: [{ id: 'm', name: 'M' }],
      });
    },
  );

  it.each(
    (['baseUrl', 'modelsUrl'] as const).flatMap((field) =>
      ['user@', ':secret@', 'user:secret@', 'us%65r:s%65cret@'].map((userinfo) => ({ field, userinfo })),
    ),
  )('removes only discovery sources with credentials in $field: $userinfo', ({ field, userinfo }) => {
    const source = {
      baseUrl: 'https://x.example/v1',
      modelsUrl: 'https://x.example/v1/models',
      wireProtocol: 'openai-responses',
    };
    const out = sanitizePresets([{
      ...VALID_PRESET,
      runtimes: {
        codex: {
          baseUrl: 'https://x.example/v1',
          models: [{ id: 'm', name: 'M' }],
          modelDiscovery: [source, { ...source, [field]: `https://${userinfo}x.example/v1/models` }],
        },
      },
    }]);
    expect(out).toHaveLength(1);
    expect(out[0]?.runtimes.codex?.modelDiscovery).toEqual([source]);
  });

  it('modelDiscovery 只保留同源且协议合法的附加目录', () => {
    const source = {
      baseUrl: 'https://x.example/api/v1',
      modelsUrl: 'https://x.example/api/v1/models',
      wireProtocol: 'openai-responses',
    };
    const runtime = (modelDiscovery: unknown) => ({
      codex: {
        baseUrl: 'https://x.example/api/coding/paas/v4',
        wireProtocol: 'openai-chat',
        models: [{ id: 'glm-5.2', name: 'GLM-5.2' }],
        modelDiscovery,
      },
    });
    const out = sanitizePresets([
      { id: 'good-discovery', name: 'Good', runtimes: runtime([source]) },
      {
        id: 'cross-origin',
        name: 'Cross origin',
        runtimes: runtime([{ ...source, baseUrl: 'https://evil.example/api/v1' }]),
      },
      {
        id: 'bad-models-url',
        name: 'Bad models URL',
        runtimes: runtime([{ ...source, modelsUrl: 'https://evil.example/models' }]),
      },
      {
        id: 'bad-protocol',
        name: 'Bad protocol',
        runtimes: runtime([{ ...source, wireProtocol: 'bogus' }]),
      },
    ]);

    expect(out).toHaveLength(4);
    expect(out[0]!.runtimes.codex?.modelDiscovery).toEqual([source]);
    for (const preset of out.slice(1)) {
      expect(preset.runtimes.codex?.modelDiscovery).toBeUndefined();
    }
  });

  it('模型级 route 只保留同源且与 agent 兼容的声明', () => {
    const modelRoute = (route: unknown) => ({
      codex: {
        baseUrl: 'https://x.example/v1',
        models: [{ id: 'm', name: 'M', route }],
      },
    });
    const valid = {
      baseUrl: 'https://x.example/v1',
      wireProtocol: 'openai-responses' as const,
      requestPath: '/responses',
    };
    const out = sanitizePresets([
      { id: 'valid-route', name: 'Valid', runtimes: modelRoute(valid) },
      { id: 'cross-origin-route', name: 'Cross origin', runtimes: modelRoute({ ...valid, baseUrl: 'https://evil.example/v1' }) },
      { id: 'credential-route', name: 'Credentials', runtimes: modelRoute({ ...valid, baseUrl: 'https://user:pass@x.example/v1' }) },
      { id: 'bad-protocol-route', name: 'Bad protocol', runtimes: modelRoute({ ...valid, wireProtocol: 'invalid' }) },
      { id: 'bad-path-route', name: 'Bad path', runtimes: modelRoute({ ...valid, requestPath: '//evil.example' }) },
    ]);

    expect(out[0]!.runtimes.codex?.models[0]!.route).toEqual(valid);
    for (const preset of out.slice(1)) {
      expect(preset.runtimes.codex?.models[0]!.route).toBeUndefined();
    }
  });

  it('authMethod / baseUrlEditable 只接受受支持的枚举与布尔值', () => {
    const valid = {
      ...VALID_PRESET,
      id: 'local-proxy',
      authMethod: 'none',
      runtimes: {
        codex: {
          baseUrl: 'http://127.0.0.1:4000/v1',
          baseUrlEditable: true,
          models: [{ id: 'local', name: 'Local' }],
        },
      },
    };
    expect(sanitizePresets([valid])).toEqual([valid]);
    expect(sanitizePresets([{ ...valid, id: 'bad-auth', authMethod: 'oauth' }])).toEqual([]);
    expect(sanitizePresets([{
      ...valid,
      id: 'bad-editable',
      runtimes: { codex: { ...valid.runtimes.codex, baseUrlEditable: 'yes' } },
    }])).toEqual([]);
  });

  it('Pi 图片输入能力只接受显式布尔值', () => {
    const visual = {
      id: 'visual-pi',
      name: 'Visual Pi',
      runtimes: {
        pi: {
          baseUrl: 'http://127.0.0.1:11434/v1',
          models: [{ id: 'vision', name: 'Vision', supportsImageInput: true }],
        },
      },
    };
    expect(sanitizePresets([visual])).toEqual([visual]);
    expect(sanitizePresets([{
      ...visual,
      runtimes: {
        pi: {
          ...visual.runtimes.pi,
          models: [{ id: 'vision', name: 'Vision', supportsImageInput: 'yes' }],
        },
      },
    }])).toEqual([]);
  });

  it('图片生成能力只接受显式布尔值', () => {
    const imagegen = {
      id: 'imagegen',
      name: 'Imagegen',
      runtimes: {
        codex: {
          baseUrl: 'https://images.example/v1',
          wireProtocol: 'openai-responses',
          supportsImageGeneration: true,
          models: [{ id: 'image-chat', name: 'Image Chat' }],
        },
      },
    };
    expect(sanitizePresets([imagegen])).toEqual([imagegen]);
    expect(
      sanitizePresets([
        {
          ...imagegen,
          runtimes: {
            codex: {
              ...imagegen.runtimes.codex,
              supportsImageGeneration: 'yes',
            },
          },
        },
      ]),
    ).toEqual([]);
    expect(
      sanitizePresets([
        {
          ...imagegen,
          runtimes: {
            codex: {
              ...imagegen.runtimes.codex,
              wireProtocol: 'openai-chat',
            },
          },
        },
      ]),
    ).toEqual([]);
    expect(
      sanitizePresets([
        {
          ...imagegen,
          runtimes: {
            pi: {
              ...imagegen.runtimes.codex,
            },
          },
        },
      ]),
    ).toEqual([]);
  });

  it('requestPath 合法时保留；跨主机、fragment 与 CRLF 形态剥字段但保留预设', () => {
    const runtime = (requestPath: unknown) => ({
      codex: {
        baseUrl: 'https://x.example/v1',
        models: [{ id: 'm', name: 'M' }],
        requestPath,
      },
    });
    const out = sanitizePresets([
      { id: 'good-path', name: 'Good', runtimes: runtime('/custom/infer?tenant=1') },
      { id: 'authority-path', name: 'Bad', runtimes: runtime('//evil.example/infer') },
      { id: 'fragment-path', name: 'Bad', runtimes: runtime('/infer#secret') },
      { id: 'newline-path', name: 'Bad', runtimes: runtime('/infer\r\nx: y') },
    ]);
    expect(out).toHaveLength(4);
    expect(out[0]!.runtimes.codex?.requestPath).toBe('/custom/infer?tenant=1');
    for (const preset of out.slice(1)) {
      expect(preset.runtimes.codex?.requestPath).toBeUndefined();
    }
  });
});
describe('NVIDIA NIM retired models', () => {
  it('omits the retired DeepSeek V4.1 Flash from all runtimes while keeping active NVIDIA and other-provider models', () => {
    const nvidia = BUNDLED_CATALOG.presets?.find(preset => preset.id === 'nvidia')!;
    const retiredId = 'deepseek-ai/deepseek-v4.1-flash';
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      const runtime = nvidia.runtimes[agent]!;
      expect(runtime.models.some(model => model.id === retiredId)).toBe(false);
      expect(runtime.models.some(model => model.id === 'nvidia/nemotron-3.5-lightning-30b-a3b')).toBe(true);
    }

    const openCodeGo = BUNDLED_CATALOG.presets?.find(preset => preset.id === 'opencode-go')!;
    expect(openCodeGo.runtimes.pi?.models.some(model => model.id === 'deepseek-v4.1-flash')).toBe(true);
  });
});

describe('parseCatalog presets 容错', () => {
  it('presets 含坏条目时目录仍解析成功、坏条目被清洗', () => {
    const parsed = parseCatalog(minimalCatalog({ presets: [VALID_PRESET, { broken: true }] as never }));
    expect(parsed.presets?.map((p) => p.id)).toEqual(['openrouter']);
  });

  it('presets 全坏 / 缺省时不产出空数组字段', () => {
    expect(parseCatalog(minimalCatalog()).presets).toBeUndefined();
    expect(parseCatalog(minimalCatalog({ presets: [{ broken: true }] as never })).presets).toBeUndefined();
  });
});

describe('OpenCode bundled recommendations', () => {
  it.each(['claude-code', 'codex', 'pi'] as const)(
    'offers DeepSeek V4.1 Flash Fast on Zen Chat for %s',
    agent => {
      const catalog = mergeWithBundled(minimalCatalog({ modelRegistry: BUNDLED_CATALOG.modelRegistry }));
      const zen = catalog.presets!.find(preset => preset.id === 'opencode')!;
      const go = catalog.presets!.find(preset => preset.id === 'opencode-go')!;
      const id = 'deepseek-v4.1-flash-fast';
      const route = { baseUrl: 'https://opencode.ai/inference/openai/v1', wireProtocol: 'openai-chat' };
      expect(zen.runtimes[agent]?.models.find(model => model.id === id)).toMatchObject({
        defaultEnabled: false, contextWindow: 1_000_000, maxOutputTokens: 384_000,
        api: 'openai-completions', route,
      });
      expect(go.runtimes[agent]?.models.some(model => model.id === id)).toBe(false);
      const provider = buildUserProvider({ id: 'fixture', name: 'Fixture', runtimes: {
        [agent]: { ...zen.runtimes[agent], catalogPresetId: zen.id, models: [{ id, name: id }] },
      } }, { presets: catalog.presets, modelRegistry: catalog.modelRegistry });
      expect(provider.models[agent]?.find(model => model.id === id)).toMatchObject({
        api: 'openai-completions', route,
      });
    },
  );

  it.each(['claude-code', 'codex', 'pi'] as const)(
    'offers GPT-6.3 Astra on Zen Responses for %s',
    (agent) => {
      const catalog = mergeWithBundled(minimalCatalog({ modelRegistry: BUNDLED_CATALOG.modelRegistry }));
      const zen = catalog.presets!.find(preset => preset.id === 'opencode')!;
      const go = catalog.presets!.find(preset => preset.id === 'opencode-go')!;
      const runtime = zen.runtimes[agent]!;
      const id = 'gpt-6.3-astra';
      const route = {
        baseUrl: 'https://opencode.ai/inference/openai/v1',
        wireProtocol: 'openai-responses',
      };
      expect(runtime.models.find(model => model.id === id)).toMatchObject({
        defaultEnabled: false, contextWindow: 1_050_000, maxOutputTokens: 128_000,
        supportsImageInput: true, api: 'openai-responses', route,
      });
      expect(go.runtimes[agent]?.models.some(model => model.id === id)).toBe(false);
      const provider = buildUserProvider({
        id: 'fixture', name: 'Fixture',
        runtimes: { [agent]: { ...runtime, catalogPresetId: zen.id, models: [{ id, name: id }] } },
      }, { presets: catalog.presets, modelRegistry: catalog.modelRegistry });
      expect(provider.models[agent]?.find(model => model.id === id)).toMatchObject({
        api: 'openai-responses', route,
      });
    },
  );

  it.each([
    ['opencode', 'https://opencode.ai/inference/openai/v1'],
    ['opencode-go', 'https://opencode.ai/inference/go/openai/v1'],
  ] as const)('%s keeps Muse Ember opt-in on its own Responses route', (id, baseUrl) => {
    const catalog = mergeWithBundled(minimalCatalog({
      modelRegistry: BUNDLED_CATALOG.modelRegistry,
    }));
    const preset = catalog.presets!.find(candidate => candidate.id === id)!;
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      const runtime = preset.runtimes[agent]!;
      const model = runtime.models.find(candidate => candidate.id === 'muse-ember-1.1-free');
      const route = { baseUrl, wireProtocol: 'openai-responses' };
      expect(model).toMatchObject({
        defaultEnabled: false, contextWindow: 1_048_576, maxOutputTokens: 270_000,
        supportsImageInput: true, route,
      });
      const provider = buildUserProvider({ id: 'fixture', name: 'Fixture', runtimes: {
        [agent]: { ...runtime, catalogPresetId: id, models: [{ id: model!.id, name: model!.name }] },
      } }, { presets: catalog.presets, modelRegistry: catalog.modelRegistry });
      expect(provider.models[agent]?.find(candidate => candidate.id === model!.id))
        .toMatchObject({ api: 'openai-responses', route });
    }
  });

  it.each([
    ['opencode', 'https://opencode.ai/inference/openai/v1', ['amazon-ergo-1.0'], 'tinsel-alpha-free'],
    ['opencode-go', 'https://opencode.ai/inference/go/openai/v1', ['glm-5.4', 'minimax-m4'], 'subq-savant-1.4-free'],
  ] as const)('routes the new recommended and optional models on %s', (id, baseUrl, recommended, preview) => {
    const models = BUNDLED_CATALOG.presets?.find(preset => preset.id === id)?.runtimes.pi?.models ?? [];
    expect(models.slice(0, recommended.length).map(model => model.id)).toEqual(recommended);
    for (const modelId of recommended) {
      expect(models.find(model => model.id === modelId)).toMatchObject({
        defaultEnabled: true, route: { baseUrl, wireProtocol: 'openai-chat' },
      });
    }
    expect(models.find(model => model.id === preview)).toMatchObject({
      defaultEnabled: false, route: { baseUrl, wireProtocol: 'openai-responses' },
    });
  });
});

describe('mergeWithBundled presets 兜底', () => {
  it.each([['codex', false], ['pi', true]] as const)(
    'applies the OpenCode Go Kimi K3 image capability for %s',
    (agent, image) => {
      const catalog = mergeWithBundled(minimalCatalog());
      const preset = catalog.presets!.find(candidate => candidate.id === 'opencode-go')!;
      const runtime = preset.runtimes[agent]!;
      const model = runtime.models.find(candidate => candidate.id === 'kimi-k3')!;
      const provider = buildUserProvider({
        id: 'open-code-go', name: 'OpenCode Go',
        runtimes: { [agent]: { ...runtime, catalogPresetId: preset.id, models: [model] } },
      }, { presets: catalog.presets, modelRegistry: catalog.modelRegistry });
      expect(provider.models[agent]?.[0]).toMatchObject({
        id: 'kimi-k3', supportsImageInput: image, supportsToolCalls: true,
      });
    },
  );

  it.each([
    ['opencode', 'amazon-ergo-1.0', 1_048_576, 131_072, false],
    ['opencode-go', 'deepseek-v4-pro', 1_000_000, 384_000, false],
    ['vercel-ai-gateway', 'anthropic/claude-sonnet-4.6', 1_000_000, 128_000, true],
  ] as const)('keeps verified specs in the %s preset for %s', (id, modelId, context, output, image) => {
    const catalog = mergeWithBundled(minimalCatalog());
    const preset = catalog.presets!.find(candidate => candidate.id === id)!;
    const runtime = preset.runtimes.pi!;
    const model = runtime.models.find(candidate => candidate.id === modelId)!;
    const provider = buildUserProvider({
      id: 'custom-provider', name: 'Custom provider',
      runtimes: { pi: { ...runtime, catalogPresetId: id, models: [model] } },
    }, { presets: catalog.presets, modelRegistry: catalog.modelRegistry });
    expect(provider.models.pi?.[0]).toMatchObject({
      id: modelId, contextWindowMax: context, maxOutput: output,
      supportsImageInput: image, supportsToolCalls: true,
    });
  });

  it('远端 xAI 目录缺少 Pi 时不在 bundled 合并层复活静态成员', () => {
    const bundledXai = BUNDLED_CATALOG.providers.find((provider) => provider.id === 'xai')!;
    const remoteXai = {
      ...bundledXai,
      agents: ['claude-code', 'codex'] as AgentKind[],
      routing: {
        'claude-code': bundledXai.routing['claude-code']!,
        codex: bundledXai.routing.codex!,
      },
      models: {
        'claude-code': bundledXai.models['claude-code']!,
        codex: bundledXai.models.codex!,
      },
    };
    const merged = mergeWithBundled(minimalCatalog({ providers: [remoteXai] }));
    const xai = merged.providers.find((provider) => provider.id === 'xai');
    expect(xai?.agents).not.toContain('pi');
    expect(xai?.routing.pi).toBeUndefined();
    expect(xai?.models.pi).toBeUndefined();
  });

  it('远端 presets 与 bundled 按 id 合并：远端同 id 优先，bundled 缺项不丢', () => {
    const merged = mergeWithBundled(minimalCatalog({ presets: [VALID_PRESET] }));
    expect(merged.presets?.find((preset) => preset.id === 'openrouter')).toEqual(VALID_PRESET);
    expect(merged.presets?.map((preset) => preset.id)).toEqual(
      BUNDLED_CATALOG.presets?.map((preset) => preset.id),
    );
    expect(merged.presets?.map((preset) => preset.id)).toEqual(
      expect.arrayContaining(['zhipu-coding-plan-cn', 'zai-coding-plan-global']),
    );
  });

  it('远端没带 presets → 回落 bundled 的', () => {
    const merged = mergeWithBundled(minimalCatalog());
    expect(merged.presets).toEqual(BUNDLED_CATALOG.presets);
    expect(merged.presets?.length ?? 0).toBeGreaterThan(0);
  });

  it('远端独有 preset 按远端原序追加在 bundled 之后', () => {
    const remoteOnly = { ...VALID_PRESET, id: 'remote-only' };
    const merged = mergeWithBundled(minimalCatalog({ presets: [remoteOnly] }));
    expect(merged.presets?.at(-1)).toEqual(remoteOnly);
  });

  it('同 id 远端保留 runtime/model 时回填 bundled contextWindow，不复活被移除的 runtime/model', () => {
    const remoteMiniMax = {
      id: 'minimax-global',
      name: 'Remote MiniMax',
      runtimes: {
        'claude-code': {
          baseUrl: 'https://remote.example/anthropic',
          models: [{ id: 'MiniMax-M3', name: 'Remote M3' }],
        },
      },
    };
    const merged = mergeWithBundled(minimalCatalog({ presets: [remoteMiniMax] }));
    const preset = merged.presets?.find((candidate) => candidate.id === 'minimax-global');
    expect(preset).toEqual({
      ...remoteMiniMax,
      runtimes: {
        'claude-code': {
          ...remoteMiniMax.runtimes['claude-code'],
          models: [{ id: 'MiniMax-M3', name: 'Remote M3', contextWindow: 1_000_000 }],
        },
      },
    });
    expect(preset?.runtimes.codex).toBeUndefined();
  });

  it('远端显式 contextWindow 优先于 bundled', () => {
    const remoteMiniMax = {
      id: 'minimax-global',
      name: 'Remote MiniMax',
      runtimes: {
        'claude-code': {
          baseUrl: 'https://remote.example/anthropic',
          models: [{ id: 'MiniMax-M3', name: 'Remote M3', contextWindow: 512_000 }],
        },
      },
    };
    const merged = mergeWithBundled(minimalCatalog({ presets: [remoteMiniMax] }));
    expect(
      merged.presets
        ?.find((candidate) => candidate.id === 'minimax-global')
        ?.runtimes['claude-code']
        ?.models[0]
        ?.contextWindow,
    ).toBe(512_000);
  });

  it.each(['deepseek', 'moonshot-kimi-cn', 'moonshot-kimi-global'])(
    '旧远端 %s 缺少 Pi runtime 时从 bundled 回填已核实的 Pi 元数据',
    (id) => {
      const bundled = BUNDLED_CATALOG.presets?.find((preset) => preset.id === id);
      expect(bundled?.runtimes.pi).toBeDefined();
      const { pi: _missing, ...remoteRuntimes } = bundled!.runtimes;
      const remote = { ...bundled!, name: `Remote ${id}`, runtimes: remoteRuntimes };
      const merged = mergeWithBundled(minimalCatalog({ version: '2', presets: [remote] }));
      const resolved = merged.presets?.find((preset) => preset.id === id);
      expect(resolved?.name).toBe(`Remote ${id}`);
      expect(resolved?.runtimes.pi).toEqual(bundled?.runtimes.pi);
    },
  );

  it('远端已有 Pi runtime 时完整优先，不与 bundled 模型级混合', () => {
    const bundled = BUNDLED_CATALOG.presets?.find((preset) => preset.id === 'deepseek');
    const remotePi = {
      baseUrl: 'https://remote.example/v1',
      models: [{ id: 'remote-model', name: 'Remote Model' }],
    };
    const merged = mergeWithBundled(minimalCatalog({
      presets: [{ ...bundled!, runtimes: { ...bundled!.runtimes, pi: remotePi } }],
    }));
    expect(merged.presets?.find((preset) => preset.id === 'deepseek')?.runtimes.pi).toEqual(remotePi);
  });

  it('当前或未知目录版本缺少 Pi runtime 时保持缺失，不静默复活 bundled runtime', () => {
    const bundled = BUNDLED_CATALOG.presets?.find((preset) => preset.id === 'deepseek');
    const { pi: _missing, ...remoteRuntimes } = bundled!.runtimes;
    for (const version of ['3', '4', 'test']) {
      const merged = mergeWithBundled(minimalCatalog({
        version,
        presets: [{ ...bundled!, runtimes: remoteRuntimes }],
      }));
      expect(merged.presets?.find((preset) => preset.id === 'deepseek')?.runtimes.pi)
        .toBeUndefined();
    }
  });

  it('旧远端同 id preset 缺少 nameZhTW 时从 bundled 回填，显式远端值仍优先', () => {
    const bundled = BUNDLED_CATALOG.presets?.find((preset) => preset.id === 'zhipu-glm-cn');
    expect(bundled?.nameZhTW).toBe('智譜 GLM（中國大陸）');

    const remoteBase = {
      ...bundled!,
      name: 'Remote GLM',
      nameEn: 'Remote GLM',
    };
    const { nameZhTW: _missing, ...remoteWithoutZhTW } = remoteBase;
    const backfilled = mergeWithBundled(minimalCatalog({ presets: [remoteWithoutZhTW] }));
    expect(backfilled.presets?.find((preset) => preset.id === 'zhipu-glm-cn')).toMatchObject({
      name: 'Remote GLM',
      nameEn: 'Remote GLM',
      nameZhTW: '智譜 GLM（中國大陸）',
    });

    const explicit = mergeWithBundled(
      minimalCatalog({ presets: [{ ...remoteWithoutZhTW, nameZhTW: '遠端繁中名稱' }] }),
    );
    expect(explicit.presets?.find((preset) => preset.id === 'zhipu-glm-cn')?.nameZhTW).toBe(
      '遠端繁中名稱',
    );
  });
});

describe('presetDisplayName', () => {
  it('简中用 name，繁中优先 nameZhTW，其它语言优先 nameEn', () => {
    const p = {
      name: '智谱 GLM(中国大陆)',
      nameEn: 'Zhipu GLM (China)',
      nameZhTW: '智譜 GLM(中國大陸)',
    };
    expect(presetDisplayName(p, 'zh-CN')).toBe('智谱 GLM(中国大陆)');
    expect(presetDisplayName(p, 'zh-TW')).toBe('智譜 GLM(中國大陸)');
    expect(presetDisplayName(p, 'zh-Hant-TW')).toBe('智譜 GLM(中國大陸)');
    expect(presetDisplayName(p, 'ZH_HANT_TW')).toBe('智譜 GLM(中國大陸)');
    expect(presetDisplayName(p, 'zh')).toBe('智谱 GLM(中国大陆)');
    expect(presetDisplayName(p, 'en')).toBe('Zhipu GLM (China)');
    expect(presetDisplayName(p, 'ja')).toBe('Zhipu GLM (China)');
    expect(presetDisplayName({ name: 'DeepSeek' }, 'en')).toBe('DeepSeek');
    expect(presetDisplayName({ name: 'DeepSeek' }, 'zh-CN')).toBe('DeepSeek');
    expect(presetDisplayName({ name: 'DeepSeek' }, 'zh-TW')).toBe('DeepSeek');
  });
});

describe('regionHint 归一化与 locale 排序', () => {
  const mk = (id: string, regionHint?: unknown) =>
    ({ ...VALID_PRESET, id, ...(regionHint !== undefined ? { regionHint } : {}) }) as never;

  it('非法 regionHint 不淘汰预设，归一化为区域中立', () => {
    const out = sanitizePresets([mk('a', 'mars')]);
    expect(out).toHaveLength(1);
    expect(out[0]!.regionHint).toBeUndefined();
  });

  it('非法 nameEn(非字符串/空白串)剥字段;与非法 regionHint 同现时两者都被清洗(Codex P2 回归)', () => {
    const out = sanitizePresets([
      { ...VALID_PRESET, id: 'a', nameEn: 42 } as never,
      { ...VALID_PRESET, id: 'b', nameEn: '   ' } as never,
      { ...VALID_PRESET, id: 'c', regionHint: 'mars', nameEn: 42 } as never,
      { ...VALID_PRESET, id: 'd', nameEn: 'OpenRouter Intl' } as never,
    ]);
    expect(out).toHaveLength(4);
    expect(out.map((p) => p.nameEn)).toEqual([undefined, undefined, undefined, 'OpenRouter Intl']);
    expect(out[2]!.regionHint).toBeUndefined();
  });

  it('非法 nameZhTW(非字符串/空白串)剥字段，不影响预设本体', () => {
    const out = sanitizePresets([
      { ...VALID_PRESET, id: 'a', nameZhTW: 42 } as never,
      { ...VALID_PRESET, id: 'b', nameZhTW: '   ' } as never,
      { ...VALID_PRESET, id: 'c', nameZhTW: '繁中名稱' },
    ]);
    expect(out).toHaveLength(3);
    expect(out.map((p) => p.nameZhTW)).toEqual([undefined, undefined, '繁中名稱']);
  });

  it('厂商按首字母分组排序；同厂商 cn/global 相邻，组内按语言排先后', () => {
    const presets = sanitizePresets([
      mk('zhipu-glm-global', 'global'),
      mk('openrouter', 'global'),
      mk('zhipu-glm-cn', 'cn'),
      mk('deepseek'),
      mk('minimax-cn', 'cn'),
      mk('minimax-global', 'global'),
    ]);
    expect(sortPresetsForRegion(presets, 'cn').map((p) => p.id)).toEqual([
      'deepseek', 'minimax-cn', 'minimax-global', 'openrouter', 'zhipu-glm-cn', 'zhipu-glm-global',
    ]);
    expect(sortPresetsForRegion(presets, 'global').map((p) => p.id)).toEqual([
      'deepseek', 'minimax-global', 'minimax-cn', 'openrouter', 'zhipu-glm-global', 'zhipu-glm-cn',
    ]);
    expect(sortPresetsForRegion(presets, 'dev').map((p) => p.id)).toEqual(
      sortPresetsForRegion(presets, 'cn').map((p) => p.id),
    );
  });

  it('智谱与 Z.AI Coding Plan 使用同一厂商分组并按构建区域排顺序', () => {
    const presets = sanitizePresets([
      mk('zai-coding-plan-global', 'global'),
      mk('zhipu-coding-plan-cn', 'cn'),
      mk('volcengine-coding-plan'),
    ]);
    expect(sortPresetsForRegion(presets, 'cn').map((p) => p.id)).toEqual([
      'volcengine-coding-plan',
      'zhipu-coding-plan-cn',
      'zai-coding-plan-global',
    ]);
    expect(sortPresetsForRegion(presets, 'global').map((p) => p.id)).toEqual([
      'volcengine-coding-plan',
      'zai-coding-plan-global',
      'zhipu-coding-plan-cn',
    ]);
  });

  it('内置目录的双端点厂商 cn/global 各有一条', () => {
    const presets = BUNDLED_CATALOG.presets ?? [];
    for (const vendor of ['zhipu-glm', 'moonshot-kimi', 'minimax']) {
      expect(presets.find((p) => p.id === `${vendor}-cn`)?.regionHint).toBe('cn');
      expect(presets.find((p) => p.id === `${vendor}-global`)?.regionHint).toBe('global');
    }
  });
});

describe('parseCatalog provider.id 字符集校验', () => {
  it('含路径分隔等非法字符的 id 拒绝解析（防拼进 safeStorage 键名逃逸目录）', () => {
    const bad = minimalCatalog();
    (bad.providers[0] as { id: string }).id = 'x/../../oauth';
    expect(() => parseCatalog(bad)).toThrow(/illegal characters/);
  });
});

describe('parseCatalog oauth 描述符校验', () => {
  const oauth = {
    authorizeUrl: 'https://auth.acme.example/authorize',
    tokenUrl: 'https://auth.acme.example/token',
    clientId: 'c1',
    scopes: 'openid',
  };

  function catalogWithAuth(auth: unknown): Catalog {
    const c = minimalCatalog();
    (c.providers[0] as { auth: unknown }).auth = auth;
    return c;
  }

  it('完整描述符通过', () => {
    expect(() => parseCatalog(catalogWithAuth({ method: 'oauth', oauth }))).not.toThrow();
    expect(() =>
      parseCatalog(
        catalogWithAuth({
          method: 'oauth',
          oauth: {
            flow: 'device-code',
            deviceAuthorizationUrl: 'https://auth.acme.example/device',
            tokenUrl: 'https://auth.acme.example/token',
            clientId: 'device-client',
            scopes: 'openid',
          },
        }),
      ),
    ).not.toThrow();
  });

  it('缺字段 / 非 https / 非法端口 → parse 失败（回退 bundled 的路径）', () => {
    expect(() => parseCatalog(catalogWithAuth({ method: 'oauth', oauth: { ...oauth, tokenUrl: '' } }))).toThrow(
      /tokenUrl/,
    );
    expect(() =>
      parseCatalog(catalogWithAuth({ method: 'oauth', oauth: { ...oauth, authorizeUrl: 'http://x.example' } })),
    ).toThrow(/https/);
    expect(() =>
      parseCatalog(catalogWithAuth({ method: 'oauth', oauth: { ...oauth, redirectPort: 99999 } })),
    ).toThrow(/redirectPort/);
    expect(() =>
      parseCatalog(
        catalogWithAuth({
          method: 'oauth',
          oauth: {
            flow: 'device-code',
            deviceAuthorizationUrl: 'http://auth.acme.example/device',
            tokenUrl: oauth.tokenUrl,
            clientId: oauth.clientId,
            scopes: oauth.scopes,
          },
        }),
      ),
    ).toThrow(/deviceAuthorizationUrl/);
  });

  it('扩展参数不能覆盖 OAuth 标准字段', () => {
    expect(() =>
      parseCatalog(catalogWithAuth({
        method: 'oauth',
        oauth: { ...oauth, extraAuthParams: { state: 'fixed-state' } },
      })),
    ).toThrow(/cannot override 'state'/);
    expect(() =>
      parseCatalog(catalogWithAuth({
        method: 'oauth',
        oauth: {
          flow: 'device-code',
          deviceAuthorizationUrl: 'https://auth.acme.example/device',
          tokenUrl: oauth.tokenUrl,
          clientId: oauth.clientId,
          scopes: oauth.scopes,
          extraDeviceParams: { client_id: 'other-client' },
        },
      })),
    ).toThrow(/cannot override 'client_id'/);
  });

  it('不带描述符的 oauth 供应商（bespoke 现状）不受影响', () => {
    expect(() => parseCatalog(catalogWithAuth({ method: 'oauth' }))).not.toThrow();
  });
});

describe('BUNDLED_CATALOG 首批预设自检', () => {
  it('内置预设逐条合法（sanitize 后无损）', () => {
    const presets = BUNDLED_CATALOG.presets ?? [];
    expect(presets.length).toBeGreaterThan(0);
    expect(sanitizePresets(presets)).toHaveLength(presets.length);
  });

  it('内置预设仅允许 https；明确无鉴权或 Magpie 官方可编辑回环代理可使用 http', () => {
    for (const p of BUNDLED_CATALOG.presets ?? []) {
      for (const rt of Object.values(p.runtimes)) {
        const url = new URL(rt.baseUrl);
        const isLoopbackHttp =
          rt.baseUrlEditable === true
          && url.protocol === 'http:'
          && (url.hostname === '127.0.0.1' || url.hostname === 'localhost');
        const noAuthLocal = p.authMethod === 'none' && isLoopbackHttp;
        const magpieLocal = p.id === 'magpie' && p.authMethod !== 'none' && isLoopbackHttp;
        expect(url.protocol === 'https:' || noAuthLocal || magpieLocal, `${p.id}: ${rt.baseUrl}`).toBe(true);
      }
    }
  });

  it('所有第三方预设都显式声明 Pi runtime 与默认协议', () => {
    const presets = BUNDLED_CATALOG.presets ?? [];

    for (const preset of presets) {
      expect(preset.runtimes.pi, `${preset.id} is missing runtimes.pi`).toBeDefined();
      expect(
        preset.runtimes.pi?.wireProtocol,
        `${preset.id} is missing the Pi default protocol`,
      ).toMatch(/^(anthropic-messages|openai-chat|openai-responses|google-generative-ai)$/);
    }
  });
});

describe('MiniMax OpenAI Responses 预设契约 (issue #345)', () => {
  it.each([
    {
      id: 'minimax-cn',
      docsUrl: 'https://platform.minimaxi.com/docs/api-reference/responses-create',
      codexBaseUrl: 'https://api.minimaxi.com/v1',
    },
    {
      id: 'minimax-global',
      docsUrl: 'https://platform.minimax.io/docs/api-reference/responses-create',
      codexBaseUrl: 'https://api.minimax.io/v1',
    },
  ])('$id 同时提供 Anthropic 与 Responses runtime', ({ id, docsUrl, codexBaseUrl }) => {
    const preset = BUNDLED_CATALOG.presets?.find((candidate) => candidate.id === id);
    expect(preset?.docsUrl).toBe(docsUrl);
    expect(preset?.runtimes['claude-code']?.baseUrl).toMatch(/\/anthropic$/);
    const expected = [
      { id: 'MiniMax-M4', name: 'MiniMax M4', contextWindow: 1_000_000, supportsImageInput: true },
      { id: 'MiniMax-M3.1-Flash', name: 'MiniMax M3.1 Flash', contextWindow: 1_000_000, supportsImageInput: true },
      { id: 'MiniMax-M3', name: 'MiniMax-M3', contextWindow: 1_000_000, supportsImageInput: true },
      ...['MiniMax-M2.7', 'MiniMax-M2.7-highspeed', 'MiniMax-M2.5', 'MiniMax-M2.5-highspeed',
        'MiniMax-M2.1', 'MiniMax-M2.1-highspeed', 'MiniMax-M2'].map((id) => (
        { id, name: id, contextWindow: 204_800, supportsImageInput: false })),
    ];
    expect(preset?.runtimes['claude-code']?.models.filter(model => model.defaultEnabled !== false)).toMatchObject(expected);
    expect({ ...preset?.runtimes.codex, models: preset?.runtimes.codex?.models.filter(model => model.defaultEnabled !== false) }).toMatchObject({
      baseUrl: codexBaseUrl,
      models: expected,
    });
    const piModels = preset?.runtimes.pi?.models.filter(model => model.defaultEnabled !== false);
    expect(piModels).toMatchObject(expected);
    expect(piModels?.[0]).toMatchObject({
      reasoning: true,
      reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      reasoningDefaultEffort: 'max',
    });
    expect(piModels?.[0]?.maxOutputTokens).toBe(id === 'minimax-cn' ? 262_144 : undefined);

    const oauthRuntimes = providerPresetOAuthRuntimes(preset!);
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      const m27 = oauthRuntimes[agent]?.models.find(model => model.id === 'MiniMax-M2.7');
      const m27Highspeed = oauthRuntimes[agent]?.models.find(model => model.id === 'MiniMax-M2.7-highspeed');
      const m25 = oauthRuntimes[agent]?.models.find(model => model.id === 'MiniMax-M2.5');
      if (id === 'minimax-cn') {
        expect(m27?.contextWindow).toBeUndefined();
        expect(m27?.supportsImageInput).toBeUndefined();
        expect(m27Highspeed?.contextWindow).toBeUndefined();
        expect(m27Highspeed?.supportsImageInput).toBeUndefined();
      } else {
        expect(m27).toMatchObject({ contextWindow: 204_800, supportsImageInput: false });
        expect(m27Highspeed).toMatchObject({ contextWindow: 204_800, supportsImageInput: false });
      }
      expect(m25).toMatchObject({ contextWindow: 204_800, supportsImageInput: false });
    }
  });
});

describe('官方渠道预设契约', () => {
  const preset = (id: string) =>
    BUNDLED_CATALOG.presets?.find((candidate) => candidate.id === id);

  it('LiteLLM 是可编辑回环端点，并明确走无鉴权而非复用 CLI 订阅凭证', () => {
    const liteLlm = preset('litellm');
    expect(liteLlm?.authMethod).toBe('none');
    expect(liteLlm?.runtimes.codex).toEqual(expect.objectContaining({
      baseUrl: 'http://127.0.0.1:4000/v1',
      baseUrlEditable: true,
      models: [],
    }));
  });

  it('LM Studio 同时提供 Anthropic、Codex Chat 与 Pi', () => {
    const lmstudio = preset('lmstudio');
    expect(lmstudio?.authMethod).toBe('none');
    expect(lmstudio?.runtimes['claude-code']).toEqual({
      baseUrl: 'http://127.0.0.1:1234',
      wireProtocol: 'anthropic-messages',
      baseUrlEditable: true,
      models: [],
    });
    expect(lmstudio?.runtimes.codex).toEqual({
      baseUrl: 'http://127.0.0.1:1234/v1',
      wireProtocol: 'openai-chat',
      baseUrlEditable: true,
      models: [],
    });
    expect(lmstudio?.runtimes.pi).toEqual({
      baseUrl: 'http://127.0.0.1:1234/v1',
      wireProtocol: 'openai-chat',
      baseUrlEditable: true,
      models: [],
    });
  });

  it('llama.cpp 与 vLLM 的 Chat 端点供三个引擎使用', () => {
    for (const [id, baseUrl] of [
      ['llamacpp', 'http://127.0.0.1:8080/v1'],
      ['vllm', 'http://127.0.0.1:8000/v1'],
    ] as const) {
      const local = preset(id);
      expect(local?.runtimes['claude-code']).toEqual(local?.runtimes.codex);
      expect(local?.runtimes.codex).toEqual({
        baseUrl,
        wireProtocol: 'openai-chat',
        baseUrlEditable: true,
        models: [],
      });
      expect(local?.runtimes.pi).toEqual({
        baseUrl,
        wireProtocol: 'openai-chat',
        baseUrlEditable: true,
        models: [],
      });
    }
  });

  it('offers supported Ark and iFLYTEK models without changing defaults', () => {
    const arkPreset = preset('volcengine-agent-plan');
    const ark = arkPreset?.runtimes.pi?.models;
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      const models = arkPreset?.runtimes[agent]?.models;
      expect(models?.find(model => model.id === 'minimax-m4')).toMatchObject({
        defaultEnabled: false, contextWindow: 1_049_000, maxOutputTokens: 256_000, supportsImageInput: true,
      });
      expect(models?.filter(model => model.defaultEnabled !== false).map(model => model.id))
        .toEqual(['ark-code-latest']);
    }
    expect(preset('volcengine-coding-plan')?.runtimes.pi?.models.map(model => model.id))
      .not.toContain('minimax-m4');
    expect(ark).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'glm-5.4', defaultEnabled: false }),
      expect.objectContaining({ id: 'deepseek-v4.1-flash-economy', defaultEnabled: false }),
    ]));
    expect(preset('iflytek-maas')?.runtimes.pi?.models).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'spark-x2.6-preview', defaultEnabled: false }),
      expect.objectContaining({ id: 'xop3qwencodernext', defaultEnabled: false }),
    ]));
    expect(preset('tencentcloud-coding-plan')?.runtimes.pi?.models.find(model => model.id === 'glm-5'))
      .toMatchObject({ defaultEnabled: false });
  });

  it('omits the two retired MiMo chat IDs from the China API setup', () => {
    const ids = preset('xiaomi-mimo-api-cn')?.runtimes.pi?.models.map(model => model.id);
    expect(ids).toContain('mimo-v2.6-pro');
    expect(ids).not.toContain('mimo-v2.5');
    expect(ids).not.toContain('mimo-v2.5-pro');
  });

  it('LongCat 同时提供 Anthropic Messages、Codex 与 Pi Chat 端点', () => {
    expect(preset('longcat')?.runtimes).toMatchObject({
      'claude-code': {
        baseUrl: 'https://api.longcat.chat/anthropic',
        modelsUrl: 'https://api.longcat.chat/openai/v1/models',
        models: [{ id: 'LongCat-2.5', name: 'LongCat 2.5', contextWindow: 1_000_000, supportsImageInput: true }, { id: 'LongCat-2.0', defaultEnabled: false }],
      },
      codex: {
        baseUrl: 'https://api.longcat.chat/openai/v1',
        modelsUrl: 'https://api.longcat.chat/openai/v1/models',
        models: [{ id: 'LongCat-2.5', name: 'LongCat 2.5', contextWindow: 1_000_000, supportsImageInput: true, api: 'openai-responses', route: { baseUrl: 'https://api.longcat.chat/openai/v1', wireProtocol: 'openai-responses' } }, { id: 'LongCat-2.0', defaultEnabled: false }],
      },
      pi: {
        baseUrl: 'https://api.longcat.chat/openai/v1',
        wireProtocol: 'openai-chat',
        modelsUrl: 'https://api.longcat.chat/openai/v1/models',
        models: [{ id: 'LongCat-2.5', name: 'LongCat 2.5', contextWindow: 1_000_000, supportsImageInput: true }, { id: 'LongCat-2.0', defaultEnabled: false }],
      },
    });
  });

  it('DeepSeek 的 Pi runtime 来自官方目录并保留逐模型推理档位', () => {
    const pi = preset('deepseek')?.runtimes.pi;
    expect(pi?.piCatalogProviderId).toBe('deepseek');
    expect(pi?.models.find((model) => model.id === 'deepseek-flash')).toMatchObject({
      contextWindow: 1_048_576,
      reasoning: true,
      reasoningEfforts: ['low', 'high', 'max'],
      reasoningDefaultEffort: 'high',
    });
    expect(pi?.models.find((model) => model.id === 'deepseek-v4-pro')).toMatchObject({
      contextWindow: 1_048_576,
      reasoning: true,
      reasoningEfforts: ['high', 'max'],
      reasoningDefaultEffort: 'high',
    });
  });

  it.each([
    ['moonshot-kimi-cn', 'https://api.moonshot.cn/v1'],
    ['moonshot-kimi-global', 'https://api.moonshot.ai/v1'],
  ])('%s 为 Pi 同步完整 Kimi 官方目录与逐模型能力', (id, baseUrl) => {
    const pi = preset(id)?.runtimes.pi;
    expect(pi?.baseUrl).toBe(baseUrl);
    expect(pi?.piCatalogProviderId).toBe(id === 'moonshot-kimi-cn' ? 'moonshotai-cn' : 'moonshotai');
    expect(pi?.models.length).toBeGreaterThan(3);
    expect(pi?.models.find((model) => model.id === 'kimi-k3')).toMatchObject({
      contextWindow: 1_048_576,
      supportsImageInput: true,
      reasoning: true,
      reasoningEfforts: ['low', 'high', 'max'],
      reasoningDefaultEffort: 'max',
    });
    expect(pi?.models.find((model) => model.id === 'kimi-k2.7-code')).toMatchObject({
      contextWindow: 262_144,
      supportsImageInput: true,
    });
    expect(pi?.models.find((model) => model.id === 'kimi-k2.7-code'))
      .not.toHaveProperty('reasoningEfforts');
  });

  it.each([
    ['moonshot-kimi-code', 'kimi-coding'],
    ['minimax-cn', 'minimax-cn'],
    ['minimax-global', 'minimax'],
  ])('%s 的 Pi 预设投影官方 Anthropic Messages 协议', (id, providerId) => {
    const pi = preset(id)?.runtimes.pi;
    expect(pi?.piCatalogProviderId).toBe(providerId);
    expect(pi?.wireProtocol).toBe('anthropic-messages');
  });

  it.each([
    ['zhipu-coding-plan-cn', 'https://open.bigmodel.cn/api/coding/paas/v4'],
    ['zai-coding-plan-global', 'https://api.z.ai/api/coding/paas/v4'],
    ['volcengine-coding-plan', 'https://ark.cn-beijing.volces.com/api/coding/v3'],
    ['tencentcloud-coding-plan', 'https://api.lkeap.cloud.tencent.com/coding/v3'],
  ])('%s 使用专属 Coding Plan OpenAI Chat 端点', (id, baseUrl) => {
    expect(preset(id)?.runtimes.codex).toEqual(expect.objectContaining({
      baseUrl,
      wireProtocol: 'openai-chat',
    }));
  });

  it('智谱中国 Coding Plan 绑定时追加 Responses 模型目录', () => {
    expect(preset('zhipu-coding-plan-cn')?.runtimes.codex).toMatchObject({
      baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
      wireProtocol: 'openai-chat',
      modelDiscovery: [
        {
          baseUrl: 'https://open.bigmodel.cn/api/v1',
          modelsUrl: 'https://open.bigmodel.cn/api/v1/models',
          wireProtocol: 'openai-responses',
        },
      ],
    });
  });

  it('阿里云百炼 Coding Plan 与 Token Plan 使用专属端点，个人/团队版分开锁定模型窗口', () => {
    const codingPlan = preset('aliyun-bailian-coding');
    const personalTokenPlan = preset('aliyun-bailian-token-plan-cn');
    const teamTokenPlan = preset('aliyun-bailian-token-plan-team-cn');
    const qwen = (id: string, name: string, image: boolean) =>
      ({ id, name, contextWindow: 983_616, supportsImageInput: image });
    const codingPlanModels = [
      qwen('qwen3.7-plus', 'Qwen3.7-Plus', true),
      qwen('qwen3.6-plus', 'Qwen3.6-Plus', true),
      { id: 'kimi-k2.5', name: 'Kimi K2.5', contextWindow: 229_376, supportsImageInput: true },
      { id: 'glm-5', name: 'GLM-5', contextWindow: 169_984, supportsImageInput: false },
      { id: 'MiniMax-M2.5', name: 'MiniMax-M2.5', contextWindow: 196_608, supportsImageInput: false },
      { id: 'qwen3-coder-next', name: 'Qwen3 Coder Next', contextWindow: 204_800, supportsImageInput: false },
      { id: 'qwen3-coder-plus', name: 'Qwen3-Coder-Plus', contextWindow: 997_952, supportsImageInput: false },
    ];
    const personalTokenPlanModels = [
      qwen('qwen3.8-max', 'Qwen3.8-Max', true),
      qwen('qwen3.8-flash', 'Qwen3.8-Flash', true),
      qwen('qwen3.7-max', 'Qwen3.7-Max', false),
      qwen('qwen3.7-plus', 'Qwen3.7-Plus', true),
      qwen('qwen3.6-flash', 'Qwen3.6-Flash', true),
      { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', contextWindow: 1_000_000, supportsImageInput: true },
      { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro', contextWindow: 1_000_000, supportsImageInput: false },
      { id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1_048_576, supportsImageInput: false },
      { id: 'glm-5.2', name: 'GLM-5.2', contextWindow: 1_048_576, supportsImageInput: false },
    ];
    const teamTokenPlanModels = [
      qwen('qwen3.8-max', 'Qwen3.8-Max', true),
      qwen('qwen3.8-flash', 'Qwen3.8-Flash', true),
      qwen('qwen3.7-max', 'Qwen3.7-Max', false),
      qwen('qwen3.7-plus', 'Qwen3.7-Plus', true),
      qwen('qwen3.6-plus', 'Qwen3.6-Plus', true),
      qwen('qwen3.6-flash', 'Qwen3.6-Flash', true),
      { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', contextWindow: 1_000_000, supportsImageInput: true },
      { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro', contextWindow: 1_000_000, supportsImageInput: false },
      { id: 'deepseek-v4-flash', name: 'DeepSeek-V4-Flash', contextWindow: 1_000_000, supportsImageInput: false },
      { id: 'kimi-k2.7-code', name: 'Kimi K2.7 Code', contextWindow: 229_376, supportsImageInput: true },
      { id: 'kimi-k2.6', name: 'Kimi K2.6', contextWindow: 229_376, supportsImageInput: true },
      { id: 'kimi-k2.5', name: 'Kimi K2.5', contextWindow: 229_376, supportsImageInput: true },
      { id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1_048_576, supportsImageInput: false },
      { id: 'glm-5.2', name: 'GLM-5.2', contextWindow: 1_048_576, supportsImageInput: false },
      { id: 'glm-5.1', name: 'GLM-5.1', contextWindow: 169_984, supportsImageInput: false },
      { id: 'glm-5', name: 'GLM-5', contextWindow: 169_984, supportsImageInput: false },
      { id: 'MiniMax-M2.5', name: 'MiniMax-M2.5', contextWindow: 196_608, supportsImageInput: false },
    ];
    const tokenPlanModelsUrl =
      'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/models';

    expect(codingPlan).toEqual(expect.objectContaining({
      name: '阿里云百炼 Coding Plan（包月）',
      nameEn: 'Alibaba Cloud Bailian Coding Plan',
      docsUrl: 'https://help.aliyun.com/zh/model-studio/coding-plan',
      regionHint: 'cn',
    }));
    expect(personalTokenPlan).toEqual(expect.objectContaining({
      name: '阿里云百炼 Token Plan（个人版）',
      nameEn: 'Alibaba Cloud Bailian Token Plan (Personal)',
      docsUrl: 'https://help.aliyun.com/zh/model-studio/token-plan-personal-overview',
      regionHint: 'cn',
    }));
    expect(teamTokenPlan).toEqual(expect.objectContaining({
      name: '阿里云百炼 Token Plan（团队版）',
      nameEn: 'Alibaba Cloud Bailian Token Plan (Team)',
      docsUrl: 'https://help.aliyun.com/zh/model-studio/token-plan-team-overview',
      regionHint: 'cn',
    }));
    expect(codingPlan?.runtimes['claude-code']).toMatchObject({
      baseUrl: 'https://coding.dashscope.aliyuncs.com/apps/anthropic',
      modelsUrl: 'https://coding.dashscope.aliyuncs.com/v1/models',
      models: codingPlanModels,
    });
    const codexChatImages = (models: readonly { id: string; supportsImageInput?: boolean }[], unverified: string[]) =>
      models.map((model) => (unverified.includes(model.id) ? { ...model, supportsImageInput: false } : model));
    expect(codingPlan?.runtimes.codex).toMatchObject({
      baseUrl: 'https://coding.dashscope.aliyuncs.com/v1',
      wireProtocol: 'openai-chat',
      models: codexChatImages(codingPlanModels, ['kimi-k2.5']),
    });
    for (const [tokenPlan, models] of [
      [personalTokenPlan, personalTokenPlanModels],
      [teamTokenPlan, teamTokenPlanModels],
    ] as const) {
      expect({ ...tokenPlan?.runtimes['claude-code'], models: tokenPlan?.runtimes['claude-code']?.models.filter(model => model.defaultEnabled !== false) }).toMatchObject({
        baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic',
        modelsUrl: tokenPlanModelsUrl,
        models,
      });
      expect({ ...tokenPlan?.runtimes.codex, models: tokenPlan?.runtimes.codex?.models.filter(model => model.defaultEnabled !== false) }).toMatchObject({
        baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
        wireProtocol: 'openai-chat',
        modelsUrl: tokenPlanModelsUrl,
        models: codexChatImages(models, ['deepseek-v4.1-flash', 'kimi-k2.7-code', 'kimi-k2.6', 'kimi-k2.5']),
      });
    }
  });

  it.each([
    ['aliyun-bailian-token-plan-cn', ['glm-5.4']],
    ['aliyun-bailian-token-plan-team-cn', ['glm-5.4', 'kimi-k3.1-pro']],
    ['aliyun-bailian-coding', []],
  ] as const)('%s only offers newly supported models for that channel', (id, expectedIds) => {
    const catalog = mergeWithBundled(minimalCatalog({
      modelRegistry: BUNDLED_CATALOG.modelRegistry,
    }));
    const plan = catalog.presets!.find(candidate => candidate.id === id)!;
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      const runtime = plan.runtimes[agent]!;
      const offered = runtime.models.filter(model =>
        ['glm-5.4', 'kimi-k3.1-pro'].includes(model.id));
      expect(offered.map(model => model.id).sort()).toEqual(expectedIds);
      for (const model of offered) {
        expect(model).toMatchObject({ defaultEnabled: false, supportsImageInput: true });
        expect(model.route?.baseUrl ?? runtime.baseUrl).toBe(agent === 'claude-code'
          ? 'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic'
          : 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1');
      }
    }
  });

  it.each(['aliyun-bailian-token-plan-cn', 'aliyun-bailian-token-plan-team-cn'].flatMap(id =>
    ['deepseek-v4.1-flash', 'deepseek-v4.1-flash-1214'].map(modelId => [id, modelId] as const),
  ))(
    '%s declares Claude Chat and native efforts for %s without switching other models',
    (id, modelId) => {
      const plan = sanitizePresets(bundledProviders.presets).find(candidate => candidate.id === id)!;
      const claude = plan.runtimes['claude-code']!;
      const model = claude.models.find(m => m.id === modelId);
      const efforts = modelId === 'deepseek-v4.1-flash-1214' ? ['high', 'max'] : ['low', 'high', 'max'];
      expect(model).toMatchObject({
        route: {
          baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
          wireProtocol: 'openai-chat',
        },
        efforts,
        defaultEffort: 'high',
      });
      expect(claude.baseUrl).toBe('https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic');
      expect(claude.models.filter(m => !['deepseek-v4.1-flash', 'deepseek-v4.1-flash-1214'].includes(m.id) && m.route?.wireProtocol === 'openai-chat')).toEqual([]);
      expect(plan.runtimes.codex!.models.find(m => m.id === modelId)?.supportsImageInput).toBe(false);
      expect(plan.runtimes.pi!.baseUrl).toBe('https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1');
      for (const storedModel of [model!, { id: model!.id, name: model!.name }]) {
        const provider = buildUserProvider({ id: 'fixture', name: 'Fixture', runtimes: {
          'claude-code': { ...claude, catalogPresetId: id, models: [storedModel] },
        } }, { presets: [plan], modelRegistry: projectRegistryV5(BUNDLED_CATALOG.modelRegistry!) });
        expect(provider.models['claude-code']?.[0]).toMatchObject({
          api: 'openai-completions', route: model!.route,
          efforts, defaultEffort: 'high',
        });
      }

      const bundled = BUNDLED_CATALOG.presets!.find(candidate => candidate.id === id)!;
      for (const [agent, api] of [
        ['claude-code', 'openai-completions'],
        ['codex', 'openai-responses'],
        ['pi', 'openai-completions'],
      ] as const) {
        const runtime = bundled.runtimes[agent]!;
        const bundledModel = runtime.models.find(candidate => candidate.id === modelId)!;
        for (const storedModel of [bundledModel, { id: modelId, name: model!.name }]) {
          const provider = buildUserProvider({ id: 'fixture', name: 'Fixture', runtimes: {
            [agent]: { ...runtime, catalogPresetId: id, models: [storedModel] },
          } }, BUNDLED_CATALOG);
          expect(provider.models[agent]?.[0], `${id}/${agent}/${modelId}`).toMatchObject({
            api, efforts, defaultEffort: 'high',
          });
          if (agent === 'claude-code') expect(provider.models[agent]?.[0]?.route).toEqual(model!.route);
        }
      }
    },
  );

  it.each(['zhipu-coding-plan-cn', 'zai-coding-plan-global'])(
    '%s 的 Coding Plan 按引擎推荐 GLM-5.4 和已有的 5.3 系列',
    (id) => {
      const recommended = (agent: 'claude-code' | 'codex' | 'pi') =>
        preset(id)?.runtimes[agent]?.models
          .filter((model) => model.defaultEnabled !== false)
          .map((model) => model.id);
      expect(recommended('claude-code')).toEqual(['glm-5.4[1m]', 'glm-5.3[1m]', 'glm-5.3-flash[1m]']);
      expect(recommended('codex')).toEqual(['glm-5.4', 'glm-5.3', 'glm-5.3-flash']);
      expect(recommended('pi')).toEqual(['glm-5.4', 'glm-5.3', 'glm-5.3-flash']);
    },
  );

  it.each(['zhipu-coding-plan-cn', 'zai-coding-plan-global'])(
    '%s 的 Claude Code 使用官方 [1m] 入口,与 Pi 的 glm-5.3 窗口一致 (#3883)',
    (id) => {
      const claudeModels = preset(id)?.runtimes['claude-code']?.models ?? [];
      expect(claudeModels.find((model) => model.id === 'glm-5.3[1m]')).toMatchObject({
        id: 'glm-5.3[1m]',
        name: 'GLM-5.3 (1M)',
        contextWindow: 1_000_000,
        supportsImageInput: false,
      });
      expect(claudeModels.find((model) => model.id === 'glm-5.3-flash[1m]')).toMatchObject({
        contextWindow: 1_000_000,
        supportsImageInput: true,
      });
      expect(
        preset(id)?.runtimes.pi?.models.find((model) => model.id === 'glm-5.3')?.contextWindow,
      ).toBe(1_000_000);
    },
  );

  it.each([
    ['zhipu-coding-plan-cn', 5], ['zhipu-coding-plan-cn', 6],
    ['zai-coding-plan-global', 5], ['zai-coding-plan-global', 6],
  ] as const)(
    '%s 的 Claude Code 在 v%i 目录中按基础 ID 解析 GLM 型号',
    (id, version) => {
      const current = BUNDLED_CATALOG.modelRegistry!;
      const modelRegistry = version === 5 ? projectRegistryV5(current) : current;
      const plan = preset(id)!;
      const claude = plan.runtimes['claude-code']!;
      const models = claude.models.filter(model =>
        ['glm-5.4[1m]', 'glm-5.3[1m]', 'glm-5.3-flash[1m]'].includes(model.id));
      expect(models.map(model => model.id)).toEqual(['glm-5.4[1m]', 'glm-5.3[1m]', 'glm-5.3-flash[1m]']);
      const project = (rows: typeof models) => buildUserProvider({ id: 'fixture', name: 'Fixture', runtimes: {
        'claude-code': { ...claude, catalogPresetId: id, models: rows },
      } }, { presets: [plan], modelRegistry }).models['claude-code']!;
      const bare = { id: 'glm-5.4', name: 'GLM-5.4' };
      expect(project([bare])).toMatchObject([{
        id: bare.id, contextWindow: 1_000_000, efforts: ['low', 'high', 'max'],
      }]);
      const resolved = project(models);
      expect(resolved.map(model => model.id)).toEqual(models.map(model => model.id));
      for (const model of resolved) {
        expect(model, model.id).toMatchObject({
          api: 'anthropic-messages',
          route: { baseUrl: claude.baseUrl, wireProtocol: 'anthropic-messages' },
          contextWindow: 1_000_000,
          efforts: ['low', 'high', 'max'],
        });
      }
      expect(project([{ ...models[1]!, contextWindow: 123_456, reasoning: false }])).toMatchObject([{
        contextWindow: 123_456, efforts: [],
      }]);
      const customRoute = { baseUrl: claude.baseUrl, wireProtocol: 'anthropic-messages' as const, requestPath: '/custom' };
      expect(project([{ ...models[1]!, route: customRoute }, { ...bare, route: customRoute }])[1]).toMatchObject({
        id: bare.id, contextWindow: 500_000, efforts: [], route: customRoute,
      });
    },
  );

  it('小米按量与 Token Plan 凭证不会混用端点', () => {
    expect(preset('xiaomi-mimo-api-cn')?.runtimes.codex?.baseUrl)
      .toBe('https://api.xiaomimimo.com/v1');
    expect(preset('xiaomi-mimo-token-plan-cn')?.runtimes.codex?.baseUrl)
      .toBe('https://token-plan-cn.xiaomimimo.com/v1');
  });

  it('OpenCode Go 为 Pi 显式提供 Chat 默认与 Claude/Codex 精确模型并集', () => {
    const go = preset('opencode-go');
    const claudeModels = go?.runtimes['claude-code']?.models ?? [];
    const codexModels = go?.runtimes.codex?.models ?? [];
    const piModels = go?.runtimes.pi?.models ?? [];
    expect(go?.runtimes.codex?.wireProtocol).toBe('openai-chat');
    expect(go?.runtimes['claude-code']?.modelsUrl)
      .toBe('https://opencode.ai/zen/go/v1/models');
    expect(go?.runtimes.pi).toMatchObject({
      baseUrl: 'https://opencode.ai/zen/go/v1',
      wireProtocol: 'openai-chat',
      modelsUrl: 'https://opencode.ai/zen/go/v1/models',
    });
    expect(new Set(piModels.map((model) => model.id))).toEqual(new Set([...claudeModels, ...codexModels].map((model) => model.id)));

    const expectedOverrides = new Map([
      ['minimax-m3', 'anthropic-messages'],
      ['minimax-m2.7', 'anthropic-messages'],
      ['minimax-m2.5', 'anthropic-messages'],
      ['qwen3.7-max', 'anthropic-messages'],
      ['qwen3.7-plus', 'anthropic-messages'],
      ['qwen3.6-plus', 'anthropic-messages'],
      ['grok-4.5', 'openai-responses'],
    ]);
    for (const [modelId, piApi] of expectedOverrides) {
      expect(piModels.find((model) => model.id === modelId), modelId).toMatchObject({ piApi });
    }
    for (const modelId of [...expectedOverrides.entries()]
      .filter(([, piApi]) => piApi === 'anthropic-messages')
      .map(([modelId]) => modelId)) {
      expect(piModels.find((model) => model.id === modelId), modelId).toMatchObject({
        route: {
          baseUrl: 'https://opencode.ai/zen/go',
          wireProtocol: 'anthropic-messages',
        },
      });
    }
    for (const model of piModels.filter((candidate) => !candidate.api && !expectedOverrides.has(candidate.id))) {
      expect(model.piApi, model.id).toBeUndefined();
    }
  });

  it('Vercel AI Gateway 使用 Messages 与 Responses 原生端点', () => {
    const vercel = preset('vercel-ai-gateway');
    expect(vercel?.runtimes['claude-code']?.baseUrl).toBe('https://ai-gateway.vercel.sh');
    expect(vercel?.runtimes.codex?.baseUrl).toBe('https://ai-gateway.vercel.sh/v1');
    expect(vercel?.runtimes.codex?.wireProtocol).toBeUndefined();
    expect(vercel?.runtimes.pi).toMatchObject({
      baseUrl: 'https://ai-gateway.vercel.sh/v1',
      wireProtocol: 'openai-chat',
      modelsUrl: 'https://ai-gateway.vercel.sh/v1/models',
    });
  });

  it('Google Gemini API 走公开 OpenAI Chat 兼容端点，不依赖 Gemini CLI 私有接口', () => {
    const gemini = preset('google-gemini-api');
    expect(gemini?.runtimes['claude-code']).toEqual(gemini?.runtimes.codex);
    expect(gemini?.runtimes.codex).toEqual(expect.objectContaining({
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      wireProtocol: 'openai-chat',
      modelsUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/models',
    }));
    expect(gemini?.runtimes.codex?.models.map((model) => model.id))
      .toEqual(expect.arrayContaining([
        'gemini-4-neon',
        'gemini-4-carbon',
        'gemini-4-argon',
        'gemini-helium',
        'gemini-4-hydrogen',
        'gemini-3.8-flash',
        'gemini-3.6-flash',
      ]));
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      const models = gemini?.runtimes[agent]?.models;
      expect(models?.find(model => model.id === 'gemini-3.5-flash')?.defaultEnabled).toBe(false);
      expect(models?.find(model => model.id === 'gemini-4-argon')?.defaultEnabled).toBe(false);
      const helium = models?.find(model => model.id === 'gemini-helium');
      expect(helium).toBeDefined();
      expect(helium?.defaultEnabled).not.toBe(false);
      expect(models?.find(model => model.id === 'gemini-4-hydrogen')?.defaultEnabled).toBe(false);
      expect(models?.filter(model => model.defaultEnabled !== false).map(model => model.id))
        .toEqual(expect.arrayContaining(['gemini-4-carbon', 'gemini-3.6-flash']));
    }
    expect(gemini?.runtimes.pi).toEqual(expect.objectContaining({
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      wireProtocol: 'openai-chat',
      modelsUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/models',
    }));
  });

  it('recommends the OpenRouter GLM-5.4 route only in Pi', () => {
    const runtimes = preset('openrouter')?.runtimes;

    expect(runtimes?.pi?.models[0]).toMatchObject({
      id: 'z-ai/glm-5.4',
      maxOutputTokens: 131_072,
      supportsImageInput: true,
    });
    for (const agent of ['claude-code', 'codex'] as const) {
      expect(runtimes?.[agent]?.models.some(model => model.id === 'z-ai/glm-5.4')).toBe(false);
    }
  });

  it('normalizes the legacy GLM-5.4 output limit without rewriting other model entries', () => {
    const preset = {
      ...VALID_PRESET,
      runtimes: {
        pi: { baseUrl: 'https://openrouter.ai/api/v1', wireProtocol: 'openai-chat' as const, models: [
          { id: 'z-ai/glm-5.4', name: 'GLM-5.4', maxOutput: 131_072 },
          { id: 'other-model', name: 'Other model', maxOutput: 64_000 },
        ] },
      },
    };
    const active = mergeWithBundled(parseCatalog(minimalCatalog({ presets: [preset] })));
    const models = active.presets?.find(p => p.id === preset.id)?.runtimes.pi?.models;
    expect(models?.[0]?.maxOutputTokens).toBe(131_072);
    expect(models?.[1]).toEqual(preset.runtimes.pi.models[1]);
  });
});
