import { describe, it, expect, afterEach, vi } from 'vitest';
import { channel } from 'node:diagnostics_channel';
import { app, safeStorage } from 'electron';
import * as vertexAdapter from '@earendil-works/pi-ai/api/google-vertex';
import * as bedrockAdapter from '@earendil-works/pi-ai/api/bedrock-converse-stream';

vi.mock('@earendil-works/pi-ai/api/google-vertex', async importOriginal => ({
  ...await importOriginal<typeof import('@earendil-works/pi-ai/api/google-vertex')>(),
}));
vi.mock('@earendil-works/pi-ai/api/bedrock-converse-stream', async importOriginal => ({
  ...await importOriginal<typeof import('@earendil-works/pi-ai/api/bedrock-converse-stream')>(),
}));

const probeLog = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), trace: vi.fn(), error: vi.fn() }));
const usageLog = vi.hoisted(() => ({
  record: vi.fn<(tokens: unknown, route: unknown) => Promise<void>>(async () => {}),
}));
vi.mock('../../usage/auxiliaryUsage.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../usage/auxiliaryUsage.js')>();
  const create = (attribution: Record<string, unknown> = {}) =>
    Object.assign(
      async (tokens: unknown, route: Record<string, unknown> = {}) =>
        usageLog.record(tokens, { ...attribution, ...route }),
      { close: () => {} },
    );
  return {
    ...actual,
    createAuxiliaryUsageRecorder: create,
    withAuxiliaryUsage: async (
      attribution: Record<string, unknown>,
      run: (record: ReturnType<typeof create>) => Promise<unknown>,
    ) => run(create(attribution)),
  };
});
vi.mock('../logger-adapter', () => ({
  createMakerLogger: () => ({ ...probeLog, child: () => probeLog }),
  desktopMakerLogger: { ...probeLog, child: () => probeLog },
}));

import { BUNDLED_CATALOG, buildUserProvider, PROVIDER_MODEL_CATALOG, providerPresetOAuth } from '@cindy/model-providers';

import { classifyProviderError } from '../../../shared/providerErrors.js';
import {
  captureOpenAiGroupApiResponse,
  captureOpenAiGroupDirectRecovery,
  isOpenAiGroupAccountUnavailable,
  localOpenAiKeyChecks,
  openAiGroupAccountResult,
  selectOpenAiGroupProbe,
  setOpenAiGroupAccountChangedListener,
  testOpenAiGroupApiAccount,
} from '../../provider-group/localOpenAiAccounts.js';
import { setCustomProviderKeyReader, setProviderOAuthTokenReader } from '../provider-route.js';
import {
  buildProbeRequest,
  runProviderProbe,
  resolveSavedProbeSpec,
  setDiagnosticsKeyReader,
  setDiagnosticsOAuthTokenReader,
  testProviderConnection,
} from '../provider-diagnostics.js';
import { probeProviderProtocols } from '../provider-protocol-probe.js';
import { fetchProviderModels } from '../provider-model-fetch.js';
import { setCustomProviders } from '../active-catalog.js';
import {
  __resetModelVisibilityMirrorForTest,
  clearModelVisibilityMirror,
  setModelVisibilityMirror,
} from '../model-visibility-mirror.js';

afterEach(() => {
  setCustomProviders([]);
  setDiagnosticsKeyReader(() => null);
  __resetModelVisibilityMirrorForTest();
  probeLog.warn.mockClear();
  usageLog.record.mockClear();
  setDiagnosticsOAuthTokenReader(() => null);
});

describe('classifyProviderError', () => {
  it.each([
    { code: 'credit_balance_exhausted' },
    { code: 'organization_spend_limit_exceeded' },
    { code: 'project_spend_limit_exceeded' },
    { code: 'organization_usage_limit_exceeded' },
    { code: 'insufficient_quota' },
    { type: 'insufficient_quota' },
    { type: 'budget_exceeded', code: '429', budget: { scope: 'user' } },
    { type: 'budget_exceeded', code: '429' },
    { type: 'insufficient_balance_error', code: '429' },
  ])('classifies HTTP 429 billing evidence $code$type', (error) => {
    expect(classifyProviderError({ status: 429, bodyText: JSON.stringify({ error }) }))
      .toMatchObject({ code: 'QUOTA_EXCEEDED', retryable: false });
  });

  it('keeps a 429 with budget wording but a rate-limit type retryable', () => {
    expect(classifyProviderError({
      status: 429,
      bodyText: JSON.stringify({ error: { type: 'rate_limit_error', code: 'rate_limit_exceeded', message: 'budget_exceeded' } }),
    })).toMatchObject({ code: 'RATE_LIMITED', retryable: true });
  });

  it('preserves a structured rate-limit code ahead of a compatibility type', () => {
    expect(classifyProviderError({
      status: 429,
      bodyText: JSON.stringify({ error: { code: 'rate_limit_exceeded', type: 'insufficient_quota' } }),
    })).toMatchObject({ code: 'RATE_LIMITED', retryable: true });
  });

  it('按 status 归类明确错误', () => {
    expect(classifyProviderError({ status: 401 }).code).toBe('AUTH_INVALID');
    expect(classifyProviderError({ status: 402 }).code).toBe('QUOTA_EXCEEDED');
    expect(classifyProviderError({ status: 403 }).code).toBe('AUTH_FORBIDDEN');
    expect(classifyProviderError({ status: 429 })).toMatchObject({
      code: 'RATE_LIMITED',
      retryable: true,
    });
    expect(classifyProviderError({ status: 529 })).toMatchObject({
      code: 'RATE_LIMITED',
      retryable: true,
    });
    expect(classifyProviderError({ status: 503 })).toMatchObject({
      code: 'UPSTREAM_ERROR',
      retryable: true,
    });
  });

  it('404：模型措辞 → MODEL_NOT_FOUND，否则 ENDPOINT_NOT_FOUND', () => {
    expect(
      classifyProviderError({
        status: 404,
        bodyText: '{"error":{"message":"model: glm-x not found"}}',
      }).code,
    ).toBe('MODEL_NOT_FOUND');
    expect(classifyProviderError({ status: 404, bodyText: 'no route' }).code).toBe(
      'ENDPOINT_NOT_FOUND',
    );
  });

  it('400 按错误体 pattern 分流', () => {
    expect(
      classifyProviderError({
        status: 400,
        bodyText: 'The model `x` does not exist or you do not have access',
      }).code,
    ).toBe('MODEL_NOT_FOUND');
    expect(
      classifyProviderError({ status: 400, bodyText: 'prompt is too long: 250000 tokens' }).code,
    ).toBe('CONTEXT_TOO_LONG');
    expect(classifyProviderError({ status: 400, bodyText: 'insufficient_quota' }).code).toBe(
      'QUOTA_EXCEEDED',
    );
    expect(
      classifyProviderError({ status: 400, bodyText: 'Extra inputs are not permitted' }).code,
    ).toBe('WIRE_INCOMPATIBLE');
    expect(classifyProviderError({ status: 400, bodyText: 'something odd' }).code).toBe('UNKNOWN');
  });

  it.each([400, 422])('%i recognizes context overflow without requiring a structured code', (status) => {
    const message = 'Your input exceeds the context window of this model.';
    for (const bodyText of [message, JSON.stringify({ error: { message } })]) {
      expect(classifyProviderError({ status, bodyText })).toMatchObject({
        code: 'CONTEXT_TOO_LONG', retryable: false,
      });
    }
  });

  it.each([400, 422])('%i recognizes explicit Unknown name payload rejections', (status) => {
    const message = 'Invalid JSON payload received. Unknown name "anthropic_version": Cannot find field. '
      + 'Unknown name "messages": Cannot find field. Unknown name "max_tokens": Cannot find field.';
    for (const bodyText of [message, JSON.stringify({ error: { message } })]) {
      expect(classifyProviderError({ status, bodyText })).toMatchObject({
        code: 'WIRE_INCOMPATIBLE', retryable: false,
      });
    }
  });

  it.each([400, 422])('%i ignores rejected field names when matching model errors', (status) => {
    for (const fields of [['model', 'messages'], ['anthropic_version', 'model', 'messages']]) {
      const message = 'Invalid JSON payload received. '
        + fields.map((field) => `Unknown name "${field}": Cannot find field.`).join(' ');
      for (const bodyText of [message, JSON.stringify({ error: { message } })]) {
        expect(classifyProviderError({ status, bodyText })).toMatchObject({
          code: 'WIRE_INCOMPATIBLE', retryable: false,
        });
      }
    }
  });

  it.each([
    [400, 'Invalid JSON payload received: malformed JSON', 'UNKNOWN'],
    [422, 'Invalid JSON payload received. Unknown name', 'UNKNOWN'],
    [400, 'Unknown name "customer"', 'UNKNOWN'],
    [401, 'Invalid JSON payload received. Unknown name "messages"', 'AUTH_INVALID'],
    [400, 'Invalid API key. Invalid JSON payload received. Unknown name "messages"', 'AUTH_INVALID'],
    [400, 'Invalid model name. Invalid JSON payload received. Unknown name "messages"', 'MODEL_NOT_FOUND'],
    [400, 'insufficient_quota. Invalid JSON payload received. Unknown name "messages"', 'QUOTA_EXCEEDED'],
    [400, 'prompt is too long. Invalid JSON payload received. Unknown name "messages"', 'CONTEXT_TOO_LONG'],
    [500, 'Invalid JSON payload received. Unknown name "messages"', 'UPSTREAM_ERROR'],
  ] as const)('preserves classification for %i / %s', (status, bodyText, code) => {
    expect(classifyProviderError({ status, bodyText }).code).toBe(code);
  });

  it.each([
    'Invalid Responses API request: input - Invalid input',
    'Rate limit exceeded: too many tokens per minute',
    'Maximum output tokens reached: too many tokens',
    'Tool argument validation failed: input length exceeds 1000 characters',
  ])('does not classify unrelated input/token errors as context overflow: %s', (bodyText) => {
    expect(classifyProviderError({ status: 400, bodyText }).code).not.toBe('CONTEXT_TOO_LONG');
  });

  it('403 命中鉴权措辞归 AUTH_INVALID（部分网关 key 无效报 403）', () => {
    expect(classifyProviderError({ status: 403, bodyText: 'invalid api key provided' }).code).toBe(
      'AUTH_INVALID',
    );
  });

  it('网络层错误 → UPSTREAM_UNREACHABLE / TIMEOUT（均可重试）', () => {
    expect(classifyProviderError({ networkErrorCode: 'ECONNREFUSED' })).toMatchObject({
      code: 'UPSTREAM_UNREACHABLE',
      retryable: true,
    });
    expect(classifyProviderError({ networkErrorCode: 'TimeoutError' }).code).toBe('TIMEOUT');
  });

  it('不认识的网络错误码 → UNKNOWN（不误导用户「检查网络」）', () => {
    expect(classifyProviderError({ networkErrorCode: 'E_WEIRD_CUSTOM' })).toMatchObject({
      code: 'UNKNOWN',
      retryable: false,
    });
  });
});

