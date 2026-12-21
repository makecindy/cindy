import type Database from 'better-sqlite3';
import { createDrizzleProxy } from '../../localDb/client/drizzleProxy';
import type { LedgerDb } from '../ledger';

export type ProxySqlOp = 'rawAll' | 'rawGet' | 'queryOne' | 'run';

export type ProxySqlInterceptor = (
  op: ProxySqlOp,
  sql: string,
  params: unknown[],
  execute: () => unknown,
) => Promise<unknown> | unknown;

export function createAsyncProxyLedgerDb(
  raw: Database.Database,
  intercept?: ProxySqlInterceptor,
): LedgerDb {
  return createDrizzleProxy({
    async send<T>(op: string, args: unknown): Promise<T> {
      await Promise.resolve();
      const { sql, params = [] } = args as { sql: string; params?: unknown[] };
      const execute = () => {
        const stmt = raw.prepare(sql);
        if (op === 'run') return stmt.run(...params);
        if (op === 'rawAll') return stmt.raw(true).all(...params);
        if (op === 'rawGet') return stmt.raw(true).get(...params);
        if (op === 'queryOne') return stmt.get(...params);
        throw new Error(`Unsupported proxy db op: ${op}`);
      };
      return (intercept ? await intercept(op as ProxySqlOp, sql, params, execute) : execute()) as T;
    },
  }) as unknown as LedgerDb;
}

export async function drainAsyncTurn(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
}

export async function captureUnhandledRejections(work: () => Promise<void>): Promise<unknown[]> {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    await work();
    await drainAsyncTurn();
    return unhandled;
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
}
