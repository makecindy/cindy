import { createHash } from 'node:crypto';
import path from 'node:path';
import type { TaskMoveBinding, TaskMoveBindingReason } from '@cindy/device-link';
import {
  isManagedWebhookSource,
  type CreateScheduleInput,
  type Schedule,
} from '@cindy/maker-scheduler';
import type { GoalState, GoalStatusPayload } from '../goal-host/types';
import {
  MAX_MOVED_SCHEDULES,
  type MovedGoal,
  type MovedSchedule,
  type TaskMoveBindingsBundle,
} from './moveBindingsBundle';
import {
  goalDigest,
  scheduleDigest,
  type TaskMoveBindingBasis,
  type TaskMoveScheduleBasis,
} from './moveBindingsBasisCore';

export type ScheduleStayReason = Exclude<TaskMoveBindingReason, 'failed'> | 'group-delivery';

export const MOVED_HERE_GOAL_REASON = 'paused: task moved to this computer';
export const MOVED_AWAY_GOAL_REASON = 'paused: task moved to another computer';

export function scheduleStayReason(
  schedule: Pick<Schedule, 'source'> &
    Pick<CreateScheduleInput, 'executionMode' | 'preRunHook' | 'webhookTrigger' | 'groupDelivery'>,
): ScheduleStayReason | null {
  if (schedule.source === 'bot') return 'teammate';
  if (schedule.executionMode === 'script' || schedule.preRunHook != null) return 'script';
  if (schedule.groupDelivery != null) return 'group-delivery';
  if (schedule.webhookTrigger && !isManagedWebhookSource(schedule.webhookTrigger.source))
    return 'webhook';
  return null;
}

export function boundSchedule(schedule: Schedule, sessionIds: ReadonlySet<string>) {
  return !!schedule.targetSessionId && sessionIds.has(schedule.targetSessionId) &&
    (schedule.status === 'active' || schedule.status === 'paused');
}

export function scheduleMoveBinding(schedule: Schedule): TaskMoveBinding | null {
  const reason = scheduleStayReason(schedule);
  if (reason && schedule.status !== 'active') return null;
  return {
    kind: 'schedule',
    ...(schedule.name ? { name: schedule.name } : {}),
    ...(reason === null ? { moves: true as const } : reason !== 'group-delivery' ? { reason } : {}),
  };
}

function portableInput(schedule: Schedule): MovedSchedule['input'] {
  const trigger = schedule.webhookTrigger;
  return {
    name: schedule.name,
    prompt: schedule.prompt,
    kind: schedule.kind,
    cronExpr: schedule.cronExpr,
    timezone: schedule.timezone,
    recurring: schedule.recurring,
    manual: schedule.manual,
    ...(schedule.intervalMs !== undefined ? { intervalMs: schedule.intervalMs } : {}),
    agentKind: schedule.agentKind,
    ...(schedule.modelAgentKind ? { modelAgentKind: schedule.modelAgentKind } : {}),
    ...(schedule.modelAgentDeviceId !== undefined
      ? { modelAgentDeviceId: schedule.modelAgentDeviceId }
      : {}),
    ...(schedule.model ? { model: schedule.model } : {}),
    ...(schedule.providerId ? { providerId: schedule.providerId } : {}),
    ...(schedule.agentDeviceId ? { agentDeviceId: schedule.agentDeviceId } : {}),
    ...(schedule.effort ? { effort: schedule.effort } : {}),
    ...(schedule.modelGroup ? { modelGroup: schedule.modelGroup } : {}),
    ...(schedule.fastMode !== undefined ? { fastMode: schedule.fastMode } : {}),
    workspaceKind: schedule.workspaceKind,
    ...(schedule.workingDir ? { workingDir: schedule.workingDir } : {}),
    ...(schedule.inheritedProjectDir ? { inheritedProjectDir: schedule.inheritedProjectDir } : {}),
    useWorktree: schedule.useWorktree,
    ...(schedule.persistentSession !== undefined
      ? { persistentSession: schedule.persistentSession }
      : {}),
    ...(schedule.silentWhenIdle !== undefined ? { silentWhenIdle: schedule.silentWhenIdle } : {}),
    ...(schedule.executionMode ? { executionMode: schedule.executionMode } : {}),
    ...(schedule.prTrigger !== undefined ? { prTrigger: schedule.prTrigger } : {}),
    ...(trigger
      ? {
          webhookTrigger: {
            ...(trigger.events ? { events: trigger.events } : {}),
            ...(trigger.source ? { source: trigger.source } : {}),
            ...(trigger.maxRuns !== undefined ? { maxRuns: trigger.maxRuns } : {}),
          },
        }
      : {}),
    ...(schedule.primaryHostKey ? { primaryHostKey: schedule.primaryHostKey } : {}),
    ...(schedule.preRunPlugin ? { preRunPlugin: schedule.preRunPlugin } : {}),
    notify: schedule.notify,
    ...(schedule.expireAt !== undefined ? { expireAt: schedule.expireAt } : {}),
  };
}

