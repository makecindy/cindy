import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collectScheduleChanges, scheduleChangesSent } from '../test-support/schedule-changes.js';

import type { OwnDecisionModel } from '../../../desktop/src/main/cindy-evaluate/ownModelsCore.js';
import type { UtilityTextResult } from '../../../desktop/src/shared/utilityTextResult.js';
import { hostGatewayMediaBilling } from '../agent/gateway-media-billing.js';
import { collectTodaySpendPushes } from '../test-support/today-spend-pushes.js';
import { createHostPluginEvaluation, HOST_EVALUATION_UNSUPPORTED } from './pluginCindyEvaluateCore.js';
import { decider, embedModel, ownerA, reranker, textModelFixture } from './pluginCindyTextModels.fixture.js';

const question = { ask: { type: 'noul', instructions: 'Is it a request?' } };
const decide = { kind: 'decisions', model: decider, questions: question, state: 'Send me the weekly report', callId: 'call-1' };

test('embed_text goes to the Cindy gateway, records the usage receipt and charges nothing locally', async t => {
  const f = await textModelFixture(t);
  const result = await f.send({ kind: 'embed_text', texts: ['alpha', 'beta'], callId: 'call-1' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.model, embedModel);
  assert.deepEqual(result.embeddings, [[0, 0.5, 0.25], [1, 0.5, 0.25]]);
  assert.equal(result.dim, 3);
  assert.deepEqual(f.gw.posts, ['/v1/embeddings']);
  assert.deepEqual(f.gw.auths, ['Bearer fixture-gateway-key']);
  assert.deepEqual(f.gw.bodies[0]?.input, ['alpha', 'beta']);
  assert.deepEqual(f.a.receipts(), [{ source: 'embedding-index', model: embedModel, inputTokens: 7, transport: 'embeddings' }]);
  assert.equal(f.a.charged(), 0);
  assert.equal(f.a.sessionCost('task-1'), 0);
});

test('embed_text is refused before any network call when the plugin did not declare it', async t => {
  const undeclared = await textModelFixture(t, { embedDeclared: false });
  const refused = await undeclared.send({ kind: 'embed_text', texts: ['alpha'] });
  assert.equal(refused.errorCode, 'PERMISSION_DENIED');
  assert.deepEqual(undeclared.gw.posts, []);
});

test('embed_text is refused before any network call when nobody is signed in', async t => {
  const signedOut = await textModelFixture(t);
  signedOut.state.signedIn = false;
  const result = await signedOut.send({ kind: 'embed_text', texts: ['alpha'] });
  assert.equal(result.ok, false);
  assert.deepEqual(signedOut.gw.posts, []);
});

test('a rejected gateway key on embed_text is reported once so the Host can rotate it', async t => {
  const f = await textModelFixture(t);
  f.gw.status = 401;
  const result = await f.send({ kind: 'embed_text', texts: ['alpha'] });
  assert.equal(result.ok, false);
  assert.ok(f.gw.posts.length >= 1);
  assert.deepEqual([...new Set(f.state.rejected)], ['fixture-gateway-key']);
  assert.doesNotMatch(String(result.message), /fixture-gateway-key/, 'the gateway key never reaches the plugin');
});

test('a profile handed to Desktop mid-embed still returns vectors but writes no usage receipt', async t => {
  const f = await textModelFixture(t);
  const gate = f.holdGateway();
  const pending = f.send({ kind: 'embed_text', texts: ['alpha'] });
  await f.reachedGateway(pending);
  f.holdProfile();
  gate.open();
  const result = await pending;
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(f.a.receipts(), []);
});

test('decisions through the gateway are billed to the task that asked for them', async t => {
  const f = await textModelFixture(t);
  const result = await f.send(decide);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.model, decider);
  assert.deepEqual(result.answers, { ask: { p: 0.9 } });
  assert.deepEqual(f.gw.posts, ['/api/alpha/decisions']);
  assert.deepEqual(f.gw.bodies[0], { model: decider, questions: question, state: 'Send me the weekly report' });
  assert.equal(f.a.sessionCost('task-1'), 0.03);
  assert.equal(f.a.charged(), 0.03);
});

test('a paid plugin decision refreshes today\'s spend once for its account', async t => {
  const f = await textModelFixture(t);
  const pushes = collectTodaySpendPushes(cleanup => t.after(cleanup));
  assert.equal((await f.send(decide)).ok, true);
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].ownerStamp?.dataOwnerId, ownerA);
  assert.equal(pushes[0].payload.money.amount, f.a.charged());
});

