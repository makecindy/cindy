import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import Database from 'better-sqlite3';
import { eq, getTableColumns, getTableName } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { WebSocket, WebSocketServer } from 'ws';
import { DeviceLinkClient, PROTOCOL_VERSION } from '@cindy/device-link';
import { createOrcaMcpServer } from '@cindy/mcps';

import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.ts';
import { MAKER_PUSH, MAKER_INVOKE } from '../../../desktop/src/main/maker-ipc/channels.ts';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { getCurrentDbClientSnapshot, setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import {
  getPersistedInputClientIds, loadAgentInputQueueSnapshot, loadAgentInputQueueSnapshotState, saveAgentInputQueueSnapshot,
} from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.ts';
import {
  agentInputQueueSnapshots, botProfiles, botSessionLinks, messages, orcaTeams, orcaWorkerCreationReservations, orcaWorkers, sessions,
} from '../../../desktop/src/main/localDb/schema.ts';
import { bindOrcaTeamStoreOutput } from '../../../desktop/src/main/localDb/orcaTeamStore.ts';
import { createHostDeviceLink } from '../device-link.ts';
import { createEventHub } from '../events.mjs';
import { createHostMessageStore } from '../message-store.ts';
import { createHostService } from '../service.mjs';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { createInputQueue } from './input-queue.mjs';
import { createHostOrca } from './orca.ts';
import { createHostOrcaMcp } from './orca-mcp.ts';
import { createHostWorktreeLifecycle } from './worktree-lifecycle.ts';

const require = createRequire(new URL('../../../desktop/package.json', import.meta.url));
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');

const model = { id: 'orca-fixture-model', name: 'Fixture', displayName: 'Fixture', efforts: ['medium'], defaultEffort: 'medium' };
const provider = { id: 'orca-fixture-provider', name: 'Fixture route', source: 'user', connected: true, agents: ['codex'],
  routing: { codex: { authStrategy: 'api-key' } }, models: { codex: [model] } };
const ownerId = 'orca-fixture-owner';

async function until(read) {
  const untilMs = Date.now() + 3000;
  do {
    const value = await read();
    if (value) return value;
    await delay(10);
  } while (Date.now() < untilMs);
  assert.fail('Timed out waiting for Orca flow');
}

function relay() {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  const sockets = new Map();
  server.on('connection', (socket, request) => {
    const peer = /^Bearer orca-fixture-(host|desktop|ios)$/.exec(request.headers.authorization ?? '')?.[1];
    if (!peer) { socket.close(1008); return; }
    sockets.set(peer, socket);
    socket.on('message', raw => {
      const message = JSON.parse(raw.toString());
      if (message.kind === 'hello') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello-ack',
          payload: { serverProtocolVersion: PROTOCOL_VERSION, deviceId: peer, userId: ownerId, capabilities: [] } }));
      } else if (message.kind === 'ping') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      } else if (sockets.get(message.dst)?.readyState === WebSocket.OPEN) {
        sockets.get(message.dst).send(JSON.stringify({ ...message, src: peer }));
      }
    });
    socket.on('close', () => { if (sockets.get(peer) === socket) sockets.delete(peer); });
  });
  return server;
}

async function openController(url, id, topics) {
  const client = new DeviceLinkClient({
    getWsUrl: () => url, getToken: async () => `orca-fixture-${id}`,
    getHello: () => ({ deviceName: id, platform: id === 'desktop' ? 'darwin' : 'ios', appVersion: 'test' }),
    createWebSocket: (address, headers) => new WebSocket(address, { headers }),
  });
  const pushes = [];
  client.onFrame(frame => { if (frame.kind === 'push') pushes.push(frame.payload); });
  try {
    client.start();
    await until(() => client.getStatus() === 'online');
    await client.openLink('host', { controllerName: id, protocolVersion: PROTOCOL_VERSION, appVersion: 'test', capabilities: [] });
    const invoke = (channel, ...args) => client.invoke('host', { channel, args }, 3500);
    const subscribe = await invoke('device-link:subscribe', { topics });
    assert.equal(subscribe.ok, true, JSON.stringify(subscribe));
    return { client, invoke, pushes };
  } catch (error) {
    client.stop();
    throw error;
  }
}

