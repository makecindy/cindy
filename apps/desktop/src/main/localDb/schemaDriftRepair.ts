import type Database from 'better-sqlite3';
import { getTableColumns, getTableName, is, isTable, SQL } from 'drizzle-orm';
import type { Column } from 'drizzle-orm';
import { getTableConfig, SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import type { SQLiteTableWithColumns, TableConfig } from 'drizzle-orm/sqlite-core';

import * as schema from './schema';
import { createLogger } from '../logger';
import { repairMessagesFtsRows } from './messagesFtsRowsRepair';

const log = createLogger('schema-drift-repair');

const sqliteDialect = new SQLiteSyncDialect();

type ManagedSchemaTable = SQLiteTableWithColumns<TableConfig>;

interface ColumnMeta {
  name: string;
  notNull: boolean;
  hasDefault: boolean;
  default: unknown;
  primary: boolean;
  getSQLType(): string;
}

function asColumnMeta(col: Column): ColumnMeta {
  return col as unknown as ColumnMeta;
}

const SCHEMA_TABLES: ManagedSchemaTable[] = (Object.values(schema) as unknown[])
  .filter((value): value is ManagedSchemaTable => isTable(value))
  .sort((a, b) => getTableName(a).localeCompare(getTableName(b)));

export function getManagedSchemaTableNames(): string[] {
  return SCHEMA_TABLES.map((table) => getTableName(table));
}

export interface ResidualMismatch {
  table: string;
  kind:
    | 'missing-index'
    | 'missing-not-null-column'
    | 'missing-partial-index'
    | 'missing-table-fatal'
    | 'unknown';
  detail: string;
}

export interface RepairReport {
  repaired: string[];
  residual: ResidualMismatch[];
}

export interface SchemaDriftRepairAction {
  table: string;
  kind: 'add-column' | 'create-index' | 'create-table' | 'repair-messages-fts-rows';
  ddl: string;
  failureKind: ResidualMismatch['kind'];
  failureDetail: string;
}

export interface SchemaDriftRepairPlan {
  actions: SchemaDriftRepairAction[];
  residual: ResidualMismatch[];
}

export interface GuardedSchemaDriftRepairOptions {
  beforeBackup?: () => void;
  backup: () => Promise<string | 'NO_DB_TO_BACKUP' | null>;
  isConnectionCurrent?: () => boolean;
  afterApply?: () => void;
}

export interface GuardedSchemaDriftRepairResult {
  outcome: 'no-op' | 'applied' | 'backup-failed' | 'connection-changed';
  plan: SchemaDriftRepairPlan;
  report?: RepairReport;
  backupResult?: string | 'NO_DB_TO_BACKUP';
}

function tableExists(db: Database.Database, name: string): boolean {
  return !!db
    .prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`)
    .get(name);
}

function existingColumnNames(db: Database.Database, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info('${table}')`).all() as {
    name: string;
  }[];
  return new Set(rows.map((r) => r.name));
}

function existingIndexNames(db: Database.Database, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA index_list('${table}')`).all() as {
    name: string;
  }[];
  return new Set(rows.map((r) => r.name));
}

function defaultToSQL(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return `'${value.replace(/'/g, "''")}'`;
  if (typeof value === 'number') return String(value);
  if (typeof value === 'boolean') return value ? '1' : '0';
  return null;
}

function planColumnRepairs(
  db: Database.Database,
  tableName: string,
  drizzleTable: ManagedSchemaTable,
  residual: ResidualMismatch[],
): SchemaDriftRepairAction[] {
  const existing = existingColumnNames(db, tableName);
  const expected = getTableColumns(drizzleTable);
  const actions: SchemaDriftRepairAction[] = [];

  for (const rawCol of Object.values(expected)) {
    const col = asColumnMeta(rawCol as Column);
    if (existing.has(col.name)) continue;

    const sqlType = col.getSQLType();
    const def = col.hasDefault ? defaultToSQL(col.default) : null;

    if (col.notNull && def === null) {
      residual.push({
        table: tableName,
        kind: 'missing-not-null-column',
        detail: `${tableName}.${col.name} (${sqlType}, NOT NULL, no default)`,
      });
      log.warn(
        JSON.stringify({
          event: 'schema-drift-repair.skip-not-null-no-default',
          table: tableName,
          column: col.name,
        }),
      );
      continue;
    }

    let ddl = `ALTER TABLE \`${tableName}\` ADD COLUMN \`${col.name}\` ${sqlType}`;
    if (def !== null) ddl += ` DEFAULT ${def}`;
    if (col.notNull) ddl += ' NOT NULL';

    actions.push({
      table: tableName,
      kind: 'add-column',
      ddl,
      failureKind: 'unknown',
      failureDetail: `add column ${col.name} failed`,
    });
  }

  return actions;
}

