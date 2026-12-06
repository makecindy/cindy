import type { CreateScheduleInput } from '@cindy/maker-scheduler';
import type { GoalStatus } from '../goal-host/types';

export interface MovedBindingTarget {
  sessionId: string;
  folders?: { from: string; to: string };
}

// What a moved task takes along to its new computer, packed with it. No app imports: the copy
// service reads it and must not load the app's modules.

/** An automation going along with a moved task: how the target creates it again. */
export interface MovedSchedule {
  /** Its id on the source computer. */
  id: string;
  /** The member task it acts on, by source session id. */
  sessionId: string;
  paused: boolean;
  pendingFireAt?: number;
  /** Everything but the task it acts on, which the target fills in. */
  input: Omit<CreateScheduleInput, 'targetSessionId'>;
}
/** A goal going along with a moved task, with its limits and progress so far. */
export interface MovedGoal {
  /** The member task, by source session id. */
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
/** What a moved task takes along, packed with it. */
export interface TaskMoveBindingsBundle {
  schedules: MovedSchedule[];
  goals: MovedGoal[];
}
/** What the target set up again: source automation ids, and member source session ids for goals. */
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

/**
 * Target, reading the package: the bundle's shape, with members limited to the moved tasks.
 * Field values are checked again by the scheduler when each automation is created.
 */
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