async function fromAgent(mcp, id, name, args) {
  const server = createOrcaMcpServer(mcp.deps, { sessionId: id, agentKind: 'codex', workingDir: '/tmp',
    mcpCallerAttested: true, mcpCallerKind: 'root' });
  const client = new Client({ name: 'orca-test', version: '0.0.0' });
  const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([client.connect(clientTx), server.connect(serverTx)]);
    const result = (await client.callTool({ name, arguments: args })).content[0].text;
    assert.match(result, /^\s*\{/, result);
    return JSON.parse(result);
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
}

// Device Link's real inbound dispatch, shared UI/MCP handlers and Host queue on
// isolated SQLite. Existing service tests alone cannot detect missing Host
// ports, a leaked confirmation, or a report lost when rebuilding the runtime.
// Minimal failures: Auto -> Full without consent, or a persisted Worker report
// after restart. Node Host integration only, with a synthetic engine and relay.
test('controllers share the authoritative Orca team, permission decisions and persisted report delivery', async t => {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-orca-'));
  configureAppDataDir(profile);
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', ownerId, true);
  const sql = new Database(path.join(profile, 'orca.sqlite'));
  for (const table of [sessions, messages, orcaTeams, orcaWorkers, orcaWorkerCreationReservations, agentInputQueueSnapshots, botSessionLinks, botProfiles]) {
    const name = getTableName(table);
    const columns = Object.values(getTableColumns(table)).map(column => `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}`);
    sql.exec(`CREATE TABLE "${name}" (${columns.join(',')})`);
  }
  sql.exec(`CREATE TABLE im_bindings (target_session_id TEXT);
    CREATE UNIQUE INDEX active_team ON orca_teams (lead_session_id) WHERE status = 'active';
    CREATE UNIQUE INDEX worker_session ON orca_workers (session_id);
    CREATE UNIQUE INDEX message_client ON messages (session_id, client_id);`);
  const db = createDbClientForHandle({ db: sql, drizzle: drizzle(sql) });
  setCurrentDbClient(db, ownerId);
  const insert = (id, opts = {}) => db.drizzle.insert(sessions).values({
    id, title: opts.title ?? id, status: 'active', source: 'desktop', workingDir: profile, workspaceKind: 'project',
    agentKind: 'codex', model: model.id, providerId: provider.id, effort: 'medium', permissionMode: opts.permissionMode ?? 'auto',
    createdAt: Date.now(), updatedAt: Date.now(),
  });
  for (const id of ['lead', 'unattended']) await insert(id);
  const server = relay();
  await once(server, 'listening');
  const url = `ws://127.0.0.1:${server.address().port}`;
  const clients = new Set();
  let runtime;
  t.after(async () => {
    for (const item of clients) item.client.stop();
    await runtime?.stop();
    for (const socket of server.clients) socket.terminate();
    await new Promise(resolve => server.close(resolve));
    clearCurrentDbClient(db);
    sql.close();
    commitVolatileAppSession('signed-out', null, true);
    await fs.rm(profile, { recursive: true, force: true });
  });

  async function start() {
    const hub = createEventHub();
    const maker = createFakeMaker();
    const create = maker.createSession;
    const read = async id => {
      const [row] = await db.drizzle.select().from(sessions).where(eq(sessions.id, id)).limit(1);
      return row ?? null;
    };
    maker.getSessionMeta = async id => {
      const row = await read(id);
      return row && { id, agentKind: 'codex', model: row.model, workDir: row.workingDir,
        providerId: row.providerId, permissionMode: row.permissionMode };
    };
    maker.getCapabilities = () => ({ availableModels: [model] });
    maker.createSession = async opts => {
      await orca.prepareStart(opts.id, opts);
      if (!(await read(opts.id))) await insert(opts.id, opts);
      const session = await create(opts);
      session.setVendorOptions = async patch => { session.options.vendorOptions = { ...session.options.vendorOptions, ...patch }; };
      session.closeIfIdle = async () => { if (session.running) return false; await maker.closeSession(session.id); return true; };
      session.getStatus = () => session.running ? 'running' : 'idle';
      orca.started(opts.id, opts);
      return session;
    };
    function terminal(session, text) {
      session.emit({ type: 'text', source: 'codex', data: { text } });
      session.emit({ type: 'done', source: 'codex', data: { result: text },
        sessionInstanceId: session.instanceId, sessionTurnGeneration: session.getTurnGeneration() });
    }
    maker.onSent(id => {
      const session = maker.getSession(id);
      if (typeof session?.sent.at(-1) === 'string' && session.sent.at(-1).includes('Orca Worker 已就绪')) {
        setImmediate(() => terminal(session, 'ready'));
      }
    });
    const persist = createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish: hub.publish });
    const input = createInputQueue({ getMaker: () => maker, getOwner: getCurrentDbClientSnapshot,
      getOrca: () => orca, readSession: read, persistMessage: persist, hub,
      persistQueueSnapshot: saveAgentInputQueueSnapshot, loadQueueSnapshot: loadAgentInputQueueSnapshotState,
      getPersistedClientIds: getPersistedInputClientIds, loadClearBoundary: async () => null,
      assertProviderExecutionSupported() {}, admitLocalRoute: async () => {},
    });
    let host;
    const orca = createHostOrca({
      profileDir: profile, ownerDir: profile, current: () => true, getMaker: () => maker, input,
      selection: { admitLocalRoute: async () => {}, assertReviewSettingsUnlocked: async () => {} }, modelGroups: {},
      readProviderViews: async () => [provider], assertProviderExecutionSupported() {}, readClaudeApiKey: () => null,
      admitPluginEngine: () => { throw new Error('Fixture only offers Codex'); }, selfDeviceId: () => 'host',
      hasConfirmationChannel: id => host.hasOrcaConfirmationChannel(id), t: key => key, publish: hub.publish,
    });
    await orca.initialize();
    bindOrcaTeamStoreOutput({ broadcastSessionPatch: (sessionId, patch) => hub.publish({ type: 'session_changed', sessionId, patch }),
      compactSessionToolResults: async () => {} });
    const mcp = createHostOrcaMcp({ orca, getMaker: () => maker, readProviderViews: async () => [provider], selection: {},
      persistUserMessage: (id, body) => persist(id, { ...body, role: 'user' }),
      wireSession: session => input.startPorts().bindSession(session.id, session),
      broadcastWorkerChanged: leadSessionId => hub.publish({ type: 'orca_worker_changed', leadSessionId, sessionId: leadSessionId }),
    });
    const service = createHostService({ getSession: read, devBearerAuthorized: true, input,
      interactions: {
        pending: id => orca.pendingConfirmations(id).map(({ request }) => ({ requestId: request.requestId, request })),
        respond: orca.respond,
      },
      getState: () => ({ authenticated: true, ready: true }),
    });
    host = createHostDeviceLink({ getOrca: () => orca, profileDir: profile, worktree: createHostWorktreeLifecycle(profile),
      version: 'test', sessionInTurn: input.isTurnRunning, getWsUrl: () => url,
      getToken: async () => 'orca-fixture-host', canRegister: () => true, invoke: service, subscribe: hub.subscribe,
    });
    await host.setEnabled(true);
    await until(() => host.state().status === 'online');
    return { orca, mcp, input, maker, terminal, async stop() { input.beginStop(); orca.close(); await host.stop(); await input.dispose(); } };
  }
  runtime = await start();
  const open = async (id, topics) => {
    const item = await openController(url, id, topics);
    clients.add(item);
    return item;
  };
  let desktop = await open('desktop', ['sessions', 'session:lead']);
  let phone = await open('ios', ['sessions', 'session:lead']);
  const call = async (controller, channel, ...args) => {
    const result = await controller.invoke(channel, ...args);
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.result;
  };
  const first = await call(desktop, MAKER_INVOKE.SESSION_ENABLE_ORCA, 'lead', {
    workerAgent: 'codex', model: model.id, providerId: provider.id, label: 'first', workerPermissionMode: 'auto',
  });
  const second = await call(phone, MAKER_INVOKE.WORKER_CREATE, {
    leadSessionId: 'lead', agent: 'codex', model: model.id, providerId: provider.id, role: 'reviewer', label: 'second',
  });
  const sameteam = await call(desktop, MAKER_INVOKE.WORKER_LIST, 'lead');
  assert.deepEqual(sameteam.map(row => row.id).sort(), [first.workerId, second.workerId].sort());
  assert.deepEqual(await call(phone, MAKER_INVOKE.WORKER_LIST, 'lead'), sameteam);
  await until(() => !runtime.input.isTurnRunning(first.workerSessionId) && !runtime.input.isTurnRunning(second.workerSessionId));
  const dispatch = await fromAgent(runtime.mcp, 'lead', 'send_to_worker', {
    target_session_id: first.workerSessionId, message: 'check the fixture',
  });
  assert.equal(dispatch.ok, true, JSON.stringify(dispatch));
  runtime.terminal(runtime.maker.getSession(first.workerSessionId), 'checked the fixture');
  await until(() => runtime.maker.getSession('lead')?.sent.some(text => typeof text === 'string' && text.includes('checked the fixture')));

  const before = sql.prepare('SELECT count(*) AS count FROM orca_teams').get().count;
  const ignored = await fromAgent(runtime.mcp, 'unattended', 'start_team', { worker_permission_mode: 'bypassPermissions' });
  assert.equal(ignored.errorCode ?? ignored.error_code ?? ignored.code, 'USER_CANCELLED', JSON.stringify(ignored));
  assert.match(ignored.data.hint, /connected device/);
  assert.equal(sql.prepare('SELECT count(*) AS count FROM orca_teams').get().count, before);
  assert.equal(JSON.parse(await fs.readFile(path.join(profile, 'orca-worker-creation.json'), 'utf8')), 'auto');
  assert.equal(runtime.orca.pendingConfirmations('unattended').length, 0);
  assert.equal((await phone.invoke(MAKER_INVOKE.WORKER_ARCHIVE, { leadSessionId: 'unattended', workerId: first.workerId })).ok, false);

  await call(phone, 'device-link:subscribe', { topics: ['session:unattended'] });
  const denial = fromAgent(runtime.mcp, 'unattended', 'start_team', { worker_permission_mode: 'bypassPermissions' });
  const [pending] = await until(async () => {
    const requests = await call(phone, MAKER_INVOKE.GET_PENDING_INTERACTIONS, 'unattended');
    return requests.length ? requests : null;
  });
  await until(() => phone.pushes.some(push => push.channel === MAKER_PUSH.INTERACTION_REQUEST &&
    push.payload?.request?.requestId === pending.requestId));
  assert.equal(desktop.pushes.some(push => push.channel === MAKER_PUSH.INTERACTION_REQUEST), false);
  assert.equal(sql.prepare('SELECT count(*) AS count FROM orca_teams').get().count, before);
  await call(phone, MAKER_INVOKE.RESOLVE_INTERACTION, pending.requestId, { kind: 'permission', behavior: 'deny' });
  assert.equal((await denial).errorCode, 'USER_CANCELLED');
  assert.equal(sql.prepare('SELECT count(*) AS count FROM orca_teams').get().count, before);
  assert.equal(JSON.parse(await fs.readFile(path.join(profile, 'orca-worker-creation.json'), 'utf8')), 'auto');

  const approval = fromAgent(runtime.mcp, 'unattended', 'start_team', { worker_permission_mode: 'bypassPermissions' });
  const [nextPending] = await until(async () => {
    const requests = await call(phone, MAKER_INVOKE.GET_PENDING_INTERACTIONS, 'unattended');
    return requests.length ? requests : null;
  });
  assert.notEqual(nextPending.requestId, pending.requestId);
  await call(phone, MAKER_INVOKE.RESOLVE_INTERACTION, nextPending.requestId, { kind: 'permission', behavior: 'allow' });
  assert.equal((await approval).ok, true);
  assert.equal(JSON.parse(await fs.readFile(path.join(profile, 'orca-worker-creation.json'), 'utf8')), 'bypassPermissions');

  const secondAssignment = await fromAgent(runtime.mcp, 'lead', 'send_to_worker', {
    target_session_id: second.workerSessionId, message: 'review independently',
  });
  assert.equal(secondAssignment.ok, true, JSON.stringify(secondAssignment));
  const ownContext = { sessionId: second.workerSessionId, agentKind: 'codex', mcpCallerAttested: true,
    mcpCallerKind: 'root', vendorOptions: runtime.maker.getSession(second.workerSessionId).options.vendorOptions };
  const report = await runtime.mcp.bridge.invokeTool(ownContext, 'send_to_lead', {
    worker_id: second.workerId, message: 'review report survives restart',
  });
  assert.notEqual(report.isError, true, JSON.stringify(report));
  const saved = await loadAgentInputQueueSnapshot('lead');
  assert.equal(saved.filter(item => item.orcaReportDelivery?.workerId === second.workerId).length, 1);
  const reportClientId = saved.find(item => item.orcaReportDelivery?.workerId === second.workerId).clientId;
  assert.equal(sql.prepare('SELECT count(*) AS count FROM messages WHERE client_id = ?').get(reportClientId).count, 0);

  await call(phone, MAKER_INVOKE.WORKER_ARCHIVE, { leadSessionId: 'lead', workerId: first.workerId });
  assert.equal(sql.prepare('SELECT status FROM sessions WHERE id = ?').get(first.workerSessionId).status, 'archived');
  for (const item of clients) item.client.stop();
  clients.clear();
  await runtime.stop();
  const stopped = await loadAgentInputQueueSnapshotState('lead');
  assert.equal(stopped.orcaReportsStopped, false);
  assert.equal(stopped.items.some(item => item.clientId === reportClientId), true);
  runtime = await start();
  const sentDuringShutdown = [];
  runtime.maker.onSent(id => sentDuringShutdown.push(id));
  runtime.input.beginStop();
  const closingQueue = runtime.input.orcaCoordinator();
  await closingQueue.ensureQueueRestored('lead');
  assert.equal(closingQueue.getProjection('lead').pendingQueue.some(item => item.clientId === reportClientId), true);
  await runtime.stop();
  assert.deepEqual(sentDuringShutdown, []);
  assert.equal(sql.prepare('SELECT count(*) AS count FROM messages WHERE client_id = ?').get(reportClientId).count, 0);

  runtime = await start();
  desktop = await open('desktop', ['sessions', 'session:lead']);
  phone = await open('ios', ['sessions', 'session:lead']);
  for (const controller of [desktop, phone]) {
    assert.deepEqual((await call(controller, MAKER_INVOKE.WORKER_LIST, 'lead')).map(item => item.id), [second.workerId]);
  }
  assert.equal(sql.prepare('SELECT orca_role FROM sessions WHERE id = ?').get(second.workerSessionId).orca_role, 'worker');
  await runtime.input.getProjection('lead');
  await until(() => runtime.maker.getSession('lead')?.sent.some(text => typeof text === 'string' && text.includes('review report survives restart')));
  await until(() => sql.prepare('SELECT count(*) AS count FROM messages WHERE client_id = ?').get(reportClientId).count === 1);
  assert.equal(runtime.maker.getSession('lead').sent.length, 1);
  assert.equal(runtime.maker.getSession('lead').options.vendorOptions.orcaRole, 'lead');
  assert.equal(JSON.parse(await fs.readFile(path.join(profile, 'orca-worker-creation.json'), 'utf8')), 'bypassPermissions');
});
