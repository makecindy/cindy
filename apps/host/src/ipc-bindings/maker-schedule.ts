import type { ScheduleTemplate, TemplateParameter } from '@cindy/maker-scheduler';
import {
  resolveScriptCapabilityStatusesFromGhostStates, type GhostStateSnapshot,
} from '../../../desktop/src/main/scheduler-host/script-capability-status.js';
import { rewrapSchedulerError } from '../../../desktop/src/main/maker-ipc/scheduleOperationsCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { MAKER_SCHEDULE_PATCH_CLEAR_KEYS, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { HostReplyScopeClaim } from '../assembly/context.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { captureReplyIdentity } from '../assembly/reply-scope.js';
import { runWithScheduleSignal } from '../agent/scheduler-call-context.js';
import type { HostIpcBinding, HostIpcHandlerContext, HostIpcResultFields, ResultFields } from './index.js';

export interface MakerScheduleDeps {
  assertWritable(): void;
  isOwnerCurrent(ingress: HostIpcOwnerStamp): boolean;
  isOwnerBoundaryPending(): boolean;
  getScheduleGhosts?(): { ownerId: string; readScheduleGhosts(): readonly GhostStateSnapshot[] | null } | null;
  getScheduleOperations(access: 'read' | 'write'): Record<string, (...args: unknown[]) => unknown> | null;
}

const OWNER_CHANGED = 'Scheduled session owner changed';
const NOT_READY = 'Host scheduler is not ready';

const SCHEDULE_FIELDS = {
  id: 'required', name: 'required', prompt: 'required', kind: 'required', cronExpr: 'required',
  timezone: 'required', recurring: 'required', manual: 'required', agentKind: 'required',
  workspaceKind: 'required', useWorktree: 'required', notify: 'required', status: 'required',
  createdAt: 'required', updatedAt: 'required',
  jobType: 'optional', jobConfig: 'optional', source: 'optional', projectConfigId: 'optional',
  intervalMs: 'optional', modelAgentKind: 'optional', agentDeviceId: 'optional',
  modelAgentDeviceId: 'optional', model: 'optional', providerId: 'optional', effort: 'optional',
  modelGroup: 'optional', fastMode: 'optional', workingDir: 'optional',
  inheritedProjectDir: 'optional', targetSessionId: 'optional', persistentSession: 'optional',
  silentWhenIdle: 'optional', executionMode: 'optional', lifecycle: 'optional', primaryHostKey: 'optional',
  lastFiredAt: 'optional', lastFinishedAt: 'optional', nextFireAt: 'optional',
  expireAt: 'optional', scheduleRevision: 'optional',
  scriptConfig: 'optional', residentConfig: 'optional', prTrigger: 'optional', preRunHook: 'optional',
  webhookTrigger: 'optional', preRunPlugin: 'optional', residentExecutor: 'optional',
} as const;
const RESIDENT_EXECUTOR_FIELDS = { state: 'required', startedAt: 'optional', restartCount: 'optional' } as const;

const RESIDENT_STATUS_FIELDS = { state: 'required', startedAt: 'required', restartCount: 'required', memoryMb: 'required', lastError: 'required', pid: 'required' } as const;

const NOTIFY_FIELDS = { desktop: 'required', feishu: 'required', wecomGroup: 'optional' } as const;

const RUN_FIELDS = {
  id: 'required', scheduleId: 'required', firedAt: 'required', status: 'required',
  sessionId: 'optional', finishedAt: 'optional', errorMsg: 'optional', failureRecovered: 'optional',
  costUsd: 'optional', estimatedValueUsd: 'optional', totalTokens: 'optional',
  costAttribution: 'optional', resultText: 'optional', triggerSource: 'optional',
  readAt: 'optional', heartbeatAt: 'optional', feishuNeedsConfirmation: 'optional',
  completionNotificationRequested: 'optional', mrObservation: 'optional',
  costMoney: 'optional', estimatedValueMoney: 'optional', estimatedValueAmounts: 'optional',
  preRunHookResult: 'optional',
} as const;

