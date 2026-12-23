import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { withToolCallAuthority, type ToolCallAuthorizer } from '../tool-call-authority.js';
import { BRAND_NAME } from '@cindy/maker-shared/branding';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z, type ZodRawShape } from 'zod';

import {
  XdtHelperToolRegistry,
  type XdtHelperToolCategory,
  type XdtHelperToolHandler,
} from '../lizi_xdtHelperToolRegistry.js';
import {
  registerStartTeamTool,
  registerCreateWorkerTool,
  registerCreateWorkersTool,
  registerListWorkersTool,
  registerSwitchFocusTool,
  registerSendToWorkerTool,
  registerGetWorkerQueueStatusTool,
  registerUpdateQueuedMessageTool,
  registerCancelQueuedMessageTool,
  registerMergeQueuedMessagesTool,
  registerSteerQueuedMessageTool,
  registerMoveQueuedMessageTool,
  registerHoldQueuedMessageTool,
  registerIdleWorkerTool,
  registerEndTeamTool,
  registerArchiveWorkerTool,
  registerUpdateWorkerTool,
  registerSetWorkerRuntimeTool,
  registerListAvailableModelsTool,
  type ArchiveWorkerDeps,
  type ListAvailableModelsDeps,
  type SetWorkerRuntimeDeps,
  type QueuedMessageControlErrorCode,
  type QueuedMessageSteerReason,
  type WorkerQueuedMessageEntry,
  type WorkerSummary,
} from '../xdt-helper/index.js';
import type { ControlResult, ControlWorkerAgent, ControlWorkerEngine } from '../types.js';
import { resolveLiziMcpSessionContext } from '../session-context.js';
import type { WorkerBatchContext } from '../xdt-helper/create_workers.js';
import type { SendToWorkerDeps } from '../xdt-helper/send_to_worker.js';
import type { OrcaRosterReceipt } from './rosterReceipt.js';
import { createSavedTeamCaller, type SavedTeamRequestIdentity } from './savedTeamCall.js';
import type { SavedTeamBatchApproval, SavedTeamBatchApprovalResult, SavedTeamLookup, SavedTeamStart, SavedTeamWorkerCreation } from './savedTeamCreation.js';
import { registerSavedTeamsTools, type SavedTeamsToolPort } from './savedTeams.js';
import { errorPayload, okPayload } from '../xdt-helper/_payload.js';

