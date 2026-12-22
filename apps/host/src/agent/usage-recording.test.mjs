import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PUSH_FORWARD_ALLOWLIST } from '@cindy/device-link';
import { createTurnExecutor } from './turn-executor.mjs';
import { createHostUsageRecording } from './usage-recording.ts';
import { createHostMessageStore } from '../message-store.ts';
import { configureHostOwner } from './claude-auth.mjs';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { setCurrentDbClient, clearCurrentDbClient, getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.ts';
import { setSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.ts';
import * as broadcastTap from '../../../desktop/src/main/device-link/broadcast-tap.ts';
import { recordSessionTurnSpend } from '../../../desktop/src/main/sessionSpendBroadcasterCore.ts';
import { setActiveLedgerCurrency } from '../../../desktop/src/main/usage/ledgerCurrency.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'host-usage-recording-')));
const savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, shared: process.env.XDT_OFFICIAL_SHARED_PROFILE };
process.env.HOME = path.join(root, 'home');
process.env.USERPROFILE = path.join(root, 'home');
fs.mkdirSync(process.env.HOME, { recursive: true });
delete process.env.XDT_OFFICIAL_SHARED_PROFILE;

const realFetch = globalThis.fetch;
let fetchCalls = 0;
globalThis.fetch = async () => { fetchCalls += 1; throw new Error('no request on the usage recording path'); };

configureAppDataDir(path.join(root, 'app-data'));
configureHostOwner({ userDataDir: root, ownerId: 'usage-a' });
const layout = hostRuntimeLayout();
async function openOwner(ownerId) {
  const opened = await openOwnerDatabase({ userDataDir: root, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  return { sqlite: opened.db, client: createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => opened.db.close() }) };
}
const ownerA = await openOwner('usage-a');
const ownerB = await openOwner('usage-b');
const useOwner = owner => { clearCurrentDbClient(); setCurrentDbClient(owner.client, owner === ownerA ? 'usage-a' : 'usage-b'); };
useOwner(ownerA);
setActiveLedgerCurrency('USD');

let profileHeld = false;
let gatewayPricing = null;
const usage = createHostUsageRecording({
  pricing: { getGatewayModelPricing: async () => gatewayPricing, getGatewayModelPricingForModel: async () => gatewayPricing,
    getGatewayAccountCurrency: () => 'USD' },
  isOpenAiSubscriptionProviderId: () => false,
  readGatewayKey: () => 'fixture-gateway-key',
  codexProxyAuthInjection: () => 'env-key',
  isProfileHeld: () => profileHeld,
});
after(async () => {
  usage.close();
  clearCurrentDbClient();
  await ownerA.client.dispose();
  await ownerB.client.dispose();
  globalThis.fetch = realFetch;
  for (const [key, value] of [['HOME', savedEnv.HOME], ['USERPROFILE', savedEnv.USERPROFILE], ['XDT_OFFICIAL_SHARED_PROFILE', savedEnv.shared]]) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  assert.equal(ownerA.sqlite.open, false);
  assert.equal(ownerB.sqlite.open, false);
  fs.rmSync(root, { recursive: true, force: true });
});

let taskSeq = 0;
function harness({ agentKind = 'claude-code', provider = 'fixture-api', failFirstAssistantRow = false } = {}) {
  const id = `task-${++taskSeq}`;
  for (const owner of [ownerA, ownerB]) {
    owner.sqlite.prepare(`INSERT INTO sessions(id,source,status,created_at,updated_at,model) VALUES (?, 'desktop', 'active', 1, 1, 'claude-sonnet-4-6')`).run(id);
  }
  setSessionProvider(id, provider);
  const listeners = new Set();
  let generation = 1;
  const session = {
    id, instanceId: `runtime-${id}`, agentKind, remoteHostId: null, agentDeviceId: null, workDir: root,
    getTurnGeneration: () => generation, isTurnRunning: () => false,
    onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    holdEventStream() {}, async abort() {},
  };
  const emit = event => { for (const listener of [...listeners]) listener({ sessionTurnGeneration: generation, ...event }); };
  const store = createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish() {} });
  let failAssistant = failFirstAssistantRow;
  const persistMessage = async (sid, input, options) => {
    if (failAssistant && input.role === 'assistant') { failAssistant = false; throw new Error('disk full'); }
    return store(sid, input, options);
  };
  const persistenceErrors = [];
  let runtimeOwner = null;
  const maker = { getSession: sid => (sid === id ? session : null), async closeSession() {} };
  const executor = createTurnExecutor({
    getMaker: () => maker,
    assertCurrent() { if (runtimeOwner === null) runtimeOwner = getCurrentDbClientSnapshot(); if (runtimeOwner !== getCurrentDbClientSnapshot()) throw new Error('input runtime owner changed'); },
    isCurrent: () => runtimeOwner !== null && runtimeOwner === getCurrentDbClientSnapshot(),
    isStoppingRuntime: () => false, hub: { publish() {} }, persistMessage,
    getOwner: getCurrentDbClientSnapshot,
    onPersistenceError: (_id, error) => { persistenceErrors.push(error); }, onTerminal() {}, markStarted: async () => {}, markEnded: async () => {},
    usage, runtimeOwner: () => runtimeOwner,
  });
  const base = { a: globalTotals(ownerA), b: globalTotals(ownerB) };
  return {
    id, session, emit, executor, persistenceErrors,
    added(owner = ownerA) {
      const now = globalTotals(owner); const was = owner === ownerA ? base.a : base.b;
      const task = owner.sqlite.prepare('SELECT total_cost_amount AS amount, total_token_usage AS tokens FROM sessions WHERE id = ?').get(id);
      const sessionUsage = owner.sqlite.prepare('SELECT COALESCE(SUM(tokens),0) AS tokens FROM daily_session_usage WHERE session_id = ?').get(id);
      return { spend: round(now.spend - was.spend), model: { input: now.input - was.input, output: now.output - was.output },
        sessionTokens: sessionUsage.tokens, task: { amount: task.amount ?? 0, tokens: task.tokens ?? 0 } };
    },
    nextGeneration() { generation += 1; },
    begin: () => executor.beginHostTurn(id),
    reply(clientId, text = 'reply') { emit({ type: 'text', source: agentKind, data: { text, isFinal: true }, agentMeta: { uuid: clientId } }); },
    async settled() {
      for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve));
      await usage.drain(); usage.open();
    },
  };
}