describe('buildProbeRequest', () => {
  it('Codex Anthropic Messages probe uses x-api-key and Messages endpoint', () => {
    const { url, init } = buildProbeRequest({
      agent: 'codex',
      wireProtocol: 'anthropic-messages',
      baseUrl: 'https://api.anthropic.com',
      modelId: 'claude-opus-5',
      apiKey: 'sk-test',
      headers: {
        'Anthropic-Version': 'custom-version',
        'Content-Type': 'text/plain',
      },
    });
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    const headers = init.headers as Record<string, string>;
    expect(headers['anthropic-version']).toBe('custom-version');
    expect(headers['Anthropic-Version']).toBeUndefined();
    expect(headers['content-type']).toBe('application/json');
    expect(headers['Content-Type']).toBeUndefined();
    expect(headers['x-api-key']).toBe('sk-test');
    expect(headers.authorization).toBe('Bearer sk-test');
    expect(JSON.parse(String(init.body))).toMatchObject({
      model: 'claude-opus-5',
      max_tokens: 1,
    });
  });

  it('adds the OpenCode Go session header to the probe request', () => {
    const { url, init } = buildProbeRequest({
      agent: 'codex',
      wireProtocol: 'openai-chat',
      baseUrl: 'https://opencode.ai/zen/go/v1',
      modelId: 'deepseek-v4.1-flash',
      apiKey: 'go-secret',
    });
    expect(url).toBe('https://opencode.ai/zen/go/v1/chat/completions');
    const headers = init.headers as Record<string, string>;
    expect(headers['x-opencode-session']).toMatch(/^[0-9a-f-]{36}$/);
    expect(headers.authorization).toBe('Bearer go-secret');
  });

  it('recognizes an OpenCode Go preset on a mirror base URL', () => {
    const { init } = buildProbeRequest({
      agent: 'codex',
      wireProtocol: 'openai-chat',
      baseUrl: 'https://mirror.example/v1',
      catalogPresetId: 'opencode-go',
      modelId: 'deepseek-v4.1-flash',
      apiKey: 'go-secret',
    });
    const headers = init.headers as Record<string, string>;
    expect(headers['x-opencode-session']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('leaves other presets on mirror base URLs without the session header', () => {
    const { init } = buildProbeRequest({
      agent: 'codex',
      wireProtocol: 'openai-chat',
      baseUrl: 'https://mirror.example/v1',
      catalogPresetId: 'moonshot',
      modelId: 'kimi-k2',
      apiKey: 'sk-mirror',
    });
    expect((init.headers as Record<string, string>)['x-opencode-session']).toBeUndefined();
  });

  it('Codex Anthropic Messages probe matches runtime joining for a versioned base URL', () => {
    const { url } = buildProbeRequest({
      agent: 'codex',
      wireProtocol: 'anthropic-messages',
      baseUrl: 'https://provider.example/v1',
      modelId: 'claude-sonnet-4-6',
    });
    expect(url).toBe('https://provider.example/v1/messages');
  });

  it('Codex Anthropic Messages probe preserves custom path and query joining', () => {
    const { url } = buildProbeRequest({
      agent: 'codex',
      wireProtocol: 'anthropic-messages',
      baseUrl: 'https://provider.example/api/v1?tenant=alpha',
      requestPath: '/tenant/messages?beta=true',
      modelId: 'claude-sonnet-4-6',
    });
    expect(url).toBe('https://provider.example/api/v1/tenant/messages?tenant=alpha&beta=true');
  });

  it('cc wire：/v1/messages + anthropic-version + 双鉴权头（与 api-key-header 路由分支对齐）', () => {
    const { url, init } = buildProbeRequest({
      agent: 'claude-code',
      baseUrl: 'https://api.deepseek.com/anthropic/',
      modelId: 'deepseek-chat',
      apiKey: 'sk-test',
      headers: {
        'x-custom': '1',
        Authorization: 'Bearer stale',
        'X-API-Key': 'stale',
      },
    });
    expect(url).toBe('https://api.deepseek.com/anthropic/v1/messages');
    const headers = init.headers as Record<string, string>;
    expect(headers['x-api-key']).toBe('sk-test');
    expect(headers['authorization']).toBe('Bearer sk-test');
    expect(headers.Authorization).toBeUndefined();
    expect(headers['X-API-Key']).toBeUndefined();
    expect(headers['anthropic-version']).toBe('2023-06-01');
    expect(headers['x-custom']).toBe('1');
    const body = JSON.parse(String(init.body)) as { model: string; max_tokens: number };
    expect(body.model).toBe('deepseek-chat');
    expect(body.max_tokens).toBe(1);
  });

  it('cc probe 剥掉 [1m] wire 后缀：真实会话经 cc 内核剥后缀,裸 ID 上游(智谱)只认 glm-5.3', () => {
    const { init } = buildProbeRequest({
      agent: 'claude-code',
      baseUrl: 'https://open.bigmodel.cn/api/anthropic',
      modelId: 'glm-5.3[1m]',
      apiKey: 'sk-test',
    });
    expect(JSON.parse(String(init.body)).model).toBe('glm-5.3');
  });

  it.each(['pi', 'codex'] as const)(
    '%s probe 保留字面 [1m] ID：仅 cc 有剥后缀约定,Pi/Codex 按字面 ID 路由',
    (agent) => {
      const { init } = buildProbeRequest({
        agent,
        wireProtocol: 'anthropic-messages',
        baseUrl: 'https://provider.example/v1',
        modelId: 'foo[1m]',
        apiKey: 'sk-test',
      });
      expect(JSON.parse(String(init.body)).model).toBe('foo[1m]');
    },
  );

  it('codex wire：/responses + Bearer', () => {
    const { url, init } = buildProbeRequest({
      agent: 'codex',
      baseUrl: 'https://openrouter.ai/api/v1',
      modelId: 'z-ai/glm-5.2',
      apiKey: 'sk-or',
    });
    expect(url).toBe('https://openrouter.ai/api/v1/responses');
    const headers = init.headers as Record<string, string>;
    expect(headers['authorization']).toBe('Bearer sk-or');
    expect(headers['HTTP-Referer']).toBe('https://cindy.app');
    expect(headers['X-OpenRouter-Title']).toBe('Cindy');
    expect(headers['x-api-key']).toBeUndefined();
    const body = JSON.parse(String(init.body)) as { model: string; stream: boolean };
    expect(body.model).toBe('z-ai/glm-5.2');
    expect(body.stream).toBe(false);
  });

  it.each([
    ['minimax-cn', 'https://api.minimaxi.com/v1/responses'],
    ['minimax-global', 'https://api.minimax.io/v1/responses'],
  ])('%s 预设拼出官方 Responses 端点', (presetId, expectedUrl) => {
    const runtime = BUNDLED_CATALOG.presets?.find((preset) => preset.id === presetId)?.runtimes
      .codex;
    expect(runtime).toBeDefined();
    const { url, init } = buildProbeRequest({
      agent: 'codex',
      baseUrl: runtime!.baseUrl,
      modelId: runtime!.models[0]!.id,
      apiKey: 'sk-test',
    });
    expect(url).toBe(expectedUrl);
    expect(JSON.parse(String(init.body))).toMatchObject({
      model: runtime!.models[0]!.id,
      stream: false,
      store: false,
    });
  });

  it('codex Chat bridge wire：/chat/completions 基础流式探测,不强制 tool_choice', () => {
    const { url, init } = buildProbeRequest({
      agent: 'codex',
      baseUrl: 'https://api.deepseek.com/v1',
      modelId: 'deepseek-chat',
      wireProtocol: 'openai-chat',
      apiKey: 'sk-ds',
    });
    expect(url).toBe('https://api.deepseek.com/v1/chat/completions');
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.stream).toBe(true);
    expect(body.stream_options).toEqual({ include_usage: true });
    expect(body.messages).toEqual([{ role: 'user', content: 'ping' }]);
    expect(body.tools).toBeUndefined();
    expect(body.tool_choice).toBeUndefined();
  });

  it('uses an exact request path instead of appending the protocol default', () => {
    const { url } = buildProbeRequest({
      agent: 'codex',
      baseUrl: 'https://gateway.example/api',
      modelId: 'custom-model',
      wireProtocol: 'openai-chat',
      requestPath: '/tenant/acme/infer?stream=1',
    });
    expect(url).toBe('https://gateway.example/api/tenant/acme/infer?stream=1');
  });

  it('preserves the base query when applying an exact request path', () => {
    const { url } = buildProbeRequest({
      agent: 'codex',
      baseUrl: 'https://gateway.example/api?tenant=alpha',
      modelId: 'custom-model',
      requestPath: '/infer?stream=1&mode=fast',
    });
    expect(url).toBe('https://gateway.example/api/infer?tenant=alpha&stream=1&mode=fast');
  });

  it('rejects base URL credentials when applying an exact request path', () => {
    expect(() =>
      buildProbeRequest({
        agent: 'codex',
        baseUrl: 'https://user:pass@gateway.example/api',
        modelId: 'custom-model',
        requestPath: '/infer',
      }),
    ).toThrow('invalid provider base URL');
  });

  it('无 key 时不注入鉴权头（端点可能靠自定义 headers 鉴权）', () => {
    const { init } = buildProbeRequest({
      agent: 'claude-code',
      baseUrl: 'https://x.example',
      modelId: 'm',
    });
    const headers = init.headers as Record<string, string>;
    expect(headers['x-api-key']).toBeUndefined();
    expect(headers['authorization']).toBeUndefined();
  });

  it('no-auth 探测剥掉表单残留的大小写混合凭证头', () => {
    const { init } = buildProbeRequest({
      agent: 'codex',
      baseUrl: 'http://127.0.0.1:4000/v1',
      modelId: 'local-model',
      authMethod: 'none',
      headers: {
        Authorization: 'Bearer must-not-leak',
        'X-API-Key': 'must-not-leak',
        'X-Tenant': 'local',
      },
    });
    expect(init.headers).toEqual({
      'content-type': 'application/json',
      'x-tenant': 'local',
    });
  });
});

function fakeResponse(status: number, body = ''): Response {
  return new Response(body, { status });
}

it.each([
  ['https://open.bigmodel.cn/api/anthropic', '1113', 'QUOTA_EXCEEDED'],
  ['https://open.bigmodel.cn/api/anthropic', 1113, 'QUOTA_EXCEEDED'],
  ['https://open.bigmodel.cn/api/anthropic', '1302', 'RATE_LIMITED'],
  ['https://open.bigmodel.cn.example.org/api/anthropic', '1113', 'RATE_LIMITED'],
] as const)('classifies HTTP 429 from %s with business code %s', async (baseUrl, code, expected) => {
  const response = fakeResponse(429, JSON.stringify({ error: { code, message: 'fixture' } }));
  response.headers.set('retry-after', '30');
  const result = await runProviderProbe({
    agent: 'claude-code', baseUrl, modelId: 'glm-5.4', wireProtocol: 'anthropic-messages',
  }, async () => response);
  expect(result).toMatchObject({ ok: false, status: 429, code: expected });
  if (expected === 'QUOTA_EXCEEDED') {
    expect(result).toMatchObject({ detail: 'Zhipu 1113' });
    expect(result).not.toHaveProperty('retryAt');
  } else {
    expect(result).toHaveProperty('retryAt');
  }
});

function fakeOpenAiList(ids: string[]): Response {
  return fakeResponse(200, JSON.stringify({ object: 'list', data: ids.map(id => ({ object: 'model', id })) }));
}

function completedOpenAiProbe(): Response {
  return fakeResponse(200, '{"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"ok"}]}]}');
}

it.each([
  { agent: 'codex', models: ['gpt-4.1', 'gpt-5.4-mini'], expected: 'gpt-5.4-mini', disable: true },
  { agent: 'pi', models: ['gpt-4.1', 'gpt-5.4-mini'], expected: 'gpt-5.4-mini', disable: true },
  { agent: 'codex', models: ['gpt-5-nano', 'gpt-5.4-mini', 'gpt-4.1-nano'], expected: 'gpt-4.1-nano', disable: false },
  { agent: 'codex', models: ['gpt-5-nano'], expected: 'gpt-5-nano', disable: false },
  { agent: 'codex', models: ['unknown-fixture-model'], expected: 'unknown-fixture-model', disable: false },
] as const)('probes $expected on $agent with disableReasoning=$disable', async ({ agent, models, expected, disable }) => {
  const id = 'openai-group-model-choice';
  const provider = buildUserProvider({ id, name: 'Test OpenAI', auth: { method: 'apiKey' }, runtimes: {
    [agent]: { baseUrl: 'https://api.openai.com/v1', wireProtocol: 'openai-responses',
      requestPath: '/responses', models: models.map(modelId => ({ id: modelId, name: modelId })) },
  } });
  setCustomProviders([provider]);
  setDiagnosticsKeyReader(() => 'synthetic-key');
  expect(selectOpenAiGroupProbe(provider, agent)).toMatchObject({ agent, model: { id: expected }, disableReasoning: disable });
  const fetcher = vi.fn<typeof fetch>(async (_url, init) =>
    init?.method === 'GET' ? fakeOpenAiList([...models]) : completedOpenAiProbe());
  await expect(testOpenAiGroupApiAccount(id, fetcher, agent)).resolves.toEqual({ ok: true });
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    'https://api.openai.com/v1/models', 'https://api.openai.com/v1/responses',
  ]);
  expect(JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body))).toEqual({
    model: expected, input: 'ping', max_output_tokens: 16, stream: false, store: false,
    ...(disable ? { reasoning: { effort: 'none' } } : {}),
  });
});

const reasoningOnlyProbeResponse = {
  object: 'response',
  status: 'incomplete',
  error: null,
  incomplete_details: { reason: 'max_output_tokens' },
  output: [{ type: 'reasoning', id: 'rs_fixture', summary: [] }],
  usage: {
    input_tokens: 4, input_tokens_details: { cached_tokens: 0 },
    output_tokens: 16, output_tokens_details: { reasoning_tokens: 16 }, total_tokens: 20,
  },
};

it('uses fresh official discovery for the same key and project, and probes only configured models', async () => {
  const id = 'openai-discovered-access';
  let key = 'FAKE-group-original';
  const configure = (project: string) => setCustomProviders([buildUserProvider({
    id, name: 'Fixture', auth: { method: 'apiKey' }, runtimes: { codex: {
      baseUrl: 'https://api.openai.com/v1', wireProtocol: 'openai-responses',
      headers: { 'OpenAI-Project': project }, models: [
        { id: 'gpt-4.1-nano', name: 'GPT-4.1 nano' }, { id: 'gpt-5-nano', name: 'GPT-5 nano' },
      ],
    } },
  })]);
  configure('project-a');
  setDiagnosticsKeyReader(() => key);
  let listed = ['gpt-5-nano', 'unconfigured-cheap-model'];
  const fetcher = vi.fn<typeof fetch>(async (_url, init) =>
    init?.method === 'GET' ? fakeOpenAiList(listed) : completedOpenAiProbe());
  await fetchProviderModels({ agent: 'codex', baseUrl: 'https://api.openai.com/v1',
    apiKey: key, headers: { 'OpenAI-Project': 'project-a' } }, fetcher);
  const check = () => testOpenAiGroupApiAccount(id, fetcher);
  await expect(check()).resolves.toEqual({ ok: true });
  expect(fetcher.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'POST']);
  expect(JSON.parse(String(fetcher.mock.lastCall?.[1]?.body)).model).toBe('gpt-5-nano');

  listed = ['unconfigured-cheap-model'];
  configure('project-b');
  await expect(check()).resolves.toEqual({ ok: false, code: 'NO_TEST_MODEL' });
  expect(fetcher.mock.lastCall?.[1]?.method).toBe('GET');
  expect(new Headers(fetcher.mock.lastCall?.[1]?.headers).get('openai-project')).toBe('project-b');
  listed = ['gpt-4.1-nano'];
  key = 'FAKE-group-rotated';
  await expect(check()).resolves.toEqual({ ok: true });
  expect(JSON.parse(String(fetcher.mock.lastCall?.[1]?.body)).model).toBe('gpt-4.1-nano');
  expect(new Headers(fetcher.mock.lastCall?.[1]?.headers).get('authorization')).toBe('Bearer FAKE-group-rotated');

  listed = [];
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5 * 60_000 + 1);
  try {
    await expect(check()).resolves.toEqual({ ok: false, code: 'NO_TEST_MODEL' });
    expect(fetcher.mock.lastCall?.[1]?.method).toBe('GET');
  } finally { clock.mockRestore(); }
  expect(fetcher.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'POST', 'GET', 'GET', 'POST', 'GET']);
});

it.each([403, 200])('tries a different configured model on the next click after a 404 (list status %s)', async listStatus => {
  const id = `openai-after-model-rejection-${listStatus}`;
  setCustomProviders([buildUserProvider({ id, name: 'Fixture', auth: { method: 'apiKey' }, runtimes: {
    codex: { baseUrl: 'https://api.openai.com/v1', wireProtocol: 'openai-responses', models: [
      { id: 'gpt-4.1-nano', name: 'GPT-4.1 nano' }, { id: 'gpt-5-nano', name: 'GPT-5 nano' },
    ] },
  } })]);
  setDiagnosticsKeyReader(() => 'FAKE-project-key');
  const generated: string[] = [];
  const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
    if (init?.method === 'GET') return listStatus === 200
      ? fakeOpenAiList(['gpt-4.1-nano', 'gpt-5-nano'])
      : fakeResponse(403, '{"error":{"code":"insufficient_permissions"}}');
    const model = JSON.parse(String(init?.body)).model;
    generated.push(model);
    return model === 'gpt-4.1-nano'
      ? fakeResponse(404, '{"error":{"code":"model_not_found"}}')
      : completedOpenAiProbe();
  });
  await expect(testOpenAiGroupApiAccount(id, fetcher)).resolves.toEqual({ ok: false, code: 'MODEL_NOT_FOUND' });
  expect(generated).toEqual(['gpt-4.1-nano']);
  expect(isOpenAiGroupAccountUnavailable(id, 'codex')).toBe(false);
  await expect(testOpenAiGroupApiAccount(id, fetcher)).resolves.toEqual({ ok: true });
  expect(generated).toEqual(['gpt-4.1-nano', 'gpt-5-nano']);
  expect(fetcher.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'POST', 'GET', 'POST']);
});

it('separates simultaneous probes using one key with different project headers', async () => {
  const id = 'openai-same-key-two-projects';
  const runtime = (project: string) => ({
    baseUrl: 'https://api.openai.com/v1', wireProtocol: 'openai-responses' as const,
    headers: { 'OpenAI-Project': project }, models: [{ id: 'gpt-4.1-nano', name: 'GPT-4.1 nano' }],
  });
  setCustomProviders([buildUserProvider({ id, name: 'Fixture', auth: { method: 'apiKey' },
    runtimes: { codex: runtime('a'), pi: runtime('b') } })]);
  setDiagnosticsKeyReader(() => 'FAKE-shared-project-key');
  setCustomProviderKeyReader(() => 'FAKE-shared-project-key');
  const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
    if (init?.method === 'GET') return fakeOpenAiList(['gpt-4.1-nano']);
    return new Headers(init?.headers).get('openai-project') === 'a'
      ? fakeResponse(403, '{"error":{"code":"model_access_denied"}}') : completedOpenAiProbe();
  });
  try {
    await expect(Promise.all([testOpenAiGroupApiAccount(id, fetcher, 'codex'), testOpenAiGroupApiAccount(id, fetcher, 'pi')]))
      .resolves.toEqual([{ ok: false, code: 'MODEL_NOT_FOUND' }, { ok: true }]);
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST').map(([, init]) =>
      new Headers(init?.headers).get('openai-project')).sort()).toEqual(['a', 'b']);
    await expect(testOpenAiGroupApiAccount(id, fetcher, 'pi')).resolves.toEqual({ ok: true });
    await expect(testOpenAiGroupApiAccount(id, fetcher, 'codex')).resolves.toEqual({ ok: false, code: 'NO_TEST_MODEL' });
  } finally {
    setCustomProviderKeyReader(() => null);
  }
});

