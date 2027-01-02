import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter, on } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createHostScheduler } from '../src/agent/scheduler.ts';
import { hostSchedulerWorkingDirectoryPorts } from '../src/agent/working-directory.ts';
import { createHostScheduleAgentStarter } from '../src/agent/scheduler-agent-starter.ts';
import { hostedAttachmentPreservation } from '../../desktop/src/main/maker-host/attachmentPreservation.ts';
import { createHostTaskAgentLocation } from '../src/agent/agent-location.ts';
import { createHostScheduleAgentLocation } from '../src/agent/scheduler-agent-location.ts';
import { createRemoteAgentHost } from '../../desktop/src/main/remote-agent/host/runHost.ts';
import { resolveSharedProviderId } from '../../desktop/src/main/remote-agent/host/providerAccess.ts';
import { bindHostedSessionProvider } from '../../desktop/src/main/maker-host/session-provider-store.ts';
import { DeviceLinkClient, PROTOCOL_VERSION, REMOTE_AGENT_CHANNEL } from '@cindy/device-link';
import WebSocket from 'ws';
import { createHostDeviceLink } from '../src/device-link.ts';
import { createHostService } from '../src/service.mjs';
import { startClassicDeviceLinkRelay } from '../src/test-support/classic-device-link-relay.mjs';
import { createHostSchedulerScriptBroker } from '../src/agent/scheduler-script-broker.ts';
import { DrizzleResidentLeaseStore } from '../../desktop/src/main/scheduler-host/resident-lease-store.ts';
import { ResidentSupervisor } from '../../desktop/src/main/scheduler-host/resident-supervisor.ts';
import { createHostQuietRunArchive } from '../src/agent/scheduler-quiet-archive.ts';
import { createHostWorktreeLifecycle } from '../src/agent/worktree-lifecycle.ts';
import { createInputQueue } from '../src/agent/input-queue.mjs';
import { createHostTouchUserSend } from '../src/agent/touch-user-send.ts';
import { createHostUsageRecording } from '../src/agent/usage-recording.ts';
import { createHostToolService } from '../src/agent/host-tools.ts';
import { createContextOverflowRollover } from '../../desktop/src/main/maker-ipc/contextOverflowRollover.ts';
import { createHostRuntimeSelection, hostRuntimeSelectionQueueHooks } from '../src/agent/runtime-selection.ts';
import { createHostAgentHandoffPending } from '../src/agent/handoff-pending.ts';
import { createHostConfirmations } from '../src/host-confirmations.ts';
import { Maker } from '@cindy/maker-core';
import { createHostMessageStore } from '../src/message-store.ts';
import { createEventHub } from '../src/events.mjs';
import { OwnerSessionStorage } from '../../desktop/src/main/localDb/sessionStorageAdapter.ts';
import { configureHostOwner } from '../src/agent/claude-auth.mjs';
import { applyHostNewMakerDraftPref, resetHostDraftPreferencesReadCacheForTest } from '../src/agent/remote-draft-preferences.ts';
import { hostRuntimeLayout } from '../src/runtime-layout.mjs';
import { openOwnerDatabase } from '../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import {
  getPersistedInputClientIds,
  loadAgentInputQueueSnapshotState,
  saveAgentInputQueueSnapshot,
} from '../../desktop/src/main/localDb/agentInputQueueSnapshots.ts';
import { setCurrentDbClient, clearCurrentDbClient, getCurrentDbClientSnapshot } from '../../desktop/src/main/localDb/client/current.ts';
import { beginAppSessionBoundary, commitVolatileAppSession, getActiveAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../desktop/src/main/appSessionState.ts';
import { createCompanionProjectIo } from '../../desktop/src/main/companion-cloud/projectHostCore.ts';
import { applyProjectAutomations, readProjectValues } from '../../desktop/src/main/companion-cloud/project.ts';
import { ProjectAutomationLoader } from '../../desktop/src/main/scheduler-host/project-automation-loader.ts';
import { Scheduler } from '@cindy/maker-scheduler';
import { teammateWorkspaceDir } from '../../desktop/src/main/maker-ipc/botProjectMemory.ts';
import { createSchedulerHost } from '../../desktop/src/main/scheduler-host/index.ts';
import { createMainI18n } from '../../desktop/src/main/i18n.ts';
import { DrizzleScheduleStorage } from '../../desktop/src/main/scheduler-host/storage.ts';
import { MakerScheduleRunner } from '../../desktop/src/main/scheduler-host/runner.ts';
import { ScriptScheduleRunner } from '../../desktop/src/main/scheduler-host/script-runner.ts';
import { recordScheduleRunCostDirect } from '../../desktop/src/main/scheduler-host/runCostLedger.ts';
import { SchedulerScriptCapabilityBroker } from '../../desktop/src/main/scheduler-host/script-capability-broker.ts';
import { isManagedScheduledTarget } from '../../desktop/src/main/scheduler-host/restore-target.ts';
import { acquireSendToSessionLock, sendToSessionLocks } from '../../desktop/src/main/maker-ipc/sendToSessionLock.ts';
import { CONTINUE_AFTER_APP_EXIT_PROMPT } from '@cindy/maker-shared/synthetic-trigger';

const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-scheduler-e2e-')));
const inherited = process.env.XDT_OFFICIAL_SHARED_PROFILE;
delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
const ownerId = 'scheduler-fixture-owner';
let database, host, secondHost, hostScheduler, queue, maker, usageRecording, scheduledAgentHost;
const unexpected = () => { throw new Error('This script fixture must not access a desktop or external service'); };
const quote = value => process.platform === 'win32' ? `"${value.replaceAll('"', '""')}"`
  : `'${value.replaceAll("'", "'\\''")}'`;
try {
  configureHostOwner({ userDataDir: profile, ownerId });
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: process.env.CINDY_HOST_SQLITE_VEC_PATH || layout.sqliteVecPath });
  database = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => opened.db.close() });
  setCurrentDbClient(database, ownerId);
  createHostWorktreeLifecycle(profile);
  const file = path.join(profile, 'automation.mjs');
  await fs.writeFile(file, `
import readline from 'node:readline';
const protocol = 'cindy-script/1';
const send = value => process.stdout.write(JSON.stringify({ protocol, ...value }) + '\\n');
if (process.env.CINDY_HOST_OWNER_TOKEN || process.env.GNOME_KEYRING_CONTROL) process.exit(3);
send({ type: 'call', id: 'blocked', method: 'jira.get', params: { issue_key: 'TEST-1' } });
readline.createInterface({ input: process.stdin }).on('line', line => {
  const frame = JSON.parse(line);
  if (frame.id !== 'blocked') return;
  if (frame.type !== 'call_result' || frame.ok !== false || frame.error?.code !== 'CAPABILITY_DENIED') process.exit(2);
  send({ type: 'complete', resultText: 'script completed; capability guard retained' });
  process.exit(0);
});
`);
  const notices = [];
  const create = () => createSchedulerHost({
    createStorage: getDb => new DrizzleScheduleStorage(getDb, unexpected),
    createRunners(deps) {
      const notifier = { notify: async (_schedule, run) => { notices.push(run); } };
      return {
        notifier,
        promptRunner: new MakerScheduleRunner({ ...deps, notifier }, {}),
        scriptRunner: new ScriptScheduleRunner({ ...deps, notifier, windowsProcessJobAddon: layout.windowsProcessJobAddon ?? undefined,
          posixScopeLauncher: layout.posixScopeLauncher ?? undefined,
          broker: new SchedulerScriptCapabilityBroker({}, {
            findTrustedXdGhostForScript: unexpected, findTrustedPublicFeishuGhostForScript: unexpected,
            isScriptGhostAccountConnected: unexpected, getGhostCardService: unexpected,
            getGhostPipeDispatcher: unexpected, tryGetOrcaCollabService: unexpected,
            getSessionRowSnapshotStrict: unexpected, restoreArchivedSessionForSend: unexpected,
          }),
        }, { isManagedScheduledTarget, restoreScheduledTarget: unexpected }),
      };
    },
    isPassive: () => false, dialogueWorkspaceRoots: () => [], onStarted() {}, runInBackground: work => work(), async beforeReset() {},
  });
  const deps = { maker: {}, getDb: () => database.drizzle, logger: {} };
  host = create();
  const scheduler = await host.startScheduler(deps);
  const schedule = await scheduler.create({ name: 'Fixture automation', prompt: '', kind: 'cron',
    cronExpr: '0 9 * * *', timezone: 'UTC', recurring: true, manual: true,
    agentKind: 'codex', workingDir: profile, useWorktree: false, executionMode: 'script',
    scriptConfig: { command: `${quote(process.execPath)} ${quote(file)}`, capabilities: [] },
    notify: { desktop: true, feishu: false },
  });
  const { runId } = await scheduler.runNow(schedule.id);
  const runs = await host.getScheduleStorage().listRuns(schedule.id, 10);
  assert.equal(runs.find(run => run.id === runId)?.status, 'success', JSON.stringify(runs));
  assert.match(runs[0].resultText, /capability guard retained/);
  assert.equal(notices.length, 1);
  await host.resetScheduler();
  assert.equal(host.getSchedulerIfInitialized(), null);
  host = create();
  await host.startScheduler(deps);
  assert.equal((await host.getScheduleStorage().get(schedule.id)).id, schedule.id);
  assert.equal((await host.getScheduleStorage().listRuns(schedule.id, 10)).length, 1);
  assert.equal(notices.length, 1, 'restart must not replay the completed manual run');
  const sharedPeriodic = await host.getScheduleStorage().insert({ ...schedule,
    id: 'shared-periodic-running', manual: false, recurring: true, nextFireAt: undefined,
  });
  await host.getScheduleStorage().insertRun({
    id: 'shared-periodic-run', scheduleId: sharedPeriodic.id,
    firedAt: Date.now(), heartbeatAt: Date.now(), status: 'running',
  });
  secondHost = create();
  await secondHost.startScheduler(deps);
  assert.equal((await secondHost.getScheduleStorage().get(sharedPeriodic.id)).nextFireAt, undefined,
    'another engine must not replan the running owner into a second fire');
  assert.equal((await secondHost.getScheduleStorage().listRuns(sharedPeriodic.id, 10)).length, 1);
  await secondHost.resetScheduler();
  secondHost = null;
  const unsupportedOnce = await host.getScheduleStorage().insert({ ...schedule,
    id: 'unsupported-once', recurring: false, manual: false, intervalMs: 150, status: 'paused', nextFireAt: undefined,
    persistentSession: true, model: 'fixture-model', modelAgentKind: 'acp', providerId: 'acp-plugin:fixture:engine',
  });
  console.log('PASS shared scheduler: real script process, capability denial, SQLite run history, stop and restart without replay');
  await host.resetScheduler();

  const storage = new OwnerSessionStorage({ db: () => database });
  const sent = [];
  let nativeCompletionBarrier;
  const bootstrapped = [];
  const nativeStarts = [];
  const turns = [];
  const groupMessages = [];
  const fixtureAgent = agentKind => ({
    capabilities: Object.fromEntries(['switchModel', 'effort', 'setPermissionModeMidSession', 'rewind', 'memory']
      .map(key => [key, (key === 'switchModel' || (key === 'effort' && agentKind === 'codex')) ? { supported: true } : { supported: false, reason: 'not-implemented' }]).concat([['permissionModes', []]])),
    async startSession(opts, recordLocal = true) {
      if (recordLocal) nativeStarts.push({ sessionId: opts.sessionId, agentKind, model: opts.model, effort: opts.effort });
      const close = Promise.withResolvers();
      const pending = [];
      let wake = null;
      let closed = false;
      let { model } = opts;
      return {
        id: 'fixture-native-' + opts.sessionId, agentKind, get model() { return model; },
        async setModel(next) { model = next; },
        async setEffort() {},
        async setFastMode() {},
        async send(prompt) {
          sent.push(prompt);
          turns.push({ sessionId: opts.sessionId, agentKind, model, text: typeof prompt === 'string' ? prompt : JSON.stringify(prompt) });
          pending.push(true);
          wake?.resolve();
        },
        async *events() {
          while (!closed) {
            if (!pending.length) {
              wake = Promise.withResolvers();
              await Promise.race([wake.promise, close.promise]);
              wake = null;
            }
            if (!pending.shift()) continue;
            if (nativeCompletionBarrier?.sessionId === opts.sessionId) {
              scheduleEvents.emit('event', { type: 'fixture-native-busy', sessionId: opts.sessionId });
              await nativeCompletionBarrier.resume.promise;
            }
            yield { type: 'text', source: agentKind, data: { text: 'scheduled result', isFinal: true } };
            yield { type: 'done', source: agentKind, data: {
              result: 'scheduled result',
              ...(agentKind === 'codex' ? { usage: { promptTokens: 100, completionTokens: 20, cachedTokens: 10 } } : {}),
            } };
          }
        },
        async close() { closed = true; close.resolve(); },
        async abort() { closed = true; close.resolve(); },
        setInteractionResolver() {},
        getUsageSnapshot: () => ({ contextTokens: 1000, contextWindow: 200_000 }),
        ...(agentKind === 'pi' ? { previewModelSwitch: async () => ({ action: 'hot', windowVerified: false }) } : {}),
      };
    },
    async dispose() {},
    requiresCodexThreadHostTransfer: () => false,
  });
  const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; } };
  const remoteStarts = [];
  const remoteSends = [];
  const remoteSendSettings = [];
  const remoteMemory = [];
  const hostedRuns = [];
  const archivedRemoteSessions = new Set();
  const remotePeer = 'scheduled-agent-computer';
  let remoteAccess = true;
  let remoteOnline = true;
  let remoteGeneration = 0;
  let loseCallReceipt = false;
  let legacyExecutor = false;
  let legacyRuntimeSelection = false;
  let withdrawnProvider;
  let withdrawnModel;
  let withdrawnAxis;
  let executorRejectsFast = false;
  let runtimeCase;
  const runtimeReceipts = [];
  const runtimeWireModel = 'fixture-verified-wire-model';
  const selectionModel = 'fixture-next-model';
  const appliedModel = (model) => {
    if (model !== selectionModel) return model;
    if (runtimeCase === 'verified alias') return runtimeWireModel;
    if (runtimeCase === 'wrong model') return 'fixture-unverified-model';
    return model;
  };
  const changeAfterApply = (model) => {
    if (model !== selectionModel) return;
    if (runtimeCase === 'source revoked after apply') withdrawnProvider = 'remote-provider';
    if (runtimeCase === 'Fast withdrawn after apply') withdrawnAxis = 'Fast';
  };
  let catalogOverlap;
  const executorProviders = () => [{
    ...providers[0], id: 'remote-provider', remoteInvocationEnabled: true,
    models: {
      ...providers[0].models,
      'claude-code': [
        ...providers[0].models['claude-code'], { id: 'fixture-next-model', name: 'Next model' },
      ].map(model => ({ ...model, contextWindow: 200_000, contextWindowVerified: true })),
      codex: ['fixture-model', 'fixture-next-model'].filter(id => id !== withdrawnModel).map(id => ({
        id, name: id, contextWindow: 200_000, contextWindowVerified: true,
        efforts: id === 'fixture-next-model' && withdrawnAxis === 'effort' ? ['low'] : ['low', 'high'],
        defaultEffort: 'low', supportsFastMode: id !== 'fixture-next-model' || withdrawnAxis !== 'Fast',
        ...(id === selectionModel && runtimeCase === 'verified alias' ? {
          selectedInterface: { wireModelId: runtimeWireModel },
        } : {}),
      })),
    },
  }];
  scheduledAgentHost = createRemoteAgentHost({
    checkHostedReserve: async () => 'ok',
    runtimeSelectionDeviceId: () => remotePeer,
    bindOwnerProviderRoute: bindHostedSessionProvider,
    runsRoot: path.join(profile, 'remote-agent-host'),
    captureOwner: () => 'fixture',
    isOwnerCurrent: () => true,
    isControllerAuthorized: id => id === 'schedule-host' && remoteAccess,
    isAgentAvailable: kind => kind === 'claude-code' || kind === 'codex',
    providerAccess: {
      resolve: async (kind, model, providerId, _controller, _sessionId, context) =>
        resolveSharedProviderId(executorProviders(), id => remoteAccess && id !== withdrawnProvider, kind, model, providerId, context),
      isAllowed: (providerId) => providerId === 'remote-provider' && remoteAccess && providerId !== withdrawnProvider,
    },
    async startHosted(input) {
      hostedRuns.push(input);
      remoteStarts.push({ providerId: input.options.providerId, model: input.options.model });
      remoteMemory.push({ enabled: input.options.makerMemoryEnabled, index: input.options.makerMemoryIndexSnapshot });
      const handle = await fixtureAgent(input.kind).startSession({ ...input.options, sessionId: remotePeer + remoteStarts.length }, false);
      let model = appliedModel(input.options.model);
      changeAfterApply(input.options.model);
      let effort = input.options.effort;
      let fastMode = !executorRejectsFast && (input.options.fastMode ?? false);
      return {
        ...handle,
        id: input.options.resumeSessionId ?? handle.id,
        get model() { return model; },
        get appliedHostedStartupSelection() {
          return runtimeCase === 'native tier unconfirmed' ? undefined : { model, effort: effort ?? null, fastMode };
        },
        async applyHostedRuntimeSelection(newModel, settings) {
          await this.setModel(newModel);
          if (runtimeCase === 'native Fast rejected') throw new Error('Fixture native Fast update refused');
          if (settings.effort !== null) await this.setEffort(runtimeCase === 'native effort downgraded' ? 'high' : settings.effort);
          await this.setFastMode(settings.fastMode);
          if (runtimeCase === 'native tier unconfirmed') throw new Error('Fixture native request tier unavailable');
          return { model, effort: effort ?? null, fastMode };
        },
        async setModel(newModel) { model = appliedModel(newModel); changeAfterApply(newModel); },
        async setEffort(value) { effort = value; },
        async setFastMode(value) { fastMode = executorRejectsFast ? false : value; },
        getEffort: () => effort,
        getFastMode: () => fastMode,
        async requiresModelSwitchRebuild() { return false; },
        getUsageSnapshot: () => ({ contextTokens: 1000, contextWindow: 200_000 }),
        async send(prompt, options) {
          remoteSends.push(prompt);
          remoteSendSettings.push({ model, effort, fastMode });
          return handle.send(prompt, options);
        },
      };
    },
  });
  const remoteLink = {
    captureRemoteAgentAccess(peer) {
      const generation = remoteGeneration;
      const assertCurrent = () => {
        if (!remoteAccess || generation !== remoteGeneration) throw new Error('[REMOTE_AGENT_ACCESS_DENIED] Fixture access revoked');
      };
      assertCurrent();
      return assertCurrent;
    },
    async listAccountDevices() {
      return { devices: [{ deviceId: remotePeer, name: 'Fixture Agent computer', isSelf: false,
        online: remoteOnline, controlEnabled: remoteAccess, remoteControlEnabled: remoteAccess }] };
    },
    async invokeRemoteAgent(peer, channel, [request], options) {
      assert.equal(peer, remotePeer);
      options?.beforeDispatch?.();
      if (channel === 'maker:provider:list') {
        const providers = catalogOverlap?.snapshot ?? executorProviders();
        if (catalogOverlap) {
          assert.equal(options?.noResultCache, true);
          const { release } = catalogOverlap;
          if (++catalogOverlap.reads > 1) await release.promise;
        }
        return { ok: true, result: { providers } };
      }
      assert.equal(channel, REMOTE_AGENT_CHANNEL);
      const result = await scheduledAgentHost.handle('schedule-host', request);
      if (legacyExecutor && request.op === 'caps') return { ok: true, result: { ...result, virtualWorkspace: false } };
      if (legacyRuntimeSelection && request.op === 'caps') return { ok: true, result: { ...result, runtimeSelectionReceipt: undefined } };
      if (request.op === 'poll' && runtimeCase) {
        for (const run of result.runs) {
          if (!run.data) continue;
          const data = Buffer.from(run.data, 'base64').toString('utf8');
          const forwarded = data.replace(/"deviceId":"scheduled-agent-computer"[^\n]*?"requestedModel":"fixture-next-model"[^\n]*?}/g, receipt => {
            runtimeReceipts.push(JSON.parse('{' + receipt));
            return runtimeCase === 'wrong receipt device' ? receipt.replace(remotePeer, 'X' + remotePeer.slice(1)) : receipt;
          });
          if (forwarded !== data) run.data = Buffer.from(forwarded).toString('base64');
        }
      }
      if (loseCallReceipt && request.op === 'call' && request.method === 'send') {
        return { ok: false, error: { code: 'INVOKE_TIMEOUT', message: 'Lost send receipt' } };
      }
      return { ok: true, result };
    },
  };
  maker = new Maker({
    agents: Object.fromEntries(['claude-code', 'codex', 'pi'].map(kind => [kind, fixtureAgent(kind)])),
    storage,
    logger,
    startDeviceAgentSession: createHostScheduleAgentStarter({
      link: () => remoteLink, rgPath: () => 'rg', codexPath: () => 'fixture-unused-codex', mcpProviders: [],
      prepareMcpBridge: async () => null, disabledSkillPaths: () => [],
      makerMemory: {
        isEnabled: () => true,
        getProjectMemoryDirectory: () => undefined,
        getPromptIndex: async () => 'fixture Host memory index',
      },
    }),
  });
  const hub = createEventHub();
  const createMessage = createHostMessageStore({ getOwner: getCurrentDbClientSnapshot,
    publish: event => hub.publish(event), commitMediaRefs: async () => {} });
  usageRecording = createHostUsageRecording({
    pricing: { getGatewayModelPricing: async () => null, getGatewayModelPricingForModel: async () => null,
      getGatewayAccountCurrency: () => 'USD' },
    isOpenAiSubscriptionProviderId: () => false,
    readGatewayKey: () => null,
    codexProxyAuthInjection: () => 'env-key',
    isProfileHeld: () => queue.isHeldForDesktop(),
  });
  const pendingHandoff = createHostAgentHandoffPending({
    getOwner: getCurrentDbClientSnapshot, publish: event => hub.publish(event), log: logger,
  });
  let selectionId;
  const selectionTasks = new Set();
  const runtimeQueueHooks = hostRuntimeSelectionQueueHooks(() => runtimeSelection, { isSessionRestarting: () => false });
  queue = createInputQueue({
    applyPendingAgentSwitch: (id, options) => selectionTasks.has(id) ? runtimeQueueHooks.applyPendingAgentSwitch(id, options) : undefined,
    readDispatchRoute: session => selectionTasks.has(session.id) ? runtimeQueueHooks.readDispatchRoute(session) : undefined,
    supportsDeviceAgent: true, getMaker: () => maker, getOwner: getCurrentDbClientSnapshot,
    usage: usageRecording,
    resumeInterruptedScheduleRun: (id, enqueue) => hostScheduler.resumeInterruptedScheduleRun(id, enqueue),
    getPersistedClientIds: getPersistedInputClientIds,
    loadQueueSnapshot: loadAgentInputQueueSnapshotState,
    persistQueueSnapshot: saveAgentInputQueueSnapshot,
    async readSession(id) {
      const meta = await storage.get(id);
      if (!meta) throw new Error('Scheduled fixture task is missing');
      const row = opened.db.prepare('SELECT source, permission_mode AS permissionMode, plan_mode_enabled AS planModeEnabled FROM sessions WHERE id = ?').get(id);
      return { ...meta, ...row, planModeEnabled: Boolean(row?.planModeEnabled),
        status: archivedRemoteSessions.has(id) ? 'archived' : 'active', workingDir: meta.workDir };
    },
    async restoreArchivedSessionForSend(id, options) {
      options?.assertAdmitted();
      if (archivedRemoteSessions.delete(id)) {
        opened.db.prepare("UPDATE sessions SET status = 'active' WHERE id = ?").run(id);
      }
    },
    hub, persistMessage: createMessage, admitLocalRoute: async () => {},
  });
  const events = [];
  const scheduleEvents = new EventEmitter();
  const touchUserSend = createHostTouchUserSend({ getOwner: getCurrentDbClientSnapshot,
    publish: event => events.push(event), broadcastRecentWorkdirsChanged() {} });
  const providers = [{ id: 'fixture-source', name: 'Fixture source', source: 'user', connected: true,
    auth: { method: 'apiKey' },
    agents: ['claude-code', 'codex', 'pi'], routing: {
      'claude-code': { authStrategy: 'api-key' }, codex: { authStrategy: 'api-key' }, pi: { authStrategy: 'api-key' },
    },
    models: Object.fromEntries(['claude-code', 'codex', 'pi'].map(kind => [kind,
      [{ id: 'fixture-model', name: 'Fixture model', efforts: [] }]])) },
  { id: 'chosen-source', name: 'Chosen source', source: 'user', connected: true,
    auth: { method: 'apiKey' },
    agents: ['claude-code', 'codex', 'pi'], routing: {
      'claude-code': { authStrategy: 'api-key' }, codex: { authStrategy: 'api-key' }, pi: { authStrategy: 'api-key' },
    },
    models: Object.fromEntries(['claude-code', 'codex', 'pi'].map(kind => [kind,
      [{ id: 'chosen-model', name: 'Chosen model', efforts: [] }]])) }];
  for (const agent of ['claude-code', 'codex', 'pi']) {
    await applyHostNewMakerDraftPref({
      agent, modelId: 'chosen-model', providerId: 'chosen-source', active: true,
    });
  }
  resetHostDraftPreferencesReadCacheForTest();
  let hold = null;
  let holdAfterClaimRead = 0;
  let piTransactions = 0;
  let piSelectionBarrier;
  let providerReads = 0;
  const buddyId = 'scheduled-buddy';
  let homeGeneration = 1;
  let buddyHomeLocal = true;
  let buddyHomeUnconfirmed = false;
  let buddyRoute = { harness: 'pi', model: 'fixture-model', providerId: 'fixture-source' };
  let projectBootstrapBarrier;
  const groupPreparations = [];
  const agentLocation = createHostScheduleAgentLocation(() => remoteLink);
  const windowProtection = createContextOverflowRollover({
    getSessionRow: async id => opened.db.prepare('SELECT sdk_session_id AS sdkSessionId, agent_kind AS agentKind, status FROM sessions WHERE id = ?').get(id),
    getLiveSession: id => maker.getSession(id),
    drainPersistQueue: async () => {},
    withCloseSuppressed: async (_id, run) => run(),
    log: logger,
  });
  const runtimeSelection = createHostRuntimeSelection({
    agentLocation: createHostTaskAgentLocation(agentLocation, {
      captureAccess: () => assert.fail('no shared provider here'),
      prepareAccess: async () => assert.fail('no shared provider here'),
      readRuntimeCatalog: async () => assert.fail('no shared provider here'),
    }),
    getMaker: () => maker, getMakerIfReady: () => maker, publish: event => hub.publish(event),
    createDbMessage: createMessage, userDataDir: profile, inputQueue: { ...queue, contextRecoveryRollover: () => windowProtection },
    pendingHandoff,
    listProviderViews: async () => providers,
    resolveConfiguredContextWindow: () => null,
    readStoredSessionContextWindowBudget: async () => null,
    contextWindowBudgetChangesEffectiveWindow: () => false,
    codexProxyAuthInjectionState: () => null,
    readProviderGroupBinding: () => null, readProviderGroup: () => null,
    log: logger,
  });
  hostScheduler = createHostScheduler({
    agentLocation,
    prepareBoundTaskForSend: (...args) => runtimeSelection.prepareBoundScheduleForSend(...args),
    boundModel: () => runtimeSelection,
    notifications: () => ({ feishu: () => null, async publishWecom(markdown) { groupMessages.push(markdown.split('\n')[0]); } }),
    readyWaitMs: 50,
    getManagedWorktreeReadinessForSession: async (_id, dir) =>
      fs.stat(dir).then((stat) => (stat.isDirectory() ? 'ready' : 'retry'), () => 'retry'),
    ensureAttachedWorktreeReadyForSession: async () => ({ status: 'ready' }),
    teammateProjects: {
      readModelChain: async () => [buddyRoute],
      async captureHome(id) {
        assert.equal(id, buddyId);
        if (buddyHomeUnconfirmed) return null;
        if (!buddyHomeLocal) return 'elsewhere';
        const captured = homeGeneration;
        return { assertCurrent() {
          if (!buddyHomeLocal || captured !== homeGeneration) throw new Error('Buddy home changed');
        } };
      },
    },
    schedulerQueue: queue.schedulerQueue,
    profileHoldGeneration: () => queue.profileHoldGeneration(),
    workingDirectory: hostSchedulerWorkingDirectoryPorts(() => queue.workingDirectoryRecovery()),
    scriptBroker: new SchedulerScriptCapabilityBroker({}, {
      findTrustedXdGhostForScript: unexpected, findTrustedPublicFeishuGhostForScript: unexpected,
      isScriptGhostAccountConnected: unexpected, getGhostCardService: unexpected,
      getGhostPipeDispatcher: unexpected, tryGetOrcaCollabService: unexpected,
      getSessionRowSnapshotStrict: unexpected, restoreArchivedSessionForSend: unexpected,
    }),
    modelGroupStart: {
      async prepare(groupId) {
        groupPreparations.push(groupId);
        return { token: 'fixture-group-token', route: {
          agentKind: 'claude-code', model: 'fixture-model', providerId: 'fixture-source', agentDeviceId: null,
        } };
      },
      canRoute: async () => true,
      exists: async () => true,
    },
    resolveBoundModelGroup: async () => ({ kind: 'follow-target' }),
    commitBoundModelGroupDecision: () => {},
    async applyPiModelSelectionUnderLock(assertWritable, id, model, providerId, previousRoute, options) {
      piTransactions++;
      assert.equal((await storage.get(id))?.agentKind, 'pi');
      assert.equal(options?.refreshPiConfiguration, true);
      assert.equal(options?.source, 'agent');
      assert.ok(previousRoute);
      assert.equal(model, 'fixture-model');
      assert.equal(providerId, 'fixture-source');
      if (piSelectionBarrier?.sessionId === id) {
        scheduleEvents.emit('event', { type: 'fixture-pi-preparing', sessionId: id });
        await piSelectionBarrier.resume.promise;
        assertWritable();
      }
      return { status: 'applied' };
    },
    readAutoReviewHistory: id => queue.readAutoReviewHistory(id),
    restoreArchivedSessionForSend: async () => {},
    profileHold: () => {
      if (holdAfterClaimRead > 0) {
        holdAfterClaimRead--;
        if (holdAfterClaimRead === 0) hold = 'HOST_PROFILE_IN_USE_BY_DESKTOP: availability edge';
      }
      return hold ?? queue?.profileHoldReason() ?? null;
    }, listProviders: async () => { providerReads++; return providers; }, agents: () => ['claude-code', 'codex', 'pi'],
    quietArchive: {
      getLiveSession: id => maker?.getSession(id),
      lastUserActionAt: id => queue.schedulerQueue().getLastUserActionAt(id),
      isBusy: id => queue.schedulerQueue().isSessionBusy(id),
      hasPendingInput: id => queue.schedulerQueue().hasPendingInput(id),
      publish: id => events.push({ type: 'quiet_archived', sessionId: id }),
    },
    bootstrapSession(opts, signal, assertOwner) {
      assertOwner();
      bootstrapped.push({ model: opts.model, providerId: opts.providerId });
      const started = maker.createSession(opts, signal);
      const barrier = projectBootstrapBarrier;
      if (!barrier) return started;
      return started.then(async session => {
        barrier.entered.resolve();
        await barrier.release.promise;
        return session;
      });
    },
    onSessionCreated() {}, broadcastSessionPatched() {},
    publish(event) { events.push(event); scheduleEvents.emit('event', event); },
    logger: {},
    createMessage, rewindPersistedUserMessageAfterClear: unexpected, touchUserSendInDb: touchUserSend,
    wireSessionToIpc: session => queue.wireHostSession(session), isSessionInTurn: queue.isTurnRunning,
    noteSilentStopUserSend: queue.noteSilentStopUserSend, onSilentStopSettled: queue.onSilentStopSettled,
    agentHandoffPending: { peek: async () => null, consume() {} },
  });
  const startup = {
    maker, getDb: () => database.drizzle,
    beforeDispatchUserTurn: queue.beginHostTurn,
    onUndispatchedUserTurn: queue.cancelUndispatchedHostTurn,
  };
  await hostScheduler.start(startup);
  const waitForRunSettled = (runId) => {
    const scheduler = hostScheduler.mcp.getScheduler();
    if (!scheduler) return Promise.resolve();
    const isInflight = () => scheduler.getRuntimeSnapshot().inFlightRuns.some(run => run.runId === runId);
    if (!isInflight()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        scheduler.off('runtime-state', onState);
        reject(new Error(`scheduled run ${runId} did not settle`));
      }, 30_000);
      const onState = () => {
        if (isInflight()) return;
        clearTimeout(timeout);
        scheduler.off('runtime-state', onState);
        resolve();
      };
      scheduler.on('runtime-state', onState);
    });
  };
  const invoke = async (method, ...args) => {
    const result = await hostScheduler.operations['maker:schedule:' + method](...args);
    if (method === 'run-now' && result?.runId) await waitForRunSettled(result.runId);
    return result;
  };
  const input = {
    name: 'Headless Agent timer', prompt: 'fixture prompt', kind: 'cron',
    cronExpr: '0 9 * * *', timezone: 'UTC', recurring: false, manual: true, intervalMs: 150,
    workingDir: profile, agentKind: 'claude-code',
    useWorktree: false, notify: { desktop: false, feishu: false },
  };
  const leaseStore = new DrizzleResidentLeaseStore(() => database.drizzle);
  const hostBroker = createHostSchedulerScriptBroker({ plugins: () => null,
    residentLeaseStore: leaseStore, scriptStateDir: path.join(profile, 'automation-state'),
    listProviders: async () => providers, restoreArchivedSessionForSend: async () => {},
    usage: { deviceLink: () => null, held: () => false, holdGeneration: () => 0, selfDeviceId: () => null } });
  const availability = async granted => {
    const advertised = await hostBroker.call({ method: 'host.capabilities', params: {} },
      new Set(granted), { schedule: input });
    return new Map(advertised.methods.map(entry => [entry.method, entry.available]));
  };
  const withUsage = await availability(['sessions.dispatch', 'settings.read', 'usage.read']);
  assert.equal(withUsage.get('usage.get_subscription_usage'), true);
  for (const method of ['sessions.dispatch', 'settings.list_provider_share_members',
    'usage.get_provider_usage_history', 'usage.get_provider_group']) {
    assert.equal(withUsage.get(method), false, method);
  }
  const withoutUsage = await availability(['sessions.dispatch', 'settings.read']);
  for (const method of ['usage.get_subscription_usage', 'usage.get_provider_usage_history', 'usage.get_provider_group']) {
    assert.equal(withoutUsage.get(method), false, method);
  }
  await assert.rejects(
    hostBroker.call({ method: 'usage.get_provider_usage_history', params: { providerId: 'p' } },
      new Set(['usage.read']), { schedule: input }),
    error => error.code === 'UNSUPPORTED_CAPABILITY');
  await assert.rejects(
    hostBroker.call({ method: 'usage.get_subscription_usage', params: {} },
      new Set(['settings.read']), { schedule: input }),
    error => error.code === 'CAPABILITY_DENIED');
  const hookFile = path.join(profile, 'schedule-hook.mjs');
  await fs.writeFile(hookFile, `console.log(JSON.stringify({ hostToken: process.env.CINDY_HOST_OWNER_TOKEN ?? null,
    keyring: process.env.GNOME_KEYRING_CONTROL ?? null, path: process.env.PATH ? 'present' : 'missing',
    httpsProxy: process.env.HTTPS_PROXY ?? null, httpProxy: process.env.http_proxy ?? null,
    malformedProxy: process.env.All_Proxy === undefined ? 'absent' : 'present',
    databaseUrl: process.env.DATABASE_URL === undefined ? 'absent' : 'present',
    sentryDsn: process.env.SENTRY_DSN === undefined ? 'absent' : 'present',
    endpointList: process.env.HOOK_ENDPOINTS === undefined ? 'absent' : 'present',
    publicUrl: process.env.HOOK_PUBLIC_URL ?? null }));`);
  const priorHostToken = process.env.CINDY_HOST_OWNER_TOKEN;
  const priorKeyring = process.env.GNOME_KEYRING_CONTROL;
  const hookEnvFixture = {
    CINDY_HOST_OWNER_TOKEN: 'fixture-not-a-secret',
    GNOME_KEYRING_CONTROL: '/fixture/keyring/socket',
    HTTPS_PROXY: 'https://fixture-user:fake-proxy-password@proxy.example.invalid:8443',
    http_proxy: 'http://fixture-user:fake-proxy-password@proxy.example.invalid:8080',
    All_Proxy: 'http://fixture-user:fake-proxy-password@[invalid',
    DATABASE_URL: 'postgresql://fixture-user:fake-db-password@db.example.invalid/db',
    SENTRY_DSN: 'https://fixture-identifier@errors.example.invalid/1',
    HOOK_ENDPOINTS: 'https://public.example.invalid https://fixture-user:fake-password@service.example.invalid',
    HOOK_PUBLIC_URL: 'https://public.example.invalid/path/@fixture',
  };
  const priorHookEnv = Object.entries(hookEnvFixture).map(([name]) => [name, process.env[name]]);
  Object.assign(process.env, hookEnvFixture);
  let boundTargetSessionId;
  try {
    const hookPlan = await invoke('create', {
      ...input, name: 'Host hook plan',
      preRunHook: { command: `${quote(process.execPath)} ${quote(hookFile)}` },
    });
    const hookFire = await invoke('run-now', hookPlan.id);
    const hookRun = (await invoke('list-runs', hookPlan.id, 10)).find(row => row.id === hookFire.runId);
    assert.equal(hookRun?.status, 'success', JSON.stringify(hookRun));
    assert.deepEqual(JSON.parse(hookRun.preRunHookResult.stdout.trim()), {
      hostToken: null, keyring: null, path: 'present',
      httpsProxy: 'https://proxy.example.invalid:8443/', httpProxy: 'http://proxy.example.invalid:8080/',
      malformedProxy: 'absent', databaseUrl: 'absent', sentryDsn: 'absent', endpointList: 'absent',
      publicUrl: hookEnvFixture.HOOK_PUBLIC_URL,
    });
    boundTargetSessionId = hookRun.sessionId;
    await invoke('delete', hookPlan.id);
  } finally {
    for (const [name, value] of priorHookEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
  const noisyHook = path.join(profile, 'noisy-hook.mjs');
  const privateTail = 'FIXTURE_PRIVATE_TAIL';
  await fs.writeFile(noisyHook, `process.stderr.write('x'.repeat(10000) + ${JSON.stringify(privateTail)}); process.exit(1);`);
  const noisyPlan = await invoke('create', { ...input, name: 'Host bounded hook output',
    preRunHook: { command: `${quote(process.execPath)} ${quote(noisyHook)}` } });
  await invoke('run-now', noisyPlan.id);
  const [noisyRun] = await invoke('list-runs', noisyPlan.id, 1);
  assert.equal(noisyRun.status, 'failed');
  assert.equal(JSON.stringify(noisyRun).includes(privateTail), false,
    'a late private tail must not enter the run record or failure summary');
  assert.equal(noisyRun.preRunHookResult.stderr.length <= 8192, true);
  await invoke('delete', noisyPlan.id);
  await assert.rejects(invoke('create', { ...input, notify: { desktop: true, feishu: false } }),
    { code: 'INVALID_PARAMS' });
  await assert.rejects(invoke('create', { ...input, agentDeviceId: 'other-device',
    model: 'fixture-model', providerId: 'fixture-source' }),
    { code: 'INVALID_PARAMS' });
  await assert.rejects(invoke('create', { ...input, workingDir: path.join(profile, 'missing') }),
    { code: 'INVALID_PARAMS' });
  const { prompt: _scriptPrompt, ...scriptInput } = input;
  const scriptPlan = await invoke('create', {
    ...scriptInput, name: 'Host script plan', workspaceKind: 'project',
    executionMode: 'script',
    scriptConfig: { command: `${quote(process.execPath)} ${quote(file)}`, capabilities: [] },
  });
  assert.equal((await invoke('get', scriptPlan.id)).prompt, '');
  await assert.rejects(invoke('create', scriptInput), { code: 'INVALID_PARAMS' });
  process.env.CINDY_HOST_OWNER_TOKEN = 'fixture-not-a-secret';
  process.env.GNOME_KEYRING_CONTROL = '/fixture/keyring/socket';
  try {
    const scriptFire = await invoke('run-now', scriptPlan.id);
    assert.equal((await invoke('list-runs', scriptPlan.id, 10)).find(row => row.id === scriptFire.runId)?.status, 'success');
  } finally {
    if (priorHostToken === undefined) delete process.env.CINDY_HOST_OWNER_TOKEN;
    else process.env.CINDY_HOST_OWNER_TOKEN = priorHostToken;
    if (priorKeyring === undefined) delete process.env.GNOME_KEYRING_CONTROL;
    else process.env.GNOME_KEYRING_CONTROL = priorKeyring;
  }
  await invoke('delete', scriptPlan.id);
  const residentFile = path.join(profile, 'resident-fixture.cjs');
  await fs.writeFile(residentFile, `const rl = require('node:readline').createInterface({ input: process.stdin });
const emit = frame => process.stdout.write(JSON.stringify({ protocol: 'cindy-script/1', ...frame }) + '\\n');
rl.on('line', line => {
  const frame = JSON.parse(line);
  if (frame.type === 'start') emit({ type: 'ready', lifecycle: 'resident', heartbeatIntervalMs: frame.heartbeatIntervalMs });
  if (frame.type === 'event') emit({ type: 'event_result', seq: frame.seq, ok: true, summary: 'resident fixture' });
  if (frame.type === 'stop') { emit({ type: 'complete' }); process.exit(0); }
});`);
  const residentTargetId = 'resident-owner-fixture';
  await storage.create({ id: residentTargetId, title: residentTargetId, agentKind: 'claude-code',
    model: 'fixture-model', providerId: 'fixture-source', workDir: profile });
  const residentPlan = await invoke('create', {
    ...scriptInput, name: 'Host resident plan', workspaceKind: 'project', executionMode: 'script', lifecycle: 'resident',
    targetSessionId: residentTargetId,
    scriptConfig: { command: `${quote(process.execPath)} ${quote(residentFile)}`, capabilities: [] },
  });
  const residentFire = await invoke('run-now', residentPlan.id);
  const residentRun = (await invoke('list-runs', residentPlan.id, 10)).find(row => row.id === residentFire.runId);
  assert.equal(residentRun?.status, 'success', JSON.stringify(residentRun));
  const residentLease = await leaseStore.read(residentPlan.id);
  assert.ok(residentLease?.pid, 'Host owns the real resident child');
  hold = 'HOST_PROFILE_IN_USE_BY_DESKTOP: resident fixture';
  const shutdownResident = ResidentSupervisor.prototype.shutdown;
  try {
    ResidentSupervisor.prototype.shutdown = async () => {
      throw Object.assign(new Error('fixture stop unconfirmed'), { code: 'RESIDENT_STOP_UNCONFIRMED' });
    };
    await assert.rejects(hostScheduler.holdResidents(), { code: 'RESIDENT_STOP_UNCONFIRMED' });
    hold = null;
    await assert.rejects(hostScheduler.resumeResidents(), { code: 'RESIDENT_STOP_UNCONFIRMED' });
    assert.equal((await leaseStore.read(residentPlan.id))?.generation, residentLease.generation);
    assert.equal((await leaseStore.read(residentPlan.id))?.pid, residentLease.pid);
    hold = 'HOST_PROFILE_IN_USE_BY_DESKTOP: resident fixture';
  } finally {
    ResidentSupervisor.prototype.shutdown = shutdownResident;
  }
  await hostScheduler.holdResidents();
  assert.equal((await leaseStore.read(residentPlan.id))?.state, 'stopped');
  assert.throws(() => process.kill(residentLease.pid, 0), { code: 'ESRCH' });
  await assert.rejects(invoke('run-now', residentPlan.id), { code: 'PRECONDITION_FAILED' });
  opened.db.prepare("UPDATE sessions SET status = 'deleted' WHERE id = ?").run(residentTargetId);
  hold = null;
  await hostScheduler.resumeResidents();
  const deniedLease = await leaseStore.read(residentPlan.id);
  assert.equal(deniedLease?.generation, residentLease.generation);
  assert.equal(deniedLease?.state, 'stopped');
  assert.equal(deniedLease?.pid, null);
  assert.equal((await invoke('list-runs', residentPlan.id, 10)).length, 1);
  opened.db.prepare("UPDATE sessions SET status = 'active' WHERE id = ?").run(residentTargetId);
  await hostScheduler.resumeResidents();
  const resumedLease = await leaseStore.read(residentPlan.id);
  assert.ok(resumedLease?.pid);
  assert.ok(resumedLease.generation > residentLease.generation);
  assert.equal(resumedLease.state, 'ready');
  assert.equal((await invoke('list-runs', residentPlan.id, 10)).length, 1, 'profile release does not replay an event');
  await invoke('pause', residentPlan.id);
  assert.equal((await leaseStore.read(residentPlan.id))?.state, 'stopped');
  await invoke('delete', residentPlan.id);
  await assert.rejects(invoke('create', { ...input, name: 'Unavailable Host script capability', prompt: '',
    workspaceKind: 'project', executionMode: 'script',
    scriptConfig: { command: `${quote(process.execPath)} ${quote(file)}`, capabilities: ['sessions.dispatch'] },
  }), { code: 'INVALID_PARAMS' });
  const treeScript = path.join(profile, 'spawn-grandchild.mjs');
  const startedMarker = path.join(profile, 'spawned-child');
  const lateMarkers = { script: path.join(profile, 'late-child-write-script'), hook: path.join(profile, 'late-child-write-hook') };
  await fs.writeFile(treeScript, `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const child = spawn(process.execPath, ['-e', 'setTimeout(() => require("node:fs").writeFileSync(process.argv[1], "late"), 2500); setInterval(() => {}, 1000)', process.argv[2]], { stdio: 'ignore' });
writeFileSync(${JSON.stringify(startedMarker)}, String(child.pid));
setInterval(() => {}, 1000);
`);
  const timedScript = await invoke('create', {
    ...input, name: 'Host script tree timeout', prompt: '', workspaceKind: 'project',
    executionMode: 'script', scriptConfig: {
      command: `${quote(process.execPath)} ${quote(treeScript)} ${quote(lateMarkers.script)}`, capabilities: [], timeoutMs: 1500,
    },
  });
  const timedScriptFire = await invoke('run-now', timedScript.id);
  assert.equal((await invoke('list-runs', timedScript.id, 1))[0]?.status, 'failed');
  assert.ok(timedScriptFire.runId);
  assert.ok((await fs.stat(startedMarker)).isFile(), 'script spawned its grandchild before timing out');
  await invoke('delete', timedScript.id);
  await fs.rm(startedMarker);
  const timedHook = await invoke('create', {
    ...input, name: 'Host hook tree timeout', preRunHook: {
      command: `${quote(process.execPath)} ${quote(treeScript)} ${quote(lateMarkers.hook)}`, timeoutMs: 1500,
    },
  });
  const timedHookFire = await invoke('run-now', timedHook.id);
  assert.equal((await invoke('list-runs', timedHook.id, 1))[0]?.status, 'failed');
  assert.ok(timedHookFire.runId);
  assert.ok((await fs.stat(startedMarker)).isFile(), 'hook spawned its grandchild before timing out');
  await invoke('delete', timedHook.id);
  await delay(1200);
  if (process.platform === 'win32') {
    const survivingRoutes = [];
    for (const [route, marker] of Object.entries(lateMarkers)) {
      const survived = await fs.stat(marker).then(() => true, error => {
        if (error.code !== 'ENOENT') throw error;
        return false;
      });
      if (survived) survivingRoutes.push(route);
    }
    assert.ok(survivingRoutes.length < 2, 'timed-out Windows process trees: both script and hook descendants survived');
    for (const route of survivingRoutes) {
      console.log(`KNOWN-DIFF win32 scheduler tree kill: descendant survived taskkill /T (${route})`);
    }
  } else {
    for (const [route, marker] of Object.entries(lateMarkers)) {
      await assert.rejects(fs.stat(marker), { code: 'ENOENT' }, `timed-out ${route} descendants cannot write later`);
    }
  }
  const beforeBoundSessions = opened.db.prepare('SELECT count(*) AS n FROM sessions').get().n;
  const boundPlan = await invoke('create', {
    ...input, name: 'Bound Host plan', prompt: 'bound followup',
    targetSessionId: boundTargetSessionId, persistentSession: true,
  });
  const boundFire = await invoke('run-now', boundPlan.id);
  const boundRun = (await invoke('list-runs', boundPlan.id, 10)).find(row => row.id === boundFire.runId);
  assert.equal(boundRun?.status, 'success', JSON.stringify(boundRun));
  assert.equal(boundRun.sessionId, boundTargetSessionId);
  assert.equal(opened.db.prepare('SELECT count(*) AS n FROM sessions').get().n, beforeBoundSessions);
  assert.equal(opened.db.prepare('SELECT count(*) AS n FROM messages WHERE session_id = ? AND role = ? AND content = ?')
    .get(boundTargetSessionId, 'user', 'bound followup').n, 1);
  await invoke('delete', boundPlan.id);

  const originalModels = providers[0].models['claude-code'];
  const boundModels = variants => {
    providers[0].models['claude-code'] = [
      ...originalModels,
      ...variants.map(id => ({ id, name: id, efforts: ['high'] })),
    ];
  };
  try {
    for (const [kind, variants, expected] of [
      ['unique', ['xai/renewed'], 'xai/renewed'],
      ['ambiguous', ['xai/renewed', 'chatgpt/renewed'], 'renewed'],
      ['pending', ['xai/renewed'], 'fixture-model'],
    ]) {
      boundModels(variants);
      const id = `bound-rename-${kind}`;
      await storage.create({ id, title: id, agentKind: 'claude-code',
        model: 'renewed', providerId: 'fixture-source', workDir: profile,
        ...(kind === 'unique' ? { effort: 'high' } : {}) });
      if (kind === 'pending') await runtimeSelection.setModel(id, 'fixture-model', 'fixture-source');
      const before = sent.length;
      const plan = await invoke('create', { ...input, name: id, prompt: id, targetSessionId: id });
      const { runId } = await invoke('run-now', plan.id);
      const [run] = await invoke('list-runs', plan.id, 1);
      assert.equal(run?.id, runId);
      const route = opened.db.prepare('SELECT model, provider_id AS providerId, agent_kind AS kind, effort FROM sessions WHERE id = ?').get(id);
      assert.equal(route.model, expected, JSON.stringify(run));
      assert.equal(route.providerId, 'fixture-source');
      assert.equal(route.kind, 'cc');
      if (kind === 'unique') assert.equal(route.effort, 'high');
      if (kind !== 'ambiguous') {
        assert.equal(run.status, 'success', JSON.stringify(run));
        const native = nativeStarts.find(start => start.sessionId === id);
        assert.equal(native?.model, expected);
        if (kind === 'unique') assert.equal(native?.effort, 'high');
        assert.equal(sent.length, before + 1);
      }
      await invoke('delete', plan.id);
    }
  } finally {
    providers[0].models['claude-code'] = originalModels;
  }
  const boundTask = async (id, agentKind = 'claude-code') => {
    await storage.create({ id, title: id, agentKind, model: 'fixture-model', providerId: 'fixture-source', workDir: profile });
    selectionTasks.add(id);
    const own = { kind: agentKind === 'claude-code' ? 'cc' : agentKind, model: 'fixture-model', providerId: 'fixture-source', baseline: null };
    const route = () => opened.db.prepare(`SELECT agent_kind AS kind, model, provider_id AS providerId,
      scheduled_model_baseline AS baseline FROM sessions WHERE id = ?`).get(id);
    const turnsOf = text => turns.filter(turn => turn.sessionId === id && turn.text.includes(text))
      .map(turn => [turn.agentKind, turn.model]);
    const settled = async (plan, runs = 1) => {
      let list;
      for (let remaining = 100; remaining > 0; remaining--) {
        list = await invoke('list-runs', plan.id, 10);
        if (list.length >= runs && list.every(run => run.status === 'success' || run.status === 'failed')) return list;
        await delay(100);
      }
      return assert.fail(`${id}: ${JSON.stringify(list)}`);
    };
    const say = async text => {
      await queue.enqueue(id, { clientId: `${id}-${text}`, text }, undefined, {});
      for (let remaining = 100; remaining > 0 && (!turnsOf(text).length || queue.isTurnRunning(id)); remaining--) await delay(50);
      assert.ok(!queue.projection(id).error, JSON.stringify(queue.projection(id)));
      return turnsOf(text);
    };
    const plan = fields => invoke('create', { ...input, name: id, prompt: `automation ${id}`, targetSessionId: id,
      manual: false, recurring: false, intervalMs: 150, modelAgentDeviceId: '', ...fields });
    return { id, own, route, turnsOf, settled, say, plan };
  };
  const chosen = kind => ({ modelAgentKind: kind, model: 'chosen-model', providerId: 'chosen-source' });
  for (const [own, other] of [['claude-code', 'claude-code'], ['claude-code', 'codex'], ['pi', 'claude-code'], ['codex', 'pi']]) {
    const task = await boundTask(`own-model-${own}-${other}`, own);
    const plan = await task.plan(chosen(other));
    const [run, ...extra] = await task.settled(plan);
    assert.equal(run.status, 'success', JSON.stringify(run));
    assert.deepEqual([extra, run.sessionId, task.turnsOf('automation')], [[], task.id, [[other, 'chosen-model']]]);
    const during = task.route();
    assert.deepEqual([during.model, during.providerId], ['chosen-model', 'chosen-source']);
    const { agentKind, model, providerId } = JSON.parse(during.baseline);
    assert.deepEqual([agentKind, model, providerId], [own, 'fixture-model', 'fixture-source']);
    await maker.closeSession(task.id);
    assert.deepEqual(await task.say('own reply'), [[own, 'fixture-model']], `${own} to ${other}: the next message returns to the saved model`);
    assert.deepEqual(task.route(), task.own);
    assert.equal(task.turnsOf('automation').length, 1, 'one automation turn');
    await invoke('delete', plan.id);
  }
  {
    const task = await boundTask('own-model-busy');
    nativeCompletionBarrier = { sessionId: task.id, resume: Promise.withResolvers() };
    await queue.enqueue(task.id, { clientId: 'own-model-busy-turn', text: 'long reply' }, undefined, {});
    for (let remaining = 200; remaining > 0 && !task.turnsOf('long reply').length; remaining--) await delay(50);
    assert.deepEqual([task.turnsOf('long reply').length, queue.isTurnRunning(task.id), !!maker.getSession(task.id)?.isTurnRunning()], [1, true, false],
      'the reply was handed to an Agent that has not reported it yet');
    const plan = await task.plan(chosen('codex'));
    for (let remaining = 200; remaining > 0 && !queue.projection(task.id).pendingQueue.length && task.route().model === 'fixture-model'; remaining--) await delay(50);
    assert.deepEqual([queue.projection(task.id).pendingQueue.length, task.turnsOf('automation'), task.route()], [1, [], task.own], 'a running reply keeps its model');
    nativeCompletionBarrier.resume.resolve();
    nativeCompletionBarrier = undefined;
    const [run, ...extra] = await task.settled(plan);
    assert.equal(run.status, 'success', JSON.stringify(run));
    assert.deepEqual([extra, task.turnsOf('long reply'), task.turnsOf('automation')],
      [[], [['claude-code', 'fixture-model']], [['codex', 'chosen-model']]]);
    const follow = await task.plan({ modelAgentDeviceId: undefined, prompt: 'follows the task' });
    await task.settled(follow);
    assert.deepEqual(task.turnsOf('follows the task'), [['claude-code', 'fixture-model']], 'the next automation without a model uses the own model');
    await invoke('delete', follow.id);
    assert.deepEqual(await task.say('own reply'), [['claude-code', 'fixture-model']]);
    assert.deepEqual(task.route(), task.own);
    await invoke('delete', plan.id);
  }
  {
    const task = await boundTask('own-model-running');
    nativeCompletionBarrier = { sessionId: task.id, resume: Promise.withResolvers() };
    const plan = await task.plan(chosen('codex'));
    for (let remaining = 200; remaining > 0 && !task.turnsOf('automation').length; remaining--) await delay(50);
    const during = task.route();
    assert.deepEqual([task.turnsOf('automation'), during.model, queue.isTurnRunning(task.id)], [[['codex', 'chosen-model']], 'chosen-model', true]);
    const follow = await task.plan({ modelAgentDeviceId: undefined, prompt: 'follows the task' });
    for (let remaining = 200; remaining > 0 && !queue.projection(task.id).pendingQueue.length && task.route().baseline; remaining--) await delay(50);
    assert.deepEqual([queue.projection(task.id).pendingQueue.length, task.turnsOf('follows the task'), task.route()], [1, [], during],
      'another automation coming due does not take the model back mid-reply');
    nativeCompletionBarrier.resume.resolve();
    nativeCompletionBarrier = undefined;
    for (const due of [plan, follow]) {
      const [run, ...extra] = await task.settled(due);
      assert.deepEqual([run.status, extra], ['success', []], JSON.stringify(run));
      await invoke('delete', due.id);
    }
    assert.deepEqual([task.turnsOf('automation'), task.turnsOf('follows the task')], [[['codex', 'chosen-model']], [['claude-code', 'fixture-model']]]);
    assert.deepEqual(task.route(), task.own);
  }
  const waiting = async (id, count) => {
    let tail = sendToSessionLocks.get(id);
    for (let seen = 0, remaining = 400; seen < count; remaining--) {
      assert.ok(remaining, `${id}: ${seen} of ${count} sends wait for the task`);
      await delay(25);
      if (sendToSessionLocks.get(id) !== tail) { tail = sendToSessionLocks.get(id); seen++; }
    }
  };
  const outcomes = id => events.filter(event => event.scheduleId === id && ['completed', 'failed', 'deferred', 'skipped'].includes(event.type))
    .map(event => event.deferReason ?? event.type);
  const settledOnce = async id => {
    for (let remaining = 200; remaining > 0 && !outcomes(id).length; remaining--) await delay(50);
    return outcomes(id);
  };
  for (const kind of ['one-off', 'manual', 'recurring']) for (const other of ['another model', 'no model']) {
    const label = `own-model-pair-${kind}-${other.replace(' ', '-')}`;
    const task = await boundTask(label);
    const second = other === 'no model' ? { modelAgentDeviceId: undefined } : chosen('claude-code');
    const secondRoute = ['claude-code', other === 'no model' ? 'fixture-model' : 'chosen-model'];
    const timing = { 'one-off': {}, manual: { manual: true }, recurring: { recurring: true, intervalMs: 600 } }[kind];
    const release = await acquireSendToSessionLock(task.id);
    const plans = [];
    for (const fields of [{ ...chosen('codex'), prompt: 'first plan' }, { ...second, prompt: 'second plan' }]) {
      const reached = waiting(task.id, 1);
      const plan = await task.plan({ ...fields, ...timing });
      plans.push(plan);
      if (kind === 'manual') void invoke('run-now', plan.id);
      await reached;
      if (kind === 'recurring') await hostScheduler.mcp.getScheduler().update(plan.id, { intervalMs: 3_600_000 });
    }
    release();
    const [first, last] = [await settledOnce(plans[0].id), await settledOnce(plans[1].id)];
    const defers = kind === 'recurring' && other === 'another model';
    assert.deepEqual([first, last], [['completed'], [defers ? 'session-running' : 'completed']], `${label}: both due automations are kept`);
    if (defers) await invoke('run-now', plans[1].id);
    assert.deepEqual([task.turnsOf('first plan'), task.turnsOf('second plan')], [[['codex', 'chosen-model']], [secondRoute]],
      `${label}: each automation runs once with its own model`);
    assert.deepEqual(await task.say('own reply'), [['claude-code', 'fixture-model']]);
    assert.deepEqual(task.route(), task.own);
    for (const plan of plans) await invoke('delete', plan.id);
  }
  {
    const task = await boundTask('own-model-overtaken');
    const release = await acquireSendToSessionLock(task.id);
    const due = waiting(task.id, 1);
    const plan = await task.plan(chosen('codex'));
    await due;
    const sent = waiting(task.id, 1);
    await queue.enqueue(task.id, { clientId: 'own-model-overtaken-message', text: 'message in between' }, undefined, {});
    await sent;
    release();
    assert.deepEqual(await settledOnce(plan.id), ['completed'], 'a message that takes the model back does not lose the automation');
    assert.deepEqual([task.turnsOf('message in between'), task.turnsOf('automation')], [[['claude-code', 'fixture-model']], [['codex', 'chosen-model']]]);
    assert.deepEqual(await task.say('own reply'), [['claude-code', 'fixture-model']]);
    assert.deepEqual(task.route(), task.own);
    await invoke('delete', plan.id);
  }
  for (const other of ['no other', 'an ended', 'a waiting']) {
    const label = `${other} automation`;
    const task = await boundTask(`own-model-repicked-${other.replace(' ', '-')}`);
    const catalog = providers[1].models['claude-code'];
    providers[1].models['claude-code'] = [...catalog, { ...catalog[0], id: 'picked-model' }];
    const release = await acquireSendToSessionLock(task.id);
    const due = waiting(task.id, 1);
    const plans = [await task.plan({ ...chosen('codex'), prompt: 'first plan' })];
    await due;
    nativeCompletionBarrier = { sessionId: task.id, resume: Promise.withResolvers() };
    const sent = waiting(task.id, 1);
    for (const text of ['running message', 'waiting message']) await queue.enqueue(task.id, { clientId: `${task.id}-${text}`, text }, undefined, {});
    await sent;
    release();
    const inLine = async count => {
      for (let remaining = 200; remaining > 0 && !(task.turnsOf('running message').length && queue.projection(task.id).pendingQueue.length === count); remaining--) await delay(50);
      assert.deepEqual([task.turnsOf('running message').length, queue.projection(task.id).pendingQueue.length], [1, count], label);
    };
    await inLine(2);
    if (other !== 'no other') plans.push(await task.plan({ ...chosen('claude-code'), prompt: 'second plan', ...(other === 'an ended' ? { recurring: true, intervalMs: 600 } : {}) }));
    if (other === 'an ended') {
      assert.deepEqual(await settledOnce(plans[1].id), ['session-running']);
      await hostScheduler.mcp.getScheduler().update(plans[1].id, { intervalMs: 3_600_000 });
    }
    if (other === 'a waiting') await inLine(3);
    await runtimeSelection.setModel(task.id, 'picked-model', 'chosen-source');
    nativeCompletionBarrier.resume.resolve();
    nativeCompletionBarrier = undefined;
    assert.deepEqual(await settledOnce(plans[0].id), ['failed'], `${label}: a model the person picks stops the automation that already switched the task`);
    assert.match((await invoke('list-runs', plans[0].id, 1))[0].errorMsg, /route changed before queued dispatch/);
    if (other === 'a waiting') {
      assert.deepEqual(await settledOnce(plans[1].id), ['routine-dispatch-invalidated'], 'the waiting automation comes back later');
      await invoke('run-now', plans[1].id);
    }
    assert.deepEqual(turns.filter(turn => turn.sessionId === task.id).map(turn => [turn.agentKind, turn.model]), [
      ['claude-code', 'fixture-model'], ['claude-code', 'picked-model'], ...(other === 'a waiting' ? [['claude-code', 'chosen-model']] : []),
    ], label);
    assert.deepEqual(await task.say('own reply'), [['claude-code', 'picked-model']]);
    assert.deepEqual(task.route(), { ...task.own, model: 'picked-model', providerId: 'chosen-source' }, `${label}: the picked model stays`);
    for (const plan of plans) await invoke('delete', plan.id);
    providers[1].models['claude-code'] = catalog;
  }
  {
    const task = await boundTask('own-model-line');
    nativeCompletionBarrier = { sessionId: task.id, resume: Promise.withResolvers() };
    await queue.enqueue(task.id, { clientId: 'own-model-line-1', text: 'running message' }, undefined, {});
    for (let remaining = 200; remaining > 0 && !task.turnsOf('running message').length; remaining--) await delay(50);
    await queue.enqueue(task.id, { clientId: 'own-model-line-2', text: 'waiting message' }, undefined, {});
    const plans = [];
    for (const fields of [{ ...chosen('codex'), prompt: 'first plan' }, { ...chosen('claude-code'), prompt: 'second plan' }, { modelAgentDeviceId: undefined, prompt: 'third plan' }]) {
      plans.push(await task.plan(fields));
      for (let remaining = 200; remaining > 0 && queue.projection(task.id).pendingQueue.length < plans.length + 1; remaining--) await delay(50);
    }
    assert.deepEqual([queue.projection(task.id).pendingQueue.length, task.route()], [4, task.own]);
    nativeCompletionBarrier.resume.resolve();
    nativeCompletionBarrier = undefined;
    for (const plan of plans) assert.deepEqual(await settledOnce(plan.id), ['completed']);
    assert.deepEqual(turns.filter(turn => turn.sessionId === task.id).map(turn => [turn.agentKind, turn.model]), [
      ['claude-code', 'fixture-model'], ['claude-code', 'fixture-model'], ['codex', 'chosen-model'], ['claude-code', 'chosen-model'], ['claude-code', 'fixture-model'],
    ], 'everything in line runs once, in order, with its own model');
    assert.deepEqual(task.route(), task.own);
    for (const plan of plans) await invoke('delete', plan.id);
  }
  {
    const task = await boundTask('own-model-dropped');
    const release = await acquireSendToSessionLock(task.id);
    const due = waiting(task.id, 1);
    const stopped = await task.plan({ ...chosen('codex'), prompt: 'stopped at the door' });
    await due;
    await invoke('delete', stopped.id);
    release();
    nativeCompletionBarrier = { sessionId: task.id, resume: Promise.withResolvers() };
    await queue.enqueue(task.id, { clientId: 'own-model-dropped-1', text: 'running message' }, undefined, {});
    for (let remaining = 200; remaining > 0 && !task.turnsOf('running message').length; remaining--) await delay(50);
    const catalog = providers[1].models.codex;
    providers[1].models.codex = [...catalog, { ...catalog[0], id: 'removed-model' }];
    const plans = [];
    for (const fields of [{ ...chosen('codex'), prompt: 'deleted in line' }, { ...chosen('codex'), model: 'removed-model', prompt: 'model removed' }, { ...chosen('codex'), prompt: 'last in line' }]) {
      plans.push(await task.plan(fields));
      for (let remaining = 200; remaining > 0 && queue.projection(task.id).pendingQueue.length < plans.length; remaining--) await delay(50);
    }
    assert.equal(queue.projection(task.id).pendingQueue.length, 3);
    providers[1].models.codex = catalog;
    await invoke('delete', plans[0].id);
    nativeCompletionBarrier.resume.resolve();
    nativeCompletionBarrier = undefined;
    assert.deepEqual([await settledOnce(plans[1].id), await settledOnce(plans[2].id)], [['failed'], ['completed']]);
    assert.deepEqual(turns.filter(turn => turn.sessionId === task.id).map(turn => [turn.agentKind, turn.model]),
      [['claude-code', 'fixture-model'], ['codex', 'chosen-model']], 'a dropped automation runs nothing and holds nothing up');
    assert.deepEqual(await task.say('own reply'), [['claude-code', 'fixture-model']]);
    assert.deepEqual([task.route(), sendToSessionLocks.has(task.id)], [task.own, false]);
    for (const plan of plans.slice(1)) await invoke('delete', plan.id);
  }
  {
    const task = await boundTask('own-model-picked');
    const plan = await task.plan(chosen('claude-code'));
    await task.settled(plan);
    await runtimeSelection.setModel(task.id, 'chosen-model', 'chosen-source');
    assert.deepEqual(await task.say('own reply'), [['claude-code', 'chosen-model']]);
    assert.deepEqual(task.route(), { ...task.own, model: 'chosen-model', providerId: 'chosen-source' }, 'a model the person picks stays');
    const follow = await task.plan({ modelAgentDeviceId: undefined, prompt: 'follows the task' });
    await task.settled(follow);
    assert.deepEqual(task.turnsOf('follows the task'), [['claude-code', 'chosen-model']]);
    await invoke('delete', follow.id);
    await invoke('delete', plan.id);
  }
  {
    const task = await boundTask('own-model-staged');
    await runtimeSelection.setModel(task.id, 'chosen-model', 'chosen-source');
    assert.deepEqual(task.route(), task.own, 'the pick waits for the next message');
    const plan = await task.plan(chosen('codex'));
    const [run, ...extra] = await task.settled(plan);
    assert.deepEqual([run.status, extra, task.turnsOf('automation')], ['success', [], [['codex', 'chosen-model']]], JSON.stringify(run));
    assert.deepEqual(await task.say('own reply'), [['claude-code', 'chosen-model']], 'a pick made before the run is what the task returns to');
    assert.deepEqual(task.route(), { ...task.own, model: 'chosen-model', providerId: 'chosen-source' });
    await invoke('delete', plan.id);
  }
  {
    const task = await boundTask('own-model-held');
    await task.say('warm up');
    const switching = Promise.withResolvers(), release = Promise.withResolvers();
    const closeSession = maker.closeSession;
    maker.closeSession = async (id, ...rest) => {
      if (id === task.id) { switching.resolve(true); await release.promise; }
      return closeSession.call(maker, id, ...rest);
    };
    const plan = await task.plan(chosen('codex'));
    assert.ok(await Promise.race([switching.promise, delay(10_000, false)]), 'the switch reaches the running Agent');
    maker.closeSession = closeSession;
    const { baseline } = task.route();
    assert.equal(JSON.parse(baseline).model, 'fixture-model', 'the own model is saved before the switch');
    hold = 'HOST_PROFILE_IN_USE_BY_DESKTOP: model switch';
    const row = opened.db.prepare('SELECT * FROM sessions WHERE id = ?').get(task.id);
    release.resolve();
    const outcome = () => events.find(e => e.scheduleId === plan.id && ['deferred', 'failed', 'completed', 'skipped'].includes(e.type));
    for (let remaining = 100; remaining > 0 && !outcome(); remaining--) await delay(50);
    assert.deepEqual([outcome()?.type, outcome()?.deferReason], ['deferred', 'profile-held'], JSON.stringify(outcome()));
    assert.deepEqual(opened.db.prepare('SELECT * FROM sessions WHERE id = ?').get(task.id), row, 'nothing is written while held');
    assert.deepEqual([task.turnsOf('automation'), !!maker.getSession(task.id)], [[], false], 'the half-switched Agent is closed and nothing is sent');
    hold = null;
    await invoke('run-now', plan.id);
    const [run, ...extra] = await task.settled(plan);
    assert.deepEqual([run.status, extra, task.turnsOf('automation')], ['success', [], [['codex', 'chosen-model']]], JSON.stringify(run));
    assert.deepEqual(await task.say('own reply'), [['claude-code', 'fixture-model']]);
    assert.deepEqual(task.route(), task.own);
    await invoke('delete', plan.id);
  }
  const eventScheduler = hostScheduler.mcp.getScheduler();
  const pullRequest = 'https://github.com/fixture/repo/pull/7';
  for (const [name, fields, event] of [
    ['review', { prTrigger: { url: pullRequest, change: 'review' } }, saved => ({ kind: 'watch', expectedSchedule: saved,
      trigger: { kind: 'watch', source: 'pr-status', detail: pullRequest } })],
    ['webhook', { webhookTrigger: { events: ['issues'] } }, () => ({ kind: 'webhook',
      webhook: { deliveryId: 'fixture-delivery', event: 'issues', repository: 'fixture/repo', receivedAt: Date.now() } })],
  ]) {
    const task = await boundTask(`own-model-${name}`);
    await task.say('warm up');
    const plan = await task.plan({ ...chosen('codex'), ...fields, manual: true, recurring: true, intervalMs: undefined,
      notify: { ...input.notify, wecomGroup: true } });
    const arrive = async () => eventScheduler.dispatchEvent(plan.id, event(await eventScheduler.get(plan.id)));
    const told = () => groupMessages.filter(line => line.includes(plan.name));
    const readRow = () => opened.db.prepare('SELECT * FROM sessions WHERE id = ?').get(task.id);
    const untouched = readRow();
    hold = 'HOST_PROFILE_IN_USE_BY_DESKTOP: before the event';
    await assert.rejects(arrive(), /HOST_PROFILE_IN_USE_BY_DESKTOP/, `${name}: an event that arrives while held is refused`);
    assert.deepEqual([readRow(), task.turnsOf('automation'), told()], [untouched, [], []], `${name}: no model is picked while held`);
    hold = null;
    const switching = Promise.withResolvers(), release = Promise.withResolvers();
    const closeSession = maker.closeSession;
    maker.closeSession = async (id, ...rest) => {
      if (id === task.id) { switching.resolve(true); await release.promise; }
      return closeSession.call(maker, id, ...rest);
    };
    const interrupted = arrive();
    assert.ok(await Promise.race([switching.promise, delay(10_000, false)]), `${name}: the switch reaches the running Agent`);
    maker.closeSession = closeSession;
    hold = 'HOST_PROFILE_IN_USE_BY_DESKTOP: model switch';
    const halfway = readRow();
    release.resolve();
    assert.equal((await interrupted).deferred, true, `${name}: the event stays with its sender`);
    assert.deepEqual([readRow(), task.turnsOf('automation'), told()], [halfway, [], []], `${name}: nothing is picked or sent once held`);
    hold = null;
    await arrive();
    const [run, ...extra] = await task.settled(plan);
    assert.deepEqual([run.status, run.sessionId, extra, task.turnsOf('automation')],
      ['success', task.id, [], [['codex', 'chosen-model']]], JSON.stringify(run));
    for (let remaining = 100; remaining > 0 && !told().length; remaining--) await delay(50);
    assert.equal(told().length, 1, `${name}: one message for one run`);
    assert.deepEqual(await task.say('own reply'), [['claude-code', 'fixture-model']]);
    assert.deepEqual(task.route(), task.own);
    await invoke('delete', plan.id);
  }
  for (const [name, fields, reason] of [
    ['gone', { ...chosen('claude-code'), model: 'removed-model' }, /removed-model/],
    ['elsewhere', { ...chosen('claude-code'), model: 'fixture-model', providerId: 'remote-provider', modelAgentDeviceId: remotePeer },
      new RegExp(createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]).t('logic.errors.scheduleBoundModelOtherDevice'))],
  ]) {
    const task = await boundTask(`own-model-${name}`);
    const catalog = providers[1].models['claude-code'];
    providers[1].models['claude-code'] = [...catalog, { ...catalog[0], id: 'removed-model' }];
    const plan = await task.plan({ ...fields, intervalMs: 500 });
    providers[1].models['claude-code'] = catalog;
    const [run, ...extra] = await task.settled(plan);
    assert.deepEqual([run.status, extra, task.turnsOf('automation')], ['failed', [], []]);
    assert.match(run.errorMsg, reason);
    assert.deepEqual(await task.say('own reply'), [['claude-code', 'fixture-model']]);
    assert.deepEqual(task.route(), task.own);
    await invoke('delete', plan.id);
  }
  console.log('PASS linked session automations: chosen model for the run, own model for the next message, busy, picked, held, pull request and webhook events, removed and other-device cases');
  for (const agentKind of ['pi', 'claude-code', 'codex']) {
    const targetId = `bound-${agentKind}-fixture`;
    const sentBefore = sent.length;
    await storage.create({ id: targetId, title: targetId, agentKind,
      model: 'fixture-model', providerId: 'fixture-source', workDir: profile });
    const plan = await invoke('create', { ...input, name: `Timed bound ${agentKind}`,
      prompt: `timed bound ${agentKind}`, agentKind, targetSessionId: targetId,
      manual: false, recurring: false, intervalMs: 150 });
    let observed;
    for (let remaining = 100; remaining > 0; remaining--) {
      [observed] = await invoke('list-runs', plan.id, 1);
      if (observed?.status === 'success' || observed?.status === 'failed') break;
      await delay(100);
    }
    assert.equal(observed?.status, 'success', `${agentKind}: ${JSON.stringify(observed)}`);
    await queue.drainHistories();
    assert.equal(sent.length - sentBefore, 1, `${agentKind}: one native dispatch`);
    assert.equal(observed.sessionId, targetId);
    assert.equal(opened.db.prepare("SELECT count(*) AS n FROM messages WHERE session_id = ? AND role = 'user' AND content = ?")
      .get(targetId, `timed bound ${agentKind}`).n, 1);
    assert.equal(opened.db.prepare("SELECT count(*) AS n FROM messages WHERE session_id = ? AND role = 'assistant'")
      .get(targetId).n, 1);
    assert.deepEqual(opened.db.prepare('SELECT model, provider_id AS providerId FROM sessions WHERE id = ?')
      .get(targetId), { model: 'fixture-model', providerId: 'fixture-source' });
    assert.ok(nativeStarts.some(start => start.sessionId === targetId && start.agentKind === agentKind
      && start.model === 'fixture-model'), `${agentKind}: native runtime kept the bound model`);
    if (agentKind === 'codex') {
      const readReply = opened.db.prepare("SELECT agent_meta FROM messages WHERE session_id = ? AND role = 'assistant'");
      let reply;
      for (let remaining = 100; remaining > 0; remaining--) {
        reply = JSON.parse(readReply.get(targetId)?.agent_meta ?? '{}');
        if (reply.turnUsageDetails?.totalTokens) break;
        await delay(25);
      }
      assert.equal(reply.turnUsageDetails?.totalTokens, 130);
      assert.equal(reply.origin?.runId, observed.id, 'the unpriced reply belongs to this run');
      assert.equal(reply.turnCost, undefined);
      const [run] = await invoke('list-runs', plan.id, 1);
      assert.equal(run.totalTokens, 130);
      assert.equal(run.costAttribution, 'unavailable');
    }
    await invoke('delete', plan.id);
  }
  const sentBeforePersistent = sent.length;
  const persistentPi = await invoke('create', { ...input, name: 'Timed persistent Pi',
    prompt: 'timed persistent pi', agentKind: 'pi', model: 'fixture-model',
    providerId: 'fixture-source', persistentSession: true,
    manual: false, recurring: false, intervalMs: 150 });
  let persistentRun;
  for (let remaining = 100; remaining > 0; remaining--) {
    [persistentRun] = await invoke('list-runs', persistentPi.id, 1);
    if (persistentRun?.status === 'success' || persistentRun?.status === 'failed') break;
    await delay(100);
  }
  assert.equal(persistentRun?.status, 'success', JSON.stringify(persistentRun));
  await queue.drainHistories();
  assert.equal(sent.length - sentBeforePersistent, 1, 'persistent Pi: one native dispatch');
  assert.equal((await invoke('get', persistentPi.id)).targetSessionId, persistentRun.sessionId);
  assert.equal(opened.db.prepare("SELECT count(*) AS n FROM messages WHERE session_id = ? AND role = 'user' AND content = ?")
    .get(persistentRun.sessionId, 'timed persistent pi').n, 1);
  assert.equal(opened.db.prepare("SELECT count(*) AS n FROM messages WHERE session_id = ? AND role = 'assistant'")
    .get(persistentRun.sessionId).n, 1);
  assert.deepEqual(opened.db.prepare('SELECT model, provider_id AS providerId FROM sessions WHERE id = ?')
    .get(persistentRun.sessionId), { model: 'fixture-model', providerId: 'fixture-source' });
  assert.ok(nativeStarts.some(start => start.sessionId === persistentRun.sessionId
    && start.agentKind === 'pi' && start.model === 'fixture-model'));
  await invoke('delete', persistentPi.id);
  const baseRepo = path.join(profile, 'fixture-repo');
  await fs.mkdir(baseRepo);
  execFileSync('git', ['init', '-b', 'main', baseRepo]);
  await fs.writeFile(path.join(baseRepo, 'README.md'), 'scheduler worktree fixture\n');
  execFileSync('git', ['-C', baseRepo, 'add', 'README.md']);
  execFileSync('git', ['-C', baseRepo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit', '-m', 'fixture base']);
  const worktreePlan = await invoke('create', {
    ...input, name: 'Host worktree plan', workingDir: baseRepo, useWorktree: true,
  });
  const worktreeFire = await invoke('run-now', worktreePlan.id);
  const worktreeRun = (await invoke('list-runs', worktreePlan.id, 10)).find(row => row.id === worktreeFire.runId);
  assert.equal(worktreeRun?.status, 'success', JSON.stringify(worktreeRun));
  const worktreeDir = opened.db.prepare('SELECT working_dir AS dir FROM sessions WHERE id = ?')
    .get(worktreeRun.sessionId)?.dir;
  assert.ok(worktreeDir && worktreeDir !== baseRepo && (await fs.stat(worktreeDir)).isDirectory());
  assert.equal(execFileSync('git', ['-C', worktreeDir, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).trim()
    .startsWith('cindy/sched-'), true);
  await invoke('delete', worktreePlan.id);
  const groupPlan = await invoke('create', { ...input, name: 'Host model group plan', modelGroup: 'fixture-group' });
  const groupFire = await invoke('run-now', groupPlan.id);
  const groupRun = (await invoke('list-runs', groupPlan.id, 10)).find(row => row.id === groupFire.runId);
  assert.equal(groupRun?.status, 'success', JSON.stringify(groupRun));
  assert.deepEqual(groupPreparations, ['fixture-group']);
  assert.equal(bootstrapped.at(-1)?.model, 'fixture-model');
  await invoke('delete', groupPlan.id);
  sent.length = 0;
  bootstrapped.length = 0;
  const timer = await invoke('create', input);
  assert.equal((await invoke('list')).filter(row => row.id === timer.id).length, 1);
  await invoke('update', timer.id, { name: 'Updated timer' });
  assert.equal((await invoke('pause', timer.id)).status, 'paused');
  assert.equal((await invoke('update', timer.id, { manual: false })).status, 'paused');
  hold = 'HOST_PROFILE_IN_USE_BY_DESKTOP: fixture';
  await assert.rejects(invoke('resume', timer.id), { code: 'PRECONDITION_FAILED' });
  hold = null;
  assert.equal((await invoke('resume', timer.id)).status, 'active');
  providerReads = 0;
  assert.equal((await invoke('resume', unsupportedOnce.id)).status, 'active');

  let run;
  for (let remaining = 150; remaining > 0; remaining -= 1) {
    [run] = await invoke('list-runs', timer.id, 10);
    if (run?.status === 'success') break;
    assert.notEqual(run?.status, 'failed', JSON.stringify(run));
    await delay(100);
  }
  assert.equal(run?.status, 'success', JSON.stringify(run));
  assert.equal(providerReads, 1, 'one fire reads the model catalog once');
  await queue.drainHistories();
  assert.match(run.resultText, /scheduled result/);
  assert.equal(sent.length, 1);
  assert.deepEqual(bootstrapped, [{ model: 'chosen-model', providerId: 'chosen-source' }]);
  let refused = await invoke('list-runs', unsupportedOnce.id, 10);
  for (let remaining = 150; remaining > 0 && refused[0]?.status !== 'failed'; remaining--) {
    await delay(100);
    refused = await invoke('list-runs', unsupportedOnce.id, 10);
  }
  assert.deepEqual(refused.map(row => [row.status, row.sessionId || null]), [['failed', null]],
    'an unsupported saved plan can be resumed, runs nothing and says so once');
  assert.deepEqual(opened.db.prepare('SELECT role, content FROM messages WHERE session_id = ? ORDER BY created_at, rowid')
    .all(run.sessionId), [
    { role: 'user', content: 'fixture prompt' },
    { role: 'assistant', content: 'scheduled result' },
  ]);
  assert.equal(events.filter(event => event.type === 'completed' && event.scheduleId === timer.id).length, 1);
  assert.equal(await recordScheduleRunCostDirect({ runId: run.id,
    money: { amount: 0.125, currency: 'USD', approximate: false, kind: 'actual-cost' } }), timer.id);
  const [costRun] = await invoke('list-runs', timer.id, 1);
  assert.equal(costRun.costMoney?.amount, 0.125);
  assert.equal(costRun.costMoney?.currency, 'USD');
  assert.equal(costRun.costAttribution, 'exact', 'the shared history reader reconciles the direct segment');

  const localStartsBeforeRemote = nativeStarts.length;
  const remoteInput = { ...input, name: 'Remote Agent plan', agentDeviceId: remotePeer,
    model: 'fixture-model', providerId: 'remote-provider' };
  async function assertRecoveredAttachment(sessionId, fill) {
    const { hostSessionId, tunnel } = hostedRuns.at(-1);
    const batch = hostedAttachmentPreservation(hostSessionId);
    assert.equal(typeof batch, 'function', 'the Host scheduled Agent accepts attachment preservation');
    const bytes = Buffer.alloc(600_000, fill);
    const reference = await batch(new AbortController().signal, preserve => preserve(bytes, 'application/octet-stream', 0));
    assert.deepEqual(path.dirname(reference).split(path.sep).slice(-3), ['additional', 'attachments', 'files']);
    const response = await fetch(new URL('/exec/fs.read', tunnel.url), {
      method: 'POST', headers: { authorization: 'Bearer ' + tunnel.token, 'content-type': 'application/json' },
      body: JSON.stringify({ path: reference, encoding: 'base64' }),
    });
    assert.equal(response.status, 200);
    const read = await response.json();
    assert.ok(Buffer.from(read.data, 'base64').equals(bytes));
    const attachmentDir = path.join(profile, 'hook-attachments', sessionId);
    const matches = await Promise.all((await fs.readdir(attachmentDir)).map(async file =>
      (await fs.readFile(path.join(attachmentDir, file))).equals(bytes)));
    assert.ok(matches.includes(true), 'preservation writes to the task computer and the original task directory');
  }
  const remotePlan = await invoke('create', remoteInput);
  const closeIdleTask = maker.closeSessionIfCurrent;
  maker.closeSessionIfCurrent = async () => 'busy';
  const manualRemote = await invoke('run-now', remotePlan.id);
  let [remoteRun] = await invoke('list-runs', remotePlan.id, 1);
  assert.equal(remoteRun.id, manualRemote.runId);
  assert.equal(remoteRun.status, 'success', JSON.stringify(remoteRun));
  assert.deepEqual(remoteStarts, [{ providerId: 'remote-provider', model: 'fixture-model' }]);
  assert.equal(remoteSends.length, 1);
  assert.equal((await storage.get(remoteRun.sessionId)).agentDeviceId, remotePeer);
  assert.equal(path.normalize((await storage.get(remoteRun.sessionId)).workDir), path.normalize(profile));
  await assertRecoveredAttachment(remoteRun.sessionId, 7);
  maker.closeSessionIfCurrent = closeIdleTask;
  await maker.closeSession(remoteRun.sessionId);

  assert.deepEqual(remoteMemory, [{ enabled: true, index: 'fixture Host memory index' }]);
  const resumedId = remoteRun.sessionId;
  archivedRemoteSessions.add(resumedId);
  opened.db.prepare("UPDATE sessions SET status = 'archived' WHERE id = ?").run(resumedId);
  await queue.enqueue(resumedId, { clientId: 'archived-remote-input', text: 'Follow-up after archive' }, undefined, {});
  for (let remaining = 125; remaining > 0; remaining--) {
    if (remoteSends.length === 2 && !queue.isTurnRunning(resumedId)) break;
    await delay(80);
  }
  assert.equal(remoteSends.length, 2, 'an archived scheduled task still sends on its saved device');
  assert.equal(opened.db.prepare('SELECT status FROM sessions WHERE id = ?').get(resumedId).status, 'active');
  await assertRecoveredAttachment(resumedId, 8);
  await maker.closeSession(resumedId);
  assert.equal(hostedAttachmentPreservation(hostedRuns.at(-1).hostSessionId), undefined);
  console.log('PASS Host scheduled Agent: 600,000-byte attachment preserved and read through the execution tunnel for a new and a restored task');

  const automaticRemote = await invoke('create', { ...remoteInput, name: 'Automatic remote Agent plan', manual: false,
    intervalMs: 250, kind: 'interval' });
  for (let remaining = 125; remaining > 0; remaining--) {
    [remoteRun] = await invoke('list-runs', automaticRemote.id, 1);
    if (remoteRun?.status === 'running') {
      await waitForRunSettled(remoteRun.id);
      [remoteRun] = await invoke('list-runs', automaticRemote.id, 1);
    }
    if (remoteRun?.status === 'success') break;
    assert.notEqual(remoteRun?.status, 'failed', JSON.stringify(remoteRun));
    await delay(80);
  }
  assert.equal(remoteRun?.status, 'success', JSON.stringify(remoteRun));
  assert.equal(remoteSends.length, 3);
  await maker.closeSession(remoteRun.sessionId);

  remoteOnline = false;
  await invoke('run-now', remotePlan.id);
  [remoteRun] = await invoke('list-runs', remotePlan.id, 1);
  assert.equal(remoteRun.status, 'failed');
  assert.match(remoteRun.errorMsg ?? '', /offline/i);
  assert.equal(remoteStarts.length, 3);
  remoteOnline = true;
  remoteAccess = false;
  remoteGeneration++;
  await invoke('run-now', remotePlan.id);
  [remoteRun] = await invoke('list-runs', remotePlan.id, 1);
  assert.equal(remoteRun.status, 'failed');
  assert.equal(remoteStarts.length, 3);
  remoteAccess = true;
  loseCallReceipt = true;
  await invoke('run-now', remotePlan.id);
  loseCallReceipt = false;
  assert.equal(remoteStarts.length, 4);
  assert.equal(remoteSends.length, 4, 'the received input is never resent after a lost receipt');
  assert.equal(nativeStarts.length, localStartsBeforeRemote, 'no local SDK start is used for any remote plan');
  console.log('PASS Remote Agent schedules: timed and Run now, durable route, offline and revoked targets, one delivery after lost send receipt');

  {
    const ownPlan = await invoke('create', { ...remoteInput, name: 'Remote own model', agentKind: 'codex', effort: 'low' });
    await invoke('run-now', ownPlan.id);
    const [{ sessionId: id }] = await invoke('list-runs', ownPlan.id, 1);
    selectionTasks.add(id);
    const route = () => opened.db.prepare(`SELECT model, provider_id AS providerId, agent_device_id AS device,
      scheduled_model_baseline IS NOT NULL AS saved FROM sessions WHERE id = ?`).get(id);
    const own = route();
    const plan = await invoke('create', { ...input, name: 'Remote chosen model', prompt: 'remote chosen model', targetSessionId: id,
      modelAgentKind: 'codex', modelAgentDeviceId: remotePeer, model: 'fixture-next-model', providerId: 'remote-provider', effort: 'low' });
    const sends = remoteSends.length;
    await invoke('run-now', plan.id);
    const [run] = await invoke('list-runs', plan.id, 1);
    assert.equal(run.status, 'success', JSON.stringify(run));
    assert.deepEqual([remoteSends.length, remoteSendSettings.at(-1).model, route()],
      [sends + 1, 'fixture-next-model', { ...own, model: 'fixture-next-model', saved: 1 }]);
    await queue.enqueue(id, { clientId: 'remote-own-reply', text: 'remote own reply' }, undefined, {});
    for (let remaining = 100; remaining > 0 && (remoteSends.length < sends + 2 || queue.isTurnRunning(id)); remaining--) await delay(50);
    assert.deepEqual([remoteSends.length, remoteSendSettings.at(-1).model, route()], [sends + 2, 'fixture-model', { ...own, saved: 0 }],
      JSON.stringify(queue.projection(id)));
    await invoke('delete', plan.id);
    await invoke('delete', ownPlan.id);
  }

  const selectionPlan = await invoke('create', { ...remoteInput, name: 'Remote model selection', agentKind: 'codex', effort: 'low' });
  await invoke('run-now', selectionPlan.id);
  const [selectionRun] = await invoke('list-runs', selectionPlan.id, 1);
  assert.equal(selectionRun.status, 'success', JSON.stringify(selectionRun));
  selectionId = selectionRun.sessionId;
  selectionTasks.add(selectionId);
  const readRoute = (id = selectionId) => opened.db.prepare('SELECT model, provider_id AS providerId, agent_device_id AS agentDeviceId FROM sessions WHERE id = ?').get(id);
  const readAxes = (id = selectionId) => opened.db.prepare('SELECT effort, fast_mode AS fastMode FROM sessions WHERE id = ?').get(id);
  const readPendingChoice = () => opened.db.prepare('SELECT pending_model_choice IS NOT NULL AS saved FROM sessions WHERE id = ?').get(selectionId).saved;
  const readNativeId = id => opened.db.prepare('SELECT sdk_session_id FROM sessions WHERE id = ?').get(id).sdk_session_id;
  const relay = await startClassicDeviceLinkRelay({ devices: ['host', 'ios'] });
  const createWebSocket = (address, headers) => new WebSocket(address, { headers });
  let selectionLink;
  const mobile = new DeviceLinkClient({
    getWsUrl: () => relay.url, getToken: async () => 'synthetic-ios', createWebSocket,
    getHello: () => ({ deviceName: 'Fixture iOS', platform: 'ios', appVersion: 'test', remoteControlEnabled: false }),
  });
  async function waitFor(check) {
    for (let attempts = 125; attempts > 0; attempts--) {
      if (check()) return;
      await delay(80);
    }
    assert.ok(check(), 'the expected Device Link or queue state was not reached');
  }
  try {
    selectionLink = createHostDeviceLink({
      profileDir: profile, worktree: createHostWorktreeLifecycle(profile), version: 'test',
      getWsUrl: () => relay.url, getToken: async () => 'synthetic-host', canRegister: () => true, createWebSocket,
      schedules: hostScheduler.operations,
      invoke: createHostService({
        setSessionModel: runtimeSelection.setModel,
        setSessionEffort: runtimeSelection.setEffort,
        setSessionFastMode: runtimeSelection.setFastMode,
      }),
      subscribe: hub.subscribe, sessionInTurn: queue.isTurnRunning,
      disableShareAvailability: unexpected,
    });
    await selectionLink.setEnabled(true);
    mobile.start();
    await waitFor(() => selectionLink.state().status === 'online' && mobile.getStatus() === 'online');
    await mobile.openLink('host', { controllerName: 'Fixture iOS', protocolVersion: PROTOCOL_VERSION, appVersion: 'test' });
    const request = (channel, ...args) => mobile.invoke('host', { channel, args });
    const call = async (channel, ...args) => {
      const reply = await request(channel, ...args);
      assert.equal(reply.ok, true, JSON.stringify(reply));
      return reply.result;
    };
    const choose = (model, id = selectionId) => request('maker:set-model',
      id, model, 'remote-provider', undefined, { effort: 'low', fastMode: false });
    const before = readRoute();
    assert.deepEqual(before, { model: 'fixture-model', providerId: 'remote-provider', agentDeviceId: remotePeer });
    const assertRejected = async (model, code) => {
      const reply = await choose(model);
      assert.equal(reply.ok, false, JSON.stringify(reply));
      assert.ok(reply.error.code === code || reply.error.message.startsWith('[' + code + ']'), JSON.stringify(reply));
      assert.deepEqual(readRoute(), before);
      assert.equal(runtimeSelection.projectIntent(selectionId), null);
    };
    await assertRejected('fixture-model-not-offered', 'MODEL_SELECTION_UNAVAILABLE');
    remoteOnline = false;
    await assertRejected('fixture-next-model', 'DEVICE_LINK_DEVICE_OFFLINE');
    remoteOnline = true;
    legacyExecutor = true;
    await assertRejected('fixture-next-model', 'UNSUPPORTED_CAPABILITY');
    legacyExecutor = false;
    legacyRuntimeSelection = true;
    await assertRejected('fixture-next-model', 'UNSUPPORTED_CAPABILITY');
    legacyRuntimeSelection = false;
    const accepted = await choose('fixture-next-model');
    assert.equal(accepted.ok, true, JSON.stringify(accepted));
    assert.equal(accepted.result.pendingUntilSend, true);
    assert.deepEqual(readRoute(), before, 'the picker only stages the change');
    assert.equal(readPendingChoice(), 0, 'Host must keep remote selections in memory');
    const axesBefore = readAxes();
    await call('maker:set-effort', selectionId, 'high');
    await call('maker:set-fast-mode', selectionId, true);
    for (const [channel, value] of [['maker:set-effort', 'medium'], ['maker:set-fast-mode', 'ultrafast']]) {
      const unsupported = await request(channel, selectionId, value);
      assert.equal(unsupported.ok, false, JSON.stringify(unsupported));
      assert.match(unsupported.error.message, /unavailable/i);
    }
    assert.deepEqual(readRoute(), before);
    assert.deepEqual(readAxes(), axesBefore);
    assert.equal(readPendingChoice(), 0, 'editing remote axes must not persist a local choice');
    const sendsBeforeSwitch = remoteSends.length;
    await queue.enqueue(selectionId, { clientId: 'remote-model-picked', text: 'Use the selected model' }, undefined, {});
    await waitFor(() => Boolean(queue.projection(selectionId).error) ||
      (remoteSends.length > sendsBeforeSwitch && !queue.isTurnRunning(selectionId)));
    assert.ok(!queue.projection(selectionId).error, JSON.stringify(queue.projection(selectionId)));
    assert.equal(remoteSends.length, sendsBeforeSwitch + 1);
    assert.deepEqual(remoteSendSettings.at(-1), { model: 'fixture-next-model', effort: 'high', fastMode: true });
    const switched = { ...before, model: 'fixture-next-model' };
    assert.deepEqual(readRoute(), switched);
    assert.deepEqual(readAxes(), { effort: 'high', fastMode: 1 });

    await call('maker:schedule:update', selectionPlan.id, { effort: 'high' });
    const effortPlan = await call('maker:schedule:get', selectionPlan.id);
    assert.deepEqual([effortPlan.effort, effortPlan.fastMode], ['high', false]);
    await call('maker:schedule:update', selectionPlan.id, { fastMode: true });
    const savedPlan = await call('maker:schedule:get', selectionPlan.id);
    assert.deepEqual([savedPlan.agentDeviceId, savedPlan.effort, savedPlan.fastMode], [remotePeer, 'high', true]);
    for (const patch of [{ effort: 'medium' }, { fastMode: 'ultrafast' }]) {
      const rejected = await request('maker:schedule:update', selectionPlan.id, patch);
      assert.equal(rejected.ok, false, JSON.stringify(rejected));
      assert.match(rejected.error.message, /does not support/);
      assert.deepEqual(await call('maker:schedule:get', selectionPlan.id), savedPlan);
    }
    const firstSelectionRun = await call('maker:schedule:run-now', selectionPlan.id);
    await waitForRunSettled(firstSelectionRun.runId);
    const [updatedRun] = await call('maker:schedule:list-runs', selectionPlan.id, 1);
    assert.equal(updatedRun.status, 'success', JSON.stringify(updatedRun));
    assert.deepEqual(remoteSendSettings.at(-1), { model: 'fixture-model', effort: 'high', fastMode: true });
    for (const [boundary, removed] of [
      ['live', 'model'], ['live', 'effort'], ['live', 'Fast at runtime'],
      ['cold', 'provider'], ['cold', 'Fast'], ['cold', 'Fast at runtime'], ['cold', null],
    ]) {
      const boundaryRun = await call('maker:schedule:run-now', selectionPlan.id);
      await waitForRunSettled(boundaryRun.runId);
      const [raceRun] = await call('maker:schedule:list-runs', selectionPlan.id, 1);
      assert.equal(raceRun.status, 'success', JSON.stringify(raceRun));
      const raceId = raceRun.sessionId;
      selectionTasks.add(raceId);
      const originalRoute = readRoute(raceId);
      const originalAxes = readAxes(raceId);
      const originalNativeId = readNativeId(raceId);
      assert.ok(maker.getSession(raceId));
      if (boundary === 'cold') await maker.closeSession(raceId);
      const requested = { effort: removed === 'effort' ? 'high' : 'low', fastMode: removed?.startsWith('Fast') ?? false };
      await call('maker:set-model', raceId, 'fixture-next-model', 'remote-provider', undefined, requested);
      const overlap = { snapshot: executorProviders(), reads: 0, release: Promise.withResolvers() };
      catalogOverlap = overlap;
      if (removed === 'provider') withdrawnProvider = 'remote-provider';
      else if (removed === 'model') withdrawnModel = 'fixture-next-model';
      else if (removed === 'Fast at runtime') executorRejectsFast = true;
      else if (removed) withdrawnAxis = removed;
      const beforeSend = remoteSends.length;
      const beforeStart = remoteStarts.length;
      const enqueued = queue.enqueue(raceId, { clientId: 'overlapped-catalog', text: 'Apply the selected runtime configuration' }, undefined, {});
      try { await waitFor(() => overlap.reads > 1); }
      finally {
        catalogOverlap = undefined;
        overlap.release.resolve();
      }
      await enqueued;
      await waitFor(() => Boolean(queue.projection(raceId).error) ||
        (remoteSends.length > beforeSend && !queue.isTurnRunning(raceId)));
      console.log('Final runtime admission:', JSON.stringify({
        boundary, removed, requested, error: queue.projection(raceId).error ?? null,
        executorStarts: remoteStarts.slice(beforeStart), executorTurns: remoteSendSettings.slice(beforeSend),
        persisted: { ...readRoute(raceId), ...readAxes(raceId) },
      }));
      if (removed) {
        const startedBeforeRejecting = boundary === 'cold' && removed === 'Fast at runtime';
        assert.equal(remoteStarts.length, beforeStart + Number(startedBeforeRejecting));
        assert.equal(remoteSends.length, beforeSend);
        assert.match(String(queue.projection(raceId).error), /REMOTE_AGENT_PROVIDER_NOT_ALLOWED/);
        assert.deepEqual(readRoute(raceId), originalRoute);
        assert.deepEqual(readAxes(raceId), originalAxes);
      } else {
        assert.ok(!queue.projection(raceId).error, JSON.stringify(queue.projection(raceId)));
        assert.deepEqual(remoteStarts.slice(beforeStart), [{ model: 'fixture-next-model', providerId: 'remote-provider' }]);
        assert.deepEqual(remoteSendSettings.at(-1), { model: 'fixture-next-model', ...requested });
        assert.deepEqual(readRoute(raceId), { ...originalRoute, model: 'fixture-next-model' });
        assert.deepEqual(readAxes(raceId), { effort: requested.effort, fastMode: Number(requested.fastMode) });
        assert.ok(originalNativeId);
        assert.equal(hostedRuns.at(-1).options.requireNativeResume, true);
        assert.equal(hostedRuns.at(-1).options.resumeSessionId, originalNativeId);
        assert.equal(readNativeId(raceId), originalNativeId);
      }
      withdrawnProvider = withdrawnModel = withdrawnAxis = undefined;
      executorRejectsFast = false;
      await maker.closeSession(raceId);
    }
    for (const [boundary, scenario] of [
      ['live', 'verified alias'], ['cold', 'verified alias'],
      ['live', 'wrong model'], ['cold', 'wrong model'],
      ['live', 'native effort downgraded'], ['live', 'native Fast rejected'],
      ['live', 'native tier unconfirmed'], ['cold', 'native tier unconfirmed'],
      ['live', 'native tier confirmed'], ['cold', 'native tier confirmed'],
      ['live', 'source revoked after apply'], ['cold', 'Fast withdrawn after apply'],
      ['live', 'wrong receipt device'], ['cold', 'wrong receipt device'],
    ]) {
      const runtimeRun = await call('maker:schedule:run-now', selectionPlan.id);
      await waitForRunSettled(runtimeRun.runId);
      const [run] = await call('maker:schedule:list-runs', selectionPlan.id, 1);
      assert.equal(run.status, 'success', JSON.stringify(run));
      const id = run.sessionId;
      selectionTasks.add(id);
      const original = { ...readRoute(id), ...readAxes(id) };
      if (boundary === 'cold') await maker.closeSession(id);
      runtimeCase = scenario;
      runtimeReceipts.length = 0;
      const requested = { effort: 'low', fastMode: ['Fast withdrawn after apply', 'native Fast rejected',
        'native tier unconfirmed', 'native tier confirmed'].includes(scenario) };
      await call('maker:set-model', id, selectionModel, 'remote-provider', undefined, requested);
      const sent = remoteSends.length;
      await queue.enqueue(id, { clientId: 'runtime-receipt', text: 'Use only a confirmed selection' }, undefined, {});
      await waitFor(() => Boolean(queue.projection(id).error) || (remoteSends.length > sent && !queue.isTurnRunning(id)));
      const persisted = { ...readRoute(id), ...readAxes(id) };
      const error = queue.projection(id).error;
      if (scenario === 'verified alias' || scenario === 'native tier confirmed') {
        const actualModel = scenario === 'verified alias' ? runtimeWireModel : selectionModel;
        assert.ok(!error, JSON.stringify(queue.projection(id)));
        assert.equal(remoteSends.length, sent + 1);
        assert.deepEqual(remoteSendSettings.at(-1), { model: actualModel, ...requested });
        assert.deepEqual(runtimeReceipts[0], {
          deviceId: remotePeer, providerId: 'remote-provider', requestedModel: selectionModel, model: actualModel, ...requested,
        });
        assert.deepEqual(persisted, { ...original, model: selectionModel, effort: 'low', fastMode: Number(requested.fastMode) });
      } else {
        assert.match(String(error), /REMOTE_AGENT_(PROVIDER_NOT_ALLOWED|RUNTIME_UNCONFIRMED)/);
        assert.equal(remoteSends.length, sent);
        assert.deepEqual(persisted, original);
        assert.ok(!maker.getSession(id));
        assert.equal(runtimeReceipts.length, Number(scenario === 'wrong receipt device'));
      }
      console.log('Verified runtime receipt:', JSON.stringify({ boundary, scenario, receipts: runtimeReceipts,
        execution: remoteSendSettings.slice(sent), persisted, error }));
      runtimeCase = withdrawnProvider = withdrawnAxis = undefined;
      await maker.closeSession(id);
    }
    const savedTask = updatedRun.sessionId;
    const savedBaseline = { ...before, agentKind: 'codex', scopeId: 'saved-owner-selection', effort: 'high', fastMode: true };
    opened.db.prepare('UPDATE sessions SET scheduled_model_baseline = ? WHERE id = ?').run(JSON.stringify(savedBaseline), savedTask);
    const readBaseline = () => JSON.parse(opened.db.prepare('SELECT scheduled_model_baseline AS baseline FROM sessions WHERE id = ?').get(savedTask).baseline);
    const runningAxes = readAxes(savedTask);
    await call('maker:set-effort', savedTask, 'low');
    await call('maker:set-fast-mode', savedTask, false);
    const modifiedBaseline = { ...savedBaseline, effort: 'low', fastMode: false };
    assert.deepEqual(readBaseline(), modifiedBaseline);
    assert.deepEqual(readAxes(savedTask), runningAxes);
    await maker.closeSession(savedTask);

    await maker.closeSession(selectionId);
    assert.equal((await choose('fixture-model')).ok, true);
    remoteAccess = false;
    const axesAfterSwitch = readAxes();
    for (const [channel, value] of [['maker:set-effort', 'high'], ['maker:set-fast-mode', true]]) {
      const rejected = await request(channel, selectionId, value);
      assert.equal(rejected.ok, false, JSON.stringify(rejected));
      assert.match(rejected.error.message, /revoked/i);
    }
    assert.deepEqual(readAxes(), axesAfterSwitch);
    const rejectedBaseline = await request('maker:set-effort', savedTask, 'high');
    assert.equal(rejectedBaseline.ok, false, JSON.stringify(rejectedBaseline));
    assert.match(rejectedBaseline.error.message, /revoked/i);
    assert.deepEqual(readBaseline(), modifiedBaseline);
    const planBeforeRejection = await call('maker:schedule:get', selectionPlan.id);
    for (const patch of [{ effort: 'low' }, { fastMode: false }]) {
      const rejected = await request('maker:schedule:update', selectionPlan.id, patch);
      assert.equal(rejected.ok, false, JSON.stringify(rejected));
      assert.match(rejected.error.message, /revoked/i);
      assert.deepEqual(await call('maker:schedule:get', selectionPlan.id), planBeforeRejection);
    }
    const rejectedPlan = await request('maker:schedule:update', selectionPlan.id, {
      model: 'fixture-next-model', modelAgentKind: 'codex', modelAgentDeviceId: remotePeer,
      providerId: 'remote-provider', effort: 'low', fastMode: false,
    });
    assert.equal(rejectedPlan.ok, false, JSON.stringify(rejectedPlan));
    assert.match(rejectedPlan.error.message, /revoked/i);
    assert.deepEqual(await call('maker:schedule:get', selectionPlan.id), planBeforeRejection);
    await call('maker:schedule:update', selectionPlan.id, { name: 'Rename while executor is unavailable' });
    const renamed = await call('maker:schedule:get', selectionPlan.id);
    assert.deepEqual([renamed.name, renamed.model, renamed.agentDeviceId, renamed.effort, renamed.fastMode],
      ['Rename while executor is unavailable', savedPlan.model, remotePeer, 'high', true]);
    const sendsBeforeRevocation = remoteSends.length;
    await queue.enqueue(selectionId, { clientId: 'remote-model-revoked', text: 'Do not dispatch' }, undefined, {});
    await waitFor(() => Boolean(queue.projection(selectionId).error));
    assert.match(String(queue.projection(selectionId).error), /revoked/i);
    assert.deepEqual(readRoute(), switched);
    assert.equal(remoteSends.length, sendsBeforeRevocation);
    assert.equal(nativeStarts.length, localStartsBeforeRemote, 'no local SDK start after a rejected remote model change');
    console.log('PASS Host scheduled task: Device Link model, effort and Fast stage until send; saved plan axes apply on the next run; unsupported and revoked settings preserve the route');
  } finally {
    catalogOverlap?.release.resolve();
    catalogOverlap = undefined;
    withdrawnModel = undefined;
    withdrawnAxis = undefined;
    remoteAccess = true;
    remoteOnline = true;
    legacyExecutor = false;
    legacyRuntimeSelection = false;
    mobile.stop();
    await selectionLink?.stop();
    await relay.close();
    await maker.closeSession(selectionId);
  }

  const confirmations = createHostConfirmations({ current: () => true });
  const localI18n = createMainI18n(() => ['zh-CN']);
  const tools = createHostToolService({
    profileDir: profile, ownerId, current: () => true, owner: getActiveDataOwnerPushStamp,
    getSession: id => maker.getSession(id), getGhost: () => null, confirmations,
    profileHold: () => hold, scheduler: hostScheduler.mcp, t: localI18n.t,
    taskActions: { input: () => ({ key: 'fixture-input', ownerInput: true, boundary: 'input' }) },
  });
  const mcp = tools.providers.find(provider => provider.name === 'cindy_scheduler')
    .toHostTools({ agentKind: 'claude-code', workingDir: profile, sessionId: run.sessionId });
  try {
    const { notify: _notify, ...mcpInput } = input;
    const created = JSON.parse((await mcp.call('schedule_create', {
      ...mcpInput, name: 'Default Host Agent timer',
    })).content[0].text);
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal((await invoke('get', created.data.id)).notify.desktop, false);
    await invoke('delete', created.data.id);
    const { notify: _scriptNotify, ...localScript } = scriptInput;
    const localScriptReceipt = JSON.parse((await mcp.call('schedule_create', {
      ...localScript, name: 'Local Agent script without a prompt', executionMode: 'script',
      scriptConfig: { command: `${quote(process.execPath)} ${quote(file)}`, capabilities: [] },
    })).content[0].text);
    assert.equal(localScriptReceipt.ok, true, JSON.stringify(localScriptReceipt));
    assert.equal((await invoke('get', localScriptReceipt.data.id)).prompt, '');
    await invoke('delete', localScriptReceipt.data.id);
    const unsupported = 'Unsupported notification from a local Agent';
    const rejected = JSON.parse((await mcp.call('schedule_create', {
      ...mcpInput, name: unsupported, notify: { desktop: true },
    })).content[0].text);
    assert.deepEqual(rejected, { ok: false, code: 'INVALID_PARAMS',
      message: '[SCHEDULE_UNSUPPORTED:desktop-notifications] 这台设备暂不支持桌面通知' });
    assert.equal(opened.db.prepare('SELECT count(*) AS n FROM schedules WHERE name = ?').get(unsupported).n, 0);
    const readModels = async args => JSON.parse((await mcp.call('schedule_list_models', args)).content[0].text);
    const catalog = await readModels({ agent: 'claude-code' });
    assert.equal(catalog.ok, true, JSON.stringify(catalog));
    assert.deepEqual(catalog.data.locations, [
      { agentDeviceId: 'local', name: 'local' },
      { agentDeviceId: remotePeer, name: 'Fixture Agent computer' },
    ]);
    const offered = catalog.data.claude_code.find(entry => entry.id === 'chosen-model');
    assert.equal(offered.defaultProviderId, 'chosen-source');
    const remoteCatalog = await readModels({ agent: 'claude-code', agentDeviceId: remotePeer });
    assert.equal(remoteCatalog.ok, true, JSON.stringify(remoteCatalog));
    assert.equal(remoteCatalog.data.claude_code[0].defaultProviderId, 'remote-provider');
    assert.equal((await readModels({ agentDeviceId: 'other-device' })).code, 'PERMISSION_DENIED');
    const mcpEngine = hostScheduler.mcp.getScheduler();
    const readClock = mcpEngine.clock.now;
    assert.equal(mcp.list().some(tool => tool.name === 'schedule_set_pre_run_hook'), false);
    if (process.platform !== 'win32') {
      const file = path.join(profile, 'check.mjs');
      await fs.writeFile(file, '#!/usr/bin/env node\nconsole.log("check exit 2"); process.exit(2);\n', { mode: 0o700 });
      const response = JSON.parse((await mcp.call('schedule_create', {
        ...mcpInput, name: 'Direct pre-run module', manual: true, preRunHook: { command: './check.mjs' },
      })).content[0].text);
      assert.equal(response.ok, true, JSON.stringify(response));
      const id = response.data.id;
      assert.equal(opened.db.prepare('SELECT pre_run_hook_command AS command FROM schedules WHERE id = ?').get(id).command, quote(file));
      const sendsBefore = sent.length;
      const runHook = async () => {
        const { runId } = await invoke('run-now', id);
        return (await invoke('list-runs', id, 5)).find(run => run.id === runId && run.scheduleId === id);
      };
      const skipped = await runHook();
      assert.equal(skipped.status, 'skipped');
      assert.deepEqual([skipped.preRunHookResult.exitCode, skipped.preRunHookResult.decision,
        skipped.preRunHookResult.stdout.trim()], [2, 'skip', 'check exit 2']);
      await fs.rename(file, file + '.moved');
      const missing = await runHook();
      assert.equal(missing.status, 'failed');
      assert.equal(missing.preRunHookResult.decision, 'block');
      assert.match(missing.preRunHookResult.stderr, /not found|No such file/i);
      assert.equal(sent.length, sendsBefore);
      await invoke('delete', id);
    }
    for (const code of [2, 0]) {
      const filename = `hook-exit-${code}.mjs`;
      const marker = `hook-runs-${code}`;
      await fs.writeFile(path.join(profile, filename),
        `import { appendFileSync } from 'node:fs'; appendFileSync('${marker}', 'ran\\n'); process.exit(${code});`);
      const response = JSON.parse((await mcp.call('schedule_create', {
        ...mcpInput, name: `Local Agent hook ${code}`, prompt: `Host hook ${code}`,
        manual: false, recurring: false, intervalMs: 3600_000,
        preRunHook: { command: `node ./${filename}` },
      })).content[0].text);
      assert.equal(response.ok, true, JSON.stringify(response));
      const plan = await invoke('get', response.data.id);
      assert.ok(plan.preRunHook.command.includes(path.join(profile, filename)));
      const sentBeforeHook = sent.length;
      mcpEngine.clock.now = () => plan.nextFireAt;
      try {
        await mcpEngine.tick();
      } finally {
        mcpEngine.clock.now = readClock;
      }
      const hookRuns = await invoke('list-runs', plan.id, 5);
      assert.deepEqual(hookRuns.map(entry => entry.status), [code === 2 ? 'skipped' : 'success']);
      assert.equal(await fs.readFile(path.join(profile, marker), 'utf8'), 'ran\n');
      assert.equal(sent.length - sentBeforeHook, code === 2 ? 0 : 1);
      await invoke('delete', plan.id);
    }
  } finally {
    await mcp.close();
    tools.close();
    confirmations.close();
  }

  try {
    ResidentSupervisor.prototype.shutdown = async () => {
      throw Object.assign(new Error('fixture stop unconfirmed'), { code: 'RESIDENT_STOP_UNCONFIRMED' });
    };
    await assert.rejects(hostScheduler.stop(), { code: 'RESIDENT_STOP_UNCONFIRMED' });
    await assert.rejects(hostScheduler.start(startup), { code: 'RESIDENT_STOP_UNCONFIRMED' });
    await assert.rejects(invoke('list'), { code: 'PRECONDITION_FAILED' });
  } finally {
    ResidentSupervisor.prototype.shutdown = shutdownResident;
  }
  await hostScheduler.stop();
  await assert.rejects(invoke('list'), { code: 'PRECONDITION_FAILED' });
  opened.db.prepare("UPDATE schedules SET status = 'active', next_fire_at = NULL WHERE id = ?").run(timer.id);
  opened.db.prepare("UPDATE schedule_runs SET status = 'interrupted', error_msg = 'app restarted', finished_at = ? WHERE id = ?")
    .run(Date.now(), run.id);
  opened.db.prepare('UPDATE sessions SET active_turn_started_at = ?, last_turn_ended_at = ? WHERE id = ?')
    .run(Date.now(), Date.now() - 1_000, run.sessionId);
  await hostScheduler.start(startup);
  const beforeContinue = opened.db.prepare("SELECT count(*) AS n FROM messages WHERE session_id = ? AND role = 'user'")
    .get(run.sessionId).n;
  const { clientId: knownClientId } = opened.db.prepare(
    "SELECT client_id AS clientId FROM messages WHERE session_id = ? AND role = 'user'",
  ).get(run.sessionId);
  const sentBeforeContinue = sent.length;
  assert.ok(knownClientId);
  await assert.rejects(queue.enqueue(run.sessionId, {
    clientId: knownClientId, text: CONTINUE_AFTER_APP_EXIT_PROMPT,
  }, undefined, {}), { code: 'PRECONDITION_FAILED', message: /Interrupted scheduled continuation was not queued/ });
  assert.equal((await invoke('list-runs', timer.id, 10))[0]?.status, 'interrupted',
    'a duplicate Continue leaves the interrupted run available for an explicit retry');
  assert.equal(sent.length, sentBeforeContinue, 'a duplicate Continue must not dispatch a new instruction');
  await queue.enqueue(run.sessionId, { clientId: 'host-continue-once', text: CONTINUE_AFTER_APP_EXIT_PROMPT }, undefined, {});
  let continued;
  for (let remaining = 100; remaining > 0; remaining--) {
    [continued] = await invoke('list-runs', timer.id, 10);
    if (continued?.status === 'success') break;
    await delay(100);
  }
  assert.equal(continued?.status, 'success', JSON.stringify(continued));
  await queue.drainHistories();
  assert.equal(opened.db.prepare("SELECT count(*) AS n FROM messages WHERE session_id = ? AND role = 'user'")
    .get(run.sessionId).n, beforeContinue + 1, 'Continue adds exactly one original-clientId instruction');
  assert.equal((await invoke('list-runs', timer.id, 10)).length, 1);
  assert.equal((await invoke('get', timer.id)).name, 'Updated timer');
  await invoke('delete', timer.id);
  assert.equal(await invoke('get', timer.id), null);
  const quiet = await invoke('create', { ...input, name: 'Quiet Host timer', prompt: 'quiet fixture',
    silentWhenIdle: true });
  await invoke('run-now', quiet.id);
  const [quietRun] = await invoke('list-runs', quiet.id, 1);
  assert.equal(quietRun.status, 'success');
  const quietTask = opened.db.prepare('SELECT status, archived_at AS archivedAt FROM sessions WHERE id = ?');
  assert.deepEqual(quietTask.get(quietRun.sessionId), { status: 'archived', archivedAt: null },
    'a silent Host round archives its otherwise unused task without stamping it as manually archived');

  await database.tx('sessions.setStatus', { sessionIds: [quietRun.sessionId], status: 'active' });
  const archiveSince = Date.now() + 1;
  const priorArchivedAt = quietRun.firedAt - 1_000;
  let lastUserActionAt = null;
  const archive = createHostQuietRunArchive({
    assertOwner() {}, getLiveSession: () => undefined, lastUserActionAt: () => lastUserActionAt,
    isBusy: () => false, hasPendingInput: () => false, hasInflightScheduledRun: () => false, publish() {},
  });
  const readOne = database.queryOne;
  database.queryOne = async (sql, params) => {
    const row = await readOne(sql, params);
    if (params?.[0] === quietRun.sessionId && params[1] === archiveSince) lastUserActionAt = archiveSince;
    return row;
  };
  try { await archive.archiveIfUntouched(quietRun.sessionId, archiveSince, priorArchivedAt); }
  finally { database.queryOne = readOne; }
  assert.equal(lastUserActionAt, archiveSince, 'the fixture supplied activity after the preparation read');
  assert.deepEqual(quietTask.get(quietRun.sessionId), { status: 'active', archivedAt: null },
    'activity arriving at the write boundary keeps the task active');
  lastUserActionAt = null;
  await archive.archiveIfUntouched(quietRun.sessionId, archiveSince, priorArchivedAt);
  assert.deepEqual(quietTask.get(quietRun.sessionId), { status: 'archived', archivedAt: priorArchivedAt });
  await invoke('delete', quiet.id);
  const deferredOnce = await invoke('create', { ...input, name: 'Claim hold timer',
    manual: false, recurring: false, intervalMs: 150 });
  const engine = hostScheduler.mcp.getScheduler();
  const claim = engine.storage.claimDueFire.bind(engine.storage);
  engine.storage.claimDueFire = async (...args) => {
    const row = await claim(...args);
    if (row?.id === deferredOnce.id) hold = 'HOST_PROFILE_IN_USE_BY_DESKTOP: after claim';
    return row;
  };
  await delay(Math.max(0, deferredOnce.nextFireAt - Date.now()) + 20);
  await engine.tick();
  engine.storage.claimDueFire = claim;
  hold = null;
  assert.equal((await invoke('list-runs', deferredOnce.id, 5)).length, 0,
    'a profile hold after claim defers the Once without a failed record');
  assert.equal(opened.db.prepare('SELECT count(*) AS n FROM sessions WHERE title = ?').get('[Schedule] Claim hold timer').n,
    0, 'no task is created while the shared profile is held');
  await invoke('run-now', deferredOnce.id);
  assert.equal((await invoke('list-runs', deferredOnce.id, 5))[0]?.status, 'success');
  await invoke('delete', deferredOnce.id);
  const availabilityOnce = await invoke('create', { ...input, name: 'Availability hold timer',
    manual: false, recurring: false, intervalMs: 150 });
  engine.storage.claimDueFire = async (...args) => {
    const row = await claim(...args);
    if (row?.id === availabilityOnce.id) holdAfterClaimRead = 2;
    return row;
  };
  await delay(Math.max(0, availabilityOnce.nextFireAt - Date.now()) + 20);
  await engine.tick();
  engine.storage.claimDueFire = claim;
  hold = null;
  assert.deepEqual(await invoke('list-runs', availabilityOnce.id, 5), [],
    'a hold entering the shared availability check also defers the claimed Once');
  assert.equal(opened.db.prepare('SELECT count(*) AS n FROM sessions WHERE title = ?')
    .get('[Schedule] Availability hold timer').n, 0);
  await invoke('delete', availabilityOnce.id);
  for (const boundary of ['send-lock', 'live-pi', 'queued-pi']) {
    const targetId = `bound-pi-hold-${boundary}`;
    await storage.create({ id: targetId, title: targetId, agentKind: 'pi',
      model: 'fixture-model', providerId: 'fixture-source', workDir: profile,
      sdkSessionId: `fixture-native-${targetId}` });
    if (boundary !== 'send-lock') {
      await maker.createSession({ id: targetId, agentKind: 'pi',
        model: 'fixture-model', providerId: 'fixture-source', workDir: profile });
      assert.ok(maker.getSession(targetId), 'Pi runtime must be live before the fire');
      piSelectionBarrier = { sessionId: targetId, resume: Promise.withResolvers() };
    }
    const releaseLock = boundary === 'send-lock' ? await acquireSendToSessionLock(targetId) : () => {};
    const firstLockEntry = sendToSessionLocks.get(targetId);
    const piTransactionsBeforeHold = piTransactions;
    let sendsBeforeHold = sent.length;
    const readTask = opened.db.prepare('SELECT * FROM sessions WHERE id = ?');
    const updateRun = engine.storage.updateRun.bind(engine.storage);
    const heldRunUpdates = [];
    engine.storage.updateRun = (runId, patch) => {
      if (hold) heldRunUpdates.push({ runId, patch });
      return updateRun(runId, patch);
    };
    const signal = AbortSignal.timeout(10_000);
    const stream = on(scheduleEvents, 'event', { signal });
    const nextEvent = async match => {
      for (;;) {
        const { value: [event] } = await stream.next();
        if (match(event)) return event;
      }
    };
    let lockReleased = false;
    try {
      if (boundary === 'queued-pi') {
        nativeCompletionBarrier = { sessionId: targetId, resume: Promise.withResolvers() };
        await queue.enqueue(targetId, { clientId: 'hold-fixture-busy-turn', text: 'fixture busy turn' }, undefined, {});
        await nextEvent(e => e.type === 'fixture-native-busy' && e.sessionId === targetId);
        assert.ok(queue.isTurnRunning(targetId));
        sendsBeforeHold = sent.length;
      }
      const plan = await invoke('create', { ...input, name: `Bound Pi hold at ${boundary}`,
        prompt: `only dispatch after release at ${boundary}`, agentKind: 'pi', targetSessionId: targetId,
        manual: false, recurring: false, intervalMs: 150 });
      const fired = await nextEvent(e => e.scheduleId === plan.id && e.type === 'fired');
      let oldClientId;
      if (boundary === 'send-lock') {
        while (sendToSessionLocks.get(targetId) === firstLockEntry) await delay(10, undefined, { signal });
      } else {
        if (boundary === 'queued-pi') {
          while (!oldClientId) {
            oldClientId = queue.projection(targetId).pendingQueue
              .find(item => item.origin?.runId === fired.runId)?.clientId;
            if (!oldClientId) await delay(10, undefined, { signal });
          }
          assert.ok(queue.schedulerQueue().isPromptTracked(targetId, oldClientId));
          nativeCompletionBarrier.resume.resolve();
          nativeCompletionBarrier = undefined;
        }
        await nextEvent(e => e.type === 'fixture-pi-preparing' && e.sessionId === targetId);
        if (boundary === 'queued-pi') await queue.drainHistories();
      }
      const taskBefore = readTask.get(targetId);
      hold = `HOST_PROFILE_IN_USE_BY_DESKTOP: ${boundary}`;
      if (boundary === 'queued-pi') queue.holdForDesktop(hold);
      releaseLock();
      lockReleased = true;
      piSelectionBarrier?.resume.resolve();
      const terminal = await nextEvent(e => e.runId === fired.runId &&
        ['deferred', 'failed', 'completed', 'skipped'].includes(e.type));
      assert.deepEqual(readTask.get(targetId), taskBefore, `${boundary}: the task row must not change while held`);
      assert.equal(sent.length, sendsBeforeHold, `${boundary}: no native dispatch while held`);
      assert.equal(piTransactions - piTransactionsBeforeHold, boundary === 'send-lock' ? 0 : 1,
        `${boundary}: no new Pi transaction may start under hold`);
      assert.equal(terminal.type, 'deferred', JSON.stringify(terminal));
      assert.equal(terminal.deferReason, 'profile-held');
      assert.deepEqual(heldRunUpdates.filter(update => update.runId === fired.runId), [],
        'a deferred fire does not write a run status while held');
      assert.equal(events.some(e => e.runId === fired.runId && e.type === 'notified'), false);
      const scheduling = opened.db.prepare(
        'SELECT status, last_fired_at, next_fire_at FROM schedules WHERE id = ?',
      ).get(plan.id);
      assert.equal(scheduling.status, 'active');
      assert.equal(scheduling.last_fired_at, null);
      assert.ok(scheduling.next_fire_at > plan.nextFireAt, 'the Once remains scheduled after deferral');

      let retried;
      if (boundary === 'queued-pi') {
        while (queue.schedulerQueue().isPromptTracked(targetId, oldClientId)) await delay(10, undefined, { signal });
        assert.equal((await loadAgentInputQueueSnapshotState(targetId)).items
          .some(item => item.clientId === oldClientId), false, 'scheduler inputs are not persisted in queue snapshots');
        assert.equal(await queue.releaseDesktopHold(), true);
        const projection = await queue.getProjection(targetId);
        assert.equal(projection.pendingQueue.some(item => item.clientId === oldClientId), false);
        assert.equal(queue.schedulerQueue().isPromptTracked(targetId, oldClientId), false,
          'the old input is not restored across the profile boundary');
        hold = null;
        piSelectionBarrier = undefined;
        assert.deepEqual(await invoke('list-runs', plan.id, 5), [], 'the old deferred run is gone');
        const realNow = engine.clock.now;
        engine.clock.now = () => Math.max(scheduling.next_fire_at, realNow());
        try {
          await engine.tick();
          const retry = await nextEvent(e => e.scheduleId === plan.id && e.type === 'fired' && e.runId !== fired.runId);
          await nextEvent(e => e.runId === retry.runId && ['completed', 'failed', 'skipped', 'deferred'].includes(e.type));
          retried = retry;
        } finally {
          engine.clock.now = realNow;
        }
        await queue.drainHistories();
        const userMessages = opened.db.prepare(
          "SELECT client_id AS clientId FROM messages WHERE session_id = ? AND role = 'user' AND content = ?",
        ).all(targetId, plan.prompt);
        assert.equal(userMessages.length, 1, 'the re-claimed prompt is persisted once');
        assert.notEqual(userMessages[0].clientId, oldClientId);
      } else {
        hold = null;
        piSelectionBarrier = undefined;
        assert.deepEqual(await invoke('list-runs', plan.id, 5), [], 'a deferred Once has no visible run');
        retried = await invoke('run-now', plan.id);
      }
      const runs = await invoke('list-runs', plan.id, 5);
      assert.deepEqual(runs.map(run => [run.id, run.status]), [[retried.runId, 'success']],
        `${boundary}: ${JSON.stringify(runs)}`);
      assert.equal(sent.length, sendsBeforeHold + 1, 'the prompt is dispatched once after release');
      await invoke('delete', plan.id);
    } finally {
      hold = null;
      nativeCompletionBarrier?.resume.resolve();
      nativeCompletionBarrier = undefined;
      engine.storage.updateRun = updateRun;
      if (!lockReleased) releaseLock();
      piSelectionBarrier?.resume.resolve();
      piSelectionBarrier = undefined;
      await stream.return();
    }
  }
  const buddyDir = teammateWorkspaceDir(ownerScopedUserDataPath(), buddyId);
  await fs.mkdir(buddyDir, { recursive: true });
  opened.db.prepare('INSERT INTO bot_profiles (id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?)')
    .run(buddyId, 'Scheduled buddy fixture', Date.now(), Date.now());
  opened.db.prepare('INSERT INTO bot_profile_versions (id, bot_id, version, capabilities_json, created_at) VALUES (?, ?, 1, ?, ?)')
    .run('scheduled-buddy-v1', buddyId, JSON.stringify({ projectMode: true }), Date.now());
  const projectIo = createCompanionProjectIo({
    async prepareProject(id, assertCurrent) { assertCurrent(); assert.equal(id, buddyId); return buddyDir; },
    loader: hostScheduler.companionAutomationLoader,
    scheduler: hostScheduler.companionAutomationScheduler,
  });
  const inheritedProject = { id: 'fixture-project-once', name: 'Imported companion automation',
    prompt: 'imported project automation', cronExpr: '0 9 * * *', timezone: 'UTC',
    recurring: false, intervalMs: 3_600_000, followTeammateModel: true, silentWhenIdle: true,
    notify: { desktop: true, feishu: false, wecomGroup: false } };
  const restoreProject = config => applyProjectAutomations({
    botId: buddyId, rows: [{ id: config.id, value: { config, paused: false } }],
    io: projectIo, selfDeviceId: 'host-fixture', assertCurrent() {},
  });
  await restoreProject(inheritedProject);
  const [project] = (await invoke('list')).filter(row => row.projectConfigId === inheritedProject.id);
  assert.ok(project, 'a project saved with Desktop form defaults is imported');
  await assert.rejects(invoke('create', { ...input, source: 'project', projectConfigId: 'forged-project',
    workingDir: buddyDir }), /INVALID_PARAMS/);
  await assert.rejects(invoke('update', project.id, { source: 'user' }), /INVALID_PARAMS/);
  assert.equal((await invoke('get', project.id)).source, 'project', 'generic RPC cannot remove the project guard');
  assert.equal((await invoke('update', project.id, { persistentSession: true })).persistentSession, true,
    'an inherited companion model can use its own session');
  assert.equal((await invoke('update', project.id, { persistentSession: false })).persistentSession, false);
  const projectEngine = hostScheduler.mcp.getScheduler();
  const projectResident = await projectEngine.create({
    ...scriptInput, name: 'Buddy resident fixture', workspaceKind: 'project', workingDir: buddyDir,
    source: 'project', executionMode: 'script', lifecycle: 'resident',
    scriptConfig: { command: `${quote(process.execPath)} ${quote(residentFile)}`, capabilities: [] },
  });
  await hostScheduler.resumeResidents();
  assert.equal((await leaseStore.read(projectResident.id))?.state, 'ready');
  for (const [deny, restore] of [
    [() => { buddyHomeLocal = false; }, () => { buddyHomeLocal = true; }],
    [() => { buddyHomeUnconfirmed = true; }, () => { buddyHomeUnconfirmed = false; }],
    [() => opened.db.prepare("UPDATE bot_profiles SET status='stopped' WHERE id=?").run(buddyId),
      () => opened.db.prepare("UPDATE bot_profiles SET status='active' WHERE id=?").run(buddyId)],
  ]) {
    hold = 'HOST_PROFILE_IN_USE_BY_DESKTOP: buddy resident fixture';
    await hostScheduler.holdResidents();
    const stopped = await leaseStore.read(projectResident.id);
    deny();
    try {
      hold = null;
      await hostScheduler.resumeResidents();
      assert.equal((await leaseStore.read(projectResident.id))?.state, 'stopped');
      assert.equal((await leaseStore.read(projectResident.id))?.generation, stopped.generation);
    } finally {
      restore();
    }
    await hostScheduler.resumeResidents();
    assert.equal((await leaseStore.read(projectResident.id))?.state, 'ready');
  }
  await projectEngine.delete(projectResident.id);
  const projectNow = projectEngine.clock.now;
  assert.deepEqual(await restoreProject({ ...inheritedProject, agentDeviceId: 'other-device', model: 'fixture-model' }),
    new Map([[inheritedProject.id, 'agent-location']]));
  assert.equal((await invoke('get', project.id)).status, 'paused');
  projectEngine.clock.now = () => project.nextFireAt;
  try {
    await projectEngine.tick();
  } finally {
    projectEngine.clock.now = projectNow;
  }
  assert.deepEqual(await invoke('list-runs', project.id, 10), []);
  await restoreProject(inheritedProject);
  async function tickProject(id, interrupt) {
    const { nextFireAt } = await invoke('get', id);
    assert.ok(nextFireAt, 'the imported schedule has a persisted next fire');
    const terminalTypes = ['completed', 'failed', 'skipped', 'deferred'];
    let terminal;
    const record = event => { if (event.scheduleId === id) terminal = event.type; };
    for (const type of terminalTypes) projectEngine.on(type, record);
    let restore;
    projectEngine.clock.now = () => Math.max(nextFireAt, projectNow());
    try {
      if (interrupt) projectBootstrapBarrier = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
      const ticking = projectEngine.tick();
      if (interrupt) {
        await Promise.race([projectBootstrapBarrier.entered.promise, ticking.then(() => {
          assert.fail('the timer settled without reaching session preparation');
        })]);
        restore = interrupt();
        projectBootstrapBarrier.release.resolve();
      }
      await ticking;
      assert.ok(terminal, 'the claimed project automation reached a terminal state');
      return terminal;
    } finally {
      restore?.();
      projectBootstrapBarrier?.release.resolve();
      projectBootstrapBarrier = undefined;
      projectEngine.clock.now = projectNow;
      for (const type of terminalTypes) projectEngine.off(type, record);
    }
  }
  const projectSendsBefore = sent.length;
  buddyHomeUnconfirmed = true;
  const delays = [];
  for (let attempt = 1; attempt <= 12; attempt++) {
    const before = await invoke('get', project.id);
    assert.equal(await tickProject(project.id), 'deferred', 'an unknown home leaves a one-shot fire pending');
    const deferred = await invoke('get', project.id);
    delays.push(deferred.nextFireAt - before.nextFireAt);
    assert.equal(deferred.status, 'active');
    assert.equal(deferred.lastFiredAt, undefined);
  }
  assert.deepEqual(delays, [60, 60, 60, 120, 120, 120, 240, 240, 240, 240, 600, 600].map(s => s * 1_000));
  assert.deepEqual(await invoke('list-runs', project.id, 10), []);
  assert.equal(sent.length, projectSendsBefore);
  assert.equal(projectEngine.getRuntimeSnapshot().deferredSchedules[0]?.lastReason, 'buddy-home-unconfirmed');
  buddyHomeUnconfirmed = false;
  assert.equal(await tickProject(project.id), 'completed', 'the pending slot runs when the local home is verified');
  assert.ok(!projectEngine.getRuntimeSnapshot().deferredSchedules?.some(entry => entry.scheduleId === project.id));
  const projectRuns = await invoke('list-runs', project.id, 10);
  assert.equal(projectRuns.length, 1);
  assert.equal(projectRuns[0].status, 'success');
  assert.equal(sent.length, projectSendsBefore + 1);
  const projectTask = opened.db.prepare('SELECT working_dir, model, provider_id FROM sessions WHERE id=?').get(projectRuns[0].sessionId);
  assert.equal(path.resolve(projectTask.working_dir), path.resolve(buddyDir), 'the task runs in the buddy workspace');
  assert.equal(projectTask.model, 'fixture-model');
  assert.equal(projectTask.provider_id, 'fixture-source');
  assert.equal(project.notify.desktop, false, 'the local schedule does not deliver desktop notifications');
  const entries = await readProjectValues(buddyId, { ...projectIo, projectDir: async () => buddyDir }, 'host-fixture');
  const portable = entries.find(entry => entry.key.endsWith(`:${inheritedProject.id}`));
  assert.deepEqual(portable.value.config.notify, inheritedProject.notify, 'the upload keeps the Desktop choice');
  const desktopDir = path.join(profile, 'hand-back-desktop');
  await fs.mkdir(desktopDir);
  const desktopStorage = new DrizzleScheduleStorage(() => database.drizzle, unexpected);
  const desktopScheduler = new Scheduler({ storage: desktopStorage, runner: { fire: unexpected } });
  const desktopLoader = new ProjectAutomationLoader({
    scheduler: desktopScheduler, storage: desktopStorage, getDb: () => database.drizzle, logger: {},
  });
  const desktopIo = createCompanionProjectIo({
    async prepareProject(_id, check) { check(); return desktopDir; },
    loader: () => desktopLoader, scheduler: () => desktopScheduler,
  });
  await applyProjectAutomations({ botId: buddyId, rows: [{ id: inheritedProject.id, value: portable.value }],
    io: desktopIo, selfDeviceId: 'desktop-fixture', assertCurrent() {} });
  const restored = (await desktopScheduler.list()).find(row => row.projectConfigId === inheritedProject.id &&
    row.workingDir && path.resolve(row.workingDir) === path.resolve(desktopDir));
  assert.equal(restored?.notify.desktop, true, 'Desktop restores its notification setting from the same declaration');
  await desktopScheduler.delete(restored.id);
  await invoke('delete', project.id);
  for (const [id, config, message] of [
    ['unsupported-device', { agentDeviceId: 'other-device', model: 'fixture-model' }, /SCHEDULE_UNSUPPORTED:agent-location/],
  ]) {
    await assert.rejects(projectIo.upsertAutomation(buddyDir, { ...inheritedProject, ...config, id }), message);
  }
  buddyRoute = { ...buddyRoute, agentDeviceId: 'other-device' };
  await assert.rejects(projectIo.upsertAutomation(buddyDir, { ...inheritedProject, id: 'remote-inheritance' }),
    /SCHEDULE_UNSUPPORTED:agent-location/);
  assert.deepEqual((await projectIo.automations(buddyDir)).map(row => row.config.id), [inheritedProject.id],
    'rejected settings were never written to the project');
  buddyRoute = { harness: 'pi', model: 'fixture-model', providerId: 'fixture-source' };
  const manualConfig = { ...inheritedProject, id: 'fixture-project-manual', manual: true, recurring: true };
  await restoreProject(manualConfig);
  const [manualProject] = (await invoke('list')).filter(row => row.projectConfigId === manualConfig.id);
  const beforeManual = sent.length;
  projectBootstrapBarrier = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
  const manualFire = await hostScheduler.operations['maker:schedule:run-now'](manualProject.id);
  try {
    await projectBootstrapBarrier.entered.promise;
    homeGeneration++;
    projectBootstrapBarrier.release.resolve();
    await waitForRunSettled(manualFire.runId);
    assert.equal((await invoke('get', manualProject.id)).nextFireAt, undefined);
    const [manualRun] = await invoke('list-runs', manualProject.id, 5);
    assert.equal(manualRun?.id, manualFire.runId);
    assert.equal(manualRun?.status, 'skipped', 'manual interruption must be visible without a retry');
    projectEngine.clock.now = () => projectNow() + 600_000;
    await projectEngine.tick();
    assert.equal(sent.length, beforeManual, 'the timer cannot retry a cancelled manual fire');
  } finally {
    projectBootstrapBarrier?.release.resolve();
    projectBootstrapBarrier = undefined;
    projectEngine.clock.now = projectNow;
  }
  await projectIo.removeAutomation(buddyDir, manualConfig.id);
  const laterConfig = { ...inheritedProject, id: 'fixture-project-late', recurring: true };
  await projectIo.upsertAutomation(buddyDir, laterConfig);
  const [later] = (await invoke('list')).filter(row => row.projectConfigId === laterConfig.id);
  for (const [name, interrupt] of [
    ['handover', () => { homeGeneration++; buddyHomeLocal = false; }],
    ['account boundary', () => beginAppSessionBoundary()],
    ['deletion', () => {
      opened.db.prepare('DELETE FROM bot_profiles WHERE id=?').run(buddyId);
    }],
  ]) {
    const before = sent.length;
    assert.equal(await tickProject(later.id, interrupt), 'deferred', name);
    assert.equal(sent.length, before, `${name}: late preparation did not dispatch`);
    if (name === 'handover') {
      assert.equal(await tickProject(later.id), 'skipped');
      assert.equal(sent.length, before, 'the former main computer skips its next timer');
      buddyHomeLocal = true;
      homeGeneration++;
      assert.equal(await tickProject(later.id), 'completed');
      assert.equal(sent.length, before + 1, 'the sole current main dispatches after hand-back');
    }
  }
  assert.equal((await invoke('list-runs', later.id, 20)).filter(run => run.status === 'success').length, 1);
  await projectIo.removeAutomation(buddyDir, laterConfig.id);
  console.log('PASS companion project automation: imported timer, model restrictions, late authority and hand-back');
  await queue.drainHistories();
  await queue.dispose();
  queue = null;
  const previousSession = getActiveAppSession();
  const readEntered = Promise.withResolvers();
  const finishRead = Promise.withResolvers();
  const ownerStorage = hostScheduler.mcp.getScheduler().storage;
  const listBeforeSwitch = ownerStorage.list.bind(ownerStorage);
  ownerStorage.list = async (...args) => {
    readEntered.resolve();
    await finishRead.promise;
    return listBeforeSwitch(...args);
  };
  const staleRead = invoke('list');
  await readEntered.promise;
  commitVolatileAppSession('cloud', 'switched-fixture-owner');
  finishRead.resolve();
  await assert.rejects(staleRead, /Scheduled session owner changed/);
  commitVolatileAppSession(previousSession.mode, previousSession.dataOwnerId);
  console.log('PASS Node Host scheduler: CRUD, headless execution with saved defaults, preserved desktop schedule, model catalog, restart');
} finally {
  await hostScheduler?.stop();
  await secondHost?.resetScheduler();
  await usageRecording?.drain();
  usageRecording?.close();
  await queue?.dispose();
  await maker?.shutdown();
  await scheduledAgentHost?.abortAll();
  await host?.resetScheduler();
  if (database) { clearCurrentDbClient(database); await database.dispose(); }
  configureHostOwner({ userDataDir: profile, ownerId: null });
  await fs.rm(profile, { recursive: true, force: true });
  if (inherited === undefined) delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
  else process.env.XDT_OFFICIAL_SHARED_PROFILE = inherited;
}