function planIndexRepairs(
  db: Database.Database,
  tableName: string,
  drizzleTable: ManagedSchemaTable,
  residual: ResidualMismatch[],
): SchemaDriftRepairAction[] {
  const existing = existingIndexNames(db, tableName);
  const { indexes } = getTableConfig(drizzleTable);
  const actions: SchemaDriftRepairAction[] = [];

  for (const idx of indexes) {
    const idxName: string = idx.config.name;
    if (existing.has(idxName)) continue;

    const serializedColumns: string[] = [];
    let unsupportedExpression = false;
    for (const columnOrExpression of idx.config.columns) {
      if (!is(columnOrExpression, SQL)) {
        serializedColumns.push(`\`${columnOrExpression.name}\``);
        continue;
      }

      const q = sqliteDialect.sqlToQuery(columnOrExpression);
      if (q.params.length > 0) {
        residual.push({
          table: tableName,
          kind: 'missing-index',
          detail: `${idxName} skipped because indexed expression contains bound parameters`,
        });
        unsupportedExpression = true;
        break;
      }

      const tableQualifier = `${sqliteDialect.escapeName(tableName)}.`;
      serializedColumns.push(q.sql.replaceAll(tableQualifier, ''));
    }
    if (unsupportedExpression) continue;
    const cols = serializedColumns.join(', ');
    const unique = idx.config.unique ? 'UNIQUE ' : '';

    const where = idx.config.where as SQL | undefined;
    let whereClause = '';
    if (where) {
      const q = sqliteDialect.sqlToQuery(where);
      if (q.params.length > 0) {
        log.warn(
          JSON.stringify({
            event: 'schema-drift-repair.skip-parametrized-partial-index',
            table: tableName,
            index: idxName,
          }),
        );
        residual.push({
          table: tableName,
          kind: 'missing-partial-index',
          detail: `${idxName} skipped because WHERE contains bound parameters`,
        });
        continue;
      }
      whereClause = ` WHERE ${q.sql}`;
    }
    const ddl = `CREATE ${unique}INDEX IF NOT EXISTS \`${idxName}\` ON \`${tableName}\` (${cols})${whereClause}`;

    actions.push({
      table: tableName,
      kind: 'create-index',
      ddl,
      failureKind: where ? 'missing-partial-index' : 'missing-index',
      failureDetail: `${idxName} create failed`,
    });
  }

  return actions;
}

function planMissingTableRepair(
  tableName: string,
  drizzleTable: ManagedSchemaTable,
): SchemaDriftRepairAction {
  const expected = getTableColumns(drizzleTable);
  const config = getTableConfig(drizzleTable);
  const compositePks = config.primaryKeys;

  const hasCompositePk = compositePks.length > 0;
  const colDefs: string[] = [];

  for (const rawCol of Object.values(expected)) {
    const col = asColumnMeta(rawCol as Column);
    const sqlType = col.getSQLType();
    let def = `\`${col.name}\` ${sqlType}`;
    if (col.primary && !hasCompositePk) def += ' PRIMARY KEY';
    if (col.notNull && !(col.primary && !hasCompositePk)) def += ' NOT NULL';
    if (col.hasDefault) {
      const sqlDefault = defaultToSQL(col.default);
      if (sqlDefault !== null) def += ` DEFAULT ${sqlDefault}`;
    }
    colDefs.push(def);
  }

  if (hasCompositePk) {
    const pkCols = compositePks
      .flatMap((pk) => pk.columns.map((c) => `\`${(c as unknown as { name: string }).name}\``))
      .join(', ');
    colDefs.push(`PRIMARY KEY (${pkCols})`);
  }

  return {
    table: tableName,
    kind: 'create-table',
    ddl: `CREATE TABLE IF NOT EXISTS \`${tableName}\` (\n  ${colDefs.join(',\n  ')}\n)`,
    failureKind: 'missing-table-fatal',
    failureDetail: 'create table failed',
  };
}

