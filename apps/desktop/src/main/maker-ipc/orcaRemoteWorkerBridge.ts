/** Route only the four allowlisted Worker bridge tools, using persisted links on both computers. */
import {
  ORCA_REMOTE_WORKER_BRIDGE_CHANNEL,
  ORCA_REMOTE_WORKER_BRIDGE_TOOLS,
  parseOrcaRemoteWorkerBridgeRequest,
  isOrcaRemoteWorkerSessionId,
  type InvokeResultPayload,
} from '@cindy/device-link';
import type { McpProviderContext } from '@cindy/maker-core';
import { authorizeSendToLeadCaller } from '@cindy/orca-workflow/mcp';
import { embedOrcaReportCompatInMessage, type OrcaStructuredWorkerReport } from '@cindy/orca-workflow/mcp';
import type { OrcaToolResult } from '@cindy/orca-workflow';
import type { OrcaRemoteLead } from '../../shared/orcaRemoteWorker.js';
import type { OrcaWorkerRecord } from '../localDb/orcaTeamStore.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export interface OrcaRemoteWorkerBridgeDeps {
  getOwnerToken(): unknown;
  readSession(
    sessionId: string,
  ): Promise<{ status: string; orcaRemoteLead: OrcaRemoteLead | null } | null>;
  listWorkers(leadSessionId: string): Promise<OrcaWorkerRecord[]>;
  activeTeamId(leadSessionId: string): Promise<string | null>;
  invokeTool(
    ctx: McpProviderContext,
    tool: string,
    args: Record<string, unknown>,
    reportClientId?: string,
    onReportRejected?: () => void,
    senderMessageClientId?: string,
  ): Promise<OrcaToolResult>;
  deliverReport?(
    proxySessionId: string, inputClientIds: readonly string[],
    send: (clientId: string, onRejected: () => void) => Promise<OrcaToolResult>,
  ): Promise<OrcaToolResult>;
  remoteInvoke(deviceId: string, channel: string, args: unknown[]): Promise<InvokeResultPayload>;
  getActiveInputClientIds?(sessionId: string): readonly string[];
  resolveReportSenderMessageClientId?(sessionId: string, candidateClientIds: readonly string[]): Promise<string | undefined>;
  /** Host-owned accepted input; cumulative reply IDs alone survive human steering. */
  getAcceptedInputProvenance?(sessionId: string): { originKind?: string } | null;
  captureReportSettlement?(proxySessionId: string, reportedInputClientIds: readonly string[]): () => Promise<void>;
}

const toolError = (error: string, code: string): OrcaToolResult => ({
  content: [{ type: 'text', text: JSON.stringify({ error, code }) }],
  isError: true,
});

type OrcaRemoteWorkerForwardingDeps = Pick<OrcaRemoteWorkerBridgeDeps,
  'getOwnerToken' | 'readSession' | 'remoteInvoke' | 'getActiveInputClientIds' | 'getAcceptedInputProvenance'
  | 'resolveReportSenderMessageClientId'>;

function assertWorkerBridgeOwner(deps: Pick<OrcaRemoteWorkerBridgeDeps, 'getOwnerToken'>, owner: unknown) {
  if (owner !== deps.getOwnerToken())
    throwIpcError('PERMISSION_DENIED', 'worker account changed');
}

