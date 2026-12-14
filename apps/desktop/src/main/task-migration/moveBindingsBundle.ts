import type { CreateScheduleInput } from '@cindy/maker-scheduler';
import type { GoalStatus } from '../goal-host/types';

export interface MovedBindingTarget {
  sessionId: string;
  folders?: { from: string; to: string };
}

export interface MovedSchedule {
  id: string;
  sessionId: string;
  paused: boolean;
  pendingFireAt?: number;
  input: Omit<CreateScheduleInput, 'targetSessionId'>;
}
export interface MovedGoal {
  sessionId: string;
  objective: string;
  status: GoalStatus;
  budgetTokens: number | null;
  maxTurns: number | null;
  noProgressLimit: number | null;
  turnsUsed: number;
  tokensUsed: number;
  startedAt: number;
}
export interface TaskMoveBindingsBundle {
  schedules: MovedSchedule[];
  goals: MovedGoal[];
}
export interface RestoredBindings {
  schedules: string[];
  goals: string[];
}

export const MAX_MOVED_SCHEDULES = 100;
const MAX_TEXT = 100_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const isText = (value: unknown, max = MAX_TEXT): value is string =>
  typeof value === 'string' && value.length <= max && !value.includes('\0');
const isCount = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;
const isLimit = (value: unknown) => value === null || isCount(value);
const GOAL_STATUSES: ReadonlySet<string> = new Set(['active', 'paused', 'blocked', 'usageLimited']);

export function readTaskMoveBindings(
  value: unknown,
  memberIds: ReadonlySet<string>,
): TaskMoveBindingsBundle | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || !Array.isArray(value.schedules) || !Array.isArray(value.goals))
    throw new Error('MIGRATION_INVALID_MANIFEST');
  if (value.schedules.length > MAX_MOVED_SCHEDULES || value.goals.length > memberIds.size)
    throw new Error('MIGRATION_INVALID_MANIFEST');
  for (const entry of value.schedules as unknown[]) {
    if (
      !isRecord(entry) ||
      !isText(entry.id, 128) ||
      !entry.id ||
      !isText(entry.sessionId, 128) ||
      !memberIds.has(entry.sessionId) ||
      typeof entry.paused !== 'boolean' ||
      (entry.pendingFireAt !== undefined &&
        (!isCount(entry.pendingFireAt) || !Number.isFinite(new Date(entry.pendingFireAt as number).getTime()))) ||
      !isRecord(entry.input) ||
      !isText(entry.input.name, 1024)
    )
      throw new Error('MIGRATION_INVALID_MANIFEST');
  }
  for (const entry of value.goals as unknown[]) {
    if (
      !isRecord(entry) ||
      !isText(entry.sessionId, 128) ||
      !memberIds.has(entry.sessionId) ||
      !isText(entry.objective) ||
      !entry.objective.trim() ||
      !GOAL_STATUSES.has(String(entry.status)) ||
      !isLimit(entry.budgetTokens) ||
      !isLimit(entry.maxTurns) ||
      !isLimit(entry.noProgressLimit) ||
      !isCount(entry.turnsUsed) ||
      !isCount(entry.tokensUsed) ||
      !isCount(entry.startedAt)
    )
      throw new Error('MIGRATION_INVALID_MANIFEST');
  }
  return value as unknown as TaskMoveBindingsBundle;
}
