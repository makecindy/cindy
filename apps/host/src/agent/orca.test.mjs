import { createHostSessionReader } from './companion-assembly.ts';
import { createHostCompanionStart } from './companion-start.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import { AsyncResource } from 'node:async_hooks';
import { once } from 'node:events';
import { createMaintenanceDrain } from '../maintenance-drain.ts';
import { idleMaintenanceSources } from '../test-support/maintenance-activity.ts';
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
import {
  DeviceLinkClient, PROTOCOL_VERSION, PROVIDER_SHARE_RELAY_CAPABILITY, providerShareHostPeer,
  DL_HISTORY_MESSAGES_CHANNEL, ORCA_EXECUTION_DEVICES_CHANNEL,
  ORCA_REMOTE_WORKER_ARCHIVE_CHANNEL, ORCA_REMOTE_WORKER_BRIDGE_CHANNEL, ORCA_REMOTE_WORKER_CAPS_CHANNEL,
  ORCA_REMOTE_WORKER_MODELS_CHANNEL, ORCA_REMOTE_WORKER_OPEN_CHANNEL, ORCA_REMOTE_WORKER_RELEASE_CHANNEL,
} from '@cindy/device-link';
import { Maker, toolAutoReviewAction } from '@cindy/maker-core';
import { HOST_IPC_CONTRACT_HEADER, HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { createOrcaMcpServer } from '@cindy/mcps';

import { commitVolatileAppSession, getActiveAppSession } from '../../../desktop/src/main/appSessionState.ts';
import { configurePluginHarnessRegistry, reconcilePluginHarnesses } from '../../../desktop/src/main/cindy-brain/pluginHarnesses.ts';
import { registerPluginEnginesIpc } from '../../../desktop/src/main/maker-ipc/pluginEnginesIpc.ts';
import { writeModelGroupsConfig } from '../../../desktop/src/main/model-groups/store.ts';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.ts';
import { createOrcaSavedTeamsJsonService } from '../../../desktop/src/main/maker-ipc/orcaSavedTeamsJsonCore.ts';
import { MAKER_PUSH, MAKER_INVOKE } from '../../../desktop/src/main/maker-ipc/channels.ts';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { getCurrentDbClientSnapshot, setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { normalizeWorkingDirForStorage } from '../../../desktop/src/shared/workingDir.ts';
import { validateGhostManifest } from '../../../desktop/src/shared/ghost.ts';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import {
  getPersistedInputClientIds, loadAgentInputQueueSnapshot, loadAgentInputQueueSnapshotState, saveAgentInputQueueSnapshot,
} from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.ts';
import {
  agentInputQueueSnapshots, botProfiles, botProfileVersions, botSessionLinks, messages, orcaTeams, orcaWorkerCreationReservations, orcaRemoteOpens, orcaWorkers,
  mcpAppViewStates, recentWorkdirs, scheduleRuns, schedules, scheduleSessionLatestRuns, sessionGoals, sessions, sharedTaskEvents,
} from '../../../desktop/src/main/localDb/schema.ts';
import { OwnerSessionStorage } from '../../../desktop/src/main/localDb/sessionStorageAdapter.ts';
import { addOrUpdateWorker, bindOrcaTeamStoreOutput, getRemoteOrcaSession } from '../../../desktop/src/main/localDb/orcaTeamStore.ts';
import { getModelGroupStartBridge, registerModelGroupStartBridge } from '../../../desktop/src/main/model-groups/startBridge.ts';
import { setSessionOpeningModelAdmission } from '../../../desktop/src/main/localDb/sessionOpening.ts';
import { hasAssistantProgressAfterMessage } from '../../../desktop/src/main/localDb/sessionActiveTurn.ts';
import { createOrcaRemoteWorkerBridge, createOrcaRemoteWorkerForwarder } from '../../../desktop/src/main/maker-ipc/orcaRemoteWorkerBridge.ts';
import { createOrcaRemoteWorkerRuntime } from '../../../desktop/src/main/maker-ipc/orcaRemoteWorkerRuntime.ts';
import { invokeDeviceValue } from '../../../desktop/src/main/maker-ipc/orcaRemoteWorkers.ts';
import { createOrcaWorkerApprovalContext, readOrcaWorkerApprovalInput } from '../../../desktop/src/main/maker-ipc/orcaWorkerApprovalContext.ts';
import { createHostDeviceLink } from '../device-link.ts';
import { createEventHub } from '../events.mjs';
import { createHostMessageStore } from '../message-store.ts';
import { hasSendToSessionLock, withSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.ts';
import { createSessionHandoffHandler } from '../../../desktop/src/main/maker-ipc/sessionHandoffCore.ts';
import { setSessionRouteLockImplementation } from '../../../desktop/src/main/localDb/sessionRouteLock.ts';
import { shouldKeepSilentDispatchOpen } from '../../../desktop/src/main/scheduler-host/quietRunArchiveCore.ts';
import { captureProjectRoot } from '@cindy/maker-core/at-resources';
import { normalizeRecentWorkdirPath, removeRecentWorkdir } from '../../../desktop/src/main/localDb/ipc/recentWorkdirsCore.ts';
import { createHostSessionClose } from './session-close.ts';
import { createHostService } from '../service.mjs';
import { orcaMembersAssembly } from '../assembly/orca-members.ts';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { makerWorkerPermissionIpcBindings } from '../ipc-bindings/maker-worker-permission.ts';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { checkImportedWorkerLimit } from '../test-support/orca-collaboration-settings.ts';
import { initializeOrcaAcrossDesktopRelease } from '../test-support/orca-permission-initialization.ts';
import { assertTeamStartCancelledDuringPermissionReload } from '../test-support/orca-team-start-cancellation.ts';
import { createInputQueue } from './input-queue.mjs';
import { createHostOrca } from './orca.ts';
import { captureHostSavedTeamsAccountInput, createHostOrcaMcp } from './orca-mcp.ts';
import { createHostGroupToolAuthority } from './group-execution-local.ts';
import { createHostProfileCoexistenceMonitor, createHostProfileHoldInput } from './profile-coexistence.ts';
import { dispatchFactsForTurn, noteLeadDispatchFact } from '../../../desktop/src/main/maker-ipc/orcaDispatchClaims.ts';
import { createHostRemoteWorker } from './orca-remote-worker.ts';
import { createHostReviewContextResolver } from './review-context.ts';
import { createHostSessionHandoff } from './session-handoff.ts';
import { createHostQuietRunArchive } from './scheduler-quiet-archive.ts';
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
  const untilMs = Date.now() + 10_000;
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
  const invokes = [];
  server.invokes = invokes;
  server.on('connection', (socket, request) => {
    const peer = /^Bearer orca-fixture-(host|desktop|ios|tablet|guest)$/.exec(request.headers.authorization ?? '')?.[1];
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
        if (message.kind === 'invoke') invokes.push({ id: message.id,
          src: peer, dst: message.dst, forwarded: true, replied: false });
        if (message.kind === 'invoke-result') {
          const request = invokes.findLast(item => item.id === message.id && item.src === message.dst && item.dst === peer);
          if (request) request.replied = true;
        }
        const providerShare = message.providerShare && { ...message.providerShare,
          source: peer === 'guest' ? { role: 'guest', memberId: 'guest-member' } : { role: 'host' } };
        sockets.get(message.dst).send(JSON.stringify({ ...message, src: peer, ...(providerShare ? { providerShare } : {}) }));
      }
    });
    socket.on('close', () => { if (sockets.get(peer) === socket) sockets.delete(peer); });
  });
  return server;
}

async function openController(url, id, topics, trace = []) {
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
      providerShareHostPeer('fixture-share', 'host'), { channel, args }, 10_000) };
    await client.openLink('host', { controllerName: id, protocolVersion: PROTOCOL_VERSION, appVersion: 'test', capabilities: [] });
    const invoke = async (channel, ...args) => {
      const prior = trace.length;
      try { return await client.invoke('host', { channel, args }, 10_000); }
      catch (error) {
        const request = trace.slice(prior).findLast(item => item.src === id && item.dst === 'host');
        throw new Error(`Device Link ${channel} request=${request?.id ?? '<not-sent>'} `
          + `relayForwarded=${request?.forwarded === true} replyObserved=${request?.replied === true}: ${error.message}`, { cause: error });
      }
    };
    const subscribe = await invoke('device-link:subscribe', { topics });
    assert.equal(subscribe.ok, true, JSON.stringify(subscribe));
    return { client, invoke, pushes };
  } catch (error) {
    client.stop();
    throw error;
  }
}

