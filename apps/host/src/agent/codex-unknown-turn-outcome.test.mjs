import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, test } from 'node:test';
import {
  TURN_OUTCOME_UNKNOWN_MESSAGE,
  TURN_OUTCOME_UNKNOWN_REASON,
} from '@cindy/maker-shared/error-redaction';
import { CONTINUE_AFTER_ERROR_PROMPT } from '@cindy/maker-shared/synthetic-trigger';
import { Maker } from '../../../../packages/maker-core/src/maker.ts';
import { CodexAgent } from '../../../../packages/maker-core/src/agents/codex/index.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { markSessionTurnEndedDurable, markSessionTurnStartedDurable } from '../../../desktop/src/main/localDb/sessionActiveTurn.ts';
import {
  getPersistedInputClientIds,
  loadAgentInputQueueSnapshotState,
  readPersistedInputReceiptStates,
  saveAgentInputQueueSnapshot,
} from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.ts';
import { createHostMessageStore } from '../message-store.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { configureHostOwner } from './claude-auth.mjs';
import { createInputQueue } from './input-queue.mjs';

const SESSION_ID = 'unknown-outcome-task';
const ORIGINAL = 'ORIGINAL_REQUEST';
const cleanups = [];
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = Object.assign(
  (callback, delay, ...args) => realSetTimeout(callback, delay > 50_000 && delay <= 60_000 ? 400 : delay, ...args),
  realSetTimeout,
);

after(() => { globalThis.setTimeout = realSetTimeout; });
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const FAKE_CODEX = `const fs = require('fs'), path = require('path'), Module = require('module');
const resolveFilename = Module._resolveFilename;
Module._resolveFilename = (request, ...rest) =>
  path.basename(request) === 'app-server' ? path.join(__dirname, 'entry.cjs') : resolveFilename(request, ...rest);
const ledger = path.join(__dirname, 'ledger.jsonl');
const mode = fs.readFileSync(path.join(__dirname, 'mode'), 'utf8');
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
const count = () => fs.existsSync(ledger) ? fs.readFileSync(ledger, 'utf8').split('\\n').filter(Boolean).length : 0;
const record = (request, executed) => fs.appendFileSync(ledger, JSON.stringify({ executed, input: JSON.stringify(request.params.input) }) + '\\n');
let thread = 0;
require('readline').createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  if (request.id === undefined || !request.method) return;
  const reply = result => send({ id: request.id, result });
  const reject = message => { record(request, false); send({ id: request.id, error: { code: -32600, message } }); };
  if (request.method === 'initialize') return reply({ userAgent: 'fake', codexHome: __dirname, platformOs: 'macos', defaultModel: 'gpt-5.4' });
  if (request.method === 'thread/start' || request.method === 'thread/resume') {
    const id = request.params.threadId || '0199ae4e-d6b0-7755-a755-66754cd7a84' + thread++;
    return reply({ thread: { id }, model: 'gpt-5.4', modelProvider: 'openai', cwd: '/tmp' });
  }
  if (request.method !== 'turn/start') return reply({});
  const step = mode.split(',')[count()] || 'ok';
  if (step === 'reject') return reject('invalid request: fixture');
  if (step === 'not-found') return reject('thread not found');
  if (step === 'reject-exit') { reject('invalid request: fixture'); return setTimeout(() => process.exit(0), 20); }
  record(request, true);
  if (step === 'exit') return process.exit(0);
  if (step === 'timeout') return;
  const threadId = request.params.threadId, turn = { id: 'turn-' + count(), status: 'inProgress' };
  reply({ turn });
  send({ method: 'turn/started', params: { threadId, turn } });
  setTimeout(() => send({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed' } } }), 10);
});
`;

const silentLogger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return silentLogger; } };

function memoryStorage() {
  const rows = new Map();
  return {
    async create(row) { rows.set(row.id, { ...row, createdAt: Date.now(), updatedAt: Date.now() }); return rows.get(row.id); },
    async get(id) { return rows.get(id) ?? null; },
    async list() { return [...rows.values()]; },
    async update(id, patch) { rows.set(id, { ...rows.get(id), ...patch, updatedAt: Date.now() }); return rows.get(id); },
    async compareAndClearSdkSessionId() { return false; },
    async delete(id) { rows.delete(id); },
  };
}

async function waitUntil(check, label, timeoutMs = 10_000) {
  const deadline = performance.now() + timeoutMs;
  while (!check()) {
    if (performance.now() > deadline) assert.fail(`condition not reached: ${label}`);
    await new Promise(resolve => realSetTimeout(resolve, 5));
  }
}

