import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import WebSocket, { WebSocketServer } from 'ws';
import { COMPANION_CLOUD_CAPS_CHANNEL, COMPANION_CLOUD_HAND_OVER_CHANNEL, COMPANION_CLOUD_FLUSH_CHANNEL,
  COMPANION_CLOUD_TARGETS_CHANNEL, DeviceLinkClient, PROTOCOL_VERSION,
  PROVIDER_SHARE_RELAY_CAPABILITY, providerShareHostPeer, REMOTE_RESOURCE_GET_CHANNEL, REMOTE_RESOURCE_INVOKE_CHANNEL, REMOTE_RESOURCE_LIST_CHANNEL,
  remoteInputRefusal } from '@cindy/device-link';
import { createHostDeviceLink } from '../src/device-link.ts';
import { createBotProfilesDeviceLinkBindings, createHostBotProfiles } from '../src/ipc-bindings/bot-profiles.ts';
import { createBotPermissionSync } from '../../desktop/src/main/maker-ipc/botPermissionSyncCore.ts';
import { normalizeBotModelRoute } from '../../desktop/src/shared/botModelChain.ts';
import { createHostAttachments } from '../src/attachments.ts';
import { createHostService } from '../src/service.mjs';
import { readHostSession } from '../src/session-reads.ts';
import { createHostWorktreeLifecycle } from '../src/agent/worktree-lifecycle.ts';
import { configureAppDataDir } from '../../desktop/src/main/userDataPath.ts';
import { activeOwnerScopeKey, beginAppSessionBoundary, commitVolatileAppSession, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../desktop/src/main/appSessionState.ts';
import { openOwnerDatabase } from '../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { sessions } from '../../desktop/src/main/localDb/schema.ts';
import { setCurrentDbClient, clearCurrentDbClient, getCurrentDbClientSnapshot } from '../../desktop/src/main/localDb/client/current.ts';
import { setSessionRouteLockImplementation } from '../../desktop/src/main/localDb/sessionRouteLock.ts';
import { botProjectMemoryReview } from '../../desktop/src/main/maker-ipc/botProjectMode.ts';
import { botProfileDir } from '../../desktop/src/main/maker-ipc/botProfileFolder.ts';
import { withBotProfileLocks } from '../../desktop/src/main/maker-ipc/botProfileLock.ts';
import { withSendToSessionLock } from '../../desktop/src/main/maker-ipc/sendToSessionLock.ts';
import { disposeBotSkillRuntimeCache } from '../../desktop/src/main/maker-ipc/botSkillRuntimeCache.ts';
import { setSessionOpeningModelAdmission } from '../../desktop/src/main/localDb/sessionOpening.ts';
import { hostRuntimeLayout } from '../src/runtime-layout.mjs';
import { configureHostOwner } from '../src/agent/claude-auth.mjs';
import { createHostCompanionEntry } from '../src/agent/companion-entry.ts';
import { createHostCompanionAssembly, createHostCompanionUserInput, createHostSessionReader, holdHostCompanionProfile,
  subscribeHostCompanionAuth } from '../src/agent/companion-assembly.ts';
import { installHostCompanionPackages } from '../src/agent/companion-packages.ts';
import { createHostCompanionStart } from '../src/agent/companion-start.ts';
import { createHostToolService } from '../src/agent/host-tools.ts';
import { createHostConfirmations } from '../src/host-confirmations.ts';
import { createHostMakerLifecycleHooks } from '../src/agent/runtime.ts';
import { createHostStartOptions } from '../src/agent/start-options.ts';
import { createHostModelContext } from '../src/agent/model-context.ts';
import { createInputQueue } from '../src/agent/input-queue.mjs';
import { createHostOrca } from '../src/agent/orca.ts';
import { createUserInputEnqueue } from '../src/agent/user-input.ts';
import { createFakeMaker } from '../src/test-support/input-queue-maker.mjs';
import { createEventHub } from '../src/events.mjs';
import { createCompanionProjectIo } from '../../desktop/src/main/companion-cloud/projectHostCore.ts';
import { getPersistedInputClientIds, loadAgentInputQueueSnapshotState, saveAgentInputQueueSnapshot } from '../../desktop/src/main/localDb/agentInputQueueSnapshots.ts';
import { directRoomClientId } from '../../desktop/src/main/companion-cloud/directRoom.ts';
import { createCompanionHomeRegistry } from '../../desktop/src/main/companion-cloud/homes.ts';
import { startCompanionCloud } from '../../desktop/src/main/companion-cloud/runtime.ts';
import { createCompanionCloudState } from '../../desktop/src/main/companion-cloud/state.ts';
import { mergeCompanionsInto } from '../../desktop/src/main/companion-cloud/merge.ts';
import { runDeviceLinkInvokeContext } from '../../desktop/src/main/device-link/invoke-context.ts';
import { createHostMessageStore } from '../src/message-store.ts';
import { createHostScheduler } from '../src/agent/scheduler.ts';
import { hostSchedulerWorkingDirectoryPorts } from '../src/agent/working-directory.ts';
import { teammateWorkspaceDir } from '../../desktop/src/main/maker-ipc/botProjectMemory.ts';
import { writeProjectsRootDirectory } from '../../desktop/src/main/projects-root-settings.ts';

const until = async (check, reason, timeoutMs = 5000) => {
  const end = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > end) assert.fail(reason);
    await new Promise(resolve => setTimeout(resolve, 15));
  }
};

const INSTALL_FIXTURE_TIMEOUT_MS = 30_000;