const SIDEBAR_RUN_FIELDS = {
  runId: 'required', scheduleId: 'required', scheduleName: 'required',
  scheduleStatus: 'required', status: 'required',
  scheduleSource: 'optional', nextFireAt: 'optional', workingDir: 'optional',
  projectConfigId: 'optional', sessionId: 'optional', costAttribution: 'optional',
  readAt: 'optional', firedAt: 'optional', finishedAt: 'optional',
  canSwitchPluginEngine: 'optional', failureKind: 'optional', preRunBlocked: 'optional',
  preRunTransientQuiet: 'optional', errorMsg: 'optional', failureRecovered: 'optional',
  missingPlugin: 'optional', prCheckDiagnosis: 'optional',
} as const;

const POLICY_FIELDS = { runId: 'required', sessionId: 'optional', silenced: 'required' } as const;

const INFLIGHT_RUN_FIELDS = {
  scheduleId: 'required', runId: 'required', source: 'required', startedAt: 'required',
  phase: 'required', lastProgressAt: 'required',
  scheduleName: 'optional', executionMode: 'optional', slotWaitMs: 'optional',
} as const;

const WAITING_FIELDS = { scheduleId: 'required', scheduleName: 'required', waitingSince: 'required' } as const;

const DEFERRED_FIELDS = {
  scheduleId: 'required', scheduleName: 'required', count: 'required', firstAt: 'required',
  targetSessionId: 'optional', lastReason: 'optional',
} as const;

const RUNTIME_FIELDS = {
  schedulerInstanceId: 'required', inFlight: 'required', slotsInUse: 'required',
  maxConcurrentRuns: 'required', inFlightRuns: 'required', waitingSchedules: 'required',
  processId: 'optional', deferredSchedules: 'optional',
} as const;

const RUN_NOW_FIELDS = { runId: 'required', deferred: 'optional', silenced: 'optional' } as const;

const GROUP_SCHEDULE_FIELDS = { ...SCHEDULE_FIELDS, groupDelivery: 'optional' } as const;
const GROUP_RUN_FIELDS = { ...RUN_FIELDS, groupNeedsConfirmation: 'optional' } as const;

const TEMPLATE_FIELDS = {
  id: 'required', name: 'required', description: 'required', category: 'required', source: 'required',
  icon: 'optional', prompt: 'optional', cronExpr: 'optional', timezone: 'optional', recurring: 'optional',
  agentKind: 'optional', model: 'optional', providerId: 'optional', effort: 'optional', fastMode: 'optional',
  useWorktree: 'optional', persistentSession: 'optional', silentWhenIdle: 'optional', notify: 'optional',
  parameters: 'optional', capabilities: 'optional', createdAt: 'optional', updatedAt: 'optional',
} as const satisfies ResultFields<ScheduleTemplate>;

const TEMPLATE_PARAMETER_FIELDS = {
  key: 'required', label: 'required', type: 'required', required: 'required',
  default: 'optional', options: 'optional', placeholder: 'optional',
} as const satisfies ResultFields<TemplateParameter>;

export const MAKER_SCHEDULE_READ_REPLY_SCOPE = {
  family: 'maker-schedule',
  replyChannels: [
    'maker:schedule:feishu-delivery',
    'maker:schedule:list-cost-summaries',
    'maker:schedule:list-templates',
    'maker:schedule:script-capability-status',
  ],
  replyScope: (_ctx, channel) => channel === 'maker:schedule:feishu-delivery'
    ? captureReplyIdentity(getCurrentDbClientSnapshot) : captureReplyIdentity(),
} satisfies HostReplyScopeClaim;

const SIDEBAR_INDEX_FIELDS = {
  result: { runs: 'required', inflightRunIds: 'required', inflightPolicies: 'required' },
  'result.runs[]': SIDEBAR_RUN_FIELDS,
  'result.inflightPolicies[]': POLICY_FIELDS,
} as const;

