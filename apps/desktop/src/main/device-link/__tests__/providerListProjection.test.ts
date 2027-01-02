import { describe, it, expect, vi } from 'vitest';
import {
  buildUserProvider,
  connectedProvidersForAgent,
  pickRecommendedAgent,
  remoteInvocationModels,
  type CatalogModel,
  type ProviderView,
} from '@cindy/model-providers';
import { MAX_FRAME_BYTES, PROVIDER_METADATA_TRUST_MS } from '@cindy/device-link';
import { countUnreadRuns } from '@cindy/maker-shared/schedule-model';
import type { RemoteScheduleRun } from '@cindy/maker-shared/schedule-types';
import { TEST_XD_GATEWAY_BASE_URL as XD_GATEWAY_BASE_URL } from '../../../test/vitest/clientEndpointsFixture';

vi.mock('electron-store', () => ({ default: class {} }));
vi.mock('electron', () => ({
  app: {
    getAppPath: () => '/tmp/xdt-maker-test/app',
    getPath: () => '/tmp/xdt-maker-test',
    getVersion: () => '0.0.0-test',
  },
  powerSaveBlocker: { start: () => 0, stop: () => {}, isStarted: () => false },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
}));
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { __testing } from '../dispatch.desktop';
import { buildByokProvider } from '../../model-access/byokProvider.js';

const project = (result: unknown) =>
  __testing.projectInvokeResultForTunnel('maker:provider:list', result) as {
    providers: Record<string, unknown>[];
    modelVisibilityOverrides?: Record<string, boolean>;
    providerOrder?: string[];
    providerContinuity?: { stale: boolean; remainingMs: number };
  };
const projectForCurrentController = (result: unknown) =>
  __testing.projectInvokeResultForTunnel('maker:provider:list', result, true) as {
    providers: Record<string, unknown>[];
    modelVisibilityOverrides?: Record<string, boolean>;
  };

it.each([
  { pool: false, old: true, sameAccount: true },
  { pool: true, old: true, sameAccount: true },
  { pool: false, old: false, sameAccount: true },
  { pool: true, old: true, sameAccount: false },
])('keeps a merged connection behind its pool in every remote catalog: %j', ({ pool, old, sameAccount }) => {
  const models = (ids: string[]) => ({ codex: ids.map(id => ({ id, name: id, efforts: [], contextWindow: 1000 })) });
  const projected = __testing.projectInvokeResultForTunnel('maker:provider:list', { providers: [
    { id: 'target', name: 'Target', agents: ['codex'], models: models(['model-a']), remoteInvocationEnabled: pool },
    { id: 'original', name: 'Original', agents: ['codex'], models: models(['model-a', 'model-b']), remoteInvocationEnabled: old,
      subscriptionPoolAlias: true, subscriptionPoolTarget: 'target' },
  ] }, false, [], sameAccount) as { providers: Record<string, unknown>[] };
  const original = projected.providers.find(provider => provider.id === 'original');
  expect(original?.subscriptionPoolAlias).toBe(true);
  expect(original?.subscriptionPoolTarget).toBe(sameAccount ? 'target' : undefined);
});

describe('schedule binding list projection', () => {
  const fields = {
    id: 'heartbeat', name: 'Heartbeat', status: 'paused', targetSessionId: 'task',
    cronExpr: '*/5 * * * *', manual: false, recurring: true, intervalMs: 600_000,
  };
  it('removes execution payload before tunnel serialization, preserving every current binding', () => {
    const full = [
      { ...fields, prompt: 'x'.repeat(5 * 1024 * 1024), script: { code: 'private' } },
      { ...fields, id: 'second', recurring: false },
      { ...fields, id: 'persistent', persistentSession: true },
      { ...fields, id: 'explicit-off', persistentSession: false },
      { ...fields, id: 'user-source', source: 'user' },
      { ...fields, id: 'project-source', source: 'project' },
      { ...fields, id: 'unknown-source', source: 'unexpected' },
      { ...fields, id: 'expired', status: 'expired' },
      { ...fields, id: 'unbound', targetSessionId: undefined },
      { ...fields, id: 'pr', preRunHook: { command: "node gate.mjs 'https://github.com/o/r/pull/9'" } },
    ];
    const projected = __testing.projectInvokeResultForTunnel(
      'maker:schedule:list', full, false, [null, { sessionBindings: true }],
    );
    expect(projected).toEqual([
      fields,
      { ...fields, id: 'second', recurring: false },
      { ...fields, id: 'persistent', persistentSession: true },
      { ...fields, id: 'explicit-off' },
      { ...fields, id: 'user-source', source: 'user' },
      { ...fields, id: 'project-source', source: 'project' },
      { ...fields, id: 'unknown-source' },
      { ...fields, id: 'pr' },
    ]);
    expect(JSON.stringify(projected)).not.toContain('gate.mjs');
    expect(Buffer.byteLength(JSON.stringify(full))).toBeGreaterThan(4 * 1024 * 1024);
    expect(Buffer.byteLength(JSON.stringify(projected))).toBeLessThan(1536);
  });
  it('keeps existing local/mobile/old-controller list responses intact without explicit opt-in', () => {
    const full = [{ ...fields, prompt: 'execution config' }];
    for (const args of [[], [null], [null, { sessionBindings: false }], [null, { summaryOnly: false }]]) {
      expect(__testing.projectInvokeResultForTunnel('maker:schedule:list', full, false, args)).toBe(full);
    }
  });

  it('projects compact directory summaries when `{ summaryOnly: true }` is requested, dropping prompts and hooks', () => {
    const full = [
      {
        ...fields,
        id: 'heavy-pr',
        name: 'PR #14134',
        prompt: 'p'.repeat(5 * 1024 * 1024),
        preRunHook: { command: 'node gate.mjs --secret-token' },
        script: { code: 'console.log("heavy")' },
        notify: { desktop: true, feishu: true },
        model: 'claude-sonnet-4-6',
        providerId: 'xd',
        executionMode: 'agent',
        source: 'user',
        timezone: 'Asia/Shanghai',
        agentKind: 'codex',
        workspaceKind: 'project',
        workingDir: '/repo/cindy',
        silentWhenIdle: true,
        lastFiredAt: 1_700_000_000_000,
        nextFireAt: 1_700_000_300_000,
        updatedAt: 1_700_000_000_000,
      },
      {
        id: 'paused-item',
        name: 'Nightly',
        status: 'paused',
        source: 'project',
        projectConfigId: 'nightly.yaml',
        prompt: 'full prompt body',
      },
    ];
    const projected = __testing.projectInvokeResultForTunnel(
      'maker:schedule:list', full, false, [null, { summaryOnly: true }],
    ) as Array<Record<string, unknown>>;

    expect(projected).toEqual([
      {
        ...fields,
        id: 'heavy-pr',
        name: 'PR #14134',
        executionMode: 'agent',
        source: 'user',
        timezone: 'Asia/Shanghai',
        agentKind: 'codex',
        workspaceKind: 'project',
        workingDir: '/repo/cindy',
        silentWhenIdle: true,
        updatedAt: 1_700_000_000_000,
        lastFiredAt: 1_700_000_000_000,
        nextFireAt: 1_700_000_300_000,
        summaryOnly: true,
      },
      {
        id: 'paused-item',
        name: 'Nightly',
        status: 'paused',
        source: 'project',
        projectConfigId: 'nightly.yaml',
        summaryOnly: true,
      },
    ]);
    const serialized = JSON.stringify(projected);
    expect(serialized).not.toContain('gate.mjs');
    expect(serialized).not.toContain('full prompt body');
    expect(Buffer.byteLength(JSON.stringify(full))).toBeGreaterThan(5 * 1024 * 1024);
    expect(Buffer.byteLength(serialized)).toBeLessThan(1024);
  });
});

