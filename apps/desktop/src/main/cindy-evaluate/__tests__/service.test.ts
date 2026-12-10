import sharp from 'sharp';
import { setModelVisibilityMirror } from '../../maker-host/model-visibility-mirror.js';
import { parseGatewayMediaBillingHeader } from '../../usage/gatewayMediaBillingHeader.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  fetch: vi.fn(), pricing: vi.fn(), billing: vi.fn(), refresh: vi.fn(),
  models: [{ id: 'example-decision', mode: 'evaluation', availability: 'available' }, { id: 'example-rerank', mode: 'rerank', availability: 'available' }],
  access: { disabledModels: {} as Record<string, boolean>, disabledProviders: {} as Record<string, boolean> },
  gateway: true, generation: 1, utility: vi.fn(),
  own: [] as Array<{ id: string; provider_id: string; name: string; source: 'own'; subscription: boolean; agentKind: string }>,
  remoteList: vi.fn(async () => [] as Array<Record<string, unknown>>),
  remoteCall: vi.fn(async () => ({ ok: true, model: 'remote-chat', provider_id: 'openai', agent_device_id: 'dev-mac', source: 'remote', answers: { ask: { type: 'noul', noul: 0.8 } }, usage: null, estimated_cost: null })),
}));
vi.mock('../ownModels.js', () => ({ listOwnDecisionModels: () => mocks.own }));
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
const context = { assertCurrent: () => {}, readImage: vi.fn() };
beforeEach(() => {
  setModelVisibilityMirror({});
  installEvaluationRuntime(evaluationService);
  mocks.fetch.mockReset(); mocks.pricing.mockReset().mockResolvedValue(null); mocks.billing.mockClear();
  mocks.generation = 1; mocks.gateway = true; mocks.access.disabledProviders = {}; mocks.access.disabledModels = {};
  mocks.models[0].id = 'example-decision';
  mocks.models.forEach(model => { model.availability = 'available'; });
  mocks.own = []; mocks.utility.mockReset();
  mocks.remoteList.mockReset().mockResolvedValue([]);
  mocks.remoteCall.mockReset().mockResolvedValue({ ok: true, model: 'remote-chat', provider_id: 'openai', agent_device_id: 'dev-mac', source: 'remote', answers: { ask: { type: 'noul', noul: 0.8 } }, usage: null, estimated_cost: null });
});
const subscription = { id: 'example-chat', provider_id: 'example-subscription', name: 'Example Chat · Example Plan', source: 'own' as const, subscription: true, agentKind: 'codex' };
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