test('rerank through the gateway returns ordered results and bills the task', async t => {
  const f = await textModelFixture(t);
  const result = await f.send({ kind: 'rerank', model: reranker, query: 'refund', documents: ['price', 'refund'], callId: 'call-1' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.results, [{ index: 1, relevance_score: 0.9 }, { index: 0, relevance_score: 0.1 }]);
  assert.deepEqual(f.gw.posts, ['/v1/rerank']);
  assert.equal(f.a.sessionCost('task-1'), 0.02);
});

test('list_models shows gateway models and refuses remote devices instead of silently dropping them', async t => {
  const f = await textModelFixture(t);
  const listed = await f.send({ kind: 'list_models', api: 'decisions' });
  assert.equal(listed.ok, true, JSON.stringify(listed));
  assert.deepEqual((listed.models as Array<Record<string, unknown>>).map(m => [m.model, m.source]), [[decider, 'cindy']]);
  const reranks = await f.send({ kind: 'list_models', api: 'rerank' });
  assert.deepEqual((reranks.models as Array<Record<string, unknown>>).map(m => m.model), [reranker]);

  const remoteList = await f.send({ kind: 'list_models', api: 'decisions', includeRemote: true });
  assert.equal(remoteList.errorCode, 'UNSUPPORTED_CAPABILITY');
  assert.equal(remoteList.message, HOST_EVALUATION_UNSUPPORTED.remote);
  const remoteCall = await f.send({ ...decide, agentDeviceId: 'device-2', providerId: 'openai' });
  assert.equal(remoteCall.errorCode, 'UNSUPPORTED_CAPABILITY');
  assert.equal(remoteCall.outcomeKnown, true);
  assert.deepEqual(f.gw.posts, []);
  assert.equal(f.a.charged(), 0);
});

test('a plugin without user approval for decisions or rerank cannot call them', async t => {
  const f = await textModelFixture(t, { approved: [] });
  for (const payload of [decide, { kind: 'rerank', model: reranker, query: 'q', documents: ['a'] }, { kind: 'list_models', api: 'decisions' }]) {
    const result = await f.send(payload);
    assert.equal(result.errorCode, 'PERMISSION_DENIED', JSON.stringify(payload));
  }
  assert.deepEqual(f.gw.posts, []);
});

test('a profile held by Desktop stops decisions before anything is sent or charged', async t => {
  const held = await textModelFixture(t);
  held.holdProfile();
  const refused = await held.send(decide);
  assert.equal(refused.ok, false);
  assert.equal(refused.outcomeKnown, true);
  assert.deepEqual(held.gw.posts, []);
  assert.equal(held.a.charged(), 0);
});

test('a closed plugin page stops decisions before anything is sent', async t => {
  const closed = await textModelFixture(t);
  closed.state.live = false;
  const result = await closed.send(decide);
  assert.equal(result.errorCode, 'PAGE_UNAVAILABLE');
  assert.equal(result.outcomeKnown, true);
  assert.deepEqual(closed.gw.posts, []);
});

test('a profile handed to Desktop mid-call writes no spend and reports the outcome as unknown', async t => {
  const f = await textModelFixture(t);
  const gate = f.holdGateway();
  const pending = f.send(decide);
  await f.reachedGateway(pending);
  f.holdProfile();
  gate.open();
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.outcomeKnown, false);
  assert.match(String(result.message), /请勿自动重提/);
  assert.equal(f.a.sessionCost('task-1'), 0);
  assert.equal(f.a.charged(), 0);
});

test('a hold that Desktop releases again mid-call still writes no spend from the old handle', async t => {
  const f = await textModelFixture(t);
  const gate = f.holdGateway();
  const pending = f.send(decide);
  await f.reachedGateway(pending);
  f.holdProfile();
  f.releaseProfile();
  gate.open();
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.outcomeKnown, false);
  assert.equal(f.a.sessionCost('task-1'), 0);
  assert.equal(f.a.charged(), 0);
});