const claudeDone = (costUSD, inputTokens = 100, outputTokens = 20, extra = {}) => ({ type: 'done', source: 'claude-code', data: {
  total_cost_usd: costUSD, modelUsageCumulativeStartsAtZero: true,
  modelUsage: { 'claude-sonnet-4-6': { inputTokens, outputTokens, costUSD } }, ...extra } });

const round = value => Math.round(value * 1e6) / 1e6;
function globalTotals(owner) {
  const spend = owner.sqlite.prepare('SELECT COALESCE(SUM(cost_amount),0) AS amount FROM daily_spend').get().amount;
  const model = owner.sqlite.prepare('SELECT COALESCE(SUM(input_tokens),0) AS input, COALESCE(SUM(output_tokens),0) AS output FROM daily_model_usage').get();
  const sessionTokens = owner.sqlite.prepare('SELECT COALESCE(SUM(tokens),0) AS tokens FROM daily_session_usage').get().tokens;
  return { spend, input: model.input, output: model.output, sessionTokens };
}
function turnCostOf(owner, id) {
  return Object.fromEntries(owner.sqlite.prepare(`SELECT client_id AS clientId, agent_meta AS meta FROM messages WHERE session_id = ? AND role = 'assistant'`)
    .all(id).map(row => [row.clientId, JSON.parse(row.meta ?? '{}').turnCost?.amount ?? null]));
}

