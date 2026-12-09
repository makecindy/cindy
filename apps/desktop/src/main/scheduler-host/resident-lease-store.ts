import { and, eq } from 'drizzle-orm';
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
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const current = await this.read(scheduleId);
      if (!current) {
        const inserted = await db
          .insert(scheduleResidentLeases)
          .values({
            scheduleId,
            generation: 1,
            state: 'starting',
            lastActiveAt: now,
            restartCount: 0,
            restartTimestamps: '[]',
            updatedAt: now,
          })
          .onConflictDoNothing()
          .run();
        const changes = (inserted as unknown as { changes?: number }).changes;
        if (changes === 1) {
          return {
            scheduleId,
            generation: 1,
            state: 'starting',
            pid: null,
            startedAt: null,
            lastActiveAt: now,
            restartCount: 0,
            restartTimestamps: [],
            lastError: null,
            updatedAt: now,
          };
        }
        continue;
      }
      const nextGeneration = current.generation + 1;
      const updated = await db
        .update(scheduleResidentLeases)
        .set({
          generation: nextGeneration,
          state: 'starting',
          pid: null,
          startedAt: null,
          lastActiveAt: now,
          lastError: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(scheduleResidentLeases.scheduleId, scheduleId),
            eq(scheduleResidentLeases.generation, current.generation),
          ),
        )
        .run();
      const changes = (updated as unknown as { changes?: number }).changes;
      if (changes === 1) {
        return {
          ...current,
          generation: nextGeneration,
          state: 'starting',
          pid: null,
          startedAt: null,
          lastActiveAt: now,
          lastError: null,
          updatedAt: now,
        };
      }
    }
    return null;
  }

  async update(scheduleId: string, generation: number, patch: ResidentLeasePatch): Promise<boolean> {
    const result = await this.getDb()
      .update(scheduleResidentLeases)
      .set({
        ...(patch.state !== undefined ? { state: patch.state } : {}),
        ...(patch.pid !== undefined ? { pid: patch.pid } : {}),
        ...(patch.startedAt !== undefined ? { startedAt: patch.startedAt } : {}),
        ...(patch.lastActiveAt !== undefined ? { lastActiveAt: patch.lastActiveAt } : {}),
        ...(patch.restartCount !== undefined ? { restartCount: patch.restartCount } : {}),
        ...(patch.restartTimestamps !== undefined
          ? { restartTimestamps: JSON.stringify(patch.restartTimestamps) }
          : {}),
        ...(patch.lastError !== undefined ? { lastError: patch.lastError } : {}),
        ...(patch.updatedAt !== undefined ? { updatedAt: patch.updatedAt } : {}),
      })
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