export const MAKER_SCHEDULE_RESULT_FIELDS = {
  'maker:schedule:create': { result: SCHEDULE_FIELDS, 'result.notify': NOTIFY_FIELDS, 'result.residentExecutor': RESIDENT_EXECUTOR_FIELDS },
  'maker:schedule:create:v2': { result: GROUP_SCHEDULE_FIELDS, 'result.notify': NOTIFY_FIELDS, 'result.residentExecutor': RESIDENT_EXECUTOR_FIELDS },
  'maker:schedule:feishu-delivery': { result: { state: 'required' } },
  'maker:schedule:get': { result: SCHEDULE_FIELDS, 'result.notify': NOTIFY_FIELDS, 'result.residentExecutor': RESIDENT_EXECUTOR_FIELDS },
  'maker:schedule:get:v2': { result: GROUP_SCHEDULE_FIELDS, 'result.notify': NOTIFY_FIELDS, 'result.residentExecutor': RESIDENT_EXECUTOR_FIELDS },
  'maker:schedule:get-runtime-state': {
    result: RUNTIME_FIELDS,
    'result.inFlightRuns[]': INFLIGHT_RUN_FIELDS,
    'result.waitingSchedules[]': WAITING_FIELDS,
    'result.deferredSchedules[]': DEFERRED_FIELDS,
  },
  'maker:schedule:group-delivery': {
    result: { state: 'required', name: 'optional', senderName: 'optional', sender: 'optional', reason: 'optional', token: 'optional' },
  },
  'maker:schedule:group-delivery-targets': {
    'result[]': { id: 'required', name: 'required', assistantEnabled: 'required', eligibleBuddies: 'required' },
    'result[].eligibleBuddies[]': { botId: 'required', name: 'required' },
  },
  'maker:schedule:list': { 'result[]': SCHEDULE_FIELDS, 'result[].notify': NOTIFY_FIELDS, 'result[].residentExecutor': RESIDENT_EXECUTOR_FIELDS },
  'maker:schedule:list:v2': { 'result[]': GROUP_SCHEDULE_FIELDS, 'result[].notify': NOTIFY_FIELDS, 'result[].residentExecutor': RESIDENT_EXECUTOR_FIELDS },
  'maker:schedule:list-templates': {
    'result[]': TEMPLATE_FIELDS,
    'result[].notify': NOTIFY_FIELDS,
    'result[].parameters[]': TEMPLATE_PARAMETER_FIELDS,
  },
  'maker:schedule:script-capability-status': {
    result: { statuses: 'required' },
    'result.statuses[]': { capability: 'required', state: 'required', ghostName: 'optional' },
  },
  'maker:schedule:list-runs': { 'result[]': RUN_FIELDS },
  'maker:schedule:list-runs:v2': { 'result[]': GROUP_RUN_FIELDS },
  'maker:schedule:list-sidebar-index-runs': SIDEBAR_INDEX_FIELDS,
  'maker:schedule:list-sidebar-index-runs:v2': {
    ...SIDEBAR_INDEX_FIELDS,
    'result.runs[]': { ...SIDEBAR_RUN_FIELDS, precheckContext: 'optional' },
  },
  'maker:schedule:pause': { result: SCHEDULE_FIELDS, 'result.notify': NOTIFY_FIELDS, 'result.residentExecutor': RESIDENT_EXECUTOR_FIELDS },
  'maker:schedule:resident-log': { result: { lines: 'required', restartMarkers: 'required' }, 'result.restartMarkers[]': { afterLine: 'required', count: 'required' } },
  'maker:schedule:resident-restart': { result: RESIDENT_STATUS_FIELDS },
  'maker:schedule:resident-status': { result: RESIDENT_STATUS_FIELDS },
  'maker:schedule:resume': { result: SCHEDULE_FIELDS, 'result.notify': NOTIFY_FIELDS, 'result.residentExecutor': RESIDENT_EXECUTOR_FIELDS },
  'maker:schedule:run-now': { result: RUN_NOW_FIELDS },
  'maker:schedule:run-now:v2': { result: RUN_NOW_FIELDS },
  'maker:schedule:update': { result: SCHEDULE_FIELDS, 'result.notify': NOTIFY_FIELDS, 'result.residentExecutor': RESIDENT_EXECUTOR_FIELDS },
  'maker:schedule:update:v2': { result: GROUP_SCHEDULE_FIELDS, 'result.notify': NOTIFY_FIELDS, 'result.residentExecutor': RESIDENT_EXECUTOR_FIELDS },
} as const satisfies HostIpcResultFields;