const segment = { id: 'pi:1', model: 'test-model', inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheCreateTokens: 0 };
const piReceipt = settlementId => ({ settlementId, inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheCreationTokens: 0,
  receipts: [{ ...segment, id: `pi:${settlementId}`, recordedAt: Date.now() }] });
const xdQuote = { xd: { 'test-model': { providerId: 'xd', modelId: 'test-model', currency: 'USD', source: 'gateway',
  inputPerMtok: 1000, outputPerMtok: 2000, cacheReadPerMtok: 100 } } };
const receiptRows = (owner, id) => owner.sqlite.prepare('SELECT priced FROM pi_usage_receipts WHERE session_id = ?').all(id);

test('usage-recording: a Claude turn records its spend and tokens once, on its reply', async () => {
  const h = harness();
  await h.begin();
  h.emit({ type: 'status', source: 'claude-code', data: { isRunning: true } });
  h.reply('reply');
  h.emit(claudeDone(2));
  await h.settled();
  const t = h.added();
  assert.equal(t.task.amount, 2);
  assert.deepEqual(t.model, { input: 100, output: 20 });
  assert.equal(t.sessionTokens, 120);
  assert.equal(t.task.tokens, 120);
  assert.deepEqual(Object.values(turnCostOf(ownerA, h.id)), [2]);
});

test('usage-recording: a Codex turn records its tokens once', async () => {
  const h = harness({ agentKind: 'codex' });
  await h.begin();
  h.emit({ type: 'status', source: 'codex', data: { isRunning: true } });
  h.reply('reply');
  h.emit({ type: 'done', source: 'codex', data: { usage: { promptTokens: 100, completionTokens: 20, cachedTokens: 10 } } });
  await h.settled();
  const t = h.added();
  assert.deepEqual(t.model, { input: 100, output: 20 });
  assert.equal(t.task.tokens, 130);
});

test('usage-recording: a Pi turn records its request receipt once', async () => {
  const h = harness({ agentKind: 'pi' });
  await h.begin();
  h.emit({ type: 'status', source: 'pi', data: { isRunning: true } });
  const usageFacts = piReceipt('pi-turn');
  h.emit({ type: 'account_usage', source: 'pi', data: { type: 'pi/request_usage', usage: usageFacts } });
  h.reply('reply');
  h.emit({ type: 'done', source: 'pi', data: { usage: usageFacts } });
  await h.settled();
  assert.equal(receiptRows(ownerA, h.id).length, 1);
  assert.deepEqual(h.added().model, { input: 100, output: 20 });
});

test('usage-recording: a turn cost queued behind a failed write lands once when the writes are retried', async () => {
  const h = harness({ failFirstAssistantRow: true });
  await h.begin();
  h.reply('paused');
  h.emit(claudeDone(2));
  await h.settled();
  assert.ok(h.persistenceErrors.length > 0, 'the reply write failed');
  assert.deepEqual(Object.values(turnCostOf(ownerA, h.id)), []);
  await h.executor.retryPersistence(h.id);
  await h.settled();
  assert.deepEqual(Object.values(turnCostOf(ownerA, h.id)), [2]);
  assert.equal(h.added().task.amount, 2);
});

test('usage-recording: a resumed turn adds only its own delta of the cumulative usage', async () => {
  const h = harness();
  await h.begin();
  h.reply('first');
  h.emit(claudeDone(2, 100, 20));
  await h.settled();
  await h.begin();
  h.reply('resumed');
  h.emit({ type: 'done', source: 'claude-code', data: { total_cost_usd: 5,
    modelUsage: { 'claude-sonnet-4-6': { inputTokens: 250, outputTokens: 50, costUSD: 5 } } } });
  await h.settled();
  const t = h.added();
  assert.equal(t.task.amount, 5);
  assert.equal(t.task.tokens, 300);
  assert.deepEqual(t.model, { input: 250, output: 50 });
  assert.deepEqual(Object.values(turnCostOf(ownerA, h.id)).sort(), [2, 3]);
});