export interface OrcaMcpDeps extends WorkerBatchContext, OrcaRosterReceipt {
  authorizeCall?: ToolCallAuthorizer;
  progressiveDisclosure?: boolean;
  workerOnly?: boolean;
  savedTeams?: SavedTeamsToolPort;
  approveSavedTeamBatch?(params: SavedTeamBatchApproval): Promise<SavedTeamBatchApprovalResult>;
  isSavedTeamsSupported?(): boolean;
  withInputAttempt?<T>(run: () => Promise<T>): Promise<T>;
  logger?: import('../types.js').LiziMcpLogger;
  startTeam: (params: {
    leadSessionId: string;
    workerPermissionMode?: 'auto' | 'bypassPermissions';
    savedTeam?: SavedTeamStart;
  }) => Promise<
    ControlResult<{
      teamId: string;
      workerPermissionMode: 'auto' | 'bypassPermissions';
      reused?: boolean;
    }, 'USER_CANCELLED' | 'CONFIRM_TIMEOUT' | 'ALREADY_ENABLED' | 'CONFLICT'>
  >;
  createWorker: (params: {
    leadSessionId: string;
    role: string;
    botId?: string;
    agent?: ControlWorkerEngine;
    model?: string;
    providerId?: string;
    modelGroup?: string;
    effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent';
    fast?: boolean | 'ultrafast';
    label: string;
    workingDir?: string;
    worktree?: { sourceBranch?: string };
    executionDeviceId?: string;
    agentDeviceId?: string | null;
    initialTask?: string;
    initialTaskImages?: string[];
    retryRejectedInitialTask?: boolean;
    savedTeam?: SavedTeamWorkerCreation;
  }) => Promise<import('../xdt-helper/create_worker.js').CreateWorkerControlResult>;
  listWorkers: (params: { leadSessionId: string }) => Promise<
    ControlResult<{ workers: WorkerSummary[] }>
  >;
  switchFocus: (params: {
    leadSessionId: string;
    workerIdOrLabel: string;
  }) => Promise<
    ControlResult<{ workerId: string }, 'WORKER_NOT_FOUND'>
  >;
  sendToWorker: SendToWorkerDeps['sendToWorker'];
  interruptWorker: SendToWorkerDeps['interruptWorker'];
  listWorkerQueuedMessages: (params: {
    callerLeadSessionId: string;
    workerRef?: string;
  }) => Promise<
    ControlResult<
      {
        workerId: string | null;
        workerSessionId: string;
        status: string;
        isWorking: boolean;
        willQueue: boolean;
        queuePaused: boolean;
        messages: WorkerQueuedMessageEntry[];
      },
      'WORKER_NOT_FOUND' | 'UNSUPPORTED_CAPABILITY'
    >
  >;
  updateWorkerQueuedMessage: (params: {
    callerLeadSessionId: string;
    workerRef: string;
    queuedMessageId: string;
    message: string;
  }) => Promise<
    ControlResult<{ workerId: string; queuedMessageId: string }, QueuedMessageControlErrorCode>
  >;
  cancelWorkerQueuedMessage: (params: {
    callerLeadSessionId: string;
    workerRef: string;
    queuedMessageId: string;
  }) => Promise<
    ControlResult<{ workerId: string; queuedMessageId: string }, QueuedMessageControlErrorCode>
  >;
  mergeWorkerQueuedMessages: (params: {
    callerLeadSessionId: string;
    workerRef: string;
    queuedMessageIds: string[];
    message: string;
  }) => Promise<
    ControlResult<
      {
        workerId: string;
        queuedMessageId: string;
        messages: WorkerQueuedMessageEntry[];
      },
      QueuedMessageControlErrorCode | 'QUEUE_CHANGED'
    > & { messages?: WorkerQueuedMessageEntry[] }
  >;
  steerWorkerQueuedMessage: (params: {
    callerLeadSessionId: string;
    workerRef?: string;
    queuedMessageId: string;
  }) => Promise<
    ControlResult<
      {
        workerId: string | null;
        queuedMessageId: string;
        delivery: 'steered' | 'queued';
        reason?: QueuedMessageSteerReason;
      },
      QueuedMessageControlErrorCode
    >
  >;
  moveWorkerQueuedMessage: (params: {
    callerLeadSessionId: string;
    workerRef?: string;
    queuedMessageId: string;
    position: number;
  }) => Promise<
    ControlResult<
      { workerId: string | null; queuedMessageId: string; position: number },
      QueuedMessageControlErrorCode
    >
  >;
  holdWorkerQueuedMessage: (params: {
    callerLeadSessionId: string;
    workerRef?: string;
    queuedMessageId: string;
  }) => Promise<
    ControlResult<{ workerId: string | null; queuedMessageId: string }, QueuedMessageControlErrorCode>
  >;
  releaseOwnQueueHold: (params: { callerLeadSessionId: string; queuedMessageId?: string }) => Promise<
    ControlResult<{ released: true }, QueuedMessageControlErrorCode>
  >;
  idleWorker: (params: { callerLeadSessionId: string; workerId: string }) => Promise<
    ControlResult<{ workerId: string }, 'WORKER_NOT_FOUND' | 'ALREADY_IDLE'>
  >;
  endTeam: import('../xdt-helper/end_team.js').EndTeamDeps['endTeam'];
  archiveWorker: ArchiveWorkerDeps['archiveWorker'];
  updateWorker: (params: {
    callerLeadSessionId: string;
    workerId: string;
    role?: string;
    label?: string;
  }) => Promise<
    ControlResult<
      { workerId: string; role: string; label: string | null },
      'WORKER_NOT_FOUND' | 'INVALID_PARAMS' | 'DUPLICATE_LABEL' | 'WORKER_STATE_CHANGED'
    >
  >;
  setWorkerRuntime: SetWorkerRuntimeDeps['setWorkerRuntime'];
  listAvailableModels: ListAvailableModelsDeps['listAvailableModels'];
  getWorkspaceInfo: (params: { leadSessionId: string }) => Promise<
    ControlResult<OrcaWorkspaceInfo, 'LEAD_NOT_SUPPORTED'>
  >;
  getWorkerStatus: (params: { leadSessionId: string; workerId: string }) => Promise<
    ControlResult<OrcaWorkerDiagnosticStatus, 'WORKER_NOT_FOUND' | 'LEAD_NOT_SUPPORTED'>
  >;
  readWorker: (params: { leadSessionId: string; workerId: string }) => Promise<
    ControlResult<OrcaWorkerDiagnosticOutput, 'WORKER_NOT_FOUND' | 'LEAD_NOT_SUPPORTED'>
  >;
  readReport?: (params: { leadSessionId: string; reportId: string; offset: number }) => Promise<
    ControlResult<
      { page: Record<string, unknown> },
      'REPORT_NOT_FOUND' | 'LEAD_NOT_SUPPORTED' | 'HOST_NOT_READY' | 'PERMISSION_DENIED' | 'INTERNAL'
    >
  >;
}