describe('controller capability metadata', () => {
  it('distinguishes an absent subscribe field from an explicit empty capability set', () => {
    expect(__testing.optionalControllerCapabilities({})).toBeUndefined();
    expect(__testing.optionalControllerCapabilities({ capabilities: [] })).toEqual([]);
    expect(
      __testing.optionalControllerCapabilities({
        capabilities: ['provider-logo-kinds-v2', 42, 'provider-logo-kinds-v2'],
      }),
    ).toEqual(['provider-logo-kinds-v2']);
  });
});

function xdProviderWithFullRouting() {
  return {
    id: 'xd',
    name: 'XD Gateway',
    connected: true,
    agents: ['claude-code', 'codex'],
    routing: {
      'claude-code': {
        upstream: XD_GATEWAY_BASE_URL,
        authStrategy: 'gateway-key',
        headerDelete: ['anthropic-beta'],
        headerOverride: { 'x-secret': 'leak-me' },
        modelIdRewrite: { stripPrefix: 'codex/' },
        adapter: 'someAdapter',
        supportsFastMode: false,
      },
      codex: {
        upstream: `${XD_GATEWAY_BASE_URL}/v1`,
        authStrategy: 'gateway-key',
      },
    },
    models: {
      'claude-code': [
        {
          id: 'claude-opus-4-8',
          name: 'Opus 4.8',
          contextWindow: 1000000,
          efforts: [],
          defaultEffort: null,
          supportsFastMode: true,
        },
      ],
    },
  };
}


describe('plugin usage sent to another device', () => {
  const windows = [{ label: 'Claude and GPT models · weekly', remainingPercent: 0 }];
  const balances = [{ currency: 'USD', amount: '1.50' }];
  const complete = { updatedAt: 1, windows, balances };
  const shortened = { ...complete, windowsTruncated: true };

  it('leaves out the windows of a shortened report, which older versions would route on', () => {
    const project = (usage: unknown) => __testing.projectInvokeResultForTunnel('maker:get-plugin-engine-usage', usage);
    expect(project(complete)).toEqual(complete);
    expect(project(shortened)).toEqual({ updatedAt: 1, balances });
    expect(project(null)).toBeNull();
  });

  it('does the same for each account of a pool and keeps the other accounts', () => {
    const pool = (usage: unknown) => ({ providerId: 'acp-plugin:agy:agy', accounts: [
      { id: 'a', usage: { plugin: usage } }, { id: 'b', usage: { plugin: complete } }, { id: 'c' },
    ] });
    expect(__testing.projectInvokeResultForTunnel('maker:subscription-accounts', pool(shortened))).toEqual(pool({ updatedAt: 1, balances }));
  });
});

describe('allowed object-form read stamps', () => {
  it.each(['maker:get-capabilities', 'maker:agent:status'] as const)(
    'adds the host first-hop stamp to %s and keeps a shorter upstream budget',
    (channel) => {
      const value = channel === 'maker:agent:status' ? { binaryReady: true } : { availableModels: [] };
      expect(__testing.projectInvokeResultForTunnel(channel, value)).toEqual({
        ...value, providerContinuity: { stale: false, remainingMs: PROVIDER_METADATA_TRUST_MS },
      });
      const shorter = { ...value, providerContinuity: { stale: true, remainingMs: 1000 } };
      expect(__testing.projectInvokeResultForTunnel(channel, shorter)).toEqual(shorter);
    },
  );

  it('keeps array replies and unrelated object channels unchanged', () => {
    const agents = ['claude-code', 'codex'];
    expect(__testing.projectInvokeResultForTunnel('maker:list-available-agents', agents)).toBe(agents);
    const other = { ok: true };
    expect(__testing.projectInvokeResultForTunnel('maker:set-model', other)).toBe(other);
  });
});