test('usage-recording: a failed turn records its paired done once, on the failed reply; its replay separately', async () => {
  const h = harness();
  await h.begin();
  h.reply('failed');
  h.emit({ type: 'error', source: 'claude-code', data: { message: 'prompt is too long', isTerminal: true } });
  h.emit(claudeDone(2));
  await h.settled();
  const failedCost = turnCostOf(ownerA, h.id);
  assert.deepEqual(Object.values(failedCost), [2]);
  await h.executor.close(h.id);
  setSessionProvider(h.id, 'fixture-api');
  h.nextGeneration();
  await h.begin();
  h.reply('replayed');
  h.emit(claudeDone(1.5, 40, 10));
  await h.settled();
  const t = h.added();
  assert.equal(t.task.amount, 3.5);
  assert.deepEqual(t.model, { input: 140, output: 30 });
  assert.deepEqual(Object.values(turnCostOf(ownerA, h.id)).sort(), [1.5, 2]);
});

test('usage-recording: across a continuation boundary the turn cost lands once, on the last reply with output', async () => {
  const h = harness();
  await h.begin();
  h.reply('segment');
  h.emit({ ...claudeDone(2, 100, 20), turnContinuationId: 1 });
  h.emit({ type: 'done', source: 'claude-code', data: { total_cost_usd: 3,
    modelUsage: { 'claude-sonnet-4-6': { inputTokens: 150, outputTokens: 30, costUSD: 3 } } } });
  await h.settled();
  assert.deepEqual(Object.values(turnCostOf(ownerA, h.id)), [1]);
  assert.equal(h.added().task.amount, 3);
});

test('usage-recording: a background turn records its usage once', async () => {
  const h = harness();
  await h.begin();
  h.reply('foreground');
  h.emit(claudeDone(2));
  await h.settled();
  h.emit({ type: 'text', source: 'claude-code', turnScope: 'background', data: { text: 'background', isFinal: true } });
  h.emit({ ...claudeDone(4, 200, 40), data: { total_cost_usd: 4,
    modelUsage: { 'claude-sonnet-4-6': { inputTokens: 200, outputTokens: 40, costUSD: 4 } } }, turnScope: 'background' });
  await h.settled();
  assert.equal(h.added().task.amount, 4);
});

test('usage-recording: an interrupted Codex turn records its tokens once and no money without a quote', async () => {
  const h = harness({ agentKind: 'codex' });
  await h.begin();
  h.reply('partial');
  h.emit({ type: 'done', source: 'codex', data: { raw: { id: 'turn', status: 'interrupted' },
    usage: { promptTokens: 30, completionTokens: 5 } } });
  await h.settled();
  const t = h.added();
  assert.deepEqual(t.model, { input: 30, output: 5 });
  assert.equal(t.task.amount ?? 0, 0);
});

test('usage-recording: a done after the turn was stopped is still recorded once', async () => {
  const h = harness({ agentKind: 'codex' });
  await h.begin();
  h.reply('stopped');
  await h.executor.abort(h.id);
  h.emit({ type: 'done', source: 'codex', data: { usage: { promptTokens: 30, completionTokens: 5 } } });
  await h.settled();
  assert.deepEqual(h.added().model, { input: 30, output: 5 });
});

test('usage-recording: a previous generation\'s late done stays off the next turn\'s reply', async () => {
  const h = harness();
  await h.begin();
  h.reply('failed');
  h.emit({ type: 'error', source: 'claude-code', data: { message: 'failed', isTerminal: true } });
  await h.settled();
  h.nextGeneration();
  await h.begin();
  h.reply('next');
  h.emit({ ...claudeDone(2), sessionTurnGeneration: 1 });
  await h.settled();
  const costs = turnCostOf(ownerA, h.id);
  const nextReply = ownerA.sqlite.prepare(`SELECT client_id AS id FROM messages WHERE session_id = ? AND role = 'assistant' ORDER BY rowid DESC LIMIT 1`).get(h.id).id;
  assert.equal(costs[nextReply], null);
  assert.equal(h.added().task.amount, 2);
});

