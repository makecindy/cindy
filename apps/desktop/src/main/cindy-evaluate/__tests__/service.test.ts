import sharp from 'sharp';
import { setModelVisibilityMirror } from '../../maker-host/model-visibility-mirror.js';
import { parseGatewayMediaBillingHeader } from '../../usage/gatewayMediaBillingHeader.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { OwnDecisionModel } from '../ownModels.js';
const mocks = vi.hoisted(() => ({
  fetch: vi.fn(), pricing: vi.fn(), billing: vi.fn(), refresh: vi.fn(),
  models: [{ id: 'example-decision', mode: 'evaluation', availability: 'available' }, { id: 'example-rerank', mode: 'rerank', availability: 'available' }],
  access: { disabledModels: {} as Record<string, boolean>, disabledProviders: {} as Record<string, boolean> },
  gateway: true, generation: 1, utility: vi.fn(),
  own: [] as OwnDecisionModel[],
  recordUsage: vi.fn(), useKey: vi.fn(), routeHeaders: vi.fn(), acquire: vi.fn(), oauth: vi.fn(),
  remoteList: vi.fn(async () => [] as Array<Record<string, unknown>>),
  remoteCall: vi.fn(async () => ({ ok: true, model: 'remote-chat', provider_id: 'openai', agent_device_id: 'dev-mac', source: 'remote', answers: { ask: { type: 'noul', noul: 0.8 } }, usage: null, estimated_cost: null })),
}));
vi.mock('../ownModels.js', () => ({
  listOwnDecisionModels: () => mocks.own,
  readOwnDecisionRouteHeaders: mocks.routeHeaders,
  resolveOwnDecisionModel: (id: string, provider?: string) => mocks.own.find(
    item => item.id === id.replace(/^chatgpt\//, '') && (!provider || item.provider_id === provider),
  ),
}));
vi.mock('../../usage/auxiliaryUsage.js', () => ({
  withAuxiliaryUsage: (attribution: object, run: (record: typeof mocks.recordUsage) => unknown) => run(
    vi.fn(tokens => mocks.recordUsage(attribution, tokens)),
  ),
}));
vi.mock('../../maker-host/anthropic-responses-bridge-host.js', () => ({ getChatgptBridgeAuthForDispatch: mocks.oauth }));
vi.mock('../../secrets/providerSecretStore.js', () => ({ readCustomProviderKey: mocks.useKey }));
vi.mock('../../subscription-accounts/runtime.js', () => ({
  acquireSubscriptionAccount: mocks.acquire,
  readLegacySubscriptionBelowReserve: vi.fn(async () => undefined),
}));
vi.mock('../remoteDecisions.js', () => ({ listRemoteDecisionModels: mocks.remoteList, callRemoteDecisions: mocks.remoteCall }));
vi.mock('../../utility-model/oneShotCandidates.js', () => ({ requestUtilityText: mocks.utility }));
vi.mock('../../maker-host/index.js', () => ({ getMaker: () => ({}) }));
vi.mock('../../appCapabilities.js', () => ({ getAppCapabilities: () => ({ canUseCindyGateway: mocks.gateway }) }));
vi.mock('../../authManager.js', () => ({ getAuthState: () => ({ ownerGeneration: mocks.generation }) }));
vi.mock('../../maker-host/active-catalog.js', () => ({ getXdGatewayModels: () => mocks.models, getActiveCatalog: () => ({ providers: [{ id: 'xd', agents: ['claude-code'] }] }) }));
vi.mock('../../maker-host/model-disable-store.js', () => ({ readModelDisableOverrides: () => mocks.access }));
vi.mock('../../model-access/gatewayConnection.js', () => ({
  resolveGatewayConnection: () => ({ baseUrl: 'https://gateway.invalid/v1', apiKey: 'fake-test-key', onUnauthorized: vi.fn() }),
  GatewayConnectionError: class extends Error {},
}));
vi.mock('../../model-access/index.js', () => ({ refreshXdGatewayModels: mocks.refresh }));
vi.mock('../../maker-host/outbound-fetch.desktop.js', () => ({ outboundFetch: mocks.fetch }));
vi.mock('../../usage/modelPricing.js', async () => ({
  getGatewayModelPricing: mocks.pricing,
  getModelPriceQuote: (await import('../../../shared/modelPriceQuote.js')).getModelPriceQuote,
}));
vi.mock('../../usage/gatewayMediaBilling.js', () => ({ prepareGatewayMediaBilling: async (input: { estimatedBilling(): unknown }) =>
  Object.assign(async (response: Response) => {
    const actual = parseGatewayMediaBillingHeader(response.headers.get('X-Nova-AIGateway-Billing'));
    mocks.billing(actual ? { amount: actual.cost, currency: 'CNY' } : input.estimatedBilling());
  }, { finish: vi.fn() }) }));
import * as evaluationService from '../service.js';
import { listEvaluationModels } from '../models.js';
import { callEvaluate, installEvaluationRuntime } from '../runtime.js';
import { EvaluationError } from '../errors.js';
import { OPENAI_DECISION_EXECUTION, SIMULATED_DECISION_EXECUTION } from '../decisionModelExecution.js';
const context = { assertCurrent: () => {}, readImage: vi.fn() };
beforeEach(() => {
  setModelVisibilityMirror({});
  installEvaluationRuntime(evaluationService);
  mocks.fetch.mockReset(); mocks.pricing.mockReset().mockResolvedValue(null); mocks.billing.mockClear();
  mocks.generation = 1; mocks.gateway = true; mocks.access.disabledProviders = {}; mocks.access.disabledModels = {};
  mocks.models[0].id = 'example-decision';
  mocks.models.forEach(model => { model.availability = 'available'; });
  mocks.own = []; mocks.utility.mockReset();
  mocks.useKey.mockReset(); mocks.acquire.mockReset(); mocks.oauth.mockReset(); mocks.recordUsage.mockReset();
  mocks.routeHeaders.mockReset();
  mocks.remoteList.mockReset().mockResolvedValue([]);
  mocks.remoteCall.mockReset().mockResolvedValue({ ok: true, model: 'remote-chat', provider_id: 'openai', agent_device_id: 'dev-mac', source: 'remote', answers: { ask: { type: 'noul', noul: 0.8 } }, usage: null, estimated_cost: null });
});
const subscription: OwnDecisionModel = { id: 'example-chat', provider_id: 'example-subscription', name: 'Example Chat · Example Plan', source: 'own', subscription: true, agentKind: 'codex', ...SIMULATED_DECISION_EXECUTION };
const replyWith = (text: string) => mocks.utility.mockImplementation(async (_maker: unknown, _prompt: string, opts: { validateResponse(text: string): boolean }) =>
  opts.validateResponse(text)
    ? { ok: true, text, providerId: subscription.provider_id, model: subscription.id, transport: 'codex-responses' }
    : { ok: false, reason: 'all_candidates_failed', attempts: [{ providerId: subscription.provider_id, model: subscription.id, transport: 'codex-responses', status: 'failed', reason: 'request_failed', outputRejected: true }] });
describe('decisions with the user\'s own models', () => {
  const questions = {
    ask: { type: 'noul', instructions: 'Is this a request?' },
    kind: { type: 'choice', instructions: 'Kind', criteria: { task: 'Task', chat: 'Chat' } },
    urgency: { type: 'score', instructions: 'Urgency', criteria: ['low', 'medium', 'high'] },
  };
  it('lists Cindy AI models first, then the user\'s own models with their source', async () => {
    mocks.own = [subscription];
    const listed = await callEvaluate({ action: 'list_models', api: 'decisions' }, context);
    expect(listed).toMatchObject({ ok: true, models: [
      { id: 'example-decision', provider_id: 'xd', name: 'example-decision', source: 'cindy' },
      { id: 'example-chat', provider_id: 'example-subscription', name: 'Example Chat · Example Plan', source: 'own', subscription: true },
    ] });
    expect((listed.models as object[])[1]).not.toHaveProperty('agentKind');
    expect(await callEvaluate({ action: 'list_models', api: 'rerank' }, context)).toEqual({ ok: true, models: [{ id: 'example-rerank', provider_id: 'xd', name: 'example-rerank' }], guide: expect.any(Array) });
  });
  it('puts every native model before simulated models and publishes gateway capabilities', async () => {
    mocks.models[0].id = 'typesafe/jev-1.14';
    mocks.own = [subscription, native];
    const remoteFields = { agent_device_id: 'test-device', source: 'remote' };
    mocks.remoteList.mockResolvedValue([
      { id: 'remote-sim', ...remoteFields, ...SIMULATED_DECISION_EXECUTION },
      { id: 'remote-native', ...remoteFields, ...OPENAI_DECISION_EXECUTION },
    ]);
    expect(await callEvaluate({ action: 'list_models', api: 'decisions', include_remote: true }, context))
      .toMatchObject({ models: [
        { id: 'typesafe/jev-1.14', execution_mode: 'native', capabilities: { images: true, box: true } },
        { id: 'gpt-6-luna', ...OPENAI_DECISION_EXECUTION },
        { id: 'remote-native', ...OPENAI_DECISION_EXECUTION },
        { id: subscription.id, ...SIMULATED_DECISION_EXECUTION },
        { id: 'remote-sim', ...SIMULATED_DECISION_EXECUTION },
      ] });
  });
  it('answers through the selected own route without touching Cindy AI billing', async () => {
    mocks.own = [subscription];
    replyWith('```json\n{"ask":{"p":0.9},"kind":{"task":3,"chat":1},"urgency":{"0":0.2,"1":0.6,"2":0.2}}\n```');
    const result = await callEvaluate({ action: 'decisions', model_id: 'example-chat', provider_id: 'example-subscription', questions, state: 'Please send the report' }, context);
    expect(result).toEqual({ ok: true, model: 'example-chat', provider_id: 'example-subscription', source: 'own', usage: null, estimated_cost: null, answers: {
      ask: { type: 'noul', noul: 0.9 },
      kind: { type: 'choice', choice: 'task', confidence: 0.75, probabilities: { task: 0.75, chat: 0.25 } },
      urgency: { type: 'score', score: 1, confidence: 0.6, probabilities: { 0: 0.2, 1: 0.6, 2: 0.2 }, legend: { 0: 'low', 1: 'medium', 2: 'high' } },
    } });
    expect(mocks.utility).toHaveBeenCalledOnce();
    expect(mocks.utility.mock.calls[0][1]).toContain('Please send the report');
    expect(mocks.utility.mock.calls[0][2]).toMatchObject({ source: 'decisions', providerId: 'example-subscription', agentKind: 'codex', model: 'example-chat', disableReasoning: true });
    expect(mocks.fetch).not.toHaveBeenCalled(); expect(mocks.pricing).not.toHaveBeenCalled(); expect(mocks.billing).not.toHaveBeenCalled();
  });
  it('checks plugin authorization again right before the own model is called', async () => {
    mocks.own = [subscription];
    let revoked = false;
    const dispatched: boolean[] = [];
    mocks.utility.mockImplementation(async (_maker: unknown, _prompt: string, opts: { beforeDispatch(route: object): Promise<boolean> }) => {
      revoked = true;
      dispatched.push(await opts.beforeDispatch({ providerId: subscription.provider_id, agentKind: 'codex', model: subscription.id }));
      return { ok: false, reason: 'all_candidates_failed', attempts: [] };
    });
    const guarded = { ...context, assertCurrent: () => { if (revoked) throw new EvaluationError('PERMISSION_DENIED', 'revoked'); } };
    expect(await callEvaluate({ action: 'decisions', model_id: 'example-chat', provider_id: 'example-subscription', questions: { ask: questions.ask }, state: 's' }, guarded))
      .toEqual({ ok: false, errorCode: 'PERMISSION_DENIED', message: 'revoked', retryable: false, outcomeKnown: true });
    expect(dispatched).toEqual([false]);
  });
  it('finds a uniquely named own model without a provider id', async () => {
    mocks.own = [subscription];
    replyWith('{"ask":0.2}');
    expect(await callEvaluate({ action: 'decisions', model_id: 'example-chat', questions: { ask: questions.ask }, state: 's' }, context))
      .toMatchObject({ ok: true, provider_id: 'example-subscription', answers: { ask: { noul: 0.2 } } });
  });
  it('keeps auto-selecting the only Cindy AI model when the model is omitted', async () => {
    mocks.own = [subscription];
    mocks.fetch.mockResolvedValue(Response.json({ answers: { ask: { type: 'noul', noul: 1 } }, usage: { input_tokens: 1, output_tokens: 0 } }));
    expect(await callEvaluate({ action: 'decisions', questions: { ask: questions.ask }, state: 's' }, context)).toMatchObject({ ok: true });
    expect(mocks.fetch).toHaveBeenCalledOnce(); expect(mocks.utility).not.toHaveBeenCalled();
  });
  it('rejects images, box questions and unknown own models before dispatch', async () => {
    mocks.own = [subscription];
    const base = { action: 'decisions' as const, model_id: 'example-chat', provider_id: 'example-subscription' };
    expect(await callEvaluate({ ...base, questions: { b: { type: 'box', instructions: 'Find it' } }, state: 's' }, context)).toMatchObject({ errorCode: 'INVALID_INPUT', outcomeKnown: true });
    expect(await callEvaluate({ ...base, questions: { ask: questions.ask }, state: [{ type: 'image_url', image_url: { url: '/example.png' } }] }, context)).toMatchObject({ errorCode: 'INVALID_INPUT', outcomeKnown: true });
    expect(await callEvaluate({ ...base, provider_id: 'other-provider', questions: { ask: questions.ask }, state: 's' }, context)).toMatchObject({ errorCode: 'MODEL_NOT_AUTHORIZED', outcomeKnown: true });
    expect(await callEvaluate({ action: 'rerank', model_id: 'example-chat', provider_id: 'example-subscription', query: 'q', documents: ['d'] }, context)).toMatchObject({ errorCode: 'MODEL_NOT_FOUND' });
    expect(mocks.utility).not.toHaveBeenCalled(); expect(mocks.fetch).not.toHaveBeenCalled();
  });
  it('reports unusable output and unavailable routes as own-model failures', async () => {
    mocks.own = [subscription];
    const request = { action: 'decisions' as const, model_id: 'example-chat', provider_id: 'example-subscription', questions: { kind: questions.kind }, state: 's' };
    replyWith('{"kind":{"task":0,"chat":0}}');
    expect(await callEvaluate(request, context)).toMatchObject({ ok: false, errorCode: 'BAD_MODEL_OUTPUT', retryable: true, outcomeKnown: true });
    mocks.utility.mockResolvedValue({ ok: false, reason: 'no_candidate', attempts: [] });
    expect(await callEvaluate(request, context)).toMatchObject({ ok: false, errorCode: 'CONNECTION_UNAVAILABLE', retryable: false });
    const attempt = { providerId: 'example-subscription', model: 'example-chat', transport: 'http', status: 'failed' };
    mocks.utility.mockResolvedValue({ ok: false, reason: 'all_candidates_failed', attempts: [{ ...attempt, status: 'skipped', reason: 'not_authenticated' }] });
    expect(await callEvaluate(request, context)).toMatchObject({ ok: false, errorCode: 'CONNECTION_UNAVAILABLE', retryable: false, outcomeKnown: true });
    mocks.utility.mockResolvedValue({ ok: false, reason: 'all_candidates_failed', attempts: [{ ...attempt, reason: 'http_error', httpStatus: 429 }] });
    expect(await callEvaluate(request, context)).toMatchObject({ ok: false, errorCode: 'UPSTREAM_UNAVAILABLE', retryable: true, outcomeKnown: true });
    mocks.utility.mockResolvedValue({ ok: false, reason: 'all_candidates_failed', attempts: [{ ...attempt, reason: 'http_error', httpStatus: 400 }] });
    expect(await callEvaluate(request, context)).toMatchObject({ ok: false, errorCode: 'UPSTREAM_UNAVAILABLE', retryable: false, outcomeKnown: true });
    mocks.utility.mockResolvedValue({ ok: false, reason: 'all_candidates_failed', attempts: [{ ...attempt, reason: 'http_error', httpStatus: 429, quotaExhausted: true }] });
    expect(await callEvaluate(request, context)).toMatchObject({ ok: false, errorCode: 'UPSTREAM_UNAVAILABLE', retryable: false, outcomeKnown: true });
    for (const failure of [
      { reason: 'timeout', attempts: [] },
      { reason: 'all_candidates_failed', attempts: [{ ...attempt, reason: 'http_error', httpStatus: 502 }] },
      { reason: 'all_candidates_failed', attempts: [{ ...attempt, reason: 'request_failed' }] },
    ]) {
      mocks.utility.mockResolvedValue({ ok: false, ...failure });
      expect(await callEvaluate(request, context)).toMatchObject({ ok: false, errorCode: 'SUBMISSION_OUTCOME_UNKNOWN', retryable: false, outcomeKnown: false });
    }
  });
  it('lists remote decision models only when include_remote is true and routes agent_device_id requests remotely', async () => {
    const remoteEntry = {
      id: 'remote-chat', provider_id: 'openai', agent_device_id: 'dev-mac', device_name: 'XDMacS',
      name: 'Remote Chat · OpenAI', source: 'remote', subscription: true, shared: false,
    };
    mocks.remoteList.mockResolvedValue([remoteEntry]);
    const localOnly = await callEvaluate({ action: 'list_models', api: 'decisions' }, context);
    expect(mocks.remoteList).not.toHaveBeenCalled();
    expect(localOnly).toMatchObject({ ok: true, models: [{ id: 'example-decision', source: 'cindy' }] });
    const withRemote = await callEvaluate({ action: 'list_models', api: 'decisions', include_remote: true }, context);
    expect(mocks.remoteList).toHaveBeenCalledOnce();
    expect(withRemote).toMatchObject({ ok: true, models: [{ id: 'example-decision', source: 'cindy' }, remoteEntry] });
    const answered = await callEvaluate({
      action: 'decisions', agent_device_id: 'dev-mac', provider_id: 'openai', model_id: 'remote-chat',
      questions: { ask: questions.ask }, state: 'hello',
    }, context);
    expect(answered).toMatchObject({ ok: true, agent_device_id: 'dev-mac', source: 'remote', answers: { ask: { noul: 0.8 } } });
    expect(mocks.remoteCall).toHaveBeenCalledOnce();
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(await callEvaluate({ action: 'rerank', agent_device_id: 'dev-mac', query: 'q', documents: ['d'] }, context))
      .toMatchObject({ ok: false, errorCode: 'INVALID_INPUT', outcomeKnown: true });
  });
});

const native: OwnDecisionModel = {
  ...subscription, id: 'gpt-6-luna', provider_id: 'test-openai',
  nativeAuth: 'subscription_pool', ...OPENAI_DECISION_EXECUTION,
};
const nativeRequest = {
  action: 'decisions' as const, provider_id: native.provider_id, model_id: 'chatgpt/gpt-6-luna',
  questions: { ask: { type: 'noul', instructions: 'Is it a request?' } }, state: 'Please send the report',
};
const nativeResponse = () => Response.json({
  model: 'gpt-6-luna', answers: [{ name: 'q0', type: 'predicate', probability: 0.9 }],
  usage: { input_tokens: 125, output_tokens: 0, input_tokens_details: { cached_tokens: 20, cache_write_tokens: 5 } },
});

it('dispatches native OAuth decisions using a lease and maps image, choice, score and real usage', async () => {
  mocks.own = [native];
  const lease = { account: {}, assertDispatchable: vi.fn(), running: vi.fn(), observeFailure: vi.fn(), release: vi.fn() };
  mocks.acquire.mockResolvedValue(lease);
  mocks.oauth.mockResolvedValue({ accessToken: 'fixture-oauth', canDispatch: () => true });
  const photo = await sharp({ create: { width: 1600, height: 256, channels: 3, background: 'red' } }).png().toBuffer();
  const readImage = vi.fn(async () => photo);
  mocks.fetch.mockImplementation(async (_url, _init, beforeDispatch) => {
    beforeDispatch();
    return Response.json({
      answers: [
        { name: 'q2', type: 'score', score: 1.25, confidence: 0.97, probabilities: [
          { value: 0, probability: 0 }, { value: 1, probability: 0.75 }, { value: 2, probability: 0.25 },
        ] },
        { name: 'q0', type: 'predicate', probability: 0.92 },
        { name: 'q1', type: 'choice', choice: 'task', confidence: 0.7, probabilities: [
          { value: 'task', probability: 0.85 }, { value: 'chat', probability: 0.15 },
        ] },
      ],
      usage: { input_tokens: 125, output_tokens: 0, input_tokens_details: { cached_tokens: 20, cache_write_tokens: 5 } },
    });
  });
  const result = await callEvaluate({
    ...nativeRequest,
    questions: {
      ask: { type: 'noul', instructions: 'Request?', criteria: { true: 'asks for action', false: 'just chat' } },
      kind: { type: 'choice', instructions: 'Choose', criteria: { task: 'Work', chat: 'Conversation' } },
      severity: { type: 'score', instructions: 'Severity?', criteria: ['low', 'normal', 'high'] },
    },
    state: [{ type: 'text', text: 'Review the image' }, { type: 'image_url', image_url: { url: '/photo.png' } }],
  }, { ...context, sessionId: 'test-task', readImage });
  expect(result).toEqual({
    ok: true, model: 'gpt-6-luna', provider_id: native.provider_id, source: 'own', estimated_cost: null,
    usage: { input_tokens: 125, output_tokens: 0, cached_tokens: 20, cache_write_tokens: 5 },
    answers: {
      ask: { type: 'noul', noul: 0.92 },
      kind: { type: 'choice', choice: 'task', confidence: 0.7, probabilities: { task: 0.85, chat: 0.15 } },
      severity: { type: 'score', score: 1.25, confidence: 0.97, probabilities: { 0: 0, 1: 0.75, 2: 0.25 }, legend: { 0: 'low', 1: 'normal', 2: 'high' } },
    },
  });
  expect(mocks.oauth).toHaveBeenCalledExactlyOnceWith('openai', lease.account);
  expect(lease.running).toHaveBeenCalledExactlyOnceWith(true);
  expect(lease.release).toHaveBeenCalledOnce();
  expect(readImage).toHaveBeenCalledExactlyOnceWith('/photo.png');
  const [url, init] = mocks.fetch.mock.calls[0];
  expect(url).toBe('https://api.openai.com/v1/decisions');
  expect(init).toMatchObject({ method: 'POST', redirect: 'error', signal: expect.any(AbortSignal), headers: { Authorization: 'Bearer fixture-oauth' } });
  const request = JSON.parse(init.body);
  expect(request).toEqual({
    model: 'gpt-6-luna',
    input: [{ role: 'user', content: [
      { type: 'input_text', text: 'Review the image' },
      { type: 'input_image', image_url: expect.stringMatching(/^data:image\/jpeg;base64,/) },
    ] }],
    questions: [
      { type: 'predicate', name: 'q0', instructions: 'Request?\nThe condition is true when: asks for action\nThe condition is false when: just chat' },
      { type: 'choice', name: 'q1', instructions: 'Choose', choices: [{ value: 'task', description: 'Work' }, { value: 'chat', description: 'Conversation' }] },
      { type: 'score', name: 'q2', instructions: 'Severity?', levels: [{ label: '0', description: 'low' }, { label: '1', description: 'normal' }, { label: '2', description: 'high' }] },
    ],
  });
  const sentImage = Buffer.from(request.input[0].content[1].image_url.split(',')[1], 'base64');
  expect((await sharp(sentImage).metadata()).width).toBe(1568);
  expect(mocks.recordUsage).toHaveBeenCalledExactlyOnceWith(
    { source: 'decisions', sessionId: 'test-task', providerId: native.provider_id, model: native.id, transport: 'openai-decisions' },
    { inputTokens: 100, outputTokens: 0, cacheReadTokens: 20, cacheCreateTokens: 5 },
  );
  expect(mocks.utility).not.toHaveBeenCalled();
});

it('dispatches native decisions using the selected agent API key and rejects box before reading it', async () => {
  mocks.own = [{ ...native, nativeAuth: 'api_key', agentKind: 'pi', subscription: false }];
  mocks.useKey.mockReturnValue('fixture-api-key');
  expect(await callEvaluate({ ...nativeRequest, questions: { box: { type: 'box', instructions: 'Find it' } } }, context))
    .toMatchObject({ ok: false, errorCode: 'INVALID_INPUT', outcomeKnown: true, message: expect.stringContaining('Cindy AI') });
  expect(mocks.useKey).not.toHaveBeenCalled();
  expect(mocks.fetch).not.toHaveBeenCalled();
  mocks.fetch.mockImplementation(async (_url, _init, beforeDispatch) => { beforeDispatch(); return nativeResponse(); });
  expect(await callEvaluate(nativeRequest, context)).toMatchObject({ ok: true, answers: { ask: { noul: 0.9 } } });
  expect(mocks.useKey).toHaveBeenNthCalledWith(1, native.provider_id, 'pi');
  expect(mocks.useKey).toHaveBeenNthCalledWith(2, native.provider_id, 'pi');
  expect(mocks.acquire).not.toHaveBeenCalled();
});

it.each(['stable', 'changed', 'stored key'])('uses the official connection authorization and billing headers (%s)', async variant => {
  mocks.own = [{ ...native, nativeAuth: 'api_key' }];
  const configured = {
    authorization: 'Bearer legacy-fixture', 'OPENAI-PROJECT': 'fixture-project',
    'openai-organization': 'fixture-org', host: 'ignored.invalid',
  };
  mocks.routeHeaders.mockReturnValue(configured);
  if (variant === 'stored key') mocks.useKey.mockReturnValue('stored-fixture');
  mocks.fetch.mockImplementation(async (_url, init, beforeDispatch) => {
    expect(init.headers).toEqual({
      Authorization: variant === 'stored key' ? 'Bearer stored-fixture' : 'Bearer legacy-fixture',
      'OpenAI-Project': 'fixture-project', 'OpenAI-Organization': 'fixture-org', 'Content-Type': 'application/json',
    });
    if (variant === 'changed') mocks.routeHeaders.mockReturnValue({ ...configured, 'OPENAI-PROJECT': 'other-project' });
    beforeDispatch();
    return nativeResponse();
  });
  const result = await callEvaluate(nativeRequest, context);
  expect(result).toMatchObject(variant === 'changed'
    ? { ok: false, errorCode: 'CONNECTION_UNAVAILABLE', outcomeKnown: true }
    : { ok: true });
});

it.each(['revoked credential', 'provider changed', 'failure before send', 'failure after send', 'HTTP 503'])(
  'preserves native submission outcome when %s', async failure => {
    mocks.own = [native];
    const lease = { account: {}, assertDispatchable: vi.fn(), running: vi.fn(), observeFailure: vi.fn(), release: vi.fn() };
    mocks.acquire.mockResolvedValue(lease);
    mocks.oauth.mockResolvedValue({ accessToken: 'fixture-oauth', canDispatch: () => failure !== 'revoked credential' });
    mocks.fetch.mockImplementation(async (_url, _init, beforeDispatch) => {
      if (failure === 'failure before send') throw new Error('fixture-oauth');
      if (failure === 'provider changed') mocks.own = [{ ...subscription, id: native.id, provider_id: native.provider_id }];
      beforeDispatch();
      if (failure === 'failure after send') throw new Error('fixture-oauth');
      return Response.json({ error: { message: 'fixture-oauth' } }, { status: 503 });
    });
    const unknown = failure === 'failure after send' || failure === 'HTTP 503';
    const result = await callEvaluate(nativeRequest, context);
    expect(result).toMatchObject({
      ok: false, outcomeKnown: !unknown, retryable: false,
      errorCode: unknown ? 'SUBMISSION_OUTCOME_UNKNOWN' : failure === 'provider changed' ? 'MODEL_NOT_AUTHORIZED' : 'CONNECTION_UNAVAILABLE',
    });
    expect(JSON.stringify(result)).not.toContain('fixture-oauth');
    expect(lease.release).toHaveBeenCalledOnce();
    expect(mocks.fetch).toHaveBeenCalledOnce();
  },
);
describe('decisions with a configured System One model', () => {
  const systemOne: OwnDecisionModel = {
    ...subscription, id: 'system-one-local', provider_id: 'local-system-one', name: 'System One · Local System One',
    modelName: 'System One', group: 'Local System One', nativeAuth: 'systemone', nativeAuthMode: 'api_key',
    nativeEndpoint: 'http://127.0.0.1/v1/systemone',
    execution_mode: 'native', capabilities: { images: true, box: false, max_questions: 400 },
  };
  const questions = {
    ask: { type: 'noul', instructions: 'Request?', criteria: { true: 'asks for action', false: 'just chat' } },
    kind: { type: 'choice', instructions: 'Choose', criteria: { refund: 'Refund', other: 'Other' } },
    severity: { type: 'score', instructions: 'Severity?', criteria: ['low', 'normal', 'high'] },
  };
  const request = {
    action: 'decisions' as const, model_id: systemOne.id, provider_id: systemOne.provider_id,
    questions, state: 'Please refund order 42',
  };
  const reply = () => Response.json({
    answers: [
      { name: 'q0', type: 'predicate', probability: 0.86 },
      { name: 'q1', type: 'choice', choice: 'refund', confidence: 0.9, probabilities: [
        { value: 'refund', probability: 0.9 }, { value: 'other', probability: 0.1 },
      ] },
      { name: 'q2', type: 'score', score: 1.75, confidence: 0.8, probabilities: [
        { value: 0, probability: 0 }, { value: 1, probability: 0.25 }, { value: 2, probability: 0.75 },
      ] },
    ],
  });

  it('lists the model with own source and native capabilities without leaking routing details', async () => {
    mocks.own = [systemOne];
    const listed = await callEvaluate({ action: 'list_models', api: 'decisions' }, context);
    expect(listed).toMatchObject({ ok: true, models: [
      { id: 'example-decision', provider_id: 'xd', source: 'cindy' },
      { id: systemOne.id, provider_id: systemOne.provider_id, name: systemOne.name, source: 'own', subscription: true,
        execution_mode: 'native', capabilities: { images: true, box: false, max_questions: 400 } },
    ] });
    expect((listed.models as object[])[1]).not.toHaveProperty('nativeAuth');
    expect((listed.models as object[])[1]).not.toHaveProperty('nativeEndpoint');
    expect((listed.models as object[])[1]).not.toHaveProperty('nativeAuthMode');
  });

  it('dispatches to the configured /v1/systemone endpoint with only that provider key and maps every answer type', async () => {
    mocks.own = [systemOne];
    mocks.useKey.mockReturnValue('fixture-system-one-key');
    mocks.fetch.mockImplementation(async (url, init, beforeDispatch) => {
      expect(url).toBe('http://127.0.0.1/v1/systemone');
      expect(init).toMatchObject({ method: 'POST', redirect: 'error', headers: {
        Authorization: 'Bearer fixture-system-one-key', 'Content-Type': 'application/json',
      } });
      beforeDispatch();
      return reply();
    });
    const result = await callEvaluate(request, context);
    expect(result).toEqual({
      ok: true, model: systemOne.id, provider_id: systemOne.provider_id, source: 'own', usage: null, estimated_cost: null,
      answers: {
        ask: { type: 'noul', noul: 0.86 },
        kind: { type: 'choice', choice: 'refund', confidence: 0.9, probabilities: { refund: 0.9, other: 0.1 } },
        severity: { type: 'score', score: 1.75, confidence: 0.8, probabilities: { 0: 0, 1: 0.25, 2: 0.75 }, legend: { 0: 'low', 1: 'normal', 2: 'high' } },
      },
    });
    expect(mocks.useKey).toHaveBeenNthCalledWith(1, systemOne.provider_id, systemOne.agentKind);
    expect(mocks.useKey).toHaveBeenNthCalledWith(2, systemOne.provider_id, systemOne.agentKind);
    expect(mocks.routeHeaders).toHaveBeenCalledWith(systemOne);
    const sent = JSON.parse(mocks.fetch.mock.calls[0][1].body);
    expect(sent).toEqual({
      model: systemOne.id, input: 'Please refund order 42',
      questions: [
        { type: 'predicate', name: 'q0', instructions: 'Request?\nThe condition is true when: asks for action\nThe condition is false when: just chat' },
        { type: 'choice', name: 'q1', instructions: 'Choose', choices: [{ value: 'refund', description: 'Refund' }, { value: 'other', description: 'Other' }] },
        { type: 'score', name: 'q2', instructions: 'Severity?', levels: [{ label: '0', description: 'low' }, { label: '1', description: 'normal' }, { label: '2', description: 'high' }] },
      ],
    });
    expect(mocks.utility).not.toHaveBeenCalled();
    expect(mocks.pricing).not.toHaveBeenCalled();
    expect(mocks.billing).not.toHaveBeenCalled();
    expect(mocks.acquire).not.toHaveBeenCalled();
    expect(mocks.oauth).not.toHaveBeenCalled();
    expect(mocks.recordUsage).not.toHaveBeenCalled();
  });

  it('does not read or send stored credentials for a no-auth System One provider', async () => {
    const noAuth = { ...systemOne, nativeAuthMode: 'none' as const };
    mocks.own = [noAuth];
    mocks.useKey.mockReturnValue('stale-stored-key');
    mocks.routeHeaders.mockReturnValue({ Authorization: 'Bearer stale-route-key', 'OpenAI-Project': 'stale-project' });
    mocks.fetch.mockImplementation(async (url, init, beforeDispatch) => {
      expect(url).toBe('http://127.0.0.1/v1/systemone');
      expect(init).toMatchObject({ method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' } });
      expect(init.headers).not.toHaveProperty('Authorization');
      expect(init.headers).not.toHaveProperty('OpenAI-Project');
      beforeDispatch();
      return reply();
    });
    const result = await callEvaluate(request, context);
    expect(result).toMatchObject({ ok: true, model: systemOne.id, source: 'own', answers: { ask: { noul: 0.86 } } });
    expect(mocks.useKey).not.toHaveBeenCalled();
    expect(mocks.routeHeaders).not.toHaveBeenCalled();
    expect(mocks.fetch).toHaveBeenCalledOnce();
  });

  it('requires a credential for an api-key System One provider before sending', async () => {
    mocks.own = [systemOne];
    mocks.useKey.mockReturnValue(undefined);
    mocks.routeHeaders.mockReturnValue(undefined);
    expect(await callEvaluate(request, context))
      .toMatchObject({ ok: false, errorCode: 'CONNECTION_UNAVAILABLE', outcomeKnown: true });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it.each([
    [400, 'INVALID_INPUT', false, true],
    [401, 'CONNECTION_UNAVAILABLE', false, true],
    [403, 'MODEL_NOT_AUTHORIZED', false, true],
    [404, 'MODEL_NOT_FOUND', false, true],
    [429, 'UPSTREAM_UNAVAILABLE', true, true],
    [503, 'SUBMISSION_OUTCOME_UNKNOWN', false, false],
  ])('maps System One HTTP %s to %s without replaying', async (status, errorCode, retryable, outcomeKnown) => {
    mocks.own = [systemOne];
    mocks.useKey.mockReturnValue('fixture-system-one-key');
    mocks.fetch.mockResolvedValue(Response.json({ error: { message: 'fixture-system-one-key rejected' } }, { status: Number(status) }));
    const result = await callEvaluate(request, context);
    expect(result).toMatchObject({ ok: false, errorCode, retryable, outcomeKnown });
    expect(JSON.stringify(result)).not.toContain('fixture-system-one-key');
    expect(mocks.fetch).toHaveBeenCalledOnce();
  });

  it('rechecks the configured provider, endpoint and credential right before dispatch', async () => {
    mocks.own = [systemOne];
    mocks.useKey.mockReturnValue('fixture-system-one-key');
    mocks.fetch.mockImplementation(async (_url, _init, beforeDispatch) => {
      mocks.own = [{ ...systemOne, nativeEndpoint: 'http://127.0.0.1/other/systemone' }];
      beforeDispatch();
      return reply();
    });
    expect(await callEvaluate(request, context))
      .toMatchObject({ ok: false, errorCode: 'MODEL_NOT_AUTHORIZED', outcomeKnown: true });
    expect(mocks.fetch).toHaveBeenCalledOnce();

    mocks.own = [systemOne];
    mocks.useKey.mockReturnValue('fixture-system-one-key');
    mocks.fetch.mockReset();
    mocks.fetch.mockImplementation(async (_url, _init, beforeDispatch) => {
      mocks.useKey.mockReturnValue('fixture-other-key');
      beforeDispatch();
      return reply();
    });
    expect(await callEvaluate(request, context))
      .toMatchObject({ ok: false, errorCode: 'CONNECTION_UNAVAILABLE', outcomeKnown: true });
    expect(mocks.fetch).toHaveBeenCalledOnce();
  });

  it('keeps auto-selecting the gateway model when the model is omitted even with a System One model configured', async () => {
    mocks.own = [systemOne];
    mocks.fetch.mockResolvedValue(Response.json({ answers: { ask: { type: 'noul', noul: 1 } }, usage: { input_tokens: 1, output_tokens: 0 } }));
    expect(await callEvaluate({ action: 'decisions', questions: { ask: questions.ask }, state: 's' }, context)).toMatchObject({ ok: true });
    expect(mocks.fetch.mock.calls[0][0]).toBe('https://gateway.invalid/api/alpha/decisions');
    expect(mocks.useKey).not.toHaveBeenCalled();
  });
});

describe('evaluate', () => {
  it('lists local enabled models without any network call', async () => {
    expect(await callEvaluate({ action: 'list_models', api: 'rerank' }, context)).toEqual({ ok: true, models: [{ id: 'example-rerank', provider_id: 'xd', name: 'example-rerank' }], guide: expect.any(Array) });
    mocks.models[1].availability = 'requires_payment';
    expect(await callEvaluate({ action: 'list_models', api: 'rerank' }, context)).toMatchObject({ models: [] });
    mocks.models[1].availability = 'available'; mocks.gateway = false;
    expect(await callEvaluate({ action: 'list_models', api: 'rerank' }, context)).toMatchObject({ models: [] });
    expect(mocks.fetch).not.toHaveBeenCalled(); expect(mocks.pricing).not.toHaveBeenCalled();
  });
  it.each(['decisions', 'rerank'] as const)('rejects a hidden %s model before dispatch', async api => {
    const id = api === 'decisions' ? 'example-decision' : 'example-rerank';
    setModelVisibilityMirror({ [`claude-code:xd:${id}`]: false });
    expect(listEvaluationModels(api, { includeHidden: true })).toMatchObject([{ id }]);
    expect(await callEvaluate({ action: 'list_models', api }, context)).toMatchObject({ ok: true, models: [] });
    expect(await callEvaluate({ action: api, model_id: id }, context)).toMatchObject({ errorCode: 'MODEL_NOT_AUTHORIZED', outcomeKnown: true });
    expect(mocks.fetch).not.toHaveBeenCalled();
    setModelVisibilityMirror({ [`claude-code:xd:${id}`]: true });
    expect(await callEvaluate({ action: 'list_models', api }, context)).toMatchObject({ models: [{ id }] });
  });
  it('uses the root decisions path and preserves answers with missing-price null', async () => {
    mocks.fetch.mockResolvedValue(Response.json({ model: 'example-decision', answers: { q: true }, usage: { input_tokens: 4, output_tokens: 1 } }));
    const result = await callEvaluate({ action: 'decisions', questions: { q: { type: 'noul', instructions: 'Check' } }, state: 'state' }, context);
    expect(mocks.fetch.mock.calls[0][0]).toBe('https://gateway.invalid/api/alpha/decisions');
    expect(result).toMatchObject({ ok: true, answers: { q: true }, estimated_cost: null });
  });
  it('charges rerank total_tokens as input, respecting explicit zero output price and discount', async () => {
    mocks.pricing.mockResolvedValue({ xd: { 'example-rerank': { providerId: 'xd', modelId: 'example-rerank', currency: 'CNY', source: 'gateway', approximate: false, inputPerMtok: 1, outputPerMtok: 0, costDiscount: 0.5 } } });
    mocks.fetch.mockResolvedValue(Response.json({ model: 'example-rerank', results: [{ index: 0, relevance_score: 0.9, document: { text: 'private text' } }], usage: { total_tokens: 100 } }));
    const result = await callEvaluate({ action: 'rerank', query: 'question', documents: ['private text'] }, context);
    expect(mocks.fetch.mock.calls[0][0]).toBe('https://gateway.invalid/v1/rerank');
    expect(result).toMatchObject({ ok: true, results: [{ index: 0, relevance_score: 0.9 }], estimated_cost: { amount: 0.00005, currency: 'CNY' } });
    expect(JSON.stringify(result)).not.toContain('private text');
    expect(mocks.billing).toHaveBeenCalledWith({ amount: 0.00005, currency: 'CNY' });
  });
  it('settles a successful header bill once instead of the token estimate', async () => {
    mocks.pricing.mockResolvedValue({ xd: { 'example-rerank': { providerId: 'xd', modelId: 'example-rerank', currency: 'CNY', source: 'gateway', approximate: false, inputPerMtok: 1, outputPerMtok: 0 } } });
    mocks.fetch.mockResolvedValue(Response.json({ results: [{ index: 0, relevance_score: 0.9 }], usage: { total_tokens: 100 } }, {
      headers: { 'X-Nova-AIGateway-Billing': Buffer.from(JSON.stringify({ cost: 0.1 })).toString('base64url') },
    }));
    expect(await callEvaluate({ action: 'rerank', query: 'q', documents: ['d'] }, context))
      .toMatchObject({ ok: true, estimated_cost: { amount: 0.0001, currency: 'CNY' } });
    expect(mocks.billing).toHaveBeenCalledExactlyOnceWith({ amount: 0.1, currency: 'CNY' });
  });
  it.each([[400, 'INVALID_INPUT', false], [403, 'MODEL_NOT_AUTHORIZED', false], [404, 'MODEL_NOT_FOUND', false], [429, 'UPSTREAM_UNAVAILABLE', true]])('maps HTTP %s without replay', async (status, code, retryable) => {
    mocks.fetch.mockResolvedValue(Response.json({ error: { message: 'rejected fake-test-key' } }, { status: Number(status) }));
    expect(await callEvaluate({ action: 'rerank', query: 'q', documents: ['d'] }, context)).toMatchObject({ ok: false, errorCode: code, retryable, outcomeKnown: true, message: 'rejected [redacted]' });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });
  it.each([500, 502, 503, 504])('does not invite replay after HTTP %s', async status => {
    mocks.fetch.mockResolvedValue(Response.json({ error: { message: 'upstream failed' } }, { status }));
    expect(await callEvaluate({ action: 'rerank', query: 'q', documents: ['d'] }, context))
      .toMatchObject({ errorCode: 'UPSTREAM_UNAVAILABLE', outcomeKnown: false, retryable: false,
        message: 'upstream failed；请求可能已执行，请勿自动重提' });
    expect(mocks.fetch).toHaveBeenCalledOnce();
  });
  it('does not replay uncertain submissions', async () => {
    mocks.fetch.mockRejectedValue(new Error('connection reset'));
    expect(await callEvaluate({ action: 'rerank', query: 'q', documents: ['d'] }, context)).toMatchObject({ errorCode: 'SUBMISSION_OUTCOME_UNKNOWN', outcomeKnown: false, retryable: false });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });
  it('rejects malformed input before submitting', async () => {
    expect(await callEvaluate({ action: 'rerank', query: 'q', documents: ['d'], top_n: 2 }, context)).toMatchObject({ errorCode: 'INVALID_INPUT', outcomeKnown: true });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});

it('normalizes authorized WebP images and limits the minimum size to typesafe models', async () => {
  const state = [{ type: 'image_url', image_url: { url: '/example/image.webp' } }];
  const request = { action: 'decisions' as const, questions: { q: { type: 'noul', instructions: 'Check' } }, state };
  const image = await sharp({ create: { width: 256, height: 256, channels: 3, background: '#336699' } }).webp().toBuffer();
  const readImage = vi.fn(async () => image);
  mocks.fetch.mockResolvedValue(Response.json({ answers: { q: true }, usage: { input_tokens: 10, output_tokens: 0 } }));
  expect(await callEvaluate(request, { ...context, readImage })).toMatchObject({ ok: true });
  expect(readImage).toHaveBeenCalledWith('/example/image.webp');
  const sent = JSON.parse(mocks.fetch.mock.calls[0][1].body);
  expect(sent.state[0].image_url.url).toMatch(/^data:image\/jpeg;base64,/);
  expect(state[0].image_url.url).toBe('/example/image.webp');
  mocks.fetch.mockClear();
  const tiny = await sharp(image).resize(128, 128).png().toBuffer();
  mocks.fetch.mockResolvedValue(Response.json({ answers: { q: true }, usage: { input_tokens: 10, output_tokens: 0 } }));
  expect(await callEvaluate(request, { ...context, readImage: async () => tiny })).toMatchObject({ ok: true });
  mocks.fetch.mockClear();
  mocks.models[0].id = 'typesafe/jev-1.14';
  expect(await callEvaluate(request, { ...context, readImage: async () => tiny })).toMatchObject({ errorCode: 'INVALID_INPUT', outcomeKnown: true });
  expect(mocks.fetch).not.toHaveBeenCalled();
});
it('bounds successful response bodies and does not retry when the result cannot be read', async () => {
  mocks.fetch.mockResolvedValue(new Response('x'.repeat(8 * 1024 * 1024 + 1)));
  expect(await callEvaluate({ action: 'rerank', query: 'q', documents: ['d'] }, context)).toMatchObject({ errorCode: 'SUBMISSION_OUTCOME_UNKNOWN', outcomeKnown: false });
  expect(mocks.fetch).toHaveBeenCalledTimes(1);
});

it('settles a confirmed header charge even if the successful body is malformed', async () => {
  mocks.fetch.mockResolvedValue(new Response('invalid json', { headers: { 'X-Nova-AIGateway-Billing': Buffer.from(JSON.stringify({ cost: 0.1 })).toString('base64url') } }));
  expect(await callEvaluate({ action: 'rerank', query: 'q', documents: ['d'] }, context)).toMatchObject({ outcomeKnown: false });
  expect(mocks.billing).toHaveBeenCalledOnce();
});
it('does not claim the outcome is known when an account change hides a submitted result', async () => {
  mocks.fetch.mockImplementation(async () => { mocks.generation = 2; return Response.json({ answers: { q: true }, usage: { input_tokens: 1, output_tokens: 0 } }); });
  expect(await callEvaluate({ action: 'decisions', questions: { q: { type: 'noul', instructions: 'check' } }, state: 'text' }, context))
    .toMatchObject({ errorCode: 'ACCOUNT_CHANGED', outcomeKnown: false, retryable: false });
  expect(mocks.fetch).toHaveBeenCalledOnce();
});

it('retains the sanitized 401 explanation when credential recovery cannot replace the key', async () => {
  mocks.fetch.mockResolvedValue(Response.json({ error: { message: 'expired fake-test-key' } }, { status: 401 }));
  expect(await callEvaluate({ action: 'rerank', query: 'q', documents: ['d'] }, context)).toMatchObject({ errorCode: 'CONNECTION_UNAVAILABLE', message: expect.stringContaining('expired [redacted]'), outcomeKnown: true });
  expect(mocks.fetch).toHaveBeenCalledOnce();
});
