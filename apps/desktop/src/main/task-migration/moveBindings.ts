import { createHash } from 'node:crypto';
import type { TaskMoveBinding, TaskMoveBindingReason } from '@cindy/device-link';
import {
  isManagedWebhookSource,
  type CreateScheduleInput,
  type Schedule,
} from '@cindy/maker-scheduler';
import {
  MAX_MOVED_SCHEDULES,
  type MovedGoal,
  type MovedBindingTarget,
  type MovedSchedule,
  type RestoredBindings,
  type TaskMoveBindingsBundle,
} from './moveBindingsBundle';
import { getDbClient } from '../localDb/client/current';
import { scheduleHostAccess, pauseScheduleClearingUnread } from '../maker-ipc/schedule';
import { getGoalController } from '../goal-host';
import { TERMINAL_GOAL_STATUSES, type GoalStatusPayload } from '../goal-host/types';
import { bindingStore, executeDetach } from '../im/binding';
import { getImOrchestrator } from '../im/shared/orchestrator';
import { taskMoveImNotice } from '../im/shared/taskMoveNotice';
import { hasOfficialBoundTask } from '../hook-control/taskCards';
import { closeSharedTaskForTask } from '../device-link/sharedTaskRuntime';
import { getSelfDeviceId } from '../device-link';
import { createLogger } from '../logger';

const log = createLogger('task-migration');
const movedGoalPauseReason = 'paused: task moved to this computer';

/** Why an automation cannot go along; null when it can. */
function stayReason(schedule: Schedule): TaskMoveBindingReason | null {
  if (schedule.source === 'bot') return 'teammate';
  if (schedule.executionMode === 'script') return 'script';
  // A Webhook address is this computer's; GitHub App and plugin events follow the account.
  if (schedule.webhookTrigger && !isManagedWebhookSource(schedule.webhookTrigger.source))
    return 'webhook';
  return null;
}

/** Automations acting on these tasks; paused ones go along too, so they never act on a read-only copy. */
async function boundSchedules(sessionIds: string[]): Promise<Schedule[]> {
  const ids = new Set(sessionIds);
  return (await scheduleHostAccess.list().catch(() => [] as Schedule[])).filter(
    (schedule) =>
      !!schedule.targetSessionId &&
      ids.has(schedule.targetSessionId) &&
      (schedule.status === 'active' || schedule.status === 'paused'),
  );
}

async function liveGoal(sessionId: string) {
  const goal = await getGoalController()
    ?.getStatus(sessionId)
    .catch(() => null);
  return goal && !TERMINAL_GOAL_STATUSES.has(goal.status) ? goal : null;
}

interface Found {
  binding: TaskMoveBinding;
  /** The automation's id, for automations. */
  scheduleId?: string;
  /** The member task, for goals. */
  goalSessionId?: string;
  /** Stops it acting on this copy; absent when the input fence is the only stop. */
  pause?: () => Promise<unknown>;
}

/**
 * What keeps acting on a task from this computer and would act on the moved (read-only) copy.
 * Automations and the goal go along with the task; a shared link, an IM conversation and a bot
 * route stay here and pause.
 */
async function find(sessionIds: string[]): Promise<Found[]> {
  const found: Found[] = [];
  for (const schedule of await boundSchedules(sessionIds)) {
    const reason = stayReason(schedule);
    // A paused automation that stays here is already still; it is not news.
    if (reason && schedule.status !== 'active') continue;
    found.push({
      binding: {
        kind: 'schedule',
        ...(schedule.name ? { name: schedule.name } : {}),
        ...(reason ? { reason } : { moves: true as const }),
      },
      scheduleId: schedule.id,
      // A teammate's automation belongs to that teammate; its runs skip the moved task.
      ...(reason === 'teammate' || schedule.status !== 'active'
        ? {}
        : { pause: () => pauseScheduleClearingUnread(schedule.id) }),
    });
  }
  const db = getDbClient();
  for (const sessionId of sessionIds) {
    const goal = await liveGoal(sessionId);
    if (goal)
      found.push({
        binding: { kind: 'goal', moves: true },
        goalSessionId: sessionId,
        pause: () =>
          goal.status === 'paused'
            ? Promise.resolve()
            : (getGoalController()?.pauseGoal(
                sessionId,
                'paused: task moved to another computer',
              ) ?? Promise.resolve()),
      });
    const shared = await db.query<{ id: string }>(
      'SELECT shared_task_id AS id FROM shared_task_events WHERE session_id = ? GROUP BY shared_task_id HAVING max(terminal) = 0',
      [sessionId],
    );
    if (shared.length)
      found.push({
        binding: { kind: 'share' },
        pause: () => closeSharedTaskForTask(sessionId, db),
      });
    const identity = bindingStore.findByTarget(sessionId);
    if (identity)
      found.push({
        binding: { kind: 'im' },
        pause: async () => {
          const { wasAttached } = await executeDetach(identity, 'desktop-revoke');
          // The chat that controlled the task learns where it went (as with a revoke, best effort).
          const notice = wasAttached ? taskMoveImNotice(sessionId) : null;
          const im = notice ? getImOrchestrator(identity.channel)?.adapter.im : undefined;
          if (notice && im)
            await im
              .sendText(identity.userId, notice, { threadTs: identity.scopeKey })
              .catch((error: unknown) =>
                log.warn('task move could not tell the IM chat', {
                  channel: identity.channel,
                  error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
                }),
              );
        },
      });
    if (hasOfficialBoundTask(sessionId)) found.push({ binding: { kind: 'bot-route' } });
  }
  return found;
}

