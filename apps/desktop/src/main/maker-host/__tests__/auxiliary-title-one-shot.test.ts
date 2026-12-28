import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  models: [] as string[],
  ownerScope: 'local:owner-a:1',
  requestText: vi.fn(),
  oneShot: vi.fn(),
  chainSource: 'auto' as 'auto' | 'custom' | 'env',
  sessionBoundaryPending: false,
  oneShotRouteDisabled: false,
}));

vi.mock('../../logger.js', () => ({
  createLogger: () => ({ warn: vi.fn(), debug: vi.fn(), info: vi.fn(), error: vi.fn() }),
}));

vi.mock('../index.js', () => ({
  getMaker: () => ({ oneShot: h.oneShot }),
}));

vi.mock('../model-route-guard-live.js', () => ({
  isAgentOneShotRouteDisabled: vi.fn(async () => h.oneShotRouteDisabled),
}));

vi.mock('../model-disable-store.js', () => ({
  readModelDisableOverrides: () => ({ disabledModels: {}, disabledProviders: {} }),
}));

vi.mock('../../appSessionState.js', () => ({
  getDataOwnerLifetime: () => 0,
  activeOwnerScopeKey: () => h.ownerScope,
  isAppSessionBoundaryPending: () => h.sessionBoundaryPending,
}));

vi.mock('../../utility-model/resolveAuxiliaryModelChain.js', () => ({
  getEffectiveAuxiliaryModelChain: () => ({ source: h.chainSource, refs: [] }),
  getEffectiveAuxiliaryModelChainSnapshot: () => JSON.stringify({ source: h.chainSource, refs: [] }),
}));

import {
  generateTitleWithAuxiliaryModel,
  generateTitleWithAuxiliaryModelResult,
  requestAuxiliaryText,
} from '../auxiliary-title-one-shot.js';
import { createAuxiliaryTitleOneShotCore } from '../auxiliaryTitleOneShotCore.js';
import { createAuxiliaryModelHealthTracker } from '../../utility-model/auxiliaryModelHealth.js';
import type { AuxiliaryChainOutcome } from '../../utility-model/auxiliaryChainOutcomeSink.js';
import { createOneShotCandidates } from '../../utility-model/oneShotCandidatesCore.js';
import type { Catalog } from '@cindy/model-providers';
import type { Maker } from '@cindy/maker-core';

const REQUEST = {
  sessionId: 'task-1',
  agentKind: 'pi' as const,
  prompt: '给这项工作起名',
};

const CODEX_REQUEST = {
  ...REQUEST,
  agentKind: 'codex' as const,
};

function runtimeDeps() {
  return {
    readModels: () => h.models,
    readOwnerScope: () => h.ownerScope,
    requestText: h.requestText,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  h.models = [];
  h.ownerScope = 'local:owner-a:1';
  h.chainSource = 'auto';
  h.sessionBoundaryPending = false;
  h.oneShotRouteDisabled = false;
  h.oneShot.mockResolvedValue('会话 Agent 命名');
  h.requestText.mockImplementation(async (_prompt: string, options: Record<string, unknown>) => {
    const allowed = await (options.beforeDispatch as () => Promise<boolean>)();
    return allowed
      ? {
          ok: true,
          text: '通用任务命名',
          providerId: 'xd',
          model: 'gpt-5.4-mini',
          transport: 'litellm-chat-completions',
        }
      : { ok: false, reason: 'all_candidates_failed', attempts: [] };
  });
});

