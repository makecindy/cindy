import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  TaskArchiveNotice,
  TaskArchivePreview,
  TaskArchiveSettings,
} from '../../shared/taskManagement.js';
import {
  BOT_TASK_ARCHIVE_MAX_DAYS,
  TASK_ARCHIVE_DAY_MS,
} from '../../shared/taskManagement.js';
import {
  taskArchiveKeepReason,
  type ArchiveCandidateRow,
  type ArchiveProtection,
} from './eligibility.js';
import { inspectPhysicalWorktree } from './physicalWorktree.js';

interface ArchivePorts {
  scope(): string;
  ownerId(): string;
  settings(): TaskArchiveSettings;
  canRun?(): boolean;
  restoredAt(): Record<string, number>;
  countActive(): Promise<number>;
  list(afterId: string): Promise<ArchiveCandidateRow[]>;
  read(id: string): Promise<ArchiveCandidateRow | undefined>;
  protection(): ArchiveProtection;
  busy(id: string): boolean;
  waiting?(id: string): boolean;
  pending(id: string): Promise<boolean>;
  withLock<T>(id: string, run: () => Promise<T>): Promise<T>;
  archive(id: string, cutoff: number, beforeWrite: () => void, expectedWorkingDir?: string | null): Promise<number>;
  restore(id: string, beforeWrite: () => void): Promise<void>;
  notice(value: TaskArchiveNotice): void;
  now(): number;
  warn(error: unknown): void;
  yieldToUser?(): Promise<void>;
  worktreeKeepReason?(row: ArchiveCandidateRow): Promise<'worktree' | 'unknown' | null>;
  loadBotCreatedIds(): Promise<ReadonlySet<string>>;
  isUserTakenOver(id: string): Promise<boolean>;
}

