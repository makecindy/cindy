import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, onTestFinished, vi } from 'vitest';
import { openOwnerDatabase } from '../localDb/startupCore.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { createDbClientForHandle } from '../localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../localDb/client/current.js';
import { configureUserDataDir } from '../userDataPath.js';
import { commitActiveAppSession, LOCAL_DATA_OWNER_ID, getActiveDataOwnerPushStamp } from '../appSessionState.js';
import { isDataOwnerPushCurrent, setDataOwnerGeneration } from '../../renderer/contexts/dataOwnerGeneration.js';
import { drainPersistQueue } from '../messagePersistBroadcaster.desktop.js';
import { BrowserWindow } from 'electron';
import * as mutations from '../localDb/messageMutations.js';
import * as pricing from '../usage/modelPricing.js';
import * as routeGuard from '../maker-host/model-route-guard-live.js';
import { setSessionProvider } from '../maker-host/session-provider-store.js';
import { setActiveLedgerCurrency, __resetActiveLedgerCurrencyForTesting } from '../usage/ledgerCurrency.js';
import * as turnDefaults from '../maker-ipc/turnUsageSessionDefaults.js';
import { Session, type AgentEvent, type AgentSessionHandle } from '@cindy/maker-core';
import { wireSessionToIpc } from '../maker-ipc/register.js';
import { setImmediate } from 'node:timers/promises';
import { getModelUsageSince } from '../localDb/dailyModelUsage.js';
import { readAgentTodayUsage, recordModelTurnUsage } from '../usageBroadcaster.js';
import { createRemoteAgentHandle, type RemoteAgentLink } from '../remote-agent/controller/proxyHandle.js';
import { ExecutorWorkspace } from '../remote-agent/executor/workspace.js';
import type { RemoteAgentRunClient } from '../remote-agent/controller/runClient.js';

const noop = () => {};
const logger = { trace: noop, debug: noop, info: noop, warn: noop, error: noop, fatal: noop, child: () => logger };