export function createOrcaRemoteWorkerForwarder(deps: OrcaRemoteWorkerForwardingDeps) {
  return async function forwardTool(
    ctx: McpProviderContext,
    tool: string,
    args: Record<string, unknown>,
  ): Promise<OrcaToolResult | null> {
    if (!ctx.sessionId) return null;
    // Local Workers keep their existing path, including its latency and DB reads.
    if (ctx.vendorOptions?.orcaRole === 'worker' || ctx.vendorOptions?.orcaRole === 'lead')
      return null;
    // Freeze before any await: another input can be queued or start during the round trip.
    // These IDs come from the execution host, never from model-supplied tool arguments.
    const leadAssignedTurn = tool === 'send_to_lead'
      && deps.getAcceptedInputProvenance?.(ctx.sessionId)?.originKind === 'orca';
    const reportedInputClientIds = tool === 'send_to_lead'
      ? [...(deps.getActiveInputClientIds?.(ctx.sessionId) ?? [])]
        .filter(isOrcaRemoteWorkerSessionId).slice(-64)
      : undefined;
    const owner = deps.getOwnerToken();
    const row = await deps.readSession(ctx.sessionId);
    assertWorkerBridgeOwner(deps, owner);
    const lead = row?.orcaRemoteLead;
    if (!lead) return null;
    if (row.status !== 'active' || lead.releasedAt !== undefined) {
      return toolError('remote worker collaboration has ended', 'NOT_FOUND');
    }
    // Only the four allowlisted tools cross devices. Managing reports queued at the Lead is
    // local-Worker only for now; say so instead of failing protocol validation.
    if (!(ORCA_REMOTE_WORKER_BRIDGE_TOOLS as readonly string[]).includes(tool)) {
      return toolError(
        'This tool is not available to a Worker running on another computer yet.',
        'REMOTE_WORKER_NOT_SUPPORTED',
      );
    }
    // Provenance is checked on the execution device before crossing the device boundary.
    if (tool === 'send_to_lead') {
      const auth = authorizeSendToLeadCaller(ctx);
      if (!auth.ok)
        return { content: [{ type: 'text', text: JSON.stringify(auth.error) }], isError: true };
      if (!leadAssignedTurn || !reportedInputClientIds?.length) {
        return toolError(
          'This turn was not assigned by the Lead. Reply in the execution-device task instead.',
          'NOT_LEAD_ASSIGNED_TURN',
        );
      }
    }
    // 跨版本兼容（评审 2026-12-06）：旧版 Lead 的 invokeTool schema 没有 report
    // 字段（会被剥掉），跨设备前把证据字段以纯文本段内嵌进 message；新版 Lead
    // 在 formatWorkerReportForLead 里剥掉同标记段，避免双份。
    if (tool === 'send_to_lead' && args.report && typeof args.report === 'object') {
      args = {
        ...args,
        message: embedOrcaReportCompatInMessage(
          typeof args.message === 'string' ? args.message : '',
          args.report as OrcaStructuredWorkerReport,
        ),
      };
    }
    const senderMessageClientId = reportedInputClientIds?.length
      ? await deps.resolveReportSenderMessageClientId?.(ctx.sessionId, [...reportedInputClientIds].reverse())
      : undefined;
    assertWorkerBridgeOwner(deps, owner);
    const request = parseOrcaRemoteWorkerBridgeRequest({
      sessionId: ctx.sessionId,
      leadSessionId: lead.leadSessionId,
      tool,
      args,
      ...(reportedInputClientIds ? { reportedInputClientIds } : {}),
      ...(senderMessageClientId ? { senderMessageClientId } : {}),
    });
    try {
      const response = await deps.remoteInvoke(
        lead.leadDeviceId,
        ORCA_REMOTE_WORKER_BRIDGE_CHANNEL,
        [request],
      );
      assertWorkerBridgeOwner(deps, owner);
      if (response.ok) {
        const result = response.result as Partial<OrcaToolResult> | null;
        if (
          !result ||
          !Array.isArray(result.content) ||
          typeof result.isError !== 'boolean' ||
          result.content.some((item) => item?.type !== 'text' || typeof item.text !== 'string')
        ) {
          return toolError('invalid Lead bridge response', 'REMOTE_BRIDGE_UNAVAILABLE');
        }
        return result as OrcaToolResult;
      }
      return toolError(
        'Lead bridge unavailable; finish with a final reply for automatic reporting.',
        response.error.code,
      );
    } catch {
      assertWorkerBridgeOwner(deps, owner);
      // A timed-out report may already be queued. Never automatically replay a write.
      return toolError(
        'Lead bridge result unknown; do not resend. Finish with a final reply for automatic reporting.',
        'REMOTE_BRIDGE_UNAVAILABLE',
      );
    }
  };
}