// real-wait: 真实子进程和队列要有机会做出多余的重发，才能证明没有发生
const settle = () => new Promise(resolve => realSetTimeout(resolve, 150));

async function createHost(mode) {
  const profileDir = mkdtempSync(path.join(os.tmpdir(), 'cindy-unknown-outcome-'));
  cleanups.push(() => rmSync(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const ownerId = `unknown-outcome-${randomUUID().slice(0, 8)}`;
  configureAppDataDir(path.join(profileDir, 'app-data'));
  configureHostOwner({ userDataDir: profileDir, ownerId });
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({
    userDataDir: profileDir, ownerId, isPackaged: false, drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: process.env.CINDY_HOST_SQLITE_VEC_PATH?.trim() || layout.sqliteVecPath,
  });
  const dbClient = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => opened.db.close() });
  cleanups.push(() => dbClient.dispose());
  setCurrentDbClient(dbClient, ownerId);
  const now = Date.now();
  opened.db.prepare(`INSERT INTO sessions
    (id, title, working_dir, model, effort, permission_mode, status, agent_kind, source, workspace_kind, created_at, updated_at)
    VALUES (?, ?, ?, 'gpt-5.4', 'medium', 'default', 'active', 'codex', 'desktop', 'project', ?, ?)`)
    .run(SESSION_ID, SESSION_ID, profileDir, now, now);
  const fakeCodexPath = path.join(profileDir, 'codex.cjs');
  writeFileSync(fakeCodexPath, FAKE_CODEX);
  writeFileSync(path.join(profileDir, 'entry.cjs'), '');
  const fakeCodexEnv = { NODE_OPTIONS: `--require ${JSON.stringify(fakeCodexPath.replaceAll('\\', '/'))}` };
  writeFileSync(path.join(profileDir, 'mode'), mode);
  const authenticated = async () => ({ authenticated: true });
  const agent = new CodexAgent({
    auth: { getState: authenticated, triggerLogin: authenticated, async logout() {}, async getAuthEnv() { return fakeCodexEnv; } },
    runtimeConfig: {}, binaryPath: process.execPath, logger: silentLogger,
  });
  const maker = new Maker({ agents: { codex: agent }, storage: memoryStorage(), logger: silentLogger });
  cleanups.push(() => agent.dispose());

  const createQueue = () => {
    const queue = createInputQueue({
      getMaker: () => maker,
      getOwner: getCurrentDbClientSnapshot,
      readOwnerStamp: () => ({ dataOwnerId: ownerId }),
      statDirectory: async () => ({ isDirectory: () => true }),
      readSession: async id => ({
        id, status: 'active', agentKind: 'codex', model: 'gpt-5.4', workingDir: profileDir,
        providerId: null, permissionMode: 'default', planModeEnabled: false,
      }),
      readAuthorizationHistory: async () => [],
      markStarted: markSessionTurnStartedDurable,
      markEnded: (id, endedAt) => markSessionTurnEndedDurable(id, endedAt),
      persistMessage: createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish: () => {} }),
      sent: () => {},
      admitLocalRoute: async () => {},
      hub: { publish: () => {} },
      loadQueueSnapshot: loadAgentInputQueueSnapshotState,
      persistQueueSnapshot: saveAgentInputQueueSnapshot,
      getPersistedClientIds: getPersistedInputClientIds,
      readPersistedInputReceipts: readPersistedInputReceiptStates,
      supersedeRetriedUserTurn: async () => [],
    });
    cleanups.push(() => queue.dispose?.());
    return queue;
  };
  const ledgerPath = path.join(profileDir, 'ledger.jsonl');
  return {
    createQueue,
    db: opened.db,
    requests: () => existsSync(ledgerPath)
      ? readFileSync(ledgerPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [],
    executions(text) { return this.requests().filter(row => row.executed && row.input.includes(text)); },
    errorRows: () => opened.db.prepare(`SELECT content FROM messages WHERE session_id = ? AND role = 'error'`)
      .all(SESSION_ID).map(row => JSON.parse(row.content)),
    turnMarker: () => opened.db.prepare(
      'SELECT active_turn_started_at AS startedAt, last_turn_ended_at AS endedAt FROM sessions WHERE id = ?',
    ).get(SESSION_ID),
  };
}

function input(text, patch = {}) {
  const clientId = randomUUID();
  return {
    clientId, text, persistedContent: text,
    chatMessage: { clientId, role: 'user', content: text, createdAt: new Date().toISOString() },
    createOpts: { id: SESSION_ID, agentKind: 'codex', workingDir: os.tmpdir(), model: 'gpt-5.4', permissionMode: 'default' },
    ...patch,
  };
}