function assertLocalAdmission(deps: MakerScheduleDeps, ctx: HostIpcHandlerContext, access: 'read' | 'write'): void {
  if (deps.isOwnerBoundaryPending()) throwIpcError('PRECONDITION_FAILED', 'The Host account is changing');
  if (!deps.isOwnerCurrent(ctx.owner)) throwIpcError('PRECONDITION_FAILED', 'The Host account changed');
  if (access === 'write') deps.assertWritable();
  if (ctx.signal.aborted) throw new Error('Request aborted');
}

function restorePatchClears(channel: string, args: readonly unknown[]): readonly unknown[] {
  if (channel !== 'maker:schedule:update') return args;
  const patch = args[1];
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return args;
  const input = patch as Record<string, unknown>;
  if (!MAKER_SCHEDULE_PATCH_CLEAR_KEYS.some(key => input[key] === null)) return args;
  const restored: Record<string, unknown> = { ...input };
  for (const key of MAKER_SCHEDULE_PATCH_CLEAR_KEYS) {
    if (restored[key] === null) restored[key] = undefined;
  }
  const next = [...args];
  next[1] = restored;
  return next;
}

function rethrowScheduleFailure(error: unknown): never {
  if (isIpcError(error)) throw error;
  const message = error instanceof Error ? error.message : String(error);
  if (message === OWNER_CHANGED) throwIpcError('PRECONDITION_FAILED', 'The Host account changed');
  if (message === NOT_READY) throwIpcError('PRECONDITION_FAILED', message);
  if (message === 'Request aborted') throw new Error(message);
  rewrapSchedulerError(error);
}

function legacySchedule(result: unknown): unknown {
  if (!result || typeof result !== 'object') return result;
  const { groupDelivery: _groupDelivery, ...schedule } = result as Record<string, unknown>;
  return schedule;
}

function projectLegacyScheduleResult(channel: string, result: unknown): unknown {
  switch (channel) {
    case 'maker:schedule:create':
    case 'maker:schedule:get':
    case 'maker:schedule:pause':
    case 'maker:schedule:resume':
    case 'maker:schedule:update':
      return legacySchedule(result);
    case 'maker:schedule:list':
      return Array.isArray(result) ? result.map(legacySchedule) : result;
    case 'maker:schedule:list-runs':
      return Array.isArray(result) ? result.map(({ groupNeedsConfirmation: _group, ...run }) => run) : result;
    case 'maker:schedule:list-sidebar-index-runs':
      if (!result || typeof result !== 'object' || !('runs' in result) || !Array.isArray(result.runs)) return result;
      return { ...result, runs: result.runs.map(({ precheckContext: _context, ...run }) => run) };
    default:
      return result;
  }
}