export async function exerciseHostCompanion(t, ready, harness = 'pi') {
  const home = await mkdtemp(path.join(os.tmpdir(), 'cindy-companion-runtime-'));
  const owner = 'companion-start-fixture';
  configureAppDataDir(home);
  configureHostOwner({ userDataDir: home, ownerId: owner });
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: home, ownerId: owner, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const db = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => opened.db.close() });
  setCurrentDbClient(db, owner);
  setSessionOpeningModelAdmission(async body => body);
  t.after(() => setSessionOpeningModelAdmission(null));
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const clientSockets = new Set();
  const openSocket = (url, headers) => {
    const ws = new WebSocket(url, { headers });
    clientSockets.add(ws);
    ws.once('close', () => clientSockets.delete(ws));
    return ws;
  };
  let socket, subscribed = false, current = true, runtime;
  let subscriptions = 0;
  let cursor = 0;
  const devices = new Map();
  server.on('connection', (ws, request) => {
    if (request.url === '/api/device-link/ws') {
      const match = /^Bearer synthetic-(node-fixture|next-device|phone-fixture|other-account)$/.exec(request.headers.authorization ?? '');
      if (!match) { ws.close(1008); return; }
      const id = match[1];
      devices.set(id, ws);
      ws.on('message', raw => {
        const frame = JSON.parse(raw.toString());
        if (frame.kind === 'hello') ws.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello-ack',
          payload: { serverProtocolVersion: PROTOCOL_VERSION, deviceId: id,
            userId: id === 'other-account' ? 'guest-owner' : 'fixture-owner', capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY] } }));
        else if (frame.kind === 'ping') ws.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
        else if (frame.dst && devices.get(frame.dst)?.readyState === WebSocket.OPEN) {
          if (id === 'other-account' && !frame.providerShare) return;
          const providerShare = frame.providerShare && { ...frame.providerShare,
            source: id === 'other-account' ? { role: 'guest', memberId: 'guest' } : { role: 'host' } };
          devices.get(frame.dst).send(JSON.stringify({ ...frame, src: id, ...(providerShare ? { providerShare } : {}) }));
        }
      });
      ws.once('close', () => { if (devices.get(id) === ws) devices.delete(id); });
      return;
    }
    socket = ws;
    ws.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.type === 'auth') {
        assert.equal(frame.token, 'synthetic-fixture-token');
        ws.send(JSON.stringify({ type: 'ready' }));
      } else if (frame.type === 'subscribe') {
        assert.equal(frame.scope, 'actor:fixture-owner');
        subscribed = true;
        subscriptions++;
        ws.send(JSON.stringify({ type: 'subscribed', scope: frame.scope }));
      }
    });
  });
  const changed = (changes) => socket.send(JSON.stringify({ type: 'changes', scope: 'actor:fixture-owner', changes, cursor: String(++cursor) }));
  let actor = { id: 'fixture-bot-actor', kind: 'bot', externalId: 'fixture-bot', name: 'Fixture Companion', homeDeviceId: 'node-fixture' };
  const profile = { name: actor.name, description: '', soul: 'Fixture companion identity', systemPrompt: '', user: '' };
  const preferences = new Map([['companion.profile.v1', { key: 'companion.profile.v1', value: profile, revision: 1 }],
    ['companion.install.v1', { key: 'companion.install.v1', value: { installationId: 'old-install', deviceId: 'desktop-fixture' }, revision: 1 }]]);
  const accountPreferences = new Map();
  const accountPreferenceReads = [];
  const roomId = 'fixture-room', sent = [], settlements = [], failures = [], imported = new Map();
  let roomHistory = [];
  const mirrorWrites = [];
  const automation = { id: 'fixture-daily', name: 'Fixture [daily](https://example.invalid)', cronExpr: '0 9 * * *',
    prompt: 'Document a fixture', preRunHook: { command: 'exit 2' },
    notify: { desktop: true, feishu: false, wecomGroup: false } };
  preferences.set('companion.automation.v1:fixture-daily', {
    key: 'companion.automation.v1:fixture-daily', value: { config: automation, paused: true, originDeviceId: 'node-fixture' }, revision: 1,
  });
  const unavailableKey = 'companion.automation.v1:remote-route';
  const unavailable = { config: { ...automation, id: 'remote-route', name: 'Unsupported route',
    agentDeviceId: 'other-device', model: 'fixture-model' }, paused: false };
  preferences.set(unavailableKey, { key: unavailableKey, value: unavailable, revision: 1 });
  const retired = botProjectMemoryReview({ botId: actor.externalId, displayName: actor.name,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, title: '{{name}} · Review memory' });
  const retiredKey = `companion.automation.v1:${retired.id}`;
  preferences.set(retiredKey, { key: retiredKey, value: { config: retired, paused: false }, revision: 1 });
  preferences.set('companion.project-rules.v1', {
    key: 'companion.project-rules.v1', value: { content: 'Project fixture rules\n' }, revision: 1,
  });
  let executions = [];
  let loseCompletion = false;
  let loseFailure = false;
  let dropMove = false;
  let failProfileSync = false;
  let patchCount = 0;
  let shouldHoldAfterList = false;
  let commitHold;
  let boundaryDuringRoomRead;
  let rejectDate = false;
  let gateQueueWrite = false;
  let refuseNextStart = false;
  let homeClock = 0;
  let failListRead = false;
  let failSourceRead = false;
  let sourceReads = 0;
  let claimRequests = 0;
  let meReads = 0;
  let deviceMismatch = false;
  let projectAutomation = false;
  let retirementPush;
  const pushDuringRetirement = async timing => {
    const push = retirementPush;
    if (!push || push.timing !== timing || push.active) return;
    push.active = true;
    changed([{ type: 'actor.changed' }]);
    await push.started.promise;
    setImmediate(() => push.proceed.resolve());
  };
  const transientRead = () => Object.assign(new Error('SERVICE_UNAVAILABLE'), { status: 503 });
  const log = { warn: (msg, fields) => t.diagnostic(JSON.stringify([msg, fields])), info() {} };
  const request = async (route, _signal, method = 'GET', body, actorId) => {
    if (route === '/me') {
      meReads++;
      return { actor: { id: 'fixture-owner' }, deviceId: deviceMismatch ? 'different-device' : 'node-fixture',
        capabilities: { companionHome: true, directRoomClaim: true, companionDeleteDisposition: 1 } };
    }
    if (route === '/actors') {
      if (rejectDate) throw transientRead();
      if (retirementPush?.active) {
        retirementPush.started.resolve();
        await retirementPush.proceed.promise;
      }
      return [{ ...actor }];
    }
    if (route === `/actors/${actor.id}` && method === 'PATCH') {
      if (Object.hasOwn(body, 'expectedHomeDeviceId')) assert.equal(body.expectedHomeDeviceId, actor.homeDeviceId);
      const moved = Object.hasOwn(body, 'homeDeviceId') && actor.homeDeviceId !== body.homeDeviceId;
      if (moved) actor.homeDeviceId = body.homeDeviceId;
      if (body.disabled === true) actor.disabled = true;
      if (body.disabled === false) {
        actor.disabled = false;
        actor.deleteDisposition = null;
      } else if (body.deleteDisposition === 'purge' || body.deleteDisposition === 'keep_project') {
        actor.deleteDisposition = body.deleteDisposition;
      }
      if (body.disabled === true) await pushDuringRetirement('patch');
      if (moved) {
        patchCount++;
        if (dropMove) throw transientRead();
      }
      return { ...actor };
    }
    if (route === `/actors/${actor.id}/profile` && method === 'POST') {
      if (failProfileSync) throw transientRead();
      actor.name = body.name;
      actor.avatar = body.avatar;
      return {};
    }
    const preferenceStore = actorId === undefined ? accountPreferences : preferences;
    if (route.startsWith('/preferences') && method === 'GET') {
      if (actorId === undefined && route.includes('companion.deleted.v2')) await pushDuringRetirement('marker');
      if (actorId === undefined) accountPreferenceReads.push(route);
      else assert.equal(actorId, actor.id);
      return [...preferenceStore.values()];
    }
    if (route === '/preferences' && method === 'POST') {
      if (actorId !== undefined) assert.equal(actorId, actor.id);
      const value = { key: body.key, value: body.value, revision: (preferenceStore.get(body.key)?.revision ?? 0) + 1 };
      preferenceStore.set(body.key, value);
      return value;
    }
    if (route === '/conversations') return { id: roomId };
    if (route === `/conversations/${roomId}/executions` && method === 'GET') {
      if (failListRead) { failListRead = false; throw transientRead(); }
      if (shouldHoldAfterList) { shouldHoldAfterList = false; commitHold(); }
      boundaryDuringRoomRead?.();
      return executions.map(({ conversation_id, ...row }) => row);
    }
    if (route === '/executions/claim') {
      claimRequests += 1;
      const execution = executions.find(row => row.id === body.executionId && row.status === 'queued');
      assert.equal(body.directRoomVersion, 1);
      assert.match(body.executorId, /^desktop:/);
      if (execution) execution.status = 'running';
      return { execution: execution ? { ...execution } : null };
    }
    if (route.startsWith(`/conversations/${roomId}/messages/`)) {
      sourceReads += 1;
      if (failSourceRead) { failSourceRead = false; throw transientRead(); }
      const id = route.split('/').at(-1);
      return { id, authorId: id === 'invalid-source' ? 'different-human' : 'fixture-owner',
        content: [{ type: 'text', text: `Synthetic input ${id}` }] };
    }
    if (route.startsWith(`/conversations/${roomId}/messages?`) || route.startsWith(`/conversations/${roomId}/search?`)) return roomHistory;
    if (route.startsWith(`/conversations/${roomId}/executions/`) && method === 'POST') {
      if (body.action === 'complete') {
        const execution = executions.find(row => route.endsWith(`/${row.id}`));
        execution.status = 'succeeded';
        settlements.push(body.operationId);
        if (loseCompletion) { loseCompletion = false; throw transientRead(); }
      }
      if (body.action === 'fail') {
        const execution = executions.find(row => route.endsWith(`/${row.id}`));
        execution.status = 'failed';
        failures.push(body.detail);
        if (loseFailure) { loseFailure = false; throw transientRead(); }
      }
      return {};
    }
    if (route === `/conversations/${roomId}/import`) {
      mirrorWrites.push(body.messages ?? []);
      for (const item of body.messages ?? []) imported.set(item.sourceId, item);
      return (body.messages ?? []).map(item => ({ sourceId: item.sourceId, id: item.sourceId }));
    }
    throw new Error(`Unexpected fixture route ${method} ${route}`);
  };
  const hub = createEventHub();
  const projectEvents = [];
  const rosterEvents = [];
  const off = hub.subscribe(event => {
    if (event.type === 'project_aliases_changed') projectEvents.push(event);
    if (event.type === 'companion_roster_changed') rosterEvents.push(event);
  });
  t.after(off);
  const maker = createFakeMaker();
  maker.listAgentSkills = async () => ({ skills: [] });
  let assembly, orca;
  const readSession = createHostSessionReader(botId => assembly?.runtime()?.canRun(botId) === true);
  const companionStart = createHostCompanionStart({
    getMaker: () => maker, getUserName: () => 'Fixture', memoryIndex: async () => '',
    providers: () => [], managedSkills: async () => [], builtinNames: () => new Set(), customServers: async () => [],
    authority: botId => assembly?.runtime()?.canRun(botId) === true,
    reconcile: (id, check) => assembly.local().reconcile(id, check),
  });
  const start = createHostStartOptions({
    modelContext: createHostModelContext({ readGatewayKey: () => null, hasCodexOAuthLogin: () => false,
      codexAccountState: () => ({ authenticated: false }) }),
    logger: log, companion: companionStart,
  });
  const createSession = maker.createSession;
  maker.createSession = async opts => {
    const lifecycleHooks = createHostMakerLifecycleHooks(start, { companion: companionStart, orca, readSessionForRun: readSession });
    try {
      await lifecycleHooks.prepareStartOptions(opts.id, opts);
      const live = await createSession(opts);
      await lifecycleHooks.onStartSucceeded(opts.id, opts);
      return live;
    } catch (error) {
      t.diagnostic(String(error));
      throw error;
    }
  };
  maker.onSent(id => sent.push({ id, text: maker.getSession(id).sent.at(-1) }));
  const persistMessage = createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish(message) {
    assembly?.runtime()?.onMessage(message.sessionId);
  } });
  const buildInput = () => createInputQueue({
    getOwner: getCurrentDbClientSnapshot, readSession,
    createAttachments: ({ assertCurrent }) => createHostAttachments({ getOwner: getCurrentDbClientSnapshot, assertCurrent }),
    mayStartCompanionDispatch: id => assembly?.mayDispatch(id) !== false,
    getMaker: () => maker, getOrca: () => orca, hub, persistMessage,
    getPersistedClientIds: getPersistedInputClientIds, loadQueueSnapshot: loadAgentInputQueueSnapshotState,
    persistQueueSnapshot: (id, rows, orcaStopped) => gateQueueWrite
      ? Promise.reject(new Error('fixture failed after accepting')) : saveAgentInputQueueSnapshot(id, rows, orcaStopped),
    admitLocalRoute: async () => {
      if (refuseNextStart) {
        refuseNextStart = false;
        throw new Error('[UNSUPPORTED_CAPABILITY] Fixture startup refusal');
      }
    },
  });
  let input = buildInput();
  const startOrca = async () => {
    const instance = createHostOrca({
      profileDir: home, ownerDir: home, current: () => current, getMaker: () => maker, input,
      selection: { admitLocalRoute: async () => {}, assertReviewSettingsUnlocked: async () => {}, pendingSwitches: new Map() },
      modelGroups: {}, assertProviderExecutionSupported() {}, readProviderViews: async () => [],
      readClaudeApiKey: () => null, admitPluginEngine: () => assert.fail('A companion does not admit a Worker'),
      selfDeviceId: () => 'node-fixture', remoteInvoke: () => assert.fail('A companion does not invoke a Worker'),
      listDevices: async () => ({ devices: [] }), hasConfirmationChannel: () => false, t: key => key, publish: hub.publish,
    });
    await instance.initialize();
    return instance;
  };
  orca = await startOrca();
  let slowDeletionPlan;
  const scheduler = createHostScheduler({
    teammateProjects: {
      readModelChain: config => assembly.local().readEffectiveBotModelChain(config),
      async captureHome(id) {
        const home = (await assembly?.runtime()?.captureScheduleHome(id)) ?? null;
        const slow = slowDeletionPlan;
        if (slow?.botId === id && home && home !== 'elsewhere') {
          slow.started.resolve();
          await slow.finish.promise;
        }
        return home;
      },
    },
    profileHold: () => input.profileHoldReason(),
    profileHoldGeneration: () => input.profileHoldGeneration(),
    workingDirectory: hostSchedulerWorkingDirectoryPorts(() => input.workingDirectoryRecovery()),
    schedulerQueue: () => input.schedulerQueue(),
    scriptBroker: { async call() { assert.fail('The companion plan only runs a pre-run check'); } },
    async bootstrapSession() { assert.fail('The pre-run check must skip before creating a task'); },
    restoreArchivedSessionForSend: async () => {},
    getManagedWorktreeReadinessForSession: async (_id, dir) =>
      lstat(dir).then((stat) => (stat.isDirectory() ? 'ready' : 'retry'), () => 'retry'),
    ensureAttachedWorktreeReadyForSession: async () => ({ status: 'ready' }),
    listProviders: async () => [],
    agents: () => ['pi'],
    quietArchive: { getLiveSession: () => undefined, lastUserActionAt: () => 0, isBusy: () => false, hasPendingInput: () => false, publish() {} },
    publish() {}, broadcastSessionPatched() {}, logger: log,
  });
  await scheduler.start({ maker, getDb: () => db.drizzle });
  const engine = scheduler.mcp.getScheduler();
  installHostCompanionPackages(home, {
    readOwnerStamp: () => ({ dataOwnerId: owner, ownerGeneration: 1 }),
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
    profileHoldGeneration: () => input.profileHoldGeneration(),
    assertWritable: () => assert.ok(current && !input.profileHoldReason()),
    log,
  }, {
    memory: () => null,
    automationLoader: () => scheduler.companionAutomationLoader,
    automationScheduler: () => scheduler.companionAutomationScheduler,
    credentials: () => null, readCredentials: () => null, isHandedOver: () => true, async resumeImports() {},
  });
  const enqueueMobile = (id, item, options) => createUserInputEnqueue({ getOwner: getCurrentDbClientSnapshot,
    enqueue: createHostCompanionUserInput({ readSession, runtime: () => assembly?.runtime() ?? null, enqueue: input.enqueue }) })(id, item, options);
  const entry = createHostCompanionEntry({ request, selfDeviceId: () => 'node-fixture',
    projectAutomationRestoreIssues: id => assembly?.runtime()?.projectAutomationRestoreIssues(id),
    deleteCompanion: (...args) => assembly.runtime().deleteHere(...args),
    profileHoldGeneration: () => input.profileHoldGeneration(),
    profileHeld: () => input.isHeldForDesktop(), now: () => homeClock + Date.now() });
  const linkUrl = endpoint.replace('http:', 'ws:') + '/api/device-link/ws';
  let holdEnqueueReply;
  let holdRemoveReply;
  const service = createHostService({ profileHold: () => input.profileHoldReason(),
    getSession: (id, ordinaryOnly) => readHostSession(db.drizzle, id, ordinaryOnly), input: {
    enqueue: enqueueMobile, projection: id => input.getProjection(id),
    remove: (...args) => input.remove(...args), resume: id => input.resume(id),
  } });
  const route = normalizeBotModelRoute({ harness, providerId: 'fixture-provider', model: 'fixture-model' });
  const directory = createHostBotProfiles({
    profileDir: home, readEffectiveBotModelChain: async () => [route],
    validateTaskModel: async () => true, closeSession: async () => {}, onChanged() {}, onProjectAliasesChanged() {},
    log, canProvision: () => false, holdGeneration: () => input.profileHoldGeneration(),
    isTurnRunning: id => input.isTurnRunning(id), warnProviderProjection() {},
  });
  const deviceLink = createHostDeviceLink({
    botProfiles: createBotProfilesDeviceLinkBindings({
      botDirectory: directory,
      captureWrite() {
        const hold = input.profileHoldGeneration();
        return () => assert.ok(current && input.profileHoldGeneration() === hold && !input.profileHoldReason());
      },
      captureHome: async id => (await assembly?.runtime()?.captureHome(id))?.assertCurrent ?? null,
      createPorts: guard => ({
        ...createBotPermissionSync({ getMakerIfReady: () => maker, broadcastSessionPatched() {} }, { guard }),
        userDataDir: ownerScopedUserDataPath(), readPrimaryRoute: async () => route,
      }),
      isTurnRunning: id => input.isTurnRunning(id),
    }),
    profileDir: home, version: 'fixture', worktree: createHostWorktreeLifecycle(home),
    sessionInTurn: id => input.isTurnRunning(id),
    getWsUrl: () => linkUrl, getToken: async () => 'synthetic-node-fixture', canRegister: () => current,
    createWebSocket: openSocket,
    subscribe: hub.subscribe, profileHold: () => input.profileHoldReason(),
    inputDelivery: (id, clientIds, supportsUnsent) => input.inputDelivery(id, clientIds, supportsUnsent),
    async invoke(pathname, body, context) {
      const result = await service(pathname, body, context);
      if (pathname === '/api/input/enqueue' && holdEnqueueReply) await holdEnqueueReply();
      if (pathname === '/api/input/remove' && holdRemoveReply) await holdRemoveReply();
      return result;
    },
    companionEntry: entry,
    companionControl: {
      receiveVersion: () => assembly?.receiveVersion() ?? 0,
      active: access => assembly?.runtime()?.control(access) ?? null,
      holdGeneration: () => input.profileHoldGeneration(),
      directory: async () => [{ deviceId: 'next-device', name: 'Next desktop', online: true,
        remoteControlEnabled: true, platform: 'darwin' }],
    },
  });
  const controllers = ['next-device', 'phone-fixture', 'other-account'].map(id => new DeviceLinkClient({
    getWsUrl: () => linkUrl, getToken: async () => `synthetic-${id}`,
    createWebSocket: openSocket,
    getHello: () => ({ platform: id === 'next-device' ? 'darwin' : 'ios', deviceName: id,
      appVersion: 'fixture', remoteControlEnabled: id === 'next-device' }),
  }));
  const [desktop, phone, guest] = controllers;
  desktop.onFrame(frame => {
    if (frame.kind === 'link-open') desktop.sendLinkAccept(frame.src, frame.id, { appVersion: 'fixture', allowlistHash: '' });
    if (frame.kind === 'invoke' && frame.payload.channel === COMPANION_CLOUD_CAPS_CHANNEL)
      desktop.sendInvokeResult(frame.src, frame.id, { ok: true, result: { companionCloud: 5 } });
  });
  const invoke = async (channel, args = [], peer = desktop) => {
    const reply = await peer.invoke('node-fixture', { channel, args }, 12_000)
      .catch(error => { throw new Error(`${channel}: ${error.message}`, { cause: error }); });
    assert.equal(reply.ok, true, JSON.stringify(reply));
    return reply.result;
  };
  const enqueue = (sessionId, item, peer = desktop) => invoke('maker:input:enqueue', [sessionId, item], peer);
  const delivery = (sessionId, ...deliveryClientIds) => invoke('maker:input:get-projection',
    [sessionId, { deliveryClientIds }], phone);
  const cancel = (sessionId, clientId) => invoke('maker:input:remove', [sessionId, clientId, { durableDelivery: true }], phone);
  const retainedMutation = (sessionId, entry, action) => [sessionId, null, {
    unsentInput: { clientId: entry.item.clientId, generation: entry.generation, action },
  }];
  let afterRuntimeClosed;
  const retiredTaskStates = [];
  const createAssembly = () => createHostCompanionAssembly({
    facts: () => ({ owner: activeOwnerScopeKey(), device: 'node-fixture', endpoint, realm: 'cn',
      snapshot: getCurrentDbClientSnapshot(), remoteIdentityReady: true, authenticated: current,
      authClosed: false, graphReady: true, runtimeReady: true, boundaryPending: isAppSessionBoundaryPending() }),
    input: {
      ...input,
      async closeRuntime(id) {
        await input.closeRuntime(id);
        await afterRuntimeClosed?.(id);
      },
    },
    entry, request: (_scope, ...args) => request(...args),
    token: () => 'synthetic-fixture-token', refreshToken: async () => {},
    openSocket: async url => openSocket(url),
    local: () => ({
      profileDir: home, listMcpServers: async () => [],
      readEffectiveBotModelChain: async () => [{ harness, providerId: 'fixture-provider', model: 'fixture-model' }],
      validateTaskModel: async () => true, memory: () => null, remoteControlEnabled: () => true,
      insertHistory: persistMessage, onSessionCreated() {},
      deleteProjectSchedules: scheduler.deleteCompanionProjectSchedules,
      onRetiredTasksChanged(states) { retiredTaskStates.push(...states); },
      onProjectAliasesChanged: () => hub.publish({ type: 'project_aliases_changed' }),
      projectIo: createCompanionProjectIo({
        async prepareProject(id, check) {
          check();
          const dir = path.join(botProfileDir(ownerScopedUserDataPath(), id), 'workspace');
          await mkdir(dir, { recursive: true });
          return dir;
        },
        loader: scheduler.companionAutomationLoader,
        scheduler: scheduler.companionAutomationScheduler,
      }),
    }),
    coordination: {
      listDevices: deviceLink.listCompanionDevices, receiveVersion: deviceLink.getCompanionReceiveVersion, uploadAvatar: async () => { throw new Error('This fixture uses an emoji avatar'); },
    },
    supportsProjectAutomation: () => projectAutomation && scheduler.supportsProjectAutomation(),
    changed: () => hub.publish({ type: 'companion_roster_changed' }), accountPreferenceChanged() {}, accountChangesResumed() {}, log,
  });
  t.after(async () => {
    current = false;
    assembly?.stop();
    try {
      await scheduler.stop();
      await input.dispose();
      await orca.close();
    } finally {
      controllers.forEach(client => client.stop());
      const sockets = [...clientSockets, ...server.clients];
      const closeSockets = () => Promise.all(sockets.map(ws => {
        if (ws.readyState === WebSocket.CLOSED) return;
        return new Promise(resolve => {
          ws.once('close', resolve);
          ws.once('error', () => {});
          ws.terminate();
        });
      }));
      try {
        await Promise.all([deviceLink.stop(), closeSockets()]);
      } finally {
        await new Promise(resolve => server.close(resolve));
        clearCurrentDbClient(db);
        commitVolatileAppSession('signed-out', null, true);
        await db.dispose();
        const closedWatchers = await disposeBotSkillRuntimeCache();
        await rm(home, { recursive: true, force: true });
        if (process.platform === 'win32' && sent.length > 0) {
          assert.ok(closedWatchers > 0, 'teardown awaited the real startup directory watchers');
        }
      }
    }
  });
  assembly = createAssembly();
  t.after(subscribeHostCompanionAuth(hub, authChanged => assembly.refresh(authChanged)));
  commitHold = () => holdHostCompanionProfile(input, 'Fixture profile is held', assembly.stop);
  await deviceLink.setEnabled(true);
  for (const client of controllers) client.start();
  await until(() => deviceLink.state().status === 'online' && controllers.every(client => client.getStatus() === 'online'),
    'Device Link did not start on loopback');
  for (const client of [desktop, phone]) await client.openLink('node-fixture', { controllerName: 'Fixture controller',
    protocolVersion: PROTOCOL_VERSION, appVersion: 'fixture',
    ...(client === phone ? { capabilities: ['unsent-inputs-v1'] } : {}) });
  assert.deepEqual(await invoke(COMPANION_CLOUD_CAPS_CHANNEL), { companionCloud: 2, companionCloudReceive: 0 });
  assert.deepEqual(await invoke(COMPANION_CLOUD_HAND_OVER_CHANNEL, [actor.externalId, 'next-device']),
    { ok: false, code: 'FAILED', handOverFailure: 'HOME_NOT_READY' });
  assert.deepEqual(await invoke(COMPANION_CLOUD_FLUSH_CHANNEL, [actor.externalId]),
    { ok: false, code: 'FAILED', handOverFailure: 'HOME_NOT_READY' });
  projectAutomation = true;
  assert.deepEqual(await invoke(COMPANION_CLOUD_CAPS_CHANNEL), { companionCloud: 2, companionCloudReceive: 0 });
  projectAutomation = false;
  assembly.refresh();
  await until(() => assembly.runtime(), 'Host did not mount the companion runtime');
  runtime = assembly.runtime();
  await until(() => subscribed && runtime.canRun(actor.externalId),
    'Host did not take over the registered actor', INSTALL_FIXTURE_TIMEOUT_MS);
  assert.deepEqual(await invoke(COMPANION_CLOUD_CAPS_CHANNEL), { companionCloud: 2, companionCloudReceive: 3 });
  projectAutomation = true;
  assert.deepEqual(await invoke(COMPANION_CLOUD_CAPS_CHANNEL), { companionCloud: 2, companionCloudReceive: 4 });
  const canonical = opened.db.prepare('SELECT canonical_session_id AS id FROM bot_profiles WHERE id=?').get(actor.externalId)?.id;
  assert.ok(canonical);
  assert.equal(opened.db.prepare('SELECT count(*) AS count FROM bot_session_links WHERE bot_id=? AND session_id=? AND role=?')
    .get(actor.externalId, canonical, 'canonical').count, 1);
  assert.match(await readFile(path.join(botProfileDir(ownerScopedUserDataPath(), actor.externalId), 'SOUL.md'), 'utf8'), /Fixture companion identity/);
  assert.equal(preferences.get('companion.install.v1').value.deviceId, 'node-fixture');
  assert.equal(projectEvents.length, 1, 'the installed project alias emits the same event used by remote sidebars');
  if (ready) return ready({ home, ownerId: owner, canonical, botId: actor.externalId, assembly, maker, input, client: db, enqueue, phone, enqueueMobile, invoke,
    moveHome: async target => { actor.homeDeviceId = target; entry.invalidate(); await runtime.refresh(); },
  });
  await t.test('the Node Host history tools read cloud-only companion messages with caller isolation', async () => {
    const message = { id: 'cloud-only-message', seq: '1', authorId: actor.id,
      createdAt: '2020-01-01T00:00:00Z', content: [{ type: 'text', text: 'room history fixture' }] };
    roomHistory = [message];
    const ownerCurrent = () => current && !isAppSessionBoundaryPending();
    let guest = false;
    const tools = createHostToolService({
      profileDir: home, ownerId: owner, current: ownerCurrent,
      owner: () => ({ dataOwnerId: owner, ownerGeneration: 1 }),
      getSession: id => maker.getSession(id), getGhost: () => null,
      confirmations: createHostConfirmations({ current: ownerCurrent }), t: key => key,
      taskActions: { input: () => ({ key: 'fixture-input', ownerInput: !guest, boundary: 'input' }) },
      companionHistory: {
        getRuntime: botId => assembly.runtime()?.historyRuntime(botId) ?? null,
        isCallerBlocked: () => guest,
      },
    });
    const mcp = tools.providers.find(provider => provider.name === 'cindy_helper')
      .toHostTools({ sessionId: canonical, agentKind: harness, workingDir: home });
    const call = async (name, args) => JSON.parse((await mcp.call(name, args)).content[0].text);
    try {
      const search = { query: 'room history fixture', session_ids: [canonical], roles: [] };
      const get = { session_ids: [canonical], roles: [] };
      const matches = await call('search_chat_history', search);
      assert.equal(matches.ok, true, JSON.stringify(matches));
      assert.deepEqual(matches.hits, []);
      assert.deepEqual(matches.cloud_hits.map(hit => [hit.messageId, hit.sessionId]), [[message.id, canonical]]);
      const page = await call('get_chat_history', get);
      assert.equal(page.ok, true, JSON.stringify(page));
      assert.deepEqual(page.messages.map(row => row.id), [`cloud:${message.id}`]);

      homeClock += 60_001;
      assert.equal(runtime.canRun(actor.externalId), false);
      const staleSearch = await call('search_chat_history', search);
      assert.equal(staleSearch.cloud_incomplete, true);
      assert.equal(staleSearch.cloud_hits, undefined);
      const staleRead = await call('get_chat_history', get);
      assert.equal(staleRead.cloud_incomplete, true);
      assert.deepEqual(staleRead.messages, []);

      guest = true;
      const guestSearch = await call('search_chat_history', search);
      assert.equal(guestSearch.cloud_hits, undefined);
      assert.equal(guestSearch.cloud_incomplete, undefined);
      const guestRead = await call('get_chat_history', get);
      assert.deepEqual(guestRead.messages, []);
      assert.equal(guestRead.cloud_incomplete, undefined);
      guest = false;
      await runtime.refresh();
      const refreshedRead = await call('get_chat_history', get);
      assert.deepEqual(refreshedRead.messages.map(row => row.id), [`cloud:${message.id}`]);
      assert.equal(refreshedRead.cloud_incomplete, undefined);
    } finally {
      roomHistory = [];
      await mcp.close();
      await tools.close();
    }
  });
  const mirrored = text => [...imported.values()].filter(row => row.content?.[0]?.text === text).length;
  const persistWithoutPush = (clientId, text) => persistMessage(canonical, {
    clientId, role: 'assistant', createdAt: Date.now(), content: { text },
  }, { shouldBroadcast: () => false });
  await persistWithoutPush('first-mirror', 'Initial mirror fixture');
  await until(() => mirrored('Initial mirror fixture') === 1, 'start-up mirror did not establish a baseline');
  await persistWithoutPush('local-change-mirror', 'Pending row for local change');
  const localSignals = [];
  const stopLocalSignals = assembly.local().host.onLocalChange(botId => localSignals.push(botId));
  await assembly.local().host.materializer.updateProfile({ id: actor.externalId, name: 'Fixture updated',
    identitySource: 'Fixture companion identity' }, { signal: new AbortController().signal, assertCurrent() {} });
  stopLocalSignals();
  assert.deepEqual(localSignals, [actor.externalId], 'the shared runtime receives local changes without waiting for a sweep');
  assert.equal(projectEvents.length, 2, 'the renamed project alias emits a second invalidation');
  await until(() => mirrored('Pending row for local change') === 1, 'the local profile change must trigger the mirror before its regular sweep');
  assert.equal(mirrorWrites.filter(batch => batch.some(row => row.content?.[0]?.text === 'Pending row for local change')).length, 1);

  executions = [{ id: 'direct-execution', epoch: 1, conversation_id: roomId, source_message_id: 'source',
    bot_id: actor.id, requester_id: 'fixture-owner', status: 'queued' }];
  const hint = { type: 'work.available', data: { work: [
    { botId: actor.id, conversationId: 'group-room' }, { botId: actor.id, conversationId: roomId },
  ] } };
  failListRead = true;
  failSourceRead = true;
  changed([hint]);
  await until(() => sourceReads > 0, 'room work vanished after a transient execution list read');
  const beforeReconnect = subscriptions;
  socket.terminate();
  await until(() => subscriptions > beforeReconnect, 'the actor stream did not reconnect');
  assert.equal(runtime.hasClaimedInput(actor.externalId), true, 'the network bounce keeps the claim in flight');
  const beforeActorChange = meReads;
  changed([{ type: 'actor.changed' }, hint]);
  await until(() => meReads > beforeActorChange, 'actor changes must recheck authority');
  await until(() => sourceReads > 1 || failures.length, 'transient message read did not recover');
  assert.deepEqual(failures, [], 'a transient source fetch must not settle as failed');
  await until(() => settlements.length === 1, 'the original enqueue did not settle');
  await until(() => sent.length === 1, 'accepted companion work did not start a Host turn');
  assert.equal(sent.length, 1);
  assert.equal(claimRequests, 1);
  assert.equal(sent[0].id, canonical);

  const projectDir = teammateWorkspaceDir(ownerScopedUserDataPath(), actor.externalId);
  const [plan] = (await engine.list()).filter(row => row.projectConfigId === automation.id);
  assert.equal(plan?.workingDir, projectDir, 'restores the v4 schedule in the buddy workspace');
  assert.equal(plan?.status, 'paused', 'restores the v4 project schedule pause state');
  assert.equal(plan.notify.desktop, false, 'desktop notification capability only changes the Host execution row');
  assert.equal((await engine.list()).some(row => row.projectConfigId === unavailable.config.id), false);
  const ledgerFile = createHash('sha256').update(`${endpoint}\nfixture-owner`).digest('hex') + '.json';
  const ledger = createCompanionCloudState({ filePath: ownerScopedUserDataPath('companion-cloud', ledgerFile) });
  assert.deepEqual(ledger.bot(actor.externalId)?.automationRestoreIssues, {
    [unavailableKey]: 'agent-location', [retiredKey]: 'retired-review',
  });
  assert.deepEqual(runtime.projectAutomationRestoreIssues(actor.externalId), { [unavailableKey]: 'agent-location' },
    'the Host settings snapshot excludes the internal retirement result before counting and labeling issues');
  const settings = await invoke(REMOTE_RESOURCE_GET_CHANNEL, [{
    ref: { collectionId: 'teammates', kind: 'bot', id: actor.externalId },
    client: { protocolVersion: 1, primitives: ['markdown'], locale: 'zh-CN' },
  }]);
  const automationBlock = settings.blocks.find(block => block.id === 'project-automations');
  assert.match(automationBlock?.fallbackMarkdown ?? '', /云端不发桌面系统通知/);
  assert.match(automationBlock.fallbackMarkdown, /有 1 个计划在这台设备上暂不支持/);
  assert.match(automationBlock.fallbackMarkdown, /暂不支持在其他设备上运行定时任务的 Agent/);
  assert.ok(automationBlock.fallbackMarkdown.includes(String.raw`Fixture \[daily\]\(https\:\/\/example\.invalid\) · 已暂停`));
  assert.match(automationBlock.data.plainText, /Fixture \[daily\]\(https:\/\/example\.invalid\) · 已暂停/);
  assert.doesNotMatch(automationBlock.fallbackMarkdown, /Document a fixture|Unsupported route/);
  assert.equal(await readFile(path.join(projectDir, 'AGENTS.md'), 'utf8'), 'Project fixture rules\n');
  await engine.resume(plan.id);
  const nextFireAt = (await engine.get(plan.id)).nextFireAt;
  assert.ok(nextFireAt);
  const readClock = engine.clock.now;
  engine.clock.now = () => nextFireAt;
  try {
    await engine.tick();
  } finally {
    engine.clock.now = readClock;
  }
  const projectRuns = await engine.listRuns(plan.id, 5);
  assert.deepEqual(projectRuns.map(run => run.status), ['skipped']);
  assert.match(projectRuns[0].resultText, /exit 2|pre.run check/i);
  assert.equal(sent.length, 1, 'exit 2 skipped the restored plan before dispatch');
  await engine.pause(plan.id);
  projectAutomation = false;
  assert.equal((await readSession(canonical, { forHandoff: true })).companionReady, true);
  assert.equal((await readSession(canonical)).agentKind, 'pi');
  const live = maker.getSession(canonical);
  assert.match(live.options.botProfilePrompt, /Fixture companion identity/);
  const finishTurn = () => live.emit({ type: 'done', data: {},
    sessionInstanceId: live.instanceId, sessionTurnGeneration: live.generation });

  homeClock += 60_001;
  assert.equal(runtime.canRun(actor.externalId), false, 'the old registry expired while the first turn was in progress');
  await invoke('maker:input:enqueue', [canonical, { clientId: 'mobile-queued', text: 'Mobile fixture queued during turn' }], phone);
  assert.equal(runtime.canRun(actor.externalId), true, 'mobile send awaited the refreshed home before queue admission');
  assert.deepEqual(await invoke(COMPANION_CLOUD_TARGETS_CHANNEL), [{ deviceId: 'next-device', name: 'Next desktop', online: true }]);
  assert.deepEqual(await invoke(COMPANION_CLOUD_HAND_OVER_CHANNEL, [actor.externalId, 'next-device']), { ok: false, code: 'BUSY' });
  assert.deepEqual(await invoke(COMPANION_CLOUD_FLUSH_CHANNEL, [actor.externalId]), { ok: false, code: 'BUSY' });
  const sideEffectsBeforeMerge = [imported.size, preferences.size, patchCount];
  for (const channel of ['maker:companion-cloud:merge', 'maker:companion-cloud:merge-cindy']) {
    const reply = await desktop.invoke('node-fixture', { channel, args: [actor.externalId, ['other-copy']] });
    assert.equal(reply.ok, false);
    assert.equal(reply.error.code, 'CHANNEL_NOT_ALLOWED');
  }
  assert.deepEqual([imported.size, preferences.size, patchCount], sideEffectsBeforeMerge);
  assert.equal(patchCount, 0);
  homeClock += 60_001;
  finishTurn();
  await until(() => !input.isTurnRunning(canonical), 'the active turn did not settle');
  assert.equal(live.sent.length, 1, 'the expired registry holds the next queued turn');
  assert.deepEqual(input.projection(canonical).pendingQueue.map(item => item.clientId), ['mobile-queued']);
  await runtime.refresh();
  await until(() => live.sent.length === 2, 'queued mobile message was lost');
  finishTurn();
  await until(() => !input.isTurnRunning(canonical), 'second input not settled');
  const rows = () => opened.db.prepare('SELECT client_id FROM messages WHERE session_id=? AND role=?').all(canonical, 'user').map(row => row.client_id);
  assert.deepEqual(rows().sort(), [directRoomClientId('direct-execution', 'source'), 'mobile-queued'].sort());

  loseFailure = true;
  executions.push({ id: 'missing-model', epoch: 1, conversation_id: roomId, source_message_id: 'invalid-source',
    bot_id: actor.id, requester_id: 'fixture-owner', status: 'queued' });
  changed([hint]);
  await until(() => failures.length === 1, 'definite failure response did not settle');
  assert.equal(executions.at(-1).status, 'failed');
  assert.equal(sent.length, 2);
  loseCompletion = true;
  const restored = { id: 'restart-delivery', epoch: 2, conversation_id: roomId, source_message_id: 'source-3',
    bot_id: actor.id, requester_id: 'fixture-owner', status: 'queued' };
  await persistMessage(canonical, { clientId: directRoomClientId(restored.id, restored.source_message_id), role: 'user',
    createdAt: Date.now(), content: { text: 'Persisted before the previous process stopped', images: [], files: [] } });
  executions.push(restored);
  const legacyInputId = 'legacy-desktop-head';
  const legacyInputText = 'Desktop input saved by the old Host';
  const savedTask = await readSession(canonical);
  assembly.stop();
  await input.dispose();
  await orca.close();
  await saveAgentInputQueueSnapshot(canonical, [{
    clientId: legacyInputId, text: legacyInputText, persistedContent: legacyInputText,
    chatMessage: { clientId: legacyInputId, role: 'user', content: legacyInputText },
    model: savedTask.model, workingDir: savedTask.workingDir, effort: '', permissionMode: savedTask.permissionMode,
    createOpts: { agentKind: savedTask.agentKind, model: savedTask.model, workingDir: savedTask.workingDir,
      providerId: savedTask.providerId, permissionMode: savedTask.permissionMode },
    fromDeviceLinkClient: true, hostAcceptedAtMs: Date.now(),
  }]);
  input = buildInput();
  orca = await startOrca();
  subscribed = false;
  assembly = createAssembly();
  assembly.refresh();
  runtime = assembly.runtime();
  await until(() => restored.status === 'succeeded', 'original persisted delivery did not settle after restart');
  assert.equal(settlements.length, 2);
  assert.equal(rows().filter(id => id === directRoomClientId(restored.id, restored.source_message_id)).length, 1);
  assert.equal(sent.length, 2, 'the original client ID is not sent again across restart');
  await until(() => subscribed && runtime.canRun(actor.externalId), 'runtime did not restore after restart');

  const assistantRows = text => opened.db.prepare(`SELECT count(*) AS n FROM messages
    WHERE session_id=? AND role='assistant' AND instr(content, ?) > 0`).get(canonical, text).n;
  const finishInput = async (clientId, text) => {
    const session = maker.getSession(canonical);
    assert.ok(session?.isTurnRunning());
    const turnStamp = { sessionInstanceId: session.instanceId, sessionTurnGeneration: session.generation };
    session.emit({ type: 'text', source: 'pi', data: { text }, ...turnStamp });
    session.emit({ type: 'done', source: 'pi', data: {}, ...turnStamp });
    await until(() => !input.isTurnRunning(canonical) && assistantRows(text) > 0, `Reply missing for ${clientId}`);
    assert.equal(rows().filter(id => id === clientId).length, 1);
    assert.equal(assistantRows(text), 1);
  };
  const restoredHead = await delivery(canonical, legacyInputId);
  assert.equal(restoredHead.queuePaused, true, 'an upgrade keeps the original input available to Continue');
  assert.deepEqual(restoredHead.pendingQueue.map(item => item.clientId), [legacyInputId]);
  assert.equal(restoredHead.inputDeliveryVersion, 1);
  assert.equal((await invoke('maker:input:get-projection', [canonical])).inputDeliveryVersion, 1,
    'the desktop capability probe does not name any input IDs');
  assert.deepEqual(restoredHead.deliveryReceipts, [{ clientId: legacyInputId, state: 'pending' }]);
  assert.equal(rows().includes(legacyInputId), false, 'a read must not resume a paused queue');
  assert.equal(maker.getSession(canonical), null, 'the legacy input needs the Host cold-start lifecycle');
  await invoke('maker:input:resume', [canonical]);
  await until(() => maker.getSession(canonical)?.isTurnRunning(), 'Continue did not dispatch the old input');
  await finishInput(legacyInputId, 'Reply to the saved desktop input');
  await assert.rejects(orca.startTeam(canonical), /does not yet support teammate tasks/);

  const warm = maker.getSession(canonical);
  const phoneItem = { clientId: 'phone-lost-reply', text: 'Phone input after restart', durableDelivery: true };
  const lost = Promise.withResolvers();
  holdEnqueueReply = () => lost.promise;
  try {
    await assert.rejects(phone.invoke('node-fixture', { channel: 'maker:input:enqueue', args: [canonical, phoneItem] }, 1_000),
      { code: 'INVOKE_TIMEOUT', inFlight: true });
    await until(() => warm.isTurnRunning(), 'The Host did not accept the input whose result timed out');
  } finally {
    holdEnqueueReply = undefined;
    lost.resolve();
  }
  assert.equal(maker.getSession(canonical), warm);
  assert.deepEqual((await delivery(canonical, phoneItem.clientId)).deliveryReceipts, [{ clientId: phoneItem.clientId, state: 'accepted' }]);
  assert.equal((await cancel(canonical, phoneItem.clientId)).inputDeliveryCancelled, false, 'the running input already belongs to history');
  await enqueue(canonical, phoneItem, phone);
  await finishInput(phoneItem.clientId, 'Reply to the phone input');
  assert.equal(warm.sent.length, 2, 'a lost result and retry did not dispatch the warm runtime twice');

  const cancelledId = 'cancel-before-enqueue';
  assert.equal((await cancel(canonical, cancelledId)).inputDeliveryCancelled, true);
  await enqueue(canonical, { clientId: cancelledId, text: 'Cancelled before delivery', durableDelivery: true }, phone);
  const queuedId = 'cancel-pending-input';
  await input.setInteractionLock(canonical, 'fixture-hold-cancel', true);
  try {
    await enqueue(canonical, { clientId: queuedId, text: 'Cancelled while queued', durableDelivery: true }, phone);
    assert.deepEqual((await delivery(canonical, queuedId)).deliveryReceipts, [{ clientId: queuedId, state: 'pending' }]);
    assert.equal((await cancel(canonical, queuedId)).inputDeliveryCancelled, true);
  } finally {
    await input.setInteractionLock(canonical, 'fixture-hold-cancel', false);
  }
  assert.deepEqual((await delivery(canonical, cancelledId, queuedId)).deliveryReceipts,
    [cancelledId, queuedId].map(clientId => ({ clientId, state: 'removed' })));
  assert.ok(!rows().includes(cancelledId) && !rows().includes(queuedId));

  await input.closeRuntime(canonical);
  refuseNextStart = true;
  const abandonedId = 'phone-pre-dispatch-failure';
  await enqueue(canonical, { clientId: abandonedId, text: 'Phone input that cannot start', durableDelivery: true }, phone);
  await until(() => input.projection(canonical).recovery?.clientId === abandonedId, 'The failed send did not return to the queue head');
  const freshDesktopId = 'desktop-after-failed-head';
  await enqueue(canonical, { clientId: freshDesktopId, text: 'Desktop sends a new input' });
  await until(() => maker.getSession(canonical)?.isTurnRunning(), 'The replacement desktop input was not dispatched');
  await finishInput(freshDesktopId, 'Reply to the replacement desktop input');
  const retained = await delivery(canonical, abandonedId);
  assert.deepEqual(retained.deliveryReceipts, [{ clientId: abandonedId, state: 'pending' }]);
  assert.deepEqual(retained.unsentInputs.map(entry => entry.item.clientId), [abandonedId]);
  const legacy = await invoke('maker:input:get-projection', [canonical, { deliveryClientIds: [abandonedId] }]);
  assert.deepEqual(legacy.deliveryReceipts, [{ clientId: abandonedId, state: 'removed' }]);
  assert.equal(legacy.unsentInputs, undefined);
  const legacyAction = await desktop.invoke('node-fixture', {
    channel: 'maker:input:remove', args: retainedMutation(canonical, retained.unsentInputs[0], 'retry'),
  });
  assert.equal(legacyAction.ok, false);
  assert.match(legacyAction.error.message, /PERMISSION_DENIED/);
  assert.equal(rows().includes(abandonedId), false);

  const retainedMediaId = 'retained-media-after-restart';
  const picture = path.join(home, 'fixture.png');
  const pixels = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=', 'base64');
  await writeFile(picture, pixels);
  await input.closeRuntime(canonical);
  refuseNextStart = true;
  await enqueue(canonical, { clientId: retainedMediaId, text: 'Unsent image', durableDelivery: true,
    files: [{ path: picture, name: 'fixture.png', category: 'image', ext: '.png' }],
    persistedContent: JSON.stringify({ text: 'Unsent image', images: [{ url: picture }], files: [] }),
  }, phone);
  await until(() => input.projection(canonical).recovery?.clientId === retainedMediaId, 'Expected attachment input to fail before dispatch');
  await enqueue(canonical, { clientId: 'after-unsent-image', text: 'New text after an unsent image' });
  await until(() => maker.getSession(canonical)?.isTurnRunning(), 'Expected the subsequent text to dispatch');
  await finishInput('after-unsent-image', 'Reply following the unsent image');
  const mediaRefs = () => opened.db.prepare(`SELECT id FROM media_refs WHERE ref_id = ? AND ref_kind = 'session-attachment'`).all(canonical);
  assert.equal(mediaRefs().length, 1, 'retaining the head keeps its managed image reference');

  const historyTask = 'companion-history-task';
  opened.db.prepare(`INSERT INTO sessions (id,source,status,working_dir,agent_kind,model,created_at,updated_at)
    SELECT ?,source,status,working_dir,agent_kind,model,created_at,updated_at FROM sessions WHERE id=?`).run(historyTask, canonical);
  opened.db.prepare(`INSERT INTO bot_session_links (id,bot_id,session_id,role,created_at)
    VALUES (?,?,?,'history',?)`).run('historical-link', actor.externalId, historyTask, Date.now());
  const refused = async (sessionId, clientId, peer = phone, target = 'node-fixture') => {
    const result = await peer.invoke(target, { channel: 'maker:input:enqueue',
      args: [sessionId, { clientId, text: 'Must be refused', durableDelivery: true }] }, 5_000);
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.doesNotMatch(result.error?.message ?? '', /does not yet support teammate tasks/);
    assert.ok(!rows().includes(clientId));
    assert.ok(!(await loadAgentInputQueueSnapshotState(sessionId)).items.some(item => item.clientId === clientId));
    return result;
  };
  await refused(historyTask, 'non-canonical-input');
  await refused(canonical, 'other-owner-input', guest, providerShareHostPeer('fixture-share', 'node-fixture'));

  const hiddenAt = Date.now();
  const setProfileHidden = opened.db.prepare('UPDATE bot_profiles SET hidden_at=? WHERE id=?');
  setProfileHidden.run(hiddenAt, actor.externalId);
  assert.equal(await readSession(canonical, { forHandoff: true }), null);
  await input.closeRuntime(canonical);
  const hiddenInput = { clientId: 'hidden-companion-input', text: 'Reply to this hidden companion input' };
  await enqueue(canonical, hiddenInput);
  await until(() => maker.getSession(canonical)?.isTurnRunning(), 'The hidden companion did not receive its input');
  await finishInput(hiddenInput.clientId, 'Reply from the hidden companion');
  assert.equal(opened.db.prepare('SELECT hidden_at FROM bot_profiles WHERE id=?').get(actor.externalId).hidden_at, hiddenAt);
  await refused(historyTask, 'hidden-companion-history-input');
  setProfileHidden.run(null, actor.externalId);

  const authorization = await runtime.captureHome(actor.externalId);
  assert.ok(authorization);
  const queueBefore = rows();
  homeClock += 5_001;
  rejectDate = true;
  assert.equal(runtime.canRun(actor.externalId), true);
  assert.equal(await runtime.captureScheduleHome(actor.externalId), null);
  homeClock += 60_001;
  assert.equal(runtime.canRun(actor.externalId), false, 'an expired owner snapshot cannot start another turn');
  assert.equal((await readSession(canonical)).companionReady, false);
  await runtime.refresh();
  assert.equal(runtime.canRun(actor.externalId), false, 'failed registry refresh does not authorize a new round');
  assert.equal(await runtime.captureScheduleHome(actor.externalId), null);
  rejectDate = false;
  await runtime.refresh();
  assert.equal(runtime.canRun(actor.externalId), true);

  const listCompanions = () => invoke(REMOTE_RESOURCE_LIST_CHANNEL,
    [{ client: { protocolVersion: 1, primitives: [], locale: 'en' }, collectionId: 'teammates' }]);
  assert.equal((await listCompanions()).items.length, 1);
  const beforeBlocked = rosterEvents.length;
  deviceMismatch = true;
  homeClock += 60_001;
  await runtime.refresh();
  assert.ok(rosterEvents.length > beforeBlocked, 'a definitive mismatch invalidates the controller roster');
  assert.equal((await listCompanions()).items.length, 0);
  assert.equal(runtime.canRun(actor.externalId), false);
  const blockedReads = meReads;
  deviceMismatch = false;
  await runtime.refresh();
  assert.equal((await listCompanions()).items.length, 0);
  assert.equal(meReads, blockedReads, 'ordinary roster reads do not restart a blocked identity');
  hub.publish({ type: 'auth_changed' });
  await until(() => runtime.canRun(actor.externalId), 'the Host auth event did not recheck the identity');
  assert.equal((await listCompanions()).items.length, 1);

  const fresh = await runtime.captureHome(actor.externalId);
  await runDeviceLinkInvokeContext({ channel: 'maker:input:enqueue', controllerDeviceId: 'shared-task-guest', sharedTask: true }, async () => {
    const send = createHostCompanionUserInput({ readSession, runtime: () => assembly.runtime(), enqueue: input.enqueue });
    await assert.rejects(send(canonical, { clientId: 'visitor', text: 'fixture' }), error => error.code === 'PERMISSION_DENIED');
    await assert.rejects(input.enqueueCompanion(canonical, { clientId: 'visitor', text: 'fixture' }, fresh.assertCurrent),
      error => error.code === 'PERMISSION_DENIED');
  });

  await input.setInteractionLock(canonical, 'fixture-persist-boundary', true);
  gateQueueWrite = true;
  await assert.rejects(input.enqueueCompanion(canonical, { clientId: 'started-unconfirmed', text: 'fixture' }, fresh.assertCurrent),
    /DELIVERY_UNKNOWN/);
  gateQueueWrite = false;
  assert.deepEqual(rows(), queueBefore, 'a started acceptance fault is unknown before vendor dispatch');
  await input.clearSession(canonical);

  shouldHoldAfterList = true;
  changed([hint]);
  await until(() => input.isHeldForDesktop(), 'the profile hold did not take effect');
  assert.equal(assembly.runtime(), null);
  assert.throws(() => fresh.assertCurrent(), /home changed/);
  assert.equal(await input.releaseDesktopHold(), true);
  assembly.refresh();
  runtime = assembly.runtime();
  await until(() => runtime.canRun(actor.externalId), 'profile-release did not restart the runtime');
  const dispatchedBeforeReplay = sent.length;
  await enqueue(canonical, phoneItem, phone);
  assert.deepEqual((await delivery(canonical, phoneItem.clientId)).deliveryReceipts, [{ clientId: phoneItem.clientId, state: 'accepted' }]);
  assert.equal(rows().filter(id => id === phoneItem.clientId).length, 1);
  assert.equal(assistantRows('Reply to the phone input'), 1);
  assert.equal(sent.length, dispatchedBeforeReplay, 'a rebuilt queue must deduplicate against history');
  await enqueue(canonical, { clientId: abandonedId, text: 'A stale automatic retry', durableDelivery: true }, phone);
  const reloaded = await delivery(canonical, abandonedId);
  assert.deepEqual(reloaded.deliveryReceipts, [{ clientId: abandonedId, state: 'pending' }]);
  assert.equal(reloaded.unsentInputs[0].generation, retained.unsentInputs[0].generation);
  assert.equal(reloaded.unsentInputs[0].item.text, 'Phone input that cannot start');
  assert.equal(rows().includes(abandonedId), false, 'restoring or replaying enqueue must leave the row unsent');
  const mediaEntry = reloaded.unsentInputs.find(entry => entry.item.clientId === retainedMediaId);
  assert.ok(mediaEntry && mediaRefs().length === 1);
  assert.equal((await invoke('maker:input:remove', retainedMutation(canonical, mediaEntry, 'delete'), phone)).inputDeliveryCancelled, true);
  await until(() => mediaRefs().length === 0, 'Delete should release the restored attachment ownership');
  assert.deepEqual(await readFile(picture), pixels);
  const retry = retainedMutation(canonical, reloaded.unsentInputs[0], 'retry');
  const lostRetry = Promise.withResolvers();
  holdRemoveReply = () => lostRetry.promise;
  try {
    await assert.rejects(phone.invoke('node-fixture', { channel: 'maker:input:remove', args: retry }, 1_000),
      { code: 'INVOKE_TIMEOUT', inFlight: true });
  } finally {
    holdRemoveReply = undefined;
    lostRetry.resolve();
  }
  await until(() => maker.getSession(canonical)?.isTurnRunning(), 'Explicit retry was not dispatched');
  await invoke('maker:input:remove', retry, phone);
  const lateDelete = await invoke('maker:input:remove', retainedMutation(canonical, reloaded.unsentInputs[0], 'delete'), phone);
  assert.equal(lateDelete.inputDeliveryCancelled, false, 'delete must lose once retry owns the generation');
  await finishInput(abandonedId, 'Reply to the retained phone input');
  const acceptedRetry = await delivery(canonical, abandonedId);
  assert.deepEqual(acceptedRetry.deliveryReceipts, [{ clientId: abandonedId, state: 'accepted' }]);
  assert.equal(acceptedRetry.unsentInputs, undefined);

  const retainedIds = [];
  for (let index = 0; index < 5; index++) {
    await input.closeRuntime(canonical);
    refuseNextStart = true;
    const clientId = `retained-${index}`;
    retainedIds.push(clientId);
    await enqueue(canonical, { clientId, text: `Unsent message ${index}`, durableDelivery: true }, phone);
    await until(() => input.projection(canonical).recovery?.clientId === clientId, 'Expected a pre-dispatch refusal');
    const replacementId = `replacement-${index}`;
    await enqueue(canonical, { clientId: replacementId, text: `Replacement ${index}` });
    await until(() => maker.getSession(canonical)?.isTurnRunning(), 'Expected the replacement turn');
    await finishInput(replacementId, `Reply to replacement ${index}`);
  }
  const capped = await delivery(canonical, ...retainedIds);
  assert.deepEqual(capped.unsentInputs.map(entry => entry.item.clientId), retainedIds.slice(1));
  assert.deepEqual(capped.deliveryReceipts, retainedIds.map((clientId, index) => ({
    clientId, state: index === 0 ? 'removed' : 'pending',
  })));
  const deleted = capped.unsentInputs.at(-1);
  assert.equal((await invoke('maker:input:remove', retainedMutation(canonical, deleted, 'delete'), phone)).inputDeliveryCancelled, true);
  await invoke('maker:input:remove', retainedMutation(canonical, deleted, 'retry'), phone);
  await enqueue(canonical, { clientId: deleted.item.clientId, text: 'Must not run after delete', durableDelivery: true }, phone);
  await enqueue(canonical, { clientId: retainedIds[0], text: 'Must not run after eviction', durableDelivery: true }, phone);
  assert.deepEqual((await delivery(canonical, deleted.item.clientId, retainedIds[0])).deliveryReceipts,
    [deleted.item.clientId, retainedIds[0]].map(clientId => ({ clientId, state: 'removed' })));
  assert.ok(retainedIds.every(clientId => !rows().includes(clientId)));
  assert.equal(input.isTurnRunning(canonical), false);
  const afterHold = await runtime.captureHome(actor.externalId);
  const claimsBeforeSwitch = claimRequests;
  const staged = { id: 'switch-boundary', epoch: 1, conversation_id: roomId, source_message_id: 'unsent-source',
    bot_id: actor.id, requester_id: 'fixture-owner', status: 'queued' };
  let release;
  boundaryDuringRoomRead = () => {
    boundaryDuringRoomRead = undefined;
    release = beginAppSessionBoundary();
    hub.publish({ type: 'auth_changed' });
  };
  executions.push(staged);
  changed([hint]);
  try {
    await until(() => release && assembly.runtime() === null, 'an account boundary must retire the assembly mid-scan');
    assert.throws(() => afterHold.assertCurrent(), /home changed/);
    assert.equal(claimRequests, claimsBeforeSwitch);
    assert.equal(staged.status, 'queued');
  } finally {
    executions = executions.filter(row => row !== staged);
    release?.();
  }
  assembly.refresh();
  runtime = assembly.runtime();
  await until(() => runtime.canRun(actor.externalId), 'initial owner did not return');
  assert.deepEqual(await invoke(COMPANION_CLOUD_FLUSH_CHANNEL, [actor.externalId]), { ok: true });
  opened.db.prepare('UPDATE bot_profiles SET display_name=? WHERE id=?').run('Fixture rename', actor.externalId);
  await invoke('maker:input:enqueue', [canonical, { clientId: 'handover-stop', text: 'Stop before moving' }], phone);
  await until(() => maker.getSession(canonical)?.isTurnRunning(), 'the explicit stop fixture did not start');
  const stopped = maker.getSession(canonical);
  failProfileSync = true;
  assert.equal((await invoke(COMPANION_CLOUD_HAND_OVER_CHANNEL, [actor.externalId, 'next-device', { whenBusy: 'stop' }])).ok, false);
  assert.equal(stopped.aborted, 1, 'uses the explicit input stop once before synchronizing');
  assert.equal(actor.homeDeviceId, 'node-fixture', 'a failed profile sync preserves the old home');
  assert.equal(patchCount, 0);
  failProfileSync = false;
  await invoke('maker:input:enqueue', [canonical, { clientId: 'handover-active', text: 'First hand-over turn' }], phone);
  await until(() => maker.getSession(canonical)?.isTurnRunning(), 'the hand-over fixture did not start');
  const last = maker.getSession(canonical);
  await invoke('maker:input:enqueue', [canonical, { clientId: 'handover-queued', text: 'Next hand-over turn' }], phone);
  dropMove = true;
  const resultInFlight = invoke(COMPANION_CLOUD_HAND_OVER_CHANNEL, [actor.externalId, 'next-device', { whenBusy: 'wait' }]);
  assert.equal(patchCount, 0);
  last.emit({ type: 'done', data: {}, sessionInstanceId: last.instanceId, sessionTurnGeneration: last.generation });
  await until(() => last.sent.some(text => JSON.stringify(text).includes('Next hand-over turn')) && last.isTurnRunning(),
    'wait must drain the old queue');
  last.emit({ type: 'done', data: {}, sessionInstanceId: last.instanceId, sessionTurnGeneration: last.generation });
  const result = await resultInFlight;
  assert.equal(result.ok, false, 'the caller cannot assume the compare-and-set was acknowledged');
  assert.equal(actor.homeDeviceId, 'next-device');
  assert.equal(patchCount, 1, 'an unknown move reads the current home without replaying compare-and-set');
  for (const [id, text] of [['handover-active', 'First hand-over turn'], ['handover-queued', 'Next hand-over turn']]) {
    assert.equal(rows().filter(row => row === id).length, 1);
    assert.equal([...imported.values()].filter(row => row.content?.[0]?.text === text).length, 1, 'flush precedes changing the home');
  }
  assert.equal(runtime.canRun(actor.externalId), false);
  assert.equal(await runtime.captureHome(actor.externalId), null);
  await runtime.refresh();
  assert.equal(await runtime.captureScheduleHome(actor.externalId), 'elsewhere');
  await refused(canonical, 'input-after-home-move');
  assert.deepEqual(preferences.get(unavailableKey)?.value, unavailable, 'hand-back leaves the skipped declaration intact');
  assert.deepEqual(preferences.get('companion.automation.v1:fixture-daily')?.value.config.notify, automation.notify,
    'hand-back leaves desktop notifications enabled on the portable definition');

  const profileRow = id => opened.db.prepare('SELECT status, canonical_session_id FROM bot_profiles WHERE id=?').get(id);
  const taskHistory = id => opened.db.prepare('SELECT id, role, content FROM messages WHERE session_id=? ORDER BY id').all(id);
  const deleteFixture = async (id = actor.externalId) => {
    const { canonical_session_id: taskId } = profileRow(id) ?? {};
    const task = opened.db.prepare('SELECT status, source FROM sessions WHERE id=?');
    const dir = teammateWorkspaceDir(ownerScopedUserDataPath(), id);
    const definitionPath = path.join(dir, '.cindy', 'automations', 'schedules.json');
    const schedule = (await engine.list()).find(row => row.workingDir === dir && row.projectConfigId === automation.id);
    assert.ok(taskId && schedule, 'installed fixture needs its original task and project schedule');
    await lstat(definitionPath);
    return { taskId, scheduleId: schedule.id, dir, definitionPath, task };
  };
  const blankTask = { status: 'deleted', source: 'desktop' };
  const assertClean = async (id, fixture, expectedTask = { status: 'deleted', source: 'desktop' }) => {
    await until(() => !profileRow(id), 'a retired Host profile was not removed');
    assert.equal(opened.db.prepare('SELECT count(*) AS count FROM bot_session_links WHERE bot_id=?').get(id).count, 0);
    assert.deepEqual(fixture.task.get(fixture.taskId), expectedTask);
    await until(() => retiredTaskStates.some(state => state.id === fixture.taskId), 'retired task was not announced');
    assert.deepEqual(
      retiredTaskStates.find(state => state.id === fixture.taskId),
      { id: fixture.taskId, ...expectedTask },
      'retired-task announcement must carry each task\'s committed state and source',
    );
    const { items } = await loadAgentInputQueueSnapshotState(fixture.taskId);
    assert.equal(items.filter(item => !item.unsentGeneration).length, 0, 'archiving leaves no runnable input');
    assert.equal(opened.db.prepare('SELECT count(*) AS count FROM schedules WHERE id=?').get(fixture.scheduleId).count, 0);
    assert.equal(opened.db.prepare('SELECT count(*) AS count FROM schedule_runs WHERE schedule_id=?').get(fixture.scheduleId).count, 0);
    await assert.rejects(lstat(fixture.dir), { code: 'ENOENT' });
    await assert.rejects(lstat(fixture.definitionPath), { code: 'ENOENT' });
    await assert.rejects(lstat(botProfileDir(ownerScopedUserDataPath(), id)), { code: 'ENOENT' });
  };
  const actorChanged = [{ type: 'actor.changed' }];
  const installDeletionFixture = async id => {
    actor = { id: `${id}-actor`, externalId: id, kind: 'bot', name: id, homeDeviceId: 'node-fixture' };
    preferences.set('companion.profile.v1', { key: 'companion.profile.v1', value: { ...profile, name: id }, revision: 1 });
    preferences.set('companion.install.v1', { key: 'companion.install.v1',
      value: { installationId: 'old-install', deviceId: 'desktop-fixture' }, revision: 1 });
    imported.clear();
    dropMove = false;
    changed(actorChanged);
    await until(() => runtime.canRun(id),
      'Host did not install the deletion fixture', INSTALL_FIXTURE_TIMEOUT_MS);
    return deleteFixture(id);
  };
  const retireAtDesktop = async () => {
    const desktopActor = { ...actor };
    const desktopRuntime = startCompanionCloud({
      api: (route, method, body, actorId) => request(route, undefined, method, body, actorId),
      endpoint, humanActorId: 'fixture-owner', selfDeviceId: 'next-device',
      current: () => current, actors: () => [desktopActor], bots: () => [], initialKick: false,
      host: {
        homes: createCompanionHomeRegistry(),
        openState: () => createCompanionCloudState({ filePath: path.join(home, 'desktop-cloud-state.json') }),
        async readValues() { return []; },
        async canonicalSession() { return null; },
        async rowsAfter() { return []; },
        async latestRows() { return []; },
        async deliverToCanonical() { throw new Error('Unexpected delivery to the desktop fixture'); },
      },
    });
    try { await desktopRuntime.retire(desktopActor.externalId); }
    finally { desktopRuntime.dispose(); }
  };

  await t.test('deletes the old Host copy after an online hand-back', async () => {
    const id = actor.externalId;
    const fixture = await deleteFixture();
    const history = taskHistory(fixture.taskId);
    assert.ok(history.length > 0);
    const unsent = (await loadAgentInputQueueSnapshotState(fixture.taskId)).items.filter(item => item.unsentGeneration);
    assert.ok(unsent.length > 0, 'the existing recovery fixture has user content kept outside the runnable queue');
    const projectTaskId = 'fixture-project-task';
    const workingDir = path.join(fixture.dir, 'nested');
    await mkdir(workingDir);
    assert.equal((await engine.listRuns(fixture.scheduleId, 5)).length, 1);
    await db.drizzle.insert(sessions).values({
      id: projectTaskId, title: 'Project task', source: 'desktop', agentKind: 'pi',
      model: 'fixture-model', providerId: 'fixture-provider', workingDir, createdAt: 1, updatedAt: 1,
    });
    let lateInput;
    afterRuntimeClosed = async taskId => {
      if (taskId !== projectTaskId) return;
      lateInput = await phone.invoke('node-fixture', { channel: 'maker:input:enqueue',
        args: [projectTaskId, { clientId: 'late-project-input', text: 'Must be refused during deletion' }] }, 5_000);
    };
    setSessionRouteLockImplementation(withSendToSessionLock);
    try {
      dropMove = false;
      await retireAtDesktop();
      changed(actorChanged);
      await assertClean(id, fixture);
      assert.equal(await disposeBotSkillRuntimeCache(), 0,
        'deleting the companion already closed its startup directory watchers');
      assert.deepEqual(taskHistory(fixture.taskId), [], 'default purge clears companion chat history');
      assert.deepEqual((await loadAgentInputQueueSnapshotState(fixture.taskId)).items, [],
        'default purge clears queued and unsent messages');
      assert.equal(lateInput?.ok, false, JSON.stringify(lateInput));
      assert.equal(remoteInputRefusal(lateInput.error?.message ?? ''), 'taskInactive');
      assert.ok(!(await loadAgentInputQueueSnapshotState(projectTaskId)).items.some(item => item.clientId === 'late-project-input'));
      assert.ok(!sent.some(item => item.id === projectTaskId));
      assert.equal(maker.getSession(projectTaskId), null);
      assert.deepEqual(fixture.task.get(projectTaskId), { status: 'deleted', source: 'desktop' });
    } finally {
      afterRuntimeClosed = undefined;
      setSessionRouteLockImplementation(null);
    }
  });

  const readDeletionAction = async (id, peer = desktop) => {
    const ref = { collectionId: 'teammates', kind: 'bot', id };
    const client = { protocolVersion: 1, primitives: ['markdown', 'action'], locale: 'en' };
    const resource = await invoke(REMOTE_RESOURCE_GET_CHANNEL, [{ ref, client }], peer);
    const action = resource.blocks?.find(block => block.id === 'delete');
    assert.ok(action?.data.actionId, 'the existing settings page must have a Delete Buddy action');
    return { collectionId: 'teammates', resourceRef: ref, actionId: action.data.actionId, client };
  };

  for (const timing of ['patch', 'marker']) await t.test(`deletes through remote settings when a change arrives during ${timing}`, async () => {
    const id = `delete-at-primary-${timing}`;
    const fixture = await installDeletionFixture(id);
    const action = await readDeletionAction(id);
    assert.equal((await phone.invoke('node-fixture', {
      channel: REMOTE_RESOURCE_INVOKE_CHANNEL, args: [{ ...action, input: {} }],
    }, 3500)).ok, false, 'another controller cannot use the deletion grant');
    assert.equal(actor.disabled, undefined);
    await input.setInteractionLock(fixture.taskId, 'retire-queue', true);
    const item = { clientId: 'retire-pending-input', text: 'Do not dispatch after retirement', durableDelivery: true };
    await enqueue(fixture.taskId, item, phone);
    assert.deepEqual((await delivery(fixture.taskId, item.clientId)).deliveryReceipts, [
      { clientId: item.clientId, state: 'pending' },
    ]);
    const granted = await readDeletionAction(id);
    retirementPush = { timing, active: false, started: Promise.withResolvers(), proceed: Promise.withResolvers() };
    try {
      const receipt = await invoke(REMOTE_RESOURCE_INVOKE_CHANNEL, [{ ...granted, input: {} }]);
      assert.ok(receipt.effects.some(effect => effect.kind === 'refresh-collection'));
      assert.equal(receipt.effects.find(effect => effect.kind === 'toast')?.message.fallback, 'Buddy deleted');
      assert.equal(actor.disabled, true);
      assert.equal(profileRow(id), undefined, 'the action confirms cleanup before replying');
      await assertClean(id, fixture);
    } finally {
      retirementPush.proceed.resolve();
      retirementPush = undefined;
    }
  });

  await t.test('acknowledges deletion while a running project plan drains and then finishes cleanup', async () => {
    const id = 'delete-with-running-plan';
    const fixture = await installDeletionFixture(id);
    const action = await readDeletionAction(id, phone);
    const slow = { botId: id, started: Promise.withResolvers(), finish: Promise.withResolvers() };
    slowDeletionPlan = slow;
    const run = engine.runNow(fixture.scheduleId);
    try {
      await Promise.race([slow.started.promise, run.then(() => assert.fail('project run did not reach its home check'))]);
      assert.equal((await engine.listRuns(fixture.scheduleId, 1))[0]?.status, 'running');

      const receipt = await phone.invoke('node-fixture', {
        channel: REMOTE_RESOURCE_INVOKE_CHANNEL, args: [{ ...action, input: { confirmName: id } }],
      }, 4_500);
      assert.equal(receipt.ok, true, JSON.stringify(receipt));
      assert.ok(receipt.result.effects.some(effect => effect.kind === 'refresh-collection'));
      assert.match(receipt.result.effects.find(effect => effect.kind === 'toast')?.message.fallback ?? '', /completed with cleanup warnings/);
      assert.equal(actor.disabled, true);
      assert.equal(profileRow(id)?.status, 'archived');
      assert.ok(await engine.get(fixture.scheduleId), 'the schedule is still draining at acknowledgment');
      await lstat(fixture.definitionPath);
      const read = await phone.invoke('node-fixture', { channel: REMOTE_RESOURCE_GET_CHANNEL,
        args: [{ ref: action.resourceRef, client: action.client }] }, 3_500);
      assert.equal(read.ok, false, 'the delete receipt does not make the archived profile readable');
      assert.match(read.error?.message ?? '', /NOT_FOUND/);
      await refused(fixture.taskId, 'input-while-retired-cleanup-is-pending');
    } finally {
      slow.finish.resolve();
      slowDeletionPlan = undefined;
      await run;
    }
    await assertClean(id, fixture, blankTask);
  });

  await t.test('cleans an already archived copy on startup after offline retirement', async () => {
    const id = 'delete-while-offline';
    const fixture = await installDeletionFixture(id);
    assert.equal((await invoke(COMPANION_CLOUD_HAND_OVER_CHANNEL, [id, 'next-device'])).ok, true);
    await db.tx('bots.retireCloudCopy', { botId: id, at: Date.now() });
    assembly.stop();
    dropMove = true;
    await assert.rejects(retireAtDesktop(), { status: 503 });
    dropMove = false;
    assert.equal(actor.disabled, true, 'Chat Server committed before the reply was lost');
    assert.equal(actor.homeDeviceId, null);
    assert.equal(profileRow(id).status, 'archived');
    assert.equal(fixture.task.get(fixture.taskId).status, 'active');
    await lstat(fixture.definitionPath);
    entry.invalidate();
    assembly.refresh();
    runtime = assembly.runtime();
    await assertClean(id, fixture, blankTask);
  });

  await t.test('a merged Cindy source on Host keeps its profile, task and project files', async () => {
    const id = 'merge-source';
    const fixture = await installDeletionFixture(id);
    await enqueue(fixture.taskId, { clientId: 'merge-source-startup', text: 'Warm startup directory watchers' });
    await until(() => maker.getSession(fixture.taskId)?.isTurnRunning(), 'merged source did not start a turn');
    const mergeLive = maker.getSession(fixture.taskId);
    mergeLive.emit({ type: 'done', data: {}, sessionInstanceId: mergeLive.instanceId, sessionTurnGeneration: mergeLive.generation });
    await until(() => !input.isTurnRunning(fixture.taskId), 'merged source turn did not settle');
    const key = `companion.deleted.v1:${actor.id}`;
    accountPreferences.set(key, { key, value: actor.id, revision: 1 });
    const markerReads = accountPreferenceReads.length;
    const originalDefinition = await readFile(fixture.definitionPath, 'utf8');
    const originalTask = fixture.task.get(fixture.taskId);
    const memory = path.join(fixture.dir, '.cindy', 'memory', 'merge-source.md');
    await mkdir(path.dirname(memory), { recursive: true });
    await writeFile(memory, 'Original source memory');
    const { merged } = await mergeCompanionsInto({
      api: (route, method, body, actorId) => request(route, undefined, method, body, actorId),
      host: {
        async readMemory() { return null; },
        async restoreMemory() {},
        async readSkill() { return null; },
        async saveSkill() {},
        async applyAutomations() {},
        async mergeProjectRules() {},
      },
      keep: { id: 'kept-actor', externalId: 'kept-cindy', name: 'Kept Cindy' },
      from: [{ ...actor }],
      humanActorId: 'fixture-owner',
      roomOf: async () => roomId,
      importHistory: async () => {},
      fence: { assertCurrent: () => assert.ok(current) },
    });
    assert.equal(merged, 1);
    assert.equal(actor.homeDeviceId, 'node-fixture');
    assert.equal(actor.disabled, true);
    changed(actorChanged);
    await until(() => !runtime.canRun(id) && profileRow(id)?.status !== 'active', 'Host did not demote the merged source');
    assert.ok((await engine.list()).some(schedule => schedule.id === fixture.scheduleId), 'merge must retain the source schedule');
    assert.equal(await readFile(fixture.definitionPath, 'utf8'), originalDefinition);
    assert.equal(await readFile(memory, 'utf8'), 'Original source memory');
    assert.equal(profileRow(id)?.status, 'archived');
    assert.deepEqual(fixture.task.get(fixture.taskId), originalTask);
    assert.equal(accountPreferenceReads.length, markerReads, 'merging does not even need a deletion-marker lookup');
  });

  await t.test('a legacy deletion marker without disposition leaves the disabled Host copy archived', async () => {
    const id = 'legacy-deletion';
    const fixture = await installDeletionFixture(id);
    const key = `companion.deleted.v1:${actor.id}`;
    const dispositionKey = `companion.deletion-disposition.v1:${actor.id}`;
    accountPreferences.set(key, { key, value: actor.id, revision: 1 });
    await request(`/actors/${actor.id}`, undefined, 'PATCH', {
      disabled: true, homeDeviceId: null, expectedHomeDeviceId: 'node-fixture',
    });
    changed(actorChanged);
    await until(() => accountPreferenceReads.includes(`/preferences?key=${encodeURIComponent(dispositionKey)}`), 'Host did not check the legacy disposition');
    assert.equal(profileRow(id)?.status, 'archived');
    assert.deepEqual(fixture.task.get(fixture.taskId), { status: 'active', source: 'bot' });
    assert.ok((await engine.list()).some(schedule => schedule.id === fixture.scheduleId));
    await lstat(fixture.definitionPath);
  });

  await writeProjectsRootDirectory(path.join(home, 'retained-projects'));
  const waitForRetainedCopyCleanup = async (id, reason) => {
    await until(() => !profileRow(id), reason);
    await withBotProfileLocks([id], () =>
      assert.rejects(lstat(botProfileDir(ownerScopedUserDataPath(), id)), { code: 'ENOENT' }));
  };

  await t.test('converges an offline-deleted Host companion using actor.deleteDisposition without preference lookup', async () => {
    const id = 'offline-keep-project';
    const fixture = await installDeletionFixture(id);
    const markerReadsBefore = accountPreferenceReads.length;
    await request(`/actors/${actor.id}`, undefined, 'PATCH', {
      disabled: true, homeDeviceId: null, deleteDisposition: 'keep_project',
    });
    changed([{ type: 'actor.changed', entityId: actor.id, data: { homeDeviceId: null, disabled: true, deleteDisposition: 'keep_project' } }]);
    await waitForRetainedCopyCleanup(id, 'Host did not converge offline-deleted companion using actor.deleteDisposition');
    assert.equal(accountPreferenceReads.length, markerReadsBefore, 'actor.deleteDisposition avoids querying preference markers');
    assert.ok((await engine.list()).some(schedule => schedule.id === fixture.scheduleId), 'keep_project preserves project automation schedule');
  });

  await t.test('converges keep_project on an older server using only the v2 deletion marker', async () => {
    const id = 'offline-keep-project-old-server';
    const fixture = await installDeletionFixture(id);
    const key = `companion.deleted.v2:${actor.id}`;
    accountPreferences.set(key, { key, value: { actorId: actor.id, disposition: 'keep_project' }, revision: 1 });
    await request(`/actors/${actor.id}`, undefined, 'PATCH', { disabled: true, homeDeviceId: null });
    changed(actorChanged);
    await waitForRetainedCopyCleanup(id, 'Host did not converge keep_project using the v2 deletion marker');
    assert.ok((await engine.list()).some(schedule => schedule.id === fixture.scheduleId));
    assert.equal(accountPreferences.has(`companion.deleted.v1:${actor.id}`), false);
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  test('starts a handed-over companion with its canonical task and fences a move on the owner stream', t => exerciseHostCompanion(t));