test('usage-recording: an old turn\'s usage never reaches the next account\'s database', async () => {
  const before = globalTotals(ownerB);
  const first = harness();
  await first.begin();
  first.reply('old-a');
  useOwner(ownerB);
  first.emit(claudeDone(2));
  await first.settled();
  useOwner(ownerA);
  const second = harness({ agentKind: 'codex' });
  await second.begin();
  second.reply('old-b');
  second.emit({ type: 'done', source: 'codex', data: { usage: { promptTokens: 30, completionTokens: 5 } } });
  useOwner(ownerB);
  await second.settled();
  useOwner(ownerA);
  assert.deepEqual(globalTotals(ownerB), before);
  for (const h of [first, second]) assert.equal(h.added(ownerB).task.amount, 0);
});

test('usage-recording: a write port called outside a task context is dropped', async () => {
  const { recordTurnSpend } = await import('../../../desktop/src/main/maker-ipc/turnUsagePorts.ts');
  const before = globalTotals(ownerA).spend;
  await recordTurnSpend({ amount: 9, currency: 'USD', approximate: false, kind: 'actual-cost' });
  assert.equal(globalTotals(ownerA).spend, before);
});

test('usage-recording: no request was made on the recording path', () => {
  assert.equal(fetchCalls, 0);
});

test('usage-recording: during the profile hold a finishing turn and its late done are recorded', async () => {
  profileHeld = true;
  try {
    const h = harness();
    await h.begin();
    h.reply('held');
    h.emit({ type: 'error', source: 'claude-code', data: { message: 'failed', isTerminal: true } });
    h.emit(claudeDone(2));
    await h.settled();
    assert.equal(h.added().task.amount, 2);
  } finally { profileHeld = false; }
});

test('usage-recording: a new runtime after close starts its cumulative baseline again', async () => {
  const h = harness();
  await h.begin();
  h.reply('first');
  h.emit({ type: 'done', source: 'claude-code', data: { total_cost_usd: 2 } });
  await h.settled();
  await h.executor.close(h.id);
  setSessionProvider(h.id, 'fixture-api');
  h.nextGeneration();
  await h.begin();
  h.reply('second');
  h.emit({ type: 'done', source: 'claude-code', data: { total_cost_usd: 3 } });
  await h.settled();
  assert.equal(h.added().task.amount ?? 0, 0);
});

test('usage-recording: the device-link tap forwards usage channels and turn spend/cost broadcasts', async () => {
  const usageChannels = [...PUSH_FORWARD_ALLOWLIST].filter(channel => channel.startsWith('usage:'));
  assert.ok(usageChannels.includes('usage:session-spend-changed'));
  assert.ok(usageChannels.includes('usage:message-turn-cost'));
  const forwarded = [];
  broadcastTap.setBroadcastTapListener((channel, payload) => { forwarded.push({ channel, payload }); });
  try {
    const h = harness();
    await h.begin();
    h.emit({ type: 'status', source: 'claude-code', data: { isRunning: true } });
    h.reply('push-reply');
    h.emit(claudeDone(2));
    await h.settled();
    assert.ok(
      forwarded.some(entry => entry.channel === 'usage:session-spend-changed' && entry.payload?.sessionId === h.id),
      'Claude turn spend should be forwarded through broadcastTap',
    );
    assert.ok(
      forwarded.some(entry => entry.channel === 'usage:message-turn-cost' && entry.payload?.sessionId === h.id),
      'Claude turn cost should be forwarded through broadcastTap',
    );
    forwarded.length = 0;
    for (const channel of usageChannels) broadcastTap.tapWindowBroadcast(channel, { sessionId: h.id });
    assert.deepEqual(forwarded.map(entry => entry.channel), usageChannels);
  } finally { broadcastTap.setBroadcastTapListener(null); }
});