export async function listTaskMoveBindings(sessionIds: string[]): Promise<TaskMoveBinding[]> {
  return (await find(sessionIds)).map((entry) => entry.binding);
}

/** The definition the target creates again; device-relative fields are mapped there. */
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
    ...(schedule.preRunHook ? { preRunHook: schedule.preRunHook } : {}),
    // A new address is made there; GitHub App and plugin sources have none to keep.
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

/** Source, while packing: the automations and goals that go along. */
export async function packTaskMoveBindings(
  sessionIds: string[],
  goalStatusForExport?: (goal: GoalStatusPayload) => MovedGoal['status'],
): Promise<TaskMoveBindingsBundle> {
  const schedules: MovedSchedule[] = [];
  for (const schedule of await boundSchedules(sessionIds)) {
    if (stayReason(schedule)) continue;
    if (schedules.length >= MAX_MOVED_SCHEDULES) break;
    schedules.push({
      id: schedule.id,
      sessionId: schedule.targetSessionId!,
      paused: schedule.status !== 'active',
      ...(schedule.status === 'active' && !schedule.recurring && !schedule.manual &&
        schedule.lastFiredAt === undefined && schedule.nextFireAt !== undefined
        ? { pendingFireAt: schedule.nextFireAt } : {}),
      input: portableInput(schedule),
    });
  }
  const goals: MovedGoal[] = [];
  for (const sessionId of sessionIds) {
    const goal = await liveGoal(sessionId);
    if (!goal) continue;
    goals.push({
      sessionId,
      objective: goal.objective,
      status: goalStatusForExport?.(goal) ?? goal.status,
      budgetTokens: goal.budgetTokens,
      maxTurns: goal.maxTurns,
      noProgressLimit: goal.noProgressLimit,
      turnsUsed: goal.turnsUsed,
      tokensUsed: goal.tokensUsed,
      startedAt: goal.startedAt,
    });
  }
  return { schedules, goals };
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Where the source's folder is on this computer, for paths inside the task's project. */
export interface MovedFolders {
  from: string;
  to: string;
}
function mapPath(value: string | undefined, folders: MovedFolders): string | undefined {
  if (!value) return undefined;
  if (value === folders.from) return folders.to;
  for (const sep of ['/', '\\'])
    if (value.startsWith(folders.from + sep))
      return folders.to + value.slice(folders.from.length);
  // Another folder of the source computer means nothing here.
  return undefined;
}
/** A check script inside the project moves with it; plugin Skill paths are remapped on create. */
function mapCommand(command: string, folders: MovedFolders): string {
  if (folders.from.length < 2 || folders.from === folders.to) return command;
  return command.replace(
    new RegExp(`${escapeRegExp(folders.from)}(?=[/\\\\'"\\s]|$)`, 'g'),
    () => folders.to,
  );
}

/** The input the target creates: a fixed set of fields, bound to the moved task here. */
function targetInput(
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
    'preRunHook', 'webhookTrigger', 'primaryHostKey', 'preRunPlugin', 'notify', 'expireAt',
  ];
  const next: Record<string, unknown> = {};
  for (const key of allowed) if (input[key as keyof typeof input] !== undefined) next[key] = input[key as keyof typeof input];
  // The source's own folders and this computer's id mean something else here.
  next.workingDir = mapPath(input.workingDir, folders);
  next.inheritedProjectDir = mapPath(input.inheritedProjectDir, folders);
  if (next.workingDir === undefined) delete next.workingDir;
  if (next.inheritedProjectDir === undefined) delete next.inheritedProjectDir;
  if (selfDeviceId && input.modelAgentDeviceId === selfDeviceId) next.modelAgentDeviceId = '';
  if (selfDeviceId && input.agentDeviceId === selfDeviceId) delete next.agentDeviceId;
  const hook = input.preRunHook;
  if (hook && typeof hook === 'object' && typeof hook.command === 'string')
    next.preRunHook = { ...hook, command: mapCommand(hook.command, folders) };
  if (input.webhookTrigger && typeof input.webhookTrigger === 'object') {
    const { endpointId: _endpointId, ...trigger } = input.webhookTrigger as Record<string, unknown>;
    next.webhookTrigger = trigger;
  }
  next.targetSessionId = targetSessionId;
  return next as unknown as CreateScheduleInput;
}

