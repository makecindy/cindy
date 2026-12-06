/**
 * Host IPC bindings for the maker-schedule registry family: the scheduler core
 * the Automations page drives in client mode.
 *
 * Every handler runs the shared desktop operation map built by
 * createScheduleOperations on the Host scheduler (see agent/scheduler.ts
 * localOperations). This file adds only the local-client admission the generic
 * route cannot express:
 *
 * - the ingress owner stamp must still be the active owner before and after the
 *   call, and the account must not be mid-switch;
 * - write channels pass assertWritable (profileHold => typed error, no write);
 * - a request whose client disconnected returns ABORTED instead of data.
 *
 * The remote device-link path keeps its own stricter wrapper (same-account
 * controller, no shared task, refuseWhileHeld) and its public-source rule; this
 * binding is never reachable from it.
 */

import { rewrapSchedulerError } from '../../../desktop/src/main/maker-ipc/scheduleOperationsCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { MAKER_SCHEDULE_PATCH_CLEAR_KEYS, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { runWithScheduleSignal } from '../agent/scheduler-call-context.js';
import type { HostIpcBinding, HostIpcHandlerContext, HostIpcResultFields } from './index.js';

export interface MakerScheduleDeps {
  assertWritable(): void;
  isOwnerCurrent(ingress: HostIpcOwnerStamp): boolean;
  isOwnerBoundaryPending(): boolean;
  /**
   * Host scheduler operations for this access, or null while the scheduler is not
   * composed yet. Writes get the map that re-checks profileHold before touching SQLite.
   */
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
  silentWhenIdle: 'optional', executionMode: 'optional', primaryHostKey: 'optional',
  lastFiredAt: 'optional', lastFinishedAt: 'optional', nextFireAt: 'optional',
  expireAt: 'optional', scheduleRevision: 'optional',
  scriptConfig: 'optional', prTrigger: 'optional', preRunHook: 'optional',
  webhookTrigger: 'optional', preRunPlugin: 'optional',
} as const;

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

export const MAKER_SCHEDULE_RESULT_FIELDS = {
  'maker:schedule:create': { result: SCHEDULE_FIELDS, 'result.notify': NOTIFY_FIELDS },
  'maker:schedule:create:v2': { result: GROUP_SCHEDULE_FIELDS, 'result.notify': NOTIFY_FIELDS },
  'maker:schedule:get': { result: SCHEDULE_FIELDS, 'result.notify': NOTIFY_FIELDS },
  'maker:schedule:get:v2': { result: GROUP_SCHEDULE_FIELDS, 'result.notify': NOTIFY_FIELDS },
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
  'maker:schedule:list': { 'result[]': SCHEDULE_FIELDS, 'result[].notify': NOTIFY_FIELDS },
  'maker:schedule:list:v2': { 'result[]': GROUP_SCHEDULE_FIELDS, 'result[].notify': NOTIFY_FIELDS },
  'maker:schedule:list-runs': { 'result[]': RUN_FIELDS },
  'maker:schedule:list-runs:v2': { 'result[]': GROUP_RUN_FIELDS },
  'maker:schedule:list-sidebar-index-runs': {
    result: { runs: 'required', inflightRunIds: 'required', inflightPolicies: 'required' },
    'result.runs[]': SIDEBAR_RUN_FIELDS,
    'result.inflightPolicies[]': POLICY_FIELDS,
  },
  'maker:schedule:pause': { result: SCHEDULE_FIELDS, 'result.notify': NOTIFY_FIELDS },
  'maker:schedule:resume': { result: SCHEDULE_FIELDS, 'result.notify': NOTIFY_FIELDS },
  'maker:schedule:run-now': { result: RUN_NOW_FIELDS },
  'maker:schedule:update': { result: SCHEDULE_FIELDS, 'result.notify': NOTIFY_FIELDS },
  'maker:schedule:update:v2': { result: GROUP_SCHEDULE_FIELDS, 'result.notify': NOTIFY_FIELDS },
} as const satisfies HostIpcResultFields;

/** Owner/boundary checks shared by every channel; the route already pinned the ingress stamp. */
function assertLocalAdmission(deps: MakerScheduleDeps, ctx: HostIpcHandlerContext, access: 'read' | 'write'): void {
  if (deps.isOwnerBoundaryPending()) throwIpcError('PRECONDITION_FAILED', 'The Host account is changing');
  if (!deps.isOwnerCurrent(ctx.owner)) throwIpcError('PRECONDITION_FAILED', 'The Host account changed');
  if (access === 'write') deps.assertWritable();
  // A disconnected client sees ABORTED (the route maps an aborted request to 499).
  if (ctx.signal.aborted) throw new Error('Request aborted');
}

