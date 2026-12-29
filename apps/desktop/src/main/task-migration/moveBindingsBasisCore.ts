import { createHash } from 'node:crypto';
import type { TaskMoveBinding } from '@cindy/device-link';
import type { Schedule } from '@cindy/maker-scheduler';
import { TERMINAL_GOAL_STATUSES, type GoalState, type GoalStatusPayload } from '../goal-host/types';

export interface TaskMoveScheduleBasis {
  id: string;
  digest: string;
  status: 'active' | 'paused';
  binding: TaskMoveBinding;
}
export interface TaskMoveGoalBasis {
  sessionId: string;
  digest: string;
}
export interface TaskMoveBindingBasis {
  schedules: TaskMoveScheduleBasis[];
  goals: TaskMoveGoalBasis[];
}

export type MovedScheduleAction = 'delete' | 'pause' | 'keep';
export type MovedScheduleView = 'moved' | 'paused' | null;

const SCHEDULE_RUNTIME_FIELDS = new Set([
  'status', 'updatedAt', 'lastFiredAt', 'lastFinishedAt', 'nextFireAt', 'scheduleRevision',
  'modelSelectionWarning', 'effectiveWorkingDir',
]);
const GOAL_FIELDS = ['sessionId', 'objective', 'budgetTokens', 'maxTurns', 'noProgressLimit', 'startedAt'] as const;
const MAX_BASIS_ITEMS = 10_000;
const BINDING_REASONS: ReadonlySet<string> = new Set(['webhook', 'script', 'failed']);

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map((item) => stableJson(item ?? null)).join(',') + ']';
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return '{' + entries.map(([key, item]) => JSON.stringify(key) + ':' + stableJson(item)).join(',') + '}';
  }
  return JSON.stringify(value ?? null);
}
const digestOf = (value: unknown) => createHash('sha256').update(stableJson(value)).digest('hex');

export function scheduleDigest(schedule: Schedule): string {
  return digestOf(Object.fromEntries(
    Object.entries(schedule).filter(([key]) => !SCHEDULE_RUNTIME_FIELDS.has(key)),
  ));
}

export function goalDigest(goal: Pick<GoalState | GoalStatusPayload, (typeof GOAL_FIELDS)[number]>): string {
  return digestOf(Object.fromEntries(GOAL_FIELDS.map((key) => [key, goal[key]])));
}

export function movedScheduleSettle(
  current: Schedule | null,
  basis: TaskMoveScheduleBasis,
  arrived: boolean,
): { action: MovedScheduleAction; view: MovedScheduleView } {
  if (!current) return { action: 'keep', view: arrived ? 'moved' : null };
  if (current.id !== basis.id || scheduleDigest(current) !== basis.digest)
    return { action: 'keep', view: null };
  if (arrived)
    return current.status === basis.status ? { action: 'delete', view: 'moved' } : { action: 'keep', view: null };
  if (current.status === 'active') return { action: 'pause', view: 'paused' };
  return { action: 'keep', view: current.status === 'paused' ? 'paused' : null };
}

export function movedGoalMatches(
  current: GoalState | GoalStatusPayload | null,
  basis: TaskMoveGoalBasis,
): boolean {
  return !!current && !TERMINAL_GOAL_STATUSES.has(current.status) && goalDigest(current) === basis.digest;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const isId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 128 && !value.includes('\0');
const isDigest = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function isScheduleBinding(value: unknown): value is TaskMoveBinding {
  if (!isRecord(value) || value.kind !== 'schedule') return false;
  if (Object.keys(value).some((key) => !['kind', 'name', 'moves', 'reason'].includes(key))) return false;
  if (value.name !== undefined && (typeof value.name !== 'string' || value.name.length > 1024)) return false;
  if (value.moves !== undefined && value.moves !== true) return false;
  return value.reason === undefined || (value.moves === undefined && BINDING_REASONS.has(String(value.reason)));
}

export function readTaskMoveBindingBasis(value: unknown): TaskMoveBindingBasis | null {
  if (!isRecord(value) || !Array.isArray(value.schedules) || !Array.isArray(value.goals)) return null;
  if (value.schedules.length > MAX_BASIS_ITEMS || value.goals.length > MAX_BASIS_ITEMS) return null;
  const scheduleIds = new Set<string>();
  for (const item of value.schedules as unknown[]) {
    if (
      !isRecord(item) ||
      !isId(item.id) ||
      scheduleIds.has(item.id) ||
      !isDigest(item.digest) ||
      (item.status !== 'active' && item.status !== 'paused') ||
      !isScheduleBinding(item.binding)
    )
      return null;
    scheduleIds.add(item.id);
  }
  const goalIds = new Set<string>();
  for (const item of value.goals as unknown[]) {
    if (!isRecord(item) || !isId(item.sessionId) || goalIds.has(item.sessionId) || !isDigest(item.digest)) return null;
    goalIds.add(item.sessionId);
  }
  return value as unknown as TaskMoveBindingBasis;
}