async function fromAgent(mcp, id, name, args, sessionInstanceId, vendorOptions) {
  const server = createOrcaMcpServer(mcp.deps, { sessionId: id, sessionInstanceId, vendorOptions, agentKind: 'codex', workingDir: '/tmp',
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

function orcaDatabase(sql) {
  for (const table of [recentWorkdirs, sessions, messages, orcaTeams, orcaWorkers, orcaWorkerCreationReservations, orcaRemoteOpens,
    agentInputQueueSnapshots, botSessionLinks, botProfiles, botProfileVersions, schedules, scheduleRuns, scheduleSessionLatestRuns,
    sessionGoals, sharedTaskEvents, mcpAppViewStates]) {
    const name = getTableName(table);
    const columns = Object.values(getTableColumns(table)).map(column => `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}`);
    sql.exec(`CREATE TABLE "${name}" (${columns.join(',')})`);
  }
  sql.exec(`CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE im_bindings (target_session_id TEXT);
    CREATE UNIQUE INDEX active_team ON orca_teams (lead_session_id) WHERE status = 'active';
    CREATE UNIQUE INDEX bot_link_session ON bot_session_links (session_id);
    CREATE UNIQUE INDEX worker_session ON orca_workers (session_id);
    CREATE UNIQUE INDEX message_client ON messages (session_id, client_id);
    CREATE UNIQUE INDEX shared_task_revision ON shared_task_events (shared_task_id, kind, revision);`);
  return createDbClientForHandle({ db: sql, drizzle: drizzle(sql) });
}

test('Host saved-team tools refresh the captured group input and do not delete after revocation', async t => {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-orca-saved-teams-'));
  const sql = new Database(':memory:');
  const db = orcaDatabase(sql);
  setCurrentDbClient(db, ownerId);
  t.after(async () => {
    clearCurrentDbClient(db);
    sql.close();
    await fs.rm(profile, { recursive: true, force: true });
  });
  const id = 'group-lead', instance = 'group-lead-instance', groupInputId = 'group-input';
  const now = Date.now();
  await db.drizzle.insert(sessions).values({
    id, title: id, status: 'active', source: 'desktop', workspaceKind: 'project', workingDir: profile,
    agentKind: 'codex', model: model.id, providerId: provider.id, effort: 'medium', permissionMode: 'auto',
    createdAt: now, updatedAt: now,
  });
  const groupTools = createHostGroupToolAuthority(key => key);
  let serverAllows = true;
  const validate = t.mock.fn(async () => {
    if (!serverAllows) throw groupTools.deny();
  });
  groupTools.registerGroupToolAuthority(id, {
    botId: 'group-bot', mode: 'owner', sourceGroup: { groupId: 'group' }, validate, isCurrent: () => true,
  }, groupInputId);
  const captureAccountInput = (sessionId, sessionInstanceId) => captureHostSavedTeamsAccountInput({
    current: () => true,
    input: {
      acceptedInputProvenance: () => ({ clientId: groupInputId }),
      activeGroupInput: () => groupInputId,
      canSettleTurnControls: () => true,
      isActiveInputAccountScoped: () => true,
    },
    readSessionInstance: () => instance,
    groupTools,
  }, sessionId, sessionInstanceId);
  const updates = t.mock.fn();
  const service = createOrcaSavedTeamsJsonService({
    profileDir: profile, owner: () => ({ dataOwnerId: ownerId, ownerGeneration: 1 }), canImport: false, onChange: updates,
  });
  const apply = t.mock.method(service(), 'apply');
  let revokeAtConfirm = false;
  const confirmDelete = t.mock.fn(async () => {
    if (revokeAtConfirm) {
      assert.ok(groupTools.readOwnerSource(id, groupInputId), 'local authority is still current');
      assert.equal(validate.mock.callCount(), 9, 'only the admission check has run during confirmation');
      serverAllows = false;
    }
    return true;
  });
  const mcp = createHostOrcaMcp({
    orca: { team: {}, remoteWorkers: {}, captureAuthority: () => () => {}, async admitLead() {}, bindRestoredReportAcceptance() {} },
    savedTeams: { service, captureAccountInput, confirmDelete },
  });
  const call = (name, args = {}) => fromAgent(mcp, id, name, args, instance);
  const save = () => call('save_team', {
    name: 'Review team', members: [{ role: 'reviewer', agent: 'codex', model: model.id, provider_id: provider.id }],
  });
  const remove = team => call('delete_saved_team', { saved_team_id: team.saved_team_id, expected_revision: team.revision });
  assert.deepEqual(await call('list_saved_teams'), { ok: true, saved_teams: [] });
  assert.equal(validate.mock.callCount(), 2);
  const first = await save();
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(validate.mock.callCount(), 4);
  assert.equal((await remove(first.saved_team)).ok, true);
  assert.equal(validate.mock.callCount(), 6);

  const second = await save();
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(validate.mock.callCount(), 8);
  const file = ownerScopedPath(profile, ownerId, 'orca-saved-teams.json');
  const before = await fs.readFile(file, 'utf8');
  revokeAtConfirm = true;
  assert.equal((await remove(second.saved_team)).errorCode, 'OWNER_SCOPE_CHANGED');
  assert.equal(validate.mock.callCount(), 10);
  assert.equal(apply.mock.callCount(), 3);
  assert.equal(updates.mock.callCount(), 3);
  assert.equal(await fs.readFile(file, 'utf8'), before);
});

test('controllers share the authoritative Orca team, permission decisions and persisted report delivery', async t => {
  const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-orca-')));
  configureAppDataDir(profile);
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', ownerId, true);
  const sql = new Database(path.join(profile, 'orca.sqlite'));
  sql.pragma('journal_mode = WAL');
  sql.pragma('synchronous = NORMAL');
  const db = orcaDatabase(sql);
  setCurrentDbClient(db, ownerId);
  setSessionOpeningModelAdmission(async body => ({ ...body, model: body.model ?? model.id,
    providerId: body.providerId ?? provider.id }));
  const insert = (id, opts = {}) => db.drizzle.insert(sessions).values({
    id, title: opts.title ?? id, status: 'active', source: opts.source ?? 'desktop',
    workingDir: opts.workingDir ?? profile,
    ...(opts.projectDir !== undefined ? { projectDir: opts.projectDir } : {}),
    workspaceKind: opts.workspaceKind ?? 'project',
    ...(opts.hiddenAt !== undefined ? { hiddenAt: opts.hiddenAt } : {}),
    agentKind: 'codex', model: model.id, providerId: provider.id, effort: 'medium', permissionMode: opts.permissionMode ?? 'auto',
    createdAt: Date.now(), updatedAt: Date.now(),
  });
  for (const id of ['lead', 'unattended']) await insert(id);
  const server = relay();
  await once(server, 'listening');
  const url = `ws://127.0.0.1:${server.address().port}`;
  const clients = new Set();
  let runtime;
  const companionHomes = new Set();
  const readCompanion = createHostSessionReader(id => companionHomes.has(id));
  const reconciledCompanions = [];
  const companionStart = createHostCompanionStart({
    authority: id => companionHomes.has(id),
    async reconcile(id, check) { check(); reconciledCompanions.push(id); return null; },
  });
  const admitted = new Set();
  let handoffProviders = [provider];
  const workerCatalogReads = [];
  const workerRuntimeAdmissions = [];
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

  let onQuietSilentTurnArchive;
  async function start({ restoreReports = true, confirmationTimeoutMs } = {}) {
    const hub = createEventHub();
    const maker = createFakeMaker();
    const create = maker.createSession;
    const pendingSwitches = new Map();
    const unavailableModels = new Set();
    const restoredQueues = new Set();
    const agentScopes = new WeakMap();
    let workerBootstrapBarrier;
    let failRemoteBootstrap = false;
    const read = async id => {
      const [row] = await db.drizzle.select().from(sessions).where(eq(sessions.id, id)).limit(1);
      if (row && (admitted.has(id) || id === 'buddy-lead')) return { ...row, ...await readCompanion(id) };
      return row ?? null;
    };
    maker.getSessionMeta = async id => {
      const row = await read(id);
      return row && { id, agentKind: row.agentKind, model: row.model, workDir: row.workingDir,
        providerId: row.providerId, permissionMode: row.permissionMode };
    };
    maker.getCapabilities = () => ({ availableModels: [model, replacementModel] });
    maker.createSession = async opts => {
      if (unavailableModels.has(opts.model)) throw new Error('The old route is unavailable');
      await orca.prepareStart(opts.id, opts);
      if (opts.vendorOptions?.collabBotId) {
        const guard = await companionStart.prepare(opts.id, opts);
        guard();
        admitted.add(opts.id);
      }
      if (failRemoteBootstrap && opts.vendorOptions?.orcaRemoteWorker === true) {
        failRemoteBootstrap = false;
        throw new Error('Fixture loses the startup result after the task is saved');
      }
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
    function terminal(session, text, doneData = { result: text }) {
      const turnAttemptToken = session.sendOptions.at(-1)?.turnAttemptToken;
      const attempt = typeof turnAttemptToken === 'number' ? { turnAttemptToken } : {};
      agentScopes.get(session).runInAsyncScope(() => {
        session.emit({ type: 'text', source: session.agentKind, data: { text }, ...attempt });
        session.emit({ type: 'done', source: session.agentKind, data: doneData, ...attempt,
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
    const maintenance = createMaintenanceDrain(idleMaintenanceSources(), () => {});
    const input = createInputQueue({ maintenance, getMaker: () => maker, getOwner: getCurrentDbClientSnapshot,
      onQuietSilentTurnArchive: (...args) => onQuietSilentTurnArchive?.(...args),
      getOrca: () => orca, readSession: read, persistMessage: persist, hub,
      hasAssistantProgressAfter: hasAssistantProgressAfterMessage,
      persistQueueSnapshot: saveAgentInputQueueSnapshot,
      loadQueueSnapshot(id) {
        restoredQueues.add(id);
        return loadAgentInputQueueSnapshotState(id);
      },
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
      companions: {
        async captureHome(id) {
          if (!companionHomes.has(id)) return null;
          return { assertCurrent() { if (!companionHomes.has(id)) throw new Error('Home changed'); } };
        },
        async primaryRoute() { return { harness: 'codex', model: model.id, providerId: provider.id, effort: 'medium' }; },
      },
      captureNewWork: maintenance.captureAdmission,
      profileDir: profile, ownerDir: profile, current: () => getActiveAppSession().dataOwnerId === ownerId, getMaker: () => maker, input,
      selection: { admitLocalRoute: async () => {}, assertReviewSettingsUnlocked: async () => {}, pendingSwitches }, modelGroups: {},
      readProviderViews: async () => [provider], assertProviderExecutionSupported() {}, readClaudeApiKey: () => null,
      admitPluginEngine: () => { throw new Error('Fixture only offers Codex'); }, selfDeviceId: () => 'host',
      remoteInvoke: (peer, channel, args, assertRequestCurrent) => host.invokeRemoteWorker(peer, channel, args, assertRequestCurrent),
      listDevices: () => host.listAccountDevices(),
      hasConfirmationChannel: id => host.hasOrcaConfirmationChannel(id), confirmationTimeoutMs, t: key => key, publish: hub.publish,
    });
    await orca.initialize();
    noteLeadDispatchFact('lead', {
      dispatchId: 'client-host-1', turnGeneration: 0, workerId: 'worker',
      workerLabel: 'Worker', delivery: 'direct', at: Date.now(),
    });
    orca.team.forgetSessionMemoryState('lead');
    assert.equal(dispatchFactsForTurn('lead', 0).length, 0, 'host team forget clears the dispatch claim ledger');
    const compactions = [];
    bindOrcaTeamStoreOutput({ broadcastSessionPatch: (sessionId, patch) => hub.publish({ type: 'session_changed', sessionId, patch }),
      compactSessionToolResults: async input => { compactions.push(input); } });
    const approval = createOrcaWorkerApprovalContext({
      readInput: id => readOrcaWorkerApprovalInput(
        input.canSettleTurnControls() && input.isActiveInputAccountScoped(id) ? getCurrentDbClientSnapshot() : null,
        maker.getSession(id), input.acceptedInputProvenance(id), input.activeInputClientIds(id)),
      captureTargetScope: () => host.captureOrcaCatalogAuthority(),
    });
    const prepareReview = createHostReviewContextResolver({
      acceptedInput: id => input.acceptedInputProvenance(id),
      orcaWorkerApproval: approval,
    });
    const mcp = createHostOrcaMcp({ orca, approval, getMaker: () => maker, readProviderViews: async () => [provider], selection: {
      pendingSwitches,
      async setOrcaWorkerRuntime({ targetSessionId, patch }, assertCurrent) {
        assertCurrent();
        const row = await read(targetSessionId);
        const effectiveProfile = { agentKind: row.agentKind, model: row.model, providerId: row.providerId, effort: 'medium', fastMode: false };
        const previous = pendingSwitches.get(targetSessionId);
        const profile = { ...effectiveProfile, model: patch.model,
          agentKind: patch.harness ?? previous?.agentKind ?? effectiveProfile.agentKind };
        pendingSwitches.set(targetSessionId, profile);
        return { ok: true, status: 'deferred', effectiveBoundary: 'next_send', generation: 1, effectiveProfile,
          pendingMutation: { generation: 1, source: 'user', profile } };
      },
    },
      persistUserMessage: (id, body) => persist(id, { ...body, role: 'user' }),
      readSessionActivity: async id => host?.getSessionActivitySnapshot(id) ?? null,
      wireSession: session => input.startPorts().bindSession(session.id, session),
      forwardRemoteWorkerTool: createOrcaRemoteWorkerForwarder({
        getOwnerToken: getCurrentDbClientSnapshot, readSession: getRemoteOrcaSession,
        remoteInvoke: (peer, _channel, args) => host.invokeOrcaWorkerBridge(peer, args),
        getActiveInputClientIds: input.activeInputClientIds,
        getAcceptedInputProvenance: input.acceptedInputProvenance,
      }),
    });
    orca.bindRemoteWorkerBridge((ctx, tool, args, reportClientId, onReportRejected, senderMessageClientId) =>
      mcp.bridge.invokeTool(ctx, tool, args, { manageWorkerStatus: false,
        ...(reportClientId ? { reportClientId } : {}),
        ...(senderMessageClientId ? { senderMessageClientId } : {}),
        onReportRejected }));
    const service = createHostService({ getSession: read, devBearerAuthorized: true,
      input: { ...input, enqueue: (id, item, options) => input.enqueue(id, item, undefined, options) },
      listRunningSessions: () => ({ format: 'active-sessions-v2', sessions: maker.listActiveSessions()
        .map(session => ({ sessionId: session.id, isTurnRunning: session.running })) }),
      interactions: {
        pending: id => orca.pendingConfirmations(id).map(({ request }) => ({ requestId: request.requestId, request })),
        respond: orca.respond,
      },
      getState: () => ({ authenticated: true, ready: true }),
    });
    const worktree = createHostWorktreeLifecycle(profile);
    host = createHostDeviceLink({ getOrca: () => orca, profileDir: profile, worktree,
      sessionHandoff: isSelfDeviceId => createHostSessionHandoff({ input, worktree, isSelfDeviceId,
        readProviders: async () => handoffProviders, agents: () => ['codex'], hasCindyAiApiKey: () => true,
        assertProviderExecutionSupported() {}, broadcastCreated() {} }),
      remoteWorker: request => createHostRemoteWorker({
        input,
        modelGroups: {
          async prepare(id) {
            if (id !== 'local-group' && id !== 'remote-group')
              throw new Error('[NOT_FOUND] Model group not available in this fixture');
            return { token: id, route: { agentKind: 'codex', model: replacementModel.id, providerId: provider.id,
              agentDeviceId: id === 'local-group' ? null : 'ios' } };
          },
        },
        assertProviderExecutionSupported() {},
        async admitLocalRoute({ id, providerId }) { workerRuntimeAdmissions.push({ id, providerId }); },
        publish: hub.publish,
      }, {
        ...request,
        readModels(options) {
          workerCatalogReads.push(options);
          return request.readModels(options);
        },
      }),
      inputDelivery: input.inputDelivery,
      listAccountDeviceViews: async () => ({ devices: ['host', 'desktop', 'ios'].map(id => ({
        deviceId: id, name: id, platform: id === 'ios' ? 'ios' : 'darwin', appVersion: 'test',
        lastSeenAt: new Date().toISOString(), online: true, busy: false, remoteControlEnabled: true, isSelf: id === 'host',
      })) }),
      version: 'test', sessionInTurn: input.isTurnRunning, hasPendingInteraction: () => false, getWsUrl: () => url,
      profileHold: input.profileHoldReason, profileHoldGeneration: input.profileHoldGeneration,
      getToken: async () => 'orca-fixture-host', canRegister: () => true, invoke: service, subscribe: hub.subscribe,
    });
    await host.setEnabled(true);
    await until(() => host.state().status === 'online');
    await orca.startRemoteWorkers();
    if (restoreReports) await orca.restoreReportQueues();
    return { orca, mcp, input, maker, maintenance, compactions, terminal, unavailableModels, restoredQueues, host, prepareReview, publish: hub.publish, eventsSince: hub.getEventsSince,
      pendingRuntime: id => pendingSwitches.get(id),
      failNextRemoteBootstrap() { failRemoteBootstrap = true; },
      inAgentScope: (session, action) => agentScopes.get(session).runInAsyncScope(action),
      beforeNextWorkerBootstrapFinishes: barrier => { workerBootstrapBarrier = barrier; },
      async stop() { input.beginStop(); await orca.close(); await host.stop(); await input.dispose(); } };
  }
  runtime = await start();
  await t.test('native quiet handoff archives an unattended Lead', async t => {
    setSessionRouteLockImplementation(withSendToSessionLock);
    t.after(() => {
      onQuietSilentTurnArchive = undefined;
      setSessionRouteLockImplementation(null);
    });
    const queue = runtime.input.schedulerQueue();
    const published = [];
    const archives = new Map();
    const owner = getCurrentDbClientSnapshot();
    const archive = createHostQuietRunArchive({
      assertOwner: () => assert.ok(getCurrentDbClientSnapshot() === owner, 'database ownership changed'),
      getLiveSession: id => runtime.maker.getSession(id),
      lastUserActionAt: queue.getLastUserActionAt,
      isBusy: queue.isSessionBusy,
      hasPendingInput: queue.hasPendingInput,
      hasInflightScheduledRun: () => false,
      flushQueueSnapshots: runtime.input.flushQueueSnapshots,
      shouldKeepOpen: shouldKeepSilentDispatchOpen,
      publish: id => published.push(id),
    });
    onQuietSilentTurnArchive = (id, policy, _token, excludeRunId, attempt) => {
      assert.ok(queue.getLastUserActionAt(id) >= policy.startedAtMs);
      const job = archive.archiveIfUntouched(id, policy.startedAtMs, null, excludeRunId, attempt)
        .finally(() => attempt?.finish());
      job.catch(() => {});
      archives.set(id, job);
    };
    const handle = createSessionHandoffHandler({
      ...createHostSessionHandoff({
        input: runtime.input, worktree: createHostWorktreeLifecycle(profile), isSelfDeviceId: id => id === 'host',
        readProviders: async () => [provider], agents: () => ['codex'], hasCindyAiApiKey: () => true,
        assertProviderExecutionSupported() {}, broadcastCreated() {},
      }),
      validate: async () => true,
    });
    const status = id => sql.prepare('SELECT status FROM sessions WHERE id = ?').get(id).status;
    const dispatch = async (id, create = false) => {
      const receipt = await handle('desktop', {
        sessionId: id, message: 'Synthetic quiet request', silent: true, sender: { sessionId: 'dispatcher' },
        taskActionReceipt: randomUUID(),
        ...(create ? { action: 'create', create: { title: 'Quiet Lead', agentKind: 'codex',
          model: model.id, workingDir: profile, projectDir: null, permissionMode: 'auto' } } : {}),
      });
      assert.equal(receipt.ok, true, JSON.stringify(receipt));
      return until(() => runtime.maker.getSession(id)?.isTurnRunning() && runtime.maker.getSession(id));
    };
    const settle = async session => {
      runtime.terminal(session, 'done', { result: 'done', raw: { id: randomUUID(), status: 'completed' } });
      await until(() => !runtime.input.isTurnRunning(session.id));
    };
    const waitForArchive = async (id, previous) => {
      await until(() => archives.has(id) && archives.get(id) !== previous);
      await archives.get(id);
    };
    await t.test('archives a new task without a team in the first quiet turn and writes terminal status once', async t => {
      const id = randomUUID();
      const tx = t.mock.method(db, 'tx');
      await settle(await dispatch(id, true));
      await waitForArchive(id);
      assert.equal(status(id), 'archived');
      const terminalWrites = tx.mock.calls.filter(({ arguments: [name, args] }) =>
        name === 'sessions.setTerminalStatus' && args.sessionId === id);
      assert.deepEqual(terminalWrites.map(({ arguments: [, { status }] }) => status), ['archived']);
      assert.deepEqual(published.filter(sessionId => sessionId === id), [id]);
    });

    await t.test('a durably queued Worker report preserves the confirmed deferral and is stored once', async () => {
      const id = randomUUID();
      const first = await dispatch(id, true);
      const team = await fromAgent(runtime.mcp, id, 'start_team', { worker_permission_mode: 'auto' });
      assert.equal(team.ok, true, JSON.stringify(team));
      const worker = await fromAgent(runtime.mcp, id, 'create_worker', {
        agent: 'codex', model: model.id, provider_id: provider.id, role: 'reviewer', label: 'quiet-report-worker',
      });
      assert.equal(worker.ok, true, JSON.stringify(worker));
      await until(() => !runtime.input.isTurnRunning(worker.worker_session_id));
      const assignment = await fromAgent(runtime.mcp, id, 'send_to_worker', {
        target_session_id: worker.worker_session_id, message: 'Review the change',
      });
      assert.equal(assignment.ok, true, JSON.stringify(assignment));
      const workerSession = await until(() => {
        const session = runtime.maker.getSession(worker.worker_session_id);
        return session?.isTurnRunning() && session;
      });
      await settle(first);
      await waitForArchive(id);
      assert.equal(status(id), 'active');
      const initialArchive = archives.get(id);
      await runtime.input.closeRuntime(id);

      const orcaQueue = runtime.input.orcaCoordinator();
      const lockId = 'capture-durable-worker-report';
      const messageCount = clientId => sql.prepare('SELECT COUNT(*) AS count FROM messages WHERE session_id = ? AND client_id = ?')
        .get(id, clientId).count;
      let reportClientId;
      orcaQueue.setInteractionLock(id, lockId, true);
      try {
        const response = await runtime.mcp.bridge.invokeTool({
          sessionId: worker.worker_session_id, agentKind: 'codex', mcpCallerAttested: true,
          mcpCallerKind: 'root', vendorOptions: workerSession.options.vendorOptions,
        }, 'send_to_lead', { worker_id: worker.worker_id, message: 'Queued review result' });
        const report = JSON.parse(response.content[0].text);
        assert.equal(report.ok, true, JSON.stringify(report));
        const pending = (await loadAgentInputQueueSnapshot(id)).filter(item => item.orcaReportDelivery?.workerId === worker.worker_id);
        assert.equal(pending.length, 1);
        assert.equal(pending[0].origin?.senderSessionId, worker.worker_session_id);
        reportClientId = pending[0].clientId;
        assert.equal(messageCount(reportClientId), 0);
      } finally {
        orcaQueue.setInteractionLock(id, lockId, false);
      }
      const reportTurn = await until(() => {
        const session = runtime.maker.getSession(id);
        return session?.isTurnRunning() && session;
      });
      await settle(reportTurn);
      assert.equal(messageCount(reportClientId), 1);
      assert.equal(archives.get(id), initialArchive);
      await settle(workerSession);
      assert.equal((await runtime.orca.endTeam(id)).ok, true);
      await settle(await dispatch(id));
      await waitForArchive(id, initialArchive);
      assert.equal(status(id), 'archived');
      assert.equal(messageCount(reportClientId), 1);
      assert.deepEqual(published.filter(sessionId => sessionId === id), [id]);
    });

    for (const source of ['authorized', 'user takeover', 'unknown']) {
      const id = randomUUID();
      const first = await dispatch(id, true);
      const team = await fromAgent(runtime.mcp, id, 'start_team', { worker_permission_mode: 'auto' });
      assert.equal(team.ok, true, JSON.stringify(team));
      await settle(first);
      await archives.get(id);
      assert.equal(status(id), 'active');
      assert.equal((await runtime.orca.endTeam(id)).ok, true);
      await runtime.input.closeRuntime(id);
      const previousArchive = archives.get(id);
      if (source === 'unknown') {
        const clientId = 'remote-task-action:' + randomUUID();
        await runtime.input.enqueue(id, { clientId, text: 'Unknown quiet input' }, {
          clientId, targetSessionId: id, silent: true, companion: false, validateTarget: async () => ({ ok: true }),
          origin: { kind: 'session', senderSessionId: 'desktop::dispatcher', displayText: 'Unknown quiet input' },
          autoReviewUserText: { kind: 'agent-request' }, taskActionDeliveryGuard: async () => {},
        });
      }
      const followUp = source === 'unknown'
        ? await until(() => runtime.maker.getSession(id)?.isTurnRunning() && runtime.maker.getSession(id))
        : await dispatch(id);
      assert.notEqual(followUp, first);
      if (source === 'user takeover') {
        const clientId = 'quiet-lead-user-takeover';
        await runtime.input.enqueue(id, { clientId, text: 'Take over' }, undefined, {});
        await runtime.input.remove(id, clientId);
        assert.equal(sql.prepare('SELECT COUNT(*) AS count FROM messages WHERE session_id = ? AND client_id = ?')
          .get(id, clientId).count, 0);
      }
      await settle(followUp);
      if (source !== 'authorized') {
        await settle(await dispatch(id));
        assert.equal(archives.get(id), previousArchive);
        assert.equal(status(id), 'active');
        assert.equal(published.includes(id), false);
      } else {
        await waitForArchive(id, previousArchive);
        assert.equal(status(id), 'archived');
        assert.deepEqual(published.filter(sessionId => sessionId === id), [id]);
      }
    }
  });
  await t.test('task model discovery allows local companions while Orca dispatch remains restricted', async () => {
    await insert('catalog-companion', { source: 'bot' });
    await insert('catalog-plugin', { source: 'plugin' });
    await insert('catalog-shared', { source: 'shared' });
    const options = { agent: 'codex', callerSessionId: 'catalog-companion' };
    const result = await runtime.mcp.listTaskModels(options);
    assert.equal(result.ok, true);
    assert.ok(result.codex.some(entry => entry.id === model.id));
    assert.equal((await runtime.mcp.deps.listAvailableModels(options)).ok, false);
    for (const callerSessionId of ['catalog-plugin', 'catalog-shared']) {
      const denied = await runtime.mcp.listTaskModels({ ...options, callerSessionId });
      assert.equal(denied.errorCode, 'PERMISSION_DENIED');
    }
  });
  await t.test('only a locally hosted canonical companion can lead and attach a companion Worker', async t => {
    const id = 'buddy-lead';
    const blocked = ['buddy-group', 'buddy-away', 'buddy-denied', 'buddy-hidden'];
    for (const key of [id, 'buddy-worker', ...blocked]) {
      await insert(key, { source: 'bot' });
      if (key !== 'buddy-away') companionHomes.add(key);
      await db.drizzle.insert(botProfiles).values({ id: key, displayName: key, status: 'active', currentVersion: 1,
        canonicalSessionId: key, hiddenAt: key === 'buddy-hidden' ? 1 : null, createdAt: 1, updatedAt: 1 });
      await db.drizzle.insert(botProfileVersions).values({ id: randomUUID(), botId: key, version: 1,
        identitySource: 'Fixture', capabilitiesJson: key === 'buddy-denied'
          ? JSON.stringify({ toolsetMode: 'allowlist', toolsets: [] }) : '{}', createdAt: 1 });
      await db.drizzle.insert(botSessionLinks).values({ id: randomUUID(), botId: key, sessionId: key,
        role: key === 'buddy-group' ? 'group' : 'canonical', profileVersion: 1, createdAt: 1 });
    }
    const teamFor = key => fromAgent(runtime.mcp, key, 'start_team', { worker_permission_mode: 'auto' });
    for (const key of blocked) assert.equal((await teamFor(key)).ok, false);
    const team = await teamFor(id);
    assert.equal(team.ok, true, JSON.stringify(team));
    const invite = botId => fromAgent(runtime.mcp, id, 'create_worker', {
      bot_id: botId, role: 'reviewer', label: botId,
    });
    for (const key of ['buddy-away', 'buddy-hidden']) assert.equal((await invite(key)).ok, false);
    const worker = await invite('buddy-worker');
    assert.equal(worker.ok, true, JSON.stringify(worker));
    const [link] = await db.drizzle.select().from(botSessionLinks).where(eq(botSessionLinks.sessionId, worker.worker_session_id));
    assert.equal(link?.role, 'collab');
    assert.equal(link?.botId, 'buddy-worker');
    assert.equal(link?.profileVersion, 1);
    const workerId = worker.worker_session_id;
    assert.equal(admitted.has(workerId), true);
    await t.test('reconciles the invited profile during the first Worker start', () => {
      assert.deepEqual(reconciledCompanions, ['buddy-worker']);
    });
    assert.equal((await readCompanion(workerId)).companionReady, true);
    await until(() => !runtime.input.isTurnRunning(workerId));
    const assignment = await fromAgent(runtime.mcp, id, 'send_to_worker', {
      target_session_id: workerId, message: 'Review the fixture',
    });
    assert.equal(assignment.ok, true, JSON.stringify(assignment));
    const activeWorker = await until(() => {
      const session = runtime.maker.getSession(workerId);
      return session?.isTurnRunning() && session;
    });
    const response = await runtime.mcp.bridge.invokeTool({
      sessionId: workerId, agentKind: 'codex', mcpCallerAttested: true, mcpCallerKind: 'root', vendorOptions: activeWorker.options.vendorOptions,
    }, 'send_to_lead', { worker_id: worker.worker_id, message: 'Review complete' });
    const report = JSON.parse(response.content[0].text);
    assert.equal(report.ok, true, JSON.stringify(report));
    runtime.terminal(activeWorker, 'Review complete');
    const resume = () => companionStart.prepare(workerId, { id: workerId, orcaRole: 'worker' });
    await t.test('an Agent callback can recover from the saved binding after creation', async () => {
      const before = reconciledCompanions.length;
      const guard = await runtime.inAgentScope(activeWorker, resume);
      guard();
      assert.deepEqual(reconciledCompanions.slice(before), ['buddy-worker']);
    });
    const resumed = await resume();
    resumed();
    assert.equal(await readCompanion(workerId, { forHandoff: true }), null);
    companionHomes.delete('buddy-worker');
    assert.equal((await readCompanion(workerId)).companionReady, false);
    assert.throws(resumed, /unavailable/);
    companionHomes.add('buddy-worker');
    await assert.rejects(companionStart.prepare('unlinked', { id: 'unlinked', orcaRole: 'worker',
      vendorOptions: { collabBotId: 'buddy-worker' } }), /unavailable/);
    assert.equal((await teamFor(worker.worker_session_id)).ok, false);
    companionHomes.delete(id);
    assert.equal((await runtime.mcp.deps.listAvailableModels({ agent: 'codex', callerSessionId: id })).ok, false);
    companionHomes.add(id);
    const role = sql.prepare('SELECT orca_role AS role FROM sessions WHERE id = ?').get(id).role;
    assert.equal(role, 'lead');
    const ended = await fromAgent(runtime.mcp, id, 'end_team', {}, undefined, { orcaRole: role });
    assert.equal(ended.ok, true, JSON.stringify(ended));
    await t.test('a hidden Lead can run a visible companion without exposing hidden profiles', async () => {
      const lead = 'hidden-companion-lead';
      await insert(lead, { hiddenAt: Date.now() });
      assert.equal((await teamFor(lead)).ok, true);
      const invited = await fromAgent(runtime.mcp, lead, 'create_worker', { bot_id: 'buddy-worker', role: 'reviewer', label: 'visible-buddy' });
      assert.equal(invited.ok, true, JSON.stringify(invited));
      const child = invited.worker_session_id;
      const record = sql.prepare('SELECT hidden_at FROM sessions WHERE id = ?').get(child);
      assert.equal(typeof record.hidden_at, 'number');
      assert.equal((await readCompanion(child)).companionReady, true);
      assert.equal(await readCompanion(child, { forHandoff: true }), null);
      await until(() => !runtime.input.isTurnRunning(child));
      const sent = await fromAgent(runtime.mcp, lead, 'send_to_worker', {
        target_session_id: child, message: 'Review the fixture',
      });
      assert.equal(sent.ok, true, JSON.stringify(sent));
      const session = await until(() => {
        const worker = runtime.maker.getSession(child);
        return worker?.isTurnRunning() && worker;
      });
      runtime.terminal(session, 'Review complete');
      await until(() => !runtime.input.isTurnRunning(child));
      await db.drizzle.update(botProfiles).set({ hiddenAt: Date.now() }).where(eq(botProfiles.id, 'buddy-worker'));
      assert.equal((await readCompanion(child)).companionReady, false);
      await db.drizzle.update(botProfiles).set({ hiddenAt: null }).where(eq(botProfiles.id, 'buddy-worker'));
      const closed = await fromAgent(runtime.mcp, lead, 'end_team', {}, undefined, { orcaRole: 'lead' });
      assert.equal(closed.ok, true, JSON.stringify(closed));
    });
  });
  await t.test('listAvailableModels and remote readModels wait for expired dynamic plugin models', async t => {
    await insert('plugin-catalog-lead', { source: 'desktop' });
    const parsed = validateGhostManifest({
      schemaVersion: 3, minCindyVersion: '0.1.61', id: 'orca-catalog-acp', name: 'Catalog ACP', version: '1.0.0', entry: 'main.js',
      node: { entry: 'worker.js', protocol: 'json-rpc-stdio', entries: ['acp.js'] },
      harnesses: [{
        id: 'engine',
        name: 'Catalog Engine',
        protocol: 'acp',
        entry: 'acp.js',
        accounts: { methods: [{ id: 'oauth', label: 'OAuth', kind: 'browser' }] },
      }],
    });
    assert.equal(parsed.ok, true);
    const ghost = {
      manifest: parsed.manifest, dir: profile, enabled: true,
      approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000002' },
      approvedHarnesses: ['engine'], approvedNode: true,
    };
    const providerId = `acp-plugin:${installedGhostStoragePart(ghost)}:engine`;
    let ghosts = [ghost];
    configurePluginHarnessRegistry({
      listGhosts: () => ghosts, isAvailable: () => true, uiLocale: () => 'en',
      readAvailability: () => ({ harnesses: [{
        id: 'engine', available: true, modes: ['auto'],
        models: [{ id: 'fixed', name: 'Fixed', efforts: ['low'] }],
        accounts: { methods: [{ id: 'oauth', label: 'OAuth', kind: 'browser' }] },
      }] }),
      spawn: async () => { throw new Error('Catalog fixture does not spawn'); },
    });
    reconcilePluginHarnesses(ghosts);
    let refreshed = false;
    let pendingRefresh = null;
    let refreshRequested = null;
    const disposeEngines = registerPluginEnginesIpc({
      handle: () => {},
      assertTrusted: () => {},
      broadcast: () => {},
      accountProviders: {
        list: () => [],
        models: (_id, pending) => {
          if (refreshed) {
            return [
              { id: 'fixed', displayName: 'Fixed', efforts: ['low'] },
              { id: 'extra', displayName: 'Extra', efforts: ['high'] },
            ];
          }
          if (pending && pendingRefresh) {
            refreshRequested?.resolve();
            pending.push(pendingRefresh.promise);
          }
          return [];
        },
        onChange: () => () => {},
      },
    });
    t.after(() => {
      pendingRefresh?.resolve();
      writeModelGroupsConfig({ routes: [] });
      disposeEngines();
      ghosts = [];
      reconcilePluginHarnesses(ghosts);
    });
    writeModelGroupsConfig({
      routes: [{
        id: 'extra-route',
        name: 'Extra Route',
        strategy: 'expiring',
        candidates: [{ agentKind: 'acp', providerId, model: 'extra' }],
      }],
    });
    const nextTick = () => new Promise(resolve => setImmediate(resolve));

    pendingRefresh = Promise.withResolvers();
    refreshRequested = Promise.withResolvers();
    refreshed = false;
    const mcpQuery = runtime.mcp.deps.listAvailableModels({ agent: 'acp', callerSessionId: 'plugin-catalog-lead' });
    let mcpSettled = false;
    mcpQuery.then(() => { mcpSettled = true; });
    await refreshRequested.promise;
    await nextTick();
    assert.equal(mcpSettled, false);
    refreshed = true;
    pendingRefresh.resolve();
    const mcpResult = await mcpQuery;
    assert.equal(mcpResult.ok, true);
    assert.deepEqual(
      mcpResult.pluginEngines.find(entry => entry.providerId === providerId)?.models.map(m => m.id),
      ['default', 'fixed', 'extra'],
    );
    assert.equal(mcpResult.customRoutes.find(route => route.id === 'extra-route')?.available, true);

    pendingRefresh = Promise.withResolvers();
    refreshRequested = Promise.withResolvers();
    refreshed = false;
    const codexQuery = runtime.mcp.deps.listAvailableModels({ agent: 'codex', callerSessionId: 'plugin-catalog-lead' });
    let codexSettled = false;
    codexQuery.then(() => { codexSettled = true; });
    await refreshRequested.promise;
    await nextTick();
    assert.equal(codexSettled, false);
    refreshed = true;
    pendingRefresh.resolve();
    const codexResult = await codexQuery;
    assert.equal(codexResult.ok, true);
    assert.equal(codexResult.customRoutes.find(route => route.id === 'extra-route')?.available, true);

    const handoff = createHostSessionHandoff({
      input: runtime.input, worktree: createHostWorktreeLifecycle(profile), isSelfDeviceId: () => false,
      readProviders: async () => [provider], agents: () => ['codex'], hasCindyAiApiKey: () => true,
      assertProviderExecutionSupported() {}, broadcastCreated() {},
    });
    pendingRefresh = Promise.withResolvers();
    refreshRequested = Promise.withResolvers();
    refreshed = false;
    const remoteQuery = handoff.readModels({ agent: 'acp', agentDeviceId: null });
    let remoteSettled = false;
    remoteQuery.then(() => { remoteSettled = true; });
    await refreshRequested.promise;
    await nextTick();
    assert.equal(remoteSettled, false);
    refreshed = true;
    pendingRefresh.resolve();
    const remoteResult = await remoteQuery;
    assert.deepEqual(
      remoteResult.pluginEngines.find(entry => entry.providerId === providerId)?.models.map(m => m.id),
      ['default', 'fixed', 'extra'],
    );
    assert.equal(remoteResult.customRoutes.find(route => route.id === 'extra-route')?.available, true);
  });
  await t.test('delayed Orca and MCP completions keep the producing account and database', async t => {
    await insert('member-test-lead');
    await insert('member-test-worker');
    const dates = { createdAt: 1, updatedAt: 1 };
    db.drizzle.insert(orcaTeams).values({ id: 'member-team', leadSessionId: 'member-test-lead', status: 'active', ...dates }).run();
    db.drizzle.insert(orcaWorkers).values({ id: 'member-worker', sessionId: 'member-test-worker',
      teamId: 'member-team', status: 'idle', ...dates }).run();
    for (const change of ['generation', 'database']) {
      const updated = Promise.withResolvers(), ended = Promise.withResolvers(), release = Promise.withResolvers();
      const update = db.drizzle.update(orcaWorkers).set({ status: 'idle' }).where(eq(orcaWorkers.id, 'member-worker'));
      update.run();
      const prototype = Object.getPrototypeOf(update);
      const execute = prototype.execute;
      const pauseStatus = t.mock.method(prototype, 'execute', async function (...args) {
        const result = await execute.apply(this, args);
        updated.resolve();
        await release.promise;
        return result;
      });
      const pauseEnd = t.mock.method(runtime.orca, 'endTeam', async () => {
        ended.resolve();
        await release.promise;
        return { ok: true };
      });
      const emitted = () => runtime.eventsSince(0).filter(event => event.type === 'orca_worker_changed').length;
      const before = emitted();
      const worker = runtime.orca.team.handleWorkerTurnStarted('member-test-worker');
      const mcp = runtime.mcp.deps.endTeam({ leadSessionId: 'member-test-lead' });
      try {
        await Promise.all([Promise.race([updated.promise, worker.then(() => assert.fail('status did not reach storage'))]),
          Promise.race([ended.promise, mcp.then(result => assert.fail(JSON.stringify(result)))])]);
        if (change === 'generation') commitVolatileAppSession('cloud', ownerId, true);
        else setCurrentDbClient(db, ownerId);
      } finally {
        release.resolve();
        pauseStatus.mock.restore();
        pauseEnd.mock.restore();
      }
      await Promise.all([worker, mcp]);
      assert.equal(emitted(), before);
      await runtime.stop();
      runtime = await start();
    }
  });
  const open = async (id, topics) => {
    const item = await openController(url, id, topics, server.invokes);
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
  await t.test('Device Link sends only original member notifications to subscribed controllers', async () => {
    const received = peer => peer.pushes.filter(push => push.channel === MAKER_PUSH.ORCA_WORKER_CHANGED);
    await call(phone, 'device-link:unsubscribe', { topics: ['session:lead'] });
    await call(phone, 'device-link:subscribe', { topics: ['session:unattended'] });
    const seen = received(desktop).length, other = received(phone).length;
    runtime.publish({ type: 'orca_worker_changed', sessionId: 'lead', leadSessionId: 'lead' });
    runtime.orca.publishWorkerChanged('lead');
    runtime.orca.publishWorkerChanged('unattended');
    await until(() => received(phone).length > other && received(desktop).length > seen);
    assert.deepEqual(received(desktop).slice(seen).map(push => push.payload), [{ leadSessionId: 'lead' }]);
    assert.deepEqual(received(phone).slice(other).map(push => push.payload), [{ leadSessionId: 'unattended' }]);
    await call(phone, 'device-link:subscribe', { topics: ['sessions', 'session:lead'] });
  });
  await t.test('member actions reach their original session and lead over Device Link', async () => {
    const id = 'member-test-lead';
    const member = 'member-test-worker';
    const update = { leadSessionId: id, workerId: 'member-worker', label: 'remote-label' };
    const context = await call(desktop, 'maker:worker:project-context', id);
    assert.equal(context.recordedDirectory, profile);
    assert.equal((await call(desktop, 'maker:worker:project-context', id, profile)).directory, profile);
    const unknown = await desktop.invoke('maker:worker:project-context', id, path.dirname(profile));
    assert.equal(unknown.ok, false);
    assert.match(unknown.error.message, /PERMISSION_DENIED/);
    const edited = await call(desktop, 'maker:worker:update', update);
    assert.equal(edited.label, 'remote-label');
    const focus = await call(desktop, 'maker:worker:switch-focus', { leadSessionId: id, workerIdOrLabel: 'REMOTE-LABEL' });
    assert.equal(focus.workerId, update.workerId);
    await call(desktop, 'maker:mark-orca-role', member, 'worker');
    assert.equal((await db.queryOne('SELECT orca_role AS role FROM sessions WHERE id = ?', [member])).role, 'worker');
    assert.equal((await desktop.invoke('maker:mark-orca-role', 'unattended', 'lead')).ok, false);
    assert.equal((await desktop.invoke('maker:worker:update', { ...update, leadSessionId: 'unattended' })).ok, false);
  });
  await t.test('project reads reuse legacy grants, picker identity and delivery checks', async () => {
    const id = 'member-test-lead';
    const dir = path.join(await fs.realpath(profile), 'member-project');
    const registeredDir = normalizeRecentWorkdirPath(dir);
    const renamed = dir + '-previous';
    await fs.mkdir(dir);
    db.drizzle.insert(recentWorkdirs).values({ path: registeredDir, lastUsedAt: Date.now() }).run();
    const query = () => call(desktop, 'maker:worker:project-context', id, dir);
    const grantFile = ownerScopedUserDataPath('project-directories.json');
    const bytes = () => fs.readFile(grantFile).catch(err => { if (err.code === 'ENOENT') return null; throw err; });
    const contents = await bytes();
    const row = () => sql.prepare('SELECT * FROM recent_workdirs WHERE path=?').get(registeredDir);
    const original = row();
    runtime.input.holdForDesktop('Cold project');
    try {
      assert.equal((await desktop.invoke('maker:worker:project-context', id, dir)).ok, false);
      assert.deepEqual(await bytes(), contents);
      assert.deepEqual(row(), original);
    } finally { await runtime.input.releaseDesktopHold(); }
    assert.equal((await query()).exists, true);
    execFileSync('git', ['-C', dir, 'init', '-b', 'member-test']);
    await fs.writeFile(path.join(dir, 'example'), 'working tree');
    execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'fixture']);
    assert.equal((await query()).branch, 'member-test');
    assert.equal((await query()).dirty, true);
    const trustFile = path.join(profile, 'gitconfig');
    await fs.writeFile(trustFile, '[user]\n    name = Member Test\n');
    const before = await fs.readFile(trustFile);
    const oldTrust = process.env.GIT_CONFIG_GLOBAL, oldOwner = process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
    try {
      process.env.GIT_CONFIG_GLOBAL = trustFile;
      process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = '1';
      await query();
      assert.deepEqual(await fs.readFile(trustFile), before);
    } finally {
      if (oldTrust === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = oldTrust;
      if (oldOwner === undefined) delete process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER; else process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = oldOwner;
    }
    await fs.rename(dir, renamed);
    await fs.mkdir(dir);
    assert.equal((await desktop.invoke('maker:worker:project-context', id, dir)).ok, false);
    await fs.rmdir(dir);
    await fs.rename(renamed, dir);
    runtime.input.holdForDesktop('Project read during coexistence');
    try {
      assert.equal((await query()).exists, true);
      for (const [channel, ...args] of [
        ['maker:mark-orca-role', id, 'lead'],
        ['maker:worker:update', { leadSessionId: id, workerId: 'member-worker', label: 'blocked' }],
        ['maker:worker:switch-focus', { leadSessionId: id, workerIdOrLabel: 'member-worker' }],
      ]) assert.equal((await desktop.invoke(channel, ...args)).ok, false);
    } finally { await runtime.input.releaseDesktopHold(); }
    let prepare;
    await runtime.orca.projectContext(id, dir, { checkBeforeReply: callback => { prepare = callback; } });
    const deliver = await prepare();
    let prepareList;
    const listed = await runtime.orca.projectContext(id, undefined, { checkBeforeReply: cb => { prepareList = cb; } });
    assert.ok(listed.projects.some(project => project.path === registeredDir));
    const deliverList = await prepareList();
    const unrelated = normalizeRecentWorkdirPath(path.join(profile, 'unlisted-project'));
    db.drizzle.insert(recentWorkdirs).values({ path: unrelated, lastUsedAt: Date.now() }).run();
    assert.equal((await removeRecentWorkdir(unrelated)).deleted, true);
    assert.doesNotThrow(deliverList);
    assert.equal((await removeRecentWorkdir(dir)).deleted, true);
    assert.throws(deliver, /registration changed/);
    assert.throws(deliverList, /registration changed/);
    await assert.rejects(prepareList(), /registration changed/);
    assert.equal((await call(desktop, 'maker:worker:project-context', id, profile)).exists, true);
    const pickedProject = await captureProjectRoot(dir);
    assert.equal((await runtime.orca.projectContext(id, dir, { pickedProject })).directory, dir);
    assert.equal((await desktop.invoke('maker:worker:project-context', id, dir, { pickedProject })).ok, false);
  });
  await t.test('member transactions remain bound to the original controller link', async t => {
    const id = 'member-test-worker';
    const role = () => sql.prepare('SELECT orca_role FROM sessions WHERE id=?').get(id).orca_role;
    const events = () => runtime.eventsSince(0).filter(e => e.type === 'orca_worker_changed' && e.leadSessionId === 'member-test-lead').length;
    for (const committed of [false, true]) {
      sql.prepare('UPDATE sessions SET orca_role=NULL WHERE id=?').run(id);
      const entered = Promise.withResolvers(), release = Promise.withResolvers(), finished = Promise.withResolvers();
      const original = db.tx.bind(db);
      const gate = t.mock.method(db, 'tx', async (name, ...args) => {
        if (name !== 'orca.markMemberRole') return original(name, ...args);
        try {
          const result = committed && await original(name, ...args);
          entered.resolve();
          await release.promise;
          return committed ? result : await original(name, ...args);
        } finally { finished.resolve(); }
      });
      const count = events();
      const request = desktop.invoke('maker:mark-orca-role', id, 'worker').catch(() => ({ ok: false }));
      let frame;
      try {
        await Promise.race([entered.promise, request.then(result => assert.fail(JSON.stringify(result)))]);
        frame = server.invokes.at(-1);
        desktop.client.closeLink('host', 'user', 'outbound');
        await desktop.client.openLink('host', { controllerName: 'desktop', protocolVersion: PROTOCOL_VERSION, appVersion: 'test', capabilities: [] });
      } finally { release.resolve(); gate.mock.restore(); }
      await finished.promise;
      await call(desktop, 'device-link:subscribe', { topics: ['sessions', 'session:lead'] });
      assert.equal(frame.replied, false);
      assert.equal(role(), committed ? 'worker' : null);
      assert.equal(events() - count, Number(committed));
      await call(desktop, 'maker:mark-orca-role', id, 'worker');
      assert.equal(role(), 'worker');
      assert.equal((await request).ok, false);
    }
  });
  await t.test('only a successful close cancels the claimed focus wakeup', async t => {
    const session = 'member-test-worker';
    const focus = () => runtime.orca.switchFocus('member-test-lead', 'member-worker');
    const starts = t.mock.method(runtime.maker, 'createSession');
    const count = () => starts.mock.calls.filter(c => c.arguments[0].id === session).length;
    for (const [busy, closeFirst] of [[false, false], [true, false], [false, true]]) {
      await runtime.maker.closeSession(session);
      db.drizzle.update(orcaWorkers).set({ status: 'idle' }).where(eq(orcaWorkers.id, 'member-worker')).run();
      const before = count();
      const entered = Promise.withResolvers(), release = Promise.withResolvers();
      const original = db.tx.bind(db);
      const gate = t.mock.method(db, 'tx', async (name, ...args) => {
        const result = await original(name, ...args);
        if (name === 'orca.setWorkerFocus') { entered.resolve(); await release.promise; }
        return result;
      });
      const captured = Promise.withResolvers();
      const allowClose = Promise.withResolvers();
      const close = createHostSessionClose({ maker: () => ({ closeSession: async id => {
        if (closeFirst) await allowClose.promise;
        await runtime.maker.closeSession(id);
      } }), captureCurrent: () => () => {}, captureInteractionCleanup: id => {
        const cleanup = runtime.orca.captureDetach(id);
        captured.resolve();
        return cleanup;
      }, isBusyForIdleClose: () => busy });
      const closing = closeFirst && close(session, { onlyIfIdle: true });
      if (closeFirst) await captured.promise;
      const pending = focus();
      try {
        await Promise.race([entered.promise, pending.then(result => assert.fail(JSON.stringify(result)))]);
        allowClose.resolve();
        await (closing || close(session, { onlyIfIdle: true }));
        await until(() => !hasSendToSessionLock(session));
      } finally { release.resolve(); gate.mock.restore(); }
      assert.equal((await pending).ok, true);
      if (!busy) {
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(count(), before);
        assert.equal((await focus()).ok, true);
      }
      await until(() => count() === before + 1);
      await until(() => runtime.maker.getSession(session) && !hasSendToSessionLock(session));
    }
  });
  await t.test('a pending successful member receipt expires across hold and release', async t => {
    const original = DeviceLinkClient.prototype.sendInvokeResult;
    const entered = Promise.withResolvers();
    const gate = t.mock.method(DeviceLinkClient.prototype, 'sendInvokeResult', function (...args) {
      if (args[0] !== 'desktop' || !args[2].ok || !args[3]) return original.apply(this, args);
      entered.resolve({ guard: args[3], release: () => original.apply(this, args), id: args[1] });
      gate.mock.restore();
    });
    const pending = desktop.invoke('maker:mark-orca-role', 'member-test-worker', 'worker').catch(() => ({ ok: false }));
    const { guard, release, id } = await entered.promise;
    assert.equal(guard.isAuthorized(), true);
    runtime.input.holdForDesktop('Hold after SQLite commit');
    await runtime.input.releaseDesktopHold();
    release();
    assert.equal(guard.isAuthorized(), false);
    desktop.client.closeLink('host', 'user', 'outbound');
    assert.equal((await pending).ok, false);
    assert.equal(server.invokes.findLast(frame => frame.id === id).replied, false);
    await desktop.client.openLink('host', { controllerName: 'desktop', protocolVersion: PROTOCOL_VERSION, appVersion: 'test', capabilities: [] });
    await call(desktop, 'device-link:subscribe', { topics: ['sessions', 'session:lead'] });
  });
  const sidebar = (...ids) => call(phone, 'local-db:sessions:get-many', { projection: 'sidebar-status', ids });
  await t.test('desktop Lead opens, dispatches to, and releases a cloud Worker', async t => {
    const sessionId = 'remote-worker';
    const workerId = 'desktop-worker';
    const request = { sessionId, agentKind: 'codex', model: model.id, providerId: provider.id,
      permissionMode: 'auto', title: 'Cloud Worker', workingDir: profile,
      lead: { leadSessionId: 'desktop-lead', leadTitle: 'Desktop Lead', workerLabel: 'reviewer', leadDeviceId: 'ios' } };
    assert.deepEqual(await call(desktop, ORCA_REMOTE_WORKER_CAPS_CHANNEL), {
      version: 1, workerBridge: true, archiveReasons: true, modelGroup: true, pluginEngines: true,
    });
    const catalog = await call(desktop, ORCA_REMOTE_WORKER_MODELS_CHANNEL, { agent: 'codex' });
    assert.ok(catalog.codex.some(item => item.id === model.id));
    assert.equal(catalog.modelCatalogInvalidations, undefined);
    const alternate = { ...provider, id: 'visible-alternate' };
    handoffProviders = [{ ...provider, hidden: true }, alternate];
    try {
      const visible = await call(desktop, ORCA_REMOTE_WORKER_MODELS_CHANNEL, { agent: 'codex' });
      assert.equal(visible.codex.find(item => item.id === model.id)?.defaultProviderId, alternate.id);
      for (const [id, source, expected] of [
        ['implicit-visible-worker', undefined, alternate.id],
        ['explicit-hidden-worker', provider.id, provider.id],
      ]) {
        const readsBefore = workerCatalogReads.length;
        const admissionsBefore = workerRuntimeAdmissions.length;
        await call(desktop, ORCA_REMOTE_WORKER_OPEN_CHANNEL, { ...request, sessionId: id, providerId: source });
        assert.deepEqual(workerCatalogReads.slice(readsBefore), source === undefined
          ? [{ agent: 'codex', snapshotOnly: true, omitLocations: true }] : []);
        assert.deepEqual(workerRuntimeAdmissions.slice(admissionsBefore), [{ id, providerId: expected }]);
        assert.equal((await runtime.maker.getSessionMeta(id)).providerId, expected);
        assert.equal(runtime.maker.getSession(id).options.providerId, expected);
        await call(desktop, ORCA_REMOTE_WORKER_ARCHIVE_CHANNEL, { sessionId: id });
      }
      handoffProviders = handoffProviders.map(candidate => ({ ...candidate, hidden: true }));
      const id = 'all-hidden-worker';
      const readsBefore = workerCatalogReads.length;
      const admissionsBefore = workerRuntimeAdmissions.length;
      const rejected = await desktop.invoke(ORCA_REMOTE_WORKER_OPEN_CHANNEL, { ...request, sessionId: id, providerId: undefined });
      assert.equal(rejected.ok, false);
      assert.match(rejected.error.message, /PROVIDER_ROUTE_UNAVAILABLE/);
      assert.deepEqual(workerCatalogReads.slice(readsBefore), [{ agent: 'codex', snapshotOnly: true, omitLocations: true }]);
      assert.equal(workerRuntimeAdmissions.length, admissionsBefore);
      assert.equal(await runtime.maker.getSessionMeta(id), null);
      assert.equal(runtime.maker.getSession(id), null);
    } finally {
      handoffProviders = [provider];
    }
    for (const [id, options, reason] of [
      ['invalid-directory', { workingDir: path.join(profile, 'missing') }, /directory|路径|目录/i],
      ['external-agent', { agentDeviceId: 'ios' }, /UNSUPPORTED_CAPABILITY/],
      ['unknown-model-group', { modelGroup: 'missing' }, /NOT_FOUND/],
      ['external-model-group', { modelGroup: 'remote-group' }, /UNSUPPORTED_CAPABILITY/],
      ['unknown-plugin-engine', { agentKind: 'acp', providerId: 'acp-plugin:missing:harness' }, /PRECONDITION_FAILED/],
    ]) {
      const rejected = await desktop.invoke(ORCA_REMOTE_WORKER_OPEN_CHANNEL, { ...request, sessionId: id, ...options });
      assert.equal(rejected.ok, false);
      assert.match(rejected.error.message, reason);
      assert.equal(await getRemoteOrcaSession(id), null);
      assert.equal(runtime.maker.getSession(id), null);
    }
    const grouped = await call(desktop, ORCA_REMOTE_WORKER_OPEN_CHANNEL, {
      ...request, sessionId: 'group-worker', modelGroup: 'local-group', agentDeviceId: 'host',
    });
    assert.equal(grouped.model, replacementModel.id);
    assert.equal(runtime.maker.getSession(grouped.sessionId).options.modelGroupStartToken, 'local-group');
    await call(desktop, ORCA_REMOTE_WORKER_ARCHIVE_CHANNEL, { sessionId: grouped.sessionId });
    runtime.input.holdForDesktop('Fixture desktop owns the profile');
    try {
      const held = await desktop.invoke(ORCA_REMOTE_WORKER_OPEN_CHANNEL, { ...request, sessionId: 'held-remote-worker' });
      assert.equal(held.ok, false);
      assert.match(held.error.message, /Fixture desktop owns the profile/);
      assert.equal(await getRemoteOrcaSession('held-remote-worker'), null);
    } finally { assert.equal(await runtime.input.releaseDesktopHold(), true); }
    const opened = await call(desktop, ORCA_REMOTE_WORKER_OPEN_CHANNEL, request);
    assert.equal(opened.sessionId, sessionId);
    assert.equal(opened.workingDir, normalizeWorkingDirForStorage(await fs.realpath(profile)));
    const saved = await getRemoteOrcaSession(sessionId);
    assert.equal(saved.orcaRemoteLead.leadDeviceId, 'desktop');
    assert.deepEqual(await sidebar(sessionId, 'unattended', grouped.sessionId), {
      sessions: [{ id: 'unattended', status: 'idle' }],
    });
    assert.deepEqual(await call(desktop, ORCA_REMOTE_WORKER_OPEN_CHANNEL, request), opened);
    assert.match((await phone.invoke(ORCA_REMOTE_WORKER_OPEN_CHANNEL, request)).error.message, /ALREADY_EXISTS/);
    assert.match((await phone.invoke(ORCA_REMOTE_WORKER_RELEASE_CHANNEL, { sessionId })).error.message, /NOT_FOUND/);
    const forged = await phone.invoke(MAKER_INVOKE.INPUT_ENQUEUE, sessionId, {
      clientId: 'forged-source', text: 'forged', origin: { kind: 'orca' }, sourceDevice: { deviceId: 'desktop' },
    });
    assert.equal(forged.ok, false);
    assert.match(forged.error.message, /PERMISSION_DENIED/);
    const attached = await desktop.invoke(MAKER_INVOKE.INPUT_ENQUEUE, sessionId, {
      clientId: 'remote-attachment', text: 'attached', origin: { kind: 'orca' }, files: [{ name: 'attachment.png' }],
    });
    assert.equal(attached.ok, false);
    assert.match(attached.error.message, /UNSUPPORTED_CAPABILITY/);
    assert.equal(runtime.restoredQueues.has(sessionId), false);
    assert.equal(runtime.input.hasPendingQueuedWork(sessionId), false);

    const reports = [];
    const leadRuntime = createOrcaRemoteWorkerRuntime({
      createReportId: () => 'automatic-report',
      readLeadReportReceipt: async () => 'unknown', captureReportedTurn: () => commit => commit(true),
      invoke: (deviceId, channel, args) => invokeDeviceValue((_id, name, payload) => desktop.invoke(name, ...payload), deviceId, channel, args),
      deviceName: () => 'host', saveReport: async () => {}, notifyBlockedInput: async () => true,
      onTurnStarted: async () => {}, captureTurnEnded: () => async turn => { reports.push(turn); return true; },
      onWorkerStateChanged() {}, now: Date.now, setTimeout: () => ({}), clearTimeout() {},
      log: { info() {}, warn() {} },
    });
    leadRuntime.track({ workerId, teamId: 'desktop-team', leadSessionId: 'desktop-lead',
      proxySessionId: 'desktop-proxy', deviceId: 'host', remoteSessionId: sessionId });
    try {
      const dispatch = await leadRuntime.dispatch({ proxySessionId: 'desktop-proxy', rawContent: 'Check the file',
        clientId: 'remote-work', initialTask: true, senderMessageClientId: 'desktop-lead-turn-1' });
      assert.equal(dispatch.ok, true, JSON.stringify(dispatch));
      leadRuntime.confirmDispatchAccepted('desktop-proxy', 'remote-work');
      const session = runtime.maker.getSession(sessionId);
      await until(() => session.sent.length === 1);
      assert.equal(session.options.vendorOptions.orcaRemoteWorker, true);
      assert.equal(runtime.input.acceptedInputProvenance(sessionId).authoredText, undefined);
      assert.equal(runtime.input.acceptedInputProvenance(sessionId).orcaSenderSessionId, 'desktop::desktop-lead');
      const [persistedUser] = await getCurrentDbClientSnapshot().client.drizzle
        .select()
        .from(messages)
        .where(eq(messages.clientId, 'remote-work'));
      assert.deepEqual(JSON.parse(persistedUser.agentMeta).origin, {
        kind: 'orca',
        senderSessionId: 'desktop::desktop-lead',
        senderLabel: 'Lead',
        senderMessageClientId: 'desktop-lead-turn-1',
        displayText: 'Check the file',
      });
      await call(desktop, MAKER_INVOKE.INPUT_ENQUEUE, sessionId, {
        clientId: 'remote-work', text: 'Check the file', origin: { kind: 'orca' },
      });
      runtime.terminal(session, 'remote report');
      await until(() => !runtime.input.isTurnRunning(sessionId));
      await leadRuntime.pollNow();
      await leadRuntime.pollNow();
      assert.equal(reports.length, 1);
      assert.match(JSON.stringify(reports[0]), /remote report/);
      assert.equal(session.sent.length, 1);
    } finally { leadRuntime.stop(); }

    const acpSessionId = 'acp-worker';
    const acpWorkerId = 'desktop-acp-worker';
    const parsed = validateGhostManifest({
      schemaVersion: 3, minCindyVersion: '0.1.61', id: 'orca-fixture-acp', name: 'Fixture ACP', version: '1.0.0', entry: 'main.js',
      node: { entry: 'worker.js', protocol: 'json-rpc-stdio', entries: ['acp.js'] },
      harnesses: [{ id: 'engine', name: 'Fixture Engine', protocol: 'acp', entry: 'acp.js' }],
    });
    assert.equal(parsed.ok, true);
    const ghost = { manifest: parsed.manifest, dir: profile, enabled: true,
      approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
      approvedHarnesses: ['engine'], approvedNode: true };
    let ghosts = [ghost];
    configurePluginHarnessRegistry({
      listGhosts: () => ghosts, isAvailable: () => true, uiLocale: () => 'en',
      readAvailability: () => ({ harnesses: [{ id: 'engine', available: true, modes: ['auto'],
        models: [{ id: 'fixture-acp-model', name: 'Fixture ACP Model' }] }] }),
      spawn: async () => { throw new Error('Fixture uses the fake Maker for engine execution'); },
    });
    reconcilePluginHarnesses(ghosts);
    t.after(() => { ghosts = []; reconcilePluginHarnesses(ghosts); });
    const acpRequest = { ...request, sessionId: acpSessionId, agentKind: 'acp', model: 'fixture-acp-model',
      providerId: `acp-plugin:${installedGhostStoragePart(ghost)}:engine` };
    const acpOpened = await call(desktop, ORCA_REMOTE_WORKER_OPEN_CHANNEL, acpRequest);
    assert.equal(acpOpened.agentKind, 'acp');
    assert.equal(acpOpened.providerId, acpRequest.providerId);
    assert.deepEqual(await call(desktop, ORCA_REMOTE_WORKER_OPEN_CHANNEL, acpRequest), acpOpened);
    assert.equal(runtime.maker.getSession(acpSessionId).options.pluginEngineTrustedCaller, true);
    await runtime.input.closeRuntime(acpSessionId);

    const reportedInputs = [];
    const bridgeWorkers = [
      { id: workerId, remoteSessionId: sessionId, agentKind: 'codex' },
      { id: acpWorkerId, remoteSessionId: acpSessionId, agentKind: 'acp' },
    ];
    const leadBridge = createOrcaRemoteWorkerBridge({
      getOwnerToken: () => ownerId, readSession: async () => null,
      activeTeamId: async () => 'desktop-team',
      listWorkers: async () => bridgeWorkers.map(({ id, remoteSessionId, agentKind }) => ({
        id, teamId: 'desktop-team', leadSessionId: 'desktop-lead',
        sessionId: `proxy-${id}`, session: { id: `proxy-${id}`, agentKind },
        executionDevice: { deviceId: 'host', remoteSessionId },
      })),
      async invokeTool(_ctx, tool) {
        return { content: [{ type: 'text', text: JSON.stringify({ tool }) }], isError: false };
      },
      captureReportSettlement(_proxy, inputIds) {
        return async () => { reportedInputs.push(...inputIds); };
      },
    });
    const stopReceiver = desktop.client.onFrame(async frame => {
      if (frame.kind === 'link-open')
        desktop.client.sendLinkAccept(frame.src, frame.id, { appVersion: 'test', allowlistHash: '' });
      if (frame.kind === 'invoke' && frame.payload.channel === ORCA_REMOTE_WORKER_BRIDGE_CHANNEL) {
        const result = await leadBridge.handle(frame.payload.args[0], { controllerDeviceId: frame.src });
        desktop.client.sendInvokeResult(frame.src, frame.id, { ok: true, result });
      }
    });
    try {
      const session = runtime.maker.getSession(sessionId);
      const ctx = { sessionId, agentKind: 'codex', workingDir: opened.workingDir,
        vendorOptions: session.options.vendorOptions, mcpCallerAttested: true, mcpCallerKind: 'root' };
      const status = await runtime.mcp.bridge.invokeTool(ctx, 'lead_status', { worker_id: workerId });
      assert.deepEqual(JSON.parse(status.content[0].text), { tool: 'lead_status' });
      const unsolicited = await runtime.mcp.bridge.invokeTool(ctx, 'send_to_lead', { worker_id: workerId, message: 'not assigned' });
      assert.equal(JSON.parse(unsolicited.content[0].text).code, 'NOT_LEAD_ASSIGNED_TURN');
      await call(desktop, MAKER_INVOKE.INPUT_ENQUEUE, sessionId, {
        clientId: 'manual-report-work', text: 'Check with Lead', origin: { kind: 'orca' },
      });
      await until(() => session.sent.length === 2);
      const explicit = await runtime.mcp.bridge.invokeTool(ctx, 'send_to_lead', { worker_id: workerId, message: 'checked' });
      assert.deepEqual(JSON.parse(explicit.content[0].text), { tool: 'send_to_lead' });
      assert.deepEqual(reportedInputs, ['manual-report-work']);
      runtime.terminal(session, 'manual report done');
      await until(() => !runtime.input.isTurnRunning(sessionId));
      await call(desktop, MAKER_INVOKE.INPUT_ENQUEUE, acpSessionId, {
        clientId: 'acp-report-work', text: 'Check with Lead after resume', origin: { kind: 'orca' },
      });
      const resumed = await until(() => {
        const live = runtime.maker.getSession(acpSessionId);
        return live?.sent.length === 1 && live;
      });
      const attested = resumed.options.pluginEngineTrustedCaller === true;
      const acpReport = await runtime.mcp.bridge.invokeTool({
        sessionId: acpSessionId, agentKind: 'pi', workingDir: acpOpened.workingDir,
        vendorOptions: resumed.options.vendorOptions, mcpCallerAttested: attested, mcpCallerKind: attested ? 'root' : 'unknown',
      }, 'send_to_lead', { worker_id: acpWorkerId, message: 'ACP checked' });
      assert.deepEqual(JSON.parse(acpReport.content[0].text), { tool: 'send_to_lead' });
      assert.deepEqual(reportedInputs, ['manual-report-work', 'acp-report-work']);
      runtime.terminal(resumed, 'ACP done');
      await until(() => !runtime.input.isTurnRunning(acpSessionId));
      await call(desktop, ORCA_REMOTE_WORKER_ARCHIVE_CHANNEL, { sessionId: acpSessionId });
    } finally { stopReceiver(); }

    runtime.failNextRemoteBootstrap();
    const unknownId = 'remote-open-unknown';
    const unknown = await desktop.invoke(ORCA_REMOTE_WORKER_OPEN_CHANNEL, { ...request, sessionId: unknownId });
    assert.equal(unknown.ok, false);
    assert.match(unknown.error.message, /DELIVERY_UNKNOWN/);
    assert.equal((await call(desktop, ORCA_REMOTE_WORKER_OPEN_CHANNEL, { ...request, sessionId: unknownId })).sessionId, unknownId);
    assert.equal(sql.prepare('SELECT count(*) AS count FROM sessions WHERE id = ?').get(unknownId).count, 1);
    await call(desktop, ORCA_REMOTE_WORKER_RELEASE_CHANNEL, { sessionId: unknownId });
    const archiving = runtime.maker.getSession(sessionId);
    const sent = archiving.sent.length;
    await call(desktop, MAKER_INVOKE.INPUT_ENQUEUE, sessionId, {
      clientId: 'archive-partial', text: 'Produce partial output', origin: { kind: 'orca' },
    });
    await until(() => archiving.sent.length > sent);
    const currentTurn = { sessionInstanceId: archiving.instanceId, sessionTurnGeneration: archiving.getTurnGeneration() };
    archiving.emit({ ...currentTurn, type: 'text', source: 'codex', data: { text: 'Partial output before archive' } });
    const closeSession = runtime.maker.closeSession.bind(runtime.maker);
    const close = t.mock.method(runtime.maker, 'closeSession', async (id, reason) => {
      assert.equal(reason, 'orca-archive');
      archiving.emit({ ...currentTurn, type: 'error', source: 'codex', data: {
        isTerminal: true, reason: 'orca_worker_archived_mid_turn', message: 'Orca Lead requested Worker archive',
      } });
      await closeSession(id);
    });
    assert.deepEqual(await call(desktop, ORCA_REMOTE_WORKER_ARCHIVE_CHANNEL, { sessionId }), { runtimeClosed: true });
    assert.deepEqual(await call(desktop, ORCA_REMOTE_WORKER_ARCHIVE_CHANNEL, { sessionId }), { runtimeClosed: true });
    assert.deepEqual(close.mock.calls.map(call => call.arguments), [[sessionId, 'orca-archive']]);
    close.mock.restore();
    assert.equal(archiving.aborted, 0);
    const countErrors = sql.prepare("SELECT count(*) AS n FROM messages WHERE session_id = ? AND role = 'error' AND json_extract(content, '$.reason') = 'orca_worker_archived_mid_turn'");
    await until(() => countErrors.get(sessionId).n === 1);
    assert.deepEqual(await call(desktop, ORCA_REMOTE_WORKER_RELEASE_CHANNEL, { sessionId }), { released: true });
    assert.equal((await getRemoteOrcaSession(sessionId)).orcaRemoteLead.runtimeClosed, true);
    assert.equal(runtime.maker.getSession(sessionId), null);
    assert.equal(runtime.input.hasPendingQueuedWork(sessionId), false);
    assert.equal((await fs.stat(opened.workingDir)).isDirectory(), true);
    assert.equal((await desktop.invoke(ORCA_REMOTE_WORKER_OPEN_CHANNEL, request)).ok, false);
    assert.equal((await desktop.invoke(MAKER_INVOKE.INPUT_ENQUEUE, sessionId, {
      clientId: 'released-assignment', text: 'late arrival', origin: { kind: 'orca' },
    })).ok, false);
  });
  await t.test('the next Host turn notices a Worker created on mobile even after the Lead creates its own Worker', async () => {
    const id = 'roster-lead';
    await insert(id);
    assert.equal((await fromAgent(runtime.mcp, id, 'start_team', { worker_permission_mode: 'auto' })).ok, true);
    assert.deepEqual((await fromAgent(runtime.mcp, id, 'list_workers', {})).workers, []);
    const beforeCreateSeq = runtime.eventsSince(0).at(-1)?.seq ?? 0;
    const byPhone = await call(phone, MAKER_INVOKE.WORKER_CREATE, {
      leadSessionId: id, agent: 'codex', model: model.id, providerId: provider.id, role: 'tester', label: 'phone-worker',
    });
    const byTool = await fromAgent(runtime.mcp, id, 'create_worker', {
      agent: 'codex', model: model.id, provider_id: provider.id, role: 'developer', label: 'tool-worker',
    });
    assert.equal(byTool.ok, true, JSON.stringify(byTool));
    const createdEvents = runtime.eventsSince(beforeCreateSeq).filter(
      event => event.sessionId === byPhone.workerSessionId || event.sessionId === byTool.worker_session_id,
    );
    assert.deepEqual(
      createdEvents.filter(event => event.type === 'session_changed' && event.action === 'create')
        .map(({ type, action, sessionId }) => ({ type, action, sessionId })),
      [
        { type: 'session_changed', action: 'create', sessionId: byPhone.workerSessionId },
        { type: 'session_changed', action: 'create', sessionId: byTool.worker_session_id },
      ],
    );
    assert.equal(createdEvents.some(event => event.type === 'session_created'), false);
    const send = async (clientId, text) => {
      const sent = Promise.withResolvers();
      const stop = runtime.maker.onSent(taskId => { if (taskId === id) sent.resolve(); });
      try {
        await call(phone, MAKER_INVOKE.INPUT_ENQUEUE, id, { clientId, text });
        await sent.promise;
        const session = runtime.maker.getSession(id);
        const wire = JSON.stringify(session.sent.at(-1));
        runtime.terminal(session, 'done');
        await until(() => !runtime.input.isTurnRunning(id));
        return wire;
      } finally {
        stop();
      }
    };
    const outboundCalls = () => server.invokes.filter(request => request.src === 'host').length;
    const before = outboundCalls();
    const wire = await send('roster-one', 'Check the worker roster');
    assert.equal(outboundCalls(), before);
    assert.match(wire, /新增成员/);
    assert.ok(wire.includes(byPhone.workerId));
    assert.ok(!wire.includes(byTool.worker_id));
    assert.ok(!wire.includes('tool-worker'));
    const [saved] = await db.drizzle.select({ content: messages.content }).from(messages)
      .where(eq(messages.clientId, 'roster-one'));
    assert.match(saved.content, /Check the worker roster/);
    assert.doesNotMatch(saved.content, /团队名单/);

    assert.doesNotMatch(await send('roster-two', 'Continue'), /团队名单/);
    await until(() => !runtime.input.isTurnRunning(byPhone.workerSessionId) && !runtime.input.isTurnRunning(byTool.worker_session_id));
    assert.equal((await call(phone, MAKER_INVOKE.SESSION_DISABLE_ORCA, id)).ok, true);
    assert.equal((await fromAgent(runtime.mcp, id, 'start_team', { worker_permission_mode: 'auto' })).ok, true);
    const afterRestart = await call(phone, MAKER_INVOKE.WORKER_CREATE, {
      leadSessionId: id, agent: 'codex', model: model.id, providerId: provider.id, role: 'tester', label: 'new-team-worker',
    });
    const reopened = await send('roster-three', 'Check the new team');
    assert.match(reopened, /当前名单（尚未完整确认）及已确认成员的变化/);
    assert.ok(reopened.includes(afterRestart.workerId));
    assert.ok(!reopened.includes(byPhone.workerId));
    assert.doesNotMatch(reopened, /不在名单里了/);
    const updated = await call(phone, MAKER_INVOKE.WORKER_UPDATE, {
      leadSessionId: id, workerId: afterRestart.workerId, label: 'seen-in-workspace',
    });
    assert.equal(updated.ok, true);
    const workspace = await fromAgent(runtime.mcp, id, 'get_workspace_info', {});
    assert.equal(workspace.workers[0].label, 'seen-in-workspace');
    assert.doesNotMatch(await send('roster-four', 'Continue after checking the workspace'), /团队名单/);
    const editedByTool = await fromAgent(runtime.mcp, id, 'update_worker', {
      worker_id: afterRestart.workerSessionId, role: 'reviewer',
    });
    assert.equal(editedByTool.ok, true);
    assert.doesNotMatch(await send('roster-five', 'Continue after changing the role'), /团队名单/);
    await until(() => !runtime.input.isTurnRunning(afterRestart.workerSessionId));
    const archivedByTool = await fromAgent(runtime.mcp, id, 'archive_worker', { worker_id: afterRestart.workerSessionId });
    assert.equal(archivedByTool.ok, true);
    assert.equal(archivedByTool.worker_id, afterRestart.workerSessionId);
    const compaction = runtime.compactions.at(-1);
    assert.equal(compaction.sessionId, afterRestart.workerSessionId);
    assert.doesNotThrow(compaction.assertCurrent);
    assert.doesNotMatch(await send('roster-six', 'Continue after archiving'), /团队名单/);
    assert.equal((await call(phone, MAKER_INVOKE.SESSION_DISABLE_ORCA, id)).ok, true);
  });

  const first = await call(desktop, MAKER_INVOKE.SESSION_ENABLE_ORCA, 'lead', {
    workerAgent: 'codex', model: model.id, providerId: provider.id, label: 'first', workerPermissionMode: 'auto',
  });
  await checkImportedWorkerLimit(profile, ownerId, desktop, model.id, provider.id);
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
    [ORCA_REMOTE_WORKER_CAPS_CHANNEL, []],
    [ORCA_REMOTE_WORKER_OPEN_CHANNEL, [{ sessionId: 'guest-worker', agentKind: 'codex',
      lead: { leadSessionId: 'lead', workerLabel: 'guest', leadDeviceId: 'desktop' } }]],
    [ORCA_REMOTE_WORKER_BRIDGE_CHANNEL, [{ sessionId: 'guest-worker', leadSessionId: 'lead',
      tool: 'lead_status', args: { worker_id: second.workerId } }]],
  ]) {
    const refused = await guest.invoke(channel, ...args);
    assert.equal(refused.error?.code, 'ACCESS_REVOKED', JSON.stringify(refused));
  }
  assert.equal(await getRemoteOrcaSession('guest-worker'), null);
  assert.deepEqual(await call(phone, MAKER_INVOKE.WORKER_LIST, 'lead'), sameteam);
  await until(() => !runtime.input.isTurnRunning(first.workerSessionId) && !runtime.input.isTurnRunning(second.workerSessionId));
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
  await until(() => runtime.maker.getSession(first.workerSessionId)?.sent.some(text => typeof text === 'string' && text.includes('check the fixture')));
  await t.test('maintenance refuses a real interrupt_worker spanning the target metadata read', async t => {
    const id = first.workerSessionId;
    const reading = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const getMeta = runtime.maker.getSessionMeta.bind(runtime.maker);
    t.mock.method(runtime.maker, 'getSessionMeta', async target => {
      if (target === id) { reading.resolve(); await resume.promise; }
      return getMeta(target);
    });
    const session = runtime.maker.getSession(id);
    let stops = 0;
    const originalStop = session.requestGracefulStop;
    session.requestGracefulStop = async () => { stops++; return { status: 'requested' }; };
    t.after(() => { session.requestGracefulStop = originalStop; });
    const call = fromAgent(runtime.mcp, 'lead', 'interrupt_worker', { target_session_id: id, message: 'late priority' });
    await Promise.race([reading.promise, call.then(result => { throw Error(JSON.stringify(result)); })]);
    runtime.maintenance.prepare(new AbortController().signal).cancel();
    resume.resolve();
    const result = await call;
    assert.equal(stops, 0);
    assert.equal(result.ok, false);
    assert.equal(result.queued_message_id, undefined);
  });

  await t.test('Host diagnostics expose pending interactions and clear them without crossing Lead ownership', async t => {
    t.mock.method(runtime.orca.remoteWorkers, 'listExecutionDirectory', async () => ({ devices: [], authoritative: false }));
    const sessionId = first.workerSessionId;
    const queueBefore = await runtime.orca.getSessionQueueSnapshot(sessionId);
    const read = name => fromAgent(runtime.mcp, 'lead', name, { worker_id: first.workerId });
    for (const kind of ['permission', 'ask_user_question']) {
      const requestId = `diagnostic-${kind}`;
      const request = kind === 'permission'
        ? { kind, requestId, toolName: 'Write', displayName: 'Write', input: { path: 'private-diagnostic-input' } }
        : { kind, requestId, questions: [{ header: 'Question', question: 'private-diagnostic-input' }] };
      runtime.publish({ type: 'interaction_request', sessionId, request });
      assert.equal(runtime.host.getSessionActivitySnapshot(sessionId)?.phase, 'needs-interaction');
      const results = [await read('worker_status'), await read('read_worker'),
        (await fromAgent(runtime.mcp, 'lead', 'get_workspace_info', {})).workers.find(w => w.worker_id === first.workerId)];
      for (const result of results) {
        assert.equal(result.activity_phase, 'needs-interaction');
        assert.equal(result.waiting_for_user, true);
        assert.equal(result.interaction_kind, kind);
        assert.equal(JSON.stringify(result).includes('private-diagnostic-input'), false);
      }
      const foreign = await fromAgent(runtime.mcp, 'unattended', 'worker_status', { worker_id: first.workerId });
      assert.equal(foreign.errorCode, 'WORKER_NOT_FOUND');
      assert.equal(foreign.interaction_kind, undefined);
      runtime.publish({ type: 'interaction_dismissed', sessionId, requestId });
      for (const name of ['worker_status', 'read_worker']) {
        const cleared = await read(name);
        assert.ok(!cleared.waiting_for_user);
        assert.equal(cleared.interaction_kind, null);
      }
      const cleared = (await fromAgent(runtime.mcp, 'lead', 'get_workspace_info', {})).workers.find(w => w.worker_id === first.workerId);
      assert.ok(!cleared.waiting_for_user);
      assert.equal(cleared.interaction_kind, null);
    }
    assert.deepEqual(await runtime.orca.getSessionQueueSnapshot(sessionId), queueBefore);
  });
  runtime.terminal(runtime.maker.getSession(first.workerSessionId), 'checked the fixture');
  await until(() => runtime.maker.getSession('lead')?.sent.some(text => typeof text === 'string' && text.includes('checked the fixture')));

  await t.test('Host read_report and read_lead_history(report_id) page active Worker reports and reject rewound or worker callers', async () => {
    const longReport = `${'报'.repeat(16_000)}尾`;
    const reportMeta = JSON.stringify({ origin: { kind: 'orca', senderLabel: 'first', displayText: longReport } });
    const reportBody = JSON.stringify({ orcaSource: 'worker', content: longReport });
    await db.drizzle.insert(messages).values([
      { id: 'host-report-1', clientId: 'host-report-id-1', sessionId: 'lead', role: 'user', content: reportBody, agentMeta: reportMeta, createdAt: Date.now() },
      { id: 'host-report-rewound', clientId: 'host-report-rewound-id', sessionId: 'lead', role: 'user', content: reportBody, agentMeta: reportMeta, createdAt: Date.now(), rewindAt: Date.now() },
    ]);

    const leadPage1 = await fromAgent(runtime.mcp, 'lead', 'read_report', { report_id: 'host-report-id-1' });
    assert.equal(leadPage1.ok, true, JSON.stringify(leadPage1));
    assert.equal(leadPage1.report_id, 'host-report-id-1');
    assert.equal(leadPage1.from, 'first');
    assert.equal(leadPage1.total_chars, 16_001);
    assert.equal(leadPage1.next_offset, 16_000);
    const leadPage2 = await fromAgent(runtime.mcp, 'lead', 'read_report', { report_id: 'host-report-id-1', offset: leadPage1.next_offset });
    assert.equal(leadPage2.ok, true, JSON.stringify(leadPage2));
    assert.equal(leadPage2.text, '尾');
    assert.equal(leadPage2.next_offset, null);

    const rewoundLead = await fromAgent(runtime.mcp, 'lead', 'read_report', { report_id: 'host-report-rewound-id' });
    assert.equal(rewoundLead.ok, false);
    assert.equal(rewoundLead.errorCode, 'REPORT_NOT_FOUND');

    const workerCallingLeadTool = await fromAgent(runtime.mcp, first.workerSessionId, 'read_report', { report_id: 'host-report-id-1' });
    assert.equal(workerCallingLeadTool.ok, false);

    const workerCtx = {
      sessionId: second.workerSessionId,
      agentKind: 'codex',
      workingDir: profile,
      mcpCallerAttested: true,
      mcpCallerKind: 'root',
      vendorOptions: { orcaRole: 'worker', orcaWorkerId: second.workerId, orcaWorkerSessionId: second.workerSessionId },
    };
    const bridgePage1 = JSON.parse((await runtime.mcp.bridge.invokeTool(workerCtx, 'read_lead_history', {
      worker_id: second.workerId, report_id: 'host-report-id-1',
    })).content[0].text);
    assert.equal(bridgePage1.worker_id, second.workerId);
    assert.equal(bridgePage1.report_id, 'host-report-id-1');
    assert.equal(bridgePage1.next_offset, 16_000);
    const bridgePage2 = JSON.parse((await runtime.mcp.bridge.invokeTool(workerCtx, 'read_lead_history', {
      worker_id: second.workerId, report_id: 'host-report-id-1', offset: bridgePage1.next_offset,
    })).content[0].text);
    assert.equal(bridgePage2.text, '尾');
    assert.equal(bridgePage2.next_offset, null);

    const bridgeRewound = await runtime.mcp.bridge.invokeTool(workerCtx, 'read_lead_history', {
      worker_id: second.workerId, report_id: 'host-report-rewound-id',
    });
    assert.equal(bridgeRewound.isError, true);
  });

  const before = sql.prepare('SELECT count(*) AS count FROM orca_teams').get().count;
  const ignored = await fromAgent(runtime.mcp, 'unattended', 'start_team', { worker_permission_mode: 'bypassPermissions' });
  assert.equal(ignored.errorCode ?? ignored.error_code ?? ignored.code, 'USER_CANCELLED', JSON.stringify(ignored));
  assert.match(ignored.data.hint, /connected device/);
  assert.equal(sql.prepare('SELECT count(*) AS count FROM orca_teams').get().count, before);
  assert.equal(JSON.parse(await fs.readFile(path.join(profile, 'orca-worker-creation.json'), 'utf8')), 'auto');
  assert.equal(runtime.orca.pendingConfirmations('unattended').length, 0);
  assert.equal((await phone.invoke(MAKER_INVOKE.WORKER_ARCHIVE, { leadSessionId: 'unattended', workerId: first.workerId })).ok, false);

  await call(phone, 'device-link:subscribe', { topics: ['session:unattended'] });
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
  runtime.terminal(runtime.maker.getSession('unattended'), 'Turn finished');
  await until(() => !runtime.input.isTurnRunning('unattended'));
  assert.deepEqual(await sidebar('unattended'), { sessions: [{ id: 'unattended', status: 'awaiting' }] });
  await call(phone, MAKER_INVOKE.RESOLVE_INTERACTION, pending.requestId, { kind: 'permission', behavior: 'deny' });
  assert.equal((await denial).errorCode, 'USER_CANCELLED');
  assert.equal(await dismissedAs(pending.requestId), 'deny');
  await runtime.host.acknowledgeSessionRead('unattended', 'explicit');
  assert.deepEqual(await sidebar('unattended'), { sessions: [{ id: 'unattended', status: 'idle' }] });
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

  await t.test('an unattended Host starts and adds saved-team members that inherit authorized Full access', async () => {
    const id = 'saved-team-with-no-confirmation-channel', instance = 'saved-team-test-instance';
    await insert(id);
    assert.equal(runtime.host.hasOrcaConfirmationChannel(id), false);
    const mcp = createHostOrcaMcp({
      orca: runtime.orca,
      savedTeams: {
        service: createOrcaSavedTeamsJsonService({
          profileDir: profile, owner: () => ({ dataOwnerId: ownerId, ownerGeneration: 1 }), canImport: false, onChange() {},
        }),
        captureAccountInput: (sessionId, sessionInstanceId) => ({
          isCurrent: () => sessionId === id && sessionInstanceId === instance,
          captureGroupAccess: async () => null,
        }),
        confirmDelete: async () => false,
      },
    });
    const run = (name, args) => fromAgent(mcp, id, name, args, instance);
    const member = { role: 'reviewer', agent: 'codex', model: model.id, provider_id: provider.id };
    const save = async options => {
      const result = await run('save_team', { name: 'Review', members: [{ ...member, ...options }] });
      assert.equal(result.ok, true, JSON.stringify(result));
      return { saved_team_id: result.saved_team.saved_team_id };
    };
    const inherited = await save({ follows_worker_permission_default: true });
    const started = await run('start_team', inherited);
    assert.equal(started.success_count, 1, JSON.stringify(started));
    assert.equal(started.worker_permission_mode, 'bypassPermissions');
    const added = await run('create_workers', inherited);
    assert.equal(added.success_count, 1, JSON.stringify(added));
    const explicit = await save({ worker_permission_mode: 'bypassPermissions' });
    const rejected = await run('create_workers', explicit);
    assert.equal(rejected.errorCode, 'USER_CANCELLED', JSON.stringify(rejected));
    assert.deepEqual(runtime.orca.pendingConfirmations(id), []);

    const workers = sql.prepare(`SELECT sessions.id, sessions.permission_mode FROM orca_workers
      JOIN sessions ON sessions.id = orca_workers.session_id WHERE orca_workers.team_id = ?`).all(started.team_id);
    assert.deepEqual(workers.map(worker => worker.permission_mode), ['bypassPermissions', 'bypassPermissions']);
    for (const worker of workers) await until(() => !runtime.input.isTurnRunning(worker.id));
    await runtime.orca.endTeam(id);
  });

  const preferenceChannel = 'maker:worker-permission-preference';
  const preferencePath = path.join(profile, 'orca-worker-creation.json');
  const resetPreference = { kind: 'reset', confirmedFullAccess: true };
  assert.deepEqual(await call(phone, preferenceChannel), {
    defaultMode: 'bypassPermissions', canSkipFullAccessConfirmation: true, followsLeadPermissionDefault: true, override: 'bypassPermissions',
  });
  const preferenceGuest = await open('guest', []);
  assert.equal((await preferenceGuest.invoke(preferenceChannel, resetPreference)).error?.code, 'ACCESS_REVOKED');
  assert.deepEqual(await call(phone, preferenceChannel, { kind: 'reset', confirmedFullAccess: false }), {
    defaultMode: 'bypassPermissions', canSkipFullAccessConfirmation: true, followsLeadPermissionDefault: true, override: null,
  });
  await assert.rejects(fs.stat(preferencePath), { code: 'ENOENT' });
  assert.equal((await fromAgent(runtime.mcp, 'unattended', 'start_team', { worker_permission_mode: 'auto' })).ok, true);
  const missingConfirmation = await phone.invoke(preferenceChannel, { kind: 'reset', confirmedFullAccess: false });
  assert.equal(missingConfirmation.ok, false);
  assert.equal(JSON.parse(await fs.readFile(preferencePath, 'utf8')), 'auto');
  await insert('full-lead', { permissionMode: 'bypassPermissions' });
  const fullStart = await fromAgent(runtime.mcp, 'full-lead', 'start_team', {});
  assert.equal(fullStart.ok, true, JSON.stringify(fullStart));
  assert.equal(fullStart.worker_permission_mode, 'bypassPermissions');
  const fullWorker = await fromAgent(runtime.mcp, 'full-lead', 'create_worker', {
    role: 'developer', label: 'full-w', agent: 'codex', model: model.id, provider_id: provider.id,
  });
  assert.equal(fullWorker.ok, true, JSON.stringify(fullWorker));
  assert.equal(sql.prepare('SELECT permission_mode FROM sessions WHERE id = ?').get(fullWorker.worker_session_id).permission_mode, 'bypassPermissions');
  assert.equal(JSON.parse(await fs.readFile(preferencePath, 'utf8')), 'auto');
  await until(() => !runtime.input.isTurnRunning(fullWorker.worker_session_id));
  assert.equal((await call(desktop, MAKER_INVOKE.SESSION_DISABLE_ORCA, 'full-lead')).ok, true);
  assert.deepEqual(await call(desktop, preferenceChannel, resetPreference), {
    defaultMode: 'bypassPermissions', canSkipFullAccessConfirmation: true, followsLeadPermissionDefault: true, override: null,
  });
  await assert.rejects(fs.stat(preferencePath), { code: 'ENOENT' });

  await t.test('Worker permission snapshots stay on the member and never overwrite the Host default on retry', async () => {
    const leadSessionId = 'snapshot-lead';
    await insert(leadSessionId);
    const team = await fromAgent(runtime.mcp, leadSessionId, 'start_team', {});
    assert.equal(team.ok, true, JSON.stringify(team));
    const member = { leadSessionId, agent: 'codex', model: model.id, providerId: provider.id, role: 'reviewer' };
    const readMode = id => sql.prepare('SELECT permission_mode FROM sessions WHERE id = ?').get(id).permission_mode;
    const followsAuto = await call(phone, MAKER_INVOKE.WORKER_CREATE, {
      ...member, label: 'follows-auto', followsWorkerPermissionDefault: true, workerPermissionMode: 'auto',
    });
    assert.equal(readMode(followsAuto.workerSessionId), 'auto');
    await assert.rejects(fs.stat(preferencePath), { code: 'ENOENT' });

    const followsFull = { ...member, label: 'follows-full', followsWorkerPermissionDefault: true, workerPermissionMode: 'bypassPermissions' };
    runtime.unavailableModels.add(model.id);
    try {
      const failed = await phone.invoke(MAKER_INVOKE.WORKER_CREATE, followsFull);
      assert.equal(failed.ok, false, JSON.stringify(failed));
      assert.match(JSON.stringify(failed), /The old route is unavailable/);
    } finally {
      runtime.unavailableModels.delete(model.id);
    }
    await assert.rejects(fs.stat(preferencePath), { code: 'ENOENT' });

    const explicitAuto = await call(phone, MAKER_INVOKE.WORKER_CREATE, {
      ...member, label: 'explicit-auto', workerPermissionMode: 'auto',
    });
    assert.equal(readMode(explicitAuto.workerSessionId), 'auto');
    assert.equal(JSON.parse(await fs.readFile(preferencePath, 'utf8')), 'auto');

    const retried = await call(phone, MAKER_INVOKE.WORKER_CREATE, followsFull);
    assert.equal(readMode(retried.workerSessionId), 'bypassPermissions');
    assert.equal(JSON.parse(await fs.readFile(preferencePath, 'utf8')), 'auto');
    assert.equal((await call(phone, preferenceChannel)).override, 'auto');
    await until(() => [followsAuto, explicitAuto, retried].every(worker => !runtime.input.isTurnRunning(worker.workerSessionId)));
    assert.equal((await call(desktop, MAKER_INVOKE.SESSION_DISABLE_ORCA, leadSessionId)).ok, true);
    await call(desktop, preferenceChannel, resetPreference);
    await assert.rejects(fs.stat(preferencePath), { code: 'ENOENT' });
  });

  await t.test('a client-mode auto preference seeds an empty Host file and the Lead then creates auto Workers', async () => {
    const [entry] = HOST_IPC_FAMILIES['maker-worker-permission'];
    const stamp = { dataOwnerId: ownerId, ownerGeneration: 3 };
    const route = createHostIpcRoute({ instanceId: 'seed-host', entries: [entry], readOwnerStamp: () => stamp, assertWritable() {},
      bindings: makerWorkerPermissionIpcBindings({ getWorkerPermissionSeed: () => runtime.orca }) });
    const sync = async snapshot => {
      const reply = await route.handle({ channel: entry.channel, caller: 'local-api:test', body: { args: [snapshot], owner: stamp },
        headers: { 'x-cindy-host-instance': 'seed-host', [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry) } });
      assert.equal(reply.body.ok, true, JSON.stringify(reply.body));
    };
    await sync({ workerPermissionMode: 'bypassPermissions', ownerStamp: stamp, selection: null, roles: null });
    await sync({ workerPermissionMode: 'auto', ownerStamp: { ...stamp, dataOwnerId: 'other-owner' }, selection: null });
    await sync({ workerPermissionMode: 'auto', ownerStamp: { ...stamp, ownerGeneration: 2 } });
    await assert.rejects(fs.stat(preferencePath), { code: 'ENOENT' });
    for (const existing of ['null\n', '"bypassPermissions"\n', '{"mode":"auto"}\n']) {
      await fs.writeFile(preferencePath, existing);
      await sync({ workerPermissionMode: 'auto', ownerStamp: stamp });
      assert.equal(await fs.readFile(preferencePath, 'utf8'), existing);
      await fs.rm(preferencePath);
    }
    await sync({ workerPermissionMode: 'auto', ownerStamp: stamp, selection: null, roles: null });
    assert.equal(await fs.readFile(preferencePath, 'utf8'), '"auto"\n');
    await insert('seed-lead');
    const started = await fromAgent(runtime.mcp, 'seed-lead', 'start_team', {});
    assert.equal(started.worker_permission_mode, 'auto', JSON.stringify(started));
    const worker = await fromAgent(runtime.mcp, 'seed-lead', 'create_worker', {
      role: 'developer', label: 'seed-w', agent: 'codex', model: model.id, provider_id: provider.id,
    });
    assert.equal(worker.ok, true, JSON.stringify(worker));
    assert.equal(sql.prepare('SELECT permission_mode FROM sessions WHERE id = ?').get(worker.worker_session_id).permission_mode, 'auto');
    await until(() => !runtime.input.isTurnRunning(worker.worker_session_id));
    assert.equal((await call(desktop, MAKER_INVOKE.SESSION_DISABLE_ORCA, 'seed-lead')).ok, true);
    await call(desktop, preferenceChannel, resetPreference);
    await assert.rejects(fs.stat(preferencePath), { code: 'ENOENT' });
  });

  await runtime.input.closeRuntime(second.workerSessionId);
  await t.test('only stages an explicit local built-in engine and model for an ACP Worker', async () => {
    const before = sql.prepare('SELECT agent_kind, model, provider_id FROM sessions WHERE id = ?').get(second.workerSessionId);
    const updateRoute = sql.prepare('UPDATE sessions SET agent_kind = ?, model = ?, provider_id = ? WHERE id = ?');
    updateRoute.run('acp', 'fixture-acp-model', 'acp-plugin:fixture:engine', second.workerSessionId);
    const previousBridge = getModelGroupStartBridge();
    let resolves = 0;
    registerModelGroupStartBridge({ resolve: async () => {
      resolves++;
      return { outcome: 'routed', route: { agentKind: 'codex', model: model.id, providerId: provider.id } };
    } });
    try {
      for (const patch of [
        { model: model.id },
        { model_group: 'local-group' },
        { agent: 'codex', model: model.id, provider_device_id: 'another-computer' },
      ]) {
        const result = await fromAgent(runtime.mcp, 'lead', 'set_worker_runtime', { worker_id: second.workerId, ...patch });
        assert.equal(result.ok, false, JSON.stringify(result));
        assert.equal(result.errorCode, 'UNSUPPORTED_CAPABILITY', JSON.stringify(result));
      }
      assert.equal(runtime.pendingRuntime(second.workerSessionId), undefined);
      assert.equal(resolves, 0);
      const staged = await fromAgent(runtime.mcp, 'lead', 'set_worker_runtime', {
        worker_id: second.workerId, agent: 'codex', model: model.id, provider_id: provider.id,
      });
      assert.equal(staged.ok, true, JSON.stringify(staged));
      assert.equal(staged.worker_id, second.workerId);
      assert.equal(staged.session_id, second.workerSessionId);
      assert.equal(staged.effective_boundary, 'next_send');
      assert.equal(staged.effective.agent, 'acp');
      assert.equal(staged.pending.profile.agent, 'codex');
    } finally {
      registerModelGroupStartBridge(previousBridge);
      updateRoute.run(before.agent_kind, before.model, before.provider_id, second.workerSessionId);
    }
  });
  const staged = await fromAgent(runtime.mcp, 'lead', 'set_worker_runtime', {
    worker_id: second.workerId, agent: 'pi', model: model.id, provider_id: provider.id,
  });
  assert.equal(staged.ok, true, JSON.stringify(staged));
  const previousBridge = getModelGroupStartBridge();
  registerModelGroupStartBridge({
    resolve: async () => ({ outcome: 'routed',
      route: { agentKind: 'codex', model: replacementModel.id, providerId: provider.id } }),
  });
  try {
    const selected = await fromAgent(runtime.mcp, 'lead', 'set_worker_runtime', {
      worker_id: second.workerId, model_group: 'local-group',
    });
    assert.equal(selected.ok, true, JSON.stringify(selected));
    assert.equal(selected.pending?.profile.agent, 'codex', JSON.stringify(selected));
  } finally {
    registerModelGroupStartBridge(previousBridge);
  }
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
  assert.deepEqual(await call(phone, preferenceChannel), { defaultMode: 'bypassPermissions', override: null, canSkipFullAccessConfirmation: true, followsLeadPermissionDefault: true });
  await assert.rejects(fs.stat(preferencePath), { code: 'ENOENT' });

  runtime.input.holdForDesktop('Fixture desktop owns the profile');
  assert.deepEqual((await call(phone, MAKER_INVOKE.WORKER_LIST, 'lead')).map(item => item.id), [second.workerId]);
  assert.equal((await call(phone, 'local-db:orca-workflows:get-by-lead', 'lead')).status, 'active');
  const heldArchive = await phone.invoke(MAKER_INVOKE.WORKER_ARCHIVE, { leadSessionId: 'lead', workerId: second.workerId });
  assert.equal(heldArchive.ok, false);
  assert.match(heldArchive.error.message, /Fixture desktop owns the profile/);
  assert.equal(sql.prepare('SELECT status FROM sessions WHERE id = ?').get(second.workerSessionId).status, 'active');
  runtime.terminal(runtime.maker.getSession('lead'), 'report verified');
  await until(() => !runtime.input.isTurnRunning('lead'));
  const heldReportId = 'report-from-held-profile';
  await saveAgentInputQueueSnapshot('lead', [{ ...saved.find(item => item.clientId === reportClientId), clientId: heldReportId }]);
  await runtime.orca.restoreReportQueues();
  assert.equal(sql.prepare('SELECT count(*) AS count FROM messages WHERE client_id = ?').get(heldReportId).count, 0);
  assert.equal(await runtime.input.releaseDesktopHold(), true);
  await runtime.orca.restoreReportQueues();
  await until(() => sql.prepare('SELECT count(*) AS count FROM messages WHERE client_id = ?').get(heldReportId).count === 1);
  runtime.terminal(runtime.maker.getSession('lead'), 'previous report settled');
  await until(() => !runtime.input.isTurnRunning('lead'));

  await t.test('a profile hold that lands while the seed publishes still leaves this Host on auto after release', async () => {
    const publishers = { link: fs.link, rename: fs.rename };
    for (const resume of ['reseed', 'release']) {
      const published = Promise.withResolvers();
      const proceed = Promise.withResolvers();
      const latches = Object.entries(publishers).map(([name, publish]) => t.mock.method(fs, name, async (from, to) => {
        await publish(from, to);
        if (to !== preferencePath) return;
        published.resolve();
        await proceed.promise;
      }));
      const seeding = runtime.orca.seedWorkerPermissionMode('auto');
      await published.promise;
      runtime.input.holdForDesktop('Fixture desktop took the profile while the seed published');
      proceed.resolve();
      await assert.rejects(seeding, { code: 'PRECONDITION_FAILED' });
      for (const latch of latches) latch.mock.restore();
      assert.equal(await runtime.input.releaseDesktopHold(), true);
      if (resume === 'reseed') assert.equal(await runtime.orca.seedWorkerPermissionMode('auto'), false);
      assert.equal(await fs.readFile(preferencePath, 'utf8'), '"auto"\n');
      const lead = `held-seed-lead-${resume}`;
      await insert(lead);
      const started = await fromAgent(runtime.mcp, lead, 'start_team', {});
      assert.equal(started.worker_permission_mode, 'auto', JSON.stringify(started));
      const worker = await fromAgent(runtime.mcp, lead, 'create_worker', {
        role: 'developer', label: `held-${resume}`, agent: 'codex', model: model.id, provider_id: provider.id,
      });
      assert.equal(worker.ok, true, JSON.stringify(worker));
      assert.equal(sql.prepare('SELECT permission_mode FROM sessions WHERE id = ?').get(worker.worker_session_id).permission_mode, 'auto');
      await until(() => !runtime.input.isTurnRunning(worker.worker_session_id));
      assert.equal((await call(desktop, MAKER_INVOKE.SESSION_DISABLE_ORCA, lead)).ok, true);
      await call(desktop, preferenceChannel, resetPreference);
      await assert.rejects(fs.stat(preferencePath), { code: 'ENOENT' });
    }
  });

  await t.test('after the desktop leaves, Worker creation waits for the reloaded permission and refuses when it cannot be read', async () => {
    let desktops = [];
    let reconciling = false;
    let releasedCallbacks = 0;
    const reconcile = Promise.withResolvers();
    const monitor = createHostProfileCoexistenceMonitor({
      scan: async () => desktops, registryDir: 'unused', watch: () => ({ close() {} }),
      message: 'Fixture desktop owns the profile', isCurrent: () => true, log: { warn() {} },
      input: createHostProfileHoldInput({
        queue: { isHeldForDesktop: () => runtime.input.isHeldForDesktop(), releaseDesktopHold: () => runtime.input.releaseDesktopHold() },
        hold: message => runtime.input.holdForDesktop(message),
        holds: { notify() {} },
        afterHold() {},
        mayRelease: async () => true,
      }),
      async reconcileWorktreesAfterRelease() {
        reconciling = true;
        await reconcile.promise;
      },
      getPlugins: () => null,
      refreshPlugins: () => undefined,
      setState() {},
      onInputReleased: () => { releasedCallbacks++; },
    });
    t.after(() => monitor.stop());
    const teamLead = 'stale-permission-team-lead';
    await insert(teamLead);
    assert.equal((await fromAgent(runtime.mcp, teamLead, 'start_team', {})).worker_permission_mode, 'bypassPermissions');
    await until(() => !runtime.input.isTurnRunning(teamLead));
    const workerModes = () => sql.prepare(`SELECT s.permission_mode AS mode FROM orca_workers w JOIN orca_teams t ON t.id = w.team_id
      JOIN sessions s ON s.id = w.session_id WHERE t.lead_session_id LIKE 'stale-permission-%'`).all().map(row => row.mode).sort();
    assert.deepEqual(workerModes(), []);

    const publishers = { link: fs.link, rename: fs.rename };
    const published = Promise.withResolvers();
    const proceed = Promise.withResolvers();
    const publishLatches = Object.entries(publishers).map(([name, publish]) => t.mock.method(fs, name, async (from, to) => {
      await publish(from, to);
      if (to !== preferencePath) return;
      published.resolve();
      await proceed.promise;
    }));
    const seeding = runtime.orca.seedWorkerPermissionMode('auto');
    await published.promise;
    desktops = [4242];
    await monitor.scanNow();
    assert.equal(runtime.input.isHeldForDesktop(), true);
    proceed.resolve();
    await assert.rejects(seeding, { code: 'PRECONDITION_FAILED' });
    for (const latch of publishLatches) latch.mock.restore();
    assert.equal(await fs.readFile(preferencePath, 'utf8'), '"auto"\n');

    const open = fs.open;
    let reload = null;
    const readLatch = t.mock.method(fs, 'open', async (file, ...rest) => {
      if (file === preferencePath && reload) {
        reload.reached.resolve();
        await reload.gate.promise;
      }
      return open(file, ...rest);
    });
    const attempt = async round => {
      reload = { reached: Promise.withResolvers(), gate: Promise.withResolvers() };
      const lead = `stale-permission-new-lead-${round}`;
      const enableLead = `stale-permission-enable-lead-${round}`;
      await insert(lead);
      await insert(enableLead);
      const settled = [];
      const requests = [
        fromAgent(runtime.mcp, teamLead, 'create_worker', {
          role: 'developer', label: `stale-${round}`, agent: 'codex', model: model.id, provider_id: provider.id,
        }),
        fromAgent(runtime.mcp, lead, 'start_team', {}),
        desktop.invoke(MAKER_INVOKE.SESSION_ENABLE_ORCA, enableLead, {
          workerAgent: 'codex', model: model.id, providerId: provider.id, label: `enabled-${round}`,
        }),
      ].map(request => request.finally(() => settled.push(request)));
      await Promise.race([reload.reached.promise, Promise.allSettled(requests)]);
      for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(workerModes(), [], 'no Worker is created from the stale permission');
      assert.equal(settled.length, 0, 'Worker creation and start_team wait while the permission reloads');
      return { leads: [lead, enableLead], requests, gate: reload.gate };
    };

    desktops = [];
    await until(async () => {
      await monitor.scanNow();
      return !runtime.input.isHeldForDesktop() && reconciling;
    });
    assert.equal(releasedCallbacks, 0);

    const failed = await attempt('failed');
    failed.gate.reject(Object.assign(new Error('synthetic unreadable preference'), { code: 'EACCES' }));
    for (const refused of await Promise.all(failed.requests)) {
      assert.notEqual(refused.ok, true, JSON.stringify(refused));
      assert.match(JSON.stringify(refused), /synthetic unreadable preference/);
    }
    assert.deepEqual(workerModes(), []);

    const loaded = await attempt('loaded');
    assert.deepEqual(workerModes(), []);
    const [worker, started, enabled] = await Promise.all([
      ...loaded.requests,
      assertTeamStartCancelledDuringPermissionReload(runtime.orca, failed.leads[0], loaded.gate.resolve),
    ]);
    assert.equal(worker.ok, true, JSON.stringify(worker));
    assert.equal(started.worker_permission_mode, 'auto', JSON.stringify(started));
    assert.equal(enabled.ok, true, JSON.stringify(enabled));
    assert.deepEqual(workerModes(), ['auto', 'auto']);
    assert.equal(releasedCallbacks, 0);
    readLatch.mock.restore();
    reconcile.resolve();
    await until(() => releasedCallbacks === 1);

    await until(() => !runtime.input.isTurnRunning(worker.worker_session_id) && !runtime.input.isTurnRunning(enabled.result.workerSessionId));
    for (const lead of [teamLead, ...failed.leads, ...loaded.leads]) await call(desktop, MAKER_INVOKE.SESSION_DISABLE_ORCA, lead);
    await call(desktop, preferenceChannel, resetPreference);
    await assert.rejects(fs.stat(preferencePath), { code: 'ENOENT' });
  });

  const verifyHeldStartupPermission = async lead => {
    await insert(lead);
    const started = await fromAgent(runtime.mcp, lead, 'start_team', {});
    assert.equal(started.worker_permission_mode, 'auto', JSON.stringify(started));
    await until(() => !runtime.input.isTurnRunning(lead));
    assert.equal((await call(desktop, MAKER_INVOKE.SESSION_DISABLE_ORCA, lead)).ok, true);
    await call(desktop, preferenceChannel, resetPreference);
    await assert.rejects(fs.stat(preferencePath), { code: 'ENOENT' });
  };
  await t.test('a Host that starts while the desktop holds the profile reloads the Worker permission after release', async () => {
    await assert.rejects(fs.stat(preferencePath), { code: 'ENOENT' });
    runtime.input.holdForDesktop('Fixture desktop owned the profile when the Host started');
    await runtime.orca.initialize();
    await fs.writeFile(preferencePath, '"auto"\n');
    assert.equal(await runtime.input.releaseDesktopHold(), true);
    await verifyHeldStartupPermission('started-under-hold-lead');
  });

  await t.test('a Worker permission read started during the desktop hold is not authorized by a concurrent release', async t => {
    runtime.input.holdForDesktop('Fixture desktop owned the profile when the Host started');
    await initializeOrcaAcrossDesktopRelease(t, preferencePath, runtime.orca.initialize, runtime.input.releaseDesktopHold);
    await verifyHeldStartupPermission('started-across-hold-release-lead');
  });

  const tablet = await open('tablet', ['session:lead']);
  const desktopWorker = { sessionId: null, input: null, openCount: 0, enqueueCount: 0, inTurn: false, released: false, runtimeClosed: false };
  let completeCatalogNotifications = false;
  const stopExecutionPeer = desktop.client.onFrame(frame => {
    if (frame.kind === 'link-open') {
      desktop.client.sendLinkAccept(frame.src, frame.id, { appVersion: 'test', allowlistHash: '' });
      return;
    }
    if (frame.kind !== 'invoke') return;
    const { channel, args } = frame.payload;
    let result;
    try {
      switch (channel) {
        case ORCA_REMOTE_WORKER_CAPS_CHANNEL:
          result = { version: 1, workerBridge: true, modelGroup: true, pluginEngines: true }; break;
        case ORCA_REMOTE_WORKER_MODELS_CHANNEL:
          result = { agentDeviceId: null, modelCatalogInvalidations: true,
            ...(completeCatalogNotifications ? { backgroundCatalogInvalidations: true } : {}),
            codex: [{ id: model.id, label: model.name,
            providers: [{ id: provider.id, name: provider.name }] }] }; break;
        case ORCA_REMOTE_WORKER_OPEN_CHANNEL:
          desktopWorker.sessionId = args[0].sessionId;
          desktopWorker.openCount++;
          result = { sessionId: desktopWorker.sessionId, workingDir: profile, model: model.id,
            agentKind: 'codex', providerId: provider.id, effort: 'medium', fastMode: false }; break;
        case 'local-db:sessions:get':
          result = { status: 'active', workingDir: profile, model: model.id, agentKind: 'codex',
            providerId: provider.id, permissionMode: 'auto', orcaRemoteLead: { leadSessionId: 'lead' } }; break;
        case DL_HISTORY_MESSAGES_CHANNEL:
          result = { items: desktopWorker.input ? [
            ...(!desktopWorker.inTurn ? [{ id: 'desktop-worker-reply', role: 'assistant', content: 'desktop Worker completed' }] : []),
            { id: 'desktop-worker-input', role: 'user', clientId: desktopWorker.input.clientId, content: desktopWorker.input.text },
          ] : [] }; break;
        case 'maker:input:enqueue':
          desktopWorker.input = args[1]; desktopWorker.enqueueCount++; desktopWorker.inTurn = true;
          result = { accepted: true }; break;
        case 'maker:input:get-projection':
          result = { deliveryReceipts: desktopWorker.input ? [{ clientId: desktopWorker.input.clientId, state: 'accepted' }] : [],
            dispatchedInput: desktopWorker.input ? { clientId: desktopWorker.input.clientId, agentKind: 'codex' } : null,
            pendingQueue: [], turnInProgress: desktopWorker.inTurn }; break;
        case 'local-db:messages:around-client-id':
          result = desktopWorker.input ? [{ clientId: desktopWorker.input.clientId, role: 'user', agentKind: 'codex' }] : []; break;
        case 'maker:list-active':
          result = { sessions: desktopWorker.inTurn ? [{ sessionId: desktopWorker.sessionId, isTurnRunning: true }] : [] }; break;
        case ORCA_REMOTE_WORKER_RELEASE_CHANNEL:
          desktopWorker.released = true; result = { released: true }; break;
        case ORCA_REMOTE_WORKER_ARCHIVE_CHANNEL:
          desktopWorker.runtimeClosed = true; result = { runtimeClosed: true }; break;
        case 'maker:abort-session': result = { ok: true }; break;
        default: throw new Error(`Unexpected execution channel ${channel}`);
      }
      desktop.client.sendInvokeResult(frame.src, frame.id, { ok: true, result });
    } catch (error) {
      desktop.client.sendInvokeResult(frame.src, frame.id, { ok: false,
        error: { code: 'IPC_ERROR', message: error.message } });
    }
  });
  try {
    await t.test('a cloud Lead reviews the exact route observed over Device Link', async () => {
      const id = 'approval-lead';
      const intent = 'Create one testing Worker on the specified computer with its own model.';
      const inputId = 'approval-input';
      await insert(id);
      assert.equal((await fromAgent(runtime.mcp, id, 'start_team', { worker_permission_mode: 'auto' })).ok, true);
      const sent = Promise.withResolvers();
      const offSent = runtime.maker.onSent(taskId => { if (taskId === id) sent.resolve(); });
      try {
        await call(phone, MAKER_INVOKE.INPUT_ENQUEUE, id, { clientId: inputId, text: intent });
        await sent.promise;
        assert.equal(runtime.input.acceptedInputProvenance(id)?.clientId, inputId);
        const directory = await fromAgent(runtime.mcp, id, 'get_workspace_info', {});
        assert.ok(directory.execution_devices.some(device => device.device_id === 'desktop' && device.supported));
        const readCatalog = () => fromAgent(runtime.mcp, id, 'list_available_models', {
          execution_device_id: 'desktop', agent_device_id: 'local', agent: 'codex',
        });
        const prepare = () => runtime.prepareReview({ sessionId: id, agentKind: 'pi', userIntent: intent,
          workspaceRoots: [profile], action: toolAutoReviewAction('mcp__cindy_orca__create_worker', {
            execution_device_id: 'desktop', agent_device_id: 'local', agent: 'codex',
            model: model.id, provider_id: provider.id, role: 'tester', label: 'verify',
          }),
        });
        assert.equal((await readCatalog()).codex[0].providers[0].provider_id, provider.id);
        const beforeOrdinary = server.invokes.length;
        assert.equal((await prepare()).verifiedOrcaWorkerRoute, undefined);
        assert.equal(server.invokes.length, beforeOrdinary);

        completeCatalogNotifications = true;
        const catalog = await readCatalog();
        assert.equal(catalog.codex[0].providers[0].provider_id, provider.id);
        assert.equal(Object.hasOwn(catalog, 'backgroundCatalogInvalidations'), false);
        const invokes = server.invokes.length;
        const prepared = await prepare();
        assert.equal(prepared.verifiedOrcaWorkerRoute?.executionDeviceConfirmed, true);
        assert.equal(prepared.verifiedOrcaWorkerRoute?.modelSourceConfirmed, true);
        assert.equal(server.invokes.length, invokes);
      } finally {
        offSent();
        const lead = runtime.maker.getSession(id);
        if (lead?.isTurnRunning()) runtime.terminal(lead, 'verified the approval input');
      }
    });
    assert.ok((await call(phone, ORCA_EXECUTION_DEVICES_CHANNEL)).devices.some(item => item.deviceId === 'desktop' && item.supported));
    await t.test('the native window directory rechecks the execution target before HTTP delivery', async () => {
      const entry = HOST_IPC_FAMILIES['orca-members'].find(item => item.channel === ORCA_EXECUTION_DEVICES_CHANNEL);
      const owner = { dataOwnerId: ownerId, ownerGeneration: 1 };
      let allowed = true;
      const bindings = orcaMembersAssembly.bind({
        memberOrca: () => runtime.orca,
        memberCatalogAccess: () => peer => () => peer === 'desktop' && allowed,
        localDbAdmission: { readOwnerStamp: () => owner, isOwnerBoundaryPending: () => false },
      });
      const route = createHostIpcRoute({ entries: [entry], instanceId: 'test-host', readOwnerStamp: () => owner,
        bindings: { [entry.channel]: bindings[entry.channel] } });
      const reply = await route.handle({ channel: entry.channel, caller: 'local-api:test', trustedNativeClient: true,
        body: { args: [], owner }, headers: { 'x-cindy-host-instance': 'test-host', [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry) } });
      assert.equal(reply.body.ok, true, JSON.stringify(reply.body));
      assert.deepEqual(reply.body.result.devices.map(device => device.deviceId), ['desktop']);
      const deliver = await reply.prepareReply();
      allowed = false;
      assert.equal(deliver().status, 409);
    });
    const createOptions = {
      leadSessionId: 'lead', executionDeviceId: 'desktop', agent: 'codex', model: model.id,
      providerId: provider.id, role: 'tester',
    };
    const created = await call(tablet, MAKER_INVOKE.WORKER_CREATE, { ...createOptions, label: 'remote-desktop' });
    assert.equal(sql.prepare('SELECT execution_device_id FROM orca_workers WHERE id = ?').get(created.workerId).execution_device_id, 'desktop');
    assert.equal(runtime.maker.getSession(created.workerSessionId), null);
    assert.equal(sql.prepare('SELECT count(*) AS count FROM orca_workers WHERE id = ?').get(created.workerId).count, 1);
    const remoteRuntime = await fromAgent(runtime.mcp, 'lead', 'set_worker_runtime', {
      worker_id: created.workerId, model: replacementModel.id,
    });
    assert.equal(remoteRuntime.errorCode, 'REMOTE_WORKER_NOT_SUPPORTED');
    const forged = await phone.invoke(ORCA_REMOTE_WORKER_BRIDGE_CHANNEL, {
      sessionId: desktopWorker.sessionId, leadSessionId: 'lead', tool: 'lead_status',
      controllerDeviceId: 'desktop', args: { worker_id: created.workerId },
    });
    assert.equal(forged.ok, false);
    const status = await call(desktop, ORCA_REMOTE_WORKER_BRIDGE_CHANNEL, {
      sessionId: desktopWorker.sessionId, leadSessionId: 'lead', tool: 'lead_status', args: { worker_id: created.workerId },
    });
    assert.equal(status.isError, false, JSON.stringify(status));
    const assignment = await call(tablet, MAKER_INVOKE.WORKER_DISPATCH_UI_ASSIGNMENT,
      'lead', created.workerSessionId, 'verify cloud Lead dispatch', Date.now(), false);
    assert.equal(assignment.ok, true, JSON.stringify(assignment));
    assert.match(desktopWorker.input.text, /verify cloud Lead dispatch/);
    await runtime.orca.remoteWorkers.runtime.pollNow();
    const active = await fromAgent(runtime.mcp, 'lead', 'worker_status', { worker_id: created.workerId });
    assert.equal(active.session_status, 'running');
    runtime.input.orcaCoordinator().resume('lead');
    const reportSent = Promise.withResolvers();
    const stopReportListener = runtime.maker.onSent(id => {
      if (id !== 'lead') return;
      const last = runtime.maker.getSession(id)?.sent.at(-1);
      if (typeof last === 'string' && last.includes('desktop Worker completed')) reportSent.resolve(true);
    });
    try {
      await t.test('a controller revoked before send cannot create or dispatch to a desktop Worker', async t => {
        const waiting = new Map([
          [ORCA_REMOTE_WORKER_OPEN_CHANNEL, Promise.withResolvers()],
          [MAKER_INVOKE.INPUT_ENQUEUE, Promise.withResolvers()],
        ]);
        const release = Promise.withResolvers();
        const invoke = DeviceLinkClient.prototype.invoke;
        t.mock.method(DeviceLinkClient.prototype, 'invoke', function (peer, payload, ...options) {
          const barrier = peer === 'desktop' ? waiting.get(payload.channel) : undefined;
          if (!barrier) return invoke.call(this, peer, payload, ...options);
          const send = release.promise.then(() => invoke.call(this, peer, payload, ...options));
          barrier.resolve({ send });
          return send;
        });
        const before = { open: desktopWorker.openCount, enqueue: desktopWorker.enqueueCount };
        const requests = [
          [ORCA_REMOTE_WORKER_OPEN_CHANNEL, tablet.invoke(MAKER_INVOKE.WORKER_CREATE, {
            ...createOptions, label: 'revoked-create',
          })],
          [MAKER_INVOKE.INPUT_ENQUEUE, tablet.invoke(MAKER_INVOKE.WORKER_DISPATCH_UI_ASSIGNMENT,
            'lead', created.workerSessionId, 'revoked controller dispatch', Date.now(), false)],
        ];
        const settled = Promise.allSettled(requests.map(([, reply]) => reply));
        try {
          const writes = await Promise.all(requests.map(([channel, reply]) => Promise.race([
            waiting.get(channel).promise,
            reply.then(result => assert.fail(`${channel} replied before reaching outbound transport: ${JSON.stringify(result)}`)),
          ])));
          await runtime.host.revoke('tablet');
          release.resolve();
          const results = await Promise.allSettled(writes.map(({ send }) => send));
          assert.deepEqual({ open: desktopWorker.openCount - before.open, enqueue: desktopWorker.enqueueCount - before.enqueue },
            { open: 0, enqueue: 0 });
          for (const result of results) {
            assert.equal(result.status, 'rejected');
            assert.equal(result.reason.message, 'TASK_ACTION_AUTHORIZATION_EXPIRED');
          }
        } finally {
          release.resolve();
          await settled;
        }
      });
      assert.equal(runtime.host.canAuthorize('tablet'), false);
      assert.equal(runtime.host.canAuthorize('desktop'), true);
      desktopWorker.inTurn = false;
      // real-wait: await the report event from a real timer carrying Node's AsyncLocalStorage.
      assert.equal(await Promise.race([reportSent.promise, delay(6000, false, { ref: false })]), true,
        'the Lead receives the report after the dispatching controller is revoked');
    } finally { stopReportListener(); }
    await until(() => !runtime.orca.remoteWorkers.runtime.hasPendingReport(created.workerSessionId));
    await runtime.orca.remoteWorkers.runtime.pollNow();
    assert.equal(desktopWorker.enqueueCount, 1);
    assert.equal(sql.prepare("SELECT count(*) AS count FROM messages WHERE session_id = 'lead' AND instr(content, 'desktop Worker completed') > 0").get().count, 1);
    const workspace = await fromAgent(runtime.mcp, 'lead', 'get_workspace_info', {});
    assert.ok(workspace.execution_devices?.some(item => item.device_id === 'desktop' && item.supported));
    const worker = workspace.workers.find(item => item.worker_id === created.workerId);
    assert.deepEqual(worker.execution_device, { device_id: 'desktop', device_name: 'desktop', reachable: true });
    assert.equal(worker.working_dir, profile);
    const diagnostics = await fromAgent(runtime.mcp, 'lead', 'worker_status', { worker_id: created.workerId });
    assert.equal(diagnostics.session_status, 'idle');
    assert.equal(diagnostics.restored_from_storage, false);
    const reply = await fromAgent(runtime.mcp, 'lead', 'read_worker', { worker_id: created.workerId });
    assert.equal(reply.result, 'desktop Worker completed');
    await call(phone, MAKER_INVOKE.WORKER_ARCHIVE, { leadSessionId: 'lead', workerId: created.workerId });
    assert.equal(desktopWorker.runtimeClosed, true);
    assert.equal(sql.prepare('SELECT status FROM sessions WHERE id = ?').get(created.workerSessionId).status, 'archived');
  } finally { stopExecutionPeer(); }

  await t.test('direct Worker disconnect auto-resume, stream EOF recovery, and L3 settlement after runtime close', async t => {
    if (runtime.input.isTurnRunning('lead')) {
      runtime.terminal(runtime.maker.getSession('lead'), 'prior remote report acked');
      await until(() => !runtime.input.isTurnRunning('lead'));
    }
    const recovered = await call(phone, MAKER_INVOKE.WORKER_CREATE, {
      leadSessionId: 'lead', agent: 'codex', model: model.id, providerId: provider.id,
      role: 'recovery-tester', label: 'recovery-worker',
    });
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    const workerId = recovered.workerId;
    const workerSessionId = recovered.workerSessionId;
    await until(() => !runtime.input.isTurnRunning(workerSessionId));
    const initialLeadSends = runtime.maker.getSession('lead')?.sent.length ?? 0;

    const firstSend = await fromAgent(runtime.mcp, 'lead', 'send_to_worker', {
      target_session_id: workerSessionId, message: 'direct network recovery task',
    });
    assert.equal(firstSend.ok, true, JSON.stringify(firstSend));
    const workerSession = runtime.maker.getSession(workerSessionId);
    const beforeRetryCount = workerSession.sent.length;
    const settleUntil = async (check, what) => {
      const deadline = performance.now() + 10_000;
      while (!check()) {
        if (performance.now() > deadline) assert.fail(`Timed out waiting for ${what}`);
        await new Promise(resolve => setImmediate(resolve));
      }
    };
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      workerSession.emit({ type: 'text', source: workerSession.agentKind, data: { text: 'working on it' } });
      workerSession.emit({
        type: 'error', source: workerSession.agentKind,
        data: { message: 'HTTP 502 Bad Gateway', errorStatus: 502, isTerminal: true },
        sessionInstanceId: workerSession.instanceId, sessionTurnGeneration: workerSession.getTurnGeneration(),
      });
      assert.equal(runtime.input.orcaCoordinator().isAutoResumePending(workerSessionId), true);
      assert.equal(sql.prepare('SELECT status FROM orca_workers WHERE id = ?').get(workerId).status, 'running');
      await settleUntil(() => !runtime.input.isTurnRunning(workerSessionId), '502 turn to settle before auto-resume tick');
      t.mock.timers.tick(25_000);
      await settleUntil(() => workerSession.sent.length > beforeRetryCount, '502 auto-resume continuation');
      assert.equal(workerSession.sent.length, beforeRetryCount + 1);
      runtime.terminal(workerSession, 'recovered after 502');
      await settleUntil(() => (runtime.maker.getSession('lead')?.sent.length ?? 0) > initialLeadSends, 'lead 502 recovery report');
      assert.equal(sql.prepare('SELECT status FROM orca_workers WHERE id = ?').get(workerId).status, 'done');
      assert.match(String(runtime.maker.getSession('lead')?.sent.at(-1)), /recovered after 502/);
      runtime.terminal(runtime.maker.getSession('lead'), 'acked 502 recovery');
      await settleUntil(() => !runtime.input.isTurnRunning('lead'), 'lead ack after 502 recovery');

      const leadSendsBeforeEof = runtime.maker.getSession('lead')?.sent.length ?? 0;
      const eofSend = await fromAgent(runtime.mcp, 'lead', 'send_to_worker', {
        target_session_id: workerSessionId, message: 'direct stream eof task',
      });
      assert.equal(eofSend.ok, true, JSON.stringify(eofSend));
      const crashingSession = runtime.maker.getSession(workerSessionId);
      crashingSession.emit({
        type: 'error', source: crashingSession.agentKind,
        data: {
          message: 'Session event loop stopped unexpectedly without a terminal event',
          reason: 'session_event_loop_crashed',
          isTerminal: true,
        },
        sessionInstanceId: crashingSession.instanceId, sessionTurnGeneration: crashingSession.getTurnGeneration(),
      });
      crashingSession.emitStatus('closed');
      assert.equal(runtime.input.orcaCoordinator().isAutoResumePending(workerSessionId), true);
      assert.equal(sql.prepare('SELECT status FROM orca_workers WHERE id = ?').get(workerId).status, 'running');
      await settleUntil(() => !runtime.input.isTurnRunning(workerSessionId), 'eof turn to settle before auto-resume tick');
      t.mock.timers.tick(25_000);
      await settleUntil(
        () => (runtime.maker.getSession(workerSessionId)?.sent.length ?? 0) > 0,
        'rebuilt session to accept stream eof continuation',
      );
      const rebuiltSession = runtime.maker.getSession(workerSessionId);
      assert.ok(rebuiltSession && rebuiltSession !== crashingSession);
      assert.equal(rebuiltSession.sent.length, 1);
      runtime.terminal(rebuiltSession, 'recovered after stream eof');
      await settleUntil(() => (runtime.maker.getSession('lead')?.sent.length ?? 0) > leadSendsBeforeEof, 'lead eof recovery report');
      assert.equal(sql.prepare('SELECT status FROM orca_workers WHERE id = ?').get(workerId).status, 'done');
      assert.match(String(runtime.maker.getSession('lead')?.sent.at(-1)), /recovered after stream eof/);
      runtime.terminal(runtime.maker.getSession('lead'), 'acked eof recovery');
      await settleUntil(() => !runtime.input.isTurnRunning('lead'), 'lead ack after eof recovery');

      const crashSession = session => {
        const turnAttemptToken = session.sendOptions.at(-1)?.turnAttemptToken;
        session.emit({
          type: 'error', source: session.agentKind,
          ...(typeof turnAttemptToken === 'number' ? { turnAttemptToken } : {}),
          data: {
            message: 'Session event loop stopped unexpectedly without a terminal event',
            reason: 'session_event_loop_crashed',
            isTerminal: true,
          },
          sessionInstanceId: session.instanceId, sessionTurnGeneration: session.getTurnGeneration(),
        });
        session.emitStatus('closed');
      };

      const leadSendsBeforeRollback = runtime.maker.getSession('lead')?.sent.length ?? 0;
      const rollbackSend = await fromAgent(runtime.mcp, 'lead', 'send_to_worker', {
        target_session_id: workerSessionId, message: 'direct eof rebuilt send failure task',
      });
      assert.equal(rollbackSend.ok, true, JSON.stringify(rollbackSend));
      const crashingBeforeRollback = runtime.maker.getSession(workerSessionId);
      assert.ok(crashingBeforeRollback);
      crashSession(crashingBeforeRollback);
      assert.equal(runtime.input.orcaCoordinator().isAutoResumePending(workerSessionId), true);
      assert.equal(sql.prepare('SELECT status FROM orca_workers WHERE id = ?').get(workerId).status, 'running');
      await settleUntil(() => !runtime.input.isTurnRunning(workerSessionId), 'rollback eof turn to settle before auto-resume tick');
      const originalCreateSession = runtime.maker.createSession;
      let replacementSession = null;
      runtime.maker.createSession = async opts => {
        const created = await originalCreateSession(opts);
        if (opts.id === workerSessionId && !replacementSession) {
          replacementSession = created;
          created.send = async () => {
            throw new Error('replacement runtime send rejected before vendor dispatch');
          };
        }
        return created;
      };
      try {
        t.mock.timers.tick(25_000);
        await settleUntil(() => replacementSession !== null, 'replacement session to bootstrap');
        assert.ok(replacementSession && replacementSession !== crashingBeforeRollback);
        assert.equal(runtime.maker.getSession(workerSessionId), replacementSession);
        await settleUntil(
          () => sql.prepare('SELECT status FROM orca_workers WHERE id = ?').get(workerId).status === 'error',
          'worker status to become error after rebuilt-runtime rollback',
        );
        await settleUntil(
          () => (runtime.maker.getSession('lead')?.sent.length ?? 0) > leadSendsBeforeRollback,
          'lead failure report after rebuilt-runtime rollback',
        );
      } finally {
        runtime.maker.createSession = originalCreateSession;
      }
      runtime.terminal(runtime.maker.getSession('lead'), 'acked rollback error');
      await settleUntil(() => !runtime.input.isTurnRunning('lead'), 'lead ack after rollback error');
      replacementSession.emitStatus('closed');

      const leadSendsBeforeL3 = runtime.maker.getSession('lead')?.sent.length ?? 0;
      const l3Send = await fromAgent(runtime.mcp, 'lead', 'send_to_worker', {
        target_session_id: workerSessionId, message: 'direct eof exhaustion task',
      });
      assert.equal(l3Send.ok, true, JSON.stringify(l3Send));
      await settleUntil(
        () => (runtime.maker.getSession(workerSessionId)?.sent.length ?? 0) > 0
          && sql.prepare('SELECT status FROM orca_workers WHERE id = ?').get(workerId).status === 'running',
        'l3 worker turn to start on clean runtime',
      );
      crashSession(runtime.maker.getSession(workerSessionId));
      await settleUntil(() => !runtime.input.isTurnRunning(workerSessionId), 'l3 initial eof turn to settle');
      for (let attempt = 0; attempt < 10 && runtime.input.orcaCoordinator().isAutoResumePending(workerSessionId); attempt += 1) {
        t.mock.timers.tick(25_000);
        await settleUntil(
          () => (runtime.maker.getSession(workerSessionId)?.sent.length ?? 0) > 0,
          `l3 retry session attempt ${attempt + 1} to accept continuation`,
        );
        const retrySession = runtime.maker.getSession(workerSessionId);
        if (!retrySession) break;
        crashSession(retrySession);
        await settleUntil(() => !runtime.input.isTurnRunning(workerSessionId), `l3 retry attempt ${attempt + 1} to settle`);
      }
      assert.equal(runtime.input.orcaCoordinator().isAutoResumePending(workerSessionId), false);
      await settleUntil(
        () => sql.prepare('SELECT status FROM orca_workers WHERE id = ?').get(workerId).status === 'error',
        'worker status to become error after L3 exhaustion',
      );
      await settleUntil(
        () => (runtime.maker.getSession('lead')?.sent.length ?? 0) > leadSendsBeforeL3,
        'lead failure report after L3 exhaustion',
      );
      runtime.terminal(runtime.maker.getSession('lead'), 'acked l3 error');
      await settleUntil(() => !runtime.input.isTurnRunning('lead'), 'lead ack after l3 error');
    } finally {
      t.mock.timers.reset();
    }
    await call(phone, MAKER_INVOKE.WORKER_ARCHIVE, { leadSessionId: 'lead', workerId });
  });

  await t.test('propagates hiddenAt and dialogue workspaceKind from a hidden dialogue Lead to subdirectory Workers', async () => {
    const hiddenLeadId = 'hidden-dialogue-lead';
    const leadDir = path.join(profile, 'hidden-dialogue-workspace');
    const runDir = path.join(leadDir, 'eval-runs', 'run-uuid-1');
    await fs.mkdir(runDir, { recursive: true });
    await insert(hiddenLeadId, { workingDir: leadDir, workspaceKind: 'dialogue', hiddenAt: Date.now() });
    assert.equal((await fromAgent(runtime.mcp, hiddenLeadId, 'start_team', { worker_permission_mode: 'auto' })).ok, true);
    const created = await fromAgent(runtime.mcp, hiddenLeadId, 'create_worker', {
      agent: 'codex', model: model.id, provider_id: provider.id, role: 'developer', label: 'eval-run-1', working_dir: runDir,
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    const workerRow = sql.prepare('SELECT hidden_at, workspace_kind, working_dir FROM sessions WHERE id = ?').get(created.worker_session_id);
    assert.equal(typeof workerRow.hidden_at, 'number');
    assert.equal(workerRow.workspace_kind, 'dialogue');
    assert.equal(workerRow.working_dir, await fs.realpath(runDir));
  });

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
    runtime.input.beginStop();
    commitVolatileAppSession('cloud', 'fixture-next-owner', true);
    drained = runtime.orca.close();
  } finally {
    finishBootstrap.resolve();
  }
  assert.equal((await creation).ok, false);
  await drained;
  assert.equal(sql.prepare('SELECT status FROM sessions WHERE id = ?').get(interruptedId).status, 'active');
  assert.equal(sql.prepare('SELECT count(*) AS count FROM orca_workers WHERE session_id = ?').get(interruptedId).count, 0);
  assert.equal(JSON.parse(await fs.readFile(path.join(profile, 'orca-worker-creation.json'), 'utf8')), 'auto');
});

test('Worker storage uses the original operation lease at startup, upsert and role writes', async t => {
  for (const stage of ['prepare', 'storage.get', 'startup team lookup', 'authorized startup', 'getTeamById', 'after upsert', 'authorized store']) {
    await t.test(stage, async t => {
      const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-lease-'));
      configureAppDataDir(profile);
      configureUserDataDir(profile);
      commitVolatileAppSession('cloud', ownerId, true);
      let revoked = false;
      let armed = false;
      let starts = 0;
      let closes = 0;
      const check = () => { if (revoked) throw new Error('Worker operation lease expired'); };
      const sql = new Database(':memory:', { verbose(query) {
        if (!armed) return;
        if ((stage === 'storage.get' && starts && /from "sessions"/i.test(query)) ||
            ((stage === 'getTeamById' || (stage === 'startup team lookup' && starts)) && /from "orca_teams" where "orca_teams"\."id"/i.test(query)) ||
            (stage === 'after upsert' && /insert into orca_workers/i.test(query))) {
          armed = false;
          queueMicrotask(() => { revoked = true; });
        }
      } });
      const db = orcaDatabase(sql);
      setCurrentDbClient(db, ownerId);
      t.after(async () => {
        clearCurrentDbClient(db);
        sql.close();
        commitVolatileAppSession('signed-out', null, true);
        await fs.rm(profile, { recursive: true, force: true });
      });
      const storage = new OwnerSessionStorage({ db: () => db });
      const seed = id => storage.create({ id, title: id, workDir: profile, workspaceKind: 'project',
        agentKind: 'codex', model: model.id, providerId: provider.id, permissionMode: 'auto' });
      await seed('lead');
      await db.drizzle.insert(orcaTeams).values({ id: 'team', leadSessionId: 'lead', status: 'active',
        createdAt: 1, updatedAt: 1 });
      const directStore = ['getTeamById', 'after upsert', 'authorized store'].includes(stage);
      if (directStore) await seed('worker');
      sql.exec(`CREATE TABLE writes(kind TEXT);
        CREATE TRIGGER new_session AFTER INSERT ON sessions BEGIN INSERT INTO writes VALUES ('session'); END;
        CREATE TRIGGER new_worker AFTER INSERT ON orca_workers BEGIN INSERT INTO writes VALUES ('worker'); END;
        CREATE TRIGGER worker_role AFTER UPDATE OF orca_role ON sessions WHEN NEW.orca_role IS 'worker'
          AND OLD.orca_role IS NOT 'worker' BEGIN INSERT INTO writes VALUES ('role'); END;`);
      armed = true;
      if (directStore) {
        const write = addOrUpdateWorker({ id: 'w', teamId: 'team', sessionId: 'worker', label: 'worker' }, check);
        if (stage === 'authorized store') await write;
        else await assert.rejects(write, /operation lease expired/);
      } else {
        const maker = new Maker({
          agents: { codex: { capabilities: { availableModels: [model] }, async startSession() {
            starts++;
            const stopped = Promise.withResolvers();
            return { id: '<pending>', setInteractionResolver() {}, async *events() { await stopped.promise; },
              async close() { closes++; stopped.resolve(); } };
          } } },
          storage, logger: { child() { return this; }, debug() {}, info() {}, warn() {}, error() {} },
          lifecycleHooks: { async prepareStartOptions() {
            if (stage === 'prepare') await Promise.resolve().then(() => { revoked = true; });
          } },
        });
        const orca = createHostOrca({
          profileDir: profile, ownerDir: profile, current: () => true, getMaker: () => maker,
          input: { profileHoldGeneration: () => 0, assertOrcaDispatchAllowed() {}, isHeldForDesktop: () => false,
            profileRouteStartupSignal: () => undefined, startPorts: () => ({ buildCreateOptsWithStderr: opts => opts, bindSession() {} }),
            closeRuntime: id => maker.closeSession(id), send: async () => ({ kind: 'session-dispatch', dispatched: true }) },
          selection: { admitLocalRoute: async () => {} }, modelGroups: {}, readProviderViews: async () => [provider],
          assertProviderExecutionSupported() {}, selfDeviceId: () => 'local', readClaudeApiKey: () => null, publish() {},
        });
        const result = await orca.createWorker({ leadSessionId: 'lead', role: 'developer', label: 'worker',
          agent: 'codex', providerId: provider.id, model: model.id }, check);
        assert.equal(result.ok, stage === 'authorized startup', JSON.stringify(result));
        if (!result.ok) assert.match(result.message, /operation lease expired/);
        assert.equal(starts, stage === 'prepare' ? 0 : 1);
        assert.equal(closes, stage === 'storage.get' || stage === 'startup team lookup' ? 1 : 0);
        if (result.ok) await maker.closeSession(result.workerSessionId);
      }
      const authorized = stage.startsWith('authorized');
      assert.equal(revoked, !authorized);
      const counts = ['session', 'worker', 'role'].map(kind => sql.prepare('SELECT count(*) FROM writes WHERE kind=?').pluck().get(kind));
      assert.deepEqual(counts, [Number(stage === 'authorized startup' || stage === 'startup team lookup'), Number(authorized || stage === 'after upsert'), Number(authorized)]);
    });
  }
});

test('a failed Worker ready turn rolls back only under the original operation lease', async t => {
  for (const outcome of ['lease held', 'lease lost', 'session taken over', 'first enable', 'first enable close failed']) {
    await t.test(outcome, async t => {
      const firstEnable = outcome.startsWith('first enable');
      const leaseLost = !firstEnable && outcome !== 'lease held';
      const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-rollback-lease-'));
      configureAppDataDir(profile);
      configureUserDataDir(profile);
      commitVolatileAppSession('cloud', ownerId, true);
      let revoked = false;
      let closes = 0;
      let takeoverCloses = 0;
      const closedById = [];
      const check = () => { if (revoked) throw new Error('Worker operation lease expired'); };
      const sql = new Database(':memory:');
      const db = orcaDatabase(sql);
      setCurrentDbClient(db, ownerId);
      const compactions = [];
      bindOrcaTeamStoreOutput({ broadcastSessionPatch() {}, compactSessionToolResults: async input => { compactions.push(input); } });
      t.after(async () => {
        clearCurrentDbClient(db);
        bindOrcaTeamStoreOutput({ broadcastSessionPatch() {}, compactSessionToolResults: async () => {} });
        sql.close();
        commitVolatileAppSession('signed-out', null, true);
        await fs.rm(profile, { recursive: true, force: true });
      });
      const storage = new OwnerSessionStorage({ db: () => db });
      await storage.create({ id: 'lead', title: 'lead', workDir: profile, workspaceKind: 'project',
        agentKind: 'codex', model: model.id, providerId: provider.id, permissionMode: 'auto' });
      if (!firstEnable) await db.drizzle.insert(orcaTeams).values({ id: 'team', leadSessionId: 'lead', status: 'active',
        createdAt: 1, updatedAt: 1 });
      const maker = new Maker({
        agents: { codex: { capabilities: { availableModels: [model] }, async startSession() {
          const stopped = Promise.withResolvers();
          return { id: '<pending>', setInteractionResolver() {}, async *events() { await stopped.promise; },
            async close() { closes++; stopped.resolve(); } };
        } } },
        storage, logger: { child() { return this; }, debug() {}, info() {}, warn() {}, error() {} },
      });
      const orca = createHostOrca({
        profileDir: profile, ownerDir: profile, current: () => true, getMaker: () => maker,
        input: { profileHoldGeneration: () => 0, assertOrcaDispatchAllowed() {}, isHeldForDesktop: () => false,
          profileRouteStartupSignal: () => undefined, startPorts: () => ({ buildCreateOptsWithStderr: opts => opts, bindSession() {} }),
          closeRuntime: async id => {
            closedById.push(id);
            await maker.closeSession(id);
            if (outcome === 'first enable close failed') throw new Error('Close unconfirmed');
          },
          send: async id => {
            revoked = leaseLost;
            if (outcome === 'session taken over') {
              maker.activeSessions.set(id, { id, async close() { takeoverCloses++; }, hasStartedClosing: () => false });
            }
            return { kind: 'session-dispatch', dispatched: false };
          } },
        selection: { admitLocalRoute: async () => {}, assertReviewSettingsUnlocked: async () => {} }, modelGroups: {}, readProviderViews: async () => [provider],
        assertProviderExecutionSupported() {}, selfDeviceId: () => 'local', readClaudeApiKey: () => null, publish() {},
      });
      if (firstEnable) {
        await assert.rejects(orca.memberPorts.enableOrca('lead', {
          workerAgent: 'codex', providerId: provider.id, model: model.id, label: 'worker',
        }, check), { code: outcome === 'first enable' ? 'ORCA_ENABLE_ROLLED_BACK' : 'INTERNAL' });
        assert.equal(sql.prepare('SELECT status FROM orca_teams').pluck().get(), 'failed');
        assert.equal(sql.prepare("SELECT orca_role FROM sessions WHERE id = 'lead'").pluck().get(), null);
        assert.equal(sql.prepare("SELECT status FROM sessions WHERE id <> 'lead'").pluck().get(), 'archived');
      } else {
        const created = orca.createWorker({ leadSessionId: 'lead', role: 'developer', label: 'worker',
          agent: 'codex', providerId: provider.id, model: model.id }, check);
        if (leaseLost) await assert.rejects(created, /operation lease expired/);
        else assert.match((await created).message, /Worker ready turn was not accepted/);
      }
      const workerSessionId = sql.prepare("SELECT id FROM sessions WHERE id <> 'lead'").pluck().get();
      const takenOver = outcome === 'session taken over';
      assert.equal(closes, takenOver ? 0 : 1);
      assert.equal(takeoverCloses, 0);
      assert.deepEqual(closedById, takenOver ? [] : [workerSessionId]);
      assert.equal(sql.prepare('SELECT count(*) FROM orca_workers').pluck().get(), leaseLost ? 1 : 0);
      assert.deepEqual(compactions.map(input => input.sessionId), leaseLost ? [] : [workerSessionId]);
      revoked = true;
      for (const input of compactions) assert.throws(() => input.assertCurrent(), /operation lease expired/);
      if (takenOver) maker.activeSessions.delete(workerSessionId);
    });
  }
});

test('a failed Worker bootstrap leaves shared state alone after the original operation lease is lost', async t => {
  for (const outcome of ['lease held', 'lease lost', 'session taken over']) {
    await t.test(outcome, async t => {
      const leaseLost = outcome !== 'lease held';
      const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-bootstrap-lease-'));
      configureAppDataDir(profile);
      configureUserDataDir(profile);
      commitVolatileAppSession('cloud', ownerId, true);
      let revoked = false;
      let closes = 0;
      let takeoverCloses = 0;
      const closedById = [];
      const check = () => { if (revoked) throw new Error('Worker operation lease expired'); };
      const sql = new Database(':memory:');
      const db = orcaDatabase(sql);
      setCurrentDbClient(db, ownerId);
      const compactions = [];
      bindOrcaTeamStoreOutput({ broadcastSessionPatch() {}, compactSessionToolResults: async input => { compactions.push(input); } });
      t.after(async () => {
        clearCurrentDbClient(db);
        bindOrcaTeamStoreOutput({ broadcastSessionPatch() {}, compactSessionToolResults: async () => {} });
        sql.close();
        commitVolatileAppSession('signed-out', null, true);
        await fs.rm(profile, { recursive: true, force: true });
      });
      const storage = new OwnerSessionStorage({ db: () => db });
      await storage.create({ id: 'lead', title: 'lead', workDir: profile, workspaceKind: 'project',
        agentKind: 'codex', model: model.id, providerId: provider.id, permissionMode: 'auto' });
      await db.drizzle.insert(orcaTeams).values({ id: 'team', leadSessionId: 'lead', status: 'active',
        createdAt: 1, updatedAt: 1 });
      const maker = new Maker({
        agents: { codex: { capabilities: { availableModels: [model] }, async startSession() {
          const stopped = Promise.withResolvers();
          return { id: '<pending>', setInteractionResolver() {}, async *events() { await stopped.promise; },
            async close() { closes++; stopped.resolve(); } };
        } } },
        storage, logger: { child() { return this; }, debug() {}, info() {}, warn() {}, error() {} },
      });
      const orca = createHostOrca({
        profileDir: profile, ownerDir: profile, current: () => true, getMaker: () => maker,
        input: { profileHoldGeneration: () => 0, assertOrcaDispatchAllowed() {}, isHeldForDesktop: () => false,
          profileRouteStartupSignal: () => undefined,
          startPorts: () => ({ buildCreateOptsWithStderr: opts => opts, bindSession(id) {
            revoked = leaseLost;
            if (outcome === 'session taken over') {
              maker.activeSessions.set(id, { id, async close() { takeoverCloses++; }, hasStartedClosing: () => false });
            }
            throw new Error('Worker runtime binding failed');
          } }),
          closeRuntime: id => { closedById.push(id); return maker.closeSession(id); },
          send: async () => ({ kind: 'session-dispatch', dispatched: true }) },
        selection: { admitLocalRoute: async () => {} }, modelGroups: {}, readProviderViews: async () => [provider],
        assertProviderExecutionSupported() {}, selfDeviceId: () => 'local', readClaudeApiKey: () => null, publish() {},
      });
      const outcomeOf = async promise => {
        try { return (await promise).message; } catch (error) { return error.message; }
      };
      const message = await outcomeOf(orca.createWorker({ leadSessionId: 'lead', role: 'developer', label: 'worker',
        agent: 'codex', providerId: provider.id, model: model.id }, check));
      assert.match(message, leaseLost ? /operation lease expired/ : /Worker runtime binding failed/);
      const workerSessionId = sql.prepare("SELECT id FROM sessions WHERE id <> 'lead'").pluck().get();
      const takenOver = outcome === 'session taken over';
      assert.equal(closes, takenOver ? 0 : 1);
      assert.equal(takeoverCloses, 0);
      assert.deepEqual(closedById, []);
      assert.equal(sql.prepare('SELECT status FROM sessions WHERE id = ?').pluck().get(workerSessionId),
        leaseLost ? 'active' : 'archived');
      assert.equal(sql.prepare('SELECT count(*) FROM orca_workers').pluck().get(), 0);
      assert.deepEqual(compactions.map(input => input.sessionId), leaseLost ? [] : [workerSessionId]);
      revoked = true;
      for (const input of compactions) assert.throws(() => input.assertCurrent(), /operation lease expired/);
      if (takenOver) maker.activeSessions.delete(workerSessionId);
    });
  }
});

test('member admission protects team insert after route wait and stale-team repair after owner change', async t => {
  const { createActiveTeam, getActiveTeamByLead } = await import('../../../desktop/src/main/localDb/orcaTeamStore.ts');
  const { setSessionRouteLockImplementation } = await import('../../../desktop/src/main/localDb/sessionRouteLock.ts');
  for (const stage of ['lock', 'side-chat lookup', 'duplicate teams']) {
    await t.test(stage, async () => {
      let invalidate;
      const first = new Database(':memory:', { verbose(query) {
        if (invalidate && query.startsWith('select')) {
          queueMicrotask(invalidate);
          invalidate = undefined;
        }
      } });
      const second = new Database(':memory:');
      const a = orcaDatabase(first), b = orcaDatabase(second);
      let current = true;
      const check = () => { if (!current) throw Error('member admission expired'); };
      try {
        setCurrentDbClient(a, 'A');
        if (stage === 'duplicate teams') {
          for (const db of [first, second]) {
            db.exec("DROP INDEX active_team; INSERT INTO orca_teams(id,lead_session_id,status,updated_at) VALUES ('one','lead','active',1),('two','lead','active',2)");
          }
          invalidate = () => { current = false; setCurrentDbClient(b, 'B'); };
          const result = await getActiveTeamByLead('lead', check).catch(error => error);
          for (const db of [first, second]) assert.equal(db.prepare("SELECT COUNT(*) FROM orca_teams WHERE status='active'").pluck().get(), 2);
          assert.match(String(result), /expired/);
        } else {
          if (stage === 'lock') setSessionRouteLockImplementation(async (_id, task) => { current = false; return task(); });
          else invalidate = () => { current = false; };
          const result = await createActiveTeam({ leadSessionId: 'lead' }, check).catch(error => error);
          assert.equal(first.prepare('SELECT COUNT(*) FROM orca_teams').pluck().get(), 0);
          assert.match(String(result), /expired/);
        }
      } finally {
        setSessionRouteLockImplementation(null);
        clearCurrentDbClient();
        first.close();
        second.close();
      }
    });
  }
});

test('sealed member executor commits only the authorized team, session and assignment', async t => {
  const { createOrcaMemberExecutor } = await import('../assembly/orca-member-executor.ts');
  const { setSessionRouteLockImplementation } = await import('../../../desktop/src/main/localDb/sessionRouteLock.ts');
  const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'orca-member-executor-')));
  configureAppDataDir(profile);
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', ownerId, true);
  let observeQuery;
  const sql = new Database(':memory:', { verbose(query) { observeQuery?.(query); } });
  const db = orcaDatabase(sql);
  setCurrentDbClient(db, ownerId);
  const storage = new OwnerSessionStorage({ db: () => db });
  const starts = [], closes = [], deliveries = [];
  let onStart;
  const maker = new Maker({
    agents: { codex: { capabilities: { availableModels: [model] }, async startSession(opts) {
      starts.push(opts.id);
      onStart?.();
      const stopped = Promise.withResolvers();
      return { id: '<pending>', setInteractionResolver() {}, async *events() { await stopped.promise; },
        async close() { closes.push(opts.id); stopped.resolve(); } };
    } } },
    storage, logger: { child() { return this; }, debug() {}, info() {}, warn() {}, error() {} },
  });
  t.after(async () => {
    setSessionRouteLockImplementation(null);
    for (const id of maker.activeSessions.keys()) await maker.closeSession(id);
    clearCurrentDbClient();
    sql.close();
    commitVolatileAppSession('signed-out', null, true);
    await fs.rm(profile, { recursive: true, force: true });
  });
  await storage.create({ id: 'lead', title: 'lead', workDir: profile, workspaceKind: 'project',
    agentKind: 'codex', model: model.id, providerId: provider.id, permissionMode: 'auto' });
  const role = id => sql.prepare('SELECT orca_role FROM sessions WHERE id=?').pluck().get(id);
  sql.exec('CREATE TABLE role_writes(id TEXT); CREATE TRIGGER record_role AFTER UPDATE OF orca_role ON sessions BEGIN INSERT INTO role_writes VALUES(NEW.id); END');
  let valid = true, allowed = true, generation = 0;
  const orca = createHostOrca({
    profileDir: profile, ownerDir: profile, current: () => true, getMaker: () => maker,
    input: { profileHoldGeneration: () => generation, assertOrcaDispatchAllowed() {}, isHeldForDesktop: () => false,
      profileRouteStartupSignal: () => undefined, startPorts: () => ({ buildCreateOptsWithStderr: opts => opts, bindSession() {} }),
      orcaCoordinator: () => ({ shouldQueueNewTurn: () => false, getActiveInputClientId() {}, getAcceptedInputProvenance() {} }),
      closeRuntime: id => maker.closeSession(id), async send(id, _msg, _opts, options) {
        options?.assertOrcaAuthority?.();
        if (options?.persistUserMessage) deliveries.push(id);
        return { kind: 'session-dispatch', dispatched: true };
      } },
    selection: { admitLocalRoute: async () => {}, assertReviewSettingsUnlocked: async () => {}, pendingSwitches: new Map() },
    modelGroups: {}, readProviderViews: async () => [provider], assertProviderExecutionSupported() {},
    selfDeviceId: () => 'local', readClaudeApiKey: () => null, publish() {},
  });
  const access = () => { if (!allowed) throw Error('original controller revoked'); };
  const executor = createOrcaMemberExecutor(orca, access, { run: run => run(() => { if (!valid) throw Error('original lease expired'); }) });
  const options = { workerAgent: 'codex', model: model.id, providerId: provider.id, label: 'initial', workerPermissionMode: 'auto' };
  assert.throws(() => createOrcaMemberExecutor(orca, access).enableOrca(null, 'lead', options), /lease required/);

  setSessionRouteLockImplementation(async (_id, task) => { valid = false; return task(); });
  await assert.rejects(executor.enableOrca(null, 'lead', options), /lease expired/);
  assert.equal(sql.prepare('SELECT COUNT(*) FROM orca_teams').pluck().get(), 0);
  assert.equal(sql.prepare('SELECT COUNT(*) FROM role_writes').pluck().get(), 0);
  setSessionRouteLockImplementation(null);
  valid = true;
  const initial = await executor.enableOrca(null, 'lead', options);
  assert.equal(role('lead'), 'lead');
  assert.equal(role(initial.workerSessionId), 'worker');

  const create = label => executor.createWorker(null, { leadSessionId: 'lead', agent: 'codex', role: 'reviewer',
    providerId: provider.id, model: model.id, label });
  const roleCount = () => sql.prepare('SELECT COUNT(*) FROM role_writes').pluck().get();
  const beforeCreate = roleCount();
  onStart = () => { valid = false; };
  await assert.rejects(create('interrupted'), /lease expired/);
  assert.equal(closes.length, 1);
  assert.equal(maker.getSession(starts.at(-1)), undefined);
  assert.equal(roleCount(), beforeCreate);
  assert.equal(sql.prepare("SELECT COUNT(*) FROM orca_workers WHERE label='interrupted'").pluck().get(), 0);
  onStart = undefined;
  valid = true;
  const worker = await create('authorized');
  const id = worker.workerSessionId;
  assert.equal(role(id), 'worker');
  assert.ok(maker.getSession(id));
  assert.equal(sql.prepare('SELECT t.lead_session_id FROM orca_teams t JOIN orca_workers w ON t.id=w.team_id WHERE w.session_id=?').pluck().get(id), 'lead');

  await storage.create({ id: 'stranded', title: 'stranded', workDir: profile,
    workspaceKind: 'project', agentKind: 'codex', model: model.id, permissionMode: 'auto' });
  sql.prepare("UPDATE sessions SET orca_role='lead' WHERE id='stranded'").run();
  const beforeDisable = roleCount();
  setSessionRouteLockImplementation(async (_id, task) => { valid = false; return task(); });
  await assert.rejects(executor.disableOrca('lead'), /lease expired/);
  assert.equal(role('lead'), 'lead');
  assert.equal(roleCount(), beforeDisable);
  setSessionRouteLockImplementation(null);
  valid = true;
  assert.deepEqual(await executor.disableOrca('stranded'), { ok: true });
  assert.equal(role('stranded'), null);

  let stamp = 10;
  for (const change of ['lease', 'controller', 'hold', 'member', 'valid', 'owner']) {
    const original = getCurrentDbClientSnapshot();
    const deliveredBefore = deliveries.length;
    const waiting = Promise.withResolvers();
    observeQuery = query => { if (/from "messages".*"created_at" >=/i.test(query)) waiting.resolve(); };
    const dispatch = () => executor.dispatchAssignment('lead', id, 'original assignment', stamp, true);
    const sends = change === 'valid' ? Promise.all([dispatch(), dispatch()]) : dispatch();
    await Promise.race([waiting.promise, sends.then(() => assert.fail('history wait expected'))]);
    observeQuery = undefined;
    if (change === 'lease') valid = false;
    if (change === 'controller') allowed = false;
    if (change === 'hold') generation++;
    if (change === 'member') sql.prepare('UPDATE orca_workers SET id=? WHERE session_id=?').run('replacement', id);
    if (change === 'owner') setCurrentDbClient(db, 'other-owner');
    sql.prepare("INSERT INTO messages(id,session_id,role,created_at) VALUES(?,'lead','user',?)").run('msg'+stamp, stamp);
    orca.noteUserMessageQueryable('lead');
    if (change === 'valid') {
      await sends;
      assert.deepEqual(deliveries, [id]);
    } else {
      await assert.rejects(sends);
      assert.equal(deliveries.length, deliveredBefore);
    }
    if (change === 'member') sql.prepare('UPDATE orca_workers SET id=? WHERE session_id=?').run(worker.workerId, id);
    valid = true;
    allowed = true;
    stamp++;
    if (change === 'owner') {
      assert.notEqual(getCurrentDbClientSnapshot(), original);
      break;
    }
  }
});

test('Worker lifecycle commits, compensation and receipts stay with the issuing account', async t => {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'worker-receipts-'));
  const original = new Database(path.join(profile, 'original.sqlite'));
  const successor = new Database(path.join(profile, 'successor.sqlite'));
  const client = orcaDatabase(original), next = orcaDatabase(successor);
  const seed = sql => sql.exec(`
    INSERT INTO orca_teams (id,lead_session_id,status) VALUES ('team','lead','active');
    INSERT INTO sessions (id,status,agent_kind,created_at,updated_at) VALUES ('ws','active','codex',1,1);
    INSERT INTO orca_workers (id,session_id,team_id,status,role,created_at,updated_at)
      VALUES ('w','ws','team','done','developer',1,1)`);
  seed(original);
  seed(successor);
  const state = sql => sql.prepare(`SELECT w.status AS worker,s.status AS session FROM orca_workers w
    JOIN sessions s ON s.id=w.session_id WHERE w.id='w'`).get();
  const initial = state(original);
  let hold = 0, boundary = false, permitted = true, onUpdate, onPending, onReceipt, onCommitted, beforeSql;
  const checkAccess = () => { if (!permitted) throw Error('controller access changed'); };
  const memberDb = client.withMemberDatabase;
  client.withMemberDatabase = operation => {
    beforeSql?.();
    const result = memberDb(operation);
    if (onCommitted && result === true) { const hook = onCommitted; onCommitted = undefined; hook(); }
    return result;
  };
  original.function('observe_write', () => { onUpdate?.(); return 0; });
  original.exec("CREATE TEMP TRIGGER watch AFTER UPDATE ON orca_workers BEGIN SELECT observe_write(); END");
  setCurrentDbClient(client, ownerId);
  const coordinator = {
    ensureQueueRestored: async () => {}, isQueueRestored: () => true,
    hasPendingQueuedWork: () => onPending?.() ?? false, hasQueuedItemWhere: () => false,
    getQueueControlSnapshot: () => ({pendingQueue: []}), getQueueInspection: () => [],
    shouldQueueNewTurn: () => false, isQueuePaused: () => false,
  };
  configureUserDataDir(profile);
  configureAppDataDir(profile);
  commitVolatileAppSession('cloud', ownerId, true);
  const createOrca = () => createHostOrca({ profileDir: profile, ownerDir: profile, current: () => !boundary,
    getMaker: () => ({getSession: () => null}), selection: {}, modelGroups: {}, publish() {},
    input: { assertOrcaDispatchAllowed() {}, profileHoldGeneration: () => hold,
      orcaCoordinator: () => coordinator, closeRuntime: async () => {}, isTurnRunning: () => false },
    listDevices: async () => ({devices: []}), selfDeviceId: () => 'self',
    remoteInvoke: async (peer, channel, [request]) => {
      assert.equal(peer, 'peer');
      assert.equal(channel, ORCA_REMOTE_WORKER_ARCHIVE_CHANNEL);
      assert.equal(request.sessionId, 'remote-task');
      return {ok:true, result:{runtimeClosed:true}};
    },
  });
  let orca = createOrca();
  t.after(async () => {
    orca.remoteWorkers.stop();
    clearCurrentDbClient();
    commitVolatileAppSession('signed-out', null, true);
    original.close(); successor.close();
    await fs.rm(profile, {recursive: true, force: true});
  });
  const handlers = new Map();

  const body = {leadSessionId: 'lead', workerId: 'w'};
  const invoke = (channel) => handlers.get(channel)(null, body);
  const reset = () => {
    onReceipt = onCommitted = onPending = onUpdate = beforeSql = undefined;
    boundary = false; permitted = true;
    orca.remoteWorkers.stop();
    original.exec("UPDATE sessions SET status='active',updated_at=1; UPDATE orca_workers SET status='done',idle_since=NULL,updated_at=1,execution_device_id=NULL,remote_session_id=NULL,remote_released_at=NULL,remote_stop_confirmed_at=NULL");
    setCurrentDbClient(client, ownerId);
    orca = createOrca();
    orca.register({handle: (key, fn) => handlers.set(key, fn)});
  };
  const {createHostOrcaProfileOperations} = await import('../assembly/orca-profile-operations.ts');
  const open = () => createHostOrcaProfileOperations(check => {
    const worker = orca.workerLifecyclePorts(check, checkAccess);
    return {worker: {...worker, logInfo() { onReceipt?.(); }}};
  }, { run: operation => {
    const generation = hold;
    return operation(() => { if (generation !== hold) throw Error('writer expired'); });
  } });
  for (const [action, channel] of [['acknowledgeDone', MAKER_INVOKE.WORKER_ACKNOWLEDGE_DONE], ['archiveWorker', MAKER_INVOKE.WORKER_ARCHIVE]]) {
    await t.test(action + ' refuses before the original database starts writing', async () => {
      reset();
      let attempted = 0, opened = 0;
      beforeSql = () => { opened++; hold++; };
      onUpdate = () => { attempted++; };
      await assert.rejects(invoke(channel));
      assert.equal(opened, 1);
      assert.equal(attempted, 0);
      assert.deepEqual(state(original), initial);
    });
    for (const change of ['hold', 'boundary', 'account']) {
      await t.test(action + ' rolls back final SQL on ' + change, async () => {
        reset();
        let hits = 0;
        onUpdate = () => {
          hits++;
          if (change === 'hold') hold++;
          if (change === 'boundary') boundary = true;
          if (change === 'account') setCurrentDbClient(next, 'next');
        };
        await assert.rejects(invoke(channel));
        assert.deepEqual(state(original), initial);
        assert.deepEqual(state(successor), initial);
        assert.equal(hits, 1);
      });
    }
    for (const change of ['hold', 'account', 'access', 'lost']) {
      await t.test(action + ' delivers only to the original recipient after commit: ' + change, async () => {
        reset();
        let hits = 0;
        onUpdate = () => { hits++; };
        onReceipt = () => {
          if (change === 'hold') hold++;
          if (change === 'account') setCurrentDbClient(next, 'next');
          if (change === 'access') permitted = false;
        };
        let lost = 0;
        if (change === 'lost') onCommitted = () => { lost++; throw Error('lost SQLite reply'); };
        const result = open()[action](body);
        if (change === 'account' || change === 'access') await assert.rejects(result);
        else assert.deepEqual(await result, {ok: true, workerId: 'w'});
        assert.equal(lost, Number(change === 'lost'));
        assert.equal(hits, 1);
        assert.deepEqual(state(original), action === 'archiveWorker' ? {worker:'done',session:'archived'} : {worker:'idle',session:'active'});
        assert.deepEqual(state(successor), initial);
      });
    }
  }
  for (const change of ['none', 'hold', 'account', 'new idle']) {
    await t.test('queued input compensates only its own idle transition: ' + change, async () => {
      reset();
      let calls = 0;
      onPending = () => {
        if (++calls === 1) return false;
        if (change === 'hold') hold++;
        if (change === 'account') setCurrentDbClient(next, 'next');
        if (change === 'new idle') original.exec("UPDATE orca_workers SET updated_at=updated_at+1");
        return true;
      };
      const result = open().acknowledgeDone(body);
      if (change === 'hold') assert.equal((await result).ok, true);
      else await assert.rejects(result);
      assert.equal(calls, 2);
      assert.equal(state(original).worker, change === 'none' ? 'done' : 'idle');
      assert.deepEqual(state(successor), initial);
    });
  }
  await t.test('a lost idle acknowledgement still checks queued input and compensates once', async () => {
    reset();
    let reads = 0, writes = 0;
    onPending = () => ++reads === 2;
    onCommitted = () => { throw Error('lost SQLite reply'); };
    onUpdate = () => { writes++; };
    await assert.rejects(open().acknowledgeDone(body), /queued input/);
    assert.deepEqual(state(original), initial);
    assert.equal(writes, 2);
  });
  for (const revoked of [false, true]) {
    await t.test('remote archive commits the confirmed release and session together: ' + revoked, async () => {
      reset();
      original.exec("UPDATE orca_workers SET execution_device_id='peer',remote_session_id='remote-task'");
      let writes = 0;
      onUpdate = () => { writes++; if (revoked) hold++; };
      const result = invoke(MAKER_INVOKE.WORKER_ARCHIVE);
      if (revoked) await assert.rejects(result);
      else assert.equal((await result).ok, true);
      assert.equal(writes, 1);
      assert.equal(state(original).session, revoked ? 'active' : 'archived');
      const row = original.prepare("SELECT remote_stop_confirmed_at, remote_released_at FROM orca_workers").get();
      assert.equal(Object.values(row).every(value => revoked ? value === null : value > 0), true);
    });
  }
});

test('Host release retries a still-bound Maker runtime during abort and leaves a reopened session alone', async t => {
  const ownerId = 'orca-live-release-owner';
  const sql = new Database(':memory:');
  const db = orcaDatabase(sql);
  setCurrentDbClient(db, ownerId);
  const abort = Promise.withResolvers();
  const attempts = [];
  const maker = new Maker({
    agents: { codex: { capabilities: { availableModels: [] }, async dispose() {}, async startSession() {
      const closed = Promise.withResolvers();
      return { id: '<pending>', setInteractionResolver() {}, async *events() { await closed.promise; },
        async abort() { await abort.promise; }, async close() { closed.resolve(); },
        async setVendorOptions(patch) {
          attempts.push(patch);
          if (attempts.length === 1) throw Error('patch unavailable');
        } };
    } } },
    storage: new OwnerSessionStorage({ db: () => db }),
    logger: { child() { return this; }, debug() {}, info() {}, warn() {}, error() {} },
  });
  t.after(async () => {
    abort.resolve();
    await maker.shutdown();
    clearCurrentDbClient();
    sql.close();
  });
  const opts = { id: 'live-release-worker', agentKind: 'codex', workingDir: '/repo', workspaceKind: 'project',
    model: 'gpt-5.4', permissionMode: 'auto' };
  const worker = await maker.createSession({ ...opts, vendorOptions: { orcaRemoteWorker: true } });
  sql.prepare('UPDATE sessions SET orca_remote_lead=? WHERE id=?').run(JSON.stringify({
    leadDeviceId: 'desktop', leadDeviceName: 'Desktop', leadSessionId: 'lead', leadTitle: 'Lead', workerLabel: 'review',
  }), worker.id);
  const remote = createHostRemoteWorker({
    maker, input: { profileHoldGeneration: () => 0, assertOrcaDispatchAllowed() {} }, publish() {},
  }, { caller: { controllerDeviceId: 'desktop', controllerName: 'Desktop' }, assertAccess() {}, onWriteStarted() {} });
  const stopping = worker.abort();
  assert.equal(worker.getStatus(), 'aborting');
  await assert.rejects(remote.release({ sessionId: worker.id }), /patch unavailable/);
  assert.equal(worker.blocksOrcaUserQuestions(), true);
  assert.deepEqual(await remote.release({ sessionId: worker.id }), { released: true });
  assert.equal(worker.blocksOrcaUserQuestions(), false);
  assert.equal(maker.getSession(worker.id), worker);
  abort.resolve();
  await stopping;
  await maker.closeSession(worker.id);
  const ordinary = await maker.createSession(opts);
  assert.deepEqual(await remote.release({ sessionId: ordinary.id }), { released: true });
  assert.equal(maker.getSession(ordinary.id), ordinary);
  assert.equal(attempts.length, 2);
});