export function createTaskArchiveEngine(ports: ArchivePorts) {
  const yieldToUser = ports.yieldToUser ?? (() => delay(25));
  const worktreeKeepReason = ports.worktreeKeepReason ?? inspectPhysicalWorktree;
  let revision = 0;
  let flight: Promise<void> | null = null;
  let previewFlight: {
    scope: string;
    version: number;
    days: number;
    enabled: boolean;
    promise: Promise<TaskArchivePreview>;
  } | null = null;
  let lastCheck: { scope: string; at: number } | null = null;
  const batches = new Map<
    string,
    { scope: string; expiresAt: number; entries: Map<string, number> }
  >();
  const pruneBatches = (scope: string) => {
    for (const [id, batch] of batches)
      if (batch.scope !== scope || batch.expiresAt <= ports.now()) batches.delete(id);
  };
  const assertScope = (scope: string, version: number) => {
    if (ports.scope() !== scope || version !== revision)
      throw new Error('TASK_ARCHIVE_SCOPE_CHANGED');
  };
  const protectionReady = (protection: ArchiveProtection) =>
    protection.ready && !protection.remoteUnknown;
  const reason = (
    row: ArchiveCandidateRow,
    days: number,
    restoredAt: Record<string, number>,
    protection = ports.protection(),
    now = ports.now(),
  ) =>
    taskArchiveKeepReason(row, {
      now,
      days,
      restoredAt: restoredAt[row.id],
      protection,
      busy: ports.busy(row.id),
      waiting: ports.waiting?.(row.id),
    });
  const emptyBotIds: ReadonlySet<string> = new Set();
  async function loadBotIds(): Promise<ReadonlySet<string>> {
    return await ports.loadBotCreatedIds().catch(() => emptyBotIds);
  }
  async function effectiveDaysFor(
    row: ArchiveCandidateRow,
    days: number,
    now: number,
    botCreatedIds: ReadonlySet<string>,
    restoredAt: number | undefined,
  ): Promise<number> {
    const botDays = Math.min(days, BOT_TASK_ARCHIVE_MAX_DAYS);
    if (botDays >= days || !botCreatedIds.has(row.id)) return days;
    if (restoredAt && now - restoredAt < days * TASK_ARCHIVE_DAY_MS) return days;
    const age = now - row.lastActivityAt;
    if (age < botDays * TASK_ARCHIVE_DAY_MS || age >= days * TASK_ARCHIVE_DAY_MS) return days;
    const takenOver = await ports.isUserTakenOver(row.id);
    return takenOver ? days : botDays;
  }
  async function countPreview(
    scope: string,
    version: number,
    days: number,
    enabled: boolean,
  ): Promise<TaskArchivePreview> {
    const keptPreview = async (): Promise<TaskArchivePreview> => {
      const keptCount = await ports.countActive();
      assertScope(scope, version);
      return {
        candidateCount: 0,
        keptCount,
        lastCheckAt: lastCheck?.scope === scope ? lastCheck.at : null,
      };
    };
    if (!enabled || !protectionReady(ports.protection())) return keptPreview();
    const restored = ports.restoredAt();
    const botCreatedIds = await loadBotIds();
    assertScope(scope, version);
    const result: TaskArchivePreview = {
      candidateCount: 0,
      keptCount: 0,
      lastCheckAt: lastCheck?.scope === scope ? lastCheck.at : null,
    };
    let afterId = '';
    while (true) {
      const rows = await ports.list(afterId);
      assertScope(scope, version);
      const protection = ports.protection();
      if (!protectionReady(protection)) return keptPreview();
      if (!rows.length) break;
      const now = ports.now();
      for (const row of rows) {
        const effectiveDays = await effectiveDaysFor(
          row,
          days,
          now,
          botCreatedIds,
          restored[row.id],
        );
        assertScope(scope, version);
        if (reason(row, effectiveDays, restored, protection, now)) {
          result.keptCount++;
          continue;
        }
        const physicalReason = await worktreeKeepReason(row);
        assertScope(scope, version);
        if (physicalReason) result.keptCount++;
        else result.candidateCount++;
      }
      afterId = rows[rows.length - 1].id;
      await yieldToUser();
      assertScope(scope, version);
    }
    return result;
  }
  function preview(days = ports.settings().days): Promise<TaskArchivePreview> {
    const scope = ports.scope();
    const version = revision;
    const { enabled } = ports.settings();
    if (
      previewFlight?.scope === scope &&
      previewFlight.version === version &&
      previewFlight.days === days &&
      previewFlight.enabled === enabled
    )
      return previewFlight.promise;
    const promise = countPreview(scope, version, days, enabled).finally(() => {
      if (previewFlight?.promise === promise) previewFlight = null;
    });
    previewFlight = { scope, version, days, enabled, promise };
    return promise;
  }
  async function scan(force: boolean) {
    const scope = ports.scope();
    const version = revision;
    const settings = ports.settings();
    if (!settings.enabled || ports.canRun?.() === false || !protectionReady(ports.protection()))
      return;
    if (!force && lastCheck?.scope === scope && ports.now() - lastCheck.at < TASK_ARCHIVE_DAY_MS)
      return;
    const restored = ports.restoredAt();
    const botCreatedIds = await loadBotIds();
    assertScope(scope, version);
    const entries = new Map<string, number>();
    let afterId = '';
    let writesSinceYield = 0;
    let chunkStarted = ports.now();
    const pause = async () => {
      await yieldToUser();
      assertScope(scope, version);
      writesSinceYield = 0;
      chunkStarted = ports.now();
    };
    try {
      while (true) {
        const rows = await ports.list(afterId);
        assertScope(scope, version);
        let protection = ports.protection();
        if (!protectionReady(protection)) return;
        if (!rows.length) break;
        for (const candidate of rows) {
          assertScope(scope, version);
          const candidateDays = await effectiveDaysFor(
            candidate,
            settings.days,
            ports.now(),
            botCreatedIds,
            restored[candidate.id],
          );
          assertScope(scope, version);
          if (reason(candidate, candidateDays, restored, protection)) continue;
          if (await worktreeKeepReason(candidate)) continue;
          assertScope(scope, version);
          try {
            await ports.withLock(candidate.id, async () => {
              assertScope(scope, version);
              if (await ports.pending(candidate.id)) return;
              const row = await ports.read(candidate.id);
              assertScope(scope, version);
              if (!row) return;
              const lockedDays = await effectiveDaysFor(
                row,
                settings.days,
                ports.now(),
                botCreatedIds,
                ports.restoredAt()[row.id],
              );
              assertScope(scope, version);
              if (reason(row, lockedDays, ports.restoredAt())) return;
              if (await worktreeKeepReason(row)) return;
              assertScope(scope, version);
              const beforeWrite = () => {
                assertScope(scope, version);
                const latest = ports.settings();
                if (
                  !latest.enabled ||
                  latest.days !== settings.days ||
                  reason(row, lockedDays, ports.restoredAt())
                ) {
                  throw new Error('TASK_ARCHIVE_NO_LONGER_IDLE');
                }
              };
              beforeWrite();
              const stamp = await ports.archive(
                row.id,
                ports.now() - lockedDays * TASK_ARCHIVE_DAY_MS,
                beforeWrite,
                row.workingDir,
              );
              entries.set(row.id, stamp);
            });
          } catch (error) {
            assertScope(scope, version);
            ports.warn(error);
          }
          if (++writesSinceYield >= 8 || ports.now() - chunkStarted >= 16) await pause();
          protection = ports.protection();
          if (!protectionReady(protection)) return;
        }
        afterId = rows[rows.length - 1].id;
        await pause();
        if (!protectionReady(ports.protection())) return;
      }
      lastCheck = { scope, at: ports.now() };
    } finally {
      if (entries.size && ports.scope() === scope) {
        pruneBatches(scope);
        const batchId = randomUUID();
        batches.set(batchId, { scope, expiresAt: ports.now() + 60_000, entries });
        ports.notice({ ownerId: ports.ownerId(), batchId, count: entries.size });
      }
    }
  }
  return {
    preview,
    settled: () => flight ?? Promise.resolve(),
    invalidate() {
      revision++;
    },
    check(force = false): Promise<void> {
      if (flight) return flight;
      flight = scan(force)
        .catch(ports.warn)
        .finally(() => {
          flight = null;
        });
      return flight;
    },
    async undo(batchId: string, assertOperation?: () => void) {
      assertOperation?.();
      const scope = ports.scope();
      pruneBatches(scope);
      const target = batches.get(batchId);
      if (!target) return { restored: 0 };
      let restored = 0;
      for (const [id, stamp] of target.entries) {
        await ports.withLock(id, async () => {
          if (ports.scope() !== scope) throw new Error('TASK_ARCHIVE_SCOPE_CHANGED');
          const row = await ports.read(id);
          if (!row || row.status !== 'archived' || row.updatedAt !== stamp) return;
          await ports.restore(id, () => {
            assertOperation?.();
            if (ports.scope() !== scope) throw new Error('TASK_ARCHIVE_SCOPE_CHANGED');
          });
          target.entries.delete(id);
          restored++;
        });
      }
      return { restored };
    },
  };
}
