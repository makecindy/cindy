import { and, eq, isNull } from 'drizzle-orm';
import { scheduleResidentLeases } from '../localDb/schema.js';
import type { SchedulerDrizzleDb } from './storage.js';

export type ResidentLeaseState =
  | 'starting'
  | 'ready'
  | 'busy'
  | 'backoff'
  | 'circuit_open'
  | 'stopping'
  | 'stopped'
  | 'completed'
  | 'failed';

export interface ResidentLease {
  scheduleId: string;
  generation: number;
  state: ResidentLeaseState;
  pid: number | null;
  startedAt: number | null;
  lastActiveAt: number;
  restartCount: number;
  restartTimestamps: number[];
  lastError: string | null;
  updatedAt: number;
}

export interface ResidentLeasePatch {
  state?: ResidentLeaseState;
  pid?: number | null;
  startedAt?: number | null;
  lastActiveAt?: number;
  restartCount?: number;
  restartTimestamps?: number[];
  lastError?: string | null;
  updatedAt?: number;
}

export interface ResidentLeaseStore {
  read(scheduleId: string): Promise<ResidentLease | null>;
  takeover(scheduleId: string, now: number): Promise<ResidentLease | null>;
  update(scheduleId: string, generation: number, patch: ResidentLeasePatch): Promise<boolean>;
  deleteForSchedule(scheduleId: string): Promise<void>;
}

export function canTakeoverLease(lease: ResidentLease): boolean {
  return lease.pid === null && lease.startedAt === null &&
    (lease.state === 'stopped' || lease.state === 'completed' || lease.state === 'failed' ||
      lease.state === 'backoff' || lease.state === 'circuit_open');
}

function parseTimestamps(raw: string): number[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((n): n is number => typeof n === 'number' && Number.isFinite(n));
  } catch {
    return [];
  }
}

export function toResidentLease(row: typeof scheduleResidentLeases.$inferSelect): ResidentLease {
  return {
    scheduleId: row.scheduleId,
    generation: row.generation,
    state: row.state,
    pid: row.pid,
    startedAt: row.startedAt,
    lastActiveAt: row.lastActiveAt,
    restartCount: row.restartCount,
    restartTimestamps: parseTimestamps(row.restartTimestamps),
    lastError: row.lastError,
    updatedAt: row.updatedAt,
  };
}

export class DrizzleResidentLeaseStore implements ResidentLeaseStore {
  constructor(private readonly getDb: () => SchedulerDrizzleDb) {}

  async read(scheduleId: string): Promise<ResidentLease | null> {
    const [row] = await this.getDb()
      .select()
      .from(scheduleResidentLeases)
      .where(eq(scheduleResidentLeases.scheduleId, scheduleId))
      .limit(1);
    return row ? toResidentLease(row) : null;
  }

  async takeover(scheduleId: string, now: number): Promise<ResidentLease | null> {
    const db = this.getDb();
    const starting = {
      state: 'starting' as const,
      pid: null,
      startedAt: null,
      lastActiveAt: now,
      lastError: null,
      updatedAt: now,
    };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const current = await this.read(scheduleId);
      if (!current) {
        const initial: ResidentLease = {
          ...starting,
          scheduleId,
          generation: 1,
          restartCount: 0,
          restartTimestamps: [],
        };
        const inserted = await db
          .insert(scheduleResidentLeases)
          .values({ ...initial, restartTimestamps: '[]' })
          .onConflictDoNothing()
          .run();
        if ((inserted as unknown as { changes?: number }).changes === 1) return initial;
        continue;
      }
      if (!canTakeoverLease(current)) return null;
      const next = { ...starting, generation: current.generation + 1 };
      const updated = await db
        .update(scheduleResidentLeases)
        .set(next)
        .where(
          and(
            eq(scheduleResidentLeases.scheduleId, scheduleId),
            eq(scheduleResidentLeases.generation, current.generation),
            eq(scheduleResidentLeases.state, current.state),
            isNull(scheduleResidentLeases.pid),
            isNull(scheduleResidentLeases.startedAt),
          ),
        )
        .run();
      if ((updated as unknown as { changes?: number }).changes === 1) return { ...current, ...next };
    }
    return null;
  }

  async update(scheduleId: string, generation: number, patch: ResidentLeasePatch): Promise<boolean> {
    const { restartTimestamps, ...fields } = patch;
    const result = await this.getDb()
      .update(scheduleResidentLeases)
      .set({ ...fields, restartTimestamps: restartTimestamps === undefined ? undefined : JSON.stringify(restartTimestamps) })
      .where(
        and(
          eq(scheduleResidentLeases.scheduleId, scheduleId),
          eq(scheduleResidentLeases.generation, generation),
        ),
      )
      .run();
    return (result as unknown as { changes?: number }).changes === 1;
  }

  async list(): Promise<ResidentLease[]> {
    const rows = await this.getDb().select().from(scheduleResidentLeases);
    return rows.map(toResidentLease);
  }

  async deleteForSchedule(scheduleId: string): Promise<void> {
    await this.getDb()
      .delete(scheduleResidentLeases)
      .where(eq(scheduleResidentLeases.scheduleId, scheduleId))
      .run();
  }
}