export function planSchemaDriftRepair(db: Database.Database): SchemaDriftRepairPlan {
  const actions: SchemaDriftRepairAction[] = [];
  const residual: ResidualMismatch[] = [];

  const handle = db as Database.Database | null | undefined;
  if (!handle || !handle.open) {
    log.error(
      JSON.stringify({
        event: 'schema-drift-repair.skip-no-open-db',
        hasDb: !!handle,
        open: handle ? handle.open : false,
      }),
    );
    return { actions, residual };
  }

  try {
    for (const drizzleTable of SCHEMA_TABLES) {
      const tableName = getTableName(drizzleTable);
      try {
        if (!tableExists(db, tableName)) {
          if (tableName === 'messages_fts_rows') {
            actions.push({
              ...planMissingTableRepair(tableName, drizzleTable),
              kind: 'repair-messages-fts-rows',
            });
            continue;
          }
          actions.push(planMissingTableRepair(tableName, drizzleTable));
          actions.push(...planIndexRepairs(db, tableName, drizzleTable, residual));
          continue;
        }
        actions.push(...planColumnRepairs(db, tableName, drizzleTable, residual));
        actions.push(...planIndexRepairs(db, tableName, drizzleTable, residual));
      } catch (err) {
        log.error(
          JSON.stringify({
            event: 'schema-drift-repair.per-table-failed',
            table: tableName,
            error: String(err),
          }),
        );
        residual.push({
          table: tableName,
          kind: 'unknown',
          detail: `per-table repair threw: ${String(err)}`,
        });
      }
    }
  } catch (err) {
    log.error(
      JSON.stringify({
        event: 'schema-drift-repair.plan-fatal',
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }

  return { actions, residual };
}

export function applySchemaDriftRepair(
  db: Database.Database,
  plan: SchemaDriftRepairPlan,
): RepairReport {
  const repaired: string[] = [];
  const residual = [...plan.residual];

  for (const action of plan.actions) {
    if (
      action.kind !== 'create-table' &&
      action.kind !== 'repair-messages-fts-rows' &&
      !tableExists(db, action.table)
    ) {
      continue;
    }
    try {
      if (action.kind === 'repair-messages-fts-rows') repairMessagesFtsRows(db);
      else db.exec(action.ddl);
      repaired.push(action.ddl);
    } catch (err) {
      log.error(
        JSON.stringify({
          event: 'schema-drift-repair.action-failed',
          table: action.table,
          kind: action.kind,
          ddl: action.ddl,
          error: String(err),
        }),
      );
      residual.push({
        table: action.table,
        kind: action.failureKind,
        detail: `${action.failureDetail}: ${String(err)}`,
      });
    }
  }

  if (repaired.length > 0) {
    log.warn(
      JSON.stringify({
        event: 'schema-drift-repair.applied',
        repairedCount: repaired.length,
        residualCount: residual.length,
        repaired,
      }),
    );
  } else {
    log.info(
      JSON.stringify({
        event: 'schema-drift-repair.no-op',
        residualCount: residual.length,
      }),
    );
  }

  return { repaired, residual };
}

export async function repairSchemaDriftWithBackup(
  db: Database.Database,
  options: GuardedSchemaDriftRepairOptions,
): Promise<GuardedSchemaDriftRepairResult> {
  const plan = planSchemaDriftRepair(db);
  if (plan.actions.length === 0) {
    return { outcome: 'no-op', plan, report: applySchemaDriftRepair(db, plan) };
  }

  options.beforeBackup?.();
  const backupResult = await options.backup();
  if (backupResult === null) return { outcome: 'backup-failed', plan };
  if (options.isConnectionCurrent && !options.isConnectionCurrent()) {
    return { outcome: 'connection-changed', plan, backupResult };
  }

  const applyPlan = planSchemaDriftRepair(db);
  const report = applySchemaDriftRepair(db, applyPlan);
  options.afterApply?.();
  return { outcome: 'applied', plan, report, backupResult };
}

export function repairSchemaDrift(db: Database.Database): RepairReport {
  return applySchemaDriftRepair(db, planSchemaDriftRepair(db));
}
