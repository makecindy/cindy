import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import * as machineIdentity from 'node-machine-id';
import { readSchemaMigrationBootIdentity } from '../localDb/schemaMigrationBootIdentity.js';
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
  bootIdentity?: string;
  scopeNonce?: string;
  state: ResidentLeaseState;
  pid: number | null;
  startedAt: number | null;
  restartCount: number;
  restartTimestamps: number[];
}

export interface ResidentLeasePatch {
  state?: ResidentLeaseState;
  pid?: number | null;
  startedAt?: number | null;
  restartCount?: number;
  restartTimestamps?: number[];
}

export interface ResidentLeaseReservation {
  scopeNonce: string;
  generation: number;
  bootIdentity: string;
}

export interface ResidentLeaseStore {
  read(scheduleId: string): Promise<ResidentLease | null>;
  takeover(scheduleId: string, now: number, reservation?: ResidentLeaseReservation): Promise<ResidentLease | null>;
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

const bootPattern = /^([0-9a-f]{64}:(?:win32|linux|darwin)):([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;

let localBoot: Promise<string | null> | undefined;
export function readLocalBoot(): Promise<string | null> {
  const source = machineIdentity as unknown as { machineId?: () => Promise<string>; default?: { machineId?: () => Promise<string> } };
  const machineId = source.machineId ?? source.default?.machineId;
  if (!machineId) return Promise.resolve(null);
  return localBoot ??= Promise.all([Promise.resolve().then(() => machineId()), readSchemaMigrationBootIdentity()])
    .then(([machine, boot]) => boot && bootPattern.test(`${machine}:${boot}`) ? `${machine}:${boot}` : null)
    .catch(() => null);
}

function releasedAfterReboot(lease: ResidentLease, boot: string | null): ResidentLease {
  if (canTakeoverLease(lease)) return lease;
  const before = bootPattern.exec(lease.bootIdentity ?? '');
  const after = bootPattern.exec(boot ?? '');
  if (before && after && before[1] === after[1] && before[2] !== after[2] &&
      before[2] !== '00000000-0000-0000-0000-000000000000' &&
      after[2] !== '00000000-0000-0000-0000-000000000000') {
    return { ...lease, state: 'stopped', pid: null, startedAt: null };
  }
  return lease;
}

export class DrizzleResidentLeaseStore implements ResidentLeaseStore {
  constructor(
    private readonly getDb: () => SchedulerDrizzleDb,
    private readonly readBoot = readLocalBoot,
  ) {}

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
    return raw === null ? null : releasedAfterReboot(decodeLease(raw), await this.readBoot());
  }

  async takeover(scheduleId: string, _now: number, reservation?: ResidentLeaseReservation): Promise<ResidentLease | null> {
    const db = this.getDb();
    const bootIdentity = await this.readBoot();
    if (reservation && (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(reservation.scopeNonce) ||
      !Number.isSafeInteger(reservation.generation) || reservation.generation < 1 ||
      !bootIdentity || reservation.bootIdentity !== bootIdentity)) return null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const raw = await this.readRaw(scheduleId);
      const current = raw === null ? null : releasedAfterReboot(decodeLease(raw), bootIdentity);
      if (current && !canTakeoverLease(current)) {
        if (current.scheduleId === scheduleId && current.bootIdentity === undefined && bootIdentity &&
            bootPattern.test(bootIdentity) && !bootIdentity.endsWith(':00000000-0000-0000-0000-000000000000')) {
          await db.update(schedules)
            .set({ residentLease: JSON.stringify({ ...current, bootIdentity }) })
            .where(and(eq(schedules.id, scheduleId), sql`${schedules.residentLease} IS ${raw}`))
            .run();
        }
        return null;
      }
      if (reservation && reservation.generation !== (current?.generation ?? 0) + 1) return null;
      const next: ResidentLease = {
        scheduleId,
        generation: (current?.generation ?? 0) + 1,
        ...(bootIdentity ? { bootIdentity } : {}),
        scopeNonce: reservation?.scopeNonce ?? randomUUID(),
        state: 'starting',
        pid: null,
        startedAt: null,
        restartCount: current?.restartCount ?? 0,
        restartTimestamps: current?.restartTimestamps ?? [],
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
    const lease = sql`json_remove(${schedules.residentLease}, '$.lastActiveAt', '$.lastError', '$.updatedAt')`;
    const result = await this.getDb().update(schedules)
      .set({ residentLease: fields.length ? sql`json_set(${lease}, ${sql.join(
        fields.map(([key, value]) => sql`${`$.${key}`}, json(${JSON.stringify(value)})`), sql`, `,
      )})` : lease })
      .where(and(eq(schedules.id, scheduleId), sql`json_extract(${schedules.residentLease}, '$.generation') = ${generation}`))
      .run();
    return (result as unknown as { changes?: number }).changes === 1;
  }

  async list(): Promise<ResidentLease[]> {
    const rows = await this.getDb().select({ lease: schedules.residentLease }).from(schedules)
      .where(isNotNull(schedules.residentLease));
    const boot = await this.readBoot();
    return rows.map(row => releasedAfterReboot(decodeLease(row.lease!), boot));
  }

  async deleteForSchedule(scheduleId: string): Promise<void> {
    await this.getDb().update(schedules).set({ residentLease: null })
      .where(eq(schedules.id, scheduleId)).run();
  }
}
