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
  /** 新进程启动时抢占代次：CAS 成功返回新租约，竞争失败返回 null（别人代次领先）。 */
  takeover(scheduleId: string, now: number): Promise<ResidentLease | null>;
  /** 只有持有当前代次的执行体才能写状态；代次变了返回 false。 */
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

/** 租约行 ← 数据库行。JSON 列解析失败按空数组处理（坏行不阻断监督器）。 */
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

/**
 * 租约存储：一个 resident 自动化一行。
 *
 * 之所以放在本文件而不是 ScheduleStorage：监督器与调度引擎读写同一张表但语义不同
 * （引擎负责调度，监督器负责执行体活性），共用 ScheduleStorage 接口会把两件事绑死。
 */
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
        // 返回**本次**写入的代次，而不是再读一次：并发换代时重读可能读到别人的
        // 更新行，调用方就会拿着别人的代次去写状态（codex P1）。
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
        continue; // 另一进程刚插入，重读再抢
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
      // CAS 成功就按本次 SET 的值返回：再读一次可能读到别的进程刚写的新代次，
      // 让本进程拿着不属于自己的代次写租约（codex P1）。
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
      // CAS 失败：别的进程抢先换代，本轮放弃（调用方按 GENERATION_CONFLICT 处理）。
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

  /** 全部租约（启动时孤儿清扫用）。 */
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
