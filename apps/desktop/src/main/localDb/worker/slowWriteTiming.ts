import type Database from 'better-sqlite3';
import type { SlowWriteTiming } from '../client/DbTransport.js';

export const SLOW_WRITE_MS = 1_000;

interface WriteProbe {
  startedAt: number;
  cpu?: NodeJS.CpuUsage;
  lockWaitStartedAt?: number;
  lockedAt?: number;
  commitStartedAt?: number;
  contentChars?: number;
}

let active: WriteProbe | undefined;

export function startWriteTiming(): void {
  active = { startedAt: performance.now(), cpu: readThreadCpu() };
}

export function timeMessageInsert<T>(
  db: Database.Database,
  contentChars: number,
  startsWithWrite: boolean,
  statements: () => T,
): T {
  const probe = active;
  if (probe) probe.contentChars = contentChars;
  if (!probe || !startsWithWrite || db.inTransaction) return db.transaction(statements)();
  probe.lockWaitStartedAt = performance.now();
  return db.transaction(() => {
    probe.lockedAt = performance.now();
    const result = statements();
    probe.commitStartedAt = performance.now();
    return result;
  }).immediate();
}

export function finishWriteTiming(
  db: Database.Database | null,
  onProbeError: (error: unknown) => void,
  slowMs = SLOW_WRITE_MS,
): SlowWriteTiming | undefined {
  const probe = active;
  active = undefined;
  if (!probe) return undefined;
  const finishedAt = performance.now();
  if (finishedAt - probe.startedAt < slowMs) return undefined;
  const cpu = probe.cpu && readThreadCpu(probe.cpu);
  const { lockWaitStartedAt, lockedAt, commitStartedAt, contentChars } = probe;
  return {
    ...(cpu ? { cpuMs: Math.round((cpu.user + cpu.system) / 1_000) } : {}),
    ...(lockWaitStartedAt === undefined ? {} : {
      lockMs: Math.round((lockedAt ?? finishedAt) - lockWaitStartedAt),
    }),
    ...(lockedAt === undefined || commitStartedAt === undefined ? {} : {
      statementsMs: Math.round(commitStartedAt - lockedAt),
      commitMs: Math.round(finishedAt - commitStartedAt),
    }),
    ...(contentChars === undefined ? {} : { contentChars }),
    ...readWalProgress(db, onProbeError),
  };
}

function readThreadCpu(since?: NodeJS.CpuUsage): NodeJS.CpuUsage | undefined {
  return typeof process.threadCpuUsage === 'function' ? process.threadCpuUsage(since) : undefined;
}

function readWalProgress(
  db: Database.Database | null,
  onProbeError: (error: unknown) => void,
): Pick<SlowWriteTiming, 'walPages' | 'walCheckpointedPages'> {
  if (!db?.open || db.inTransaction) return {};
  try {
    const [row] = db.pragma('wal_checkpoint(NOOP)') as Array<{ log: number; checkpointed: number }>;
    return row && row.log >= 0 ? { walPages: row.log, walCheckpointedPages: row.checkpointed } : {};
  } catch (error) {
    onProbeError(error);
    return {};
  }
}
