import type Database from 'better-sqlite3';
import type { SlowWriteTiming } from '../client/DbTransport.js';

export const SLOW_WRITE_MS = 1_000;

export interface WriteProbe {
  startedAt: number;
  cpu?: NodeJS.CpuUsage;
  cpuError?: unknown;
  lockWaitStartedAt?: number;
  lockedAt?: number;
  commitStartedAt?: number;
  committedAt?: number;
  contentChars?: number;
}

let active: WriteProbe | undefined;

export function startWriteTiming(): WriteProbe {
  const probe: WriteProbe = { startedAt: performance.now() };
  probe.cpu = measure(readThreadCpu, (error) => { probe.cpuError = error; });
  active = probe;
  return probe;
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
  const result = db.transaction(() => {
    probe.lockedAt = performance.now();
    const written = statements();
    probe.commitStartedAt = performance.now();
    return written;
  }).immediate();
  probe.committedAt = performance.now();
  return result;
}

export function finishWriteTiming(
  probe: WriteProbe,
  db: Database.Database | null,
  onProbeError: (error: unknown) => void,
  slowMs = SLOW_WRITE_MS,
): SlowWriteTiming | undefined {
  if (active === probe) active = undefined;
  const finishedAt = performance.now();
  if (finishedAt - probe.startedAt < slowMs) return undefined;
  const cpu = measure(() => {
    if (probe.cpuError) throw probe.cpuError;
    return probe.cpu && readThreadCpu(probe.cpu);
  }, onProbeError);
  const { lockWaitStartedAt, lockedAt, commitStartedAt, committedAt, contentChars } = probe;
  return {
    ...(cpu ? { cpuMs: Math.round((cpu.user + cpu.system) / 1_000) } : {}),
    ...(lockWaitStartedAt === undefined ? {} : {
      lockMs: Math.round((lockedAt ?? finishedAt) - lockWaitStartedAt),
    }),
    ...(lockedAt === undefined || commitStartedAt === undefined ? {} : {
      statementsMs: Math.round(commitStartedAt - lockedAt),
      commitMs: Math.round((committedAt ?? finishedAt) - commitStartedAt),
    }),
    ...(contentChars === undefined ? {} : { contentChars }),
    ...measure(() => readWalProgress(db), onProbeError),
  };
}

function measure<T>(read: () => T, onError: (error: unknown) => void): T | undefined {
  try {
    return read();
  } catch (error) {
    try {
      onError(error);
    } catch {
      return undefined;
    }
    return undefined;
  }
}

function readThreadCpu(since?: NodeJS.CpuUsage): NodeJS.CpuUsage | undefined {
  return process.threadCpuUsage?.(since);
}

function readWalProgress(
  db: Database.Database | null,
): Pick<SlowWriteTiming, 'walPages' | 'walCheckpointedPages'> {
  if (!db?.open || db.inTransaction) return {};
  const [row] = db.pragma('wal_checkpoint(NOOP)') as Array<{ log: number; checkpointed: number }>;
  return row && row.log >= 0 ? { walPages: row.log, walCheckpointedPages: row.checkpointed } : {};
}