async function databases() {
  vi.stubEnv('XDT_OFFICIAL_SHARED_PROFILE', '0');
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'l340-'));
  configureUserDataDir(root);
  commitActiveAppSession('cloud', 'a');
  const drizzleDir = fileURLToPath(new URL('../../../drizzle/', import.meta.url));
  const vec = process.platform === 'darwin' ? 'vec0.dylib' : process.platform === 'win32' ? 'vec0.dll' : 'vec0.so';
  const sqliteVecExtPath = path.resolve(drizzleDir, '../native/sqlite-vec', process.platform + '-' + process.arch, vec);
  const handles: Array<Awaited<ReturnType<typeof openOwnerDatabase>>> = [];
  onTestFinished(() => {
    clearCurrentDbClient();
    for (const handle of handles) if (handle.db.open) handle.db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  async function open(ownerId: string) {
    const handle = await openOwnerDatabase({ userDataDir: root, ownerId, isPackaged: false, drizzleDir, sqliteVecExtPath });
    handles.push(handle);
    const client = createDbClientForHandle({ db: handle.db, drizzle: handle.drizzle, dispose: async () => { handle.db.close(); } });
    return { db: handle.db, client, activate: () => setCurrentDbClient(client, ownerId) };
  }
  const a = await open('a');
  const b = await open('b');
  a.activate();
  return { a, b, open };
}

function renewAppSession() {
  const original = commitActiveAppSession('cloud', 'a');
  const db = getCurrentDbClientSnapshot();
  const renewed = commitActiveAppSession('cloud', 'a', true);
  expect(renewed.dataOwnerId).toBe(original.dataOwnerId);
  expect(renewed.generation).toBe(original.generation + 1);
  expect(getCurrentDbClientSnapshot()).toBe(db);
}

async function codexTotal() {
  const value = await readAgentTodayUsage('codex');
  if (!('totalTokens' in value) || typeof value.totalTokens !== 'number') throw new Error('missing Codex token snapshot');
  return value.totalTokens;
}

function delayModelCommitAck(client: DbClient) {
  const committed = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const tx = client.tx.bind(client);
  client.tx = async <R>(name: string, args: unknown): Promise<R> => {
    const result = await tx<R>(name, args);
    if (name === 'usage.recordModelUsage') {
      committed.resolve();
      await resume.promise;
    }
    return result;
  };
  return { committed, resume };
}

function bindSession(id: string, agentKind: 'codex' | 'claude-code' | 'pi' | 'acp', beforeTurn?: (session: Session) => Promise<void>) {
  type Packet = { event: AgentEvent; consumed(): void };
  let next = Promise.withResolvers<Packet | null>();
  let running = false;
  const handle = {
    steer: async () => {},
    id, model: 'fixture', agentKind, send: async () => { running = true; },
    isTurnRunning: () => running, setInteractionResolver() {},
    close: async () => { next.resolve(null); },
    async *events() {
      while (true) {
        const packet = await next.promise;
        if (!packet) return;
        next = Promise.withResolvers<Packet | null>();
        yield packet.event;
        packet.consumed();
      }
    },
  } as unknown as AgentSessionHandle;
  const session = new Session({ id, agentKind, workDir: os.tmpdir(), handle, beforeTurn,
    capabilities: { sameTurnSteer: { supported: true } } as never, logger, turnStallMs: 0 });
  wireSessionToIpc(session);
  onTestFinished(async () => { next.resolve(null); await session.close(); });
  return {
    session,
    async send(vendorIdle = true) {
      expect((await session.send('test')).accepted).toBe(true);
      if (!vendorIdle) return;
      running = false;
    },
    deliver(event: AgentEvent) {
      const consumed = Promise.withResolvers<void>();
      next.resolve({ event, consumed: consumed.resolve });
      return consumed.promise;
    },
  };
}


it.each(['codex', 'claude-code', 'pi', 'acp'] as const)('settles %s against the account that started its turn', async kind => {
  const { a, b } = await databases();
  const id = randomUUID();
  for (const db of [a.db, b.db]) {
    db.prepare("INSERT INTO sessions(id,source,status,created_at,updated_at,model) VALUES (?,'desktop','active',1,1,'fixture')").run(id);
  }
  const turn = bindSession(id, kind);
  const finish = async (n: number) => {
    const data = kind === 'codex' ? { usage: { promptTokens: 7, completionTokens: 3 } }
      : kind === 'acp' ? { type: 'acp/prompt_end', usageModel: 'fixture',
        usage: { inputTokens: 7, outputTokens: 3, cacheReadTokens: 0, cacheCreationTokens: 0 } }
      : kind === 'pi' ? { usage: { settlementId: String(n), receipts: [{ id: String(n), model: 'fixture',
        recordedAt: Date.now(), inputTokens: 7, outputTokens: 3, unpriced: true }] } }
      : { modelUsageCumulativeStartsAtZero: true,
        modelUsage: { fixture: { inputTokens: n * 7, outputTokens: n * 3, costUSD: 0 } } };
    await turn.deliver({ type: 'done', source: kind, data } as AgentEvent);
    await setImmediate();
  };
  const total = (db: typeof a.db) => db.prepare('SELECT total_token_usage FROM sessions WHERE id=?').pluck().get(id);
  const daily = (db: typeof a.db) => db.prepare('SELECT tokens FROM daily_session_usage WHERE session_id=?').pluck().all(id);
  const models = (db: typeof a.db) => db.prepare('SELECT SUM(input_tokens) + SUM(output_tokens) FROM daily_model_usage').pluck().get();
  await turn.send();
  await finish(1);
  expect(daily(a.db)).toEqual([10]);
  await turn.send();
  renewAppSession();
  await finish(2);
  expect.soft(daily(a.db)).toEqual([20]);
  expect.soft(models(a.db)).toBe(20);
  expect(total(a.db)).toBe(20);
  await turn.send();
  commitActiveAppSession('cloud', 'b');
  b.activate();
  await finish(3);
  expect(daily(b.db)).toEqual([]);
  expect(models(b.db)).toBeNull();
  expect(total(b.db)).toBe(0);
});


it.each(['return to A', 'sign out', 'cloud to local', 'local to cloud', 'same connection replaced',
  'DB becomes ready', 'switched during prepare'] as const)('settles a real Codex completion when %s', async scenario => {
  const { a, b, open } = await databases();
  const local = await open(LOCAL_DATA_OWNER_ID);
  const start = scenario === 'local to cloud' ? local : a;
  const id = randomUUID();
  for (const owner of [a, b, local]) {
    owner.db.prepare("INSERT INTO sessions(id,source,status,created_at,updated_at,model) VALUES (?,'desktop','active',1,1,'fixture')").run(id);
  }
  if (start === local) commitActiveAppSession('local');
  start.activate();
  if (scenario === 'DB becomes ready') clearCurrentDbClient();
  const turn = bindSession(id, 'codex', scenario === 'switched during prepare' ? async () => {
    commitActiveAppSession('cloud', 'b'); b.activate();
  } : undefined);
  if (scenario === 'DB becomes ready') a.activate();
  await turn.send();
  switch (scenario) {
    case 'return to A':
      commitActiveAppSession('cloud', 'b'); b.activate();
      commitActiveAppSession('cloud', 'a'); a.activate(); break;
    case 'sign out':
      commitActiveAppSession('signed-out'); break;
    case 'cloud to local':
      commitActiveAppSession('local'); local.activate(); break;
    case 'local to cloud':
      commitActiveAppSession('cloud', 'a'); a.activate(); break;
    case 'same connection replaced':
      (await open('a')).activate(); break;
    case 'DB becomes ready':
      a.activate(); break;
  }
  const before = await codexTotal();
  await turn.deliver({ type: 'done', source: 'codex', data: { usage: { promptTokens: 7, completionTokens: 3 } } } as AgentEvent);
  await setImmediate();
  const admitted = scenario === 'DB becomes ready' || scenario === 'same connection replaced';
  expect(await codexTotal()).toBe(admitted ? before + 10 : 0);
  for (const owner of [a, b, local]) {
    const tokens = owner === a && admitted ? 10 : 0;
    expect(owner.db.prepare('SELECT total_token_usage FROM sessions WHERE id=?').pluck().get(id)).toBe(tokens);
    expect(owner.db.prepare('SELECT tokens FROM daily_session_usage WHERE session_id=?').pluck().all(id)).toEqual(tokens ? [10] : []);
    expect(owner.db.prepare('SELECT input_tokens+output_tokens FROM daily_model_usage').pluck().all()).toEqual(tokens ? [10] : []);
  }
});

it.each(['renew', 'switch'] as const)('resumes an acknowledged-in-SQLite model write on %s', async scenario => {
  const { a, b } = await databases();
  const id = randomUUID();
  for (const owner of [a, b]) {
    owner.db.prepare("INSERT INTO sessions(id,source,status,created_at,updated_at,model) VALUES (?,'desktop','active',1,1,'fixture')").run(id);
  }
  const turn = bindSession(id, 'codex');
  const ack = delayModelCommitAck(a.client);
  await turn.send();
  try {
    await turn.deliver({ type: 'done', source: 'codex', data: { usage: { promptTokens: 7, completionTokens: 3 } } } as AgentEvent);
    await ack.committed.promise;
    if (scenario === 'renew') renewAppSession();
    else { commitActiveAppSession('cloud', 'b'); b.activate(); }
  } finally { ack.resume.resolve(); }
  await setImmediate();
  const query = (owner: typeof a) => owner.db.prepare('SELECT tokens FROM daily_session_usage WHERE session_id=?').pluck().all(id);
  expect(a.db.prepare('SELECT input_tokens+output_tokens FROM daily_model_usage').pluck().all()).toEqual([10]);
  expect(query(a)).toEqual(scenario === 'renew' ? [10] : []);
  expect(query(b)).toEqual([]);
  expect(b.db.prepare('SELECT input_tokens FROM daily_model_usage').all()).toEqual([]);
});


it('retains the original turn through a cancelled reservation and an engine-initiated continuation', async () => {
  const { a } = await databases();
  const id = randomUUID();
  a.db.prepare("INSERT INTO sessions(id,source,status,created_at,updated_at,model) VALUES (?,'desktop','active',1,1,'fixture')").run(id);
  const turn = bindSession(id, 'claude-code');
  await turn.send(true);
  const result = await turn.session.send('cancel', { afterTurnReserved: async () => {
    renewAppSession();
    expect(turn.session.cancelPendingSend()).toBe(true);
  } });
  expect(result.accepted).toBe(false);
  const done = (n: number) => turn.deliver({ source: 'claude-code', type: 'done', data: {
    modelUsageCumulativeStartsAtZero: true, modelUsage: { fixture: { inputTokens: n * 7, outputTokens: n * 3, costUSD: 0 } },
  } } as AgentEvent);
  await done(1);
  await setImmediate();
  expect(a.db.prepare('SELECT tokens FROM daily_session_usage WHERE session_id=?').pluck().get(id)).toBe(10);
  await turn.deliver({ source: 'claude-code', type: 'status', data: { providerInitiatedTurn: true, isRunning: true } } as AgentEvent);
  await done(2);
  await setImmediate();
  expect(a.db.prepare('SELECT tokens FROM daily_session_usage WHERE session_id=?').pluck().get(id)).toBe(20);
});

it('delivers completed Codex usage only to the renewed window and patches its assistant message', async () => {
  const { a } = await databases();
  const id = randomUUID();
  a.db.prepare("INSERT INTO sessions(id,source,status,created_at,updated_at,model) VALUES (?,'desktop','active',1,1,'fixture')").run(id);
  const window = new BrowserWindow({ show: false });
  const send = vi.spyOn(window.webContents, 'send');
  const windows = vi.spyOn(BrowserWindow, 'getAllWindows').mockReturnValue([window]);
  onTestFinished(() => { send.mockRestore(); windows.mockRestore(); });
  const turn = bindSession(id, 'codex');
  await turn.send(false);
  const old = getActiveDataOwnerPushStamp();
  renewAppSession();
  await turn.session.steer('additional context');
  await turn.deliver({ source: 'codex', type: 'text', data: { text: 'Reply', isFinal: true } } as AgentEvent);
  await turn.deliver({ source: 'codex', type: 'done', data: { usage: { promptTokens: 7, completionTokens: 3 } } } as AgentEvent);
  await setImmediate();
  await drainPersistQueue();
  const frame = send.mock.calls.find(([channel]) => channel === 'usage:today-tokens-changed');
  expect(frame).toBeDefined();
  const stamp = frame![2];
  expect(stamp).toEqual(getActiveDataOwnerPushStamp());
  setDataOwnerGeneration(old.dataOwnerId, old.ownerGeneration);
  expect(isDataOwnerPushCurrent(stamp)).toBe(false);
  setDataOwnerGeneration(old.dataOwnerId, getActiveDataOwnerPushStamp().ownerGeneration);
  expect(isDataOwnerPushCurrent(stamp)).toBe(true);
  const rows = a.db.prepare("SELECT agent_meta FROM messages WHERE session_id=? AND role='assistant'").pluck().all(id);
  expect(rows.map(row => JSON.parse(String(row)).turnUsageDetails?.totalTokens)).toContain(10);
});

it('records an independently submitted model delta through the original direct API', async () => {
  const { a } = await databases();
  commitActiveAppSession('signed-out');
  await recordModelTurnUsage({ agentKind: 'codex', model: 'direct', inputTokensDelta: 7, outputTokensDelta: 3,
    cacheReadTokensDelta: 0, cacheCreateTokensDelta: 0 });
  expect(a.db.prepare('SELECT input_tokens+output_tokens FROM daily_model_usage').pluck().all()).toEqual([10]);
});

it('persists an explicitly reported zero ACP turn in the model ledger', async () => {
  const { a } = await databases();
  setActiveLedgerCurrency('USD');
  onTestFinished(__resetActiveLedgerCurrencyForTesting);
  await recordModelTurnUsage({ agentKind: 'acp', model: 'gemini-4-hydrogen',
    inputTokensDelta: 0, outputTokensDelta: 0, cacheReadTokensDelta: 0, cacheCreateTokensDelta: 0 });
  expect(a.db.prepare('SELECT agent_kind, model, input_tokens + output_tokens + cache_read_tokens + cache_create_tokens AS tokens FROM daily_model_usage').all())
    .toEqual([{ agent_kind: 'acp', model: 'gemini-4-hydrogen', tokens: 0 }]);
  a.db.prepare('UPDATE daily_model_usage SET acp_missing_price=NULL').run();
  const money = { amount: 0.013841, currency: 'USD', approximate: true, kind: 'value-estimate' } as const;
  await recordModelTurnUsage({ agentKind: 'acp', model: 'gemini-4-hydrogen', money,
    inputTokensDelta: 2161, outputTokensDelta: 15, cacheReadTokensDelta: 9459, cacheCreateTokensDelta: 0 });
  const rows = await getModelUsageSince('0000-01-01');
  expect(rows.some(row => row.acpMissingPrice)).toBe(true);
  expect(rows.find(row => row.money.amount > 0)?.money).toMatchObject(money);
  expect(a.db.prepare('SELECT COUNT(*) FROM daily_spend').pluck().get()).toBe(0);
});


it('keeps incomplete ACP receipts separate from measured cache counts in the daily ledger', async () => {
  const { a } = await databases();
  const id = randomUUID();
  a.db.prepare("INSERT INTO sessions(id,source,status,created_at,updated_at,model) VALUES (?,'desktop','active',1,1,'fixture')").run(id);
  const turn = bindSession(id, 'acp');
  const send = async (usage: Record<string, number>) => {
    await turn.send();
    await turn.deliver({ type: 'done', source: 'acp', data: {
      type: 'acp/prompt_end', status: 'completed', usageModel: 'fixture', usage,
    } });
  };
  await send({ inputTokens: 100, outputTokens: 10 });
  await send({ inputTokens: 30, outputTokens: 5, cacheReadTokens: 0, cacheCreationTokens: 0 });
  await send({ inputTokens: 20, outputTokens: 5, cacheReadTokens: 60, cacheCreationTokens: 2 });
  await vi.waitFor(async () => {
    const rows = await getModelUsageSince('0000-01-01');
    expect(rows).toHaveLength(2);
    expect(rows.find(row => row.cacheUsageUnavailable)).toMatchObject({
      model: 'fixture', inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheCreateTokens: 0,
    });
    expect(rows.find(row => !row.cacheUsageUnavailable)).toMatchObject({
      model: 'fixture', inputTokens: 50, outputTokens: 10, cacheReadTokens: 60, cacheCreateTokens: 2,
    });
  });
});


it('writes the charged Claude cost delta once after a same-owner repair', async () => {
  const { a } = await databases();
  const id = randomUUID();
  a.db.prepare("INSERT INTO sessions(id,source,status,created_at,updated_at,model) VALUES (?,'desktop','active',1,1,'fixture')").run(id);
  const route = vi.spyOn(routeGuard, 'verdictForModelRoute').mockResolvedValue({ kind: 'pass' });
  const currency = vi.spyOn(pricing, 'getGatewayAccountCurrency').mockResolvedValue('USD');
  onTestFinished(() => { route.mockRestore(); currency.mockRestore(); });
  setSessionProvider(id, 'fixture-api');
  setActiveLedgerCurrency('USD');
  onTestFinished(() => { setSessionProvider(id, null); __resetActiveLedgerCurrencyForTesting(); });
  const turn = bindSession(id, 'claude-code');
  for (const cumulative of [5, 7]) {
    await turn.send();
    await turn.deliver({ type: 'status', source: 'claude-code', data: { isRunning: true } } as AgentEvent);
    if (cumulative === 7) renewAppSession();
    await turn.deliver({ type: 'text', source: 'claude-code', data: { text: 'Metered reply', isFinal: true } } as AgentEvent);
    await turn.deliver({ type: 'done', source: 'claude-code', data: { total_cost_usd: cumulative } } as AgentEvent);
    await setImmediate();
    await drainPersistQueue();
  }
  expect(a.db.prepare('SELECT total_cost_amount FROM sessions WHERE id=?').pluck().get(id)).toBe(2);
  const today = await readAgentTodayUsage('claude-code');
  expect(today.money).toMatchObject({ currency: 'USD', amount: 2 });
  const messages = a.db.prepare("SELECT agent_meta FROM messages WHERE session_id=? AND role='assistant'").pluck().all(id);
  expect(messages.map(value => JSON.parse(String(value))?.turnCostUsd).filter(Boolean)).toEqual([2]);
});

it('keeps accepted tokens while pricing/model lookup was pending at account switch', async () => {
  const { a, b } = await databases();
  const id = randomUUID();
  a.db.prepare("INSERT INTO sessions(id,source,status,created_at,updated_at,model) VALUES (?,'desktop','active',1,1,'fixture')").run(id);
  const read = turnDefaults.readSessionModelForUsage;
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const spy = vi.spyOn(turnDefaults, 'readSessionModelForUsage').mockImplementation(async target => {
    const row = await read(target); entered.resolve(); await resume.promise; return row;
  });
  onTestFinished(() => { resume.resolve(); spy.mockRestore(); });
  const turn = bindSession(id, 'codex');
  await turn.send();
  await turn.deliver({ type: 'done', source: 'codex', data: { usage: { promptTokens: 7, completionTokens: 3 } } } as AgentEvent);
  await entered.promise;
  commitActiveAppSession('cloud', 'b'); b.activate(); resume.resolve();
  await setImmediate();
  expect(a.db.prepare('SELECT total_token_usage FROM sessions WHERE id=?').pluck().get(id)).toBe(10);
  for (const owner of [a, b]) {
    expect(owner.db.prepare('SELECT input_tokens FROM daily_model_usage').all()).toEqual([]);
    expect(owner.db.prepare('SELECT tokens FROM daily_session_usage').all()).toEqual([]);
  }
});

it('finishes the admitted message and both scheduled runs in A after switch', async () => {
  const { a, b, open } = await databases();
  const { createLifecycleDbClientManager } = await import('../localDb/client/lifecycleDbClient.js');
  const lifecycle = createLifecycleDbClientManager({
    getCurrentDbPath: () => a.db.name, closeMainDb: noop, quarantineMainDb: noop,
    createWorkerClient: async () => a.client, createInprocClient: async () => a.client,
    setCurrentDbClient, clearCurrentDbClient, log: logger,
  });
  await lifecycle.ensure('a', {});
  let closing: Promise<void> | undefined;
  const { bindSessionUsageAccount } = await import('../usage/sessionUsageOwner.js');
  const { turnUsageAdmission } = await import('../usage/turnUsageAdmission.js');
  const { recordTurnCostOnMessage } = await import('../turnCostBroadcaster.js');
  for (const owner of [a, b]) {
    owner.db.exec("INSERT INTO sessions(id,source,status,created_at,updated_at) VALUES ('task','desktop','active',1,1)");
    owner.db.exec("INSERT INTO schedules(id,name,prompt,cron_expr,timezone,agent_kind,created_at,updated_at) VALUES ('s','job','run','0 0 * * *','UTC','codex',1,1)");
    owner.db.exec("INSERT INTO schedule_runs(id,schedule_id,session_id,fired_at,status,cost_amount,cost_currency) VALUES ('first','s','task',1,'success',1,'USD'),('second','s','task',2,'success',0,'USD')");
    owner.db.prepare("INSERT INTO messages(id,client_id,session_id,role,content,agent_meta,created_at) VALUES ('m','msg','task','assistant','reply',?,1)").run(JSON.stringify({
      origin: { kind: 'scheduler', runId: 'first', scheduleId: 's' }, turnCostUsd: 1,
    }));
  }
  const write = mutations.patchMessageAgentMetaWithResultRow;
  const ack = vi.spyOn(mutations, 'patchMessageAgentMetaWithResultRow').mockImplementation(async (...args) => {
    const result = await write(...args);
    commitActiveAppSession('cloud', 'b');
    closing = lifecycle.dispose('test account change');
    b.activate();
    return result;
  });
  onTestFinished(() => { ack.mockRestore(); });
  const account = bindSessionUsageAccount();
  account.reserve(1); account.dispatch(1);
  const recorded = await turnUsageAdmission.run(account.forEvent(1), () => recordTurnCostOnMessage({
    sessionId: 'task', clientId: 'msg', money: { amount: 2, currency: 'USD', kind: 'actual-cost', approximate: false },
    turnOrigin: { kind: 'scheduler', runId: 'second', scheduleId: 's' },
  }));
  expect(ack).toHaveBeenCalled();
  expect(recorded).toBe(true);
  await closing;
  expect(a.db.open).toBe(false);
  const reopened = await open('a');
  for (const owner of [reopened, b]) {
    const values = owner.db.prepare('SELECT cost_amount FROM schedule_runs ORDER BY id').pluck().all();
    expect(values).toEqual(owner === reopened ? [0, 2] : [1, 0]);
    const meta = JSON.parse(String(owner.db.prepare("SELECT agent_meta FROM messages WHERE id='m'").pluck().get()));
    expect(meta.turnCostUsd).toBe(owner === reopened ? 2 : 1);
  }
});

it('deduplicates the same Pi settlement and keeps its confirmed currency after reconnect', async () => {
  const { a, open } = await databases();
  const id = randomUUID();
  a.db.prepare("INSERT INTO sessions(id,source,status,created_at,updated_at,model) VALUES (?,'desktop','active',1,1,'fixture')").run(id);
  const turn = bindSession(id, 'pi');
  setActiveLedgerCurrency('CNY');
  onTestFinished(() => __resetActiveLedgerCurrencyForTesting());
  const data = { usage: { settlementId: 'one', receipts: [{ id: 'receipt', model: 'fixture', recordedAt: Date.now(),
    inputTokens: 7, outputTokens: 3, unpriced: true }] } };
  for (const n of [0, 1]) {
    await turn.send();
    if (n) { renewAppSession(); (await open('a')).activate(); }
    await turn.deliver({ source: 'pi', type: 'done', data } as AgentEvent);
    await setImmediate();
  }
  expect(a.db.prepare('SELECT tokens FROM daily_session_usage WHERE session_id=?').pluck().all(id)).toEqual([10]);
  expect(a.db.prepare('SELECT cost_currency FROM daily_model_usage').pluck().all()).toEqual(['CNY']);
});

function seedUsageSession(id: string, ...owners: Awaited<ReturnType<typeof databases>>['a'][]) {
  for (const owner of owners) owner.db.prepare("INSERT INTO sessions(id,source,status,created_at,updated_at,model) VALUES (?,'desktop','active',1,1,'fixture')").run(id);
}

const claudeCumulativeDone = (n: number): AgentEvent => ({ type: 'done', source: 'claude-code',
  data: { modelUsageCumulativeStartsAtZero: true, modelUsage: { fixture: { inputTokens: 7*n, outputTokens: 3*n } } } } as AgentEvent);

it('settles the previous turn while the next Session send is only reserved', async () => {
  const { a } = await databases();
  const id = randomUUID();
  seedUsageSession(id, a);
  const turn = bindSession(id, 'claude-code');
  await turn.send();
  await turn.session.send('next', { afterTurnReserved: async () => {
    await turn.deliver(claudeCumulativeDone(1));
    await setImmediate();
    expect(a.db.prepare('SELECT tokens FROM daily_session_usage').pluck().all()).toEqual([10]);
  } });
});

it('keeps the rejected Claude cumulative snapshot out of the next A turn', async () => {
  const { a, b } = await databases();
  const id = randomUUID();
  seedUsageSession(id, a, b);
  const turn = bindSession(id, 'claude-code');
  await turn.send();
  await turn.deliver(claudeCumulativeDone(1));
  await setImmediate();
  await turn.send();
  commitActiveAppSession('cloud', 'b'); b.activate();
  await turn.deliver(claudeCumulativeDone(2));
  await setImmediate();
  expect(b.db.prepare('SELECT tokens FROM daily_session_usage').all()).toEqual([]);
  commitActiveAppSession('cloud', 'a'); a.activate();
  await turn.send();
  await turn.deliver(claudeCumulativeDone(3));
  await setImmediate();
  expect(a.db.prepare('SELECT tokens FROM daily_session_usage').pluck().all()).toEqual([20]);
  expect(a.db.prepare('SELECT input_tokens+output_tokens FROM daily_model_usage').pluck().all()).toEqual([20]);
});

it('binds an initially ownerless Session on its first actual dispatch', async () => {
  const { a } = await databases();
  const id = randomUUID();
  seedUsageSession(id, a);
  commitActiveAppSession('signed-out');
  clearCurrentDbClient();
  const turn = bindSession(id, 'codex');
  commitActiveAppSession('cloud', 'a'); a.activate();
  await turn.send();
  await turn.deliver({ type: 'done', source: 'codex', data: { usage: { promptTokens: 7, completionTokens: 3 } } } as AgentEvent);
  await setImmediate();
  expect(a.db.prepare('SELECT tokens FROM daily_session_usage').pluck().all()).toEqual([10]);
});

it('starts B with its own Codex process total in both its first read and push', async () => {
  const { a, b } = await databases();
  const id = randomUUID(); seedUsageSession(id, a, b);
  const win = new BrowserWindow({show:false});
  const frames = vi.spyOn(win.webContents, 'send');
  const windows = vi.spyOn(BrowserWindow,'getAllWindows').mockReturnValue([win]);
  onTestFinished(() => { frames.mockRestore(); windows.mockRestore(); });
  const complete = async (n: number) => {
    const turn = bindSession(id, 'codex');
    await turn.send();
    await turn.deliver({ type:'done',source:'codex',data:{usage:{promptTokens:n}} } as AgentEvent);
    await setImmediate();
  };
  await complete(10);
  const before = await codexTotal(); renewAppSession(); expect(await codexTotal()).toBe(before);
  commitActiveAppSession('cloud','b'); b.activate();
  expect.soft(await codexTotal()).toBe(0);
  frames.mockClear();
  await complete(3);
  expect(await codexTotal()).toBe(3);
  expect(frames.mock.calls.find(([ch])=>ch==='usage:today-tokens-changed')?.[1]).toMatchObject({total:3});
});

it.each(['logout','cloud to local','local to cloud'] as const)('rejects both running Claude tasks on %s', async transition => {
  const { a, open } = await databases(); const local=await open(LOCAL_DATA_OWNER_ID);
  if (transition==='local to cloud') { commitActiveAppSession('local'); local.activate(); }
  const tasks=[randomUUID(),randomUUID()].map(id=>{seedUsageSession(id,a,local);return bindSession(id,'claude-code');});
  for (const task of tasks) await task.send();
  if (transition==='logout') commitActiveAppSession('signed-out');
  else if (transition==='cloud to local') { commitActiveAppSession('local'); local.activate(); }
  else { commitActiveAppSession('cloud','a'); a.activate(); }
  for (const task of tasks) await task.deliver(claudeCumulativeDone(1));
  await setImmediate();
  for(const owner of [a,local]) {
    expect(owner.db.prepare('SELECT tokens FROM daily_session_usage').all()).toEqual([]);
    expect(owner.db.prepare('SELECT input_tokens FROM daily_model_usage').all()).toEqual([]);
  }
});

it.each(['claude-code', 'codex', 'pi'] as const)('isolates denied provider and group receipts for %s', async kind => {
  const { a, b } = await databases();
  const id = randomUUID();
  seedUsageSession(id, a, b);
  const { currentProviderPartyUsageStore } = await import('../usage/providerPartyUsageStore.js');
  const bindings = await import('../provider-group/bindings.desktop.js');
  const link = await import('../device-link/index.js');
  const reporter = await import('../provider-group/usageReportRuntime.js');
  const binding = vi.spyOn(bindings, 'readProviderGroupBinding').mockReturnValue({
    groupDeviceId: 'group-owner', memberKey: 'device:self:vendor', providerId: 'group-provider', at: 1,
  });
  const device = vi.spyOn(link, 'getSelfDeviceId').mockReturnValue('self');
  const notice = vi.spyOn(reporter, 'notifyProviderGroupUsage').mockImplementation(() => {});
  const route = vi.spyOn(routeGuard, 'verdictForModelRoute').mockResolvedValue({ kind: 'pass' });
  onTestFinished(() => { route.mockRestore(); });
  setSessionProvider(id, 'vendor');
  const ledger = currentProviderPartyUsageStore();
  const writes = vi.spyOn(ledger, 'record');
  onTestFinished(async () => {
    binding.mockRestore(); device.mockRestore(); notice.mockRestore(); writes.mockRestore();
    setSessionProvider(id, null); await ledger.flush();
  });
  const turn = bindSession(id, kind);
  async function complete(n: number) {
    if (kind === 'claude-code') await turn.deliver(claudeCumulativeDone(n));
    else {
      await turn.deliver({ type: 'status', source: kind, data: { requestUsage: {
        epoch: 'process', models: [{ model: 'fixture', inputTokens: 7*n, outputTokens: 3*n }],
      } } } as AgentEvent);
      await turn.deliver({ type: 'done', source: kind, data: { usage: kind === 'pi'
        ? { inputTokens: 7, outputTokens: 3 } : { promptTokens: 7, completionTokens: 3 } } } as AgentEvent);
    }
    await setImmediate();
  }
  await turn.send(); await complete(1);
  expect(ledger.groupReport('group-owner', null)).toMatchObject([{ inputTokens: 7, outputTokens: 3, turns: 1 }]);
  await turn.send();
  commitActiveAppSession('cloud', 'b'); b.activate();
  const other = currentProviderPartyUsageStore();
  const otherWrites = vi.spyOn(other, 'record');
  onTestFinished(() => { otherWrites.mockRestore(); });
  writes.mockClear(); notice.mockClear();
  await complete(2);
  expect(writes).not.toHaveBeenCalled(); expect(otherWrites).not.toHaveBeenCalled();
  expect(notice).not.toHaveBeenCalled();
  expect(other.query('vendor', 'all').local).toBeNull();
  expect(other.groupReport('group-owner', null)).toEqual([]);
  commitActiveAppSession('cloud', 'a'); a.activate();
  await turn.send(); await complete(3);
  expect.soft(ledger.query('vendor', 'all').local?.models).toMatchObject([{ inputTokens: 14, outputTokens: 6, turns: 2 }]);
  expect.soft(ledger.groupReport('group-owner', null)).toMatchObject([{ inputTokens: 14, outputTokens: 6, turns: 2 }]);
  for (const party of ['local', 'group']) {
    const samples = writes.mock.calls.filter(([owner]) => owner.kind === party).flatMap(([, usage]) => usage.samples);
    expect.soft(samples.reduce((total, row) => total + row.inputTokens, 0)).toBe(7);
    expect.soft(samples.reduce((total, row) => total + row.outputTokens, 0)).toBe(3);
  }
  expect(notice).toHaveBeenCalled();
});

async function openRemoteUsageSession(agentKind: 'acp' | 'claude-code' | 'codex', model: string) {
  const { a } = await databases();
  const id = randomUUID();
  a.db
    .prepare(
      "INSERT INTO sessions(id,source,status,created_at,updated_at,agent_kind,model,agent_device_id) VALUES (?,'desktop','active',1,1,?,?,'share:remote-host')",
    )
    .run(id, agentKind === 'claude-code' ? 'cc' : agentKind, model);
  const started = {
    id: randomUUID(),
    agentKind,
    model,
    shadowDir: '',
    methods: [],
    state: {},
  };
  let activeRunId = 'run-1';
  const makeClient = (runId: string) =>
    ({
      runId,
      callWithId: async () => undefined,
      call: async () => undefined,
      close: async () => undefined,
    }) as unknown as RemoteAgentRunClient;
  const link: RemoteAgentLink = {
    live: async () => makeClient(activeRunId),
    ensure: async () => makeClient(activeRunId),
    begin: () => () => undefined,
    close: async () => undefined,
  };
  const controller = createRemoteAgentHandle({
    link,
    runId: activeRunId,
    started,
    workspace: new ExecutorWorkspace({ workingDir: os.tmpdir() }),
    recordApproval() {},
    newId: randomUUID,
    dispose: async () => undefined,
  });
  const session = new Session({
    id,
    agentKind,
    agentDeviceId: 'share:remote-host',
    workDir: os.tmpdir(),
    handle: controller.handle,
    capabilities: { sameTurnSteer: { supported: true } } as never,
    logger,
    turnStallMs: 0,
  });
  wireSessionToIpc(session);
  onTestFinished(async () => {
    await session.close();
  });

  const dailySessionTokens = () =>
    Number(a.db.prepare('SELECT COALESCE(SUM(tokens), 0) FROM daily_session_usage WHERE session_id=?').pluck().get(id));
  const sessionTotalTokens = () =>
    Number(a.db.prepare('SELECT COALESCE(total_token_usage, 0) FROM sessions WHERE id=?').pluck().get(id));

  function reconnect(runId: string) {
    activeRunId = runId;
    controller.onReconnected(started, runId);
  }
  return { a, id, session, controller, reconnect, dailySessionTokens, sessionTotalTokens };
}

it.each([
  ['acp', 'gemini-4-neon', 'acp-plugin:_root__cindy-antigravity-acp:agy'],
  ['claude-code', 'claude-opus-4-6', 'anthropic'],
] as const)('keeps shared %s task and daily totals aligned across reconnects', async (kind, model, provider) => {
  const { a, id, session, controller, reconnect, dailySessionTokens, sessionTotalTokens } =
    await openRemoteUsageSession(kind, model);
  const window = new BrowserWindow({ show: false });
  const send = vi.spyOn(window.webContents, 'send');
  const windows = vi.spyOn(BrowserWindow, 'getAllWindows').mockReturnValue([window]);
  onTestFinished(() => { send.mockRestore(); windows.mockRestore(); });
  setSessionProvider(id, provider);
  onTestFinished(() => { setSessionProvider(id, null); });
  const dailyModelTokens = a.db.prepare(
    'SELECT SUM(input_tokens + output_tokens + cache_read_tokens + cache_create_tokens) FROM daily_model_usage WHERE agent_kind=?',
  ).pluck();
  const turns = [[100, 135], [100, 270], [50, 355], [170, 560]] as const;
  for (const [index, [inputTokens, expected]] of turns.entries()) {
    if (index) reconnect('run-' + (index + 1));
    expect((await session.send('turn ' + (index + 1))).accepted).toBe(true);
    const data = kind === 'acp' ? {
      type: 'acp/prompt_end', status: 'completed', usageModel: model,
      usage: { inputTokens, outputTokens: 10, cacheReadTokens: 20, cacheCreationTokens: 5 },
    } : {
      modelUsageCumulativeStartsAtZero: index === 0,
      modelUsage: { [model]: { inputTokens, outputTokens: 10, cacheReadInputTokens: 20, cacheCreationInputTokens: 5, costUSD: 0 } },
      usageSegmentsComplete: true,
      usageSegments: [{ id: 'msg_1:__main__', model, inputTokens, outputTokens: 10, cacheReadTokens: 20, cacheCreateTokens: 5 }],
    };
    controller.onEvent({ type: 'done', source: kind, data });
    await vi.waitFor(() => {
      expect(dailySessionTokens()).toBe(expected);
      expect(dailyModelTokens.get(kind)).toBe(expected);
      expect(sessionTotalTokens()).toBe(expected);
      const updates = send.mock.calls.filter(([channel]) => channel === 'usage:session-tokens-changed');
      expect(updates).toHaveLength(index + 1);
      expect(updates.at(-1)?.[1]).toEqual({ sessionId: id, totalTokens: expected });
    });
  }
});

it('records all remote Codex tokens across idle-reclaim reconnects when a legacy host resets segment IDs', async () => {
  const { a, session, controller, reconnect, dailySessionTokens, sessionTotalTokens } =
    await openRemoteUsageSession('codex', 'gpt-6.3-astra');
  let activeRunId = 'run-1';
  const beforeCodexToday = await codexTotal();
  const dailyModelTokens = () =>
    Number(
      a.db
        .prepare(
          "SELECT COALESCE(SUM(input_tokens + output_tokens + cache_read_tokens + cache_create_tokens), 0) FROM daily_model_usage WHERE agent_kind='codex' AND model='gpt-6.3-astra'",
        )
        .pluck()
        .get(),
    );

  expect((await session.send('turn 1')).accepted).toBe(true);
  controller.onEvent(
    {
      type: 'account_usage',
      source: 'codex',
      data: {
        type: 'codex/usage_receipt',
        isSubagent: true,
        usage: {
          promptTokens: 180,
          completionTokens: 20,
          cachedTokens: 0,
          cacheCreationTokens: 0,
          segments: [{ id: 'codex-child:0:1', inputTokens: 180, outputTokens: 20, cacheReadTokens: 0, cacheCreateTokens: 0 }],
        },
      },
    },
    activeRunId,
  );
  controller.onEvent(
    {
      type: 'done',
      source: 'codex',
      data: {
        usage: {
          promptTokens: 100,
          completionTokens: 50,
          cachedTokens: 850,
          cacheCreationTokens: 0,
          segments: [
            { id: 'codex:0:1', inputTokens: 40, outputTokens: 20, cacheReadTokens: 340, cacheCreateTokens: 0 },
            { id: 'codex:0:2', inputTokens: 60, outputTokens: 30, cacheReadTokens: 510, cacheCreateTokens: 0 },
          ],
        },
      },
    },
    activeRunId,
  );
  await vi.waitFor(() => {
    expect(dailySessionTokens()).toBe(1200);
    expect(dailyModelTokens()).toBe(1200);
    expect(sessionTotalTokens()).toBe(1200);
  });

  expect((await session.send('turn 2')).accepted).toBe(true);
  controller.onEvent(
    {
      type: 'account_usage',
      source: 'codex',
      data: {
        type: 'codex/usage_receipt',
        usage: {
          promptTokens: 50,
          completionTokens: 10,
          cachedTokens: 240,
          cacheCreationTokens: 0,
          segments: [{ id: 'codex:0:3', inputTokens: 50, outputTokens: 10, cacheReadTokens: 240, cacheCreateTokens: 0 }],
        },
      },
    },
    activeRunId,
  );
  controller.onEvent(
    {
      type: 'done',
      source: 'codex',
      data: {
        usage: {
          promptTokens: 110,
          completionTokens: 30,
          cachedTokens: 560,
          cacheCreationTokens: 0,
          segments: [
            { id: 'codex:0:3', inputTokens: 50, outputTokens: 10, cacheReadTokens: 240, cacheCreateTokens: 0 },
            { id: 'codex:0:4', inputTokens: 60, outputTokens: 20, cacheReadTokens: 320, cacheCreateTokens: 0 },
          ],
        },
      },
    },
    activeRunId,
  );
  await vi.waitFor(() => {
    expect(dailySessionTokens()).toBe(1900);
    expect(dailyModelTokens()).toBe(1900);
    expect(sessionTotalTokens()).toBe(1900);
  });

  activeRunId = 'run-2';
  reconnect(activeRunId);
  expect((await session.send('turn 3 after idle reclaim')).accepted).toBe(true);
  controller.onEvent(
    {
      type: 'account_usage',
      source: 'codex',
      data: {
        type: 'codex/usage_receipt',
        isSubagent: true,
        usage: {
          promptTokens: 120,
          completionTokens: 30,
          cachedTokens: 0,
          cacheCreationTokens: 0,
          segments: [{ id: 'codex-child:0:1', inputTokens: 120, outputTokens: 30, cacheReadTokens: 0, cacheCreateTokens: 0 }],
        },
      },
    },
    activeRunId,
  );
  controller.onEvent(
    {
      type: 'done',
      source: 'codex',
      data: {
        usage: {
          promptTokens: 80,
          completionTokens: 20,
          cachedTokens: 400,
          cacheCreationTokens: 0,
          segments: [
            { id: 'codex:0:1', inputTokens: 30, outputTokens: 10, cacheReadTokens: 160, cacheCreateTokens: 0 },
            { id: 'codex:0:2', inputTokens: 50, outputTokens: 10, cacheReadTokens: 240, cacheCreateTokens: 0 },
          ],
        },
      },
    },
    activeRunId,
  );
  await vi.waitFor(() => {
    expect(dailySessionTokens()).toBe(2550);
    expect(dailyModelTokens()).toBe(2550);
    expect(sessionTotalTokens()).toBe(2550);
  });

  activeRunId = 'run-3';
  reconnect(activeRunId);
  let turn4DoneDelivered = false;
  const unsubscribeTurn4Done = session.onEvent((event) => {
    if (event.type === 'done') turn4DoneDelivered = true;
  });
  onTestFinished(unsubscribeTurn4Done);
  expect((await session.send('turn 4 terminal error with usage')).accepted).toBe(true);
  controller.onEvent(
    {
      type: 'error',
      source: 'codex',
      data: {
        isTerminal: true,
        message: 'upstream interrupted',
        usage: {
          promptTokens: 20,
          completionTokens: 5,
          cachedTokens: 75,
          cacheCreationTokens: 0,
          segments: [{ id: 'codex:0:1', inputTokens: 20, outputTokens: 5, cacheReadTokens: 75, cacheCreateTokens: 0 }],
        },
      },
    },
    activeRunId,
  );
  controller.onEvent(
    {
      type: 'done',
      source: 'codex',
      data: {
        usage: {
          promptTokens: 20,
          completionTokens: 5,
          cachedTokens: 75,
          cacheCreationTokens: 0,
          segments: [{ id: 'codex:0:1', inputTokens: 20, outputTokens: 5, cacheReadTokens: 75, cacheCreateTokens: 0 }],
        },
      },
    },
    activeRunId,
  );
  await vi.waitFor(() => {
    expect(turn4DoneDelivered).toBe(true);
    expect(dailySessionTokens()).toBe(2650);
    expect(dailyModelTokens()).toBe(2650);
    expect(sessionTotalTokens()).toBe(2650);
  });
  await setImmediate();
  expect(dailySessionTokens()).toBe(2650);
  expect(dailyModelTokens()).toBe(2650);
  expect(sessionTotalTokens()).toBe(2650);
  expect((await codexTotal()) - beforeCodexToday).toBe(2650);
});