export function createOrcaRemoteWorkerBridge(deps: OrcaRemoteWorkerBridgeDeps) {
  const assertOwner = (owner: unknown) => assertWorkerBridgeOwner(deps, owner);
  return {
    forwardTool: createOrcaRemoteWorkerForwarder(deps),

    async handle(
      raw: unknown,
      caller: { controllerDeviceId: string; sharedTask?: unknown } | null,
    ): Promise<OrcaToolResult> {
      if (!caller?.controllerDeviceId || caller.sharedTask) {
        throwIpcError(
          'PERMISSION_DENIED',
          'worker bridge requires a same-account execution device',
        );
      }
      const request = parseOrcaRemoteWorkerBridgeRequest(raw);
      const owner = deps.getOwnerToken();
      const teamId = await deps.activeTeamId(request.leadSessionId);
      assertOwner(owner);
      const workers = await deps.listWorkers(request.leadSessionId);
      assertOwner(owner);
      const worker = workers.find(
        (w) =>
          w.teamId === teamId &&
          w.leadSessionId === request.leadSessionId &&
          w.executionDevice?.deviceId === caller.controllerDeviceId &&
          w.executionDevice?.remoteSessionId === request.sessionId,
      );
      if (
        !worker ||
        worker.session.id !== worker.sessionId ||
        request.args.worker_id !== worker.id
      ) {
        throwIpcError('PERMISSION_DENIED', 'remote worker does not belong to this active team');
      }
      // 插件引擎 Worker 走与 acp-agent.ts 相同的 MCP 上下文口径('pi')，不再阻断远端协同回报。
      const workerAgentKind = worker.session.agentKind;
      // The model cannot supply a local context or select an arbitrary Lead. Reuse local
      // schemas, sender labels, dispatch/queue semantics and manual-report settlement.
      const settle =
        request.tool === 'send_to_lead' && !deps.deliverReport
          ? deps.captureReportSettlement?.(worker.sessionId, request.reportedInputClientIds ?? [])
          : undefined;
      if ((await deps.activeTeamId(request.leadSessionId)) !== teamId) {
        throwIpcError('PERMISSION_DENIED', 'worker team has ended');
      }
      assertOwner(owner);
      const { senderMessageClientId } = request;
      const send = (reportClientId?: string, onReportRejected?: () => void) => {
        const toolCtx: McpProviderContext = {
          sessionId: worker.sessionId,
          agentKind: workerAgentKind === 'acp' ? 'pi' : workerAgentKind,
          workingDir: '',
          mcpCallerAttested: true,
          mcpCallerKind: 'root',
          vendorOptions: {
            orcaRole: 'worker',
            orcaWorkerId: worker.id,
            orcaWorkerSessionId: worker.sessionId,
            orcaLeadSessionId: request.leadSessionId,
          },
        };
        return senderMessageClientId
          ? deps.invokeTool(toolCtx, request.tool, request.args, reportClientId, onReportRejected, senderMessageClientId)
          : deps.invokeTool(toolCtx, request.tool, request.args, reportClientId, onReportRejected);
      };
      let result: OrcaToolResult;
      try {
        result = request.tool === 'send_to_lead' && deps.deliverReport
          ? await deps.deliverReport(worker.sessionId, request.reportedInputClientIds ?? [], send)
          : await send();
      } catch (error) {
        assertOwner(owner);
        if (error instanceof Error && error.message.startsWith('[REPORT_DELIVERY_UNCONFIRMED]')) {
          return toolError('Previous report delivery is unknown and retained. Check the Lead task before sending again; automatic reporting will not replay it.',
            'REPORT_DELIVERY_UNCONFIRMED');
        }
        throw error;
      }
      assertOwner(owner);
      // progress 是遥测不是结论：即便旧执行端（schema 尚未收窄）经 send_to_lead 送达，
      // 一次成功回执也不得退役派活，否则终段结果永远不会再 auto-bridge。
      const reportState = (
        request.args as { report?: { state?: string } } | undefined
      )?.report?.state;
      if (!result.isError && reportState !== 'progress') await settle?.();
      return result;
    },
  };
}