describe('projectInvokeResultForTunnel — maker:provider:list 投影', () => {
  it('preserves separate context overrides across tunnel serialization', () => {
    const provider = xdProviderWithFullRouting();
    const model = { ...provider.models['claude-code'][0], contextWindow: 200_000, contextWindowOverride: 1_000_000 };
    provider.models['claude-code'] = [model];
    const result = JSON.parse(JSON.stringify(project({ providers: [provider] })));
    expect(result.providers[0].models['claude-code'][0]).toMatchObject({ contextWindow: 200_000, contextWindowOverride: 1_000_000 });
    expect(remoteInvocationModels(result.providers[0]).models['claude-code']![0].contextWindow).toBe(1_000_000);
  });
  it('preserves the source of equal custom Pi windows for the owner picker', () => {
    const models = [
      { id: 'discovered', contextWindow: 500_000 },
      { id: 'reported', contextWindow: 500_000, contextWindowVerified: true },
      { id: 'configured', contextWindow: 500_000, contextWindowOverride: 500_000 },
    ];
    const provider = { id: 'custom', source: 'user', agents: ['pi'], models: { pi: models } };
    const result = __testing.projectInvokeResultForTunnel('maker:provider:list', { providers: [provider] }, true, [], true);
    const [projected] = JSON.parse(JSON.stringify(result)).providers;
    expect(projected.source).toBe('user');
    expect(projected.models.pi).toEqual(models);
  });

  it('strips desktop-only userModelConfig, discoveredMetadata, and duplicate interface defaults across all tunnel model lists', () => {
    const duplicatedDescription = 'Long upstream description '.repeat(40);
    const interfaceSnapshot = {
      profileId: 'chat-profile',
      providerId: 'openrouter',
      revision: 'v1',
      api: 'openai-completions',
      wireModelId: 'upstream/chat',
      route: { baseUrl: 'https://openrouter.ai/api/v1', wireProtocol: 'openai-chat' },
      defaults: { description: duplicatedDescription, contextWindow: 128_000 },
      compatibility: ['openai-chat'],
      preferred: true,
    };
    const expectedInterface = { ...interfaceSnapshot, defaults: {} };
    const discoveredMetadata = { description: duplicatedDescription, contextWindow: 128_000 };
    const baseModel = {
      id: 'chat',
      name: 'Chat',
      defaultEnabled: true,
      description: duplicatedDescription,
      contextWindow: 128_000,
      contextWindowOverride: 200_000,
      efforts: ['low', 'high'],
      defaultEffort: 'high',
      selectedInterface: interfaceSnapshot,
      availableInterfaces: [interfaceSnapshot],
    };
    const rawModel = {
      ...baseModel,
      discoveredMetadata,
      userModelConfig: { id: 'chat', name: 'Chat', discoveredMetadata },
    };
    const input = {
      providers: [{
        id: 'openrouter',
        name: 'OpenRouter',
        connected: true,
        agents: ['pi'],
        routing: { pi: { wireProtocol: 'openai-chat' } },
        models: { pi: [rawModel, { id: 'hidden', defaultEnabled: false }] },
        byokPluginModels: [{ ...rawModel, id: 'plugin-chat', byokPluginOnly: true }],
        imageModels: [{ ...rawModel, id: 'image-gen' }],
      }],
    };
    const expectedModel = {
      ...baseModel,
      selectedInterface: expectedInterface,
      availableInterfaces: [expectedInterface],
    };

    const controllerProjected = __testing.projectInvokeResultForTunnel(
      'maker:provider:list', input, true, [], true, false,
    ) as { providers: ProviderView[] };
    const shareProjected = __testing.projectInvokeResultForTunnel(
      'maker:provider:list', input, true, [], false, true,
    ) as { providers: ProviderView[] };

    for (const projected of [controllerProjected.providers[0]!, shareProjected.providers[0]!]) {
      expect(projected.models.pi?.[0]).toEqual(expectedModel);
      expect(projected.models.pi?.[0]).not.toHaveProperty('userModelConfig');
      expect(projected.models.pi?.[0]).not.toHaveProperty('discoveredMetadata');
      expect(projected.byokPluginModels?.[0]).toEqual({ ...expectedModel, id: 'plugin-chat' });
      expect(projected.imageModels?.[0]).toEqual({ ...expectedModel, id: 'image-gen' });
      expect(remoteInvocationModels(projected).models.pi?.[0]).toMatchObject({
        id: 'chat',
        name: 'Chat',
        contextWindow: 200_000,
        efforts: ['low', 'high'],
        defaultEffort: 'high',
      });
    }
    expect(rawModel.selectedInterface.defaults).toEqual({ description: duplicatedDescription, contextWindow: 128_000 });
    expect(rawModel.userModelConfig).toBeDefined();
  });

  it('keeps a 450-model custom OpenRouter catalog under MAX_FRAME_BYTES after tunnel projection', () => {
    const catalogProse = (
      'General-purpose chat model for coding, mathematical reasoning, long document analysis, and multilingual input. Supports tool calls and structured outputs. '
    ).repeat(12);
    const modelEntries = Array.from({ length: 450 }, (_, index) => ({
      id: `openrouter/model-${index}`,
      name: `OpenRouter Model ${index}`,
    }));
    const makeConfig = (entry: Pick<CatalogModel, 'id' | 'name'>) => ({
      ...entry,
      defaultEnabled: true,
      discoveredMetadata: {
        description: `${entry.name} — ${catalogProse}`,
        contextWindow: 128_000,
        maxOutputTokens: 8192,
        supportsToolCalls: true,
      },
    });
    const built = buildUserProvider({
      id: 'openrouter',
      name: 'OpenRouter',
      runtimes: {
        pi: {
          baseUrl: 'https://openrouter.ai/api/v1',
          wireProtocol: 'openai-chat',
          models: [makeConfig(modelEntries[0]!), makeConfig(modelEntries.at(-1)!)],
        },
      },
    });
    const [template, expectedLast] = built.models.pi!;
    const models = modelEntries.map((entry) => {
      const config = makeConfig(entry);
      return {
        ...template!,
        ...entry,
        description: config.discoveredMetadata.description,
        discoveredMetadata: config.discoveredMetadata,
        userModelConfig: config,
      };
    });
    expect(models.at(-1)).toStrictEqual(expectedLast);
    const rawPayload = {
      providers: [{ ...built, connected: true, models: { ...built.models, pi: models } }],
    };
    const rawBytes = Buffer.byteLength(JSON.stringify(rawPayload));
    const projected = __testing.projectInvokeResultForTunnel(
      'maker:provider:list', rawPayload, true, [], true, false,
    ) as { providers: ProviderView[] };
    const projectedBytes = Buffer.byteLength(JSON.stringify(projected));

    expect(rawBytes).toBeGreaterThan(MAX_FRAME_BYTES);
    expect(projectedBytes).toBeLessThan(MAX_FRAME_BYTES);
    const offered = connectedProvidersForAgent(projected.providers, 'pi')[0]?.models.pi ?? [];
    expect(offered).toHaveLength(450);
    expect(offered[0]).toMatchObject({ id: 'openrouter/model-0', contextWindow: 128_000 });
    expect(offered[0]).not.toHaveProperty('userModelConfig');
    expect(offered[0]).not.toHaveProperty('discoveredMetadata');
  });
  it('advertises the bounded directory budget and keeps a shorter upstream remainder', () => {
    expect(project({ providers: [] }).providerContinuity)
      .toEqual({ stale: false, remainingMs: PROVIDER_METADATA_TRUST_MS });
    expect(project({ providers: [], providerContinuity: { stale: true, remainingMs: 1000 } }).providerContinuity)
      .toEqual({ stale: true, remainingMs: 1000 });
  });
  it('keeps the source account name for mobile and desktop controllers', () => {
    for (const name of ['Cindy AI · 个人', 'Cindy AI · 心动', 'Cindy AI · Example Studio']) {
      const input = { providers: [{ ...xdProviderWithFullRouting(), name }] };
      expect(project(input).providers[0]?.name).toBe(name);
      expect(projectForCurrentController(input).providers[0]?.name).toBe(name);
    }
  });
  it('applies owner visibility per provider and runtime before transport, preserving enabled model options', () => {
    const models = [
      { id: 'default-on', defaultEnabled: true, supportsFastMode: true },
      { id: 'manual-on', defaultEnabled: false, efforts: ['low', 'high'], contextWindow: 272000 },
      { id: 'manual-off', defaultEnabled: true },
      { id: 'default-off', defaultEnabled: false },
      { id: 'legacy-default' },
    ];
    const providers = ['a', 'b'].map(id => ({ id, agents: ['codex', 'pi'],
      models: { codex: models, pi: models }, imageModels: models, videoModels: models,
      audioModels: models, embeddingModels: models }));
    const input = { providers, providerOrder: ['b', 'a'], modelVisibilityOverrides: {
      'codex:a:manual-on': true, 'codex:a:manual-off': false,
    } };
    const output = project(input);
    const a = output.providers[0];
    const expected = [models[0], models[1], models[4]];
    expect(a.models).toEqual({ codex: expected, pi: [models[0], models[2], models[4]] });
    expect(output.providers[1].models).toEqual({ codex: [models[0], models[2], models[4]], pi: [models[0], models[2], models[4]] });
    for (const field of ['imageModels', 'videoModels', 'audioModels', 'embeddingModels']) expect(a[field]).toEqual(expected);
    expect(output.providerOrder).toEqual(['b', 'a']);
    expect(output.modelVisibilityOverrides).toMatchObject({
      ...input.modelVisibilityOverrides, 'codex:a:default-off': false, 'pi:b:default-on': true,
    });
    expect(input.modelVisibilityOverrides).not.toHaveProperty('codex:a:default-off');
    expect(input.providers[0].models.codex).toHaveLength(5);
    expect(project({ ...input, modelVisibilityOverrides: { 'codex:a:manual-on': false } }).providers[0].models)
      .toEqual({ codex: [models[0], models[2], models[4]], pi: [models[0], models[2], models[4]] });
  });

  it('fits a catalog dominated by hidden models into the unchanged legacy response without truncating enabled rows', () => {
    const enabled = Array.from({ length: 150 }, (_, i) => ({
      id: `enabled-${i}`, defaultEnabled: true, efforts: ['medium', 'high'], supportsFastMode: true,
    }));
    const hidden = Array.from({ length: 900 }, (_, i) => ({
      id: `hidden-${i}`, defaultEnabled: false, description: 'metadata '.repeat(600),
    }));
    const input = { providers: [{ id: 'large', models: { codex: [...enabled, ...hidden] } }] };
    expect(Buffer.byteLength(JSON.stringify(input))).toBeGreaterThan(4 * 1024 * 1024);
    const output = project(input);
    expect(output.providers[0].models).toEqual({ codex: enabled });
    expect(Buffer.byteLength(JSON.stringify(output))).toBeLessThan(64 * 1024);
    expect(output).not.toHaveProperty('format');
    expect(output).not.toHaveProperty('data');
  });

  it('keeps the remote native Codex preference after stripping OAuth execution details', () => {
    const model = {
      id: 'gpt-6-astra', name: 'GPT-6 Astra', contextWindow: 400000,
      efforts: [], defaultEffort: null, nativeApi: 'openai-responses',
    };
    const provider = {
      id: 'openai', name: 'OpenAI', connected: true, agents: ['codex', 'pi'],
      routing: { codex: { authStrategy: 'oauth-passthrough', upstream: 'https://example.invalid' }, pi: {} },
      models: { codex: [model], pi: [{ ...model, piApi: 'openai-responses' }] },
    } as unknown as ProviderView;
    expect(pickRecommendedAgent(provider, model.id, ['codex', 'pi'])).toBe('codex');
    const projected = project({ providers: [provider] }).providers[0] as unknown as ProviderView;
    expect(pickRecommendedAgent(projected, model.id, ['codex', 'pi'])).toBe('codex');
    expect(JSON.stringify(projected)).not.toContain('authStrategy');
    expect(JSON.stringify(projected)).not.toContain('example.invalid');
  });

  it('preserves live availability and native model metadata without exposing execution credentials', () => {
    const provider = {
      ...xdProviderWithFullRouting(),
      connected: false,
      availableMediaModelIds: [],
      models: { pi: [{
        id: 'google/gemini-new', name: 'Gemini New', contextWindow: 1_048_576,
        nativeApi: 'google-generative-ai', piApi: 'google-generative-ai',
        efforts: ['medium'], defaultEffort: 'medium', defaultEnabled: true,
      }] },
    };
    const result = project({ providers: [provider] }).providers[0];
    expect(result).toMatchObject({ connected: false, availableMediaModelIds: [], models: provider.models });
    expect(JSON.stringify(result)).not.toContain('leak-me');
    expect(JSON.stringify(result)).not.toContain(XD_GATEWAY_BASE_URL);
    expect(connectedProvidersForAgent([result] as unknown as ProviderView[], 'claude-code')).toEqual([]);
  });

  it('剥掉全部执行细节字段（安全边界 D3:upstream / 密钥 / endpoint 不出被控端）', () => {
    const { providers } = project({ providers: [xdProviderWithFullRouting()] });
    const cc = (providers[0].routing as Record<string, Record<string, unknown>>)['claude-code'];
    for (const secret of [
      'upstream',
      'authStrategy',
      'headerDelete',
      'headerOverride',
      'modelIdRewrite',
      'adapter',
    ]) {
      expect(cc).not.toHaveProperty(secret);
    }
    expect(cc).toEqual({ wireProtocol: 'anthropic-messages' });
  });

  it('残留的 supportsFastMode 也被剥掉（routing 不再承载 Fast 信息）', () => {
    const { providers } = project({ providers: [xdProviderWithFullRouting()] });
    const routing = providers[0].routing as Record<string, Record<string, unknown>>;
    expect(routing['claude-code']).not.toHaveProperty('supportsFastMode');
    expect(routing.codex).toEqual({ wireProtocol: 'openai-responses' });
  });

  it('只保留 openai-chat 兼容展示标记，仍不泄漏执行细节', () => {
    const provider = xdProviderWithFullRouting() as ReturnType<typeof xdProviderWithFullRouting> & {
      routing: { codex: Record<string, unknown>; 'claude-code': Record<string, unknown> };
    };
    provider.routing.codex.wireProtocol = 'openai-chat';
    const { providers } = project({ providers: [provider] });
    const routing = providers[0].routing as Record<string, Record<string, unknown>>;
    expect(routing.codex).toEqual({ wireProtocol: 'openai-chat' });
    expect(routing.codex).not.toHaveProperty('upstream');
    expect(routing.codex).not.toHaveProperty('authStrategy');
  });

  it('保留 disabled:true 可用性门控，避免禁用 runtime 在控制端重新变成可选', () => {
    const provider = xdProviderWithFullRouting() as ReturnType<typeof xdProviderWithFullRouting> & {
      routing: { codex: Record<string, unknown>; 'claude-code': Record<string, unknown> };
    };
    provider.routing.codex.disabled = true;
    const { providers } = project({ providers: [provider] });
    const routing = providers[0].routing as Record<string, Record<string, unknown>>;

    expect(routing.codex).toEqual({ wireProtocol: 'openai-responses', disabled: true });
    expect(routing['claude-code']).toEqual({ wireProtocol: 'anthropic-messages' });
    expect(connectedProvidersForAgent(providers as unknown as ProviderView[], 'codex')).toEqual([]);
    expect(
      connectedProvidersForAgent(providers as unknown as ProviderView[], 'claude-code'),
    ).toHaveLength(1);
    expect(JSON.stringify(routing)).not.toContain(XD_GATEWAY_BASE_URL);
  });

  it('models[agent] 只投影可执行模型，且不向 Mobile 下发 v5 availability 字段', () => {
    const provider = xdProviderWithFullRouting();
    const sourceModels = provider.models['claude-code'] as Array<
      (typeof provider.models)['claude-code'][number] & {
        availability?: 'available' | 'requires_payment';
        upstreamGuide?: { hint: string };
      }
    >;
    sourceModels.push(
      {
        id: 'claude-sonnet-available',
        name: 'Sonnet Available',
        contextWindow: 200000,
        efforts: [],
        defaultEffort: null,
        supportsFastMode: false,
        availability: 'available',
        upstreamGuide: { hint: 'Local-only' },
      },
      {
        id: 'claude-opus-paid-only',
        name: 'Opus Paid Only',
        contextWindow: 200000,
        efforts: [],
        defaultEffort: null,
        supportsFastMode: false,
        availability: 'requires_payment',
      },
    );

    const { providers } = project({ providers: [provider] });
    const models = providers[0].models as Record<
      string,
      { id: string; supportsFastMode?: boolean; availability?: string }[]
    >;
    expect(models['claude-code'][0]).toMatchObject({
      id: 'claude-opus-4-8',
      supportsFastMode: true,
    });
    expect(models['claude-code'].map((model) => model.id)).toEqual([
      'claude-opus-4-8',
      'claude-sonnet-available',
    ]);
    expect(models['claude-code'].every((model) => model.availability === undefined)).toBe(true);
    expect(models['claude-code'][1]).not.toHaveProperty('upstreamGuide');
  });

  it('不向控制端投影组织供应商里需上游申请的锁定模型', () => {
    const credential = { providerId: 'byok-a', connectionRevision: 1, status: 'ready' as const,
      endpoint: 'https://gateway.example.invalid/v1', apiKey: 'invalid-test-key' };
    const chat = (id: string) => ({ id, name: id, agents: ['pi'] as Array<'pi'>, mode: 'chat' as const,
      currency: 'CNY' as const, contextWindow: 128000, nativeApi: 'openai-completions' as const,
      perAgent: { pi: { wireProtocol: 'openai-completions' as const } } });
    const locked = buildByokProvider({ provider: { id: 'byok-a', name: 'Pool', connectionRevision: 1,
      models: [chat('byok-a/chat'), { ...chat('byok-a/plugin'), agents: [], perAgent: {},
        pluginEngine: { wireProtocol: 'anthropic-messages' } }],
      pluginEngine: { market: 'organization', pluginId: 'c' + 'a'.repeat(24), ghostId: 'droid', name: 'Droid' },
      upstreamGuide: { hint: 'Local-only hint', description: 'Local-only explanation' },
      upstreamAccess: { state: 'requires_application', reason: 'revoked', applyUrl: 'https://apply.example.test/22' } },
    credential });
    const open = buildByokProvider({ provider: { id: 'byok-b', name: 'Open', connectionRevision: 1,
      models: [chat('byok-b/chat')] }, credential: { ...credential, providerId: 'byok-b' } });
    const { providers } = project({ providers: [{ ...locked, connected: true }, {
      ...open,
      connected: true,
      byokPluginModels: [{ id: 'byok-b/plugin', availability: 'available', byokPluginOnly: true, upstreamGuide: { hint: 'Local-only plugin hint' } }],
    }] });
    const models = providers.map((provider) => (provider.models as Record<string, { id: string }[]>).pi);
    expect(models.map((list) => list.map((model) => model.id))).toEqual([[], ['byok-b/chat']]);
    expect(locked.byokPluginModels?.[0]).toHaveProperty('upstreamGuide.hint', 'Local-only hint');
    expect(providers[0].byokPluginModels).toEqual([]);
    expect(providers[1].byokPluginModels).toEqual([{ id: 'byok-b/plugin', availability: 'available' }]);
    expect(JSON.stringify(providers)).not.toContain('apply.example.test');
    expect(JSON.stringify(providers)).not.toContain('applyUrl');
    expect(JSON.stringify(providers)).not.toContain('Local-only');
  });

  it('保留模型显示 override 快照并过滤非布尔值', () => {
    const projected = project({
      providers: [xdProviderWithFullRouting()],
      modelVisibilityOverrides: {
        'claude-code:xd:claude-opus-4-8': false,
        'codex:xd:gpt-5.4': true,
        malformed: 'hidden',
      },
    });

    expect(projected.modelVisibilityOverrides).toEqual({
      'claude-code:xd:claude-opus-4-8': false,
      'codex:xd:gpt-5.4': true,
    });
  });

  it('provider 无 routing → 投影为 undefined（不报错）', () => {
    const { providers } = project({
      providers: [{ id: 'bare', name: 'Bare', connected: true, agents: ['claude-code'] }],
    });
    expect(providers[0].routing).toBeUndefined();
  });

  it('保留 provider 的其它显示字段（id / name / connected / agents 原样透传）', () => {
    const { providers } = project({ providers: [xdProviderWithFullRouting()] });
    expect(providers[0]).toMatchObject({
      id: 'xd',
      name: 'XD Gateway',
      connected: true,
      agents: ['claude-code', 'codex'],
    });
  });

  it('重命名 preset 在剥掉 upstream 前解析非敏感 logoKind', () => {
    const renamed = {
      ...xdProviderWithFullRouting(),
      id: 'my-renamed-kimi-provider',
      name: '团队模型服务',
      routing: {
        'claude-code': {
          upstream: 'https://api.moonshot.cn/v1',
          authStrategy: 'api-key',
          headerOverride: { authorization: 'secret' },
        },
      },
    };
    const { providers } = project({ providers: [renamed] });

    expect(providers[0].logoKind).toBe('moonshot');
    expect(providers[0].routing).toEqual({ 'claude-code': { wireProtocol: 'anthropic-messages' } });
    expect(JSON.stringify(providers[0])).not.toContain('api.moonshot.cn');
    expect(JSON.stringify(providers[0])).not.toContain('secret');
  });

  it('新 logo kind 不发给独立更新的旧版 mobile，避免旧路径表索引 undefined', () => {
    const { providers } = project({
      providers: [
        {
          ...xdProviderWithFullRouting(),
          id: 'my-renamed-vercel-provider',
          routing: {
            codex: { upstream: 'https://ai-gateway.vercel.sh/v1' },
          },
        },
      ],
    });

    expect(providers[0]).not.toHaveProperty('logoKind');
    expect(providers[0].routing).toEqual({ codex: {} });
  });

  it('声明完整 logo 能力的当前控制端收到新 logo kind', () => {
    const { providers } = projectForCurrentController({
      providers: [
        {
          ...xdProviderWithFullRouting(),
          id: 'my-renamed-vercel-provider',
          routing: {
            codex: { upstream: 'https://ai-gateway.vercel.sh/v1' },
          },
        },
      ],
    });

    expect(providers[0].logoKind).toBe('vercel');
    expect(providers[0].routing).toEqual({ codex: {} });
  });

  it('企业专属图标只透传给同账号的当前控制端，且只认企业来源', () => {
    const enterprise = {
      ...xdProviderWithFullRouting(),
      id: 'byok-1b2c3d4e',
      source: 'organization',
      logoKind: 'openai-spectrum',
      routing: { codex: { upstream: 'https://gateway.example.invalid/v1' } },
    };
    const forged = { ...enterprise, id: 'custom-provider', source: 'user' };
    const work = { ...forged, id: 'zhipu-glm-cn', logoKind: 'work' };
    const projectFor = (supportsFullLogoKinds: boolean, sameAccount: boolean) =>
      (__testing.projectInvokeResultForTunnel(
        'maker:provider:list', { providers: [enterprise, forged, work] }, supportsFullLogoKinds, [], sameAccount,
      ) as { providers: Record<string, unknown>[] }).providers;

    const own = projectFor(true, true);
    expect(own[0].logoKind).toBe('openai-spectrum');
    expect(own[1]).not.toHaveProperty('logoKind');
    expect(own[2].logoKind).toBe('work');
    expect(projectFor(true, false)[2].logoKind).toBe('zhipu');
    expect(projectFor(false, true)[2].logoKind).not.toBe('work');
    expect(projectFor(true, false)[0]).not.toHaveProperty('logoKind');
    expect(projectFor(false, true)[0]).not.toHaveProperty('logoKind');
  });

  it('restricts custom artwork to same-account organization suppliers', () => {
    const customIcon = '<svg/>';
    const enterprise = { ...xdProviderWithFullRouting(), id: 'byok-test', source: 'organization', customIcon };
    const forged = { ...enterprise, id: 'user-test', source: 'user' };
    const payload = { providers: [enterprise, forged] };
    expect(__testing.projectInvokeResultForTunnel('maker:provider:list', payload, true, [], true))
      .toMatchObject({ providers: [expect.objectContaining({ customIcon }), expect.not.objectContaining({ customIcon })] });
    expect(__testing.projectInvokeResultForTunnel('maker:provider:list', payload, true, [], false))
      .toMatchObject({ providers: [expect.not.objectContaining({ customIcon }), expect.not.objectContaining({ customIcon })] });
  });

  it('projects a user PNG only to the owner with artwork support', () => {
    const customIcon = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAYAAABXAvmHAAAAH0lEQVR4nO3BAQEAAACCIP+vbkhAAQAAAAAAAAAALwYkMAAB5ewAXAAAAABJRU5ErkJggg==';
    const view = { providers: [{ id: 'glm', source: 'user', customIcon }] };
    const read = (supported: boolean, own: boolean) =>
      (__testing.projectInvokeResultForTunnel('maker:provider:list', view, supported, [], own) as typeof view).providers[0];
    expect(read(true, true).customIcon).toBe(customIcon);
    expect(read(false, true)).not.toHaveProperty('customIcon');
    expect(read(true, false)).not.toHaveProperty('customIcon');
  });

  it('混合品牌 routing 不产生 logoKind,也不透传伪造值', () => {
    const { providers } = project({
      providers: [
        {
          ...xdProviderWithFullRouting(),
          id: 'mixed-provider',
          logoKind: 'xai',
          routing: {
            codex: { upstream: 'https://api.openai.com/v1' },
            'claude-code': { upstream: 'https://api.anthropic.com/v1' },
          },
        },
      ],
    });

    expect(providers[0]).not.toHaveProperty('logoKind');
    expect(providers[0].routing).toEqual({ codex: {}, 'claude-code': {} });
  });

  it('「允许被远程调用」只作标记透传，不裁剪目录(远程控制与手机仍看到全部供应商)', () => {
    const base = xdProviderWithFullRouting();
    const { providers } = project({
      providers: [
        { ...base, id: 'shared', remoteInvocationEnabled: true },
        { ...base, id: 'private', remoteInvocationEnabled: false },
        { ...base, id: 'odd', remoteInvocationEnabled: 'yes' },
        { ...base, id: 'legacy' },
      ],
    });
    expect(providers.map((p) => p.id)).toEqual(['shared', 'private', 'odd', 'legacy']);
    expect(providers.map((p) => p.remoteInvocationEnabled)).toEqual([true, false, undefined, undefined]);
    expect(providers[2]).not.toHaveProperty('remoteInvocationEnabled');
  });

  it('非 maker:provider:list 通道 → 原样返回不改', () => {
    const other = { foo: 'bar', providers: [xdProviderWithFullRouting()] };
    expect(__testing.projectInvokeResultForTunnel('maker:set-model', other)).toBe(other);
  });

  it('result 非 { providers: [] } 形状 → 原样返回', () => {
    const weird = { notProviders: 1 };
    expect(__testing.projectInvokeResultForTunnel('maker:provider:list', weird)).toBe(weird);
  });
});


