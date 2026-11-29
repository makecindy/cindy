import assert from 'node:assert/strict';
import { AsyncResource } from 'node:async_hooks';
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
import { DeviceLinkClient, PROTOCOL_VERSION, PROVIDER_SHARE_RELAY_CAPABILITY, providerShareHostPeer } from '@cindy/device-link';
import { createOrcaMcpServer } from '@cindy/mcps';

import { commitVolatileAppSession, getActiveAppSession } from '../../../desktop/src/main/appSessionState.ts';
import { MAKER_PUSH, MAKER_INVOKE } from '../../../desktop/src/main/maker-ipc/channels.ts';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { getCurrentDbClientSnapshot, setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import {
  getPersistedInputClientIds, loadAgentInputQueueSnapshot, loadAgentInputQueueSnapshotState, saveAgentInputQueueSnapshot,
} from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.ts';
import {
  agentInputQueueSnapshots, botProfiles, botSessionLinks, messages, orcaTeams, orcaWorkerCreationReservations, orcaWorkers,
  scheduleRuns, schedules, scheduleSessionLatestRuns, sessions,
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
const replacementModel = { ...model, id: 'orca-fixture-replacement' };
const provider = { id: 'orca-fixture-provider', name: 'Fixture route', source: 'user', connected: true, agents: ['codex'],
  routing: { codex: { authStrategy: 'api-key' } }, models: { codex: [model, replacementModel] } };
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
    const peer = /^Bearer orca-fixture-(host|desktop|ios|guest)$/.exec(request.headers.authorization ?? '')?.[1];
    if (!peer) { socket.close(1008); return; }
    sockets.set(peer, socket);
    socket.on('message', raw => {
      const message = JSON.parse(raw.toString());
      if (message.kind === 'hello') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello-ack',
          payload: { serverProtocolVersion: PROTOCOL_VERSION, deviceId: peer, userId: peer === 'guest' ? 'other-owner' : ownerId,
            capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY] } }));
      } else if (message.kind === 'ping') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      } else if (sockets.get(message.dst)?.readyState === WebSocket.OPEN) {
        const providerShare = message.providerShare && { ...message.providerShare,
          source: peer === 'guest' ? { role: 'guest', memberId: 'guest-member' } : { role: 'host' } };
        sockets.get(message.dst).send(JSON.stringify({ ...message, src: peer, ...(providerShare ? { providerShare } : {}) }));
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
    if (id === 'guest') return { client, invoke: (channel, ...args) => client.invoke(
      providerShareHostPeer('fixture-share', 'host'), { channel, args }, 3500) };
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
// Minimal failures: closing a team leaves an Auto -> Full request alive; a
// dormant Worker with a staged model starts on its unavailable former model;
// or a persisted report is lost on restart. Host integration with a fake engine.
test('controllers share the authoritative Orca team, permission decisions and persisted report delivery', async t => {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-orca-'));
  configureAppDataDir(profile);
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', ownerId, true);
  const sql = new Database(path.join(profile, 'orca.sqlite'));
  for (const table of [sessions, messages, orcaTeams, orcaWorkers, orcaWorkerCreationReservations, agentInputQueueSnapshots,
    botSessionLinks, botProfiles, schedules, scheduleRuns, scheduleSessionLatestRuns]) {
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

  async function start({ restoreReports = true, confirmationTimeoutMs } = {}) {
    const hub = createEventHub();
    const maker = createFakeMaker();
    const create = maker.createSession;
    const pendingSwitches = new Map();
    const unavailableModels = new Set();
    const agentScopes = new WeakMap();
    let workerBootstrapBarrier;
    const read = async id => {
      const [row] = await db.drizzle.select().from(sessions).where(eq(sessions.id, id)).limit(1);
      return row ?? null;
    };
    maker.getSessionMeta = async id => {
      const row = await read(id);
      return row && { id, agentKind: 'codex', model: row.model, workDir: row.workingDir,
        providerId: row.providerId, permissionMode: row.permissionMode };
    };
    maker.getCapabilities = () => ({ availableModels: [model, replacementModel] });
    maker.createSession = async opts => {
      if (unavailableModels.has(opts.model)) throw new Error('The old route is unavailable');
      await orca.prepareStart(opts.id, opts);
      if (!(await read(opts.id))) await insert(opts.id, opts);
      const session = await create(opts);
      agentScopes.set(session, new AsyncResource('Orca fixture Agent callbacks'));
      session.setVendorOptions = async patch => { session.options.vendorOptions = { ...session.options.vendorOptions, ...patch }; };
      session.closeIfIdle = async () => { if (session.running) return false; await maker.closeSession(session.id); return true; };
      session.getStatus = () => session.running ? 'running' : 'idle';
      orca.started(opts.id, opts);
      if (workerBootstrapBarrier && opts.vendorOptions?.orcaRole === 'worker') {
        const barrier = workerBootstrapBarrier;
        workerBootstrapBarrier = undefined;
        await barrier(opts.id);
      }
      return session;
    };
    function terminal(session, text) {
      agentScopes.get(session).runInAsyncScope(() => {
        session.emit({ type: 'text', source: 'codex', data: { text } });
        session.emit({ type: 'done', source: 'codex', data: { result: text },
          sessionInstanceId: session.instanceId, sessionTurnGeneration: session.getTurnGeneration() });
      });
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
      async applyPendingAgentSwitch(id) {
        const picked = pendingSwitches.get(id);
        if (!picked) return;
        await db.drizzle.update(sessions).set({ model: picked.model }).where(eq(sessions.id, id));
        pendingSwitches.delete(id);
      },
    });
    let host;
    const orca = createHostOrca({
      profileDir: profile, ownerDir: profile, current: () => getActiveAppSession().dataOwnerId === ownerId, getMaker: () => maker, input,
      selection: { admitLocalRoute: async () => {}, assertReviewSettingsUnlocked: async () => {}, pendingSwitches }, modelGroups: {},
      readProviderViews: async () => [provider], assertProviderExecutionSupported() {}, readClaudeApiKey: () => null,
      admitPluginEngine: () => { throw new Error('Fixture only offers Codex'); }, selfDeviceId: () => 'host',
      hasConfirmationChannel: id => host.hasOrcaConfirmationChannel(id), confirmationTimeoutMs, t: key => key, publish: hub.publish,
    });
    await orca.initialize();
    bindOrcaTeamStoreOutput({ broadcastSessionPatch: (sessionId, patch) => hub.publish({ type: 'session_changed', sessionId, patch }),
      compactSessionToolResults: async () => {} });
    const mcp = createHostOrcaMcp({ orca, getMaker: () => maker, readProviderViews: async () => [provider], selection: {
      async setOrcaWorkerRuntime({ targetSessionId, patch }, assertCurrent) {
        assertCurrent();
        const effectiveProfile = { agentKind: 'codex', model: model.id, providerId: provider.id, effort: 'medium', fastMode: false };
        const profile = { ...effectiveProfile, model: patch.model };
        pendingSwitches.set(targetSessionId, profile);
        return { ok: true, status: 'deferred', effectiveBoundary: 'next_send', generation: 1, effectiveProfile,
          pendingMutation: { generation: 1, source: 'user', profile } };
      },
    },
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
      version: 'test', sessionInTurn: input.isTurnRunning, hasPendingInteraction: () => false, getWsUrl: () => url,
      profileHold: input.profileHoldReason,
      getToken: async () => 'orca-fixture-host', canRegister: () => true, invoke: service, subscribe: hub.subscribe,
    });
    await host.setEnabled(true);
    await until(() => host.state().status === 'online');
    if (restoreReports) await orca.restoreReportQueues();
    return { orca, mcp, input, maker, terminal, unavailableModels, host,
      beforeNextWorkerBootstrapFinishes: barrier => { workerBootstrapBarrier = barrier; },
      async stop() { input.beginStop(); await orca.close(); await host.stop(); await input.dispose(); } };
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
  const guest = await open('guest', []);
  for (const [channel, args] of [
    [MAKER_INVOKE.WORKER_LIST, ['lead']],
    [MAKER_INVOKE.SESSION_DISABLE_ORCA, ['lead']],
    ['local-db:orca-workflows:get-by-lead', ['lead']],
  ]) {
    const refused = await guest.invoke(channel, ...args);
    assert.equal(refused.error?.code, 'ACCESS_REVOKED', JSON.stringify(refused));
  }
  assert.deepEqual(await call(phone, MAKER_INVOKE.WORKER_LIST, 'lead'), sameteam);
  await until(() => !runtime.input.isTurnRunning(first.workerSessionId) && !runtime.input.isTurnRunning(second.workerSessionId));
  // Daemon Agent callbacks retain their creation scope. A new control grant must
  // not invalidate the already-created Worker's same-owner automatic report.
  await runtime.host.setEnabled(false);
  for (const item of clients) item.client.stop();
  clients.clear();
  await runtime.host.setEnabled(true);
  await until(() => runtime.host.state().status === 'online');
  desktop = await open('desktop', ['sessions', 'session:lead']);
  phone = await open('ios', ['sessions', 'session:lead']);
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
  const sidebar = () => call(phone, 'local-db:sessions:get-many', { projection: 'sidebar-status', ids: ['unattended'] });
  const dismissedAs = async requestId => (await until(() => phone.pushes.find(push =>
    push.channel === MAKER_PUSH.INTERACTION_DISMISSED && push.payload?.requestId === requestId))).payload.resolvedAs;
  await runtime.input.enqueue('unattended', { clientId: 'permission-turn', text: 'Start the team', attachmentSlots: [] });
  await until(() => runtime.maker.getSession('unattended')?.isTurnRunning());
  const denial = fromAgent(runtime.mcp, 'unattended', 'start_team', { worker_permission_mode: 'bypassPermissions' });
  const [pending] = await until(async () => {
    const requests = await call(phone, MAKER_INVOKE.GET_PENDING_INTERACTIONS, 'unattended');
    return requests.length ? requests : null;
  });
  await until(() => phone.pushes.some(push => push.channel === MAKER_PUSH.INTERACTION_REQUEST &&
    push.payload?.request?.requestId === pending.requestId));
  assert.equal(desktop.pushes.some(push => push.channel === MAKER_PUSH.INTERACTION_REQUEST), false);
  assert.equal(sql.prepare('SELECT count(*) AS count FROM orca_teams').get().count, before);
  // The Host-owned decision can outlive its Agent turn. A completion alone used to hide this pending card.
  runtime.terminal(runtime.maker.getSession('unattended'), 'Turn finished');
  await until(() => !runtime.input.isTurnRunning('unattended'));
  assert.deepEqual(await sidebar(), { sessions: [{ id: 'unattended', status: 'awaiting' }] });
  await call(phone, MAKER_INVOKE.RESOLVE_INTERACTION, pending.requestId, { kind: 'permission', behavior: 'deny' });
  assert.equal((await denial).errorCode, 'USER_CANCELLED');
  assert.equal(await dismissedAs(pending.requestId), 'deny');
  await runtime.host.acknowledgeSessionRead('unattended', 'explicit');
  assert.deepEqual(await sidebar(), { sessions: [{ id: 'unattended', status: 'idle' }] });
  assert.equal(sql.prepare('SELECT count(*) AS count FROM orca_teams').get().count, before);
  assert.equal(JSON.parse(await fs.readFile(path.join(profile, 'orca-worker-creation.json'), 'utf8')), 'auto');

  const teamToClose = await fromAgent(runtime.mcp, 'unattended', 'start_team', {});
  assert.equal(teamToClose.ok, true);
  const oldApproval = fromAgent(runtime.mcp, 'unattended', 'start_team', { worker_permission_mode: 'bypassPermissions' });
  void oldApproval.catch(() => {});
  const [oldPending] = await until(async () => {
    const requests = await call(phone, MAKER_INVOKE.GET_PENDING_INTERACTIONS, 'unattended');
    return requests.length ? requests : null;
  });
  await call(phone, MAKER_INVOKE.SESSION_DISABLE_ORCA, 'unattended');
  assert.deepEqual(await call(phone, MAKER_INVOKE.GET_PENDING_INTERACTIONS, 'unattended'), []);
  await phone.invoke(MAKER_INVOKE.RESOLVE_INTERACTION, oldPending.requestId, { kind: 'permission', behavior: 'allow' });
  assert.equal((await oldApproval).errorCode, 'USER_CANCELLED');
  assert.equal(sql.prepare("SELECT count(*) AS count FROM orca_teams WHERE lead_session_id='unattended' AND status='active'").get().count, 0);
  assert.equal(sql.prepare("SELECT orca_role FROM sessions WHERE id='unattended'").get().orca_role, null);
  assert.equal(JSON.parse(await fs.readFile(path.join(profile, 'orca-worker-creation.json'), 'utf8')), 'auto');

  const approval = fromAgent(runtime.mcp, 'unattended', 'start_team', { worker_permission_mode: 'bypassPermissions' });
  const [nextPending] = await until(async () => {
    const requests = await call(phone, MAKER_INVOKE.GET_PENDING_INTERACTIONS, 'unattended');
    return requests.length ? requests : null;
  });
  assert.notEqual(nextPending.requestId, pending.requestId);
  await call(phone, MAKER_INVOKE.RESOLVE_INTERACTION, nextPending.requestId, { kind: 'permission', behavior: 'allow' });
  assert.equal((await approval).ok, true);
  assert.equal(await dismissedAs(nextPending.requestId), 'allow');
  assert.equal(JSON.parse(await fs.readFile(path.join(profile, 'orca-worker-creation.json'), 'utf8')), 'bypassPermissions');

  await runtime.input.closeRuntime(second.workerSessionId);
  const selected = await fromAgent(runtime.mcp, 'lead', 'set_worker_runtime', {
    worker_id: second.workerId, agent: 'codex', model: replacementModel.id, provider_id: provider.id,
  });
  assert.equal(selected.ok, true, JSON.stringify(selected));
  assert.equal(sql.prepare('SELECT model FROM sessions WHERE id = ?').get(second.workerSessionId).model, model.id);
  runtime.unavailableModels.add(model.id);
  const secondAssignment = await fromAgent(runtime.mcp, 'lead', 'send_to_worker', {
    target_session_id: second.workerSessionId, message: 'review independently',
  });
  assert.equal(secondAssignment.ok, true, JSON.stringify(secondAssignment));
  assert.equal(runtime.maker.getSession(second.workerSessionId)?.options.model, replacementModel.id);
  runtime.unavailableModels.delete(model.id);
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

  const firstSession = runtime.maker.getSession(first.workerSessionId);
  const send = firstSession.send.bind(firstSession);
  firstSession.send = async (...args) => {
    await send(...args);
    throw new Error('The fake provider closed after accepting the input');
  };
  const uncertain = await fromAgent(runtime.mcp, 'lead', 'send_to_worker', {
    target_session_id: first.workerSessionId, message: 'only one persisted uncertain dispatch',
  });
  firstSession.send = send;
  assert.equal(uncertain.errorCode, 'DELIVERY_UNKNOWN', JSON.stringify(uncertain));
  assert.equal(sql.prepare("SELECT count(*) AS count FROM messages WHERE session_id = ? AND instr(content, 'only one persisted uncertain dispatch') > 0").get(first.workerSessionId).count, 1);
  assert.equal(firstSession.sent.filter(text => text.includes('only one persisted uncertain dispatch')).length, 1);

  const selfArchive = await fromAgent(runtime.mcp, first.workerSessionId, 'archive_worker', { worker_id: first.workerId });
  assert.equal(selfArchive.ok, false, JSON.stringify(selfArchive));
  const firstRow = sql.prepare('SELECT status, working_dir FROM sessions WHERE id = ?').get(first.workerSessionId);
  assert.equal(firstRow.status, 'active');
  assert.ok(firstRow.working_dir === profile || firstRow.working_dir.startsWith(profile + path.sep));
  await fs.mkdir(firstRow.working_dir, { recursive: true });
  const workFile = path.join(firstRow.working_dir, 'worker-fixture.txt');
  await fs.writeFile(workFile, 'keep this Worker work directory');
  await call(phone, MAKER_INVOKE.WORKER_ARCHIVE, { leadSessionId: 'lead', workerId: first.workerId });
  assert.equal(sql.prepare('SELECT status FROM sessions WHERE id = ?').get(first.workerSessionId).status, 'archived');
  assert.equal(await fs.readFile(workFile, 'utf8'), 'keep this Worker work directory');
  const live = runtime.maker.getSession(second.workerSessionId);
  const liveSendCount = live.sent.length;
  runtime.input.beginStop();
  const refusedSend = await fromAgent(runtime.mcp, 'lead', 'send_to_worker', {
    target_session_id: second.workerSessionId, message: 'no additional send during shutdown',
  });
  assert.equal(refusedSend.ok, false, JSON.stringify(refusedSend));
  assert.equal(live.sent.length, liveSendCount);
  runtime.terminal(live, 'no automatic report during shutdown');
  for (const item of clients) item.client.stop();
  clients.clear();
  await runtime.stop();
  const stopped = await loadAgentInputQueueSnapshotState('lead');
  assert.equal(stopped.orcaReportsStopped, false);
  assert.equal(stopped.items.some(item => item.clientId === reportClientId), true);
  assert.equal(stopped.items.some(item => item.text.includes('no automatic report during shutdown')), false);
  assert.equal(sql.prepare("SELECT count(*) AS count FROM messages WHERE session_id = 'lead' AND instr(content, 'no automatic report during shutdown') > 0").get().count, 0);
  runtime = await start({ restoreReports: false });
  const sentDuringShutdown = [];
  runtime.maker.onSent(id => sentDuringShutdown.push(id));
  runtime.input.beginStop();
  const closingQueue = runtime.input.orcaCoordinator();
  await closingQueue.ensureQueueRestored('lead');
  assert.equal(closingQueue.getProjection('lead').pendingQueue.some(item => item.clientId === reportClientId), true);
  await runtime.stop();
  assert.deepEqual(sentDuringShutdown, []);
  assert.equal(sql.prepare('SELECT count(*) AS count FROM messages WHERE client_id = ?').get(reportClientId).count, 0);

  runtime = await start({ confirmationTimeoutMs: 250 });
  desktop = await open('desktop', ['sessions', 'session:lead']);
  phone = await open('ios', ['sessions', 'session:lead']);
  for (const controller of [desktop, phone]) {
    assert.deepEqual((await call(controller, MAKER_INVOKE.WORKER_LIST, 'lead')).map(item => item.id), [second.workerId]);
  }
  assert.equal(sql.prepare('SELECT orca_role FROM sessions WHERE id = ?').get(second.workerSessionId).orca_role, 'worker');
  await until(() => runtime.maker.getSession('lead')?.sent.some(text => typeof text === 'string' && text.includes('review report survives restart')));
  await until(() => sql.prepare('SELECT count(*) AS count FROM messages WHERE client_id = ?').get(reportClientId).count === 1);
  assert.equal(runtime.maker.getSession('lead').sent.length, 1);
  assert.equal(runtime.maker.getSession('lead').options.vendorOptions.orcaRole, 'lead');
  assert.equal(JSON.parse(await fs.readFile(path.join(profile, 'orca-worker-creation.json'), 'utf8')), 'bypassPermissions');

  // Real registry calls remain readable while a desktop holds the profile.
  runtime.input.holdForDesktop('Fixture desktop owns the profile');
  assert.deepEqual((await call(phone, MAKER_INVOKE.WORKER_LIST, 'lead')).map(item => item.id), [second.workerId]);
  assert.equal((await call(phone, 'local-db:orca-workflows:get-by-lead', 'lead')).status, 'active');
  const heldArchive = await phone.invoke(MAKER_INVOKE.WORKER_ARCHIVE, { leadSessionId: 'lead', workerId: second.workerId });
  assert.equal(heldArchive.ok, false);
  assert.match(heldArchive.error.message, /Fixture desktop owns the profile/);
  assert.equal(sql.prepare('SELECT status FROM sessions WHERE id = ?').get(second.workerSessionId).status, 'active');
  runtime.terminal(runtime.maker.getSession('lead'), 'report verified');
  await until(() => !runtime.input.isTurnRunning('lead'));
  // Simulate a desktop saving a valid report during its exclusive use.
  const heldReportId = 'report-from-held-profile';
  await saveAgentInputQueueSnapshot('lead', [{ ...saved.find(item => item.clientId === reportClientId), clientId: heldReportId }]);
  await runtime.orca.restoreReportQueues();
  assert.equal(sql.prepare('SELECT count(*) AS count FROM messages WHERE client_id = ?').get(heldReportId).count, 0);
  assert.equal(await runtime.input.releaseDesktopHold(), true);
  await runtime.orca.restoreReportQueues();
  await until(() => sql.prepare('SELECT count(*) AS count FROM messages WHERE client_id = ?').get(heldReportId).count === 1);

  await call(phone, 'device-link:subscribe', { topics: ['session:unattended'] });
  assert.equal((await fromAgent(runtime.mcp, 'unattended', 'start_team', { worker_permission_mode: 'auto' })).ok, true);
  const beforeTimeout = sql.prepare('SELECT count(*) AS count FROM orca_teams').get().count;
  const timeout = await fromAgent(runtime.mcp, 'unattended', 'start_team', { worker_permission_mode: 'bypassPermissions' });
  assert.equal(timeout.errorCode, 'CONFIRM_TIMEOUT');
  assert.equal(sql.prepare('SELECT count(*) AS count FROM orca_teams').get().count, beforeTimeout);
  assert.equal(JSON.parse(await fs.readFile(path.join(profile, 'orca-worker-creation.json'), 'utf8')), 'auto');
  assert.deepEqual(await call(phone, MAKER_INVOKE.GET_PENDING_INTERACTIONS, 'unattended'), []);

  const bootstrapEntered = Promise.withResolvers();
  const finishBootstrap = Promise.withResolvers();
  runtime.beforeNextWorkerBootstrapFinishes(async id => {
    bootstrapEntered.resolve(id);
    await finishBootstrap.promise;
  });
  const creation = phone.invoke(MAKER_INVOKE.WORKER_CREATE, {
    leadSessionId: 'lead', agent: 'codex', model: model.id, providerId: provider.id, role: 'tester', label: 'interrupted',
  });
  let interruptedId;
  let drained;
  try {
    interruptedId = await Promise.race([bootstrapEntered.promise, creation.then(result => assert.fail(JSON.stringify(result)))]);
    assert.equal(sql.prepare('SELECT status FROM sessions WHERE id = ?').get(interruptedId).status, 'active');
    // The account admission changes before its original SQLite lease is released.
    runtime.input.beginStop();
    commitVolatileAppSession('cloud', 'fixture-next-owner', true);
    drained = runtime.orca.close();
  } finally {
    finishBootstrap.resolve();
  }
  assert.equal((await creation).ok, false);
  await drained;
  assert.equal(sql.prepare('SELECT status FROM sessions WHERE id = ?').get(interruptedId).status, 'archived');
  assert.equal(sql.prepare('SELECT count(*) AS count FROM orca_workers WHERE session_id = ?').get(interruptedId).count, 0);
  assert.equal(JSON.parse(await fs.readFile(path.join(profile, 'orca-worker-creation.json'), 'utf8')), 'auto');
});