/**
 * The desktop proxy writes an own undefined on an opted-in patch field as null so
 * JSON keeps the key. Restore those keys to own undefined before the shared
 * operation, exactly as the desktop in-process IPC call receives them: a value
 * that never changed must compare equal to the stored one, or an unrelated edit
 * would look like a model-route change. prTrigger is not opted in, so an explicit
 * null there still means "disabled" and survives untouched.
 */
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

/** Stable, typed failures for account switches and a not-ready scheduler. */
function rethrowScheduleFailure(error: unknown): never {
  if (isIpcError(error)) throw error;
  const message = error instanceof Error ? error.message : String(error);
  if (message === OWNER_CHANGED) throwIpcError('PRECONDITION_FAILED', 'The Host account changed');
  if (message === NOT_READY) throwIpcError('PRECONDITION_FAILED', message);
  // Plain abort marker: the route maps it to ABORTED (499), not INTERNAL.
  if (message === 'Request aborted') throw new Error(message);
  rewrapSchedulerError(error);
}

function legacySchedule(result: unknown): unknown {
  if (!result || typeof result !== 'object') return result;
  const { groupDelivery: _groupDelivery, ...schedule } = result as Record<string, unknown>;
  return schedule;
}

/**
 * Resident lifecycle and resident config are engine and storage foundation: no
 * registered window contract declares them yet, and adding them to one would
 * change its fingerprint and lock out every window built before this feature.
 * A row that carries them is projected back out before it leaves the Host, so
 * the Automations page keeps receiving exactly the shape it receives from a
 * Host that predates it and the contract checker never sees an unknown key.
 */
function withoutResidentFields(result: unknown): unknown {
  if (Array.isArray(result)) return result.map(withoutResidentFields);
  if (!result || typeof result !== 'object') return result;
  const { lifecycle: _lifecycle, residentConfig: _residentConfig, ...schedule } = result as Record<string, unknown>;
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
    default:
      return result;
  }
}

function bindChannel(deps: MakerScheduleDeps, channel: string, access: 'read' | 'write'): HostIpcBinding {
  return async (args, ctx) => {
    assertLocalAdmission(deps, ctx, access);
    const operations = deps.getScheduleOperations(access);
    const operation = channel.endsWith(':v2') ? channel.slice(0, -3) : channel;
    const handler = operations?.[operation];
    if (typeof handler !== 'function') throwIpcError('PRECONDITION_FAILED', NOT_READY);
    let result: unknown;
    try {
      // The readiness wait reads this store to stop when the caller disconnects.
      const callArgs = restorePatchClears(operation, args);
      result = await runWithScheduleSignal(ctx.signal, () => Reflect.apply(handler, undefined, callArgs));
    } catch (error) {
      rethrowScheduleFailure(error);
    }
    if (ctx.signal.aborted) throw new Error('Request aborted');
    // Both reads and writes: a call that straddled a switch must not return the
    // previous account's data to the window that now shows the next account.
    if (deps.isOwnerBoundaryPending() || !deps.isOwnerCurrent(ctx.owner)) {
      throwIpcError('PRECONDITION_FAILED', 'The Host account changed');
    }
    return withoutResidentFields(projectLegacyScheduleResult(channel, result));
  };
}

const CHANNELS: readonly (readonly [string, 'read' | 'write'])[] = [
  ['maker:schedule:create', 'write'],
  ['maker:schedule:create:v2', 'write'],
  ['maker:schedule:delete', 'write'],
  ['maker:schedule:delete-run', 'write'],
  ['maker:schedule:get', 'read'],
  ['maker:schedule:get:v2', 'read'],
  ['maker:schedule:get-inflight-count', 'read'],
  ['maker:schedule:get-runtime-state', 'read'],
  ['maker:schedule:get-unread-count', 'read'],
  ['maker:schedule:group-delivery', 'write'],
  ['maker:schedule:group-delivery-targets', 'read'],
  ['maker:schedule:list', 'read'],
  ['maker:schedule:list:v2', 'read'],
  ['maker:schedule:list-runs', 'read'],
  ['maker:schedule:list-runs:v2', 'read'],
  ['maker:schedule:list-sidebar-index-runs', 'read'],
  ['maker:schedule:mark-all-runs-read', 'write'],
  ['maker:schedule:mark-run-read', 'write'],
  ['maker:schedule:mark-schedule-runs-read', 'write'],
  ['maker:schedule:pause', 'write'],
  ['maker:schedule:resume', 'write'],
  ['maker:schedule:run-now', 'write'],
  ['maker:schedule:update', 'write'],
  ['maker:schedule:update:v2', 'write'],
];

export function makerScheduleIpcBindings(deps: MakerScheduleDeps): Record<string, HostIpcBinding> {
  const bindings: Record<string, HostIpcBinding> = {};
  for (const [channel, access] of CHANNELS) bindings[channel] = bindChannel(deps, channel, access);
  return bindings;
}