describe('active runtime summary projection', () => {
  const rows = [true, false].map((isTurnRunning, i) => ({
    sessionId: `session-${i}`, isTurnRunning, agentKind: 'codex', workDir: '/work',
    capabilities: { availableModels: [{ id: 'model', description: 'x'.repeat(120_000) }] },
  }));

  it('omits repeated model catalogs only for an explicit summary request', () => {
    const projected = __testing.projectInvokeResultForTunnel(
      'maker:list-active', rows, false, [{ summary: true }],
    );
    expect(projected).toEqual([
      { sessionId: 'session-0', isTurnRunning: true },
      { sessionId: 'session-1', isTurnRunning: false },
    ]);
    expect(JSON.stringify(projected).length).toBeLessThan(150);
    expect(rows[0].capabilities.availableModels[0].description).toHaveLength(120_000);
  });

  it('keeps only the canonical activity flags needed to clear stale mobile dots', () => {
    const projected = __testing.projectInvokeResultForTunnel(
      'maker:list-active', [{
        ...rows[0], activityPhase: 'running', activityAttention: false, activityCurrentActionSummary: '  正在运行工具  ',
      }, {
        ...rows[1], activityPhase: 'idle', activityAttention: false,
      }], false, [{ summary: true }],
    );
    expect(projected).toEqual([{
      sessionId: 'session-0', isTurnRunning: true,
      activityPhase: 'running', activityAttention: false, activityCurrentActionSummary: '正在运行工具',
    }, {
      sessionId: 'session-1', isTurnRunning: false,
      activityPhase: 'idle', activityAttention: false,
    }]);
  });

  it('preserves the opt-in complete snapshot envelope while projecting its runtime rows', () => {
    const projected = __testing.projectInvokeResultForTunnel(
      'maker:list-active', { format: 'active-sessions-v2', sessions: rows },
      false, [{ summary: true, snapshotVersion: 2 }],
    );
    expect(projected).toEqual({ format: 'active-sessions-v2', sessions: [
      { sessionId: 'session-0', isTurnRunning: true },
      { sessionId: 'session-1', isTurnRunning: false },
    ] });
    expect(__testing.projectInvokeResultForTunnel(
      'maker:list-active', rows, false, [{ summary: true, snapshotVersion: 2 }],
    )).toEqual([
      { sessionId: 'session-0', isTurnRunning: true },
      { sessionId: 'session-1', isTurnRunning: false },
    ]);
  });

  it('preserves Worker source metadata only for requested rows in same-account summaries', () => {
    const workerModelIdentity = { agentKind: 'codex', model: 'gpt-5', effort: 'high', providerId: 'openai', modelGroupRouteName: 'Route' };
    const result = { format: 'active-sessions-v2', sessions: rows.map(row => ({ ...row, workerModelIdentity })) };
    const options = [{ summary: true, snapshotVersion: 2, orcaWorkerModelSessionIds: ['session-0'] }];
    const invoke = (sameAccount: boolean, args: unknown[]) =>
      __testing.projectInvokeResultForTunnel('maker:list-active', result, false, args, sameAccount);
    expect(invoke(true, options)).toEqual({ format: 'active-sessions-v2', sessions: [
      { sessionId: 'session-0', isTurnRunning: true, workerModelIdentity },
      { sessionId: 'session-1', isTurnRunning: false },
    ] });
    for (const [sameAccount, args] of [[false, options], [true, [{ summary: true, snapshotVersion: 2 }]]] as const) {
      expect(invoke(sameAccount, [...args])).toEqual({ format: 'active-sessions-v2', sessions: [
        { sessionId: 'session-0', isTurnRunning: true }, { sessionId: 'session-1', isTurnRunning: false },
      ] });
    }
  });

  it.each([[], [null], [{ summary: false }], [{ summary: 'true' }]])(
    'preserves the complete response for legacy or non-opt-in callers (%j)', (...args) => {
      expect(__testing.projectInvokeResultForTunnel('maker:list-active', rows, false, args))
        .toBe(rows);
    },
  );
});