export interface OrcaWorkspaceInfo {
  remote_worker_default?: import('@cindy/maker-shared/orca-team').OrcaRemoteWorkerDefault;
  workflow: {
    workflow_id: string;
    lead_session_id: string;
    status: string;
  } | null;
  ui_capacity: number;
  worker_count: number;
  executionDirectoryAuthoritative?: true;
  workers: Array<{
    worker_id: string;
    session_id: string;
    status: string;
    session_status: string;
    idle_ms: number | null;
    restored_from_storage: boolean;
    is_working: boolean;
    will_queue: boolean;
    queued_count: number;
    queue_paused: boolean;
    label: string | null;
    role: string;
    agent_kind: ControlWorkerEngine;
    model: string;
    effort: string | null;
    focused: boolean;
    working_dir: string;
    owns_worktree?: boolean;
    worktree?: { path: string; branch: string };
    execution_device?: {
      device_id: string;
      device_name: string | null;
      reachable: boolean | null;
    };
  }>;
  execution_devices?: Array<{
    device_id: string;
    name: string;
    platform: string | null;
    supported: boolean;
  }>;
}

export interface OrcaWorkerDiagnosticStatus {
  worker_id: string;
  session_id: string;
  status: string;
  session_status: string;
  idle_ms: number | null;
  restored_from_storage: boolean;
  activity_phase?: string | null;
  waiting_for_user?: boolean | null;
  interaction_kind?: string | null;
}

export interface OrcaWorkerDiagnosticOutput extends OrcaWorkerDiagnosticStatus {
  result: string;
  turnError: {
    message: string;
    reason?: string;
    sdkError?: string;
    toolLoop?: string;
    createdAt: string;
  } | null;
}

export interface OrcaMcpSessionCtx {
  agentKind: ControlWorkerAgent;
  sessionInstanceId?: string;
  workingDir: string;
  getSessionContext?: () => import('../types.js').LiziMcpSessionContext | undefined;
  sessionId?: string;
  vendorOptions?: Record<string, unknown>;
}

export interface OrcaMcpServerOptions {
  progressiveDisclosure?: boolean;
  workerOnly?: boolean;
}

type OrcaToolCategory = 'team' | 'workers' | 'messaging' | 'diagnostics';

const ORCA_TOOL_CATEGORIES = ['team', 'workers', 'messaging', 'diagnostics'] as const;

const ORCA_TOOL_CATEGORY_BY_NAME: Readonly<Record<string, OrcaToolCategory>> = {
  start_team: 'team',
  end_team: 'team',
  list_saved_teams: 'team',
  save_team: 'team',
  delete_saved_team: 'team',
  create_worker: 'workers',
  create_workers: 'workers',
  list_workers: 'workers',
  switch_focus: 'workers',
  idle_worker: 'workers',
  archive_worker: 'workers',
  update_worker: 'workers',
  set_worker_runtime: 'workers',
  list_available_models: 'workers',
  send_to_worker: 'messaging',
  interrupt_worker: 'messaging',
  get_worker_queue_status: 'messaging',
  update_queued_message: 'messaging',
  cancel_queued_message: 'messaging',
  merge_queued_messages: 'messaging',
  steer_queued_message: 'messaging',
  move_queued_message: 'messaging',
  hold_queued_message: 'messaging',
  release_queue_hold: 'messaging',
  get_workspace_info: 'diagnostics',
  worker_status: 'diagnostics',
  read_worker: 'diagnostics',
  read_report: 'diagnostics',
};

