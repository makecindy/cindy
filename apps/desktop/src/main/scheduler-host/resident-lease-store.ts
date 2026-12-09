import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { schedules } from '../localDb/schema.js';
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

function decodeLease(raw: string): ResidentLease {
  const lease = JSON.parse(raw) as ResidentLease;
  if (!lease || !Number.isSafeInteger(lease.generation)) throw new Error('Invalid resident lease');
  return lease;
}

export class DrizzleResidentLeaseStore implements ResidentLeaseStore {
  constructor(private readonly getDb: () => SchedulerDrizzleDb) {}

  private async readRaw(scheduleId: string): Promise<string | null> {
    const [row] = await this.getDb()
      .select({ lease: schedules.residentLease })
      .from(schedules)
      .where(eq(schedules.id, scheduleId))
      .limit(1);
    return row?.lease ?? null;
  }

  async read(scheduleId: string): Promise<ResidentLease | null> {
    const raw = await this.readRaw(scheduleId);
    return raw === null ? null : decodeLease(raw);
  }

  async takeover(scheduleId: string, now: number): Promise<ResidentLease | null> {
    const db = this.getDb();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const raw = await this.readRaw(scheduleId);
      const current = raw === null ? null : decodeLease(raw);
      if (current && !canTakeoverLease(current)) return null;
      const next: ResidentLease = {
        scheduleId,
        generation: (current?.generation ?? 0) + 1,
        state: 'starting',
        pid: null,
        startedAt: null,
        lastActiveAt: now,
        restartCount: current?.restartCount ?? 0,
        restartTimestamps: current?.restartTimestamps ?? [],
        lastError: null,
        updatedAt: now,
      };
      const result = await db.update(schedules)
        .set({ residentLease: JSON.stringify(next) })
        .where(and(eq(schedules.id, scheduleId), sql`${schedules.residentLease} IS ${raw}`))
        .run();
      if ((result as unknown as { changes?: number }).changes === 1) return next;
    }
    return null;
  }

  async update(scheduleId: string, generation: number, patch: ResidentLeasePatch): Promise<boolean> {
    const fields = Object.entries(patch).filter(([, value]) => value !== undefined);
    const result = await this.getDb().update(schedules)
      .set({ residentLease: fields.length ? sql`json_set(${schedules.residentLease}, ${sql.join(
        fields.map(([key, value]) => sql`${`$.${key}`}, json(${JSON.stringify(value)})`), sql`, `,
      )})` : sql`${schedules.residentLease}` })
      .where(and(eq(schedules.id, scheduleId), sql`json_extract(${schedules.residentLease}, '$.generation') = ${generation}`))
      .run();
    return (result as unknown as { changes?: number }).changes === 1;
  }

  async list(): Promise<ResidentLease[]> {
    const rows = await this.getDb().select({ lease: schedules.residentLease }).from(schedules)
      .where(isNotNull(schedules.residentLease));
    return rows.map(row => decodeLease(row.lease!));
  }

  async deleteForSchedule(scheduleId: string): Promise<void> {
    await this.getDb().update(schedules).set({ residentLease: null })
      .where(eq(schedules.id, scheduleId)).run();
  }
}