async function engineKindOf(sessionId: string) {
  const row = await getDbClient().queryOne<{ agentKind: string | null }>(
    'SELECT agent_kind AS agentKind FROM sessions WHERE id = ?',
    [sessionId],
  );
  const kind = row?.agentKind ?? 'cc';
  return kind === 'cc' ? ('claude-code' as const) : (kind as 'codex' | 'pi' | 'acp');
}

/**
 * Target, when the moved task arrives: creates its automations and goal here, bound to the task
 * here. Idempotent by source automation identity and target task; an existing goal is kept.
 * Never throws; what failed stays paused on the source.
 */
export async function restoreTaskMoveBindings(
  bundle: TaskMoveBindingsBundle,
  members: ReadonlyMap<string, MovedBindingTarget>,
): Promise<RestoredBindings> {
  const restored: RestoredBindings = { schedules: [], goals: [] };
  const self = (() => {
    try {
      return getSelfDeviceId();
    } catch {
      return null;
    }
  })();
  for (const moved of bundle.schedules) {
    const target = members.get(moved.sessionId);
    if (!target?.folders) continue;
    const { sessionId: targetSessionId, folders } = target;
    try {
      const input = targetInput(moved.input as Record<string, unknown>, targetSessionId, folders, self);
      const digest = createHash('sha256').update(JSON.stringify([targetSessionId, moved.id])).digest('hex');
      await scheduleHostAccess.restoreMoved(input, {
        id: 'task-move-' + digest,
        paused: moved.paused,
        ...(moved.pendingFireAt !== undefined ? { pendingFireAt: moved.pendingFireAt } : {}),
      });
      restored.schedules.push(moved.id);
    } catch (error) {
      log.warn('moved task could not set up an automation here', {
        error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });
    }
  }
  const goals = getGoalController();
  for (const moved of bundle.goals) {
    const sessionId = members.get(moved.sessionId)?.sessionId;
    if (!sessionId || !goals) continue;
    try {
      const now = Date.now();
      const imported = await goals.importMovedGoal({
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
        lastReason: movedGoalPauseReason,
        agentKind: await engineKindOf(sessionId),
        startedAt: moved.startedAt,
        updatedAt: now,
      });
      const existing = imported ? null : await goals.getStatus(sessionId);
      if (imported || (
        existing?.status === 'paused' && existing.lastReason === movedGoalPauseReason &&
        existing.startedAt === moved.startedAt && existing.objective === moved.objective
      )) restored.goals.push(moved.sessionId);
    } catch (error) {
      log.warn('moved task could not set up its goal here', {
        error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });
    }
  }
  return restored;
}

/** Target, once the moved task continues by itself: its goals that were running run on. */
export async function resumeMovedGoals(sessionIds: string[]): Promise<void> {
  const goals = getGoalController();
  if (!goals) return;
  for (const sessionId of sessionIds) {
    try {
      const goal = await goals.getStatus(sessionId);
      if (goal?.status === 'paused' && goal.lastReason === movedGoalPauseReason) {
        await goals.resumeGoal(sessionId, { auto: true });
      }
    } catch (error) {
      log.warn('moved task could not resume its goal', {
        error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });
    }
  }
}

/**
 * Source, once the target has the task: removes the automations the target set up again, pauses
 * the goal it took over, and pauses what stays here. One failure never stops the others.
 */
export async function settleTaskMoveBindings(
  sessionIds: string[],
  restored: RestoredBindings | undefined,
): Promise<{ moved: TaskMoveBinding[]; paused: TaskMoveBinding[] }> {
  const moved: TaskMoveBinding[] = [];
  const paused: TaskMoveBinding[] = [];
  const schedulesThere = new Set(restored?.schedules ?? []);
  const goalsThere = new Set(restored?.goals ?? []);
  const warn = (kind: string, error: unknown) =>
    log.warn('task move could not settle a binding', {
      kind,
      error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    });
  for (const entry of await find(sessionIds)) {
    const { binding } = entry;
    const there =
      binding.moves &&
      (entry.scheduleId ? schedulesThere.has(entry.scheduleId) : goalsThere.has(entry.goalSessionId!));
    if (there) {
      try {
        if (entry.scheduleId) await scheduleHostAccess.delete(entry.scheduleId);
        else await entry.pause?.();
      } catch (error) {
        warn(binding.kind, error);
        // Runs of an automation left here skip the moved task (runner), so it does no harm.
        await Promise.resolve(entry.pause?.()).catch(() => undefined);
      }
      moved.push(binding);
      continue;
    }
    // A teammate's routine is not ours to pause; its runs skip the moved task.
    if (binding.reason === 'teammate') continue;
    try {
      await entry.pause?.();
      const { moves: _moves, ...stays } = binding;
      paused.push(binding.moves ? { ...stays, reason: 'failed' } : stays);
    } catch (error) {
      warn(binding.kind, error);
    }
  }
  return { moved, paused };
}