const WORKER_ONLY_TOOL_NAME = 'steer_queued_message';

function resolveOrcaToolCategory(name: string): OrcaToolCategory {
  const category = ORCA_TOOL_CATEGORY_BY_NAME[name];
  if (!category) throw new Error(`Missing category for Orca tool: ${name}`);
  return category;
}

interface CollectedOrcaTool {
  name: string;
  category: OrcaToolCategory;
  description: string;
  schema: z.ZodObject<z.ZodRawShape>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  handler: XdtHelperToolHandler;
}

class SharedToolCollector extends XdtHelperToolRegistry {
  readonly entries: CollectedOrcaTool[] = [];

  override register<T extends ZodRawShape>(def: {
    name: string;
    category: XdtHelperToolCategory;
    description: string;
    inputShape: T;
    handler: XdtHelperToolHandler<{ [K in keyof T]: z.infer<T[K]> }>;
  }): void {
    this.entries.push({
      name: def.name,
      category: resolveOrcaToolCategory(def.name),
      description: def.description,
      schema: def.name === 'create_worker'
        ? z.strictObject(def.inputShape, {
          error: issue => issue.code === 'unrecognized_keys' && issue.keys.includes('prompt')
            ? 'create_worker 不接受 prompt，请使用 initial_task 传入首条任务。'
            : undefined,
        })
        : z.object(def.inputShape),
      handler: def.handler as unknown as XdtHelperToolHandler,
    });
  }
}

const orcaSessionCtxStorage = new AsyncLocalStorage<OrcaMcpSessionCtx>();

const ORCA_FALLBACK_CTX: OrcaMcpSessionCtx = {
  agentKind: 'claude-code',
  workingDir: '',
};

function runWithOrcaSessionContext<T>(ctx: OrcaMcpSessionCtx, fn: () => T): T {
  return orcaSessionCtxStorage.run(ctx, fn);
}

interface SharedOrcaBundle {
  entries: CollectedOrcaTool[];
  savedTeamCall?: ReturnType<typeof createSavedTeamCaller>;
}

const sharedOrcaBundles = new WeakMap<
  OrcaMcpDeps,
  { withSaved?: SharedOrcaBundle; withoutSaved?: SharedOrcaBundle }
>();