export function movedSchedule(schedule: Schedule): MovedSchedule {
  return {
    id: schedule.id,
    sessionId: schedule.targetSessionId!,
    paused: schedule.status !== 'active',
    ...(schedule.status === 'active' && !schedule.recurring && !schedule.manual &&
      schedule.lastFiredAt === undefined && schedule.nextFireAt !== undefined
      ? { pendingFireAt: schedule.nextFireAt } : {}),
    input: portableInput(schedule),
  };
}

type GoalFields = Pick<GoalState, 'objective' | 'status' | 'budgetTokens' | 'maxTurns' | 'noProgressLimit' |
  'turnsUsed' | 'tokensUsed' | 'startedAt'>;

export function movedGoal(sessionId: string, goal: GoalFields, status: MovedGoal['status'] = goal.status): MovedGoal {
  return {
    sessionId,
    objective: goal.objective,
    status,
    budgetTokens: goal.budgetTokens,
    maxTurns: goal.maxTurns,
    noProgressLimit: goal.noProgressLimit,
    turnsUsed: goal.turnsUsed,
    tokensUsed: goal.tokensUsed,
    startedAt: goal.startedAt,
  };
}

export function packMoveBindings<G extends GoalFields>(
  schedules: readonly Schedule[],
  goals: ReadonlyArray<{ sessionId: string; goal: G }>,
  exportStatus?: (goal: G) => MovedGoal['status'],
): { bundle: TaskMoveBindingsBundle; basis: TaskMoveBindingBasis } {
  const bundle: TaskMoveBindingsBundle = { schedules: [], goals: [] };
  const basis: TaskMoveBindingBasis = { schedules: [], goals: [] };
  for (const schedule of schedules) {
    const reason = scheduleStayReason(schedule);
    const status = schedule.status as TaskMoveScheduleBasis['status'];
    const name = schedule.name ? { name: schedule.name } : {};
    if (reason) {
      if (reason !== 'teammate' && status === 'active')
        basis.schedules.push({ id: schedule.id, digest: scheduleDigest(schedule), status,
          binding: { kind: 'schedule', ...name, ...(reason !== 'group-delivery' ? { reason } : {}) } });
      continue;
    }
    basis.schedules.push({ id: schedule.id, digest: scheduleDigest(schedule), status,
      binding: { kind: 'schedule', ...name, moves: true } });
    if (bundle.schedules.length >= MAX_MOVED_SCHEDULES) continue;
    bundle.schedules.push(movedSchedule(schedule));
  }
  for (const { sessionId, goal } of goals) {
    basis.goals.push({ sessionId, digest: goalDigest({ ...goal, sessionId }) });
    bundle.goals.push(movedGoal(sessionId, goal, exportStatus?.(goal) ?? goal.status));
  }
  return { bundle, basis };
}

