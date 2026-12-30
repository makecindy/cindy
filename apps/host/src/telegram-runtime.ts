import { createId } from '@paralleldrive/cuid2';
import { captureDomainAdmission, type DomainAdmissionLease } from './assembly/domain-admission.js';
import type { OfficialBindingManager } from '../../desktop/src/main/hook-control/officialBindingControlCore.js';
import type { ImControlScope } from './im-control.js';
import { createHostFeishuCompanionRoutes, type FeishuCompanionPorts } from './feishu-companion-routes.js';
import { bindFeishuCardInput } from '../../desktop/src/main/im/feishu/taskCards.js';
import path from 'node:path';
import fs from 'node:fs';
import { and, eq, isNull } from 'drizzle-orm';
import { getActiveDataOwnerPushStamp } from '../../desktop/src/main/appSessionState.js';
import type { Maker } from '@cindy/maker-core';
import { createMainI18n } from '../../desktop/src/main/i18n.js';
import { captureDataOwnerBroadcastScope } from '../../desktop/src/main/device-link/broadcast-tap.js';
import { createIntegrationCache } from '../../desktop/src/main/cindy-media/integrationCacheCore.js';
import { createTaskImageDelivery } from '../../desktop/src/main/cindy-media/taskImageDeliveryCore.js';
import { pinBlob } from '../../desktop/src/main/cindy-media/ledger.js';
import { createImageCacheStore } from '../../desktop/src/main/imageCacheStore.js';
import { waitForImAccountGenerationIdle } from '../../desktop/src/main/im/accountBoundary.js';
import { holdImAccountBoundary, imAccountBoundaryKey } from './agent/wave4/imAccountBoundaryOwners.js';
import { bindingStore } from '../../desktop/src/main/im/binding.js';
import { createHostOwnerImDefaultSettingsStore } from '../../desktop/src/main/im/defaultSettingsStoreCore.js';
import { createImUserMessagePersistence } from '../../desktop/src/main/im/messagePersistenceCore.js';
import { createAmbientReplyJudge } from '../../desktop/src/main/im/shared/ambientReplyJudge.js';
import { hasCustomProviderKey } from '../../desktop/src/main/maker-host/provider-route.js';
import type { ImAuthCheckDeps } from '../../desktop/src/main/im/shared/authCheck.js';
import { createImMediaCache } from '../../desktop/src/main/im/shared/imMediaCache.js';
import { stageInboundFile } from '../../desktop/src/main/im/shared/inboundFileStaging.js';
import { clearPersonalChannelChoice, readPersonalChannelChoice } from '../../desktop/src/main/im/shared/personalChannelStore.js';
import { bindImRuntimePorts, type ImRuntimePorts } from '../../desktop/src/main/im/shared/runtimePorts.js';
import { TELEGRAM_ORCHESTRATOR_CONFIG, wireTelegramOrchestrator } from '../../desktop/src/main/im/telegram/index.js';
import { readTelegramBehavior } from '../../desktop/src/main/im/telegram/behaviorStore.js';
import { wireFeishuOrchestrator } from '../../desktop/src/main/im/feishu/index.js';
import { FEISHU_ORCHESTRATOR_CONFIG } from '../../desktop/src/main/im/shared/feishuOrchestratorConfig.js';
import { feishuToolsHint } from '../../desktop/src/main/im/feishu/adapterCore.js';
import { createFeishuUiText } from '../../desktop/src/main/im/feishu/uiTextCore.js';
import { feishuWorkingDirectory } from '../../desktop/src/main/im/feishu/workingDirectory.js';
import { DISCORD_ORCHESTRATOR_CONFIG, wireDiscordOrchestrator } from '../../desktop/src/main/im/discord/index.js';
import { discordWorkingDirectoryLeaf } from '../../desktop/src/main/im/discord/adapterCore.js';
import { createDiscordUiText } from '../../desktop/src/main/im/discord/uiTextCore.js';
import { getImOrchestrator, type ImOrchestrator } from '../../desktop/src/main/im/shared/orchestrator.js';
import { imText } from '../../desktop/src/main/im/shared/imText.js';
import '../../desktop/src/main/im/transportText.js';
import { getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from '../../desktop/src/main/localDb/client/current.js';
import { patchMessageAgentMetaWithResultRow } from '../../desktop/src/main/localDb/messageMutations.js';
import { messageToCamel } from '../../desktop/src/main/localDb/mapper.js';
import { imBindings, messages } from '../../desktop/src/main/localDb/schema.js';
import { HOST_IM_LIST_BINDINGS } from '../../desktop/src/shared/imClientControl.js';
import { readInterruptedTurnAutoResumeSettingsFrom } from '../../desktop/src/main/maker-host/interruptedTurnAutoResumeSettingsCore.js';
import { resolveLenientSessionRouteWithProviders } from '../../desktop/src/main/maker-host/model-route-guard-catalog.js';
import { readHostModelVisibility } from './ipc-bindings/model-visibility.js';
import { acquireSendToSessionLock } from '../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { redactToolInputForUntrustedBoundary } from '../../desktop/src/main/toolInputRedaction.js';
import { beginTurnChangeSetAtDispatch } from '../../desktop/src/main/turn-change-set/dispatchBoundary.js';
import { throwIpcError } from '../../desktop/src/main/utils/ipcValidate.js';
import { resolveNewTaskDefaultRoute } from '../../desktop/src/shared/draftModelCalibration.js';
import type { createInputQueue } from './agent/input-queue.mjs';
import type { createHostRuntimeSelection } from './agent/runtime-selection.js';
import type { createHostAutoReview } from './agent/auto-review.js';
import type { createInteractionBroker } from './agent/interactions.mjs';
import { sessionActionMessagePublisher } from './assembly/session-actions.js';
import { imClaimPersistence, type createHostMessageStore } from './message-store.js';
import { hostBlobStore, hostMediaIngest, hostMediaJournal } from './media-store.js';
import { createImTaskDefaultsReader } from './assembly/im-bindings.js';
import { createHostTelegram, type HostTelegramPorts } from './telegram.js';
import { createHostFeishu, type HostFeishuPorts } from './feishu.js';
import { createHostImBindingWrites, subscribeHostImBindingChanges } from './ipc-bindings/im-bindings.js';
import { createHostDiscord, type HostDiscordPorts } from './discord.js';
import { createHostOfficialTelegramRuntime } from './official-telegram-runtime.js';
import { registerHostImChatSource } from './agent/imChatSettingsCore.js';
import { createLogger } from '../../desktop/src/main/logger.js';

type OfficialTelegramPorts = Omit<Parameters<typeof createHostOfficialTelegramRuntime>[0],
  'owner' | 'ownerRoot' | 'input' | 'createMessage' |
  'emitSessionCreated' | 'assertWritable' | 'publish' | 'agents' | 'listProviders'>;

interface HostTelegramRuntimePorts extends Pick<HostTelegramPorts,
  'profileDir' | 'ownerId' | 'credentials' | 'isCurrent' | 'assertWritable' | 'fetch'> {
  owner: CurrentDbClientSnapshot;
  ownerRoot: string;
  maker: Maker;
  input: ReturnType<typeof createInputQueue>;
  selection: ReturnType<typeof createHostRuntimeSelection>;
  autoReview: ReturnType<typeof createHostAutoReview>;
  interactions: ReturnType<typeof createInteractionBroker>;
  taskDefaults?: Pick<Parameters<typeof createImTaskDefaultsReader>[0], 'read' | 'owner'>;
  listProviders: ImRuntimePorts['listProviders'];
  listPluginEngineViews: ImRuntimePorts['listPluginEngineViews'];
  listPluginEngineViewsForAdmission?: ImRuntimePorts['listPluginEngineViewsForAdmission'];
  readGatewayKey: ImRuntimePorts['readGatewayKey'];
  pendingHandoff: ImRuntimePorts['pendingHandoff'];
  createMessage: ReturnType<typeof createHostMessageStore>;
  sessionCreated: ImRuntimePorts['sessionCreated'];
  publish(event: Record<string, unknown>): void;
  official?: OfficialTelegramPorts;
  onStatusInvalidated?(provider: 'telegram' | 'feishu' | 'discord'): void;
  feishuCompanions?: FeishuCompanionPorts;
  onIngressReady?: () => void;
  createFeishuIm?: HostFeishuPorts['createIm'];
  discordMakeRequest?: HostDiscordPorts['makeRequest'];
}

const unsupportedRemote = async (): Promise<never> => {
  throwIpcError('UNSUPPORTED_CAPABILITY', 'Remote execution is unavailable');
};

function safeInitializationFailure(error: unknown): string {
  return error instanceof TypeError ? 'TypeError'
    : error instanceof RangeError ? 'RangeError' : error instanceof Error ? 'Error' : 'Unknown';
}

export const hostImModelVisibilityPort = async (
): Promise<typeof readHostModelVisibility> => readHostModelVisibility;

type OfficialConnection = Pick<ReturnType<typeof createHostOfficialTelegramRuntime>, 'officialSettings' | 'projectsChanged' | 'setProjectRemoved'>;

function checkedMethods<T extends object>(target: T & { [K in keyof T]: (...args: never[]) => unknown }, check: () => void): T {
  return Object.fromEntries(Object.keys(target).map(key => [key, (...args: unknown[]) => {
    check();
    const result = Reflect.apply(Reflect.get(target, key as keyof T)!, target, args);
    return result instanceof Promise ? result.then(value => { check(); return value; }) : result;
  }])) as T;
}

type ActiveOfficialConnection = OfficialConnection & { syncSharedPrefs?(assertRequest?: () => void): Promise<void> | void } & Pick<ReturnType<typeof createHostOfficialTelegramRuntime>, 'inboxScope'>;

export function createOfficialConnectionProjection(connection: ActiveOfficialConnection | null, profileDir: string,
  assertOwner: () => void, holdGeneration: () => number) {
  let active: object | null = null;
  function capture(runtime: ActiveOfficialConnection, lease: DomainAdmissionLease, epoch: object, hold: number) {
    const assertLease = captureDomainAdmission(profileDir, lease);
    assertOwner();
    const original = runtime.officialSettings();
    const check = () => {
      if (epoch !== active || hold !== holdGeneration()) throwIpcError('PRECONDITION_FAILED', 'Official IM writer retired');
      assertOwner();
      assertLease();
      const current = runtime.officialSettings();
      if (current.store !== original.store || current.manager !== original.manager || !runtime.inboxScope()) {
        throwIpcError('PRECONDITION_FAILED', 'Official IM connection changed');
      }
      current.assertCurrent();
    };
    check();
    const store = checkedMethods(original.store, check);
    const manager = checkedMethods(original.manager, check);
    const revoke = manager.revokeTeam;
    manager.revokeTeam = (team, assertRequest, ...rest) => revoke(team, () => { check(); assertRequest?.(); }, ...rest);
    const settings = { store, manager, assertCurrent: check };
    return {
      assertHookIdentity() {
        if (epoch !== active) throwIpcError('PRECONDITION_FAILED', 'Official IM writer retired');
      },
      async syncSharedPrefs(assertRequest?: () => void) {
        const guard = () => { check(); assertRequest?.(); };
        guard();
        await runtime.syncSharedPrefs?.(guard);
      },
      officialSettings() { check(); return settings; },
      projectsChanged(change: Parameters<OfficialConnection['projectsChanged']>[0]) { check(); runtime.projectsChanged(change); },
      async setProjectRemoved(directory: string, removed: boolean, assertRequest?: () => void) {
        const guard = () => { check(); assertRequest?.(); };
        guard();
        await runtime.setProjectRemoved(directory, removed, guard);
      },
      manager(): OfficialBindingManager { check(); return manager; },
    } satisfies OfficialConnection & { manager(): OfficialBindingManager; assertHookIdentity(): void; syncSharedPrefs(assertRequest?: () => void): Promise<void> };
  }
  let cached: { lease: DomainAdmissionLease; hold: number; projection: ReturnType<typeof capture> } | undefined;
  return {
    start() { active ??= {}; },
    stop() { active = null; cached = undefined; },
    connection(lease: DomainAdmissionLease | null) {
      if (!connection || !active || !lease) return null;
      const hold = holdGeneration();
      if (cached && cached.hold === hold && cached.lease !== lease) {
        let retired = false;
        try { cached.lease.assertCurrent(); } catch { retired = true; }
        if (!retired) throwIpcError('PRECONDITION_FAILED', 'Another official IM writer is active');
      }
      if (!cached || cached.hold !== hold || cached.lease !== lease) {
        cached = { lease, hold, projection: capture(connection, lease, active, hold) };
      }
      cached.projection.officialSettings();
      return cached.projection;
    },
  };
}

export async function initializeHostTelegramRuntime(
  ports: HostTelegramRuntimePorts,
  logger: Pick<ReturnType<typeof createLogger>, 'warn'>,
): Promise<Awaited<ReturnType<typeof createHostTelegramRuntime>> | null> {
  try {
    return await createHostTelegramRuntime(ports);
  } catch (error) {
    logger.warn('Telegram runtime initialization failed', { type: safeInitializationFailure(error) });
    return null;
  }
}

export function regionalInboundFiles(check: () => void): NonNullable<HostTelegramPorts['files']> {
  return {
    async stage(params) {
      const staged = await stageInboundFile(params, check);
      try {
        check();
        return staged;
      } catch (error) {
        await staged.discard();
        throw error;
      }
    },
  };
}

export async function createHostTelegramRuntime(ports: HostTelegramRuntimePorts) {
  const { input, selection, maker, owner } = ports;
  const stamp = getActiveDataOwnerPushStamp();
  let boundary: ReturnType<typeof holdImAccountBoundary> | undefined;
  const assertCurrent = () => {
    boundary?.assertCurrent();
    if (!ports.isCurrent()) throwIpcError('NOT_FOUND', 'Account changed');
    ports.assertWritable();
  };
  const { t } = createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]);
  const defaults = createHostOwnerImDefaultSettingsStore({
    userDataDir: () => ports.profileDir,
    scopedFile: () => path.join(ports.ownerRoot, 'im-default-settings.json'),
    ownerId: () => ports.ownerId,
  });
  const images = createImageCacheStore(() => ports.profileDir);
  const resolveImage = (url: string) => (url.startsWith('cindy-media://')
    ? hostBlobStore.resolveSafe(url) : images.resolveSafe(url)).absPath;
  const mediaCache = createIntegrationCache({ blobStore: hostBlobStore, ingestMedia: hostMediaIngest.ingestMedia });
  const delivery = createTaskImageDelivery({ ...hostMediaJournal, ingestMedia: hostMediaIngest.ingestMedia });
  const judge = createAmbientReplyJudge((prompt, options) =>
    ports.autoReview.oneShot.requestUtilityText(maker, prompt, { ...options, source: 'ambient-reply' }));
  const acquireForSend = async (sessionId: string, syncUnderLock?: () => Promise<boolean | void>) => {
    const signal = input.profileRouteStartupSignal();
    const check = () => { signal.throwIfAborted(); assertCurrent(); };
    check();
    const release = await acquireSendToSessionLock(sessionId, undefined, undefined, signal);
    try {
      check();
      if (syncUnderLock) {
        await selection.restoreScheduledModel(sessionId, { signal });
        check();
        await syncUnderLock();
      }
      check();
      await selection.applyPendingAgentSwitch(sessionId, { signal });
      check();
      await input.contextRecoveryRollover()?.prepareUnhealthySession(sessionId);
      check();
      return release;
    } catch (error) {
      release();
      throw error;
    }
  };
  const writeBehind = <T>(id: string, label: string, write: () => Promise<T>): Promise<T> =>
    input.imBehindDurableWrites(id, label, async () => {
      assertCurrent();
      return write();
    });
  const claims = imClaimPersistence(owner.client.drizzle, sessionActionMessagePublisher(getActiveDataOwnerPushStamp(), ports.isCurrent, ports.publish));
  const persistence = createImUserMessagePersistence({
    rejected: claims.rejected,
    createMessage: (id, body) => {
      assertCurrent();
      return ports.createMessage(id, body, { beforePublish: async () => assertCurrent(), shouldBroadcast: ports.isCurrent });
    },
    async patchMessageAgentMeta(id, clientId, patch) {
      assertCurrent();
      return Boolean(await patchMessageAgentMetaWithResultRow(owner.client, id, clientId, patch));
    },
    async broadcastMessageAgentMetaUpdate(id, clientId) {
      const [row] = await owner.client.drizzle.select().from(messages)
        .where(and(eq(messages.sessionId, id), eq(messages.clientId, clientId), isNull(messages.rewindAt))).limit(1);
      if (row && ports.isCurrent()) {
        const message = messageToCamel(row);
        ports.publish({ type: 'message_created', sessionId: id, messageId: message.id, message });
        return true;
      }
      return false;
    },
    enqueueDurableWrite: (id, label, write) => {
      const scope = captureDataOwnerBroadcastScope();
      return writeBehind(id, label, async () => write(scope));
    },
  });
  assertCurrent();
  const feishuRoutes = ports.feishuCompanions && createHostFeishuCompanionRoutes({
    ...ports.feishuCompanions, owner, root: ports.ownerRoot, maker, check: assertCurrent, created: ports.sessionCreated,
    patch: (id, fields) => ports.publish({ type: 'session_changed', sessionId: id, patch: fields }),
  });
  const accountKey = imAccountBoundaryKey(ports.profileDir, stamp);
  const unbindCardInput = bindFeishuCardInput(async (id, clientId, text, check, botId, guestScope, reply) => {
    const home = botId ? await ports.feishuCompanions?.cardHome(botId) : null;
    if (home === 'elsewhere') throw new Error('CARD_HOME_MOVED');
    if (botId && !home) throw new Error('COMPANION_UNAVAILABLE');
    const validate = () => { assertCurrent(); check(); home?.assertCurrent(); };
    validate();
    return input.enqueueFeishuCard(id, { clientId, text }, validate, guestScope, reply);
  });
  const unbind = bindImRuntimePorts({
    companionRoutes: feishuRoutes?.personal,
    maker: () => maker,
    isExecutionPaused: id => input.isExecutionPaused(id),
    async createSession(options) {
      assertCurrent();
      const id = options.id;
      if (!id) throwIpcError('INVALID_PARAMS', 'Telegram task id is missing');
      const signal = input.profileRouteStartupSignal();
      const check = () => { signal.throwIfAborted(); assertCurrent(); };
      const { session } = await input.startPorts().bootstrapSession({ ...options, id }, check, false, signal);
      check();
      return session;
    },
    withInputAttempt: input.withInputAttempt,
    claimQueuedInput: input.claimQueuedInput,
    persistQueuedClaim: claims.claim,
    rejectClaimedInput: claims.reject,
    captureNewInput: input.captureNewInput,
    async prepareDirectTurn(id, checkNew, markerWritten, failOnWriterLock) {
      assertCurrent();
      const abandon = await input.beginImTurnUnderSendLock(id, checkNew, markerWritten, failOnWriterLock);
      try {
        assertCurrent();
        return abandon;
      } catch (error) {
        await abandon?.();
        throw error;
      }
    },
    listProviders: allowSideEffects => ports.listProviders(allowSideEffects),
    prepareModelVisibility: hostImModelVisibilityPort,
    readDefaults: channel => { assertCurrent(); return defaults.readImDefaultSettings(channel); },
    sessionControl: {
      ...selection.imSessionControl,
      acquirePendingAgentSwitchForDirectSend: id => acquireForSend(id),
      acquirePendingAgentSwitchForImSend: (id, sync) => acquireForSend(id, sync),
      canSwitchTaskAccount: async () => false,
      prepareUnhealthySessionForSend: id => input.contextRecoveryRollover()?.prepareUnhealthySession(id) ?? Promise.resolve(false),
      wireSessionToIpcExternal: session => input.wireHostSession(session),
      takePendingInteractionsForSession: id => ports.interactions.takeForChannel(id),
      beginTurnChangeSetAtDispatch,
      noteSilentStopUserSend: id => input.noteSilentStopUserSend(id),
      async stopSessionTurnExplicitly(id, options) {
        if (options?.stillOwned && !options.stillOwned()) return;
        await input.stop(id, { keepQueue: options?.keepQueue ?? false, pauseQueue: true });
      },
      onSilentStopSettled: (id, callback) => input.onSilentStopSettled(id, callback),
      isSessionInTurn: id => input.isTurnRunning(id) || maker.getSession(id)?.isTurnRunning() === true,
    },
    persistUserMessage: persistence,
    persistDispatchError: (id, content) => {
      const clientId = createId();
      return writeBehind(id, 'im-dispatch-error', async () => {
        await ports.createMessage(id, { clientId, role: 'error', content: { ...content, diagnosticOnly: true } },
          { beforePublish: async () => assertCurrent(), shouldBroadcast: ports.isCurrent });
      });
    },
    recordStartupError(id, message, requestId, category) {
      assertCurrent();
      input.recordStartupError(id, message, requestId, category);
    },
    readAutoReviewHistory: id => input.readAutoReviewHistory(id),
    enqueueDurableWrite: writeBehind,
    redactToolInputForUntrustedBoundary,
    resolveImageUrl: resolveImage,
    materializeTaskImageText: (id, value) => delivery.materializeTaskImageText(id, value),
    getTaskDefaults: ports.taskDefaults ? createImTaskDefaultsReader({
      ...ports.taskDefaults, assertCurrent, holdGeneration: () => input.profileHoldGeneration(),
    }) : () => undefined,
    resolveLenientSessionRoute: (...args) => resolveLenientSessionRouteWithProviders(() => ports.listProviders(true), ...args),
    async resolveNewTaskDefaultModelRoute(agent, requiredProviderId) {
      return resolveNewTaskDefaultRoute({ providers: await ports.listProviders(true), agent, requiredProviderId });
    },
    listPluginEngineViews: () => ports.listPluginEngineViews(),
    listPluginEngineViewsForAdmission: ports.listPluginEngineViewsForAdmission ?? (async () => ports.listPluginEngineViews()),
    readRemoteProviderViews: unsupportedRemote,
    readRemotePluginEngines: unsupportedRemote,
    readRemoteProviderRoute: unsupportedRemote,
    resolveDeviceName: () => null,
    readGatewayKey: () => ports.readGatewayKey(),
    interruptedTurnsResume: () => readInterruptedTurnAutoResumeSettingsFrom(ports.profileDir).enabled,
    pendingHandoff: ports.pendingHandoff,
    translate: key => t(key),
    sessionCreated: id => ports.sessionCreated(id),
    sessionPatched: (sessionId, patch) => ports.publish({ type: 'session_changed', sessionId, patch }),
  }, { key: accountKey, onUnbind: () => bindingStore.resetRuntime() });
  const log = createLogger('host:telegram-runtime');
  let official: ReturnType<typeof createHostOfficialTelegramRuntime> | null = null;
  if (ports.official) {
    try {
      official = createHostOfficialTelegramRuntime({
        ...ports,
        ...ports.official,
        resolveCompanionTarget: feishuRoutes?.official,
        agents: maker.listAvailableAgents(),
        emitSessionCreated: ports.sessionCreated,
      });
    } catch (error) {
      log.warn('Official Telegram runtime initialization failed', { type: safeInitializationFailure(error) });
    }
  }
  const officialProjection = createOfficialConnectionProjection(official, ports.profileDir, assertCurrent, () => input.profileHoldGeneration());
  let closed = false;
  let officialPause: Promise<void> | null = null;
  let closing: Promise<void> | null = null;
  let closingGeneration: number | null = null;
  let feishu: ReturnType<typeof createHostFeishu> | null = null;
  let discord: ReturnType<typeof createHostDiscord> | null = null;
  function attachPersonal(orchestrator: ImOrchestrator) {
    return {
      async drain() {
        if (closingGeneration !== null) await waitForImAccountGenerationIdle(closingGeneration);
        await orchestrator.disposeAllSessions();
      },
      unregister() { orchestrator.unregister(); },
    };
  }
  const bindingWrites = createHostImBindingWrites({
    store: bindingStore, owner, isCurrent: ports.isCurrent,
    canWrite: input.canSettleTurnControls, assertWritable: ports.assertWritable,
    holdGeneration: input.profileHoldGeneration, warn: message => log.warn(message),
  });
  const chatSources: Array<() => void> = [];
  const releaseChatSources = () => { for (const release of chatSources.splice(0)) release(); };
  const stopIngress = () => {
    releaseChatSources();
    officialProjection.stop();
    bindingWrites.stop();
    if (boundary) {
      closingGeneration = boundary.release();
      boundary = undefined;
    }
    officialPause ??= official?.pause().catch(() => log.warn('Official Telegram could not drain')) ?? null;
  };
  try {
    const makeMedia = (check: () => void, readOnly: boolean) => createImMediaCache({
      put: params => mediaCache.integrationCachePut({ ...params, assertStillValid: check }, owner.client.drizzle),
      get: async key => { check(); return mediaCache.integrationCacheGet(key, owner.client.drizzle, check, { readOnly }); },
      pin: hash => { check(); return pinBlob(hash, owner.client.drizzle); },
      resolveImage: url => { check(); return resolveImage(url); },
    });
    const imMedia = makeMedia(assertCurrent, false);
    const imFiles = regionalInboundFiles(assertCurrent);
    const telegram = createHostTelegram({
      ...ports,
      onStatusInvalidated: ports.onStatusInvalidated && (() => ports.onStatusInvalidated?.('telegram')),
      behavior: readTelegramBehavior,
      onDisconnect: () => { clearPersonalChannelChoice('telegram'); },
      resolveImageUrl: resolveImage,
      media: imMedia,
      files: imFiles,
      attach(transport) {
        const orchestrator = wireTelegramOrchestrator(transport, TELEGRAM_ORCHESTRATOR_CONFIG, {
          ambientReplyJudge: judge,
          supportsChannelTools: true,
          historyMediaToolsAvailable: true,
        });
        return {
          async drain() {
            if (closingGeneration !== null) await waitForImAccountGenerationIdle(closingGeneration);
            await orchestrator.disposeAllSessions();
          },
          unregister() { orchestrator.unregister(); unbind(); unbindCardInput(); },
        };
      },
    });
    try {
      feishu = createHostFeishu({
        ...ports,
        onStatusInvalidated: ports.onStatusInvalidated && (() => ports.onStatusInvalidated?.('feishu')),
        createIm: ports.createFeishuIm,
        media: imMedia,
        files: imFiles,
        onDisconnect: () => clearPersonalChannelChoice('feishu', ports.ownerRoot),
        attach(transport) {
          const orchestrator = wireFeishuOrchestrator(transport, FEISHU_ORCHESTRATOR_CONFIG, {
            adapterPorts: {
              ensureWorkingDir(appId) {
                if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(appId) || appId === '.' || appId === '..') {
                  throwIpcError('INVALID_PARAMS', 'Invalid Feishu app id');
                }
                const dir = feishuWorkingDirectory(ports.ownerRoot, appId);
                fs.mkdirSync(dir, { recursive: true });
                return dir;
              },
              text: (key, vars) => imText(`imBot.text.feishu.${key}`, vars),
              ui: createFeishuUiText(
                (key, vars) => imText(`imBot.text.feishu.${key}`, vars),
                key => t(key),
              ),
              log: { warn: () => log.warn('Feishu group context request failed') },
              contextFailureDetail: () => 'The platform request failed.',
              reportDeliveryFailure: (id, text) => writeBehind(id, 'im-delivery-unconfirmed', async () => {
                assertCurrent();
                await ports.createMessage(id, {
                  clientId: createId(), role: 'assistant', content: text,
                  agentMeta: { imDelivery: { state: 'unconfirmed', channel: 'feishu' } },
                }, { beforePublish: async () => assertCurrent(), shouldBroadcast: ports.isCurrent });
              }),
              historyMediaToolsAvailable: true,
              channelToolsHint: feishuToolsHint,
            },
            personalChannelRoot: ports.ownerRoot,
            companionBotId: () => readPersonalChannelChoice('feishu', ports.ownerRoot).companionBotId,
          });
          return attachPersonal(orchestrator);
        },
      });
    } catch (error) {
      log.warn('Feishu runtime initialization failed', { type: safeInitializationFailure(error) });
    }
    try {
      discord = createHostDiscord({
        ...ports,
        onStatusInvalidated: ports.onStatusInvalidated && (() => ports.onStatusInvalidated?.('discord')),
        makeRequest: ports.discordMakeRequest,
        media: imMedia,
        files: imFiles,
        resolveImageUrl: resolveImage,
        onDisconnect: () => clearPersonalChannelChoice('discord', ports.ownerRoot),
        attach: transport => attachPersonal(wireDiscordOrchestrator(transport, DISCORD_ORCHESTRATOR_CONFIG, {
          adapterPorts: {
            ensureWorkingDir(appId, userId) {
              assertCurrent();
              if (!/^\d{17,20}$/.test(appId)) throwIpcError('INVALID_PARAMS', 'Invalid Discord application id');
              const dir = path.join(ports.ownerRoot, 'im-working-dir', discordWorkingDirectoryLeaf(appId, userId));
              fs.mkdirSync(dir, { recursive: true });
              return dir;
            },
            ui: createDiscordUiText(imText).ui,
            log,
            supportsChannelTools: true,
            historyMediaToolsAvailable: false,
          },
          companionBotId: () => readPersonalChannelChoice('discord', ports.ownerRoot).companionBotId,
        })),
      });
    } catch (error) {
      log.warn('Discord runtime initialization failed', { type: safeInitializationFailure(error) });
    }
    const personalCurrent = () => {
      if (closed || !boundary || getCurrentDbClientSnapshot() !== owner) throwIpcError('PRECONDITION_FAILED', 'Personal IM runtime retired');
      assertCurrent();
    };
    const registerChatSources = () => {
      releaseChatSources();
      chatSources.push(registerHostImChatSource('telegram', telegram.chatSource(personalCurrent), personalCurrent));
      if (feishu) chatSources.push(registerHostImChatSource('feishu', feishu.chatSource(personalCurrent), personalCurrent));
      if (discord) chatSources.push(registerHostImChatSource('discord', discord.chatSource(personalCurrent), personalCurrent));
    };
    const bindingChanges = subscribeHostImBindingChanges({
      store: bindingStore, owner: getActiveDataOwnerPushStamp(), isCurrent: ports.isCurrent, publish: ports.publish,
      cleanup: (identity, previous) => getImOrchestrator(identity.channel)?.detachFromSession(previous),
    });
    return {
      source: telegram.source,
      captureRegionalResources(checkRound: () => void) {
        const original = boundary;
        const hold = input.profileHoldGeneration();
        const check = () => {
          if (!original || original !== boundary || closed || hold !== input.profileHoldGeneration() || getCurrentDbClientSnapshot() !== owner)
            throwIpcError('PRECONDITION_FAILED', 'Regional IM runtime retired');
          assertCurrent();
          checkRound();
        };
        check();
        const forOperation = (validate: () => void) => () => { check(); validate(); };
        const busy = (channel: 'telegram' | 'discord' | 'feishu') => () => {
          const orchestrator = getImOrchestrator(channel);
          if (!orchestrator) throwIpcError('PRECONDITION_FAILED', 'Personal IM is unavailable');
          return orchestrator.turnRunner.hasActiveWork();
        };
        const auth: ImAuthCheckDeps = {
          readXdGatewayApiKey: ports.readGatewayKey,
          hasCustomProviderKey,
          getAgentAuthState: agent => maker.getAgentAuthState(agent),
          listProviders: () => ports.listProviders(true),
          warn: message => log.warn(message),
        };
        return {
          media(validate: () => void) {
            const guard = forOperation(validate);
            guard();
            const cache = makeMedia(guard, true);
            const deliver = async <T extends { discard?: () => Promise<void> }>(pending: Promise<T>) => {
              const staged = await pending;
              try { guard(); return staged; }
              catch (error) { await staged.discard?.(); throw error; }
            };
            return {
              ...cache,
              cacheImage(params: Parameters<typeof cache.cacheImage>[0]) { guard(); return deliver(cache.cacheImage(params)); },
              cacheMedia(params: Parameters<NonNullable<typeof cache.cacheMedia>>[0]) { guard(); return deliver(cache.cacheMedia!(params)); },
              async getCachedImage(...args: Parameters<typeof cache.getCachedImage>) {
                guard();
                const result = await cache.getCachedImage(...args);
                guard();
                return result;
              },
              resolveMediaUrl(url: string) { guard(); return cache.resolveMediaUrl(url); },
            };
          },
          files(validate: () => void) { check(); return regionalInboundFiles(forOperation(validate)); },
          async reportDeliveryFailure(id: string, text: string, validate: () => void) {
            const guard = forOperation(validate);
            guard();
            await writeBehind(id, 'im-delivery-unconfirmed', async () => {
              guard();
              await ports.createMessage(id, { clientId: createId(), role: 'assistant', content: text,
                agentMeta: { imDelivery: { state: 'unconfirmed', channel: 'feishu' } } },
              { assertCommit: guard, shouldBroadcast: () => { guard(); return true; } });
            });
            guard();
          },
          telegramContextId: () => telegram.telegramContextId(check),
          authDeps: checkedMethods(auth, check),
          personal: {
            telegram: telegram.regionalPersonal(check, busy('telegram')),
            discord: discord?.regionalPersonal(check, busy('discord')),
            feishu: feishu?.regionalPersonal(check, busy('feishu')),
          },
          personalFeishuIm() { check(); return feishu?.personalFeishuIm(check) ?? null; },
          feishuRegistration(status: (payload: unknown) => void) {
            check();
            return feishu?.regionalRegistration(check, status) ?? null;
          },
        };
      },
      feishuNotifications: (check: () => void) => feishu?.notifications(() => { personalCurrent(); check(); }) ?? null,
      personalDiscordIm: (check: () => void) => discord?.personalDiscordIm(() => { personalCurrent(); check(); }) ?? null,
      captureOfficialConnection: officialProjection.connection,
      bindingWrites,
      hasFeishuConnection: () => ports.isCurrent() && (feishu?.isConnected() === true || official?.hasFeishuConnection() === true),
      feishuControl(input: Record<string, unknown>, scope?: ImControlScope) {
        if (typeof input.action === 'string' && input.action.startsWith('official-')) {
          if (!official) throwIpcError('PRECONDITION_FAILED', 'Official Feishu is unavailable');
          return official.feishuControl(input.action, input.action === 'official-connect' ? input.appId : input.bindingId);
        }
        if (!feishu) throwIpcError('PRECONDITION_FAILED', 'Feishu is unavailable');
        return feishu.control(input, scope);
      },
      async listAdoptable() {
        const [a, b, c] = await Promise.all([telegram.listAdoptable(), feishu?.listAdoptable(), discord?.listAdoptable()]);
        return { bots: [...a.bots, ...(b?.bots ?? []), ...(c?.bots ?? [])] };
      },
      discordControl(input: Record<string, unknown>, scope?: ImControlScope) {
        if (typeof input.action === 'string' && input.action.startsWith('official-')) {
          if (!official) throwIpcError('PRECONDITION_FAILED', 'Official Discord is unavailable');
          return official.discordControl(input.action, input.bindingId);
        }
        if (!discord) throwIpcError('PRECONDITION_FAILED', 'Discord is unavailable');
        return discord.control(input, scope);
      },
      discordRemote: () => discord,
      control(input: Record<string, unknown>, scope?: ImControlScope) {
        if (input.action === HOST_IM_LIST_BINDINGS) {
          if (!scope?.nativeClient) throwIpcError('PERMISSION_DENIED', 'A native client is required');
          if (!ports.isCurrent()) throwIpcError('NOT_FOUND', 'Account changed');
          return owner.client.drizzle.select().from(imBindings);
        }
        if (typeof input.action === 'string' && input.action.startsWith('official-')) {
          if (!official) throwIpcError('PRECONDITION_FAILED', 'Official Telegram is unavailable');
          return official.control(input.action, input.bindingId);
        }
        return telegram.control(input, scope);
      },
      officialInboxScope: () => official?.inboxScope() ?? null,
      officialFeishuSettings: () => official?.officialSettings() ?? null,
      officialStatus() {
        return ports.official?.isCurrent() ? official?.status() : undefined;
      },
      start() {
        if (closed) return Promise.resolve();
        return bindingWrites.start(() => {
          const current = getActiveDataOwnerPushStamp();
          if (closed || stamp.dataOwnerId !== ports.ownerId || current.dataOwnerId !== stamp.dataOwnerId ||
              current.ownerGeneration !== stamp.ownerGeneration) return bindingWrites.stop();
          try {
            boundary = holdImAccountBoundary(ports.profileDir, stamp);
            telegram.start();
            feishu?.start();
            discord?.start();
            officialPause = null;
            official?.start();
            officialProjection.start();
            registerChatSources();
            bindingChanges.refresh();
            ports.onIngressReady?.();
          } catch (error) {
            stopIngress();
            throw error;
          }
        });
      },
      stopIngress,
      isIngressOpen: () => Boolean(boundary),
      async pause() {
        if (closing) return closing;
        stopIngress();
        const pendingOfficialPause = officialPause;
        const generation = closingGeneration;
        await Promise.all([telegram.pause(), feishu?.pause(), discord?.pause(), pendingOfficialPause]);
        if (closingGeneration === generation) closingGeneration = null;
      },
      close() {
        closed = true;
        stopIngress();
        bindingChanges.close();
        return (closing ??= (async () => {
          const pendingOfficialPause = officialPause;
          await pendingOfficialPause;
          try { await official?.close(); }
          finally { await Promise.all([telegram.close(), feishu?.close(), discord?.close()]); }
        })());
      },
    };
  } catch (error) {
    try { await official?.close(); } catch { log.warn('Official Telegram could not close'); }
    unbind(); unbindCardInput();
    throw error;
  }
}