function bindChannel(deps: MakerScheduleDeps, channel: string, access: 'read' | 'write'): HostIpcBinding {
  return async (args, ctx) => {
    assertLocalAdmission(deps, ctx, access);
    const operations = deps.getScheduleOperations(access);
    const operation = channel.endsWith(':v2') && channel !== 'maker:schedule:run-now:v2'
      ? channel.slice(0, -3) : channel;
    const handler = operations?.[operation];
    if (typeof handler !== 'function') throwIpcError('PRECONDITION_FAILED', NOT_READY);
    let result: unknown;
    try {
      const callArgs = operation === 'maker:schedule:feishu-delivery'
        ? [args[0], ctx.registerReplyCheck] : restorePatchClears(operation, args);
      result = await runWithScheduleSignal(ctx.signal, () => Reflect.apply(handler, undefined, callArgs));
    } catch (error) {
      rethrowScheduleFailure(error);
    }
    if (ctx.signal.aborted) throw new Error('Request aborted');
    if (deps.isOwnerBoundaryPending() || !deps.isOwnerCurrent(ctx.owner)) {
      throwIpcError('PRECONDITION_FAILED', 'The Host account changed');
    }
    return projectLegacyScheduleResult(channel, result);
  };
}

const CHANNELS: readonly (readonly [string, 'read' | 'write'])[] = [
  ['maker:schedule:create', 'write'],
  ['maker:schedule:create:v2', 'write'],
  ['maker:schedule:delete', 'write'],
  ['maker:schedule:delete-run', 'write'],
  ['maker:schedule:feishu-delivery', 'read'],
  ['maker:schedule:get', 'read'],
  ['maker:schedule:get:v2', 'read'],
  ['maker:schedule:get-inflight-count', 'read'],
  ['maker:schedule:get-runtime-state', 'read'],
  ['maker:schedule:get-unread-count', 'read'],
  ['maker:schedule:group-delivery', 'write'],
  ['maker:schedule:group-delivery-targets', 'read'],
  ['maker:schedule:list', 'read'],
  ['maker:schedule:list-templates', 'read'],
  ['maker:schedule:list:v2', 'read'],
  ['maker:schedule:list-runs', 'read'],
  ['maker:schedule:list-runs:v2', 'read'],
  ['maker:schedule:list-sidebar-index-runs', 'read'],
  ['maker:schedule:list-sidebar-index-runs:v2', 'read'],
  ['maker:schedule:mark-all-runs-read', 'write'],
  ['maker:schedule:mark-run-read', 'write'],
  ['maker:schedule:mark-schedule-runs-read', 'write'],
  ['maker:schedule:pause', 'write'],
  ['maker:schedule:resident-log', 'read'],
  ['maker:schedule:resident-restart', 'write'],
  ['maker:schedule:resident-status', 'read'],
  ['maker:schedule:resume', 'write'],
  ['maker:schedule:run-now', 'write'],
  ['maker:schedule:run-now:v2', 'write'],
  ['maker:schedule:update', 'write'],
  ['maker:schedule:update:v2', 'write'],
];

export function makerScheduleIpcBindings(deps: MakerScheduleDeps): Record<string, HostIpcBinding> {
  const bindings: Record<string, HostIpcBinding> = {};
  for (const [channel, access] of CHANNELS) bindings[channel] = bindChannel(deps, channel, access);
  bindings['maker:schedule:list-cost-summaries'] = (_args, ctx) => {
    assertLocalAdmission(deps, ctx, 'read');
    return [];
  };
  bindings['maker:schedule:script-capability-status'] = (_args, ctx) => {
    assertLocalAdmission(deps, ctx, 'read');
    const runtime = deps.getScheduleGhosts?.() ?? null;
    if (runtime && runtime.ownerId !== ctx.owner.dataOwnerId) {
      throwIpcError('PRECONDITION_FAILED', 'The Host account changed');
    }
    ctx.registerReplyCheck?.(() => (deps.getScheduleGhosts?.() ?? null) === runtime);
    const readStatuses = () => {
      const ghosts = runtime?.readScheduleGhosts();
      return ghosts ? resolveScriptCapabilityStatusesFromGhostStates(ghosts) : [];
    };
    if (!ctx.checkBeforeReply) return { statuses: readStatuses() };
    const result: { statuses: ReturnType<typeof readStatuses> } = { statuses: [] };
    ctx.checkBeforeReply(async () => () => {
      result.statuses = readStatuses();
    });
    return result;
  };
  return bindings;
}