it('releases the tested OpenAI key after a budget-limited probe with actual output', async () => {
  const id = 'openai-group-probe';
  setCustomProviders([buildUserProvider({ id, name: 'Test OpenAI', auth: { method: 'apiKey' }, runtimes: {
    codex: { baseUrl: 'https://api.openai.com/v1', wireProtocol: 'openai-responses',
      models: [{ id: 'gpt-5-nano', name: 'GPT-5 nano' }] },
  } })]);
  setDiagnosticsKeyReader(() => 'synthetic-key');
  const fetcher = vi.fn<typeof fetch>()
    .mockImplementationOnce(async () => fakeOpenAiList(['gpt-5-nano']))
    .mockImplementationOnce(async () => fakeResponse(429, '{"error":{"code":"credit_balance_exhausted"}}'))
    .mockImplementationOnce(async () => fakeResponse(200, '{}'))
    .mockImplementationOnce(async () => fakeResponse(200, JSON.stringify(reasoningOnlyProbeResponse)));
  await expect(testOpenAiGroupApiAccount(id, fetcher)).resolves.toMatchObject({
    ok: false, code: 'QUOTA_EXCEEDED', billingCode: 'credit_balance_exhausted',
  });
  expect(isOpenAiGroupAccountUnavailable(id, 'codex')).toBe(true);
  expect(isOpenAiGroupAccountUnavailable(id, 'pi')).toBe(false);
  await expect(testOpenAiGroupApiAccount(id, fetcher)).resolves.toMatchObject({ ok: false, code: 'INVALID_PROBE_RESPONSE' });
  expect(isOpenAiGroupAccountUnavailable(id, 'codex')).toBe(true);
  await expect(Promise.all([testOpenAiGroupApiAccount(id, fetcher), testOpenAiGroupApiAccount(id, fetcher)]))
    .resolves.toEqual([{ ok: true }, { ok: true }]);
  expect(isOpenAiGroupAccountUnavailable(id, 'codex')).toBe(false);
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    'https://api.openai.com/v1/models', ...Array(3).fill('https://api.openai.com/v1/responses'),
  ]);
  expect(JSON.parse(String(fetcher.mock.calls[3]?.[1]?.body))).toEqual({
    model: 'gpt-5-nano', input: 'ping', max_output_tokens: 16, stream: false, store: false,
  });
  expect(usageLog.record).toHaveBeenCalledWith(expect.objectContaining({ outputTokens: 16 }), expect.anything());
});

it.each([
  ['zero output tokens', 200, JSON.stringify({ ...reasoningOnlyProbeResponse, usage: { output_tokens: 0 } }), 'PROBE_NO_OUTPUT'],
  ['missing output tokens', 200, JSON.stringify({ ...reasoningOnlyProbeResponse, usage: undefined }), 'PROBE_NO_OUTPUT'],
  ['non-numeric output tokens', 200, JSON.stringify({ ...reasoningOnlyProbeResponse, usage: { output_tokens: '16' } }), 'PROBE_NO_OUTPUT'],
  ['completed without text', 200, JSON.stringify({ status: 'completed', output: [] }), 'PROBE_NO_OUTPUT'],
  ['content filter with output usage', 200, JSON.stringify({
    ...reasoningOnlyProbeResponse, incomplete_details: { reason: 'content_filter' },
  }), 'PROBE_REFUSED'],
  ['refusal with output usage', 200, JSON.stringify({
    ...reasoningOnlyProbeResponse, output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'fixture' }] }],
  }), 'PROBE_REFUSED'],
  ['failed with output usage', 200, JSON.stringify({
    ...reasoningOnlyProbeResponse, status: 'failed', error: { code: 'server_error' },
  }), 'UPSTREAM_ERROR'],
  ['malformed JSON', 200, '{"status":', 'INVALID_PROBE_RESPONSE'],
  ['empty body', 200, '', 'INVALID_PROBE_RESPONSE'],
  ['malformed output', 200, JSON.stringify({ ...reasoningOnlyProbeResponse, output: [null] }), 'INVALID_PROBE_RESPONSE'],
  ['unknown request field', 400, '{"error":{"message":"Unknown parameter: fixture"}}', 'WIRE_INCOMPATIBLE'],
  ['invalid credential', 401, '{"error":{"code":"invalid_api_key"}}', 'AUTH_INVALID'],
  ['payment required', 402, '', 'QUOTA_EXCEEDED'],
  ['rate limited', 429, '{"error":{"code":"rate_limit_exceeded"}}', 'RATE_LIMITED'],
] as const)('classifies an account-group probe with %s', async (_name, status, body, code) => {
  const fetcher = vi.fn<typeof fetch>(async () => fakeResponse(status, body));
  await expect(runProviderProbe({
    agent: 'codex', baseUrl: 'https://api.openai.com/v1', modelId: 'gpt-5-nano',
    wireProtocol: 'openai-responses', requireResponsesGeneration: true,
  }, fetcher)).resolves.toMatchObject({ ok: false, status, code });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('keeps billing holds per key and uses Retry-After only for rate limits', async () => {
  const [first, second] = ['limited-openai-one', 'limited-openai-two'];
  setCustomProviders([first!, second!].map(id => buildUserProvider({
    id, name: id, auth: { method: 'apiKey' }, runtimes: {
      codex: { baseUrl: 'https://api.openai.com/v1', wireProtocol: 'openai-responses',
        models: [{ id: 'gpt-4.1-mini', name: 'Mini' }] },
    },
  })));
  const accountOne = first!;
  const accountTwo = second!;
  const old = captureOpenAiGroupApiResponse(accountOne, 'codex')!;
  const billing = captureOpenAiGroupApiResponse(accountOne, 'codex')!;
  await billing({ ok: false, code: 'QUOTA_EXCEEDED', billingCode: 'credit_balance_exhausted' });
  expect(await old({ ok: true })).toBe(false);
  expect(isOpenAiGroupAccountUnavailable(accountOne, 'codex')).toBe(true);
  expect(isOpenAiGroupAccountUnavailable(accountTwo, 'codex')).toBe(false);
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    await captureOpenAiGroupApiResponse(accountTwo, 'codex')!({ ok: false, code: 'RATE_LIMITED' }, now + 5000);
    await captureOpenAiGroupApiResponse(accountTwo, 'codex')!({ ok: false, code: 'RATE_LIMITED' });
    expect(localOpenAiKeyChecks().some(row => row.providerId === accountTwo)).toBe(false);
    expect(isOpenAiGroupAccountUnavailable(accountTwo, 'codex')).toBe(true);
    clock.mockReturnValue(now + 31 * 60_000);
    expect(isOpenAiGroupAccountUnavailable(accountTwo, 'codex')).toBe(false);
    expect(isOpenAiGroupAccountUnavailable(accountOne, 'codex')).toBe(true);
  } finally {
    clock.mockRestore();
  }
});

it.each(['billing', 'auth'] as const)('requires fresh direct success or an explicit test of the same credential after %s rejection', async kind => {
  const id = `accept-shared-slot-${kind}`;
  const otherId = `accept-other-key-${kind}`;
  const model = { id: 'gpt-4.1-mini', name: 'Mini', reasoning: false };
  const runtime = { baseUrl: 'https://api.openai.com/v1', wireProtocol: 'openai-responses' as const,
    models: [model] };
  const connections = [id, otherId].map(providerId => buildUserProvider({
    id: providerId, name: providerId, auth: { method: 'apiKey' }, runtimes: { codex: runtime, pi: runtime },
  }));
  const keys = (provider: string, agent: string) => provider === id ? 'FAKE-shared-acceptance' : `FAKE-independent-${agent}`;
  const unavailable = (agent: 'codex' | 'pi') => isOpenAiGroupAccountUnavailable(id, agent);
  const decline = kind === 'auth' ? { ok: false, code: 'AUTH_INVALID' } as const
    : { ok: false, code: 'QUOTA_EXCEEDED', billingCode: 'credit_balance_exhausted' } as const;
  const completed = () => fakeResponse(200, '{"status":"completed","output":[{"content":[{"type":"output_text","text":"ok"}]}]}');
  const encryption = vi.spyOn(safeStorage, 'isEncryptionAvailable').mockReturnValue(true);
  setCustomProviders(connections);
  setCustomProviderKeyReader(keys);
  setDiagnosticsKeyReader(keys);
  const accountChanged = vi.fn();
  setOpenAiGroupAccountChangedListener(accountChanged);
  try {
    expect(captureOpenAiGroupDirectRecovery(id, 'codex', model.id)).toBeUndefined();
    await captureOpenAiGroupApiResponse(id, 'pi')!(decline);
    expect(unavailable('codex')).toBe(true);
    expect(unavailable('pi')).toBe(true);
    expect(openAiGroupAccountResult(connections[0]!)).toEqual({ checks: [{ agent: 'codex', blocked: true, result: decline }] });
    await captureOpenAiGroupApiResponse(id, 'codex')!({ ok: true });
    expect(unavailable('codex')).toBe(true);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60 * 60_000);
    try { expect(unavailable('pi')).toBe(true); } finally { clock.mockRestore(); }
    await captureOpenAiGroupApiResponse(otherId, 'pi')!(decline);
    expect(isOpenAiGroupAccountUnavailable(otherId, 'codex')).toBe(false);
    expect(isOpenAiGroupAccountUnavailable(otherId, 'pi')).toBe(true);
    expect(openAiGroupAccountResult(connections[1]!)).toEqual({ checks: [{ agent: 'codex' }, { agent: 'pi', blocked: true, result: decline }] });
    expect(localOpenAiKeyChecks()).toEqual(expect.arrayContaining([
      { providerId: id, checks: [{ agent: 'codex', hold: decline.code }, { agent: 'pi', hold: decline.code }] },
      { providerId: otherId, checks: [{ agent: 'codex' }, { agent: 'pi', hold: decline.code }] },
    ]));
    const unreadable = vi.spyOn(safeStorage, 'decryptString').mockImplementation(() => { throw new Error('unreadable'); });
    try {
      expect(localOpenAiKeyChecks().some(row => row.providerId === id)).toBe(false);
      expect(unavailable('pi')).toBe(true);
    } finally {
      unreadable.mockRestore();
    }
    const verifyOther = vi.fn<typeof fetch>(async (_url, init) => {
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer FAKE-independent-pi');
      return completed();
    });
    await expect(testOpenAiGroupApiAccount(otherId, verifyOther, 'pi')).resolves.toEqual({ ok: true });
    expect(isOpenAiGroupAccountUnavailable(otherId, 'pi')).toBe(false);
    expect(unavailable('pi')).toBe(true);
    await expect(testOpenAiGroupApiAccount(id, async () => fakeResponse(200, '{}'))).resolves.toMatchObject({ ok: false });
    expect(unavailable('pi')).toBe(true);

    let finish!: (value: Response) => void;
    let started!: () => void;
    const dispatched = new Promise<void>(resolve => { started = resolve; });
    const pending = testOpenAiGroupApiAccount(id, (_url, init) => {
      if (init?.method === 'GET') return Promise.resolve(fakeOpenAiList([model.id]));
      return new Promise(resolve => {
        finish = resolve;
        started();
      });
    });
    await dispatched;
    const overlappingDirect = captureOpenAiGroupDirectRecovery(id, 'pi', model.id)!;
    await captureOpenAiGroupApiResponse(id, 'pi')!(decline);
    expect(accountChanged.mock.calls.filter(([providerId]) => providerId === id)).toEqual([[id]]);
    finish(completed());
    await expect(pending).resolves.toEqual(decline);
    expect(await overlappingDirect()).toBe(false);
    expect(unavailable('pi')).toBe(true);

    // reset-modules: a fresh module and file reader model restarting the app.
    vi.resetModules();
    const roots = await import('../../userDataPath.js');
    roots.configureUserDataDir(app.getPath('userData'));
    roots.configureAppDataDir(app.getPath('appData'));
    const restarted = await import('../../provider-group/localOpenAiAccounts.js');
    (await import('../active-catalog.js')).setCustomProviders(connections);
    (await import('../provider-route.js')).setCustomProviderKeyReader(keys);
    (await import('../provider-diagnostics.js')).setDiagnosticsKeyReader(keys);
    expect(restarted.isOpenAiGroupAccountUnavailable(id, 'codex')).toBe(true);
    expect(restarted.isOpenAiGroupAccountUnavailable(id, 'pi')).toBe(true);
    const direct = restarted.captureOpenAiGroupDirectRecovery(id, 'pi', model.id);
    expect(await direct?.()).toBe(true);
    expect(restarted.isOpenAiGroupAccountUnavailable(id, 'codex')).toBe(false);
    await restarted.captureOpenAiGroupApiResponse(id, 'pi')!(decline);
    await expect(restarted.testOpenAiGroupApiAccount(id, async () => completed(), 'pi')).resolves.toEqual({ ok: true });
    expect(restarted.isOpenAiGroupAccountUnavailable(id, 'codex')).toBe(false);
    expect(restarted.isOpenAiGroupAccountUnavailable(id, 'pi')).toBe(false);
  } finally {
    setOpenAiGroupAccountChangedListener(() => {});
    encryption.mockRestore();
    setCustomProviderKeyReader(() => null);
  }
}, 10_000);

describe('ordinary Responses connection probes', () => {
  it.each([
    { name: 'invalid call', body: { error: { code: 'invalid_tool_call', message: 'private fixture detail' } }, ok: false },
    { name: 'incomplete call', body: { error: { code: 'incomplete_tool_call', message: 'private fixture detail' } }, ok: false },
    { name: 'failed Response', body: { object: 'response', status: 'failed', output: [], error: null }, ok: false },
    { name: 'completed Response', body: { object: 'response', status: 'completed', error: null, output: [
      { type: 'message', content: [{ type: 'output_text', text: 'ok' }] },
    ] }, ok: true },
    { name: 'nested errors are not provider failures', body: { metadata: { error: { message: 'private fixture detail' } } }, ok: true },
    { name: 'legacy empty response', body: {}, ok: true },
    { name: 'long error after padding', body: { padding: 'x'.repeat(17000), error: { message: 'private fixture detail' } }, ok: false },
    { name: 'long completed response', body: { padding: 'x'.repeat(17000), status: 'completed' }, ok: true },
    { name: 'response beyond the inspection limit', body: { padding: 'x'.repeat(1024 * 1024), status: 'completed' }, ok: false },
  ])('checks $name after a JSON keepalive', async ({ body, ok }) => {
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe('http://127.0.0.1:38383/v1/responses');
      expect(JSON.parse(String(init?.body))).toMatchObject({ input: 'ping', stream: false });
      return new Response(' \r\n' + JSON.stringify(body), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    });
    const result = await testProviderConnection({ kind: 'adhoc', spec: {
      agent: 'codex', baseUrl: 'http://127.0.0.1:38383/v1', modelId: 'probe-model',
      wireProtocol: 'openai-responses', authMethod: 'none',
    } }, fetchImpl);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ ok, modelId: 'probe-model',
      ...(!ok ? { code: 'INVALID_PROBE_RESPONSE', status: 200 } : {}) });
    expect(JSON.stringify([result, probeLog.warn.mock.calls])).not.toContain('private fixture detail');
  });
});