function getSharedOrcaBundle(deps: OrcaMcpDeps, savedTeamsEnabled: boolean): SharedOrcaBundle {
  let pair = sharedOrcaBundles.get(deps);
  if (!pair) {
    pair = {};
    sharedOrcaBundles.set(deps, pair);
  }
  const existing = savedTeamsEnabled ? pair.withSaved : pair.withoutSaved;
  if (existing) return existing;

  const getSessionContext = () =>
    resolveLiziMcpSessionContext(orcaSessionCtxStorage.getStore() ?? ORCA_FALLBACK_CTX);
  const savedTeams = savedTeamsEnabled ? deps.savedTeams : undefined;
  const lookupSavedTeam: SavedTeamLookup | undefined = savedTeams && deps.approveSavedTeamBatch ? (async (id, expectedRevision, signal) => {
    const context = getSessionContext();
    if (!context.sessionId) return { ok: false, errorCode: 'LEAD_NOT_SUPPORTED', message: '当前 MCP 调用没有绑定任务。' };
    const result = await savedTeams({ ...context, sessionId: context.sessionId }, { kind: 'use', id, expectedRevision }, signal);
    if (!result.ok) return result;
    const team = result.teams[0];
    return team && result.assertCurrent && result.assertReplayCurrent && result.checkRevision && result.isTeamCurrent
      ? { ok: true, team: structuredClone(team), activeTeamId: result.activeTeamId, labels: result.labels ?? [],
        assertCurrent: result.assertCurrent, assertReplayCurrent: result.assertReplayCurrent,
        checkRevision: result.checkRevision, isTeamCurrent: result.isTeamCurrent }
      : { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: '当前宿主不支持用常用团队创建成员。' };
  }) : undefined;
  const savedTeamCall = lookupSavedTeam ? createSavedTeamCaller(deps, lookupSavedTeam, getSessionContext) : undefined;
  const sink = new SharedToolCollector();
  const batch = {
    captureRosterReceipt: deps.captureRosterReceipt,
    getWorkerBatchStore: deps.getWorkerBatchStore,
    requiresActiveBatchTurn: deps.requiresActiveBatchTurn,
    sessionId: undefined,
    getSessionContext,
    createWorker: deps.createWorker,
  };
  registerStartTeamTool(sink, {
    sessionId: undefined,
    vendorOptions: undefined,
    getSessionContext,
    startTeam: deps.startTeam,
    supportsSavedTeams: Boolean(lookupSavedTeam),
  });
  registerCreateWorkerTool(sink, {
    captureRosterReceipt: deps.captureRosterReceipt,
    sessionId: undefined,
    getSessionContext,
    createWorker: deps.createWorker,
  });
  registerCreateWorkersTool(sink, { ...batch, supportsSavedTeams: Boolean(lookupSavedTeam) });
  registerListWorkersTool(sink, {
    captureRosterReceipt: deps.captureRosterReceipt,
    sessionId: undefined,
    getSessionContext,
    listWorkers: deps.listWorkers,
    getWorkerBatchStore: deps.getWorkerBatchStore,
  });
  registerSwitchFocusTool(sink, {
    sessionId: undefined,
    getSessionContext,
    switchFocus: deps.switchFocus,
  });
  registerSendToWorkerTool(sink, {
    getSessionContext,
    sendToWorker: deps.sendToWorker,
    interruptWorker: deps.interruptWorker,
    listWorkerQueuedMessages: deps.listWorkerQueuedMessages,
  });
  registerGetWorkerQueueStatusTool(sink, {
    getSessionContext,
    listWorkerQueuedMessages: deps.listWorkerQueuedMessages,
  });
  registerUpdateQueuedMessageTool(sink, {
    getSessionContext,
    updateWorkerQueuedMessage: deps.updateWorkerQueuedMessage,
  });
  registerCancelQueuedMessageTool(sink, {
    getSessionContext,
    cancelWorkerQueuedMessage: deps.cancelWorkerQueuedMessage,
  });
  registerMergeQueuedMessagesTool(sink, {
    getSessionContext,
    mergeWorkerQueuedMessages: deps.mergeWorkerQueuedMessages,
  });
  registerSteerQueuedMessageTool(sink, {
    getSessionContext,
    steerWorkerQueuedMessage: deps.steerWorkerQueuedMessage,
  });
  registerMoveQueuedMessageTool(sink, {
    getSessionContext,
    moveWorkerQueuedMessage: deps.moveWorkerQueuedMessage,
  });
  registerHoldQueuedMessageTool(sink, {
    getSessionContext,
    holdWorkerQueuedMessage: deps.holdWorkerQueuedMessage,
    releaseOwnQueueHold: deps.releaseOwnQueueHold,
  });
  registerIdleWorkerTool(sink, {
    getSessionContext,
    idleWorker: deps.idleWorker,
  });
  registerEndTeamTool(sink, {
    sessionId: undefined,
    vendorOptions: undefined,
    getSessionContext,
    endTeam: deps.endTeam,
  });
  registerArchiveWorkerTool(sink, {
    captureRosterReceipt: deps.captureRosterReceipt,
    getSessionContext,
    archiveWorker: deps.archiveWorker,
  });
  registerUpdateWorkerTool(sink, {
    captureRosterReceipt: deps.captureRosterReceipt,
    getSessionContext,
    updateWorker: deps.updateWorker,
  });
  registerSetWorkerRuntimeTool(sink, {
    getSessionContext,
    setWorkerRuntime: deps.setWorkerRuntime,
  });
  registerListAvailableModelsTool(sink, {
    getSessionContext,
    listAvailableModels: deps.listAvailableModels,
  });
  registerOrcaDiagnosticTools(sink, deps, getSessionContext);
  if (savedTeams) registerSavedTeamsTools(sink, savedTeams, getSessionContext);

  const bundle: SharedOrcaBundle = { entries: sink.entries, savedTeamCall };
  if (savedTeamsEnabled) pair.withSaved = bundle;
  else pair.withoutSaved = bundle;
  return bundle;
}