test('usage-recording: a pending Pi receipt is priced on retry, after the profile hold, in its own account only', async () => {
  const h = harness({ agentKind: 'pi', provider: 'xd' });
  await h.begin();
  h.emit({ type: 'account_usage', source: 'pi', data: { type: 'pi/request_usage', usage: piReceipt('pending') } });
  await h.settled();
  assert.deepEqual(receiptRows(ownerA, h.id).map(row => row.priced), [0]);
  gatewayPricing = xdQuote;
  try {
    profileHeld = true;
    await usage.retryPending();
    assert.deepEqual(receiptRows(ownerA, h.id).map(row => row.priced), [0]);
    useOwner(ownerB);
    profileHeld = false;
    usage.onProfileReleased();
    await usage.drain(); usage.open();
    assert.deepEqual(receiptRows(ownerA, h.id).map(row => row.priced), [0]);
    assert.deepEqual(h.added(ownerB), { spend: 0, model: { input: 0, output: 0 }, sessionTokens: 0, task: { amount: 0, tokens: 0 } });
    useOwner(ownerA);
    await usage.retryPending();
    await usage.drain(); usage.open();
    assert.deepEqual(receiptRows(ownerA, h.id).map(row => row.priced), [1]);
    assert.ok(h.added().task.amount > 0);
  } finally { gatewayPricing = null; profileHeld = false; useOwner(ownerA); }
});

test('usage-recording: the owner teardown waits for the Pi writes and starts no new recording', async () => {
  const h = harness({ agentKind: 'pi' });
  await h.begin();
  h.emit({ type: 'account_usage', source: 'pi', data: { type: 'pi/request_usage', usage: piReceipt('drained') } });
  await usage.drain();
  assert.equal(receiptRows(ownerA, h.id).length, 1);
  h.emit({ type: 'account_usage', source: 'pi', data: { type: 'pi/request_usage', usage: piReceipt('after-drain') } });
  await usage.drain();
  usage.open();
  assert.equal(receiptRows(ownerA, h.id).length, 1);
});

test('usage-recording: ACP turn records model tokens and message turnUsageDetails with durationMs and trace', async () => {
  const h = harness({ agentKind: 'acp' });
  const trace = {
    durationMs: 3200,
    requests: 1,
    speed: [[1000, 52.4], [3200, 56.3]],
    requestRateTimes: [3200],
    marks: [[3200, 20, 1]],
    reportedOutputTokens: 180,
  };
  await h.begin();
  h.reply('acp-reply', 'acp done');
  h.emit({
    type: 'done',
    source: 'acp',
    data: {
      type: 'acp/prompt_end',
      status: 'completed',
      usageModel: 'gemini-4-neon',
      usage: { inputTokens: 1000, outputTokens: 180, cacheReadTokens: 200, cacheCreationTokens: 0 },
      durationMs: 3200,
      turnDurationMs: 4100,
      generationTrace: trace,
    },
  });
  await h.settled();
  assert.equal(h.added().model.input, 1000);
  assert.equal(h.added().model.output, 180);
  const rows = ownerA.sqlite.prepare(`SELECT client_id AS clientId, agent_meta AS agentMeta FROM messages WHERE session_id = ? AND role = 'assistant'`).all(h.id);
  assert.equal(rows.length, 1);
  const meta = JSON.parse(rows[0].agentMeta ?? '{}');
  assert.equal(meta.turnUsageDetails.inputTokens, 1000);
  assert.equal(meta.turnUsageDetails.outputTokens, 180);
  assert.equal(meta.turnUsageDetails.cacheReadTokens, 200);
  assert.equal(meta.turnUsageDetails.model, 'gemini-4-neon');
  assert.equal(meta.turnUsageDetails.durationMs, 3200);
  assert.equal(meta.turnUsageDetails.turnDurationMs, 4100);
  assert.deepEqual(meta.turnUsageDetails.trace, trace);
  assert.equal(meta.turnCost.currency, 'USD');
  assert.equal(meta.turnCost.kind, 'value-estimate');
  assert.ok(Math.abs(meta.turnCost.amount - 0.00573) < 1e-10);
});