test('a paid plugin decision in an automation announces that automation once', async t => {
  const f = await textModelFixture(t);
  const changes = collectScheduleChanges(cleanup => t.after(cleanup));
  f.a.db.prepare("UPDATE messages SET agent_meta = ? WHERE id = 'message-1'")
    .run(JSON.stringify({ origin: { kind: 'scheduler', scheduleId: 'schedule-1', runId: 'run-1' } }));
  assert.equal((await f.send(decide)).ok, true);
  await scheduleChangesSent();
  assert.deepEqual(changes.map(change => change.scheduleId), ['schedule-1']);
});

test('task billing refreshes the reply turn cost through the captured writer and keeps the caller guard', async t => {
  const f = await textModelFixture(t);
  const result = await f.send(decide);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(f.a.sessionCost('task-1'), 0.03);
  assert.notDeepEqual(f.replyTurnCost(), {}, 'the reply carries the refreshed turn cost');

  const guarded: string[] = [];
  const sent: Array<() => void> = [];
  const recorder = await hostGatewayMediaBilling({
    billingCurrency: async () => 'CNY',
    assertProfileWritable: () => guarded.push('writer'),
  })({
    model: decider,
    db: { ...f.client, tx: async (name: string, args: unknown, transferList?: unknown[], preSend?: () => void) => {
      sent.push(preSend!);
      return f.client.tx(name, args, transferList, preSend);
    } } as typeof f.client,
    preSend: () => guarded.push('caller'),
    estimatedBilling: () => null,
  });
  await recorder(new Response('{}', { status: 200, headers: {
    'X-Nova-AIGateway-Billing': Buffer.from(JSON.stringify({ cost: 0.01, model: decider })).toString('base64url') } }));
  recorder.finish();
  assert.equal(sent.length, 1);
  assert.deepEqual(guarded, ['writer', 'caller', 'writer'],
    'the durable write entry check stays, and the dispatch guard runs the caller guard and checks the writer again');
});

for (const release of [false, true]) {
  test(`a profile ${release ? 'handed to Desktop and released again' : 'handed to Desktop'} while billing reads back the turn leaves the old handle unwritten`, async t => {
    const f = await textModelFixture(t);
    f.queries.before = sql => {
      if (!sql.includes("a.role = 'assistant'")) return;
      f.queries.before = null;
      f.holdProfile();
      if (release) f.releaseProfile();
    };
    await f.send(decide);
    assert.equal(f.queries.before, null, 'the hold landed during the turn read-back');
    assert.equal(f.a.sessionCost('task-1'), 0.03, 'the spend written before the hand-off stays');
    assert.deepEqual(f.replyTurnCost(), {}, 'no turn-cost write reaches the database after the hand-off');
  });
}

test('a rejected gateway key is reported, redacted from the message and not retried with the same key', async t => {
  const f = await textModelFixture(t);
  f.gw.status = 401;
  const result = await f.send(decide);
  assert.equal(result.errorCode, 'CONNECTION_UNAVAILABLE');
  assert.doesNotMatch(String(result.message), /fixture-gateway-key/);
  assert.match(String(result.message), /\[redacted\]/);
  assert.deepEqual(f.gw.posts, ['/api/alpha/decisions']);
  assert.deepEqual(f.state.rejected, ['fixture-gateway-key']);
});

const own = (id: string, executionMode: 'native' | 'llm_simulated'): OwnDecisionModel => ({
  id, provider_id: 'openai', name: id, source: 'own', subscription: executionMode === 'native', agentKind: 'codex',
  execution_mode: executionMode, capabilities: { images: executionMode === 'native', box: false, max_questions: 8 },
});