function controlErrorPayload(result: { errorCode: string; message: string }) {
  if (result.errorCode === 'HOST_NOT_READY') {
    return errorPayload('HOST_NOT_READY', `${BRAND_NAME} 主进程协同服务尚未就绪。`);
  }
  return errorPayload(result.errorCode, result.message);
}

function resolveLeadSessionContext(getSessionContext: () => OrcaMcpSessionCtx): { sessionId: string } | null {
  const ctx = getSessionContext();
  return typeof ctx.sessionId === 'string' && ctx.sessionId.length > 0
    ? { sessionId: ctx.sessionId }
    : null;
}

function registerOrcaDiagnosticTools(
  sink: XdtHelperToolRegistry,
  deps: OrcaMcpDeps,
  getSessionContext: () => OrcaMcpSessionCtx,
): void {
  sink.register({
    name: 'get_workspace_info',
    category: 'control',
    description:
      'List the current Orca workflow and worker sessions, including whether each worker queue is paused. owns_worktree is true only for a Worker-owned checkout recycled on archive; worktree then includes its path and branch. Inheriting the Lead directory does not grant ownership. execution_devices lists other same-account computers a worker can run on (pass device_id as create_worker.execution_device_id only when supported=true); workers running on another computer carry execution_device. When present, remote_worker_default is the user’s preferred model and effort for new workers on those computers.',
    inputShape: {},
    handler: async () => {
      const ctx = resolveLeadSessionContext(getSessionContext);
      if (!ctx) return errorPayload('LEAD_NOT_SUPPORTED', '当前 session 类型不支持作为 Lead。');
      const receipt = await deps.captureRosterReceipt?.(ctx.sessionId);
      const result = await deps.getWorkspaceInfo({ leadSessionId: ctx.sessionId });
      if (!result.ok) return controlErrorPayload(result);
      if (result.workflow) {
        receipt?.confirmRoster(result.workers.map(({ worker_id, label, role }) => ({ workerId: worker_id, label, role })),
          result.workflow.workflow_id);
      }
      return okPayload({
        workflow: result.workflow,
        ui_capacity: result.ui_capacity,
        worker_count: result.worker_count,
        workers: result.workers,
        ...(result.execution_devices ? { execution_devices: result.execution_devices } : {}),
        ...(result.remote_worker_default ? { remote_worker_default: {
          agent: result.remote_worker_default.agent,
          model: result.remote_worker_default.model,
          effort: result.remote_worker_default.effort ?? null,
          ...(result.remote_worker_default.providerId ? { provider_id: result.remote_worker_default.providerId } : {}),
        } } : {}),
      });
    },
  });

  sink.register({
    name: 'worker_status',
    category: 'control',
    description: 'EMERGENCY DIAGNOSTIC ONLY — do NOT use for normal polling. The worker will automatically notify you when done. If you call this to check "is it done yet," you are doing it wrong. Get worker run status and idle duration.',
    inputShape: {
      worker_id: z.string().min(1).describe('目标 worker 的 worker_id 或 session_id 任一'),
    },
    handler: async ({ worker_id }) => {
      const ctx = resolveLeadSessionContext(getSessionContext);
      if (!ctx) return errorPayload('LEAD_NOT_SUPPORTED', '当前 session 类型不支持作为 Lead。');
      const result = await deps.getWorkerStatus({ leadSessionId: ctx.sessionId, workerId: worker_id });
      if (!result.ok) return controlErrorPayload(result);
      return okPayload({
        worker_id: result.worker_id,
        session_id: result.session_id,
        status: result.status,
        session_status: result.session_status,
        idle_ms: result.idle_ms,
        restored_from_storage: result.restored_from_storage,
        activity_phase: result.activity_phase ?? null,
        waiting_for_user: result.waiting_for_user ?? null,
        interaction_kind: result.interaction_kind ?? null,
      });
    },
  });

  sink.register({
    name: 'read_worker',
    category: 'control',
    description: 'EMERGENCY DIAGNOSTIC ONLY — do NOT use for normal polling. The worker will automatically send its output when done. If you call this to check "is it done yet," you are doing it wrong. Get captured final assistant output from a worker session. Returns the latest captured assistant output; if the worker was just re-dispatched and has not produced new output yet, this may be the previous task\'s result — check status / session_status / idle_ms to judge freshness.',
    inputShape: {
      worker_id: z.string().min(1).describe('目标 worker 的 worker_id 或 session_id 任一'),
    },
    handler: async ({ worker_id }) => {
      const ctx = resolveLeadSessionContext(getSessionContext);
      if (!ctx) return errorPayload('LEAD_NOT_SUPPORTED', '当前 session 类型不支持作为 Lead。');
      const result = await deps.readWorker({ leadSessionId: ctx.sessionId, workerId: worker_id });
      if (!result.ok) return controlErrorPayload(result);
      return okPayload({
        worker_id: result.worker_id,
        session_id: result.session_id,
        status: result.status,
        session_status: result.session_status,
        idle_ms: result.idle_ms,
        restored_from_storage: result.restored_from_storage,
        result: result.result,
        activity_phase: result.activity_phase ?? null,
        waiting_for_user: result.waiting_for_user ?? null,
        interaction_kind: result.interaction_kind ?? null,
        turnError: result.turnError ?? null,
      });
    },
  });
  const readReport = deps.readReport;
  if (readReport) {
    sink.register({
      name: 'read_report',
      category: 'control',
      description: 'Read the full text of one worker report by the report_id in its notice. Use only when the summary is not enough; pages by offset.',
      inputShape: {
        report_id: z.string().min(1).max(256),
        offset: z.number().int().nonnegative().optional().describe('next_offset from the previous page'),
      },
      handler: async ({ report_id, offset }) => {
        const ctx = resolveLeadSessionContext(getSessionContext);
        if (!ctx) return errorPayload('LEAD_NOT_SUPPORTED', '当前 session 类型不支持作为 Lead。');
        const result = await readReport({ leadSessionId: ctx.sessionId, reportId: report_id, offset: offset ?? 0 });
        if (!result.ok) return controlErrorPayload(result);
        return okPayload(result.page);
      },
    });
  }
}