describe('auxiliary task-title routing', () => {
  it.each([
    ['研究Deepseek Harness对比Cindy', '研究Deepseek Harness对比Cindy'],
    ['😀'.repeat(40), '😀'.repeat(40)],
    ['😀'.repeat(41), '😀'.repeat(40)],
    ['字'.repeat(41), '字'.repeat(40)],
  ])('保留正常标题并按 40 个 Unicode 字符截断: %s', async (text, expected) => {
    h.requestText.mockResolvedValue({ ok: true, text });
    await expect(generateTitleWithAuxiliaryModel(REQUEST, {}, runtimeDeps())).resolves.toBe(expected);
    expect(h.requestText).toHaveBeenLastCalledWith(REQUEST.prompt, expect.objectContaining({ source: 'title', automaticTitle: true }));
    await expect(generateTitleWithAuxiliaryModelResult(REQUEST, {}, runtimeDeps())).resolves.toEqual({
      status: 'ok', title: expected,
    });
    expect(h.requestText).toHaveBeenLastCalledWith(REQUEST.prompt, expect.objectContaining({ source: 'title', automaticTitle: false }));
  });

  it('uses the shared utility chain in automatic mode', async () => {
    await expect(generateTitleWithAuxiliaryModel(REQUEST, {}, runtimeDeps())).resolves.toBe(
      '通用任务命名',
    );

    expect(h.requestText).toHaveBeenCalledWith(
      REQUEST.prompt,
      expect.objectContaining({
        maxTokens: 160,
        disableReasoning: true,
        reasoningEffort: 'minimal',
        responseInstructions: expect.stringContaining('Output only the short conversation title'),
      }),
    );
  });

  it('falls back to the same session agent when the automatic chain is exhausted', async () => {
    h.requestText.mockResolvedValue({
      ok: false,
      reason: 'all_candidates_failed',
      attempts: [],
    });

    await expect(generateTitleWithAuxiliaryModel(CODEX_REQUEST, {}, runtimeDeps())).resolves.toBe(
      '会话 Agent 命名',
    );
    expect(h.oneShot).toHaveBeenCalledWith(
      'codex',
      CODEX_REQUEST.prompt,
      expect.objectContaining({
        maxTokens: 160,
        responseInstructions: expect.stringContaining('Output only the short conversation title'),
      }),
    );
  });

  it('never falls back to another engine for a plugin-engine task', async () => {
    h.requestText.mockResolvedValue({ ok: false, reason: 'all_candidates_failed', attempts: [] });
    await expect(generateTitleWithAuxiliaryModel({ ...REQUEST, agentKind: null }, {}, runtimeDeps())).resolves.toBeNull();
    expect(h.oneShot).not.toHaveBeenCalled();
    h.requestText.mockResolvedValue({ ok: true, text: '插件引擎任务命名' });
    await expect(generateTitleWithAuxiliaryModel({ ...REQUEST, agentKind: null }, {}, runtimeDeps())).resolves.toBe('插件引擎任务命名');
  });

  it('lets a latency-bound caller skip the session-agent fallback, while the default keeps it', async () => {
    h.requestText.mockResolvedValue({ ok: false, reason: 'all_candidates_failed', attempts: [] });
    const request = {
      agentKind: 'codex' as const, prompt: 'p', maxTokens: 400, timeoutMs: 4000, responseInstructions: 'r',
    };

    await expect(requestAuxiliaryText({ ...request, sessionAgentFallback: false }, runtimeDeps())).resolves.toEqual({
      ok: false, reason: 'all_candidates_failed',
    });
    expect(h.oneShot).not.toHaveBeenCalled();

    await expect(requestAuxiliaryText(request, runtimeDeps())).resolves.toEqual({ ok: true, text: '会话 Agent 命名' });
    expect(h.oneShot).toHaveBeenCalledOnce();
  });

  it('rechecks the disabled route while the session-agent fallback is starting', async () => {
    h.requestText.mockResolvedValue({
      ok: false,
      reason: 'all_candidates_failed',
      attempts: [],
    });
    h.oneShot.mockImplementation(async (_agentKind, _prompt, options) => {
      h.oneShotRouteDisabled = true;
      const allowed = await (options.beforeDispatch as () => Promise<boolean>)();
      if (!allowed) throw new Error('disabled during startup');
      return '不应采用';
    });

    await expect(generateTitleWithAuxiliaryModel(CODEX_REQUEST, {}, runtimeDeps())).resolves.toBeNull();
  });

  it('keeps an explicit custom chain fail-closed when it is exhausted', async () => {
    h.chainSource = 'custom';
    h.requestText.mockResolvedValue({
      ok: false,
      reason: 'all_candidates_failed',
      attempts: [],
    });

    await expect(generateTitleWithAuxiliaryModel(CODEX_REQUEST, {}, runtimeDeps())).resolves.toBeNull();
    expect(h.oneShot).not.toHaveBeenCalled();
  });

  it('cancels dispatch when the selected setting changes during credential work', async () => {
    h.models = ['codex-gpt-5.4-mini'];
    h.requestText.mockImplementation(async (_prompt: string, options: Record<string, unknown>) => {
      h.models = [];
      const allowed = await (options.beforeDispatch as () => Promise<boolean>)();
      return allowed
        ? {
            ok: true,
            text: '不应采用',
            providerId: 'xd',
            model: 'gpt-5.4-mini',
            transport: 'litellm-chat-completions',
          }
        : { ok: false, reason: 'all_candidates_failed', attempts: [] };
    });

    await expect(generateTitleWithAuxiliaryModel(REQUEST, {}, runtimeDeps())).resolves.toBeNull();
  });

  it('cancels dispatch when the owner scope changes even if the model list is unchanged', async () => {
    h.models = ['codex-gpt-5.4-mini'];
    h.requestText.mockImplementation(async (_prompt: string, options: Record<string, unknown>) => {
      h.ownerScope = 'cloud:owner-b:2';
      const allowed = await (options.beforeDispatch as () => Promise<boolean>)();
      return allowed
        ? {
            ok: true,
            text: '不应采用',
            providerId: 'xd',
            model: 'gpt-5.4-mini',
            transport: 'litellm-chat-completions',
          }
        : { ok: false, reason: 'all_candidates_failed', attempts: [] };
    });

    await expect(generateTitleWithAuxiliaryModel(REQUEST, {}, runtimeDeps())).resolves.toBeNull();
  });

  it('rechecks the owner scope after an async model read', async () => {
    h.models = ['codex-gpt-5.4-mini'];
    let readCount = 0;
    const readModels = vi.fn(async () => {
      readCount += 1;
      if (readCount === 2) h.ownerScope = 'cloud:owner-b:2';
      return h.models;
    });
    h.requestText.mockImplementation(async (_prompt: string, options: Record<string, unknown>) => {
      const allowed = await (options.beforeDispatch as () => Promise<boolean>)();
      return allowed
        ? {
            ok: true,
            text: '不应采用',
            providerId: 'xd',
            model: 'gpt-5.4-mini',
            transport: 'litellm-chat-completions',
          }
        : { ok: false, reason: 'all_candidates_failed', attempts: [] };
    });

    await expect(generateTitleWithAuxiliaryModel(REQUEST, {}, {
      ...runtimeDeps(),
      readModels,
    })).resolves.toBeNull();
  });

  it('fails closed while the app session boundary is pending', async () => {
    h.models = ['codex-gpt-5.4-mini'];
    h.requestText.mockImplementation(async (_prompt: string, options: Record<string, unknown>) => {
      h.sessionBoundaryPending = true;
      const allowed = await (options.beforeDispatch as () => Promise<boolean>)();
      return allowed
        ? {
            ok: true,
            text: '不应采用',
            providerId: 'xd',
            model: 'gpt-5.4-mini',
            transport: 'litellm-chat-completions',
          }
        : { ok: false, reason: 'all_candidates_failed', attempts: [] };
    });

    await expect(generateTitleWithAuxiliaryModel(REQUEST, {}, runtimeDeps())).resolves.toBeNull();
    expect(h.oneShot).not.toHaveBeenCalled();
  });

  describe('title output validation fallback across auxiliary candidates', () => {
    function buildTwoCandidateHarness(responses: Array<string | { status: number }>) {
      const calls: string[] = [];
      const outcomes: AuxiliaryChainOutcome[] = [];
      const catalog: Catalog = {
        providers: [
          {
            id: 'aux-a',
            name: 'Aux A',
            source: 'user',
            agents: ['codex'],
            auth: { kind: 'api-key' },
            routing: {
              codex: {
                upstream: 'https://aux-a.example/v1',
                wireProtocol: 'openai-chat',
                authStrategy: 'api-key-header',
              },
            },
            models: { codex: [{ id: 'model-a', name: 'Model A', defaultEnabled: true }] },
          },
          {
            id: 'aux-b',
            name: 'Aux B',
            source: 'user',
            agents: ['codex'],
            auth: { kind: 'api-key' },
            routing: {
              codex: {
                upstream: 'https://aux-b.example/v1',
                wireProtocol: 'openai-chat',
                authStrategy: 'api-key-header',
              },
            },
            models: { codex: [{ id: 'model-b', name: 'Model B', defaultEnabled: true }] },
          },
        ],
      } as unknown as Catalog;
      const refs = ['cat:aux-a:codex:model-a', 'cat:aux-b:codex:model-b'];
      const tracker = createAuxiliaryModelHealthTracker({
        evaluate: () => refs.map((ref) => ({ ref, label: ref, issue: null })),
        notify: () => {},
        now: () => 1_700_000_000_000,
        ownerKey: () => h.ownerScope,
      });
      const undiciFetch = vi.fn(async (url: unknown) => {
        const index = calls.length;
        calls.push(String(url));
        const spec = responses[index] ?? '';
        if (typeof spec !== 'string') {
          return new Response('upstream error', { status: spec.status });
        }
        return new Response(
          JSON.stringify({ choices: [{ message: { content: spec } }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      });
      const oneShot = createOneShotCandidates({
        getCatalog: () => catalog,
        readLegacySubscriptionBelowReserve: async () => undefined,
        readClaudeApiKey: () => null,
        getChatgptBridgeAuth: async () => { throw new Error('unused'); },
        getChatgptBridgeAuthForDispatch: async () => { throw new Error('unused'); },
        getGrokAccessToken: async () => { throw new Error('unused'); },
        getGrokOAuthCredentialGeneration: () => 0,
        readCachedGenericOAuthAccessToken: () => null,
        readGenericOAuthAccessToken: async () => null,
        getGenericOAuthLoginGeneration: () => 0,
        undiciFetch: undiciFetch as never,
        claudeUpstreamEndpoint: () => '',
        reportCindyGatewayKeyRejected: () => {},
        readCustomProviderKey: (providerId) => `${providerId}-key`,
        ensureManagedOllamaReadyForSession: async () => {},
        getUtilityModelChainProfiles: () => [],
        getEffectiveAuxiliaryModelChain: () => ({ source: 'custom', refs }),
        reportAuxiliaryChainOutcome: (outcome) => {
          outcomes.push(outcome);
          tracker.reportChainOutcome(outcome);
        },
      });
      const maker = { oneShot: vi.fn(async () => '') } as unknown as Maker;
      const core = createAuxiliaryTitleOneShotCore({
        readModels: () => refs,
        readOwnerScope: () => h.ownerScope,
        getEffectiveAuxiliaryModelChain: () => ({ source: 'custom' }),
        getEffectiveAuxiliaryModelChainSnapshot: () => JSON.stringify({ source: 'custom', refs }),
        agentSupportsOneShot: () => false,
        isAgentOneShotRouteDisabled: async () => false,
        getMaker: () => maker,
        requestText: (prompt, opts) => oneShot.requestUtilityText(maker, prompt, opts),
      });
      return { calls, core, outcomes, tracker };
    }

    it('falls back to the next auxiliary model when the first returns an invalid title', async () => {
      const { calls, core } = buildTwoCandidateHarness(['# 标题', '修复登录超时']);

      await expect(core.generateTitleWithAuxiliaryModel(REQUEST)).resolves.toBe('修复登录超时');
      expect(calls).toEqual([
        'https://aux-a.example/v1/chat/completions',
        'https://aux-b.example/v1/chat/completions',
      ]);
    });

    it('falls back for explicit title regeneration as well', async () => {
      const { calls, core } = buildTwoCandidateHarness(['Assistant: 无效标题', '排查部署超时']);

      await expect(core.generateTitleWithAuxiliaryModelResult(REQUEST)).resolves.toEqual({
        status: 'ok',
        title: '排查部署超时',
      });
      expect(calls).toEqual([
        'https://aux-a.example/v1/chat/completions',
        'https://aux-b.example/v1/chat/completions',
      ]);
    });

    it('returns failure after trying all candidates when every title output is invalid', async () => {
      const { calls, core } = buildTwoCandidateHarness(['# 标题', '第一行\n第二行']);

      await expect(core.generateTitleWithAuxiliaryModelResult(REQUEST)).resolves.toEqual({
        status: 'failed',
      });
      expect(calls).toEqual([
        'https://aux-a.example/v1/chat/completions',
        'https://aux-b.example/v1/chat/completions',
      ]);
    });

    it('leaves non-title requestAuxiliaryText callers without validateResponse unchanged', async () => {
      const { calls, core } = buildTwoCandidateHarness(['# 标题', '备用文本']);

      await expect(core.requestAuxiliaryText({
        source: 'worker-label',
        agentKind: 'pi',
        prompt: '生成标签',
        maxTokens: 64,
        timeoutMs: 4000,
        responseInstructions: '输出标签',
      })).resolves.toEqual({ ok: true, text: '# 标题' });
      expect(calls).toEqual(['https://aux-a.example/v1/chat/completions']);
    });

    it('keeps auxiliary model health ok after 3 consecutive runs where all candidates return invalid titles', async () => {
      const { calls, core, outcomes, tracker } = buildTwoCandidateHarness([
        '# 标题', '第一行\n第二行',
        '# 标题', '第一行\n第二行',
        '# 标题', '第一行\n第二行',
      ]);

      for (let i = 0; i < 3; i += 1) {
        await expect(core.generateTitleWithAuxiliaryModelResult(REQUEST)).resolves.toEqual({
          status: 'failed',
        });
      }
      expect(calls).toHaveLength(6);
      expect(outcomes).toEqual([]);
      expect(tracker.get()).toEqual({ status: 'ok' });
    });

    it('still reports chain failure to auxiliary model health when a candidate fails with an HTTP error', async () => {
      const { core, outcomes, tracker } = buildTwoCandidateHarness([
        '# 标题', { status: 500 },
        '# 标题', { status: 500 },
        '# 标题', { status: 500 },
      ]);

      for (let i = 0; i < 3; i += 1) {
        await expect(core.generateTitleWithAuxiliaryModelResult(REQUEST)).resolves.toEqual({
          status: 'failed',
        });
      }
      expect(outcomes).toEqual(['failed', 'failed', 'failed']);
      expect(tracker.get()).toMatchObject({ status: 'unavailable', kind: 'runtime' });
    });
  });
});