test('an approved plugin lists and selects a configured System One model through the local /v1/systemone route without gateway billing', async t => {
  const f = await textModelFixture(t, { systemOne: {} });
  const listed = await f.send({ kind: 'list_models', api: 'decisions' });
  assert.equal(listed.ok, true, JSON.stringify(listed));
  assert.deepEqual((listed.models as Array<Record<string, unknown>>).find(model => model.model === 'system-one-local'), {
    model: 'system-one-local', providerId: 'local-system-one', name: 'System One · Local System One',
    source: 'own', subscription: false, execution_mode: 'native',
    capabilities: { images: true, box: false, max_questions: 400 },
  });
  const result = await f.send({
    kind: 'decisions', model: 'system-one-local', providerId: 'local-system-one', callId: 'call-1',
    questions: {
      ask: { type: 'noul', instructions: 'Request?', criteria: { true: 'asks for action', false: 'just chat' } },
      kind: { type: 'choice', instructions: 'Kind', criteria: { refund: 'Refund', other: 'Other' } },
      urgency: { type: 'score', instructions: 'Urgency', criteria: ['low', 'normal', 'high'] },
    },
    state: 'Please refund order 42',
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.model, 'system-one-local');
  assert.equal(result.source, 'own');
  assert.equal(result.estimatedCost, null);
  assert.deepEqual(result.answers, {
    ask: { type: 'noul', noul: 0.86 },
    kind: { type: 'choice', choice: 'refund', confidence: 0.9, probabilities: { refund: 0.9, other: 0.1 } },
    urgency: { type: 'score', score: 1.75, confidence: 0.8, probabilities: { 0: 0, 1: 0.25, 2: 0.75 },
      legend: { 0: 'low', 1: 'normal', 2: 'high' } },
  });
  assert.deepEqual(f.gw.posts, ['/v1/systemone']);
  assert.deepEqual(f.gw.auths, ['Bearer fixture-system-one-key']);
  assert.deepEqual(f.gw.bodies[0], {
    model: 'system-one-local',
    state: 'Please refund order 42',
    questions: {
      q0: { type: 'noul', instructions: 'Request?', criteria: { true: 'asks for action', false: 'just chat' } },
      q1: { type: 'choice', instructions: 'Kind', criteria: { refund: 'Refund', other: 'Other' } },
      q2: { type: 'score', instructions: 'Urgency', criteria: ['low', 'normal', 'high'] },
    },
  });
  assert.equal(f.a.charged(), 0);
});

test('a no-auth System One model sends no stored or configured Authorization header', async t => {
  const f = await textModelFixture(t, { systemOne: { auth: 'none', key: 'stale-configured-key', storedKey: 'stale-stored-key' } });
  const result = await f.send({
    kind: 'decisions', model: 'system-one-local', providerId: 'local-system-one', callId: 'call-1',
    questions: question, state: 'Please refund order 42',
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.answers, { ask: { type: 'noul', noul: 0.86 } });
  assert.deepEqual(f.gw.posts, ['/v1/systemone']);
  assert.deepEqual(f.gw.auths, ['']);
  assert.deepEqual(f.keyReads, []);
  assert.equal(f.a.charged(), 0);
});

test('a plugin without decisions approval cannot list or call a System One model', async t => {
  const f = await textModelFixture(t, { approved: [], systemOne: {} });
  for (const payload of [
    { kind: 'list_models', api: 'decisions' },
    { kind: 'decisions', model: 'system-one-local', providerId: 'local-system-one',
      questions: question, state: 'Please refund order 42' },
  ]) {
    const result = await f.send(payload);
    assert.equal(result.errorCode, 'PERMISSION_DENIED', JSON.stringify(payload));
  }
  assert.deepEqual(f.gw.posts, []);
});

test('a System One error response is reported without replaying or charging the gateway', async t => {
  const f = await textModelFixture(t, { systemOne: {} });
  f.gw.status = 403;
  const result = await f.send({ kind: 'decisions', model: 'system-one-local', providerId: 'local-system-one',
    questions: question, state: 'Please refund order 42' });
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, 'MODEL_NOT_AUTHORIZED');
  assert.equal(result.outcomeKnown, true);
  assert.doesNotMatch(String(result.message), /fixture-gateway-key/);
  assert.deepEqual(f.gw.posts, ['/v1/systemone']);
  assert.equal(f.a.charged(), 0);
});

function ownModelService() {
  const models = [own('gpt-6-luna', 'native'), own('gpt-own-text', 'llm_simulated')];
  const asked: Array<{ prompt: string; options: Record<string, unknown> }> = [];
  const service = createHostPluginEvaluation({
    ownerGeneration: () => 1,
    listModels: () => [],
    ownModels: { list: () => models, resolve: id => models.find(model => model.id === id) },
    requestUtilityText: async (prompt, options) => {
      asked.push({ prompt, options: options as Record<string, unknown> });
      return { ok: true, text: '{"ask":{"p":0.8}}', providerId: 'openai', model: 'gpt-own-text', transport: 'litellm-chat-completions' } satisfies UtilityTextResult;
    },
    priceQuote: async () => assert.fail('own models are not priced through the gateway'),
    prepareBilling: async () => assert.fail('own models are not billed through the gateway'),
    fetch: async () => assert.fail('own models do not call the Cindy gateway'),
    canUseCindyGateway: () => true,
    gateway: () => null,
    assertWritable: () => {},
    captureWriter: () => () => {},
  });
  const context = { sessionId: 'task-1', assertCurrent: () => {}, readImage: async () => assert.fail('no images') };
  return { service, asked, context };
}

test('own native decision models are neither listed nor executed on the Host', async () => {
  const { service, asked, context } = ownModelService();
  const listed = await service.callEvaluate({ action: 'list_models', api: 'decisions' }, context);
  assert.deepEqual((listed.models as Array<{ id: string }>).map(model => model.id), ['gpt-own-text']);
  const refused = await service.callEvaluate({ action: 'decisions', model_id: 'gpt-6-luna', provider_id: 'openai',
    questions: question, state: 'x' }, context);
  assert.equal(refused.errorCode, 'UNSUPPORTED_CAPABILITY');
  assert.equal(refused.message, HOST_EVALUATION_UNSUPPORTED.native);
  assert.equal(refused.outcomeKnown, true);
  assert.equal(asked.length, 0);
});

test('own text models answer decisions through the Host one-shot route, attributed to the task', async () => {
  const { service, asked, context } = ownModelService();
  const result = await service.callEvaluate({ action: 'decisions', model_id: 'gpt-own-text', provider_id: 'openai',
    questions: question, state: 'Send me the weekly report' }, context);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.source, 'own');
  assert.equal(result.estimated_cost, null);
  assert.equal(asked.length, 1);
  assert.match(asked[0]!.prompt, /Send me the weekly report/);
  assert.equal(asked[0]!.options.source, 'decisions');
  assert.equal(asked[0]!.options.sessionId, 'task-1');
  assert.equal(asked[0]!.options.model, 'gpt-own-text');
});

