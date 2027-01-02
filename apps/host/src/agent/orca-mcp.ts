import type { AgentKind, Effort, Maker } from '@cindy/maker-core';
import { createWorkerBatchStore, type OrcaMcpDeps } from '@cindy/mcps';
import type { ProviderView } from '@cindy/model-providers';
import { and, desc, eq, isNull } from 'drizzle-orm';

import { modelGroupCandidateKey } from '../../../desktop/src/shared/modelGroups.js';
import { getCurrentDbClientSnapshot, getDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { getMessagesForHistory } from '../../../desktop/src/main/localDb/chatHistoryReader.js';
import { visibleMessageTextForConversationSearch } from '../../../desktop/src/main/localDb/conversationSearch.pure.js';
import { messages, orcaTeams } from '../../../desktop/src/main/localDb/schema.js';
import * as store from '../../../desktop/src/main/localDb/orcaTeamStore.js';
import { getSessionRowSnapshotStrict } from '../../../desktop/src/main/localDb/sessionDispatchSnapshot.js';
import { createMakerLogger } from '../../../desktop/src/main/maker-host/logger-adapter.js';
import {
  createOrcaWorkerBridgeMcpProvider, createOrcaTeamStoreAdapter,
} from '../../../desktop/src/main/maker-host/orcaTeamStoreAdapter.js';
import { getForSession as readManagedWorktree, listAll as listManagedWorktrees } from '../../../desktop/src/main/worktree/WorktreeManager.js';
import { getWorkerOwnedWorktree } from '../../../desktop/src/main/maker-ipc/orcaWorkerWorktreeCore.js';
import {
  getOrcaWorkerDiagnosticStatusReadOnly, getOrcaWorkspaceInfoReadOnly, readOrcaWorkerOutputReadOnly, withRemoteWorkerDiagnostics,
  type OrcaDiagnosticsDeps,
} from '../../../desktop/src/main/maker-ipc/orcaDiagnostics.js';
import { readLatestWorkerTurnError } from '../../../desktop/src/main/maker-ipc/orcaTurnErrorQuery.js';
import { readHostModelVisibility } from '../ipc-bindings/model-visibility.js';
import { dialogueWorkspaceRoots } from '../../../desktop/src/main/localDb/dialogueWorkspace.js';
import { admitOrcaSavedTeamsTask, createOrcaSavedTeamsToolPort, createSavedTeamWorkerPlacementReader } from '../../../desktop/src/main/maker-ipc/orcaSavedTeamsTools.js';
import type { OrcaSavedTeamsService } from '../../../desktop/src/main/maker-ipc/orcaSavedTeamsCore.js';
import { readOrcaReportRecord } from '../../../desktop/src/main/maker-ipc/orcaReportRecord.js';
import { visibleDiscoveryProviders, buildLocalProviderRoutingContext, localAvailableModels } from '../../../desktop/src/main/maker-ipc/orcaProviderRoutingContext.js';
import { listPluginEngineViews, listPluginEngineViewsForAdmission, pluginEngineDescriptors } from '../../../desktop/src/main/maker-ipc/pluginEnginesIpc.js';
import { markKnownOrcaWorkerSession } from '../../../desktop/src/main/maker-ipc/orcaManualInterrupt.js';
import { getSessionRuntimeControlSnapshot } from '../../../desktop/src/main/maker-ipc/sessionRuntimeControl.js';
import { isLocalWorkerAcpExit, LOCAL_WORKER_ACP_EXIT_REQUIRED, workerModelGroupRouteAxes } from '../../../desktop/src/main/maker-ipc/sessionRuntimeHarnessSelection.js';
import { buildAiModelGroupDiscovery, localPluginModelTargets } from '../../../desktop/src/main/model-groups/aiDiscovery.js';
import { bindModelGroupSession } from '../../../desktop/src/main/model-groups/sessionBindings.js';
import { getModelGroupStartBridge } from '../../../desktop/src/main/model-groups/startBridge.js';
import { readModelGroupsConfig, readModelGroupsConfigForSelected } from '../../../desktop/src/main/model-groups/store.js';
import type { OrcaWorkerApprovalContext } from '../../../desktop/src/main/maker-ipc/orcaWorkerApprovalContext.js';
import type { createHostGroupToolAuthority } from './group-execution-local.js';
import type { HostOrca } from './orca.js';
import type { createHostRuntimeSelection } from './runtime-selection.js';
import { assertHostProductTaskSupported } from './send-preflight.js';

type HostSavedTeamsGroupTools = Pick<ReturnType<typeof createHostGroupToolAuthority>, 'readOwnerSource' | 'authorizeOwnerAction'>;

interface HostSavedTeamsAccountInput {
  isCurrent(): boolean;
  captureGroupAccess(): Promise<Awaited<ReturnType<HostSavedTeamsGroupTools['authorizeOwnerAction']>> | null>;
}

export function captureHostSavedTeamsAccountInput(ports: {
  current(): boolean;
  input: {
    acceptedInputProvenance(id: string): { clientId: string } | null | undefined;
    activeGroupInput(id: string): string | undefined;
    canSettleTurnControls(): boolean;
    isActiveInputAccountScoped(id: string): boolean;
  };
  readSessionInstance(id: string): string | undefined;
  groupTools: HostSavedTeamsGroupTools;
}, id: string, instance: string): HostSavedTeamsAccountInput | undefined {
  const inputId = ports.input.acceptedInputProvenance(id)?.clientId;
  const groupInputId = ports.input.activeGroupInput(id);
  if (!inputId) return;
  return {
    isCurrent: () => ports.current() && ports.input.canSettleTurnControls() &&
      ports.input.acceptedInputProvenance(id)?.clientId === inputId &&
      ports.input.activeGroupInput(id) === groupInputId &&
      (!groupInputId || Boolean(ports.groupTools.readOwnerSource(id, groupInputId))) &&
      ports.input.isActiveInputAccountScoped(id) && ports.readSessionInstance(id) === instance,
    captureGroupAccess: () => groupInputId ? ports.groupTools.authorizeOwnerAction(id, groupInputId) : Promise.resolve(null),
  };
}

interface OrcaMcpPorts {
  orca: HostOrca;
  approval?: OrcaWorkerApprovalContext;
  savedTeams?: {
    service(): OrcaSavedTeamsService | undefined;
    captureAccountInput(id: string, instance: string): HostSavedTeamsAccountInput | undefined;
    confirmDelete(id: string, target: { id: string; name: string; revision: number }, signal?: AbortSignal): Promise<boolean>;
  };
  getMaker(): Maker;
  readProviderViews(snapshotOnly?: boolean): Promise<ProviderView[]>;
  readSessionActivity: NonNullable<OrcaDiagnosticsDeps['readSessionActivity']>;
  selection: Pick<ReturnType<typeof createHostRuntimeSelection>, 'setOrcaWorkerRuntime' | 'pendingSwitches'>;
  persistUserMessage(id: string, message: { clientId: string; content: string }): Promise<void>;
  wireSession: Parameters<typeof createOrcaWorkerBridgeMcpProvider>[0]['wireSession'];
  forwardRemoteWorkerTool?: Parameters<typeof createOrcaWorkerBridgeMcpProvider>[0]['forwardRemoteWorkerTool'];
}

const log = createMakerLogger('host-orca-mcp');

export function createHostOrcaMcp(ports: OrcaMcpPorts) {
  const { orca } = ports;
  const { team } = orca;
  const diagnostics = withRemoteWorkerDiagnostics({
    getWorkerWorktree: getWorkerOwnedWorktree,
    async readActiveTeam(id) {
      const [row] = await getDbClient().drizzle.select({ id: orcaTeams.id, leadSessionId: orcaTeams.leadSessionId, status: orcaTeams.status })
        .from(orcaTeams).where(and(eq(orcaTeams.leadSessionId, id), eq(orcaTeams.status, 'active'))).limit(1);
      return row ?? null;
    },
    listWorkersByLead: store.listWorkersByLead,
    getSessionStatus: id => ports.getMaker().getSession(id)?.getStatus() ?? 'not_running',
    readSessionActivity: id => ports.readSessionActivity(id),
    async getWorkerFlowStatus(id) {
      const snapshot = await orca.getSessionQueueSnapshot(id);
      return { isWorking: snapshot.isWorking, willQueue: snapshot.willQueue, queuedCount: snapshot.pendingQueue.length, queuePaused: snapshot.queuePaused };
    },
    async readLatestAssistantMessage(id) {
      const [row] = await getDbClient().drizzle.select({ content: messages.content }).from(messages)
        .where(and(eq(messages.sessionId, id), eq(messages.role, 'assistant'), isNull(messages.rewindAt)))
        .orderBy(desc(messages.createdAt), desc(messages.id)).limit(1);
      return visibleMessageTextForConversationSearch('assistant', row?.content ?? '');
    },
    readLatestTurnError: readLatestWorkerTurnError,
  }, orca.remoteWorkers.runtime);

  async function fromLead<T>(id: string, action: (check: () => void) => Promise<T>) {
    try {
      const check = orca.captureAuthority();
      await orca.admitLead(id, check);
      const result = await action(check);
      check();
      return result;
    } catch (error) {
      return { ok: false as const, errorCode: 'INTERNAL' as const,
        message: error instanceof Error ? error.message : 'Collaboration request failed' };
    }
  }
  async function listModels({ agent, executionDeviceId, agentDeviceId }: Parameters<OrcaMcpDeps['listAvailableModels']>[0], snapshotOnly: boolean) {
    orca.assertWorkerOptions({ executionDeviceId, agentDeviceId });
    if (executionDeviceId && executionDeviceId !== 'local' && executionDeviceId !== orca.selfDeviceId()) {
      const result = await orca.remoteWorkers.readModels(executionDeviceId, {
        ...(agent && agent !== 'acp' ? { agent } : {}), agentDeviceId: agentDeviceId ?? null,
      });
      if (agent === 'acp') return { ok: true as const,
        ...(result.agentDeviceId !== undefined ? { agentDeviceId: result.agentDeviceId } : {}),
        ...(result.locations ? { locations: result.locations } : {}),
        ...(result.pluginEngineCatalogUnavailable ? { pluginEngineCatalogUnavailable: true as const } : {}),
        pluginEngines: result.pluginEngines ?? [],
        ...(result.customRoutes?.length ? { customRoutes: result.customRoutes } : {}),
        ...(result.mergedProviderRoutes?.length ? { mergedProviderRoutes: result.mergedProviderRoutes } : {}),
        ...(result.modelGroups?.length ? { modelGroups: result.modelGroups } : {}) };
      return { ok: true as const, ...result };
    }
    const kinds: AgentKind[] = agent === 'acp' ? [] : agent ? [agent] : ['codex', 'claude-code', 'pi'];
    const wantPluginEngines = !agent || agent === 'acp';
    const views = await ports.readProviderViews(snapshotOnly);
    const context = buildLocalProviderRoutingContext(visibleDiscoveryProviders(views, readHostModelVisibility));
    if (!snapshotOnly) await getModelGroupStartBridge()?.refresh?.().catch(() => undefined);
    const modelGroupsConfig = readModelGroupsConfig();
    const pluginEngineViews = snapshotOnly
      ? listPluginEngineViews()
      : await listPluginEngineViewsForAdmission(
          wantPluginEngines ? { selection: 'all' } : { selection: localPluginModelTargets(modelGroupsConfig) },
        );
    const pluginEngines = pluginEngineDescriptors(pluginEngineViews);
    const routeDiscovery = buildAiModelGroupDiscovery(modelGroupsConfig, {
      providers: views,
      pluginEngines: pluginEngineViews,
    });
    return {
      ok: true as const, agentDeviceId: null,
      ...(wantPluginEngines ? { pluginEngines } : {}),
      ...(routeDiscovery.customRoutes.length > 0 ? { customRoutes: routeDiscovery.customRoutes } : {}),
      ...(routeDiscovery.mergedProviderRoutes.length > 0 ? { mergedProviderRoutes: routeDiscovery.mergedProviderRoutes } : {}),
      ...Object.fromEntries(kinds.map(kind => [kind === 'claude-code' ? 'claude_code' : kind,
        localAvailableModels(ports.getMaker().getCapabilities(kind).availableModels,
          context.availability[kind], context.resolveDefaultProviderIdForModel, kind)])),
    };
  }
  const savedTeams = ports.savedTeams;
  const deps: OrcaMcpDeps = {
    ...(savedTeams ? { savedTeams: createOrcaSavedTeamsToolPort({
      service: savedTeams.service,
      readActiveTeam: store.getActiveTeamByLead,
      readWorkers: store.listWorkersByLead,
      readWorkerPlacement: createSavedTeamWorkerPlacementReader({
        readSession: getSessionRowSnapshotStrict, readWorktree: readManagedWorktree,
        listWorktrees: listManagedWorktrees, dialogueRoots: dialogueWorkspaceRoots,
      }),
      confirmDelete: savedTeams.confirmDelete,
      async admit(context) {
        if (!context.sessionInstanceId) return;
        const id = context.sessionId;
        const input = savedTeams.captureAccountInput(id, context.sessionInstanceId);
        if (!input?.isCurrent()) return;
        return admitOrcaSavedTeamsTask({
          isAccountInputCurrent: input.isCurrent,
          captureGroupAccess: input.captureGroupAccess,
          assertOwner: orca.captureAuthority(),
          readTask: () => getSessionRowSnapshotStrict(id),
          assertTaskAllowed: async check => { await orca.admitLead(id, check); },
        });
      },
    }) } : {}),
    captureRosterReceipt: id => store.orcaTeamRosterNotes.captureReceipt(id),
    withInputAttempt: orca.withInputAttempt,
    getWorkerBatchStore: createWorkerBatchStore(getCurrentDbClientSnapshot),
    approveSavedTeamBatch: params => fromLead(params.leadSessionId, () => orca.approveSavedTeamBatch(params)),
    startTeam: ({ leadSessionId, workerPermissionMode, savedTeam }) => fromLead(leadSessionId, () => orca.startTeam(leadSessionId, workerPermissionMode, savedTeam)),
    createWorker: ({ savedTeam, ...params }) => fromLead(params.leadSessionId, async () => {
      if (!savedTeam) {
        orca.assertWorkerOptions(params);
        return orca.createWorker({ ...params, useCreationPrefs: true });
      }
      try {
        orca.assertWorkerOptions(params);
        return await orca.createWorkerFromSavedTeam(params, savedTeam);
      } catch (error) {
        const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
        const errorCode = code === 'UNSUPPORTED_CAPABILITY' || code === 'PERMISSION_DENIED' || code === 'DEVICE_LINK_ACCESS_REVOKED'
          ? code : 'INTERNAL' as const;
        return { ok: false as const, errorCode, message: error instanceof Error ? error.message : 'Collaboration request failed' };
      }
    }),
    listWorkers: ({ leadSessionId }) => fromLead(leadSessionId, async () => ({
      ok: true as const,
      workers: (await store.listWorkersByLead(leadSessionId)).map(w => ({
        workerId: w.id, sessionId: w.sessionId, role: w.role, agent: w.session.agentKind, model: w.session.model,
        effort: w.session.effort, label: w.label, status: w.status, focused: w.focused, idleSince: w.idleSince,
      })),
    })),
    switchFocus: ({ leadSessionId, workerIdOrLabel }) => fromLead(leadSessionId, () => orca.switchFocus(leadSessionId, workerIdOrLabel)),
    sendToWorker: ({ images, ...params }) => fromLead(params.callerLeadSessionId, () => team.sendToWorker({ ...params, imagePaths: images })),
    interruptWorker: params => fromLead(params.callerLeadSessionId, () => team.interruptWorker(params)),
    listWorkerQueuedMessages: params => fromLead(params.callerLeadSessionId, () => team.listWorkerQueuedMessages(params)),
    updateWorkerQueuedMessage: params => fromLead(params.callerLeadSessionId, () => team.updateWorkerQueuedMessage(params)),
    cancelWorkerQueuedMessage: params => fromLead(params.callerLeadSessionId, () => team.cancelWorkerQueuedMessage(params)),
    mergeWorkerQueuedMessages: params => fromLead(params.callerLeadSessionId, () => team.mergeWorkerQueuedMessages(params)),
    steerWorkerQueuedMessage: params => fromLead(params.callerLeadSessionId, () => team.steerWorkerQueuedMessage(params)),
    holdWorkerQueuedMessage: params => fromLead(params.callerLeadSessionId, () => team.holdWorkerQueuedMessage(params)),
    releaseOwnQueueHold: params => fromLead(params.callerLeadSessionId, () => team.releaseOwnQueueHold(params)),
    moveWorkerQueuedMessage: params => fromLead(params.callerLeadSessionId, () => team.moveWorkerQueuedMessage(params)),
    idleWorker: params => fromLead(params.callerLeadSessionId, async () => {
      const result = await team.idleWorker(params);
      if (result.ok) return { ...result, workerId: params.workerId };
      const errorCode = result.errorCode === 'WORKER_NOT_FOUND' || result.errorCode === 'ALREADY_IDLE' ? result.errorCode : 'INTERNAL';
      return { ...result, errorCode };
    }),
    archiveWorker: params => fromLead(params.callerLeadSessionId, async check => {
      const result = await team.archiveWorker({ ...params, assertCurrent: check, beforeArchive: async () => { check(); } });
      if (result.ok) return { ...result, workerId: params.workerId, resolvedWorkerId: result.workerId };
      return { ...result, errorCode: result.errorCode === 'WORKER_NOT_FOUND' ? 'WORKER_NOT_FOUND' as const : 'INTERNAL' as const };
    }),
    updateWorker: params => fromLead(params.callerLeadSessionId, () => team.updateWorker(params)),
    endTeam: ({ leadSessionId, retryOnly }) => retryOnly
      ? Promise.resolve({ ok: false, errorCode: 'NOT_ENABLED', message: '当前 session 未开启协同模式, 无需结束。' })
      : fromLead(leadSessionId, async () => {
        const result = await orca.endTeam(leadSessionId);
        orca.publishWorkerChanged(leadSessionId);
        return result;
      }),
    setWorkerRuntime: ({ callerLeadSessionId, workerId, expectedGeneration, patch }) =>
      fromLead(callerLeadSessionId, async check => {
        const found = await team.resolveWorkerSession({ callerLeadSessionId, workerId });
        if (!found.ok) return found;
        const requestedModelGroup = patch.modelGroup?.trim() || undefined;
        const generation = expectedGeneration ?? getSessionRuntimeControlSnapshot(found.sessionId).generation;
        const row = await getSessionRowSnapshotStrict(found.sessionId);
        if (!row) return { ok: false as const, errorCode: 'WORKER_NOT_FOUND' as const, message: 'Worker not found' };
        if (await orca.remoteWorkers.isRemoteWorker(found.sessionId))
          return { ok: false as const, errorCode: 'REMOTE_WORKER_NOT_SUPPORTED' as const,
            message: 'This Worker runs on another computer; change its model on that computer.' };
        await orca.assertOrcaTaskExecution(found.sessionId, row);
        if (row.agentKind === 'acp' && !isLocalWorkerAcpExit(patch, orca.selfDeviceId())) {
          return { ok: false as const, errorCode: 'UNSUPPORTED_CAPABILITY' as const, message: LOCAL_WORKER_ACP_EXIT_REQUIRED };
        }
        orca.assertWorkerOptions(patch);
        if (requestedModelGroup) {
          if (
            patch.harness !== undefined
            || patch.agentDeviceId !== undefined
            || patch.model !== undefined
            || patch.providerId !== undefined
          ) {
            return {
              ok: false as const,
              errorCode: 'INVALID_ARGS' as const,
              message: 'model_group cannot be combined with agent / model / provider_id / provider_device_id',
            };
          }
          const bridge = getModelGroupStartBridge();
          if (!bridge) {
            return {
              ok: false as const,
              errorCode: 'UNSUPPORTED_CAPABILITY' as const,
              message: 'Model groups are unavailable on this Host',
            };
          }
          await bridge.refresh?.();
          const resolved = await bridge.resolve({
            selection: { type: 'route', id: requestedModelGroup },
            location: { agentDeviceId: null },
            context: {
              ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
              ...(patch.fastMode ? { fastMode: patch.fastMode } : {}),
            },
          });
          if (resolved.outcome !== 'routed') {
            return {
              ok: false as const,
              errorCode: 'ROUTE_UNAVAILABLE' as const,
              message: `Model group "${requestedModelGroup}" has no available route right now.`,
            };
          }
          if (resolved.route.agentKind === 'acp') {
            return {
              ok: false as const,
              errorCode: 'UNSUPPORTED_CAPABILITY' as const,
              message: 'Plugin engine candidates in a model group cannot be applied via set_worker_runtime.',
            };
          }
          const resolvedHarness: AgentKind = resolved.route.agentKind === 'cc' ? 'claude-code' : resolved.route.agentKind;
          const currentHarness: AgentKind | null = row.agentKind === 'cc' ? 'claude-code' : row.agentKind === 'codex' || row.agentKind === 'pi' ? row.agentKind : null;
          check();
          const result = await ports.selection.setOrcaWorkerRuntime({
            targetSessionId: found.sessionId,
            expectedGeneration: generation,
            beforeMutation: async () => { check(); },
            preserveModelGroupBinding: true,
            builtinSourceOnly: true,
            patch: {
              ...workerModelGroupRouteAxes(
                { agentKind: resolvedHarness, agentDeviceId: null },
                currentHarness ? { agentKind: currentHarness, agentDeviceId: null } : null,
                Boolean(ports.selection.pendingSwitches.get(found.sessionId)),
              ),
              model: resolved.route.model,
              providerId: resolved.route.providerId,
              ...(patch.effort !== undefined
                ? { effort: patch.effort }
                : resolved.route.effort
                  ? { effort: resolved.route.effort as Effort }
                  : {}),
              ...(patch.fastMode !== undefined
                ? { fastMode: patch.fastMode }
                : resolved.route.fastMode !== undefined
                  ? { fastMode: resolved.route.fastMode }
                  : {}),
            },
          }, check);
          if (!result.ok) return result;
          try {
            if (resolved.decisionId) bridge.commit?.(resolved.decisionId);
          } catch {}
          bindModelGroupSession(
            found.sessionId,
            { type: 'route', id: requestedModelGroup },
            modelGroupCandidateKey(resolved.route),
            Date.now(),
            patch.effort !== undefined
              ? { taskEffort: true, ...(typeof patch.effort === 'string' ? { taskEffortLevel: patch.effort } : {}) }
              : {},
          );
          return {
            ...result,
            workerId: found.workerId,
            sessionId: found.sessionId,
            modelGroup: requestedModelGroup,
          };
        }
        check();
        const result = await ports.selection.setOrcaWorkerRuntime({
          targetSessionId: found.sessionId,
          expectedGeneration: expectedGeneration ?? getSessionRuntimeControlSnapshot(found.sessionId).generation,
          beforeMutation: async () => { check(); },
          ...(row.agentKind === 'acp' ? {} : { builtinSourceOnly: true }),
          patch: { ...patch, ...(row.agentKind === 'acp' || patch.agentDeviceId !== undefined ? { agentDeviceId: null } : {}) },
        }, check);
        if (!result.ok) return result;
        return {
          ...result,
          workerId: found.workerId,
          sessionId: found.sessionId,
        };
      }),
    listAvailableModels: params => fromLead(params.callerSessionId!, () => listModels(params, false)),
    getWorkspaceInfo: ({ leadSessionId }) => fromLead(leadSessionId,
      async () => getOrcaWorkspaceInfoReadOnly(diagnostics, leadSessionId, orca.remoteWorkers.listExecutionDirectory,
        (await orca.readSettings()).remoteWorkerModel)),
    getWorkerStatus: ({ leadSessionId, workerId }) =>
      fromLead(leadSessionId, () => getOrcaWorkerDiagnosticStatusReadOnly(diagnostics, leadSessionId, workerId)),
    readWorker: ({ leadSessionId, workerId }) =>
      fromLead(leadSessionId, () => readOrcaWorkerOutputReadOnly(diagnostics, leadSessionId, workerId)),
    readReport: ({ leadSessionId, reportId, offset }) =>
      fromLead(leadSessionId, async () => {
        const page = await readOrcaReportRecord({ leadSessionId, reportId, offset });
        return page
          ? { ok: true as const, page: { ...page } }
          : { ok: false as const, errorCode: 'REPORT_NOT_FOUND' as const, message: '本任务里没有这个编号的回报。' };
      }),
  };

  const bridge = createOrcaWorkerBridgeMcpProvider({
    withInputAttempt: orca.withInputAttempt,
    getMaker: ports.getMaker,
    logger: log,
    persistUserMessage: ports.persistUserMessage,
    wireSession: ports.wireSession,
    forwardRemoteWorkerTool: ports.forwardRemoteWorkerTool,
    orcaTeamStore: createOrcaTeamStoreAdapter({
      getWorkerLink: store.getWorkerLink,
      updateWorkerStatus: store.updateWorkerStatus,
      markKnownOrcaWorkerSession,
      broadcastOrcaWorkerChanged: orca.publishWorkerChanged,
      logger: log,
    }),
    captureLocalWorkerReport: team.captureLocalWorkerReport,
    workerReportQueue: orca.workerReportQueue,
    async readLeadHistory({ leadSessionId, fromMs, limit, cursor, order }) {
      const check = orca.captureAuthority();
      const page = await getMessagesForHistory({
        sessionIds: [leadSessionId], workdir: null, fromMs, toMs: null, agentKind: null,
        roles: ['user', 'assistant'], includeRewound: false, limit, cursor, order,
      });
      check();
      return { ...page, items: page.items.map(item => ({ id: item.id,
        role: item.role === 'assistant' ? 'assistant' as const : 'user' as const,
        content: item.content, agentMeta: item.agentMeta, createdAt: item.createdAt })) };
    },
    async readLeadReport({ leadSessionId, reportId, offset }) {
      const check = orca.captureAuthority();
      const page = await readOrcaReportRecord({ leadSessionId, reportId, offset });
      check();
      return page ? { ...page } : null;
    },
    dispatchInterAgentMessage: async params => {
      const check = orca.captureAuthority();
      await orca.admitLead(params.targetSessionId, check);
      return orca.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage(params);
    },
  });
  orca.bindRestoredReportAcceptance(bridge.prepareLeadReportAcceptance);
  const listTaskModels: OrcaMcpDeps['listAvailableModels'] = async params => {
    const id = params.callerSessionId;
    const check = orca.captureAuthority();
    const row = id && await getSessionRowSnapshotStrict(id);
    if (!id || !row || row.status !== 'active' || row.source === 'shared' || row.source === 'plugin' || row.source === 'plugin-page')
      return { ok: false, errorCode: 'PERMISSION_DENIED', message: 'Task unavailable' };
    if (row.agentDeviceId || row.remoteHostId)
      return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'Task execution is on another host' };
    assertHostProductTaskSupported(row.source);
    await orca.assertLocalExecution(id, row);
    check();
    const result = await listModels(params, true);
    check();
    return result;
  };
  return { listTaskModels, deps: { ...deps, ...ports.approval?.catalogLookups(deps) }, bridge };
}