function jsonTextResult(payload: Record<string, unknown>, isError = false) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
    ...(isError ? { isError: true } : {}),
  };
}

function schemaToJson(schema: z.ZodType) {
  return z.toJSONSchema(schema, { target: 'draft-7', io: 'input' });
}

export function createOrcaMcpServer(
  deps: OrcaMcpDeps,
  ctx: OrcaMcpSessionCtx,
  options?: OrcaMcpServerOptions,
): McpServer {
  const server = new McpServer({
    name: 'cindy_orca',
    version: '1.0.0',
  });
  const serverInstance = randomUUID();

  const savedTeamsEnabled = Boolean(deps.savedTeams && deps.isSavedTeamsSupported?.() !== false);
  const shared = getSharedOrcaBundle(deps, savedTeamsEnabled);
  const workerOnly = options?.workerOnly ?? deps.workerOnly ?? false;
  const progressiveDisclosure = options?.progressiveDisclosure ?? deps.progressiveDisclosure ?? false;

  const invokeEntry = (
    entry: CollectedOrcaTool,
    args: Record<string, unknown>,
    extra?: SavedTeamRequestIdentity,
  ) =>
    runWithOrcaSessionContext(ctx, () => {
      const invoke = () => shared.savedTeamCall && args.saved_team_id !== undefined &&
        (entry.name === 'start_team' || entry.name === 'create_workers')
        ? shared.savedTeamCall(entry.name, args, extra, serverInstance)
        : withToolCallAuthority(deps.authorizeCall,
          { sessionId: resolveLiziMcpSessionContext(ctx).sessionId, server: 'cindy_orca', tool: entry.name, args },
          () => entry.handler(args, extra?.signal));
      return deps.withInputAttempt ? deps.withInputAttempt(invoke) : invoke();
    });

  if (workerOnly) {
    const steerEntry = shared.entries.find((entry) => entry.name === WORKER_ONLY_TOOL_NAME);
    if (!steerEntry) throw new Error(`Missing Orca worker tool: ${WORKER_ONLY_TOOL_NAME}`);
    server.registerTool(
      steerEntry.name,
      {
        description: steerEntry.description,
        inputSchema: steerEntry.schema,
        ...(steerEntry.annotations ? { annotations: steerEntry.annotations } : {}),
      },
      (args: Record<string, unknown>, extra?: SavedTeamRequestIdentity) => invokeEntry(steerEntry, args, extra),
    );
    return server;
  }

  if (progressiveDisclosure) {
    const listInput = z.strictObject({
      category: z.enum(ORCA_TOOL_CATEGORIES).optional(),
      query: z.string().optional(),
      name: z.string().optional(),
    });
    const callInput = z.strictObject({
      name: z.string().min(1),
      args: z.record(z.string(), z.unknown()).optional(),
    });
    const findEntry = (name: string) => shared.entries.find((entry) => entry.name === name);

    server.registerTool(
      'list_tools',
      {
        description: 'List available Orca tools by category, query, or exact name.',
        inputSchema: listInput,
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ category, query, name }) => {
        if (name !== undefined) {
          const entry = findEntry(name);
          if (!entry) {
            return jsonTextResult(
              {
                ok: false,
                errorCode: 'NOT_FOUND',
                message: `Unknown Orca tool: ${name}`,
                availableCategories: ORCA_TOOL_CATEGORIES,
              },
              true,
            );
          }
          return jsonTextResult({
            ok: true,
            tool: {
              name: entry.name,
              category: entry.category,
              description: entry.description,
              inputSchema: schemaToJson(entry.schema),
              ...(entry.annotations ? { annotations: entry.annotations } : {}),
            },
          });
        }
        if (query !== undefined) {
          const needle = query.toLowerCase();
          return jsonTextResult({
            ok: true,
            tools: shared.entries
              .filter((entry) => (!category || entry.category === category)
                && `${entry.name} ${entry.description}`.toLowerCase().includes(needle))
              .map((entry) => ({
                name: entry.name,
                category: entry.category,
                description: entry.description,
              })),
          });
        }
        if (category !== undefined) {
          return jsonTextResult({
            ok: true,
            tools: shared.entries
              .filter((entry) => entry.category === category)
              .map((entry) => ({
                name: entry.name,
                description: entry.description,
              })),
          });
        }
        return jsonTextResult({
          ok: true,
          categories: ORCA_TOOL_CATEGORIES.map((item) => ({
            name: item,
            tool_count: shared.entries.filter((entry) => entry.category === item).length,
          })),
          next: 'Use category, query, or name to discover a tool, then call_tool with its name and args.',
        });
      },
    );

    server.registerTool(
      'call_tool',
      {
        description: 'Call one discovered Orca tool with validated arguments.',
        inputSchema: callInput,
      },
      async ({ name, args }, extra?: SavedTeamRequestIdentity) => {
        if (name !== name.trim() || name === 'call_tool' || name === 'list_tools') {
          return jsonTextResult(
            { ok: false, errorCode: 'NOT_FOUND', message: `Unknown Orca tool: ${name}` },
            true,
          );
        }
        const entry = findEntry(name);
        if (!entry) {
          return jsonTextResult(
            { ok: false, errorCode: 'NOT_FOUND', message: `Unknown Orca tool: ${name}` },
            true,
          );
        }
        const parsed = entry.schema.safeParse(args ?? {});
        if (!parsed.success) {
          return jsonTextResult(
            {
              ok: false,
              errorCode: 'INVALID_ARGS',
              message: parsed.error.message,
              inputSchema: schemaToJson(entry.schema),
            },
            true,
          );
        }
        return invokeEntry(entry, parsed.data as Record<string, unknown>, extra);
      },
    );

    return server;
  }

  for (const entry of shared.entries) {
    server.registerTool(
      entry.name,
      {
        description: entry.description,
        inputSchema: entry.schema,
        ...(entry.annotations ? { annotations: entry.annotations } : {}),
      },
      (args: Record<string, unknown>, extra?: SavedTeamRequestIdentity) => invokeEntry(entry, args, extra),
    );
  }

  return server;
}