it('preserves host display order without changing catalog order', () => {
  const result = project({ providers: [{ id: 'a' }, { id: 'b' }], providerOrder: ['b', 'a', 'b', null, 42] });
  expect(result.providerOrder).toEqual(['b', 'a']);
  expect(result.providers.map(p => p.id)).toEqual(['a', 'b']);
  expect(project({ providers: [] }).providerOrder).toBeUndefined();
});

describe('schedule run history tunnel projection', () => {
  it.each(['plugin', 'pr-status'] as const)('uses host recovery instead of inferring it from a %s check', (checkSource) => {
    const runs: RemoteScheduleRun[] = [
      { id: 'gate-failure', scheduleId: 'sched', status: 'failed', firedAt: 1,
        preRunHookResult: { checkSource, decision: 'block' } },
      { id: 'script-pass', scheduleId: 'sched', status: 'skipped', firedAt: 2,
        preRunHookResult: { checkSucceeded: true, decision: 'skip' } },
      { id: 'script-failure', scheduleId: 'sched', status: 'failed', firedAt: 3,
        preRunHookResult: { decision: 'block', stderr: 'script unavailable' } },
      { id: 'gate-pass', scheduleId: 'sched', status: 'skipped', firedAt: 4,
        preRunHookResult: { checkSource, checkSucceeded: true, decision: 'skip' }, resultText: 'No work required' },
    ];
    const projectRuns = (rows: RemoteScheduleRun[]) => __testing.projectInvokeResultForTunnel(
      'maker:schedule:list-runs', rows,
    ) as RemoteScheduleRun[];

    const projected = projectRuns(runs);
    expect(projected[3]).toMatchObject({ resultText: 'No work required', preRunHookResult: { checkSource, decision: 'skip' } });
    expect(projected[1].preRunHookResult).not.toHaveProperty('checkSucceeded');
    expect(projected[3].preRunHookResult).not.toHaveProperty('checkSucceeded');
    expect(runs[3].preRunHookResult?.checkSucceeded).toBe(true);
    expect(countUnreadRuns(projected.slice(0, 2), 5)).toBe(1);
    expect(countUnreadRuns(projected.slice(2), 5)).toBe(1);

    const recovered = projectRuns([{ ...runs[0], failureRecovered: true }, ...runs.slice(1)]);
    expect(recovered[0].failureRecovered).toBe(true);
    expect(countUnreadRuns(recovered, 5)).toBe(1);
  });
});

