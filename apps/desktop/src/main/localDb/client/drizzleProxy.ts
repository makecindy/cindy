import type Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as drizzleUtils from 'drizzle-orm/utils';

import * as schema from '../schema.js';
import type { DbTransport } from './DbTransport.js';
import type { DbClient } from './DbClient.js';
import { invalidateSessionGetFlight, sqlMayAffectSessionGet } from '../ipc/sessionGetSingleFlight.js';

type AnyObject = Record<PropertyKey, unknown>;
type SelectedField = { path: string[]; field: unknown };
type QueryTransport = Pick<DbTransport, 'send'>;

const { mapResultRow, orderSelectedFields } = drizzleUtils as unknown as {
  mapResultRow: (
    fields: SelectedField[],
    row: unknown[],
    joinsNotNullableMap?: Record<string, boolean>,
  ) => unknown;
  orderSelectedFields: (fields: Record<string, unknown>) => SelectedField[];
};

const fakeSqliteClient = {
  prepare() {
    throw new Error('DbClient.drizzle proxy should execute through worker RPC');
  },
};

const terminalMethods = new Set(['all', 'get', 'run', 'values', 'execute', 'then', 'catch', 'finally']);

const checkedViewClients = new WeakMap<object, DbClient>();

export function drizzleForWrite(client: DbClient, preSend?: () => void): DbClient['drizzle'] {
  if (!preSend || !client.drizzleWithPreSend) return client.drizzle;
  const view = client.drizzleWithPreSend(preSend);
  checkedViewClients.set(view, client);
  return view;
}

export function isDrizzleOfClient(client: DbClient, db: DbClient['drizzle']): boolean {
  return client.drizzle === db || checkedViewClients.get(db) === client;
}

export function drizzleConnectionKey(db: DbClient['drizzle']): object {
  return (checkedViewClients.get(db)?.drizzle ?? db)._;
}

export function createDrizzleProxy(transport: QueryTransport | (() => QueryTransport)) {
  const db = drizzle(fakeSqliteClient as unknown as Database.Database, { schema });
  return wrapDrizzleObject(db, transport);
}

function wrapDrizzleObject<T>(target: T, transport: QueryTransport | (() => QueryTransport)): T {
  if (!target || (typeof target !== 'object' && typeof target !== 'function')) return target;

  const proxy = new Proxy(target as AnyObject, {
    get(currentTarget, prop, receiver) {
      if (typeof prop === 'string' && terminalMethods.has(prop) && canBuildSql(currentTarget)) {
        return terminalExecutor(prop, currentTarget, transport);
      }

      const value = Reflect.get(currentTarget, prop, receiver);
      if (typeof value !== 'function') {
        return value;
      }

      return (...args: unknown[]) => {
        const result = value.apply(currentTarget, args);
        if (result === currentTarget) return receiver;
        return shouldWrap(result) ? wrapDrizzleObject(result, transport) : result;
      };
    },
  });

  return proxy as T;
}

function terminalExecutor(prop: string, builder: AnyObject, transport: QueryTransport | (() => QueryTransport)) {
  const getTransport = () => typeof transport === 'function' ? transport() : transport;
  if (prop === 'then') {
    return (onfulfilled?: (value: unknown) => unknown, onrejected?: (reason: unknown) => unknown) =>
      executeAll(builder, getTransport()).then(onfulfilled, onrejected);
  }
  if (prop === 'catch') {
    return (onrejected?: (reason: unknown) => unknown) =>
      executeAll(builder, getTransport()).catch(onrejected);
  }
  if (prop === 'finally') {
    return (onfinally?: () => void) => executeAll(builder, getTransport()).finally(onfinally);
  }
  if (prop === 'execute' || prop === 'all') {
    return () => executeAll(builder, getTransport());
  }
  if (prop === 'get') {
    return () => executeGet(builder, getTransport());
  }
  if (prop === 'values') {
    return () => executeValues(builder, getTransport());
  }
  return () => executeRun(builder, getTransport());
}

