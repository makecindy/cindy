import { eq } from 'drizzle-orm';
import type { AgentKind, Effort } from '@cindy/maker-core';
import type { ProviderView } from '@cindy/model-providers';
import type { OrcaRemoteWorkerModelsRequest } from '@cindy/device-link';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { botDmThreadAuthoritySql, type BotDmThreadAuthority } from '../../../desktop/src/main/localDb/botDmThreadAuthorityCore.js';
import { getDbClient, getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { botProfiles, botSessionLinks, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { isBotVisibleRemotely } from '../../../desktop/src/main/localDb/ipc/botRemoteVisibility.js';
import { openSession } from '../../../desktop/src/main/localDb/sessionOpening.js';
import { deleteUnsentSessionRow } from '../../../desktop/src/main/localDb/provisionalSessions.js';
import { listProjects, resolveSessionProject } from '../../../desktop/src/main/mcp-integrations/projectManagementCore.js';
import { getSelectedNewMakerRoute } from '../../../desktop/src/main/maker-host/newMakerDefaultsCache.js';
import { validateHandoffWorkingDir } from '../../../desktop/src/main/maker-ipc/handoffWorkingDir.js';
import { prepareHandoffWorktree, resolveHandoffBaseRepo } from '../../../desktop/src/main/maker-ipc/handoffWorktree.js';
import type { HandoffProvisioningService } from '../../../desktop/src/main/worktree/handoffProvisioning.js';
import { createRemoteSessionOpener } from '../../../desktop/src/main/maker-ipc/remoteSessionCreation.js';
import type { RemoteSessionCreation } from '../../../desktop/src/shared/remoteSessionCreation.js';
import type { SessionHandoffHostDiagnosticsDeps, SessionHandoffSendParams, SessionHandoffSendResult } from '../../../desktop/src/main/maker-ipc/sessionHandoffCore.js';
import type { createHostSessionControl } from './session-control.js';
import { resolveSessionExecutionSelection } from '../../../desktop/src/main/maker-ipc/sessionExecutionSelection.js';
import { resolveSendToSessionPluginEngineConfig } from '../../../desktop/src/main/maker-ipc/sendToSessionExecutionConfig.js';
import { admitPluginEngineSwitchTarget } from '../../../desktop/src/main/maker-ipc/pluginEngineSessionAdmission.js';
import { readModelDisableOverrides } from '../../../desktop/src/main/maker-host/model-disable-store.js';
import { buildAiModelGroupDiscovery } from '../../../desktop/src/main/model-groups/aiDiscovery.js';
import type { ModelGroupSessionStart } from '../../../desktop/src/main/model-groups/sessionStart.js';
import { getModelGroupStartBridge } from '../../../desktop/src/main/model-groups/startBridge.js';
import { readModelGroupsConfig } from '../../../desktop/src/main/model-groups/store.js';
import { readHostModelVisibility } from '../ipc-bindings/model-visibility.js';
import { visibleDiscoveryProviders, buildLocalProviderRoutingContext, deviceAvailableModelCatalog } from '../../../desktop/src/main/maker-ipc/orcaProviderRoutingContext.js';
import { listPluginEngineViews, pluginEngineDescriptors } from '../../../desktop/src/main/maker-ipc/pluginEnginesIpc.js';
import { withSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { withSessionPermissionChange } from '../../../desktop/src/main/maker-ipc/sessionPermissionChange.js';
import { getForSession, listAll, revParseCommit } from '../../../desktop/src/main/worktree/WorktreeManager.js';
import { hostHandoffSourceResolvers } from './handoff-source-resolvers.js';
import {
  copyLocalTaskActionDeliveryBaseline,
  isTaskActionRevoked,
  type TaskActionDeliveryGuard,
} from '../../../desktop/src/main/maker-ipc/taskActionAuthorization.js';
import { uiText } from '../../../desktop/src/main/uiText.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { getHostNewMakerDefaultsByVendor } from './remote-draft-preferences.js';
import { assertHostTaskExecutionSupported } from './send-preflight.js';
import { holdError } from './profile-hold.js';
import type { createInputQueue } from './input-queue.mjs';
import type { HostWorktreeLifecycle } from './worktree-lifecycle.js';

const FIRST_GROUP_TASK_DELIVERY_TIMEOUT_MS = 60_000;

export function createHostSessionHandoff(ports: {
  assertNewWork?(): void;
  input: ReturnType<typeof createInputQueue>;
  worktree: HostWorktreeLifecycle;
  provisioning?: HandoffProvisioningService;
  modelGroupStart?: Pick<ModelGroupSessionStart, 'prepare' | 'attach'>;
  readProviders(): Promise<ProviderView[]>;
  agents(): readonly AgentKind[];
  hasCindyAiApiKey(): boolean;
  isSelfDeviceId(id: string): boolean;
  captureCompanionDelivery?(botId: string): Promise<(() => void) | null>;
  assertProviderExecutionSupported(id: string, providerId?: string | null): void;
  broadcastCreated(id: string): void;
  sessionControl?: ReturnType<typeof createHostSessionControl>;
  hostDiagnostics?: SessionHandoffHostDiagnosticsDeps;
}) {
  function captureOwner(write = false) {
    const owner = getCurrentDbClientSnapshot();
    const ownerScope = activeOwnerScopeKey();
    const generation = ports.input.profileHoldGeneration();
    return () => {
      if (!owner || getCurrentDbClientSnapshot() !== owner || activeOwnerScopeKey() !== ownerScope || isAppSessionBoundaryPending())
        throwIpcError('PRECONDITION_FAILED', 'The Host account is not ready');
      if (write) {
        const held = ports.input.profileHoldReason();
        if (held) throw holdError(held);
        if (generation !== ports.input.profileHoldGeneration())
          throwIpcError('PRECONDITION_FAILED', 'Host profile ownership changed');
      }
    };
  }

  async function capturePrivateTopicDelivery(sender: string, target: string) {
    const assertOwner = captureOwner(true);
    const client = getCurrentDbClientSnapshot()?.client;
    if (!client || sender === target) return null;
    const read = async () => {
      assertOwner();
      const [source, topic] = await Promise.all([
        client.queryOne<BotDmThreadAuthority>(botDmThreadAuthoritySql, [sender]),
        client.queryOne<BotDmThreadAuthority>(botDmThreadAuthoritySql, [target]),
      ]);
      assertOwner();
      return source && topic && target !== topic.rootSessionId && source.botId === topic.botId &&
        source.rootSessionId === topic.rootSessionId && source.clearedAt === topic.clearedAt ? source : null;
    };
    const authority = await read();
    if (!authority) return null;
    return {
      botId: authority.botId,
      targetId: target,
      async assertCurrent() {
        const current = await read();
        if (!current || current.botId !== authority.botId || current.rootSessionId !== authority.rootSessionId ||
            current.clearedAt !== authority.clearedAt)
          throwIpcError('PRECONDITION_FAILED', 'Private topic authority changed before delivery');
      },
    };
  }

  type PrivateTopicDelivery = NonNullable<Awaited<ReturnType<typeof capturePrivateTopicDelivery>>>;

  async function readSendTarget(id: string) {
    const [target] = await getDbClient().drizzle.select({
      row: sessions,
      buddyStatus: botProfiles.status,
      buddyHiddenAt: botProfiles.hiddenAt,
      buddyRole: botSessionLinks.role,
      buddyId: botSessionLinks.botId,
      buddyArchivedAt: botSessionLinks.archivedAt,
    }).from(sessions)
      .leftJoin(botSessionLinks, eq(botSessionLinks.sessionId, sessions.id))
      .leftJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
      .where(eq(sessions.id, id)).limit(1);
    return target;
  }

  const deliverableBuddyId = (target: Awaited<ReturnType<typeof readSendTarget>>, privateTopic?: PrivateTopicDelivery) =>
    target && target.row.source === 'bot' && target.row.status === 'active' && target.row.hiddenAt == null &&
      (privateTopic ? target.buddyRole === 'thread' && target.buddyId === privateTopic.botId : target.buddyRole === 'canonical') &&
      target.buddyArchivedAt == null && target.buddyStatus === 'active' &&
      isBotVisibleRemotely({ status: target.buddyStatus, hiddenAt: target.buddyHiddenAt })
      ? target.buddyId : null;

  async function validateSendTarget(id: string, assertOwner: () => void, companion:
    { id: string; assertCurrent: () => void } | null, privateTopic?: PrivateTopicDelivery): Promise<SessionHandoffSendResult> {
    assertOwner();
    const target = await readSendTarget(id);
    assertOwner();
    const notFound = { ok: false as const, errorCode: 'NOT_FOUND', message: 'Session does not exist' };
    if (!target || target.row.hiddenAt != null) return notFound;
    const { row, buddyStatus, buddyHiddenAt, buddyRole, buddyId } = target;
    await privateTopic?.assertCurrent();
    const canDeliver = !!companion && deliverableBuddyId(target, privateTopic) === companion.id;
    if (row.source === 'bot' || buddyRole != null) {
      if (buddyRole === 'group' || !buddyStatus ||
          !isBotVisibleRemotely({ status: buddyStatus, hiddenAt: buddyHiddenAt })) return notFound;
      if (!canDeliver) {
        return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY',
          message: uiText('bots.groupChat.errors.lifecycleUnavailable', 'The current server or computer does not support this action yet.') };
      }
      companion.assertCurrent();
    }
    if (row.status === 'archived' || row.status === 'deleted')
      return { ok: false, errorCode: row.status === 'archived' ? 'ARCHIVED' : 'DELETED', message: 'Session is no longer active' };
    const agentKind = row.agentKind === 'cc' ? 'claude-code' : row.agentKind;
    if (agentKind !== 'claude-code' && agentKind !== 'codex' && agentKind !== 'pi' && agentKind !== 'acp')
      return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'The target engine is not supported on this Host' };
    try {
      assertHostTaskExecutionSupported({ ...row, botId: buddyId }, false, canDeliver);
      ports.assertProviderExecutionSupported(id, row.providerId);
    } catch (error) {
      if (!isIpcError(error) && !(error instanceof Error && error.message.startsWith('[UNSUPPORTED_CAPABILITY]'))) throw error;
      return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: (error as Error).message };
    }
    ports.provisioning?.enforceLockIfBlocked(id);
    return { ok: true, agentKind, wakeKind: 'queued', targetTitle: row.title,
      targetLastUserSendAt: row.userSendAt == null ? null : new Date(row.userSendAt).toISOString() };
  }

  async function send(params: SessionHandoffSendParams, onFirstGroupInputAccepted?: () => void, privateTopic?: PrivateTopicDelivery): Promise<SessionHandoffSendResult> {
    const { targetSessionId: id, clientId, message, taskActionDeliveryGuard: guard } = params;
    const assertOwner = captureOwner(true);
    if (!clientId || !guard || (privateTopic && privateTopic.targetId !== id))
      return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'Task action authorization is required.' };
    let queueAcceptanceStarted = false;
    try {
      assertOwner();
      await withSessionPermissionChange(id, async () => undefined);
      let companion: { id: string; assertCurrent: () => void } | null = null;
      if (ports.captureCompanionDelivery) {
        const buddyId = deliverableBuddyId(await readSendTarget(id), privateTopic);
        assertOwner();
        if (buddyId) {
          let assertCurrent: (() => void) | null;
          try {
            assertCurrent = await ports.captureCompanionDelivery(buddyId);
          } catch {
            throwIpcError('PRECONDITION_FAILED', 'Companion home could not be verified before delivery');
          }
          assertOwner();
          if (assertCurrent) companion = { id: buddyId, assertCurrent };
        }
      }
      const deliveryGuard: TaskActionDeliveryGuard = Object.assign(async () => {
        assertOwner();
        await guard();
        await privateTopic?.assertCurrent();
        assertOwner();
        companion?.assertCurrent();
      }, { onSettled: guard.onSettled, onRecordedDispatchRejected: guard.onRecordedDispatchRejected });
      if (companion === null) copyLocalTaskActionDeliveryBaseline(deliveryGuard, guard);
      const result = await ports.input.enqueue(id, { clientId, text: message }, {
        ...params,
        onFirstGroupInputAccepted,
        companion: companion !== null,
        ...(privateTopic ? { privateTopic: true } : {}),
        validateTarget: () => validateSendTarget(id, assertOwner, companion, privateTopic),
        taskActionDeliveryGuard: deliveryGuard,
        onQueueAcceptanceStarted: () => { queueAcceptanceStarted = true; },
      });
      return result.ok && !result.queuedMessageId ? { ...result, queuedMessageId: clientId } : result;
    } catch (error) {
      if (queueAcceptanceStarted) throw error;
      if (isTaskActionRevoked(error))
        return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'Task action authorization expired; no message was sent.' };
      if ((isIpcError(error) && error.code === 'PRECONDITION_FAILED') ||
          (error instanceof Error && error.message === 'input cancelled before acceptance')) {
        return { ok: false, errorCode: 'HOST_NOT_READY',
          message: uiText('ipcError.PRECONDITION_FAILED', 'This action isn’t available in the current state.') };
      }
      throw error;
    }
  }

  async function sendFirstGroupTaskInput(
    params: SessionHandoffSendParams,
    onAccepted: () => void,
  ): Promise<SessionHandoffSendResult> {
    const guard = params.taskActionDeliveryGuard;
    if (!params.clientId || !guard) return send(params);
    let accepted = false;
    const settled = Promise.withResolvers<'settled' | 'recorded-not-dispatched' | 'timed-out'>();
    const result = await send({
      ...params,
      taskActionDeliveryGuard: Object.assign(() => guard(), {
        async onSettled() {
          try { await guard.onSettled?.(); }
          finally { settled.resolve('settled'); }
        },
        onRecordedDispatchRejected() { settled.resolve('recorded-not-dispatched'); },
      }),
    }, () => {
      accepted = true;
      onAccepted();
    });
    if (!result.ok) return result;
    const timeout = setTimeout(() => settled.resolve('timed-out'), FIRST_GROUP_TASK_DELIVERY_TIMEOUT_MS);
    timeout.unref();
    try {
      const outcome = await settled.promise;
      if (outcome === 'timed-out') {
        return { ok: false, errorCode: 'DELIVERY_UNKNOWN',
          message: 'Delivery could not be confirmed. Check the target history and queue before trying again.' };
      }
      if (outcome === 'recorded-not-dispatched') {
        return { ok: false, errorCode: 'CREATED_NOT_DELIVERED',
          message: 'The task was created and its first input was recorded, but the model did not receive it. Check the existing task before retrying.' };
      }
      return accepted ? result : { ok: false, errorCode: 'CREATED_NOT_DELIVERED',
        message: 'The task was created, but its first input was discarded before it was recorded.' };
    } finally {
      clearTimeout(timeout);
    }
  }

  const localProviders = new WeakMap<RemoteSessionCreation, string>();
  const create = createRemoteSessionOpener({
    openSession,
    captureOwner: () => captureOwner(true),
    withSessionLock: withSendToSessionLock,
    sessionExists: async id => Boolean((await getDbClient().drizzle.select({ id: sessions.id })
      .from(sessions).where(eq(sessions.id, id)).limit(1))[0]),
    resolveProject: resolveSessionProject,
    validateDirectory: validateHandoffWorkingDir,
    ...(ports.modelGroupStart ? { modelGroupStart: ports.modelGroupStart, localOnlyModelGroup: true } : {}),
    resolveExecution: async input => {
      if (input.agentDeviceId && !ports.isSelfDeviceId(input.agentDeviceId))
        throw Object.assign(new Error('This Host runs tasks locally'), { code: 'PROVIDER_ROUTE_UNAVAILABLE' });
      const assertOwner = captureOwner(true);
      if (input.agentKind === 'acp') {
        assertOwner();
        const engines = listPluginEngineViews();
        const resolved = resolveSendToSessionPluginEngineConfig({
          source: { agentKind: 'acp', model: '', permissionMode: input.permissionMode },
          overrides: {
            agentKind: 'acp',
            providerId: input.providerId,
            model: input.model,
            effort: input.effort,
            fastMode: input.fast,
          },
          engines,
          agentDeviceId: null,
          locationChanged: false,
        });
        if (!resolved.ok) throw Object.assign(new Error(resolved.message), { code: resolved.errorCode });
        const admitted = admitPluginEngineSwitchTarget(
          {
            model: resolved.config.model,
            providerId: resolved.config.providerId ?? '',
            effort: resolved.config.effort,
            permissionMode: resolved.config.permissionMode,
          },
          engines,
          readModelDisableOverrides(),
        );
        return {
          agentKind: 'acp',
          model: admitted.model,
          providerId: resolved.config.providerId ?? null,
          effort: (admitted.effort || null) as Effort | null,
          fastMode: false,
          agentDeviceId: null,
          ...(admitted.permissionMode ? { permissionMode: admitted.permissionMode } : {}),
        };
      }
      if (input.providerId !== undefined)
        throw Object.assign(new Error('provider_id 仅用于插件引擎(agent_kind="acp")的远程新建。'), { code: 'INVALID_ARGS' });
      await getHostNewMakerDefaultsByVendor();
      const route = getSelectedNewMakerRoute(activeOwnerScopeKey());
      const source = route ? {
        agentKind: route.harness === 'claude' ? 'claude-code' as const : route.harness,
        model: route.model, providerId: route.providerId,
        effort: (route.effort || undefined) as Effort | undefined, fastMode: route.fastMode,
      } : undefined;
      const agent = input.agentKind ?? source?.agentKind;
      const views = await ports.readProviders();
      assertOwner();
      const localProvider = localProviders.get(input);
      const execution = resolveSessionExecutionSelection({
        selection: { ...input, fastMode: input.fast, ...(localProvider ? { providerId: localProvider } : {}) },
        source,
        availableAgents: ports.agents(),
        availableModels: agent ? views.flatMap(provider => provider.models[agent] ?? []) : [],
        providerRouting: buildLocalProviderRoutingContext(views),
        hasCindyAiApiKey: ports.hasCindyAiApiKey(),
      });
      ports.assertProviderExecutionSupported('', execution.providerId);
      return execution;
    },
    prepareWorktree: async (id, directory, baseRef, signal) => {
      const assertOwner = captureOwner(true);
      const prepared = await prepareHandoffWorktree({
        getForSession, listAll, detectCwd: ports.worktree.detect, listBranches: ports.worktree.listBranches,
        suggestName: ports.worktree.suggestName, createId: () => id, ...hostHandoffSourceResolvers, resolveCommit: revParseCommit,
        createWorktree: (request, opts) => ports.worktree.createWorktree(request, {
          awaitFullCheckout: true,
          assertWriteAllowed: assertOwner,
          ...(opts?.signal ? { signal: opts.signal } : {}),
        }),
      }, undefined, directory, baseRef || signal
        ? { ...(baseRef ? { sourceRef: baseRef } : {}), ...(signal ? { signal } : {}) }
        : undefined);
      return prepared.ok
        ? { ok: true, path: prepared.meta.path, baseRef: prepared.meta.sourceBranch,
          ...(prepared.staleBaseReason ? { staleBaseReason: prepared.staleBaseReason } : {}) }
        : { ok: false, errorCode: 'WORKTREE_UNAVAILABLE', message: prepared.message };
    },
    discardWorktree: (id, path, assertOwner) => ports.worktree.discardPrecreatedWorktree(id, path, {
      canRemove: async () => { assertOwner(); return true; },
    }),
    ...(ports.provisioning ? {
      preflightWorktree: async (directory: string) => {
        const res = await resolveHandoffBaseRepo(
          { getForSession, listAll, detectCwd: ports.worktree.detect },
          undefined,
          directory,
        );
        return res.baseRepo !== null
          ? { ok: true as const, baseRepo: res.baseRepo }
          : { ok: false as const, errorCode: 'WORKTREE_UNAVAILABLE', message: res.message };
      },
      beginAsyncWorktree: async ({ sessionId, baseRepo, workingDir, sourceRef, signal }: {
        sessionId: string;
        baseRepo: string;
        workingDir: string;
        sourceRef?: string;
        signal?: AbortSignal;
      }) => {
        const outcome = await ports.provisioning!.beginProvisioning({
          sessionId,
          baseRepo,
          workingDir,
          ...(sourceRef ? { sourceRef } : {}),
          ...(signal ? { callerSignal: signal } : {}),
        });
        if (outcome.state === 'ready') return { state: 'ready' as const, path: outcome.meta.path, baseRef: outcome.meta.sourceBranch, staleBaseReason: outcome.staleBaseReason };
        if (outcome.state === 'failed') return { state: 'failed' as const, message: outcome.message, ...(outcome.cancelled ? { cancelled: true as const } : {}) };
        return { state: 'provisioning' as const };
      },
      rollbackUnsentSession: async (id: string) => Boolean(await deleteUnsentSessionRow(id)),
    } : {}),
    openSessionCommit: async (row, assertCurrent) => {
      const db = getDbClient();
      assertCurrent();
      ports.assertNewWork?.();
      await db.drizzle.insert(sessions).values(row).run();
    },
    broadcastCreated: ports.broadcastCreated,
  });
  return {
    send: (params: SessionHandoffSendParams) => send(params),
    sendFirstGroupTaskInput, create, listProjects,
    supportsPluginEngineCreate: true as const,
    createOnLocalProvider(
      id: string,
      input: RemoteSessionCreation,
      providerId: string,
      guard: TaskActionDeliveryGuard,
      options?: Parameters<typeof create>[3],
    ) {
      localProviders.set(input, providerId);
      return create(id, input, guard, options);
    },
    capturePrivateTopicDelivery,
    sendPrivateTopic: (params: SessionHandoffSendParams, proof: PrivateTopicDelivery) => send(params, undefined, proof),
    ...(ports.sessionControl ? { sessionControl: ports.sessionControl } : {}),
    ...(ports.modelGroupStart ? { supportsModelGroupCreate: true as const } : {}),
    ...(ports.hostDiagnostics ? { hostDiagnostics: ports.hostDiagnostics } : {}),
    ...(ports.provisioning ? { supportsAsyncWorktreeCreate: true as const } : {}),
    async readModels(request: OrcaRemoteWorkerModelsRequest) {
      const assertOwner = captureOwner();
      assertOwner();
      if (request.agentDeviceId)
        throwIpcError('UNSUPPORTED_CAPABILITY', 'This Host runs tasks locally');
      const views = await ports.readProviders();
      assertOwner();
      const available = ports.agents();
      const pluginEngineViews = listPluginEngineViews();
      const allPluginEngines = pluginEngineDescriptors(pluginEngineViews);
      if (!request.snapshotOnly) await getModelGroupStartBridge()?.refresh?.().catch(() => undefined);
      const routeDiscovery = buildAiModelGroupDiscovery(readModelGroupsConfig(), {
        providers: views,
        pluginEngines: pluginEngineViews,
      });
      const routesPayload = {
        ...(routeDiscovery.customRoutes.length > 0 ? { customRoutes: routeDiscovery.customRoutes } : {}),
        ...(routeDiscovery.mergedProviderRoutes.length > 0 ? { mergedProviderRoutes: routeDiscovery.mergedProviderRoutes } : {}),
      };
      if (request.agent === 'acp') {
        return { agentDeviceId: null, pluginEngines: allPluginEngines, ...routesPayload };
      }
      const pluginEngines = !request.agent ? allPluginEngines : [];
      return { agentDeviceId: null, ...deviceAvailableModelCatalog(visibleDiscoveryProviders(views, readHostModelVisibility), available, request.agent),
        ...(pluginEngines.length ? { pluginEngines } : {}),
        ...routesPayload };
    },
  };
}