test('usage-recording: ACP turn and background manual compact receipts persist to the Host owner DB once per generation', async () => {
  const h = harness({ agentKind: 'acp' });
  await h.begin();
  h.emit({
    type: 'done',
    data: {
      type: 'acp/prompt_end',
      usageModel: 'gemini-3-pro',
      usagePrice: { currency: 'USD', inputPerMtok: 2, outputPerMtok: 4, cacheReadPerMtok: 1 },
      usage: { inputTokens: 1_000, outputTokens: 200, cacheReadTokens: 300, cacheCreationTokens: 0 },
    },
  });
  h.emit({
    type: 'done',
    data: {
      type: 'acp/prompt_end',
      usageModel: 'gemini-3-pro',
      usagePrice: { currency: 'USD', inputPerMtok: 2, outputPerMtok: 4, cacheReadPerMtok: 1 },
      usage: { inputTokens: 1_000, outputTokens: 200, cacheReadTokens: 300, cacheCreationTokens: 0 },
    },
  });
  h.emit({
    type: 'account_usage',
    turnScope: 'background',
    data: {
      type: 'acp/compact_usage',
      usageModel: 'gemini-3-pro',
      usage: { inputTokens: 500, outputTokens: 100, cacheReadTokens: 0, cacheCreationTokens: 0 },
    },
  });
  await h.settled();
  const t = h.added();
  assert.deepEqual(t.model, { input: 1_500, output: 300 });
  assert.equal(t.sessionTokens, 2_100);
  assert.equal(t.task.tokens, 2_100);
});

test('usage-recording: Codex incremental receipts (subagent + terminal error) commit once and deduplicate with done', async () => {
  const h = harness({ agentKind: 'codex', provider: 'xd' });
  await h.begin();
  h.emit({ type: 'status', source: 'codex', data: { isRunning: true } });
  const rootSeg = {
    id: 'codex:host:1', model: 'gpt-5.4', modelConfirmed: true, priceVariant: 'standard',
    inputTokens: 120, outputTokens: 30, cacheReadTokens: 50, cacheCreateTokens: 0,
  };
  const subSeg = {
    id: 'codex-child:host:2', model: 'gpt-5.3-codex-spark', modelConfirmed: true, priceVariant: 'standard',
    inputTokens: 200, outputTokens: 40, cacheReadTokens: 60, cacheCreateTokens: 0,
  };
  h.emit({
    type: 'account_usage',
    source: 'codex',
    data: {
      type: 'codex/usage_receipt',
      usage: {
        execution: { providerId: 'xd', credentialMode: 'gateway-key', model: 'gpt-5.4' },
        promptTokens: 120, completionTokens: 30, cachedTokens: 50, cacheCreationTokens: 0,
        segments: [rootSeg],
      },
    },
  });
  h.emit({
    type: 'account_usage',
    source: 'codex',
    data: {
      type: 'codex/usage_receipt',
      isSubagent: true,
      usage: {
        execution: { providerId: 'xd', credentialMode: 'gateway-key', model: 'gpt-5.3-codex-spark' },
        promptTokens: 200, completionTokens: 40, cachedTokens: 60, cacheCreationTokens: 0,
        segments: [subSeg],
      },
    },
  });
  h.reply('codex-reply');
  h.emit({
    type: 'done',
    source: 'codex',
    data: {
      type: 'codex/event/task_complete',
      usage: {
        execution: { providerId: 'xd', credentialMode: 'gateway-key', model: 'gpt-5.4' },
        promptTokens: 120, completionTokens: 30, cachedTokens: 50, cacheCreationTokens: 0,
        segments: [rootSeg],
      },
    },
  });
  await h.settled();
  const t = h.added();
  assert.deepEqual(t.model, { input: 320, output: 70 });
  assert.equal(t.sessionTokens, 500);
  assert.equal(t.task.tokens, 500);
});