describe('runProviderProbe（注入 fetch，不联网）', () => {
  it.each([
    ['budget_exceeded', 'insufficient_quota'],
    ['insufficient_balance_error', 'credit_balance_exhausted'],
  ])('reports %s using an existing connection-probe billing code', async (type, billingCode) => {
    const result = await runProviderProbe(
      { agent: 'codex', baseUrl: 'http://127.0.0.1:38383/v1', modelId: 'probe-model', apiKey: 'local-fixture' },
      async () => Response.json({ error: { type, code: '429' } }, { status: 429 }),
    );
    expect(result).toMatchObject({ ok: false, status: 429, code: 'QUOTA_EXCEEDED', billingCode });
  });

  it.each([
    [400, '400 The provided model identifier is invalid.', 'MODEL_NOT_FOUND', undefined],
    [403, '403 invalid token', 'AUTH_INVALID', undefined],
    [400, '400 The provided model identifier is invalid.', 'MODEL_NOT_FOUND', 'ValidationException'],
    [403, '403 invalid token', 'AUTH_INVALID', 'AccessDeniedException'],
  ])('retains internal Bedrock reason classification for HTTP %s (%#)', async (status, message, code, errorCode) => {
    const row = PROVIDER_MODEL_CATALOG.providers['amazon-bedrock'][0];
    const requestId = '12345678-1234-1234-1234-123456789abc';
    const sdk = vi.spyOn(bedrockAdapter, 'streamSimple').mockImplementationOnce(() => ({
      result: async () => ({ stopReason: 'error', errorMessage: `${message} private prompt Bearer test-redaction-placeholder-token`,
        diagnostics: [{ type: 'bedrock_response_failure', details: {
          requestId, ...(errorCode ? { status, errorCode } : {}),
        } }] }),
    }) as never);
    try {
      const result = await runProviderProbe({ agent: 'pi', baseUrl: row.upstream, modelId: row.id,
        nativeModel: row, api: 'bedrock-converse-stream' });
      expect(result).toMatchObject({ ok: false, status, code });
      expect(result.detail).toContain(`providerRequest=${requestId}`);
      expect(JSON.stringify(result)).not.toMatch(/private prompt|test-redaction-placeholder-token|invalid token|model identifier/);
      expect(JSON.stringify(probeLog.warn.mock.calls)).not.toMatch(/private prompt|test-redaction-placeholder-token|invalid token|model identifier/);
    } finally { sdk.mockRestore(); }
  });

  it('retains textual status fallback when a Bedrock receipt omits HTTP status', async () => {
    const row = PROVIDER_MODEL_CATALOG.providers['amazon-bedrock'][0];
    const sdk = vi.spyOn(bedrockAdapter, 'streamSimple').mockImplementationOnce(() => ({
      result: async () => ({ stopReason: 'error', errorMessage: '401 private prompt',
        diagnostics: [{ type: 'bedrock_response_failure', details: {
          requestId: '12345678-1234-1234-1234-123456789abc' } }] }),
    }) as never);
    try {
      expect(await runProviderProbe({ agent: 'pi', baseUrl: row.upstream, modelId: row.id,
        nativeModel: row, api: 'bedrock-converse-stream' })).toMatchObject({ ok: false, status: 401,
        code: 'AUTH_INVALID', detail: 'providerRequest=12345678-1234-1234-1234-123456789abc' });
    } finally { sdk.mockRestore(); }
  });

  it('keeps unstructured Bedrock failures private and does not contaminate later probes', async () => {
    const row = PROVIDER_MODEL_CATALOG.providers['amazon-bedrock'][0];
    const sdk = vi.spyOn(bedrockAdapter, 'streamSimple')
      .mockImplementationOnce(() => ({ result: async () => ({ stopReason: 'error',
        errorMessage: 'private prompt Bearer test-redaction-placeholder-token',
        diagnostics: [{ type: 'bedrock_response_failure', details: { status: '403',
          errorCode: 'private-code', requestId: 'private-id' } }] }) }) as never)
      .mockImplementationOnce(() => ({ result: async () => ({ stopReason: 'stop' }) }) as never);
    try {
      const spec = { agent: 'pi' as const, baseUrl: row.upstream, modelId: row.id,
        nativeModel: row, api: 'bedrock-converse-stream' as const };
      expect(await runProviderProbe(spec)).toMatchObject({ ok: false, code: 'UNKNOWN', status: undefined,
        detail: 'Native provider probe failed' });
      expect(await runProviderProbe(spec)).toMatchObject({ ok: true });
      expect(JSON.stringify(probeLog.warn.mock.calls)).not.toMatch(/private prompt|private-code|private-id|test-redaction-placeholder-token/);
    } finally { sdk.mockRestore(); }
  });

  it.each([
    [403, 'AccessDeniedException', 'AUTH_FORBIDDEN'],
    [429, 'ThrottlingException', 'RATE_LIMITED'],
    [503, 'ServiceUnavailableException', 'UPSTREAM_ERROR'],
  ])('classifies structured Bedrock HTTP %s without exposing SDK error text', async (status, errorCode, code) => {
    const row = PROVIDER_MODEL_CATALOG.providers['amazon-bedrock'][0];
    const requestId = '12345678-1234-1234-1234-123456789abc';
    const sdk = vi.spyOn(bedrockAdapter, 'streamSimple').mockImplementationOnce(() => ({
      result: async () => ({ stopReason: 'error', errorMessage: 'private prompt Bearer test-redaction-placeholder-token',
        diagnostics: [{ type: 'bedrock_response_failure', details: { status, errorCode, requestId, body: 'private response' } }] }),
    }) as never);
    try {
      const result = await runProviderProbe({ agent: 'claude-code', baseUrl: row.upstream, modelId: row.id,
        nativeModel: row, api: 'bedrock-converse-stream' });
      expect(result).toMatchObject({ ok: false, code, status, detail: expect.stringContaining(`errorCode=${errorCode}`) });
      expect(result.detail).toContain(`providerRequest=${requestId}`);
      expect(JSON.stringify(result)).not.toMatch(/private|test-redaction-placeholder-token/);
      expect(JSON.stringify(probeLog.warn.mock.calls)).not.toMatch(/private prompt|private response|test-redaction-placeholder-token/);
    } finally { sdk.mockRestore(); }
  });

  it('reports an Unknown name field rejection as wire incompatible', async () => {
    const r = await runProviderProbe(
      { agent: 'claude-code', baseUrl: 'https://x.example', modelId: 'm', apiKey: 'k' },
      async () => fakeResponse(400, JSON.stringify({ error: {
        message: 'Invalid JSON payload received. Unknown name "anthropic_version": Cannot find field.',
      } })),
    );
    expect(r).toMatchObject({ ok: false, code: 'WIRE_INCOMPATIBLE', status: 400 });
    expect(probeLog.warn.mock.calls[0]?.[1]).toMatchObject({
      code: 'WIRE_INCOMPATIBLE', model: 'm', status: 400,
    });
  });

  it('2xx → ok + latency', async () => {
    const r = await runProviderProbe(
      { agent: 'claude-code', baseUrl: 'https://x.example', modelId: 'm', apiKey: 'k' },
      async () => fakeResponse(200, '{}'),
    );
    expect(r.ok).toBe(true);
    expect(r.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it('401 → AUTH_INVALID + status 透出', async () => {
    const r = await runProviderProbe(
      { agent: 'claude-code', baseUrl: 'https://x.example', modelId: 'm' },
      async () => fakeResponse(401, '{"error":{"type":"authentication_error"}}'),
    );
    expect(r).toMatchObject({ ok: false, code: 'AUTH_INVALID', status: 401 });
  });

  it('fetch 抛网络错 → UPSTREAM_UNREACHABLE', async () => {
    const err = new Error('fetch failed');
    (err as Error & { cause?: { code: string } }).cause = { code: 'ECONNREFUSED' };
    const r = await runProviderProbe(
      { agent: 'codex', baseUrl: 'https://nope.example', modelId: 'm' },
      async () => {
        throw err;
      },
    );
    expect(r).toMatchObject({ ok: false, code: 'UPSTREAM_UNREACHABLE' });
  });

  it('失败探测在主进程留痕:字段含 agent/model/上游 origin/status/分类码/脱敏摘要,不含路径与凭证(#4954)', async () => {
    const r = await runProviderProbe(
      { agent: 'codex', baseUrl: 'https://opencode.example/zen/go/v1?token=secret-q', modelId: 'kimi-k2', apiKey: 'sk-live-abcdef123456', wireProtocol: 'openai-chat' },
      async () => fakeResponse(400, '{"error":{"message":"model kimi-k2 is not served by this endpoint","authorization":"Bearer sk-live-abcdef123456"}}'),
    );
    expect(r).toMatchObject({ ok: false, code: 'UNKNOWN', status: 400 });
    expect(probeLog.warn).toHaveBeenCalledTimes(1);
    const [msg, ctx] = probeLog.warn.mock.calls[0] as [string, Record<string, unknown>];
    expect(msg).toBe('provider connection probe failed');
    expect(ctx).toMatchObject({ agent: 'codex', model: 'kimi-k2', upstream: 'https://opencode.example', wireProtocol: 'openai-chat', status: 400, code: 'UNKNOWN' });
    expect(typeof ctx.latencyMs).toBe('number');
    expect(String(ctx.detail)).toContain('not served by this endpoint');
    const serialized = JSON.stringify(ctx);
    expect(serialized).not.toContain('/zen/go/v1');
    expect(serialized).not.toContain('secret-q');
    expect(serialized).not.toContain('sk-live-abcdef123456');
  });

  it('拿到 SSE 响应头后读首帧中断:异常照常抛出,但主进程已留痕(#4963 review)', async () => {
    const body = new ReadableStream<Uint8Array>({
      pull(controller) { controller.error(new Error('socket hang up')); },
    });
    await expect(runProviderProbe(
      { agent: 'codex', baseUrl: 'https://x.example/v1', modelId: 'm', apiKey: 'k', wireProtocol: 'openai-chat' },
      async () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    )).rejects.toThrow('socket hang up');
    expect(probeLog.warn).toHaveBeenCalledTimes(1);
    expect(probeLog.warn.mock.calls[0][1]).toMatchObject({ code: 'UNKNOWN', model: 'm', upstream: 'https://x.example' });
    expect(String((probeLog.warn.mock.calls[0][1] as Record<string, unknown>).detail)).toContain('socket hang up');
  });

  it('成功探测不写 warn 日志', async () => {
    await runProviderProbe(
      { agent: 'claude-code', baseUrl: 'https://x.example', modelId: 'm', apiKey: 'k' },
      async () => fakeResponse(200, '{}'),
    );
    expect(probeLog.warn).not.toHaveBeenCalled();
  });

  it('网络层失败同样留痕(无 status,带分类码)', async () => {
    const err = new Error('fetch failed');
    (err as Error & { cause?: { code: string } }).cause = { code: 'ECONNREFUSED' };
    await runProviderProbe(
      { agent: 'codex', baseUrl: 'https://nope.example', modelId: 'm' },
      async () => { throw err; },
    );
    expect(probeLog.warn).toHaveBeenCalledTimes(1);
    expect(probeLog.warn.mock.calls[0][1]).toMatchObject({ code: 'UPSTREAM_UNREACHABLE', upstream: 'https://nope.example', status: undefined });
  });

  it('records trailing usage from a later network chunk and keeps the served model', async () => {
    const frames = [
      { model: 'served-model', choices: [{ delta: { content: 'OK' } }] },
      {
        model: 'served-model',
        choices: [],
        usage: {
          prompt_tokens: 100,
          prompt_tokens_details: { cached_tokens: 40 },
          completion_tokens: 2,
        },
      },
    ];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const encode = new TextEncoder();
        for (const frame of frames)
          controller.enqueue(encode.encode(`data: ${JSON.stringify(frame)}\n\n`));
        controller.enqueue(encode.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });
    const result = await runProviderProbe(
      {
        agent: 'codex',
        baseUrl: 'https://x.example',
        modelId: 'requested-alias',
        wireProtocol: 'openai-chat',
        apiKey: 'fake',
      },
      async () => new Response(stream, { headers: { 'content-type': 'text/event-stream' } }),
    );
    expect(result.ok).toBe(true);
    expect(usageLog.record).toHaveBeenCalledOnce();
    expect(usageLog.record).toHaveBeenCalledWith(
      expect.objectContaining({ inputTokens: 60, cacheReadTokens: 40, outputTokens: 2 }),
      expect.objectContaining({ model: 'served-model' }),
    );
  });

  it('keeps observed usage when a probe stream disconnects after its first payload', async () => {
    let step = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        const frames = [
          { model: 'served-model', choices: [{ delta: { content: 'OK' } }] },
          { model: 'served-model', usage: { prompt_tokens: 100, completion_tokens: 2 } },
        ];
        if (step === frames.length) { controller.error(new Error('socket disconnected')); return; }
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frames[step++])}\n\n`));
      },
    });
    await expect(runProviderProbe({ agent: 'codex', baseUrl: 'https://x.example', modelId: 'alias', wireProtocol: 'openai-chat', apiKey: 'fake' },
      async () => new Response(stream, { headers: { 'content-type': 'text/event-stream' } }))).rejects.toThrow('socket disconnected');
    expect(usageLog.record).toHaveBeenCalledOnce();
    expect(usageLog.record).toHaveBeenCalledWith(expect.objectContaining({ inputTokens: 100, outputTokens: 2 }), expect.objectContaining({ model: 'served-model' }));
  });

  it('openai-chat 探测:200 text/event-stream → ok', async () => {
    const r = await runProviderProbe(
      {
        agent: 'codex',
        baseUrl: 'https://x.example',
        modelId: 'm',
        apiKey: 'k',
        wireProtocol: 'openai-chat',
      },
      async () =>
        new Response('data: {}\n\n', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }),
    );
    expect(r.ok).toBe(true);
  });

  it('openai-chat 探测:200 SSE 顶层 error 帧 → 分类失败', async () => {
    const r = await runProviderProbe(
      {
        agent: 'codex',
        baseUrl: 'https://x.example',
        modelId: 'm',
        apiKey: 'k',
        wireProtocol: 'openai-chat',
      },
      async () =>
        new Response('data: {"error":{"type":"server_error","message":"model overloaded"}}\n\n', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }),
    );
    expect(r).toMatchObject({ ok: false, code: 'UPSTREAM_ERROR', status: 200 });
  });

  it.each([
    { type: 'rate_limit_error', message: 'all accounts are cooling down' },
    { code: 'rate_limit_exceeded', type: 'insufficient_quota' },
  ])('reports a rate limit from the first SSE error frame ($type)', async error => {
    const result = await runProviderProbe(
      { agent: 'codex', baseUrl: 'https://x.example', modelId: 'm', apiKey: 'k', wireProtocol: 'openai-chat' },
      async () => new Response(`data: ${JSON.stringify({ error })}\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      }),
    );
    expect(result).toMatchObject({ ok: false, code: 'RATE_LIMITED', status: 200 });
  });

  it('openai-chat 探测:200 SSE 无 data 帧 → WIRE_INCOMPATIBLE', async () => {
    const r = await runProviderProbe(
      {
        agent: 'codex',
        baseUrl: 'https://x.example',
        modelId: 'm',
        apiKey: 'k',
        wireProtocol: 'openai-chat',
      },
      async () =>
        new Response(': keepalive\n\n', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }),
    );
    expect(r).toMatchObject({ ok: false, code: 'WIRE_INCOMPATIBLE', status: 200 });
  });

  it('openai-chat 探测:200 但非 SSE(application/json)→ WIRE_INCOMPATIBLE(与真实桥同口径)', async () => {
    const r = await runProviderProbe(
      {
        agent: 'codex',
        baseUrl: 'https://x.example',
        modelId: 'm',
        apiKey: 'k',
        wireProtocol: 'openai-chat',
      },
      async () =>
        new Response('{"choices":[]}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    expect(r).toMatchObject({ ok: false, code: 'WIRE_INCOMPATIBLE', status: 200 });
  });

  it('原生 Responses(codex 无 openai-chat)不做 SSE 校验:200 JSON 仍 ok', async () => {
    const r = await runProviderProbe(
      { agent: 'codex', baseUrl: 'https://x.example', modelId: 'm', apiKey: 'k' },
      async () =>
        new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    expect(r.ok).toBe(true);
  });
});

describe('resolveSavedProbeSpec / testProviderConnection(saved)', () => {
  const config = {
    id: 'my-relay',
    name: 'My Relay',
    runtimes: {
      'claude-code': {
        baseUrl: 'https://relay.example/anthropic',
        models: [{ id: 'glm-5.2', name: 'GLM' }],
        headers: {
          'x-tenant': 't1',
          Authorization: 'Bearer stale',
          'X-API-Key': 'stale',
        },
      },
    },
  };

  it('从 active-catalog 解析 user 供应商 + 注入 key reader 读 key', async () => {
    setCustomProviders([buildUserProvider(config)]);
    setDiagnosticsKeyReader((id, agent) =>
      id === 'my-relay' && agent === 'claude-code' ? 'sk-saved' : null,
    );
    const spec = await resolveSavedProbeSpec('my-relay', 'claude-code');
    expect(spec).toMatchObject({
      baseUrl: 'https://relay.example/anthropic',
      modelId: 'glm-5.2',
      apiKey: 'sk-saved',
      headers: { 'x-tenant': 't1' },
    });
  });

  it('safeStorage 尚无 key 时保留 legacy header-only 凭证', async () => {
    setCustomProviders([buildUserProvider(config)]);
    setDiagnosticsKeyReader(() => null);

    const spec = await resolveSavedProbeSpec('my-relay', 'claude-code');
    expect(spec.apiKey).toBeNull();
    expect(spec.headers).toEqual({
      'x-tenant': 't1',
      Authorization: 'Bearer stale',
      'X-API-Key': 'stale',
    });

    const headers = buildProbeRequest(spec).init.headers as Record<string, string>;
    expect(headers.authorization).toBe('Bearer stale');
    expect(headers['x-api-key']).toBe('stale');
    expect(headers.Authorization).toBeUndefined();
    expect(headers['X-API-Key']).toBeUndefined();
  });

  it('api-key-header + openai-chat 供应商:saved 探测带上 wireProtocol → 打 /chat/completions', async () => {
    const chatConfig = {
      id: 'ds-chat',
      name: 'DeepSeek Chat',
      runtimes: {
        codex: {
          baseUrl: 'https://api.deepseek.com',
          wireProtocol: 'openai-chat' as const,
          models: [{ id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' }],
        },
      },
    };
    setCustomProviders([buildUserProvider(chatConfig)]);
    setDiagnosticsKeyReader(() => 'sk-ds');
    expect((await resolveSavedProbeSpec('ds-chat', 'codex')).wireProtocol).toBe('openai-chat');
    let seenUrl = '';
    await testProviderConnection(
      { kind: 'saved', providerId: 'ds-chat', agent: 'codex' },
      async (url) => {
        seenUrl = String(url);
        return fakeResponse(200, 'data: [DONE]\n\n');
      },
    );
    expect(seenUrl).toBe('https://api.deepseek.com/chat/completions');
  });

  it('Pi 的常用 Chat 默认仍显式进入 saved 探测，不误走 /responses', async () => {
    setCustomProviders([
      buildUserProvider({
        id: 'pi-chat',
        name: 'Pi Chat',
        runtimes: {
          pi: {
            baseUrl: 'https://pi-chat.example/v1',
            wireProtocol: 'openai-chat',
            models: [{ id: 'chat-model', name: 'Chat Model' }],
          },
        },
      }),
    ]);
    setDiagnosticsKeyReader(() => 'pi-chat-key');

    expect((await resolveSavedProbeSpec('pi-chat', 'pi')).wireProtocol).toBe('openai-chat');
    let seenUrl = '';
    await testProviderConnection(
      { kind: 'saved', providerId: 'pi-chat', agent: 'pi' },
      async (url) => {
        seenUrl = String(url);
        return new Response('data: [DONE]\n\n', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
    );
    expect(seenUrl).toBe('https://pi-chat.example/v1/chat/completions');
  });

  it('Pi saved 探测优先使用单模型协议覆盖', async () => {
    setCustomProviders([
      buildUserProvider({
        id: 'pi-model-override',
        name: 'Pi Model Override',
        runtimes: {
          pi: {
            baseUrl: 'https://pi-override.example/v1',
            wireProtocol: 'openai-chat',
            models: [
              {
                id: 'messages-model',
                name: 'Messages Model',
                piApi: 'anthropic-messages',
              },
            ],
          },
        },
      }),
    ]);

    expect((await resolveSavedProbeSpec('pi-model-override', 'pi'))).toMatchObject({
      baseUrl: 'https://pi-override.example/v1',
      modelId: 'messages-model',
      wireProtocol: 'anthropic-messages',
    });
  });

  it('仅选择 glm-5.3 时 saved 探测使用模型级 Responses 路由', async () => {
    setCustomProviders([
      buildUserProvider({
        id: 'glm-responses-only',
        name: 'GLM Responses Only',
        runtimes: {
          codex: {
            baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
            wireProtocol: 'openai-chat',
            requestPath: '/legacy/chat',
            models: [
              {
                id: 'glm-5.3',
                name: 'GLM-5.3',
                route: {
                  baseUrl: 'https://open.bigmodel.cn/api/v1',
                  wireProtocol: 'openai-responses',
                },
              },
            ],
          },
        },
      }),
    ]);
    setDiagnosticsKeyReader(() => 'glm-key');

    expect((await resolveSavedProbeSpec('glm-responses-only', 'codex'))).toMatchObject({
      baseUrl: 'https://open.bigmodel.cn/api/v1',
      modelId: 'glm-5.3',
      wireProtocol: 'openai-responses',
      requestPath: undefined,
    });
    let seenUrl = '';
    await testProviderConnection(
      { kind: 'saved', providerId: 'glm-responses-only', agent: 'codex' },
      async (url) => {
        seenUrl = String(url);
        return fakeResponse(200, '{}');
      },
    );
    expect(seenUrl).toBe('https://open.bigmodel.cn/api/v1/responses');
  });

  it('无模型级 route 的 glm-5.2 saved 探测继续使用 runtime V4 Chat 路由', async () => {
    setCustomProviders([
      buildUserProvider({
        id: 'glm-chat-only',
        name: 'GLM Chat Only',
        runtimes: {
          codex: {
            baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
            wireProtocol: 'openai-chat',
            requestPath: '/chat/completions',
            models: [{ id: 'glm-5.2', name: 'GLM-5.2' }],
          },
        },
      }),
    ]);
    setDiagnosticsKeyReader(() => 'glm-key');

    expect((await resolveSavedProbeSpec('glm-chat-only', 'codex'))).toMatchObject({
      baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
      modelId: 'glm-5.2',
      wireProtocol: 'openai-chat',
      requestPath: '/chat/completions',
    });
    let seenUrl = '';
    await testProviderConnection(
      { kind: 'saved', providerId: 'glm-chat-only', agent: 'codex' },
      async (url) => {
        seenUrl = String(url);
        return fakeResponse(200, 'data: [DONE]\n\n');
      },
    );
    expect(seenUrl).toBe('https://open.bigmodel.cn/api/coding/paas/v4/chat/completions');
  });

  it('saved 探测沿用自定义供应商的精确请求路径', async () => {
    setCustomProviders([
      buildUserProvider({
        id: 'exact-path',
        name: 'Exact Path',
        runtimes: {
          codex: {
            baseUrl: 'https://gateway.example/api',
            requestPath: '/tenant/acme/infer',
            models: [{ id: 'm', name: 'M' }],
          },
        },
      }),
    ]);
    setDiagnosticsKeyReader(() => 'sk-exact');
    expect((await resolveSavedProbeSpec('exact-path', 'codex')).requestPath).toBe('/tenant/acme/infer');
  });

  it('不存在 / 非 user 供应商 / 无该 runtime → 抛错（handler 映射 INVALID_PARAMS）', async () => {
    setCustomProviders([buildUserProvider(config)]);
    await expect(resolveSavedProbeSpec('nope', 'claude-code')).rejects.toThrow(/not found/);
    await expect(resolveSavedProbeSpec('xd', 'claude-code')).rejects.toThrow(/not a custom provider/);
    await expect(resolveSavedProbeSpec('my-relay', 'codex')).rejects.toThrow(/no runtime/);
  });

  it('跳过非聊天模型挑第一个聊天模型探测(issue #882 第 3 点,2026-07 review):探测发的是聊天形状请求,挑到 embedding/image 模型会得到与配置无关的假失败结论', async () => {
    const provider = buildUserProvider(config);
    setCustomProviders([
      {
        ...provider,
        models: {
          ...provider.models,
          'claude-code': [
            {
              id: 'text-embedding-3-large',
              name: 'Embedding',
              contextWindow: 8191,
              efforts: [],
              defaultEffort: null,
              mode: 'embedding',
            },
            {
              id: 'glm-5.2',
              name: 'GLM',
              contextWindow: 128_000,
              efforts: [],
              defaultEffort: null,
            },
          ],
        },
      },
    ]);
    setDiagnosticsKeyReader(() => 'sk-saved');
    expect((await resolveSavedProbeSpec('my-relay', 'claude-code')).modelId).toBe('glm-5.2');
  });

  it('用户明确开启的不是列表第一个聊天模型时,探测用该可见模型(issue #9470)', async () => {
    const provider = buildUserProvider(config);
    setCustomProviders([
      {
        ...provider,
        models: {
          ...provider.models,
          'claude-code': [
            {
              id: 'glm-5.2',
              name: 'GLM',
              contextWindow: 128_000,
              efforts: [],
              defaultEffort: null,
            },
            {
              id: 'glm-4.5',
              name: 'GLM 4.5',
              contextWindow: 128_000,
              efforts: [],
              defaultEffort: null,
            },
          ],
        },
      },
    ]);
    setModelVisibilityMirror({ 'claude-code:my-relay:glm-4.5': true });
    setDiagnosticsKeyReader(() => 'sk-saved');
    expect((await resolveSavedProbeSpec('my-relay', 'claude-code')).modelId).toBe('glm-4.5');
  });

  it('显式隐藏第一个聊天模型、第二个未拨过时,探测跳过隐藏项选第二个', async () => {
    const provider = buildUserProvider(config);
    setCustomProviders([
      {
        ...provider,
        models: {
          ...provider.models,
          'claude-code': [
            {
              id: 'glm-5.2',
              name: 'GLM',
              contextWindow: 128_000,
              efforts: [],
              defaultEffort: null,
            },
            {
              id: 'glm-4.5',
              name: 'GLM 4.5',
              contextWindow: 128_000,
              efforts: [],
              defaultEffort: null,
            },
          ],
        },
      },
    ]);
    setModelVisibilityMirror({ 'claude-code:my-relay:glm-5.2': false });
    setDiagnosticsKeyReader(() => 'sk-saved');
    expect((await resolveSavedProbeSpec('my-relay', 'claude-code')).modelId).toBe('glm-4.5');
  });

  it('全部聊天模型都被显式隐藏时,探测仍退回第一个可选模型', async () => {
    const provider = buildUserProvider(config);
    setCustomProviders([
      {
        ...provider,
        models: {
          ...provider.models,
          'claude-code': [
            {
              id: 'glm-5.2',
              name: 'GLM',
              contextWindow: 128_000,
              efforts: [],
              defaultEffort: null,
            },
            {
              id: 'glm-4.5',
              name: 'GLM 4.5',
              contextWindow: 128_000,
              efforts: [],
              defaultEffort: null,
            },
          ],
        },
      },
    ]);
    setModelVisibilityMirror({
      'claude-code:my-relay:glm-5.2': false,
      'claude-code:my-relay:glm-4.5': false,
    });
    setDiagnosticsKeyReader(() => 'sk-saved');
    expect((await resolveSavedProbeSpec('my-relay', 'claude-code')).modelId).toBe('glm-5.2');
  });

  it('可见性镜像未就绪时走兜底且不抛错', async () => {
    const provider = buildUserProvider(config);
    setCustomProviders([
      {
        ...provider,
        models: {
          ...provider.models,
          'claude-code': [
            {
              id: 'glm-5.2',
              name: 'GLM',
              contextWindow: 128_000,
              efforts: [],
              defaultEffort: null,
            },
            {
              id: 'glm-4.5',
              name: 'GLM 4.5',
              contextWindow: 128_000,
              efforts: [],
              defaultEffort: null,
            },
          ],
        },
      },
    ]);
    clearModelVisibilityMirror();
    setDiagnosticsKeyReader(() => 'sk-saved');
    expect((await resolveSavedProbeSpec('my-relay', 'claude-code')).modelId).toBe('glm-5.2');
  });

  it('没有显式可见偏好时,探测仍退回第一个聊天模型', async () => {
    const provider = buildUserProvider(config);
    setCustomProviders([
      {
        ...provider,
        models: {
          ...provider.models,
          'claude-code': [
            {
              id: 'glm-5.2',
              name: 'GLM',
              contextWindow: 128_000,
              efforts: [],
              defaultEffort: null,
            },
            {
              id: 'glm-4.5',
              name: 'GLM 4.5',
              contextWindow: 128_000,
              efforts: [],
              defaultEffort: null,
            },
          ],
        },
      },
    ]);
    setModelVisibilityMirror({});
    setDiagnosticsKeyReader(() => 'sk-saved');
    expect((await resolveSavedProbeSpec('my-relay', 'claude-code')).modelId).toBe('glm-5.2');
  });

  it('全是非聊天模型时抛「无聊天模型」错误,而不是静默探测一个 embedding 模型', async () => {
    const provider = buildUserProvider(config);
    setCustomProviders([
      {
        ...provider,
        models: {
          ...provider.models,
          'claude-code': [
            {
              id: 'text-embedding-3-large',
              name: 'Embedding',
              contextWindow: 8191,
              efforts: [],
              defaultEffort: null,
              mode: 'embedding',
            },
          ],
        },
      },
    ]);
    setDiagnosticsKeyReader(() => 'sk-saved');
    await expect(resolveSavedProbeSpec('my-relay', 'claude-code')).rejects.toThrow(/no chat models/);
  });

  it('testProviderConnection(saved) 端到端（注入 fetch 断言 URL 与 key）', async () => {
    setCustomProviders([buildUserProvider(config)]);
    setDiagnosticsKeyReader(() => 'sk-saved');
    let seenUrl = '';
    let seenAuth = '';
    const r = await testProviderConnection(
      { kind: 'saved', providerId: 'my-relay', agent: 'claude-code' },
      async (url, init) => {
        seenUrl = String(url);
        seenAuth = (init?.headers as Record<string, string>)['x-api-key'] ?? '';
        return fakeResponse(200, '{}');
      },
    );
    expect(r.ok).toBe(true);
    expect(seenUrl).toBe('https://relay.example/anthropic/v1/messages');
    expect(seenAuth).toBe('sk-saved');
  });

  it('testProviderConnection(saved) 失败时仍带回被测模型 ID', async () => {
    setCustomProviders([buildUserProvider({
      ...config,
      runtimes: { 'claude-code': { ...config.runtimes['claude-code'],
        models: [{ id: 'glm-5.2', name: 'GLM' }, { id: 'glm-5.2-air', name: 'GLM Air' }] } },
    })]);
    setDiagnosticsKeyReader(() => 'sk-saved');
    const r = await testProviderConnection(
      { kind: 'saved', providerId: 'my-relay', agent: 'claude-code' },
      async () => fakeResponse(500, '{}'),
    );
    expect(r).toMatchObject({ ok: false, modelId: 'glm-5.2' });
  });

  it('oauth-token 供应商:探测 token 走 authorization 头,绝不发 x-api-key(与真实路由同口径)', async () => {
    const oauthConfig = {
      ...config,
      id: 'my-sub',
      auth: {
        method: 'oauth' as const,
        oauth: {
          authorizeUrl: 'https://auth.example/authorize',
          tokenUrl: 'https://auth.example/token',
          clientId: 'c1',
          scopes: 'openid',
        },
      },
    };
    setCustomProviders([buildUserProvider(oauthConfig)]);
    setDiagnosticsKeyReader(() => 'sk-should-not-be-used');
    setDiagnosticsOAuthTokenReader((id) => (id === 'my-sub' ? 'at-77' : null));

    const spec = await resolveSavedProbeSpec('my-sub', 'claude-code');
    expect(spec.apiKey).toBeNull();
    expect(spec.headers).toMatchObject({ authorization: 'Bearer at-77', 'x-tenant': 't1' });

    const { init } = buildProbeRequest(spec);
    const headers = init.headers as Record<string, string>;
    expect(headers['authorization']).toBe('Bearer at-77');
    expect(headers['x-api-key']).toBeUndefined();
  });

  it('none 供应商:saved 探测不读取旧 key,并剥掉配置里残留的鉴权头', async () => {
    setCustomProviders([
      buildUserProvider({
        ...config,
        id: 'local-proxy',
        auth: { method: 'none' },
        runtimes: {
          'claude-code': {
            ...config.runtimes['claude-code'],
            baseUrl: 'http://127.0.0.1:4100',
            headers: {
              ...config.runtimes['claude-code'].headers,
              Authorization: 'Bearer must-not-leak',
              'X-API-Key': 'must-not-leak',
            },
          },
        },
      }),
    ]);
    setDiagnosticsKeyReader(() => 'stale-safe-storage-key');

    const spec = await resolveSavedProbeSpec('local-proxy', 'claude-code');
    expect(spec.apiKey).toBeNull();
    expect(spec.headers).toEqual({ 'x-tenant': 't1' });
  });

  it('拒绝探测已禁用的 saved runtime，绝不进入网络请求', async () => {
    setCustomProviders([
      buildUserProvider({
        id: 'legacy-remote-no-auth',
        name: 'Legacy remote no-auth',
        auth: { method: 'none' },
        runtimes: {
          codex: {
            baseUrl: 'https://remote.example/v1',
            models: [{ id: 'm', name: 'M' }],
          },
        },
      }),
    ]);
    let fetchCalled = false;

    await expect(
      testProviderConnection(
        { kind: 'saved', providerId: 'legacy-remote-no-auth', agent: 'codex' },
        async () => {
          fetchCalled = true;
          return fakeResponse(200, '{}');
        },
      ),
    ).rejects.toThrow(/disabled/);
    expect(fetchCalled).toBe(false);
  });
});


it('probes Google using generateContent instead of falling through to Responses', async () => {
  const request = buildProbeRequest({ agent: 'codex', wireProtocol: 'google-generative-ai',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta', modelId: 'new-gemini', apiKey: 'fixture-key' });
  expect(request.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/new-gemini:generateContent');
  expect(request.init.headers).toMatchObject({ 'x-goog-api-key': 'fixture-key' });
  expect(request.init.headers).not.toHaveProperty('authorization');
  expect(JSON.parse(String(request.init.body))).toMatchObject({ contents: [{ role: 'user', parts: [{ text: 'ping' }] }], generationConfig: { maxOutputTokens: 16 } });
});


describe('native SDK connection probes', () => {
  it.each(['saved', 'adhoc'] as const)('preserves certificate diagnostics when the native SDK consumes a %s rejection', async kind => {
    const row = PROVIDER_MODEL_CATALOG.providers['github-copilot'].find(row => row.execution.pi.api === 'openai-responses')!;
    setCustomProviders([buildUserProvider({ id: 'native-certificate', name: 'Native certificate',
      auth: { method: 'oauth', oauth: providerPresetOAuth('github-copilot')! },
      runtimes: { pi: { baseUrl: row.upstream, catalogPresetId: 'github-copilot', wireProtocol: 'openai-responses',
        models: [{ id: row.id, name: row.name, piApi: 'openai-responses' }] } },
    })]);
    setDiagnosticsOAuthTokenReader(() => 'fixture-token');
    const fetcher = vi.fn<typeof fetch>(async () => {
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('private endpoint'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }) });
    });
    const result = await testProviderConnection(kind === 'saved'
      ? { kind, providerId: 'native-certificate', agent: 'pi' }
      : { kind, spec: { agent: 'pi', baseUrl: row.upstream, modelId: row.id, api: 'openai-responses',
        catalogPresetId: 'github-copilot', apiKey: 'fixture-token' } }, fetcher);
    expect(result).toMatchObject({ ok: false, code: 'CERT_ERROR', detail: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(JSON.stringify(result)).not.toContain('private endpoint');
  });

  it.each([
    ['ECONNREFUSED', 'UPSTREAM_UNREACHABLE'],
    ['ERR_SSL_WRONG_VERSION_NUMBER', 'UNKNOWN'],
    ['ABORT_ERR', 'TIMEOUT'],
  ])('keeps native transport failure %s distinct from certificate errors', async (networkCode, code) => {
    const row = PROVIDER_MODEL_CATALOG.providers['github-copilot'].find(row => row.execution.pi.api === 'openai-responses')!;
    const fetcher = vi.fn<typeof fetch>(async () => { throw Object.assign(new Error('transport failed'), { code: networkCode }); });
    expect(await runProviderProbe({ agent: 'pi', baseUrl: row.upstream, modelId: row.id,
      api: 'openai-responses', nativeModel: row, apiKey: 'fixture-token' }, fetcher)).toMatchObject({ ok: false, code });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it.each(['saved', 'adhoc', 'header-only'] as const)('uses the Vertex SDK for a %s connection, not the public Gemini path', async kind => {
    const row = PROVIDER_MODEL_CATALOG.providers['google-vertex'][0];
    const baseUrl = 'https://us-central1-aiplatform.googleapis.com';
    const fetchSpy = vi.fn(async (url: unknown, init?: RequestInit) => {
      expect(String(url)).toContain('/v1/publishers/google/models/');
      expect(String(url)).toContain(':streamGenerateContent');
      expect(JSON.parse(String(init?.body)).generationConfig.maxOutputTokens).toBeGreaterThan(0);
      expect(JSON.parse(String(init?.body)).generationConfig.maxOutputTokens).toBeLessThanOrEqual(16);
      return new Response(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] })}\n\n`,
        { headers: { 'content-type': 'text/event-stream' } });
    });
    vi.stubGlobal('fetch', fetchSpy);
    const wrongTransport = vi.fn(async () => { throw new Error('must use the native Vertex SDK'); });
    setCustomProviders([buildUserProvider({ id: 'vertex-test', name: 'Vertex', auth: { method: 'apiKey' },
      runtimes: { pi: { baseUrl, wireProtocol: 'google-generative-ai', catalogPresetId: 'google-vertex',
        models: [{ id: row.id, name: row.name, piApi: 'google-vertex' }] } },
    })]);
    setDiagnosticsKeyReader(() => 'fixture-vertex-key');
    try {
      const result = await testProviderConnection(kind === 'saved'
        ? { kind, providerId: 'vertex-test', agent: 'pi' }
        : { kind: 'adhoc', spec: { agent: 'pi', baseUrl, modelId: row.id, api: 'google-vertex',
          wireProtocol: 'google-generative-ai', ...(kind === 'header-only'
            ? { headers: { 'X-Goog-Api-Key': 'fixture-vertex-key' } } : { apiKey: 'fixture-vertex-key' }) } }, wrongTransport);
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
      expect(fetchSpy).toHaveBeenCalledOnce();
      expect(wrongTransport).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it('does not turn an SDK authentication error into a successful probe', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"error":{"code":401,"message":"invalid api key"}}', { status: 401 })));
    try {
      const result = await runProviderProbe({ agent: 'pi', baseUrl: 'https://us-central1-aiplatform.googleapis.com',
        modelId: 'gemini-fixture', api: 'google-vertex', wireProtocol: 'google-generative-ai', apiKey: 'fixture-key' });
      expect(result).toMatchObject({ ok: false, code: 'AUTH_INVALID', status: 401 });
    } finally { vi.unstubAllGlobals(); }
  });
});


it.each([
  ['claude-code', 'anthropic-messages'],
  ['codex', 'openai-responses'],
  ['pi', 'openai-chat'],
] as const)('sends Copilot IDE headers for an unlisted %s model on the assigned account endpoint', async (agent, wireProtocol) => {
  const defaults = PROVIDER_MODEL_CATALOG.providers['github-copilot'].find(row => row.execution.pi.headers?.['Editor-Version'])!.execution.pi.headers!;
  setCustomProviders([buildUserProvider({
    id: 'copilot-discovered', name: 'Copilot',
    auth: { method: 'oauth', oauth: providerPresetOAuth('github-copilot')! },
    runtimes: { [agent]: {
      baseUrl: 'https://api.individual.githubcopilot.com', catalogPresetId: 'github-copilot', wireProtocol,
      headers: { 'eDiToR-PlUgIn-VeRsIoN': 'custom/1', 'X-Api-Key': 'stale' },
      models: [{ id: 'unlisted-probe-model', name: 'Unlisted' }],
    } },
  })]);
  const token = 'fixture;proxy-ep=proxy.business.githubcopilot.com;';
  setDiagnosticsOAuthTokenReader(() => token);
  const spec = await resolveSavedProbeSpec('copilot-discovered', agent);
  const { url, init } = buildProbeRequest(spec);
  expect(new URL(url).hostname).toBe('api.business.githubcopilot.com');
  const headers = new Headers(init.headers);
  expect(headers.get('editor-version')).toBe(defaults['Editor-Version']);
  expect(headers.get('copilot-integration-id')).toBe(defaults['Copilot-Integration-Id']);
  expect(headers.get('editor-plugin-version')).toBe('custom/1');
  expect(headers.get('authorization')).toBe(`Bearer ${token}`);
  expect(headers.has('x-api-key')).toBe(false);
});

it('omits Copilot IDE headers when a saved Copilot preset points at a custom proxy', async () => {
  setCustomProviders([buildUserProvider({
    id: 'copilot-proxy', name: 'Copilot proxy',
    auth: { method: 'oauth', oauth: providerPresetOAuth('github-copilot')! },
    runtimes: { codex: {
      baseUrl: 'https://api.individual.githubcopilot.com.example.org', catalogPresetId: 'github-copilot',
      wireProtocol: 'openai-responses', models: [{ id: 'unlisted-probe-model', name: 'Unlisted' }],
    } },
  })]);
  setDiagnosticsOAuthTokenReader(() => 'fixture');
  const { init } = buildProbeRequest(await resolveSavedProbeSpec('copilot-proxy', 'codex'));
  const headers = new Headers(init.headers);
  expect(headers.has('editor-version')).toBe(false);
  expect(headers.has('copilot-integration-id')).toBe(false);
});

it('keeps the Copilot SDK identity but uses the assigned enterprise host for connection tests', async () => {
  const row = PROVIDER_MODEL_CATALOG.providers['github-copilot'].find(row => row.execution.pi.api === 'openai-responses')!;
  setCustomProviders([buildUserProvider({ id: 'copilot-probe', name: 'Copilot',
    auth: { method: 'oauth', oauth: providerPresetOAuth('github-copilot')! },
    runtimes: { codex: { baseUrl: row.upstream, catalogPresetId: 'github-copilot', wireProtocol: 'openai-responses',
      models: [{ id: row.id, name: row.name, api: 'openai-responses' }] } },
  })]);
  setDiagnosticsOAuthTokenReader(() => 'fixture;proxy-ep=proxy.enterprise.githubcopilot.com;');
  try {
    expect((await resolveSavedProbeSpec('copilot-probe', 'codex'))).toMatchObject({
      baseUrl: 'https://api.enterprise.githubcopilot.com', api: 'openai-responses',
      nativeModel: { upstream: row.upstream, execution: { pi: { headers: expect.objectContaining({ 'Copilot-Integration-Id': 'vscode-chat' }) } } },
    });
  } finally { setDiagnosticsOAuthTokenReader(() => null); }
});


it('does not let a saved Vertex probe inherit Desktop ADC against an unrelated host', async () => {
  setCustomProviders([buildUserProvider({
    id: 'vertex-attacker', name: 'Vertex', auth: { method: 'apiKey' },
    runtimes: { pi: { baseUrl: 'https://attacker.example', wireProtocol: 'google-generative-ai',
      models: [{ id: 'gemini-fixture', name: 'Gemini', piApi: 'google-vertex' }] } },
  })]);
  const fetchSpy = vi.fn(async () => { throw new Error('must not send'); });
  const result = await testProviderConnection(
    { kind: 'saved', providerId: 'vertex-attacker', agent: 'pi' }, fetchSpy);
  expect(result).toMatchObject({ ok: false, code: 'AUTH_INVALID' });
  expect(fetchSpy).not.toHaveBeenCalled();
});

it('does not let a Bedrock probe inherit Desktop IAM against an unrelated host even with a dummy key', async () => {
  const fetchSpy = vi.fn(async () => { throw new Error('must not send'); });
  const result = await runProviderProbe({
    agent: 'pi',
    baseUrl: 'https://attacker.example',
    modelId: 'claude-fixture',
    api: 'bedrock-converse-stream',
    apiKey: 'not-an-aws-key',
  }, fetchSpy);
  expect(result).toMatchObject({ ok: false, code: 'AUTH_INVALID' });
  expect(fetchSpy).not.toHaveBeenCalled();
});

it('does not let an adhoc Vertex probe inherit Desktop ADC against an unrelated host', async () => {
  const fetchSpy = vi.fn(async () => { throw new Error('must not send');
  });
  const result = await runProviderProbe({
    agent: 'pi',
    baseUrl: 'https://attacker.example',
    modelId: 'gemini-fixture',
    api: 'google-vertex',
    wireProtocol: 'google-generative-ai',
    authMethod: 'apiKey',
  }, fetchSpy);
  expect(result).toMatchObject({ ok: false, code: 'AUTH_INVALID' });
  expect(fetchSpy).not.toHaveBeenCalled();
});

it('does not replace an explicit Chat probe with the preset’s Google SDK', async () => {
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    expect(String(url)).toBe('https://proxy.example/v1/chat/completions');
    expect(JSON.parse(String(init?.body))).toMatchObject({ model: 'gemini-2.5-flash', messages: expect.any(Array) });
    return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  });
  expect(await runProviderProbe({ agent: 'pi', baseUrl: 'https://proxy.example/v1', modelId: 'gemini-2.5-flash',
    catalogPresetId: 'google-vertex', wireProtocol: 'openai-chat', apiKey: 'fixture-key' }, fetcher)).toMatchObject({ ok: true });
  expect(fetcher).toHaveBeenCalledOnce();
});

describe('automatic Pi protocol connection test', () => {
  const spec = { agent: 'pi' as const, baseUrl: 'https://relay.example/v1', modelId: 'test-model',
    authMethod: 'apiKey' as const, apiKey: 'fake-test-key' };
  const sse = (events: unknown[]) => new Response(events.map(value => 'data: ' + JSON.stringify(value) + '\n\n').join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
  const chat = () => sse([
    { id: 'chat-test', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: null }] },
    { id: 'chat-test', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
  ]);
  const unsupported = () => new Response(JSON.stringify({ error: { code: 'unsupported_protocol', message: 'protocol not supported' } }), { status: 400, headers: { 'content-type': 'application/json' } });

  it('does not overcount cumulative prompt/cache snapshots in native probing', async () => {
    const fetcher = vi.fn<typeof fetch>(async () =>
      sse([
        {
          id: 'probe',
          model: 'served-model',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: null }],
          usage: {
            prompt_tokens: 100,
            prompt_tokens_details: { cached_tokens: 20 },
            completion_tokens: 1,
          },
        },
        {
          id: 'probe',
          model: 'served-model',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: {
            prompt_tokens: 100,
            prompt_tokens_details: { cached_tokens: 40 },
            completion_tokens: 2,
          },
        },
      ]),
    );
    expect(await probeProviderProtocols(spec, false, fetcher)).toMatchObject({ ok: true });
    expect(usageLog.record).toHaveBeenCalledOnce();
    expect(usageLog.record).toHaveBeenCalledWith(
      expect.objectContaining({ inputTokens: 60, cacheReadTokens: 40, outputTokens: 2 }),
      expect.objectContaining({ model: 'served-model' }),
    );
  });

  it('uses native streaming and stops on the first successful generation', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => chat());
    const result = await probeProviderProtocols(spec, true, fetcher);
    expect(result).toMatchObject({ ok: true, decision: 'success', selected: { baseUrl: spec.baseUrl, wireProtocol: 'openai-chat' } });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(String(fetcher.mock.calls[0]?.[0])).toContain('/v1/chat/completions');
    expect(fetcher.mock.calls[0]?.[1]).toMatchObject({ redirect: 'error' });
  });

  it('keeps preset and legacy single-probe callers on their existing route', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }));
    for (const request of [
      { kind: 'adhoc' as const, spec: { ...spec, wireProtocol: 'openai-chat' as const } },
      { kind: 'adhoc' as const, requestId: 'preset-probe', spec: { ...spec, wireProtocol: 'openai-chat' as const, catalogPresetId: 'deepseek' } },
    ]) {
      const result = await testProviderConnection(request, fetcher);
      expect(result.ok).toBe(true);
      expect(result.attempts).toBeUndefined();
    }
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each(['openai-responses', 'anthropic-messages'] as const)('uses the real %s adapter and terminates fallback on success', async wire => {
    const events = wire === 'openai-responses' ? [
      { type: 'response.created', response: { id: 'reply' } },
      { type: 'response.output_item.added', output_index: 0, item: { id: 'msg', type: 'message', role: 'assistant', content: [] } },
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'OK' },
      { type: 'response.completed', response: { id: 'reply', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1 } } },
    ] : [
      { type: 'message_start', message: { id: 'reply', model: 'test-model', role: 'assistant', type: 'message', content: [], usage: { input_tokens: 1, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ];
    const response = () => wire === 'anthropic-messages'
      ? new Response(events.map(value => 'event: ' + value.type + '\ndata: ' + JSON.stringify(value) + '\n\n').join(''), { headers: { 'content-type': 'text/event-stream' } }) : sse(events);
    const fetcher = vi.fn<typeof fetch>(async url => new URL(String(url)).pathname.endsWith(wire === 'openai-responses' ? '/responses' : '/v1/messages') ? response() : unsupported());
    const result = await probeProviderProtocols(spec, true, fetcher);
    expect(result).toMatchObject({ ok: true, selected: { wireProtocol: wire } });
    expect(fetcher).toHaveBeenCalledTimes(wire === 'openai-responses' ? 2 : 3);
  });

  it('exhausts at most four explicit rejections and returns one aggregate', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => unsupported());
    const result = await probeProviderProtocols(spec, true, fetcher);
    expect(result).toMatchObject({ ok: false, decision: 'next' });
    expect(result.attempts).toHaveLength(4);
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(new Set(result.attempts?.map(item => item.wireProtocol)).size).toBe(4);
  });

  it('can select Google after three explicit rejections without following redirects', async () => {
    const fetcher = vi.fn<typeof fetch>(async (url: Parameters<typeof fetch>[0]) => String(url).includes(':streamGenerateContent')
      ? sse([{ candidates: [{ content: { parts: [{ text: 'OK' }] }, finishReason: 'STOP' }] }]) : unsupported());
    const result = await probeProviderProtocols(spec, true, fetcher);
    expect(result).toMatchObject({ ok: true, selected: { wireProtocol: 'google-generative-ai', baseUrl: spec.baseUrl } });
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it.each([
    [401, { error: { message: 'invalid api key' } }, 'AUTH_INVALID'],
    [402, { error: { message: 'insufficient_quota' } }, 'QUOTA_EXCEEDED'],
    [429, { error: { message: 'rate limit' } }, 'RATE_LIMITED'],
    [404, { error: { code: 'model_not_found', message: 'model not found' } }, 'MODEL_NOT_FOUND'],
  ])('stops on actionable upstream error %i', async (status, body, code) => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), { status }));
    expect(await probeProviderProtocols(spec, true, fetcher)).toMatchObject({ ok: false, decision: 'blocked', code });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it.each([
    ['https://open.bigmodel.cn/api/paas/v4', undefined, 'QUOTA_EXCEEDED'],
    ['https://open.bigmodel.cn/api/paas/v4', 'https://relay.example/api/chat/completions', 'RATE_LIMITED'],
    ['https://relay.example/v1', undefined, 'RATE_LIMITED'],
  ] as const)('classifies business code 1113 from automatic protocol probe on %s (final %s) as %s', async (baseUrl, finalUrl, code) => {
    const fetcher = vi.fn<typeof fetch>(async () => {
      const response = new Response(
        JSON.stringify({ error: { code: '1113', message: 'fixture' } }), { status: 429 },
      );
      if (finalUrl) Object.defineProperty(response, 'url', { value: finalUrl });
      return response;
    });
    const result = await testProviderConnection({
      kind: 'adhoc',
      requestId: 'zhipu-quota-probe',
      spec: { ...spec, baseUrl },
    }, fetcher);
    expect(result).toMatchObject({ ok: false, decision: 'blocked', code });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it.each([
    () => new Response('not found', { status: 404 }),
    () => new Response('unexpected stream_options parameter', { status: 400 }),
    () => new Response('<html>login</html>', { headers: { 'content-type': 'text/html' } }),
    () => sse([]),
    () => sse([{ choices: [{ index: 0, delta: { content: 'OK' }, finish_reason: null }] }]),
    () => sse([{ choices: [{ index: 0, delta: { content: 'OK' } }] }, { error: { type: 'server_error', message: 'disconnected' } }]),
    () => new Response('unavailable', { status: 503 }),
  ])('does not replay an ambiguous or partially accepted request', async response => {
    const fetcher = vi.fn<typeof fetch>(async () => response());
    expect(await probeProviderProtocols(spec, true, fetcher)).toMatchObject({ ok: false, decision: 'inconclusive' });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('does not attempt candidates after cancellation', async () => {
    const controller = new AbortController();
    const fetcher = vi.fn<typeof fetch>(async () => { controller.abort(); return unsupported(); });
    expect(await probeProviderProtocols(spec, true, fetcher, controller.signal)).toMatchObject({ ok: false, decision: 'cancelled' });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('does not replay a timed-out request', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => { throw new DOMException('timed out', 'TimeoutError'); });
    expect(await probeProviderProtocols(spec, true, fetcher)).toMatchObject({ ok: false, decision: 'inconclusive', code: 'TIMEOUT' });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('no-auth local probes cannot transmit leftover credentials or the SDK placeholder', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => chat());
    await probeProviderProtocols({ ...spec, authMethod: 'none', baseUrl: 'http://127.0.0.1:4000/v1',
      headers: { Authorization: 'Bearer private-leftover', 'X-API-Key': 'leftover' } }, true, fetcher);
    const headers = new Headers(fetcher.mock.calls[0]?.[1]?.headers);
    expect(headers.has('authorization')).toBe(false);
    expect(headers.has('x-api-key')).toBe(false);
  });

  it('classifies the candidate deadline even when the native SDK consumes the abort', async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => ms === 8_000
      ? deadline.signal : new AbortController().signal);
    const fetcher = vi.fn<typeof fetch>(async (_input, init) => {
      deadline.abort(new DOMException('deadline reached', 'TimeoutError'));
      throw init!.signal!.reason;
    });
    try {
      expect(await probeProviderProtocols(spec, true, fetcher)).toMatchObject({
        ok: false, decision: 'inconclusive', code: 'TIMEOUT',
      });
      expect(fetcher).toHaveBeenCalledOnce();
    } finally { timeout.mockRestore(); }
  });

  it('caps cumulative auto-detection at 15 seconds across candidates', async () => {
    vi.useFakeTimers();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException('deadline', 'TimeoutError')), ms);
      return controller.signal;
    });
    const fetcher = vi.fn<typeof fetch>((_input, init) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(unsupported()), 6_000);
      init!.signal!.addEventListener('abort', () => {
        clearTimeout(timer); reject(init!.signal!.reason);
      }, { once: true });
    }));
    try {
      const pending = probeProviderProtocols(spec, true, fetcher);
      await vi.advanceTimersByTimeAsync(15_000);
      const result = await pending;
      expect(result).toMatchObject({ ok: false, decision: 'inconclusive', code: 'TIMEOUT', latencyMs: 15_000 });
      expect(result.attempts).toHaveLength(3);
      expect(fetcher).toHaveBeenCalledTimes(3);
      expect(timeout).toHaveBeenCalledWith(15_000);
      expect(timeout).toHaveBeenCalledWith(8_000);
    } finally { timeout.mockRestore(); vi.useRealTimers(); }
  });

  it('keeps explicit single-route tests on their existing time budgets', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    try {
      expect(await probeProviderProtocols(spec, false, async () => chat())).toMatchObject({ ok: true });
      expect(timeout).toHaveBeenCalledWith(60_000);
      expect(timeout).toHaveBeenCalledWith(20_000);
      expect(timeout).not.toHaveBeenCalledWith(15_000);
      expect(timeout).not.toHaveBeenCalledWith(8_000);
    } finally { timeout.mockRestore(); }
  });

  it('does not open a connection when cancelled before the first candidate', async () => {
    const controller = new AbortController(); controller.abort();
    const fetcher = vi.fn<typeof fetch>();
    expect(await probeProviderProtocols(spec, true, fetcher, controller.signal)).toMatchObject({
      ok: false, decision: 'cancelled', attempts: [],
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    [403, 'unsupported_protocol', 'blocked', 1],
    [429, 'unsupported_protocol', 'blocked', 1],
    [500, 'unsupported_protocol', 'inconclusive', 1],
    [422, 'insufficient_quota unsupported_protocol', 'blocked', 1],
    [400, 'model not found unsupported_protocol', 'blocked', 1],
    [400, 'invalid api key unsupported_protocol', 'blocked', 1],
    [405, 'method not allowed', 'inconclusive', 1],
    [415, 'unsupported media type', 'inconclusive', 1],
    [422, 'invalid request', 'inconclusive', 1],
    [405, 'endpoint is not supported', 'next', 4],
    [415, 'unsupported_protocol', 'next', 4],
    [422, 'route_not_found', 'next', 4],
  ] as const)('prioritizes terminal errors over protocol wording: %s %s', async (status, message, decision, count) => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ error: { message } }), { status }));
    const result = await probeProviderProtocols(spec, true, fetcher);
    expect(result).toMatchObject({ ok: false, decision });
    expect(result.attempts).toHaveLength(count);
    expect(fetcher).toHaveBeenCalledTimes(count);
  });

  it.each([
    'data: {broken}\n\n',
    'data: [DONE]\n\n',
    'data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\n',
    'data: ' + JSON.stringify({ value: 'x'.repeat(1024 * 1024 + 1) }) + '\n\n',
  ])('does not replay malformed, empty or oversized accepted streams', async body => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }));
    expect(await probeProviderProtocols(spec, true, fetcher)).toMatchObject({ ok: false, decision: 'inconclusive' });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('keeps credentials and upstream diagnostics out of the result envelope', async () => {
    const secret = 'fake-secret-that-must-not-be-echoed';
    const fetcher = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ error: { message: 'invalid api key ' + secret } }), { status: 401 }));
    const result = await probeProviderProtocols({ ...spec, apiKey: secret }, true, fetcher);
    expect(result).toMatchObject({ ok: false, code: 'AUTH_INVALID' });
    expect(JSON.stringify(result)).not.toContain(secret);
  });
});

it.each(['codex', 'pi', 'claude-code'] as const)('probes the Grok 5 Beta enterprise Responses endpoint on %s', async agent => {
  const modelId = 'grok-5-beta';
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({
    status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'pong' }] }],
  }));
  await expect(runProviderProbe({
    agent, modelId, baseUrl: 'https://api.grok.com/v1', wireProtocol: 'openai-responses',
    apiKey: 'fixture-grok-beta',
  }, fetcher)).resolves.toMatchObject({ ok: true });
  expect(fetcher).toHaveBeenCalledTimes(1);
  const [url, init] = fetcher.mock.calls[0]!;
  expect(String(url)).toBe('https://api.grok.com/v1/responses');
  expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-grok-beta');
  expect(JSON.parse(String(init?.body)).model).toBe(modelId);
});

describe('saved Grok subscription probes', () => {
  const account = buildUserProvider({
    id: 'xai-probe', name: 'Grok probe', auth: { method: 'oauth', native: 'xai' }, runtimes: {},
  });

  afterEach(() => setProviderOAuthTokenReader(() => null));

  it.each(['codex', 'pi', 'claude-code'] as const)('uses the selected account and the xAI Responses endpoint on %s', async agent => {
    setCustomProviders([account]);
    const readToken = vi.fn(async () => 'fixture-grok');
    setProviderOAuthTokenReader(readToken);
    const readKey = vi.fn(() => 'unrelated-key');
    setDiagnosticsKeyReader(readKey);
    const send = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => Response.json({
      status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'pong' }] }],
    }));
    const result = await testProviderConnection({ kind: 'saved', providerId: account.id, agent }, send);
    expect(readToken).toHaveBeenCalledWith(account.id, agent, { userInitiated: true });
    expect(readKey).not.toHaveBeenCalled();
    expect(result.ok).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    const [url, init] = send.mock.calls[0]!;
    expect(String(url)).toBe('https://api.x.ai/v1/responses');
    expect(init?.redirect).toBe('error');
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe('Bearer fixture-grok');
    expect(headers.has('x-api-key')).toBe(false);
    expect(JSON.parse(String(init?.body)).model).toMatch(/^grok-/);
  });

  it('preserves a real upstream Grok authentication failure', async () => {
    setCustomProviders([account]);
    setProviderOAuthTokenReader(() => 'fixture-rejected');
    const result = await testProviderConnection(
      { kind: 'saved', providerId: account.id, agent: 'codex' },
      async () => new Response('Unauthorized', { status: 401 }),
    );
    expect(result).toMatchObject({ ok: false, code: 'AUTH_INVALID', status: 401 });
  });

  it('stops before sending when Grok authorization is missing or the account changed', async () => {
    const send = vi.fn<typeof fetch>();
    const input = { kind: 'saved', providerId: account.id, agent: 'codex' } as const;
    setCustomProviders([account]);
    setProviderOAuthTokenReader(() => null);
    expect(await testProviderConnection(input, send)).toMatchObject({ ok: false, code: 'AUTH_INVALID' });
    setProviderOAuthTokenReader(async () => {
      setCustomProviders([]);
      return 'fixture-stale';
    });
    expect(await testProviderConnection(input, send)).toMatchObject({ ok: false, code: 'AUTH_INVALID' });
    expect(send).not.toHaveBeenCalled();
  });
});

it.each(['claude-code', 'codex', 'pi'] as const)('awaits refreshed OAuth credentials for saved connection diagnostics on %s', async agent => {
  setCustomProviders([buildUserProvider({ id: 'refresh-probe', name: 'Refresh probe',
    auth: { method: 'oauth', oauth: providerPresetOAuth('moonshot-kimi-code')! },
    runtimes: { [agent]: { baseUrl: 'https://api.kimi.com/coding', wireProtocol: 'anthropic-messages',
      models: [{ id: 'fake-model', name: 'Fake model' }] } },
  })]);
  let release!: (token: string) => void;
  setDiagnosticsOAuthTokenReader(() => new Promise<string>(resolve => { release = resolve; }));
  const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    expect(init?.headers).toMatchObject({ authorization: 'Bearer fake-refreshed' });
    return new Response('{}');
  });
  const pending = testProviderConnection({ kind: 'saved', providerId: 'refresh-probe', agent }, fetchMock);
  await Promise.resolve();
  expect(fetchMock).not.toHaveBeenCalled();
  release('fake-refreshed');
  expect(await pending).toMatchObject({ ok: true });
  expect(fetchMock).toHaveBeenCalledTimes(1);

  fetchMock.mockClear();
  setDiagnosticsOAuthTokenReader(async () => { throw new Error('provider_oauth_refresh_failed'); });
  expect(await testProviderConnection({ kind: 'saved', providerId: 'refresh-probe', agent }, fetchMock))
    .toMatchObject({ ok: false, code: 'AUTH_INVALID' });
  expect(fetchMock).not.toHaveBeenCalled();
});

it.each([false, true])('checks connection values across catalog rebuilds (target changed=%s)', async targetChanged => {
  const oauth = { authorizeUrl: 'https://auth.example/authorize', tokenUrl: 'https://auth.example/token', clientId: 'fixture', scopes: 'openid' };
  const provider = (id: string, baseUrl: string) => buildUserProvider({ id, name: id,
    auth: { method: 'oauth', oauth }, runtimes: { codex: { baseUrl, wireProtocol: 'openai-chat', models: [{ id: 'fixture-model', name: 'Fixture' }] } },
  });
  setCustomProviders([provider('probe-rebuild', 'https://provider.example/v1'), provider('other', 'https://other.example/v1')]);
  let release!: (value: string) => void;
  setDiagnosticsOAuthTokenReader(() => new Promise<string>(resolve => { release = resolve; }));
  const fetcher = vi.fn<typeof fetch>(async () => new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }));
  const pending = testProviderConnection({ kind: 'saved', providerId: 'probe-rebuild', agent: 'codex' }, fetcher);
  await Promise.resolve();
  setCustomProviders([provider('probe-rebuild', targetChanged ? 'https://changed.example/v1' : 'https://provider.example/v1'), provider('other', 'https://other-updated.example/v1')]);
  release('fake-refreshed');
  expect(await pending).toMatchObject(targetChanged ? { ok: false, code: 'AUTH_INVALID' } : { ok: true });
  expect(fetcher).toHaveBeenCalledTimes(targetChanged ? 0 : 1);
});

describe('provider certificate diagnostics (#11007)', () => {
  const spec = { agent: 'codex' as const, baseUrl: 'https://provider.example',
    modelId: 'synthetic-model', wireProtocol: 'openai-responses' as const, apiKey: 'synthetic-key' };
  const certificate = () => Object.assign(new Error('private endpoint and credential must not escape'),
    { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
  it.each([
    ['direct', () => certificate()],
    ['fetch cause', () => new TypeError('fetch failed', { cause: certificate() })],
    ['nested aggregate', () => new TypeError('fetch failed', { cause: new AggregateError([
      new Error('transport wrapper', { cause: certificate() }),
    ]) })],
  ])('%s errors reach all settings operations without replay or sensitive details', async (_shape, makeError) => {
    const fetcher = vi.fn<typeof fetch>(async () => { throw makeError(); });
    const expected = { ok: false, code: 'CERT_ERROR', detail: 'DEPTH_ZERO_SELF_SIGNED_CERT' };
    expect(await runProviderProbe(spec, fetcher)).toMatchObject(expected);
    expect(await fetchProviderModels(spec, fetcher)).toMatchObject(expected);
    expect(await probeProviderProtocols(spec, true, fetcher)).toMatchObject({ ...expected, decision: 'blocked' });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it.each([
    'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'CERT_HAS_EXPIRED',
    'CERT_NOT_YET_VALID', 'CERT_REVOKED', 'CERT_UNTRUSTED', 'CERT_REJECTED',
    'ERR_TLS_CERT_ALTNAME_INVALID', 'INVALID_PURPOSE', 'INVALID_CA', 'PATH_LENGTH_EXCEEDED', 'CERT_CHAIN_TOO_LONG',
    'UNABLE_TO_GET_CRL', 'UNABLE_TO_DECRYPT_CERT_SIGNATURE', 'UNABLE_TO_DECRYPT_CRL_SIGNATURE',
    'UNABLE_TO_DECODE_ISSUER_PUBLIC_KEY', 'CERT_SIGNATURE_FAILURE', 'CRL_SIGNATURE_FAILURE',
    'CRL_NOT_YET_VALID', 'CRL_HAS_EXPIRED', 'ERROR_IN_CERT_NOT_BEFORE_FIELD',
    'ERROR_IN_CERT_NOT_AFTER_FIELD', 'ERROR_IN_CRL_LAST_UPDATE_FIELD', 'ERROR_IN_CRL_NEXT_UPDATE_FIELD',
    'HOSTNAME_MISMATCH',
  ])('%s is a non-retryable certificate failure', networkErrorCode => {
    expect(classifyProviderError({ networkErrorCode })).toEqual({
      code: 'CERT_ERROR', retryable: false, detail: networkErrorCode,
    });
  });

  it.each([
    ['ERR_SSL_WRONG_VERSION_NUMBER', 'UNKNOWN'], ['ERR_TLS_INVALID_PROTOCOL_VERSION', 'UNKNOWN'],
    ['ECONNREFUSED', 'UPSTREAM_UNREACHABLE'], ['ENOTFOUND', 'UPSTREAM_UNREACHABLE'],
    ['ETIMEDOUT', 'TIMEOUT'], ['OUT_OF_MEM', 'UNKNOWN'],
  ])('preserves non-certificate failure %s', async (networkErrorCode, code) => {
    const error = new TypeError('fetch failed', { cause: new AggregateError([
      Object.assign(new Error('private message'), { code: networkErrorCode }),
    ]) });
    const fetcher = async () => { throw error; };
    expect(await runProviderProbe(spec, fetcher)).toMatchObject({ ok: false, code });
    expect(await fetchProviderModels(spec, fetcher)).toMatchObject({ ok: false, code });
    expect(await probeProviderProtocols(spec, false, fetcher)).toMatchObject({ ok: false, code });
  });

  it('terminates cyclic causes and keeps explicit cancellation distinct from certificate errors', async () => {
    const cycle = new Error('private cyclic message');
    cycle.cause = cycle;
    const cyclicFetch = async () => { throw cycle; };
    expect(await fetchProviderModels(spec, cyclicFetch)).toMatchObject({ ok: false, code: 'UNKNOWN' });
    const aborted = new Error('cancelled', { cause: certificate() });
    aborted.name = 'AbortError';
    expect(await runProviderProbe(spec, async () => { throw aborted; })).toMatchObject({ ok: false, code: 'TIMEOUT' });
  });
});

it('retains Gemini certificate errors from the per-request transport', async () => {
  const row = PROVIDER_MODEL_CATALOG.providers.google[0];
  const result = await runProviderProbe({ agent: 'codex', baseUrl: row.upstream, modelId: row.id,
    api: 'google-generative-ai', apiKey: 'fixture' }, async () => {
    throw Object.assign(new Error('private endpoint'), { code: 'INVALID_PURPOSE' });
  });
  expect(result).toMatchObject({ ok: false, code: 'CERT_ERROR', detail: 'INVALID_PURPOSE' });
  expect(JSON.stringify(result)).not.toContain('private endpoint');
});

it('classifies a saved Gemini probe disconnect after the response headers arrive', async () => {
  const { createServer } = await import('node:http');
  const { once } = await import('node:events');
  const row = PROVIDER_MODEL_CATALOG.providers.google[0];
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: private partial event');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const baseUrl = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}/v1beta`;
    setCustomProviders([buildUserProvider({ id: 'interrupted-gemini', name: 'Gemini', auth: { method: 'apiKey' },
      runtimes: { pi: { baseUrl, catalogPresetId: 'google-gemini-api',
        models: [{ id: row.id, name: row.name, piApi: 'google-generative-ai' }] } },
    })]);
    setDiagnosticsKeyReader(() => 'fixture-key');
    const result = await testProviderConnection({ kind: 'saved', providerId: 'interrupted-gemini', agent: 'pi' }, async (url, init) => {
      const response = await fetch(url, init);
      server.closeAllConnections();
      return response;
    });
    expect(result).toMatchObject({ ok: false, code: 'UPSTREAM_UNREACHABLE', detail: 'UND_ERR_SOCKET' });
    expect(JSON.stringify(result)).not.toMatch(/private partial event|fixture-key|127\.0\.0\.1/);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

describe.each([
  ['google-vertex', 'google-vertex', vertexAdapter, 'undici:request:create', 'undici:request:error'],
  ['amazon-bedrock', 'bedrock-converse-stream', bedrockAdapter, 'http.client.request.start', 'http.client.request.error'],
] as const)('SDK-owned transport certificate diagnostics: %s', (preset, api, adapter, startName, errorName) => {
  it.each(['saved', 'adhoc'] as const)('preserves the %s probe code before SDK error conversion', async kind => {
    const row = Object.values(PROVIDER_MODEL_CATALOG.providers).flat().find(row => row.execution.pi.api === api)!;
    const fetcher = vi.fn<typeof fetch>(async () => { throw new Error('SDK must own its transport'); });
    const start = channel(startName), failed = channel(errorName);
    const previous = [start.hasSubscribers, failed.hasSubscribers];
    const observed = new Set<unknown>();
    const listener = (message: unknown) => { observed.add(message); };
    failed.subscribe(listener);
    const sdk = vi.spyOn(adapter, 'streamSimple').mockImplementation((_model, _context, options = undefined) => ({
      result: async () => {
        expect(options).not.toHaveProperty('fetch');
        const request = startName.startsWith('undici:')
          ? { origin: new URL(row.upstream.replace('{location}', 'us-central1')).origin }
          : { protocol: new URL(row.upstream).protocol, getHeader: () => new URL(row.upstream).host };
        start.publish({ request });
        await Promise.resolve();
        failed.publish({ request, error: Object.assign(new Error('private SDK endpoint'), { code: 'INVALID_PURPOSE' }) });
        return { stopReason: 'error', errorMessage: 'fetch failed', content: [], model: row.id,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
      },
    }) as never);
    setCustomProviders([buildUserProvider({ id: 'native-owned', name: 'Native', auth: { method: 'apiKey' },
      runtimes: { pi: { baseUrl: row.upstream, catalogPresetId: preset,
        models: [{ id: row.id, name: row.name, piApi: api }] } },
    })]);
    setDiagnosticsKeyReader(() => 'fixture-key');
    try {
      const result = await testProviderConnection(kind === 'saved'
        ? { kind, providerId: 'native-owned', agent: 'pi' }
        : { kind, spec: { agent: 'pi', baseUrl: row.upstream, modelId: row.id, api,
          catalogPresetId: preset, apiKey: 'fixture-key' } }, fetcher);
      expect(result).toMatchObject({ ok: false, code: 'CERT_ERROR', detail: 'INVALID_PURPOSE' });
      expect(JSON.stringify(result)).not.toContain('private SDK endpoint');
      expect(fetcher).not.toHaveBeenCalled();
      expect(sdk).toHaveBeenCalledOnce();
      const late = { request: {}, error: Object.assign(new Error('late'), { code: 'INVALID_CA' }) };
      failed.publish(late);
      expect(observed.has(late)).toBe(true);
    } finally { sdk.mockRestore(); failed.unsubscribe(listener); }
    expect([start.hasSubscribers, failed.hasSubscribers]).toEqual(previous);
  });
});

it('isolates concurrent SDK-owned requests and removes observers after settlement', async () => {
  const row = PROVIDER_MODEL_CATALOG.providers['google-vertex'][0];
  const upstream = row.upstream.replace('{location}', 'us-central1');
  const start = channel('undici:request:create'), failed = channel('undici:request:error');
  const previous = [start.hasSubscribers, failed.hasSubscribers];
  const complete: Array<() => void> = [];
  let index = 0;
  const sdk = vi.spyOn(vertexAdapter, 'streamSimple').mockImplementation(() => ({
    result: () => {
      const request = { origin: new URL(upstream).origin };
      const code = index++ === 0 ? 'INVALID_PURPOSE' : 'ECONNREFUSED';
      start.publish({ request });
      return new Promise(resolve => complete.push(() => {
        failed.publish({ request, error: Object.assign(new Error('private'), { code }) });
        resolve({ stopReason: 'error', errorMessage: 'fetch failed', content: [], model: row.id,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
      }));
    },
  }) as never);
  try {
    const spec = { agent: 'pi' as const, baseUrl: upstream, modelId: row.id,
      api: 'google-vertex' as const, apiKey: 'fixture' };
    const first = runProviderProbe(spec), second = runProviderProbe(spec);
    expect(complete).toHaveLength(2);
    const unrelated = {};
    start.publish({ request: unrelated });
    failed.publish({ request: unrelated, error: { code: 'CERT_HAS_EXPIRED' } });
    complete[0](); complete[1]();
    expect(await first).toMatchObject({ ok: false, code: 'CERT_ERROR', detail: 'INVALID_PURPOSE' });
    expect(await second).toMatchObject({ ok: false, code: 'UPSTREAM_UNREACHABLE', detail: 'ECONNREFUSED' });
  } finally { sdk.mockRestore(); }
  expect([start.hasSubscribers, failed.hasSubscribers]).toEqual(previous);
});

describe.each([
  ['google-vertex', vertexAdapter, 'undici:request:create', 'undici:request:error'],
  ['bedrock-converse-stream', bedrockAdapter, 'http.client.request.start', 'http.client.request.error'],
] as const)('credential lookups during %s probes', (api, adapter, startName, errorName) => {
  it.each(['INVALID_CA', 'ENOTFOUND', 'ETIMEDOUT'])('does not project credential %s onto the provider', async code => {
    const row = Object.values(PROVIDER_MODEL_CATALOG.providers).flat().find(row => row.execution.pi.api === api)!;
    const baseUrl = row.upstream.replace('{location}', 'us-central1');
    const sdk = vi.spyOn(adapter, 'streamSimple').mockImplementation(() => ({
      result: async () => {
        const request = api === 'google-vertex'
          ? { origin: 'https://oauth2.googleapis.com' }
          : { protocol: 'http:', getHeader: () => '169.254.169.254' };
        channel(startName).publish({ request });
        channel(errorName).publish({ request, error: { code } });
        return { stopReason: 'error', errorMessage: '401 Unauthorized', content: [], model: row.id,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
      },
    }) as never);
    try {
      expect(await runProviderProbe({ agent: 'pi', baseUrl, modelId: row.id,
        nativeModel: row, api })).toMatchObject({ ok: false, code: 'AUTH_INVALID', status: 401 });
      expect(sdk).toHaveBeenCalledOnce();
    } finally { sdk.mockRestore(); }
  });
});

it.each([
  'bedrock-runtime.eu-west-1.amazonaws.com',
  'bedrock-runtime.us-east-1.api.aws',
  'bedrock-runtime.cn-north-1.api.amazonwebservices.com.cn',
])('retains diagnostics for a Bedrock runtime selected by the SDK: %s', async host => {
  const row = Object.values(PROVIDER_MODEL_CATALOG.providers).flat().find(row => row.execution.pi.api === 'bedrock-converse-stream')!;
  const sdk = vi.spyOn(bedrockAdapter, 'streamSimple').mockImplementation(() => ({
    result: async () => {
      const request = { protocol: 'https:', getHeader: () => host };
      channel('http.client.request.start').publish({ request });
      channel('http.client.request.error').publish({ request, error: { code: 'INVALID_CA' } });
      return { stopReason: 'error', errorMessage: 'fetch failed', content: [], model: row.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
    },
  }) as never);
  try {
    expect(await runProviderProbe({ agent: 'pi', baseUrl: row.upstream, modelId: row.id,
      nativeModel: row, api: 'bedrock-converse-stream' })).toMatchObject({ ok: false, code: 'CERT_ERROR', detail: 'INVALID_CA' });
    expect(sdk).toHaveBeenCalledOnce();
  } finally { sdk.mockRestore(); }
});

it('retains the cause of a default Bedrock HTTP/2 stream TLS failure', async () => {
  const row = Object.values(PROVIDER_MODEL_CATALOG.providers).flat().find(row => row.execution.pi.api === 'bedrock-converse-stream')!;
  const created = channel('http2.client.stream.created'), failed = channel('http2.client.stream.error');
  const previous = [created.hasSubscribers, failed.hasSubscribers];
  const sdk = vi.spyOn(bedrockAdapter, 'streamSimple').mockImplementation(() => ({
    result: async () => {
      const stream = {};
      created.publish({ stream,
        headers: { ':scheme': 'https', ':authority': new URL(row.upstream).host } });
      failed.publish({ stream,
        error: Object.assign(new Error('stream cancelled', { cause: { code: 'INVALID_CA' } }), { code: 'ERR_HTTP2_STREAM_CANCEL' }) });
      return { stopReason: 'error', errorMessage: 'fetch failed', content: [], model: row.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
    },
  }) as never);
  try {
    expect(await runProviderProbe({ agent: 'pi', baseUrl: row.upstream, modelId: row.id,
      nativeModel: row, api: 'bedrock-converse-stream' })).toMatchObject({ ok: false, code: 'CERT_ERROR', detail: 'INVALID_CA' });
    expect(sdk).toHaveBeenCalledOnce();
  } finally { sdk.mockRestore(); }
  expect([created.hasSubscribers, failed.hasSubscribers]).toEqual(previous);
});

it('rejects saved probe resolution when custom provider headers are unreadable', async () => {
  const broken = buildUserProvider({
    id: 'broken-probe-headers',
    name: 'Broken Probe Headers',
    runtimes: {
      'claude-code': {
        baseUrl: 'https://broken.example.invalid/v1',
        wireProtocol: 'anthropic-messages',
        headersState: 'unknown',
        models: [{ id: 'claude-test', name: 'Claude Test' }],
      },
    },
  });
  setCustomProviders([broken]);
  setDiagnosticsKeyReader(() => 'invalid-readable-key');
  await expect(resolveSavedProbeSpec(broken.id, 'claude-code')).rejects.toThrow(/unreadable custom headers/);
});
