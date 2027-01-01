import { createBotProfileUpdateCore } from '../agent/wave4/botProfileUpdateCore.js';
import { createHostCompanionEntry } from '../agent/companion-entry.js';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { McpProvider } from '@cindy/maker-core';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import {
  HOST_IPC_CALLER_DOCUMENT_HEADER,
  HOST_IPC_FAMILIES,
  hostIpcFingerprint,
  type HostIpcOwnerStamp,
} from '@cindy/maker-shared/host-ipc-registry';
import {
  commitVolatileAppSession,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { setSessionOpeningModelAdmission } from '../../../desktop/src/main/localDb/sessionOpening.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { botProfileDir } from '../../../desktop/src/main/maker-ipc/botProfileFolder.js';
import { recordGroupBotGuestReply, saveGroupBotSettingsPatch } from '../../../desktop/src/main/maker-ipc/groupBotSettingsStore.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { botReadIdentityKey, type BotReadStateChanged } from '../../../desktop/src/shared/botReadStateStorage.js';
import type { BotModelRoute } from '../../../desktop/src/shared/botModelChain.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { HOST_FAMILY_ASSEMBLY } from './manifest.js';
import { wave4BotRecordsFamily } from './wave4-bot-records.js';
import { batchOneSources } from './wiring/services.js';
import { wireWave4BotRecords } from './wiring/wave4-bot-records.js';

const CH_READ_STATE = 'maker:bot-read-state';
const CH_DM_ENSURE = 'local-db:bots:dm-thread:ensure';
const CH_DM_LIST = 'local-db:bots:dm-thread:list';
const CH_BOT_UPDATE = 'local-db:bots:update';
const CH_GROUP_GET = 'maker:group-bot-settings:get';
const CH_GROUP_SET = 'maker:group-bot-settings:set';
const CH_GROUP_RESUME = 'maker:group-bot-settings:resume-guests';

const DEFAULT_ROUTE: BotModelRoute = {
  harness: 'codex',
  model: 'gpt-5.4',
  providerId: 'openai',
  effort: 'medium',
  fastMode: false,
};

async function createFixture(
  context: TestContext,
  options?: {
    mode?: 'cloud' | 'local';
    availableSkills?: Array<{ name: string; enabled?: boolean; runtimeStatus?: string }>;
    customMcpServers?: Array<{ id: string; transport: 'sse' | 'http'; updatedAt: number }>;
    mcpProviders?: McpProvider[];
    noMaker?: boolean;
    noCustomMcp?: boolean;
    groupProjectDir?: string | null;
    topicsFromServices?: boolean;
    topicDeviceLinkSelfId?: string | null;
  },
) {
  const t = lifoCleanup(context);
  const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] } | undefined;
  trace?.first.splice(0);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bot-profiles-w4-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const prevAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => {
    if (prevAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = prevAppData;
  });
  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const source = path.join(root, 'retired');
  const projectDir = path.join(root, 'workspace');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(source);
  fs.mkdirSync(projectDir);

  const state = {
    held: false,
    generation: 0,
    live: true,
    stamp: null as HostIpcOwnerStamp | null,
    boundaryPending: false,
    makerPresent: !options?.noMaker,
    customMcpPresent: !options?.noCustomMcp,
  };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile,
    importSource: source,
    assertCurrent() {},
    verifyRetirement: async target => ({
      profile: target, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused',
    }),
  }, () => state.held);
  t.after(occupancy.release);
  const lease = occupancy.admission;
  assert.ok(lease);

  const mode = options?.mode ?? 'cloud';
  const ownerId = mode === 'local' ? 'local' : 'fixture-user';
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  commitVolatileAppSession(mode, ownerId, true);

  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const opened = await openOwnerDatabase({
    userDataDir: profile,
    ownerId,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
  });
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, ownerId);
  setSessionOpeningModelAdmission(async body => body);
  t.after(() => {
    clearCurrentDbClient(client);
    opened.db.close();
  });

  const { db } = opened;
  const botId = 'bot-alpha';
  const rootSessionId = 'sess-canonical-1';
  const rootClientId = 'msg-root-1';
  const groupId = randomUUID();
  const botWorkspace = path.join(botProfileDir(ownerScopedUserDataPath(), botId), 'workspace');
  fs.mkdirSync(botWorkspace, { recursive: true });
  db.prepare(`INSERT INTO sessions(id,title,agent_kind,model,working_dir,permission_mode,source,status,created_at,updated_at)
    VALUES (?,?,?,?,?,?,'bot','active',100,100)`).run(
    rootSessionId, 'Alpha DM', 'codex', 'gpt-5.4', botWorkspace, 'ask',
  );
  db.prepare(`INSERT INTO bot_profiles(id,display_name,description,avatar,avatar_color,status,current_version,canonical_session_id,created_at,updated_at)
    VALUES (?,'Alpha','Original desc','bot','#123456','active',1,?,100,100)`).run(botId, rootSessionId);
  db.prepare(`INSERT INTO bot_profile_versions(id,bot_id,version,identity_source,capabilities_json,created_at)
    VALUES ('ver-1',?,1,'# Alpha',?,100)`).run(botId, JSON.stringify({
    modelChainOverride: [DEFAULT_ROUTE],
    permissions: 'ask',
    skills: [],
    mcpServers: [],
    toolsets: [],
  }));
  db.prepare(`INSERT INTO bot_session_links(id,bot_id,session_id,role,created_at) VALUES ('link-canon',?,?,'canonical',100)`)
    .run(botId, rootSessionId);
  db.prepare(`INSERT INTO messages(id,session_id,client_id,role,content,created_at) VALUES ('m1',?,?, 'user', ?, 101)`)
    .run(rootSessionId, rootClientId, 'Investigate release plan');

  const readOwner = () => state.stamp ?? getActiveDataOwnerPushStamp();
  const authority = {
    readOwnerStamp: readOwner,
    isOwnerBoundaryPending: () => state.boundaryPending || isAppSessionBoundaryPending(),
    assertWritable: () => lease.assertCurrent(),
    profileHoldGeneration: () => state.generation,
  };

  const readStateEvents: BotReadStateChanged[] = [];
  const botChanges: Array<{ botId: string; change: string }> = [];
  const sessionPatches: Array<{ sessionId: string; patch: Record<string, unknown> }> = [];
  const createdTopics: Array<{ id: string; subject: string; initialTitle: string }> = [];
  const flushedSessions: string[] = [];
  const refreshedResources: string[] = [];
  const closedSessions: string[] = [];
  const validProjectDirs = new Set([projectDir]);

  const fakeMaker = {
    getSession: () => undefined,
    closeSession: async (id: string) => { closedSessions.push(id); },
    listAgentSkills: async () => ({
      skills: (options?.availableSkills ?? [{ name: 'skill-ok', enabled: true }]).map(skill => ({
        name: skill.name,
        description: skill.name,
        enabled: skill.enabled ?? true,
        runtimeStatus: skill.runtimeStatus,
      })),
    }),
  };
  const fakeCustomMcp = {
    getBuiltinMcpServerNames: () => ['builtin-cindy'],
    listRuntimeGenerations: async () => options?.customMcpServers ?? [
      { id: 'mcp-custom-ok', transport: 'http' as const, updatedAt: 1 },
    ],
  };
  const defaultProviders: McpProvider[] = options?.mcpProviders ?? [{
    name: 'mcp-custom-ok',
    source: 'custom',
    getServerConfig: () => ({ type: 'stdio', command: 'echo' }),
  } as unknown as McpProvider];

  let beforeSend: (() => void | Promise<void>) | undefined;
  let admitted: (() => void) | undefined;
  let abort: AbortSignal | undefined;
  let deviceLinkSpoof = false;

  const instanceId = randomUUID();
  const token = randomUUID();
  const owners = createWave4RuntimeOwners({
    ...authority,
    profileDir: profile,
    instanceId,
    admission: () => lease,
    heldReason: () => (state.held ? 'held' : null),
    maker: () => null,
    orca: () => null,
    captureDocument(req, check) {
      const captured = confirmations.captureDocument(req, readOwner, check);
      const hook = admitted;
      admitted = undefined;
      hook?.();
      return captured;
    },
  });
  const confirmations = owners.bindConfirmations(createHostConfirmations({
    current: () => state.live,
    onRegistered(registration, endorsement) {
      owners.registerSessionWindow(registration, { role: endorsement.windowRole });
    },
  }));
  t.after(confirmations.close);

  let deviceLinkObj = { getSelfDeviceId: () => 'host-device-1' };
  const topicExecutor = {
    autoResumeHistory: () => ({
      flushAssistantSamplingMetadata: async (id: string, check?: () => void) => {
        check?.();
        flushedSessions.push(id);
        return false;
      },
    }),
  };
  let currentExecutor: typeof topicExecutor | null = topicExecutor;
  const servicesTopics = options?.topicsFromServices ? batchOneSources({
    profileDir: profile,
    layout: hostRuntimeLayout(),
    runtime: { owner: ownerId, state: 'ready' },
    admission: null,
    taskWriteAdmission: {
      readOwnerStamp: readOwner,
      isOwnerBoundaryPending: authority.isOwnerBoundaryPending,
      assertWritable() {},
      profileHoldGeneration: () => state.generation,
    },
    inputQueue: {
      sessionControls: () => ({}),
      profileHoldGeneration: () => state.generation,
      profileHoldReason: () => (state.held ? 'held' : null),
      isTurnRunning: () => false,
      refreshCompanionResources() {},
      flushAssistantSamplingMetadata: async (_sessionId: string, check?: () => void) => {
        check?.();
        return false;
      },
    },
    eventHub: { publish() {} },
    agentGraph: state.makerPresent ? { maker: fakeMaker as never } : null,
    listProviders: async () => ({ providers: [] }),
    account: { authenticated: mode !== 'local', realm: 'global' },
    currentSessionToken: null,
    accountUser: null,
    hostLog: createLogger('bot-profiles-topics-test'),
    currentDeviceId: 'host-device-1',
    companionAssembly: null,
    companionProfilePorts: {
      readEffectiveBotModelChain: async () => [DEFAULT_ROUTE],
      validateTaskModel: async () => true,
      closeSession: async () => {},
      onProjectAliasesChanged() {},
      log: createLogger('bot-profiles-topics-test'),
    },
    pluginGateway: null,
    mcpProviders: [],
    orca: null,
    plugins: null,
    hostSsh: null,
  } as never, {
    current: () => state.live,
    account: {} as never,
    modelAccess: {} as never,
    config: {} as never,
    modelGroups: {} as never,
    fallback: async () => undefined as never,
    observeControl() {},
    invalidateBot() {},
    deviceLink: () => ({ getSelfDeviceId: () => options?.topicDeviceLinkSelfId ?? null, inboundDispatch: () => null }),
    groupEntry: () => null,
  }).records!.topics! : null;

  (await owners.beginStartup())({
    current: () => state.live,
    rotate: () => assert.fail('Unexpected rotate'),
    im: { official: () => null },
    batch: {
      realm: () => 'global',
      records: {
        companion: () => null,
        publish() {},
        publishReadState: event => { readStateEvents.push(event); },
        invalidateBot(id) { botChanges.push({ botId: id, change: 'invalidated' }); },
        topics: servicesTopics ?? {
          getMakerIfReady: () => (state.makerPresent ? fakeMaker as never : null),
          broadcastSessionPatched: (sessionId, patch) => { sessionPatches.push({ sessionId, patch }); },
          readPrimaryRoute: async () => DEFAULT_ROUTE,
          onCreatedTopic: (id, subject, initialTitle) => { createdTopics.push({ id, subject, initialTitle }); },
          executor: () => currentExecutor,
          deviceLink: () => deviceLinkObj,
          inboundDispatch: () => null,
        },
        botUpdate: {
          readEffectiveBotModelChain: async () => [DEFAULT_ROUTE],
          validateTaskModel: async () => true,
          closeSession: async id => { closedSessions.push(id); },
          onProjectAliasesChanged() {},
          log: createLogger('bot-update-test'),
          getMaker: () => (state.makerPresent ? fakeMaker as never : null),
          getCustomMcp: () => (state.customMcpPresent ? fakeCustomMcp : null),
          getMcpProviders: () => defaultProviders,
          isTurnRunning: () => false,
          broadcastSessionPatched: (sessionId, patch) => { sessionPatches.push({ sessionId, patch }); },
          refreshCompanionResources: id => { refreshedResources.push(id); },
          onChanged: (id, change) => { botChanges.push({ botId: id, change }); },
        },
        groupBotSettings: {
          getGroupProjectDir: async () => options?.groupProjectDir ?? projectDir,
          readEffectiveBotModelChain: async () => [DEFAULT_ROUTE],
          listVisibleProjectPaths: async () => [...validProjectDirs],
          validateProjectDir: async dir => (validProjectDirs.has(dir) ? { ok: true, dir } : { ok: false, errorCode: 'INVALID' }),
        },
      },
    },
  });
  t.after(owners.retire);

  assert.ok(HOST_FAMILY_ASSEMBLY.includes(wave4BotRecordsFamily));
  const assembly = testAssemblyContext({
    profileDir: profile,
    admission: lease,
    localDbAdmission: authority,
    ...wireWave4BotRecords({
      admission: lease,
      agentGraph: null,
      inputQueue: { refreshCompanionResources() {} } as never,
      hostLog: createLogger('bot-profiles-test'),
      captureWave4: owners.capture,
      captureMaintenance: () => null,
      eventHub: createEventHub(),
      servicePath: Promise.resolve(),
      companionAssembly: null,
      hostCompanionImCleanup: { assertCleanable: () => assert.fail('no companion is deleted here'), cleanupForBot: () => assert.fail('no companion is deleted here') },
    }),
  });
  const entries = HOST_IPC_FAMILIES['wave4-bot-records']!;
  const mismatches: string[] = [];
  t.after(() => assert.deepEqual(mismatches, []));
  const route = createHostIpcRoute({
    instanceId,
    entries,
    bindings: wave4BotRecordsFamily.bind(assembly),
    readOwnerStamp: readOwner,
    isOwnerBoundaryPending: authority.isOwnerBoundaryPending,
    assertWritable: () => lease.assertCurrent(),
    log(event: { outcome: string }) {
      if (event.outcome === 'result_mismatch') mismatches.push(event.outcome);
    },
  });

  const windowRoles = new Map<string, 'main' | 'secondary'>();
  const server = createHostServer({
    instanceId,
    token,
    events: createEventHub(),
    isOwnerReady: () => true,
    readSessionOwnerStamp: readOwner,
    connectController(caller: string, send: () => boolean) {
      const close = confirmations.connect(caller, send);
      const register = close.registerDocument;
      return Object.assign(close, {
        registerDocument(doc: string, deliver: () => boolean) {
          const role = windowRoles.get(doc);
          const sender = role
            ? Object.assign(deliver, { bindWindow: () => ({ windowRole: role }) })
            : deliver;
          return register(doc, readOwner(), sender);
        },
      });
    },
    ipcRoute: {
      ...route,
      async handle(request: Parameters<typeof route.handle>[0]) {
        const input = abort && request.channel !== 'internal:document-lifetime'
          ? { ...request, signal: AbortSignal.any([request.signal, abort]) }
          : request;
        const response = await (deviceLinkSpoof
          ? runDeviceLinkInvokeContext({ controllerDeviceId: 'phone-peer', channel: request.channel }, () => route.handle(input))
          : route.handle(input));
        if (!response.prepareReply) return response;
        const finalize = await response.prepareReply();
        return {
          ...response,
          prepareReply: async () => {
            const hook = beforeSend;
            beforeSend = undefined;
            abort = undefined;
            await hook?.();
            return finalize;
          },
        };
      },
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;

  async function openWindow(role?: 'main' | 'secondary') {
    const owner = readOwner();
    const connection = randomUUID();
    const document = randomUUID();
    if (role) windowRoles.set(document, role);
    const headers = {
      authorization: 'Bearer ' + token,
      'x-cindy-host-instance': instanceId,
      'x-cindy-model-connection': connection,
      'x-cindy-host-owner': owner.dataOwnerId!,
      'x-cindy-host-owner-generation': String(owner.ownerGeneration),
    };
    const send = async (channel: string, body: object) => {
      const entry = entries.find(item => item.channel === channel);
      const response = await fetch(url + '/api/ipc/' + encodeURIComponent(channel), {
        method: 'POST',
        headers: {
          ...headers,
          'content-type': 'application/json',
          [HOST_IPC_CALLER_DOCUMENT_HEADER]: document,
          ...(entry && { 'x-cindy-ipc-contract': hostIpcFingerprint(entry) }),
        },
        body: JSON.stringify({ ...body, owner }),
      });
      return { status: response.status, body: await response.json() };
    };
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({
      confirmations: true,
      open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
      onState(next) { if (next.status === 'connected') ready.resolve(); },
      onError: ready.reject,
      onEvent() {},
    });
    t.after(() => stream.stop());
    await ready.promise;
    const opened = await send('internal:document-lifetime', { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const ticket: string = opened.body.result;
    return {
      document,
      ticket,
      call: (channel: string, args: unknown[], documentTicket = ticket) => send(channel, { args, documentTicket }),
      retire: async () => assert.equal((await send('internal:document-lifetime', { operation: 'retire', ticket })).status, 200),
    };
  }

  return {
    root,
    profile,
    projectDir,
    db,
    botId,
    rootSessionId,
    rootClientId,
    groupId,
    ownerId,
    state,
    readOwner,
    readStateEvents,
    botChanges,
    sessionPatches,
    createdTopics,
    flushedSessions,
    refreshedResources,
    closedSessions,
    openWindow,
    hold() { state.generation++; state.held = true; },
    resume() { state.held = false; },
    beforeReply(fn: () => void | Promise<void>) { beforeSend = fn; },
    afterAdmission(fn: () => void) { admitted = fn; },
    abortBeforeReply() {
      const controller = new AbortController();
      abort = controller.signal;
      beforeSend = () => controller.abort();
    },
    viaDeviceLink(value: boolean) { deviceLinkSpoof = value; },
    replaceDeviceLink() { deviceLinkObj = { getSelfDeviceId: () => 'host-device-1' }; },
    replaceInputQueue() { currentExecutor = null; },
    assertSlowFsRecorded() {
      if (trace && process.env.CINDY_TEST_SLOW_FS === '1') {
        assert.ok(trace.first.some(ms => ms > 0), 'expected positive slow-fs delay');
        t.diagnostic('positive fs delay ms=' + Math.max(...trace.first));
      }
    },
  };
}

test('maker:bot-read-state enforces main/secondary window role, snapshot during hold, merge hold refusal, symlink guard, and receipt withholding', async t => {
  const f = await createFixture(t);
  const unregistered = await f.openWindow();
  const mainWin = await f.openWindow('main');
  const secondaryWin = await f.openWindow('secondary');
  const owner = { dataOwnerId: f.ownerId, generation: f.readOwner().ownerGeneration };
  const identity = { kind: 'bot' as const, id: f.botId };

  const denied = await unregistered.call(CH_READ_STATE, [{ action: 'snapshot', owner }]);
  assert.deepEqual([denied.status, denied.body.error?.code], [403, 'PERMISSION_DENIED']);

  const merged = await mainWin.call(CH_READ_STATE, [{
    action: 'merge',
    owner,
    positions: [{ identity, ackAt: 1000 }],
  }]);
  assert.equal(merged.status, 200, JSON.stringify(merged.body));
  assert.equal(merged.body.result.revision, 1);
  assert.equal(merged.body.result.positions[0].ackAt, 1000);
  assert.equal(f.readStateEvents.length, 1);
  assert.equal(f.readStateEvents[0]!.revision, 1);

  f.hold();
  const snapDuringHold = await secondaryWin.call(CH_READ_STATE, [{ action: 'snapshot', owner }]);
  assert.equal(snapDuringHold.status, 200, JSON.stringify(snapDuringHold.body));
  assert.equal(snapDuringHold.body.result.positions[0].ackAt, 1000);

  const mergeDuringHold = await mainWin.call(CH_READ_STATE, [{
    action: 'merge',
    owner,
    positions: [{ identity, ackAt: 2000 }],
  }]);
  assert.ok(mergeDuringHold.status >= 400);
  assert.equal(f.readStateEvents.length, 1);
  f.resume();

  f.beforeReply(() => f.hold());
  const committedThenHeld = await mainWin.call(CH_READ_STATE, [{
    action: 'merge',
    owner,
    positions: [{ identity, ackAt: 3000 }],
  }]);
  assert.equal(committedThenHeld.status, 200, JSON.stringify(committedThenHeld.body));
  assert.equal(committedThenHeld.body.result.positions[0].ackAt, 3000);
  f.resume();

  const digest = createHash('sha256').update(botReadIdentityKey({ kind: 'bot', id: 'symlink-bot' })).digest('hex');
  const readDir = path.join(ownerScopedUserDataPath(), 'bot-read-state');
  const escaped = path.join(f.root, 'outside-read-state.json');
  fs.writeFileSync(escaped, '{}');
  fs.symlinkSync(escaped, path.join(readDir, `${digest}.json`));
  const symlinkBlocked = await mainWin.call(CH_READ_STATE, [{
    action: 'merge',
    owner,
    positions: [{ identity: { kind: 'bot', id: 'symlink-bot' }, ackAt: 4000 }],
  }]);
  assert.equal(symlinkBlocked.status, 409);

  f.beforeReply(async () => { await secondaryWin.retire(); });
  const withheld = await secondaryWin.call(CH_READ_STATE, [{
    action: 'merge',
    owner,
    positions: [{ identity, ackAt: 5000 }],
  }]);
  assert.notEqual(withheld.status, 200);
  f.assertSlowFsRecorded();
});

test('local-db:bots:dm-thread:ensure and :list persist threads over SQLite, reject holds and device-link spoofs, and honor receipt checks', async t => {
  const f = await createFixture(t);
  const win = await f.openWindow('main');

  const created = await win.call(CH_DM_ENSURE, [{
    botId: f.botId,
    rootSessionId: f.rootSessionId,
    rootClientId: f.rootClientId,
  }]);
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(created.body.result.ok, true);
  assert.equal(created.body.result.created, true);
  const threadSessionId: string = created.body.result.sessionId;
  assert.equal(f.createdTopics.length, 1);
  assert.equal(f.createdTopics[0]!.id, threadSessionId);

  const reopened = await win.call(CH_DM_ENSURE, [{
    botId: f.botId,
    rootSessionId: f.rootSessionId,
    rootClientId: f.rootClientId,
  }]);
  assert.deepEqual([reopened.status, reopened.body.result], [200, { ok: true, sessionId: threadSessionId, created: false }]);

  const emptyList = await win.call(CH_DM_LIST, [{ botId: f.botId, rootSessionId: f.rootSessionId }]);
  assert.deepEqual([emptyList.status, emptyList.body.result], [200, []]);

  f.db.prepare(`INSERT INTO messages(id,session_id,client_id,role,content,created_at) VALUES ('reply-1',?,'rc-1','user','First thread reply',200)`)
    .run(threadSessionId);
  const listed = await win.call(CH_DM_LIST, [{ botId: f.botId, rootSessionId: f.rootSessionId }]);
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.equal(listed.body.result.length, 1);
  assert.equal(listed.body.result[0].sessionId, threadSessionId);
  assert.equal(listed.body.result[0].rootClientId, f.rootClientId);
  assert.equal(listed.body.result[0].replyCount, 1);
  assert.equal(listed.body.result[0].lastReplyAt, 200);
  assert.ok(f.flushedSessions.includes(threadSessionId));

  f.hold();
  const heldEnsure = await win.call(CH_DM_ENSURE, [{
    botId: f.botId,
    rootSessionId: f.rootSessionId,
    rootClientId: 'msg-root-held',
  }]);
  assert.ok(heldEnsure.status >= 400);
  const heldList = await win.call(CH_DM_LIST, [{ botId: f.botId, rootSessionId: f.rootSessionId }]);
  assert.ok(heldList.status >= 400);
  f.resume();

  f.viaDeviceLink(true);
  const spoofed = await win.call(CH_DM_LIST, [{ botId: f.botId, rootSessionId: f.rootSessionId }]);
  assert.ok(spoofed.status >= 400);
  f.viaDeviceLink(false);

  f.db.prepare(`INSERT INTO messages(id,session_id,client_id,role,content,created_at) VALUES ('m2',?,?,'user','Second thread root',201)`)
    .run(f.rootSessionId, 'msg-root-2');
  f.beforeReply(() => f.hold());
  const committedReceipt = await win.call(CH_DM_ENSURE, [{
    botId: f.botId,
    rootSessionId: f.rootSessionId,
    rootClientId: 'msg-root-2',
  }]);
  assert.equal(committedReceipt.status, 200, JSON.stringify(committedReceipt.body));
  assert.equal(committedReceipt.body.result.ok, true);
  assert.equal(committedReceipt.body.result.created, true);
  f.resume();

  f.abortBeforeReply();
  const aborted = await win.call(CH_DM_LIST, [{ botId: f.botId, rootSessionId: f.rootSessionId }]);
  assert.notEqual(aborted.status, 200);
  f.assertSlowFsRecorded();
});

test('local-db:bots:dm-thread:ensure and :list bind the current device link per request, withhold a reply across a link swap, and never recreate the topic', async t => {
  const f = await createFixture(t);
  const win = await f.openWindow('main');
  const ensure = () => win.call(CH_DM_ENSURE, [{ botId: f.botId, rootSessionId: f.rootSessionId, rootClientId: 'msg-root-swap' }]);
  const list = () => win.call(CH_DM_LIST, [{ botId: f.botId, rootSessionId: f.rootSessionId }]);
  const refused = (reply: { status: number; body: { error?: { code?: string } } }) => [reply.status, reply.body.error?.code];

  const before = await list();
  assert.deepEqual([before.status, before.body.result], [200, []]);
  f.db.prepare(`INSERT INTO messages(id,session_id,client_id,role,content,created_at) VALUES ('m-swap',?,?,'user','Swapped link root',202)`)
    .run(f.rootSessionId, 'msg-root-swap');

  f.beforeReply(() => f.replaceDeviceLink());
  assert.deepEqual(refused(await ensure()), [409, 'owner_scope_changed']);
  assert.equal(f.createdTopics.length, 1);
  const sessionId = f.createdTopics[0]!.id;
  const fresh = await ensure();
  assert.deepEqual([fresh.status, fresh.body.result], [200, { ok: true, sessionId, created: false }]);
  const again = await ensure();
  assert.deepEqual([again.status, again.body.result], [200, { ok: true, sessionId, created: false }]);
  assert.equal(f.createdTopics.length, 1);

  f.db.prepare(`INSERT INTO messages(id,session_id,client_id,role,content,created_at) VALUES ('reply-swap',?,'rc-swap','user','Reply after swap',203)`)
    .run(sessionId);
  f.beforeReply(() => f.replaceDeviceLink());
  assert.deepEqual(refused(await list()), [409, 'owner_scope_changed']);
  const listed = await list();
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.deepEqual(listed.body.result.map((topic: { sessionId: string; replyCount: number }) => [topic.sessionId, topic.replyCount]), [[sessionId, 1]]);
  const relisted = await list();
  assert.deepEqual([relisted.status, relisted.body.result], [200, listed.body.result]);

  f.replaceInputQueue();
  assert.deepEqual(refused(await ensure()), [409, 'PRECONDITION_FAILED']);
  assert.deepEqual(refused(await list()), [409, 'PRECONDITION_FAILED']);
  assert.deepEqual(refused(await ensure()), [409, 'PRECONDITION_FAILED']);
  assert.equal(f.createdTopics.length, 1);
  f.assertSlowFsRecorded();
});

test('mobile profile changes persist through the Host writer and reject stale versions', async t => {
  const f = await createFixture(t);
  const writer = createBotProfileUpdateCore({
    profileDir: f.profile, readEffectiveBotModelChain: async () => [DEFAULT_ROUTE],
    validateTaskModel: async () => true, closeSession: async () => {}, onProjectAliasesChanged() {},
    log: createLogger('profile-test'), getMaker: () => null, getCustomMcp: () => null,
    getMcpProviders: () => [], isTurnRunning: () => false, broadcastSessionPatched() {},
    onChanged: (botId, change) => { f.botChanges.push({ botId, change }); },
  });
  const update = (input: unknown, version: number, guard: () => void) => writer.update(input, {
    signal: new AbortController().signal, assertDeliveryCurrent: guard, assertWritable: guard,
  }, version);
  const entry = createHostCompanionEntry({
    selfDeviceId: () => 'device', profileHoldGeneration: () => 0, profileHeld: () => false,
    async request<T>(path: string) {
      if (path === '/me') return { actor: { id: 'user' }, deviceId: 'device', capabilities: { companionHome: true } } as T;
      if (path === '/actors') return [{ id: 'actor', kind: 'bot', externalId: f.botId, name: 'Alpha', homeDeviceId: 'device' }] as T;
      throw new Error('Unexpected request');
    },
    async updateProfile(input, version, guard) { await update(input, version, guard); },
  });
  t.after(() => entry.dispose());
  const ctx = { controllerDeviceId: 'phone' };
  const ref = { collectionId: 'teammates', kind: 'bot', id: f.botId };
  const client = { protocolVersion: 1 as const, primitives: ['form', 'action'] };
  const read = () => entry.get!(ctx, { ref, client });
  const previous = await read();
  const input = { name: 'Beta', description: 'Reviewer profile', identity: 'Reviewer' };
  await entry.invokeSettingsAction(ctx, { client, collectionId: ref.collectionId, resourceRef: ref,
    actionId: previous.actions![0].id, input }, () => {});
  const current = await read();
  assert.notEqual(previous.revision, current.revision);
  const titles = async (query = '') => (await entry.list(ctx, { client, collectionId: ref.collectionId, query }))
    .items.map(item => item.display.title);
  assert.equal(current.display.title, input.name);
  assert.deepEqual(await titles(), [input.name]);
  assert.deepEqual(await titles('beTA'), [input.name]);
  assert.deepEqual(await titles('Alpha'), []);
  const form = current.blocks?.find(block => block.id === 'profile');
  assert.deepEqual((form!.data as { values: unknown }).values, input);
  assert.equal(f.botChanges.at(-1)?.botId, f.botId);
  await assert.rejects(update({ id: f.botId, name: 'Obsolete' }, 1, () => {}), /PRECONDITION_FAILED|已更新/);
  const latest = (await read()).blocks?.find(block => block.id === 'profile');
  assert.deepEqual((latest?.data as { values: unknown }).values, input);
});

test('local-db:bots:update persists profile and permissions, validates real skill/MCP additions, and guards hold/symlink/retire', async t => {
  const f = await createFixture(t);
  const win = await f.openWindow('main');

  const thread = await win.call(CH_DM_ENSURE, [{
    botId: f.botId,
    rootSessionId: f.rootSessionId,
    rootClientId: f.rootClientId,
  }]);
  assert.equal(thread.status, 200);
  const threadSessionId: string = thread.body.result.sessionId;

  const updated = await win.call(CH_BOT_UPDATE, [{
    id: f.botId,
    name: 'Alpha Updated',
    description: 'New description',
    capabilities: {
      permissions: 'auto',
      skills: ['skill-ok'],
      mcpServers: ['mcp-custom-ok'],
    },
  }]);
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  assert.equal(updated.body.result.name, 'Alpha Updated');
  assert.equal(updated.body.result.capabilities.permissions, 'auto');
  assert.deepEqual(updated.body.result.skills, ['skill-ok']);
  assert.deepEqual(updated.body.result.capabilities.mcpServers, ['mcp-custom-ok']);
  assert.ok(f.closedSessions.includes(f.rootSessionId));
  assert.ok(f.refreshedResources.includes(f.rootSessionId));
  const threadMode = f.db.prepare('SELECT permission_mode FROM sessions WHERE id=?').pluck().get(threadSessionId);
  assert.equal(threadMode, 'auto');

  const badSkill = await win.call(CH_BOT_UPDATE, [{
    id: f.botId,
    capabilities: { skills: ['skill-ok', 'missing-skill'] },
  }]);
  assert.deepEqual([badSkill.status, badSkill.body.error?.code], [409, 'PRECONDITION_FAILED']);

  const badMcp = await win.call(CH_BOT_UPDATE, [{
    id: f.botId,
    capabilities: { mcpServers: ['mcp-custom-ok', 'missing-mcp'] },
  }]);
  assert.deepEqual([badMcp.status, badMcp.body.error?.code], [409, 'PRECONDITION_FAILED']);

  f.state.customMcpPresent = false;
  const noCatalog = await win.call(CH_BOT_UPDATE, [{
    id: f.botId,
    capabilities: { mcpServers: ['mcp-custom-ok', 'another-mcp'] },
  }]);
  assert.deepEqual([noCatalog.status, noCatalog.body.error?.code], [409, 'PRECONDITION_FAILED']);
  f.state.customMcpPresent = true;

  const retryRejected = await win.call(CH_BOT_UPDATE, [{ id: f.botId, retryInvitation: true }]);
  assert.deepEqual([retryRejected.status, retryRejected.body.error?.code], [400, 'INVALID_PARAMS']);

  const badToolset = await win.call(CH_BOT_UPDATE, [{
    id: f.botId,
    capabilities: { toolsets: ['nonexistent-toolset'] },
  }]);
  assert.deepEqual([badToolset.status, badToolset.body.error?.code], [409, 'PRECONDITION_FAILED']);

  const symlinkBotId = 'bot-symlink';
  const outsideBotDir = path.join(f.root, 'outside-bot-home');
  fs.mkdirSync(outsideBotDir, { recursive: true });
  fs.symlinkSync(outsideBotDir, botProfileDir(ownerScopedUserDataPath(), symlinkBotId));
  const symlinkBotBlocked = await win.call(CH_BOT_UPDATE, [{ id: symlinkBotId, name: 'Escape' }]);
  assert.equal(symlinkBotBlocked.status, 409);

  f.hold();
  const held = await win.call(CH_BOT_UPDATE, [{ id: f.botId, name: 'Blocked Name' }]);
  assert.ok(held.status >= 400);
  const persistedName = f.db.prepare('SELECT display_name FROM bot_profiles WHERE id=?').pluck().get(f.botId);
  assert.equal(persistedName, 'Alpha Updated');
  f.resume();

  f.beforeReply(() => {
    const owner = getActiveDataOwnerPushStamp();
    f.state.stamp = { dataOwnerId: 'other-owner', ownerGeneration: owner.ownerGeneration + 1 };
  });
  const switched = await win.call(CH_BOT_UPDATE, [{ id: f.botId, name: 'After Switch' }]);
  assert.notEqual(switched.status, 200);
  f.assertSlowFsRecorded();
});

test('maker:group-bot-settings:get/set/resume-guests read without .bak repair during hold, validate projectDir, and guard symlinks', async t => {
  const f = await createFixture(t);
  const win = await f.openWindow('main');
  const ownerRoot = ownerScopedUserDataPath();
  const settingsDir = path.join(ownerRoot, 'chat-group-bot-settings');
  const settingsFile = path.join(settingsDir, `${f.groupId}.json`);
  const backupFile = `${settingsFile}.bak`;

  fs.mkdirSync(settingsDir, { recursive: true });
  fs.writeFileSync(backupFile, JSON.stringify({
    version: 1,
    bots: {
      [f.botId]: {
        settings: { projectMode: 'follow', systemPrompt: 'From backup' },
        runtime: { consecutiveGuestReplies: 2, guestPaused: false, lastOwnerSeq: null },
      },
    },
  }));
  f.hold();
  const getDuringHold = await win.call(CH_GROUP_GET, [{ groupId: f.groupId, botId: f.botId }]);
  assert.equal(getDuringHold.status, 200, JSON.stringify(getDuringHold.body));
  assert.equal(getDuringHold.body.result.settings.systemPrompt, 'From backup');
  assert.equal(getDuringHold.body.result.effectiveProjectDir, f.projectDir);
  assert.equal(getDuringHold.body.result.botProfile.model, 'gpt-5.4');
  assert.equal(fs.existsSync(settingsFile), false);
  assert.equal(fs.existsSync(backupFile), true);

  const setDuringHold = await win.call(CH_GROUP_SET, [{
    groupId: f.groupId,
    botId: f.botId,
    patch: { systemPrompt: 'Blocked' },
  }]);
  assert.ok(setDuringHold.status >= 400);
  const resumeDuringHold = await win.call(CH_GROUP_RESUME, [{ groupId: f.groupId, botId: f.botId }]);
  assert.ok(resumeDuringHold.status >= 400);
  assert.equal(fs.existsSync(settingsFile), false);
  f.resume();

  const invalidDir = await win.call(CH_GROUP_SET, [{
    groupId: f.groupId,
    botId: f.botId,
    patch: { projectMode: 'project', projectDir: path.join(f.root, 'unregistered') },
  }]);
  assert.deepEqual([invalidDir.status, invalidDir.body.error?.code], [400, 'INVALID_PARAMS']);

  const saved = await win.call(CH_GROUP_SET, [{
    groupId: f.groupId,
    botId: f.botId,
    patch: {
      projectMode: 'project',
      projectDir: f.projectDir,
      systemPrompt: 'Custom group prompt',
      idleGuestLimitEnabled: true,
      idleGuestLimitMax: 2,
    },
  }]);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.result.settings.projectMode, 'project');
  assert.equal(saved.body.result.effectiveProjectDir, f.projectDir);
  assert.equal(saved.body.result.settings.idleGuestLimitMax, 2);

  saveGroupBotSettingsPatch(f.groupId, f.botId, { idleGuestLimitEnabled: true, idleGuestLimitMax: 1 }, ownerRoot);
  const paused = recordGroupBotGuestReply(f.groupId, f.botId, ownerRoot);
  assert.equal(paused.runtime.guestPaused, true);

  f.beforeReply(() => f.hold());
  const resumed = await win.call(CH_GROUP_RESUME, [{ groupId: f.groupId, botId: f.botId }]);
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  assert.equal(resumed.body.result.runtime.guestPaused, false);
  assert.equal(resumed.body.result.runtime.consecutiveGuestReplies, 0);
  f.resume();

  const symlinkGroupId = randomUUID();
  const outsideFile = path.join(f.root, 'outside-group-settings.json');
  fs.writeFileSync(outsideFile, '{}');
  fs.symlinkSync(outsideFile, path.join(settingsDir, `${symlinkGroupId}.json`));
  const symlinkBlocked = await win.call(CH_GROUP_SET, [{
    groupId: symlinkGroupId,
    botId: f.botId,
    patch: { systemPrompt: 'Should fail' },
  }]);
  assert.equal(symlinkBlocked.status, 409);

  f.beforeReply(async () => { await win.retire(); });
  const withheld = await win.call(CH_GROUP_SET, [{
    groupId: f.groupId,
    botId: f.botId,
    patch: { systemPrompt: 'After retire' },
  }]);
  assert.notEqual(withheld.status, 200);
  f.assertSlowFsRecorded();
});

test('batchOneSources wires local-mode topic identity fallback, groupEntry projectDir, and publishReadState, and drops the topic executor once the input queue is replaced', async t => {
  const f = await createFixture(t, { mode: 'local' });
  const home = botProfileDir(ownerScopedUserDataPath(), f.botId);
  const before = fs.lstatSync(home, { bigint: true });
  assert.ok(before.isDirectory());
  const published: Array<{ channel?: string; type: string }> = [];
  const refined: Array<{ id: string; subject: string; initialTitle?: string }> = [];
  const services = {
    profileDir: f.profile,
    layout: hostRuntimeLayout(),
    runtime: { owner: 'local', state: 'ready' },
    admission: null,
    taskWriteAdmission: {
      readOwnerStamp: f.readOwner,
      isOwnerBoundaryPending: () => false,
      assertWritable() {},
      profileHoldGeneration: () => 0,
    },
    inputQueue: {
      sessionControls: () => ({}),
      profileHoldGeneration: () => 0,
      profileHoldReason: () => null,
      isTurnRunning: () => false,
      refreshCompanionResources() {},
      flushAssistantSamplingMetadata: async () => false,
    },
    eventHub: { publish: (event: { channel?: string; type: string }) => { published.push(event); } },
    agentGraph: null,
    listProviders: async () => ({ providers: [] }),
    account: { authenticated: false, realm: 'global' },
    currentSessionToken: null,
    accountUser: null,
    hostLog: createLogger('batch-one-local-test'),
    currentDeviceId: null,
    companionAssembly: null,
    companionProfilePorts: {
      readEffectiveBotModelChain: async () => [DEFAULT_ROUTE],
      validateTaskModel: async () => true,
      closeSession: async () => {},
      onProjectAliasesChanged() {},
      log: createLogger('batch-one-local-test'),
    },
    hostAutoTitle: {
      generateTitle: async () => '',
      regenerateTitle: async () => '',
      createdTaskTitleWriter: {
        refine: async (id: string, subject: string, creation?: { initialTitle?: string }) => {
          refined.push({ id, subject, initialTitle: creation?.initialTitle });
          return null;
        },
      },
    },
    pluginGateway: null,
    mcpProviders: [],
    orca: null,
    plugins: null,
    hostSsh: null,
  };
  const batch = batchOneSources(services as never, {
    current: () => true,
    account: {} as never,
    modelAccess: {} as never,
    config: {} as never,
    modelGroups: {} as never,
    fallback: async () => undefined as never,
    observeControl() {},
    invalidateBot() {},
    deviceLink: () => null,
    groupEntry: () => ({ readProjectDir: id => (id === f.groupId ? f.projectDir : null) }),
  });

  const localLink = batch.records!.topics!.deviceLink();
  assert.ok(localLink && typeof localLink.getSelfDeviceId() === 'string' && localLink.getSelfDeviceId()!.length > 0);
  assert.equal(batch.records!.topics!.deviceLink(), localLink);
  assert.equal(batch.records!.topics!.inboundDispatch(), null);
  batch.records!.topics!.onCreatedTopic('t-1', 'hello', 'Initial');
  assert.deepEqual(refined, [{ id: 't-1', subject: 'hello', initialTitle: 'Initial' }]);
  assert.equal(await batch.records!.groupBotSettings!.getGroupProjectDir(f.groupId), f.projectDir);
  batch.records!.publishReadState!({ owner: { dataOwnerId: 'local', generation: 1 }, instanceId: 'i1', revision: 1 });
  assert.ok(published.some(event => event.channel === 'maker:bot-read-state:changed'));
  const after = fs.lstatSync(botProfileDir(ownerScopedUserDataPath(), f.botId), { bigint: true });
  assert.ok(after.isDirectory());
  assert.equal(after.dev, before.dev);
  assert.equal(after.ino, before.ino);
  assert.ok(fs.lstatSync(path.join(home, 'workspace')).isDirectory());

  assert.ok(batch.records!.topics!.executor());
  assert.ok(batch.sessions!.queue());
  services.inputQueue = { ...services.inputQueue };
  assert.equal(batch.records!.topics!.executor(), null);
  assert.equal(batch.sessions!.queue(), null);
});

test('local-db:bots:dm-thread:list and :ensure work while the Host device link has no registered self id', async t => {
  const f = await createFixture(t, { topicsFromServices: true, topicDeviceLinkSelfId: null });
  const win = await f.openWindow('main');
  const listed = await win.call(CH_DM_LIST, [{ botId: f.botId, rootSessionId: f.rootSessionId }]);
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.deepEqual(listed.body.result, []);
  const created = await win.call(CH_DM_ENSURE, [{
    botId: f.botId,
    rootSessionId: f.rootSessionId,
    rootClientId: f.rootClientId,
  }]);
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(created.body.result.ok, true);
  assert.equal(created.body.result.created, true);
});