function gatewayService(hold: { atStart: boolean; duringBilling: boolean; billingThrows?: boolean }) {
  let held = hold.atStart;
  const sent: string[] = [];
  const service = createHostPluginEvaluation({
    ownerGeneration: () => 1,
    listModels: api => (api === 'rerank' ? [{ id: reranker, provider_id: 'xd', name: 'Reranker' }] : []),
    ownModels: { list: () => [], resolve: () => undefined },
    requestUtilityText: async () => assert.fail('gateway models do not use the one-shot route'),
    priceQuote: async () => undefined,
    prepareBilling: async () => {
      if (hold.duringBilling) held = true;
      if (hold.billingThrows) throw new Error('sessionTurn refused: profile held');
      return Object.assign(async () => {}, { finish: () => {} });
    },
    fetch: async url => { sent.push(url); return new Response('{}'); },
    canUseCindyGateway: () => true,
    gateway: () => ({ endpoint: 'https://gateway.fixture.invalid', credential: 'key', reportRejected: () => {} }),
    assertWritable: () => { if (held) throw Object.assign(new Error('本机资料已交给桌面端处理'), { code: 'PROFILE_HELD' }); },
    captureWriter: () => () => { if (held) throw Object.assign(new Error('媒体调用期间本机资料曾交给桌面端处理'), { code: 'PROFILE_HELD' }); },
  });
  const request = { action: 'rerank' as const, model_id: reranker, query: 'q', documents: ['a', 'b'] };
  const context = { sessionId: 'task-1', assertCurrent: () => {}, readImage: async () => assert.fail('no images') };
  return { call: () => service.callEvaluate(request, context), sent };
}

test('the Host refuses agent and plugin calls up front while Desktop holds the profile', async () => {
  const { call, sent } = gatewayService({ atStart: true, duringBilling: false });
  const result = await call();
  assert.equal(result.errorCode, 'PROFILE_HELD');
  assert.equal(result.outcomeKnown, true);
  assert.deepEqual(sent, []);
});

test('a hold that starts while billing is prepared stops the call before it reaches the gateway', async () => {
  const { call, sent } = gatewayService({ atStart: false, duringBilling: true });
  const result = await call();
  assert.equal(result.errorCode, 'PROFILE_HELD');
  assert.equal(result.outcomeKnown, true);
  assert.deepEqual(sent, []);
});

test('billing preparation that fails because of a hold reports the hold, not bad input', async () => {
  const { call, sent } = gatewayService({ atStart: false, duringBilling: true, billingThrows: true });
  const result = await call();
  assert.equal(result.errorCode, 'PROFILE_HELD');
  assert.deepEqual(sent, []);
});