test('usage-recording: no per-party usage file was written', () => {
  const found = [];
  const walk = dir => { for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full); else if (entry.name === 'provider-usage-by-party.json') found.push(full);
  } };
  walk(root);
  assert.deepEqual(found, []);
});

test('usage-recording: bindQuotaRefreshers delegates turn-end quota refresh ports', async () => {
  const {
    triggerClaudeAccountUsageRefresh,
    triggerClaudeSubscriptionUsageRefresh,
    triggerXaiSubscriptionUsageRefresh,
  } = await import('../../../desktop/src/main/maker-ipc/turnUsagePorts.ts');
  const calls = [];
  usage.bindQuotaRefreshers({
    triggerClaudeAccountUsageRefresh: async (force) => { calls.push(['enterprise', force]); },
    triggerClaudeSubscriptionUsageRefresh: (providerId, opts) => { calls.push(['claude-sub', providerId, opts]); },
    triggerXaiSubscriptionUsageRefresh: (providerId, opts) => { calls.push(['xai-sub', providerId, opts]); },
  });
  try {
    await triggerClaudeAccountUsageRefresh(true);
    triggerClaudeSubscriptionUsageRefresh('anthropic', { source: 'turn' });
    triggerXaiSubscriptionUsageRefresh('xai', { source: 'turn' });
    assert.deepEqual(calls, [
      ['enterprise', true],
      ['claude-sub', 'anthropic', { source: 'turn' }],
      ['xai-sub', 'xai', { source: 'turn' }],
    ]);
  } finally {
    usage.bindQuotaRefreshers({});
  }
});

test('usage-recording: successful foreground done clears matching source failure cooldown in Host', async () => {
  const { activeOwnerScopeKey } = await import('../../../desktop/src/main/appSessionState.js');
  const {
    clearRouteScopeFailures,
    recordRouteSourceFailure,
    routeSourceCooldownUntil,
  } = await import('../../../desktop/src/main/model-groups/sourceCooldown.ts');
  const { registerSessionSubscriptionAccount } = await import('../../../desktop/src/main/subscription-accounts/session.ts');

  const h = harness({ agentKind: 'codex', provider: 'openai' });
  h.session.model = 'gpt-6.2-sol';
  const scope = activeOwnerScopeKey();
  const acct1 = { agentKind: 'codex', providerId: 'openai', accountId: 'a1', model: 'gpt-6.2-sol' };
  const acct2 = { agentKind: 'codex', providerId: 'openai', accountId: 'a2', model: 'gpt-6.2-sol' };
  const now = Date.now();
  clearRouteScopeFailures(scope);
  const unregister = registerSessionSubscriptionAccount(
    h.id,
    { id: 'a1', provider: 'openai', assertCurrent() {} },
    'a1',
  );
  try {
    recordRouteSourceFailure(scope, acct1, 'connection', { now });
    recordRouteSourceFailure(scope, acct2, 'connection', { now });
    assert.notEqual(routeSourceCooldownUntil(scope, acct1, now + 100), null);
    assert.notEqual(routeSourceCooldownUntil(scope, acct2, now + 100), null);

    await h.begin();
    h.reply('codex-ok-1', 'ok');
    h.emit({ type: 'done', source: 'codex', data: { raw: { status: 'completed' } } });
    await h.settled();

    assert.equal(routeSourceCooldownUntil(scope, acct1, now + 100), null);
    assert.notEqual(routeSourceCooldownUntil(scope, acct2, now + 100), null);
  } finally {
    unregister();
    clearRouteScopeFailures(scope);
  }
});