async function sendOriginal(mode) {
  const host = await createHost(mode);
  const queue = host.createQueue();
  await queue.ensureQueueRestored(SESSION_ID);
  const coordinator = queue.orcaCoordinator();
  coordinator.enqueue(SESSION_ID, input(ORIGINAL));
  return { host, queue, coordinator, projection: () => coordinator.getProjection(SESSION_ID) };
}

for (const failure of ['timeout', 'exit']) {
  for (const action of ['none', 'retry', 'continue', 'copy-and-send', 'restart']) {
    test(`Host keeps a written Codex turn at one execution: ${failure}, ${action}`, async () => {
      const { host, queue, coordinator, projection } = await sendOriginal(failure);
      await waitUntil(() => projection().error, 'unknown outcome shown');
      await settle();
      assert.equal(projection().error, TURN_OUTCOME_UNKNOWN_MESSAGE);
      assert.equal(projection().errorReason, TURN_OUTCOME_UNKNOWN_REASON);
      assert.equal(projection().errorRetryText, null);
      assert.equal(projection().tailRecovery?.action, 'dismiss');
      assert.equal(projection().autoResumePending, undefined);

      if (action === 'retry') await queue.retryLastError(SESSION_ID);
      if (action === 'continue') coordinator.enqueue(SESSION_ID, input(CONTINUE_AFTER_ERROR_PROMPT));
      if (action === 'copy-and-send') {
        coordinator.enqueue(SESSION_ID, input(`COPIED ${ORIGINAL}`));
        await waitUntil(() => host.executions(`COPIED ${ORIGINAL}`).length === 1, 'copied message executed');
      }
      if (action === 'restart') {
        const marker = host.turnMarker();
        assert.ok(marker.startedAt > 0 && marker.startedAt <= marker.endedAt, JSON.stringify(marker));
        await queue.dispose();
        const restarted = host.createQueue();
        await restarted.ensureQueueRestored(SESSION_ID);
        restarted.resumeRestoredQueueForStartup(SESSION_ID);
      }
      await settle();

      const requests = host.requests();
      assert.equal(requests.length, action === 'copy-and-send' ? 2 : 1);
      assert.equal(requests.filter(row => row.input.split(ORIGINAL).length !== 2).length, 0);
      assert.deepEqual(host.errorRows().map(row => [row.message, row.reason]), [
        [TURN_OUTCOME_UNKNOWN_MESSAGE, TURN_OUTCOME_UNKNOWN_REASON],
      ]);
      if (action === 'copy-and-send') assert.equal(projection().error, null);
      else if (action !== 'restart') assert.equal(projection().error, TURN_OUTCOME_UNKNOWN_MESSAGE);
    });
  }
}

for (const failure of ['reject', 'reject-exit']) {
  test(`Host still retries a Codex turn that was explicitly refused: ${failure}`, async () => {
    const { host, queue, projection } = await sendOriginal(failure);
    await waitUntil(() => projection().error, 'rejection shown');
    await settle();
    assert.notEqual(projection().errorReason, TURN_OUTCOME_UNKNOWN_REASON);
    await queue.retryLastError(SESSION_ID);
    await waitUntil(() => host.executions(ORIGINAL).length === 1, 'retry executed');
    await settle();
    assert.equal(host.executions(ORIGINAL).length, 1);
  });
}

test('Host recovers a missing Codex thread and runs the message once', async () => {
  const { host, projection } = await sendOriginal('not-found');
  await waitUntil(() => host.executions(ORIGINAL).length === 1, 'recovered send executed');
  await settle();
  assert.equal(host.requests().length, 2);
  assert.equal(projection().error, null);
});

test('Host reports an unknown outcome when the recovered send is the one left unanswered', async () => {
  const { host, queue, projection } = await sendOriginal('not-found,timeout');
  await waitUntil(() => projection().error, 'unknown outcome shown');
  await settle();
  assert.equal(projection().errorReason, TURN_OUTCOME_UNKNOWN_REASON);
  await queue.retryLastError(SESSION_ID);
  await settle();
  assert.equal(host.executions(ORIGINAL).length, 1);
});

test('Host leaves a user stop unchanged while Codex has not answered', async () => {
  const { host, queue, projection } = await sendOriginal('timeout');
  await waitUntil(() => host.requests().length === 1, 'turn written');
  await queue.stop(SESSION_ID);
  // real-wait: 等过缩短后的 400ms 请求超时，确认停止后不会再报结果不明
  await new Promise(resolve => realSetTimeout(resolve, 600));
  assert.notEqual(projection().errorReason, TURN_OUTCOME_UNKNOWN_REASON);
  assert.equal(host.executions(ORIGINAL).length, 1);
});
