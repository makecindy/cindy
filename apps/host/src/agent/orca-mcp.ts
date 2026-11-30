import type { AgentKind, Maker } from '@cindy/maker-core';
import type { OrcaMcpDeps } from '@cindy/mcps';
import type { ProviderView } from '@cindy/model-providers';
import { and, desc, eq, isNull } from 'drizzle-orm';

import { getDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { getMessagesForHistory } from '../../../desktop/src/main/localDb/chatHistoryReader.js';
import { visibleMessageTextForConversationSearch } from '../../../desktop/src/main/localDb/conversationSearch.pure.js';
import { messages, orcaTeams } from '../../../desktop/src/main/localDb/schema.js';
import * as store from '../../../desktop/src/main/localDb/orcaTeamStore.js';
import { getSessionRowSnapshotStrict } from '../../../desktop/src/main/localDb/sessionDispatchSnapshot.js';
import { createMakerLogger } from '../../../desktop/src/main/maker-host/logger-adapter.js';
import {
  createOrcaWorkerBridgeMcpProvider, createOrcaTeamStoreAdapter,
} from '../../../desktop/src/main/maker-host/orcaTeamStoreAdapter.js';
import { getWorkerOwnedWorktree } from '../../../desktop/src/main/maker-ipc/orcaWorkerWorktreeCore.js';
import {
  getOrcaWorkerDiagnosticStatusReadOnly, getOrcaWorkspaceInfoReadOnly, readOrcaWorkerOutputReadOnly, withRemoteWorkerDiagnostics,
} from '../../../desktop/src/main/maker-ipc/orcaDiagnostics.js';
import { readLatestWorkerTurnError } from '../../../desktop/src/main/maker-ipc/orcaTurnErrorQuery.js';
import { buildLocalProviderRoutingContext, localAvailableModels } from '../../../desktop/src/main/maker-ipc/orcaProviderRoutingContext.js';
import { pluginEngineDescriptors } from '../../../desktop/src/main/maker-ipc/pluginEnginesIpc.js';
import { markKnownOrcaWorkerSession } from '../../../desktop/src/main/maker-ipc/orcaManualInterrupt.js';
import { getSessionRuntimeControlSnapshot } from '../../../desktop/src/main/maker-ipc/sessionRuntimeControl.js';
import type { OrcaWorkerApprovalContext } from '../../../desktop/src/main/maker-ipc/orcaWorkerApprovalContext.js';
import type { HostOrca } from './orca.js';
import type { createHostRuntimeSelection } from './runtime-selection.js';

interface OrcaMcpPorts {
  orca: HostOrca;
  approval?: OrcaWorkerApprovalContext;
  getMaker(): Maker;
  readProviderViews(): Promise<ProviderView[]>;
  selection: Pick<ReturnType<typeof createHostRuntimeSelection>, 'setOrcaWorkerRuntime'>;
  persistUserMessage(id: string, message: { clientId: string; content: string }): Promise<void>;
  wireSession: Parameters<typeof createOrcaWorkerBridgeMcpProvider>[0]['wireSession'];
  forwardRemoteWorkerTool?: Parameters<typeof createOrcaWorkerBridgeMcpProvider>[0]['forwardRemoteWorkerTool'];
  broadcastWorkerChanged(id: string): void;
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
  const deps: OrcaMcpDeps = {
    startTeam: ({ leadSessionId, workerPermissionMode }) => fromLead(leadSessionId, () => orca.startTeam(leadSessionId, workerPermissionMode)),
    createWorker: params => fromLead(params.leadSessionId, async () => {
      orca.assertWorkerOptions(params);
      return orca.createWorker({ ...params, useCreationPrefs: true });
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
      const result = await team.archiveWorker({ ...params, beforeArchive: async () => { check(); } });
      if (result.ok) return { ...result, workerId: params.workerId };
      return { ...result, errorCode: result.errorCode === 'WORKER_NOT_FOUND' ? 'WORKER_NOT_FOUND' as const : 'INTERNAL' as const };
    }),
    updateWorker: params => fromLead(params.callerLeadSessionId, () => team.updateWorker(params)),
    endTeam: ({ leadSessionId }) => fromLead(leadSessionId, async () => {
      const result = await orca.endTeam(leadSessionId);
      ports.broadcastWorkerChanged(leadSessionId);
      return result;
    }),
    setWorkerRuntime: ({ callerLeadSessionId, workerId, expectedGeneration, patch }) =>
      fromLead(callerLeadSessionId, async check => {
        const found = await team.resolveWorkerSession({ callerLeadSessionId, workerId });
        if (!found.ok) return found;
        const row = await getSessionRowSnapshotStrict(found.sessionId);
        if (!row) return { ok: false as const, errorCode: 'WORKER_NOT_FOUND' as const, message: 'Worker not found' };
        if (await orca.remoteWorkers.isRemoteWorker(found.sessionId))
          return { ok: false as const, errorCode: 'REMOTE_WORKER_NOT_SUPPORTED' as const,
            message: 'This Worker runs on another computer; change its model on that computer.' };
        await orca.assertOrcaTaskExecution(found.sessionId, row);
        if (row.agentKind === 'acp') return { ok: false as const, errorCode: 'UNSUPPORTED_CAPABILITY' as const,
          message: "Change the plugin engine's model in the Worker's own task" };
        orca.assertWorkerOptions(patch);
        check();
        const result = await ports.selection.setOrcaWorkerRuntime({
          targetSessionId: found.sessionId,
          expectedGeneration: expectedGeneration ?? getSessionRuntimeControlSnapshot(found.sessionId).generation,
          beforeMutation: async () => { check(); },
          patch: { ...patch, ...(patch.agentDeviceId !== undefined ? { agentDeviceId: null } : {}) },
        }, check);
        return result.ok ? { ...result, workerId: found.workerId, sessionId: found.sessionId } : result;
      }),
    listAvailableModels: ({ callerSessionId, agent, executionDeviceId, agentDeviceId }) =>
      fromLead(callerSessionId!, async () => {
        orca.assertWorkerOptions({ executionDeviceId, agentDeviceId });
        if (executionDeviceId && executionDeviceId !== 'local' && executionDeviceId !== orca.selfDeviceId()) {
          const result = await orca.remoteWorkers.readModels(executionDeviceId, {
            ...(agent && agent !== 'acp' ? { agent } : {}), agentDeviceId: agentDeviceId ?? null,
          });
          if (agent === 'acp') return { ok: true as const,
            ...(result.agentDeviceId !== undefined ? { agentDeviceId: result.agentDeviceId } : {}),
            ...(result.locations ? { locations: result.locations } : {}),
            ...(result.pluginEngineCatalogUnavailable ? { pluginEngineCatalogUnavailable: true as const } : {}),
            pluginEngines: result.pluginEngines ?? [] };
          return { ok: true as const, ...result };
        }
        const kinds: AgentKind[] = agent === 'acp' ? [] : agent ? [agent] : ['codex', 'claude-code', 'pi'];
        const context = buildLocalProviderRoutingContext(await ports.readProviderViews());
        return {
          ok: true as const, agentDeviceId: null,
          ...((!agent || agent === 'acp') ? { pluginEngines: pluginEngineDescriptors() } : {}),
          ...Object.fromEntries(kinds.map(kind => [kind === 'claude-code' ? 'claude_code' : kind,
            localAvailableModels(ports.getMaker().getCapabilities(kind).availableModels,
              context.availability[kind], context.resolveDefaultProviderIdForModel, kind)])),
        };
      }),
    getWorkspaceInfo: ({ leadSessionId }) => fromLead(leadSessionId,
      () => getOrcaWorkspaceInfoReadOnly(diagnostics, leadSessionId, orca.remoteWorkers.listExecutionDirectory)),
    getWorkerStatus: ({ leadSessionId, workerId }) =>
      fromLead(leadSessionId, () => getOrcaWorkerDiagnosticStatusReadOnly(diagnostics, leadSessionId, workerId)),
    readWorker: ({ leadSessionId, workerId }) =>
      fromLead(leadSessionId, () => readOrcaWorkerOutputReadOnly(diagnostics, leadSessionId, workerId)),
  };

  const bridge = createOrcaWorkerBridgeMcpProvider({
    getMaker: ports.getMaker,
    logger: log,
    persistUserMessage: ports.persistUserMessage,
    wireSession: ports.wireSession,
    forwardRemoteWorkerTool: ports.forwardRemoteWorkerTool,
    orcaTeamStore: createOrcaTeamStoreAdapter({
      getWorkerLink: store.getWorkerLink,
      updateWorkerStatus: store.updateWorkerStatus,
      markKnownOrcaWorkerSession,
      broadcastOrcaWorkerChanged: ports.broadcastWorkerChanged,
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
    dispatchInterAgentMessage: async params => {
      const check = orca.captureAuthority();
      await orca.admitLead(params.targetSessionId, check);
      return orca.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage(params);
    },
  });
  orca.bindRestoredReportAcceptance(bridge.prepareLeadReportAcceptance);
  return { deps: { ...deps, ...ports.approval?.catalogLookups(deps) }, bridge };
}