describe('schedule sidebar index tunnel cap', () => {
  it('coalesces the schedule index channel with other listing reads', () => {
    expect(__testing.canCoalesceRemoteListing({ channel: 'maker:schedule:list-sidebar-index-runs', args: [] })).toBe(true);
    expect(__testing.canCoalesceRemoteListing({ channel: 'local-db:sessions:list', args: [] })).toBe(true);
  });

  it('keeps the newest mapping when the snapshot exceeds the tunnel budget', () => {
    const padding = 'x'.repeat(80_000);
    const runs = Array.from({ length: 80 }, (_, i) => ({
      runId: `run-${i}`,
      scheduleId: `sched-${i}`,
      scheduleName: padding,
      sessionId: `session-${i}`,
      status: 'failed',
      firedAt: i,
    }));
    const result = { runs, extra: true };
    const projected = __testing.projectInvokeResultForTunnel(
      'maker:schedule:list-sidebar-index-runs',
      result,
    ) as { runs: Array<{ runId: string }>; extra: boolean };
    expect(projected.extra).toBe(true);
    expect(projected.runs.length).toBeGreaterThan(0);
    expect(projected.runs.length).toBeLessThan(runs.length);
    expect(projected.runs.at(-1)?.runId).toBe('run-79');
    expect(JSON.stringify(projected).length).toBeLessThanOrEqual(
      __testing.remoteScheduleIndexMaxBytes,
    );
  });

  it('returns the original snapshot when it already fits', () => {
    const result = { runs: [{ runId: 'run-1', status: 'success' }] };
    expect(__testing.projectInvokeResultForTunnel(
      'maker:schedule:list-sidebar-index-runs',
      result,
    )).toBe(result);
  });

  it('returns an empty snapshot when a single run still exceeds the tunnel budget', () => {
    const result = {
      runs: [{
        runId: 'run-fat',
        scheduleName: 'x'.repeat(__testing.remoteScheduleIndexMaxBytes),
        status: 'failed',
      }],
    };
    expect(__testing.projectInvokeResultForTunnel(
      'maker:schedule:list-sidebar-index-runs',
      result,
    )).toEqual({ runs: [] });
  });

  it('applies opt-in compact projection only when requested while keeping full payload for legacy callers', () => {
    const full = {
      runs: [
        {
          runId: 'run-active-failed',
          scheduleId: 'sched-1',
          scheduleName: 'PR Follow-up',
          scheduleStatus: 'active',
          scheduleSource: 'user',
          nextFireAt: 2_000,
          workingDir: '/Users/dev/very/long/repo/path',
          projectConfigId: 'proj-cfg-1',
          sessionId: 'sess-1',
          status: 'failed',
          costAttribution: 'exact',
          firedAt: 1_000,
          finishedAt: 1_050,
          canSwitchPluginEngine: true,
          failureRecovered: false,
          failureKind: 'precheck',
          preRunBlocked: true,
          preRunTransientQuiet: true,
          errorMsg: 'E'.repeat(2_000),
          precheckContext: { script: 'check.mjs', failures: 2, code: 'HTTP 404' },
          prCheckDiagnosis: { kind: 'dns', host: 'api.github.com', device: 'Mac', failures: 2, retryAt: 3_000 },
          missingPlugin: { ghostId: 'cindy-github', name: 'GitHub' },
        },
        {
          runId: 'run-recovered',
          scheduleId: 'sched-1',
          scheduleName: 'PR Follow-up',
          scheduleStatus: 'paused',
          nextFireAt: 2_500,
          workingDir: '/Users/dev/very/long/repo/path',
          sessionId: 'sess-2',
          status: 'failed',
          firedAt: 900,
          finishedAt: 950,
          failureRecovered: true,
          failureKind: 'execution',
          errorMsg: 'stale recovered error'.repeat(100),
          precheckContext: { script: 'stale.mjs', failures: 3 },
          prCheckDiagnosis: { kind: 'timeout', device: 'Mac', failures: 1, retryAt: 2_000 },
        },
        {
          runId: 'run-interrupted',
          scheduleId: 'sched-2',
          scheduleName: 'Hourly',
          scheduleStatus: 'active',
          sessionId: 'sess-3',
          status: 'interrupted',
          firedAt: 1_100,
          finishedAt: 1_110,
          failureRecovered: false,
          failureKind: 'execution',
          errorMsg: 'app restarted',
        },
      ],
      inflightRunIds: ['run-live'],
      inflightPolicies: [{ runId: 'run-live', sessionId: 'sess-live', silenced: false }],
    };

    for (const legacyArgs of [[], [null], [{ compact: false }]]) {
      expect(__testing.projectInvokeResultForTunnel('maker:schedule:list-sidebar-index-runs', full, false, legacyArgs))
        .toBe(full);
    }

    const compact = __testing.projectInvokeResultForTunnel(
      'maker:schedule:list-sidebar-index-runs',
      full,
      false,
      [{ compact: true }],
    ) as {
      runs: Array<Record<string, unknown>>;
      inflightRunIds: string[];
      inflightPolicies: unknown[];
    };

    expect(compact.inflightRunIds).toEqual([]);
    expect(compact.inflightPolicies).toEqual(full.inflightPolicies);
    expect(compact.runs[0]).toEqual({
      runId: 'run-active-failed',
      scheduleId: 'sched-1',
      scheduleName: 'PR Follow-up',
      scheduleStatus: 'active',
      nextFireAt: 2_000,
      sessionId: 'sess-1',
      status: 'failed',
      firedAt: 1_000,
      finishedAt: 1_050,
      failureKind: 'precheck',
      preRunBlocked: true,
      preRunTransientQuiet: true,
      errorMsg: 'E'.repeat(512),
      precheckContext: { script: 'check.mjs', failures: 2, code: 'HTTP 404' },
      prCheckDiagnosis: { kind: 'dns', host: 'api.github.com', device: 'Mac', failures: 2, retryAt: 3_000 },
      missingPlugin: { ghostId: 'cindy-github', name: 'GitHub' },
    });
    expect(compact.runs[1]).toEqual({
      runId: 'run-recovered',
      scheduleId: 'sched-1',
      scheduleName: 'PR Follow-up',
      scheduleStatus: 'paused',
      sessionId: 'sess-2',
      status: 'failed',
      firedAt: 900,
      failureRecovered: true,
    });
    expect(compact.runs[2]).toEqual({
      runId: 'run-interrupted',
      scheduleId: 'sched-2',
      scheduleName: 'Hourly',
      scheduleStatus: 'active',
      sessionId: 'sess-3',
      status: 'interrupted',
      firedAt: 1_100,
      finishedAt: 1_110,
      failureKind: 'execution',
    });
  });
});