async function withSessionGetWriteBarrier<T>(sql: string, run: () => Promise<T>): Promise<T> {
  if (!sqlMayAffectSessionGet(sql)) return run();
  invalidateSessionGetFlight();
  try {
    return await run();
  } finally {
    invalidateSessionGetFlight();
  }
}

async function executeAll<T>(builder: AnyObject, transport: QueryTransport): Promise<T[]> {
  if (hasSelectFields(builder)) {
    const { sql, params } = toSql(builder);
    const fieldsList = orderSelectedFields(builder.config.fields);
    const rawRows = await transport.send<unknown[][]>('rawAll', { sql, params });
    return rawRows.map((row) =>
      mapResultRow(fieldsList, row, normalizeJoins(builder.joinsNotNullableMap)) as T,
    );
  }
  const returningFields = returningFieldsList(builder);
  const { sql, params } = toSql(builder);
  if (returningFields) {
    const rawRows = await withSessionGetWriteBarrier(sql, () =>
      transport.send<unknown[][]>('rawAll', { sql, params }),
    );
    return rawRows.map((row) => mapResultRow(returningFields, row, undefined) as T);
  }
  await withSessionGetWriteBarrier(sql, () => transport.send('run', { sql, params }));
  return [];
}

function returningFieldsList(value: AnyObject): SelectedField[] | null {
  const config = value.config;
  if (!config || typeof config !== 'object') return null;
  const returning = (config as { returning?: unknown }).returning;
  return Array.isArray(returning) && returning.length > 0
    ? (returning as SelectedField[])
    : null;
}

async function executeGet<T>(builder: AnyObject, transport: QueryTransport): Promise<T | undefined> {
  if (hasSelectFields(builder)) {
    const { sql, params } = toSql(builder);
    const fieldsList = orderSelectedFields(builder.config.fields);
    const row = await transport.send<unknown[] | undefined>('rawGet', { sql, params });
    return row
      ? (mapResultRow(fieldsList, row, normalizeJoins(builder.joinsNotNullableMap)) as T)
      : undefined;
  }
  const returningFields = returningFieldsList(builder);
  const { sql, params } = toSql(builder);
  if (returningFields) {
    const row = await withSessionGetWriteBarrier(sql, () =>
      transport.send<unknown[] | undefined>('rawGet', { sql, params }),
    );
    return row ? (mapResultRow(returningFields, row, undefined) as T) : undefined;
  }
  return withSessionGetWriteBarrier(sql, () =>
    transport.send<T | undefined>('queryOne', { sql, params }),
  );
}

function normalizeJoins(value: unknown): Record<string, boolean> | undefined {
  return value && typeof value === 'object' ? (value as Record<string, boolean>) : undefined;
}

async function executeValues(builder: AnyObject, transport: QueryTransport): Promise<unknown[][]> {
  const { sql, params } = toSql(builder);
  return withSessionGetWriteBarrier(sql, () => transport.send<unknown[][]>('rawAll', { sql, params }));
}

async function executeRun(
  builder: AnyObject,
  transport: QueryTransport,
): Promise<{ changes: number; lastInsertRowid: number | bigint }> {
  const { sql, params } = toSql(builder);
  return withSessionGetWriteBarrier(sql, () => transport.send('run', { sql, params }));
}

function canBuildSql(value: AnyObject): boolean {
  return typeof value.toSQL === 'function';
}

function hasSelectFields(value: AnyObject): value is AnyObject & {
  config: { fields: Record<string, unknown> };
} {
  return (
    typeof value.config === 'object' &&
    value.config !== null &&
    typeof (value.config as { fields?: unknown }).fields === 'object'
  );
}

function shouldWrap(value: unknown): boolean {
  return !!value && (typeof value === 'object' || typeof value === 'function');
}

function toSql(builder: AnyObject): { sql: string; params: unknown[] } {
  const built = (builder.toSQL as () => { sql: string; params?: unknown[] })();
  return { sql: built.sql, params: built.params ?? [] };
}