export interface MovedFolders {
  from: string;
  to: string;
}

function mapPath(value: string | undefined, folders: MovedFolders): string | undefined {
  if (!value) return undefined;
  if (value === folders.from) return folders.to;
  for (const sep of ['/', '\\'])
    if (value.startsWith(folders.from + sep)) {
      const mapped = folders.to + value.slice(folders.from.length);
      const relative = path.relative(folders.to, mapped);
      if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep))
        throw new Error('Invalid moved schedule folder');
      return mapped;
    }
  return undefined;
}

export function movedScheduleInput(
  raw: Record<string, unknown>,
  targetSessionId: string,
  folders: MovedFolders,
  selfDeviceId: string | null,
): CreateScheduleInput {
  const input = { ...(raw as unknown as MovedSchedule['input']) };
  const allowed: Array<keyof CreateScheduleInput> = [
    'name', 'prompt', 'kind', 'cronExpr', 'timezone', 'recurring', 'manual', 'intervalMs',
    'agentKind', 'modelAgentKind', 'modelAgentDeviceId', 'model', 'providerId', 'agentDeviceId',
    'effort', 'modelGroup', 'fastMode', 'workspaceKind', 'workingDir', 'inheritedProjectDir',
    'useWorktree', 'persistentSession', 'silentWhenIdle', 'executionMode', 'prTrigger',
    'webhookTrigger', 'primaryHostKey', 'preRunPlugin', 'notify', 'expireAt',
  ];
  const next: Record<string, unknown> = {};
  for (const key of allowed) if (input[key as keyof typeof input] !== undefined) next[key] = input[key as keyof typeof input];
  next.workingDir = mapPath(input.workingDir, folders);
  next.inheritedProjectDir = mapPath(input.inheritedProjectDir, folders);
  if (next.workingDir === undefined) delete next.workingDir;
  if (next.inheritedProjectDir === undefined) delete next.inheritedProjectDir;
  if (selfDeviceId && input.modelAgentDeviceId === selfDeviceId) next.modelAgentDeviceId = '';
  if (selfDeviceId && input.agentDeviceId === selfDeviceId) delete next.agentDeviceId;
  if (input.webhookTrigger && typeof input.webhookTrigger === 'object') {
    const { endpointId: _endpointId, ...trigger } = input.webhookTrigger as Record<string, unknown>;
    next.webhookTrigger = trigger;
  }
  next.targetSessionId = targetSessionId;
  return next as unknown as CreateScheduleInput;
}

export function movedScheduleId(targetSessionId: string, movedId: string) {
  return 'task-move-' + createHash('sha256').update(JSON.stringify([targetSessionId, movedId])).digest('hex');
}

export function movedGoalState(
  moved: MovedGoal, sessionId: string, agentKind: GoalState['agentKind'], now: number,
): GoalState {
  return {
    sessionId,
    objective: moved.objective,
    status: 'paused',
    budgetTokens: moved.budgetTokens,
    maxTurns: moved.maxTurns,
    noProgressLimit: moved.noProgressLimit,
    turnsUsed: moved.turnsUsed,
    tokensUsed: moved.tokensUsed,
    noProgressStreak: 0,
    usageResetAt: null,
    networkFirstFailedAt: null,
    networkOnlineAttempts: 0,
    lastReason: MOVED_HERE_GOAL_REASON,
    agentKind,
    startedAt: moved.startedAt,
    updatedAt: now,
  };
}

export function sameMovedGoal(
  existing: Pick<GoalStatusPayload, 'status' | 'lastReason' | 'startedAt' | 'objective'> | null | undefined,
  moved: MovedGoal,
) {
  return existing?.status === 'paused' && existing.lastReason === MOVED_HERE_GOAL_REASON &&
    existing.startedAt === moved.startedAt && existing.objective === moved.objective;
}
