import Database from 'better-sqlite3';
import { generateSQLiteDrizzleJson, generateSQLiteMigration } from 'drizzle-kit/api';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import * as schema from '../src/main/localDb/schema';
import { runMigrationReplay } from '../src/main/localDb/migrationRunner';

export const desktopRoot = fileURLToPath(new URL('../', import.meta.url));
export const drizzleDir = path.join(desktopRoot, 'drizzle');
const require = createRequire(import.meta.url);
export const currentSnapshot = () => generateSQLiteDrizzleJson(schema);
export type Snapshot = Awaited<ReturnType<typeof currentSnapshot>>;

export async function generateAdditiveStatements(previous: Snapshot, target: Snapshot): Promise<string[]> {
  // Drizzle's rename resolvers prompt if objects disappear. Reject removals before
  // calling the API; renames and rebuilds require manually reviewed migrations.
  for (const [name, table] of Object.entries(previous.tables)) {
    if (!target.tables[name] || Object.keys(table.columns).some(column => !target.tables[name].columns[column])) {
      throw new Error(`Table/column removal or rename in ${name}; write an explicit migration.`);
    }
    for (const [columnName, column] of Object.entries(target.tables[name].columns)) {
      if (!(columnName in table.columns) && column.notNull &&
          (column.default == null || (typeof column.default === 'string' && column.default.trim().toUpperCase() === 'NULL'))) {
        throw new Error(`Adding NOT NULL column ${name}.${columnName} without a non-NULL default requires an explicit migration.`);
      }
    }
  }
  if (Object.keys(previous.views).some(name => !target.views[name])) throw new Error('View removal or rename requires an explicit migration.');
  const statements = await generateSQLiteMigration(previous, target);
  if (statements.some(sql => !/^\s*(?:CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX)\b|ALTER\s+TABLE\s+\S+\s+ADD\s+(?:COLUMN\s+)?)/i.test(sql))) {
    throw new Error('Only additive migrations can be generated automatically. Write and review the SQL/companion manually.');
  }
  return statements;
}

export async function createExpected(snapshot: Snapshot) {
  const empty = await generateSQLiteDrizzleJson({});
  const db = new Database(':memory:');
  try {
    for (const sql of await generateSQLiteMigration(empty, snapshot)) db.exec(sql);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function replay() {
  const db = new Database(':memory:');
  try {
    const extension = { win32: 'vec0.dll', darwin: 'vec0.dylib', linux: 'vec0.so' }[process.platform];
    if (!extension) throw new Error(`Unsupported replay platform: ${process.platform}`);
    db.loadExtension(path.join(desktopRoot, 'native/sqlite-vec', `${process.platform}-${process.arch}`, extension));
    db.pragma('foreign_keys = OFF');
    runMigrationReplay(db, { drizzleDir, scriptLoader: (filename) => require(filename), onMigrationStart: (migration) => { lastMigration = migration.fileName; } });
    return db;
  } catch (error) {
    db.close();
    throw new Error(`Replay failed at ${lastMigration}`, { cause: error });
  }
}
let lastMigration = '';

const quote = (name: string) => `'${name.replaceAll("'", "''")}'`;
function rows(db: Database.Database, pragma: string, name: string) {
  return db.prepare(`PRAGMA ${pragma}(${quote(name)})`).all() as Record<string, unknown>[];
}
// Drizzle does not model these frozen FTS/vec virtual tables or their shadow tables.
// All other objects, including unexpected tables and indexes, must match.
const unmanagedTables = new Set([
  'chat_messages_vec_v1', 'chat_messages_vec_v1_vector_chunks00',
  'chat_messages_vec_v1_chunks', 'chat_messages_vec_v1_info', 'chat_messages_vec_v1_rowids',
  ...['messages_fts', 'hook_group_messages_fts'].flatMap(name => [name, ...['data', 'idx', 'content', 'docsize', 'config'].map(suffix => `${name}_${suffix}`)]),
]);
function tables(db: Database.Database) {
  return (db.prepare("SELECT name FROM pragma_table_list WHERE schema='main' AND name NOT GLOB 'sqlite_*' ORDER BY name").pluck().all() as string[]).filter(name => !unmanagedTables.has(name));
}
function columns(db: Database.Database, table: string) {
  return rows(db, 'table_xinfo', table).map(({ cid, ...column }) => ({ ...column, type: String(column.type).toUpperCase(), dflt_value: typeof column.dflt_value === 'string' ? (String(column.type).toUpperCase() === 'INTEGER' && /^(true|false)$/i.test(column.dflt_value) ? (column.dflt_value.toLowerCase() === 'true' ? '1' : '0') : normalize(column.dflt_value, table)) : column.dflt_value })).sort((a,b) => String(a.name).localeCompare(String(b.name)));
}
function indexes(db: Database.Database, table: string) {
  return rows(db, 'index_list', table).map(({ name, unique, origin, partial }) => {
    let sql = normalize(ddl(db, String(name)), table);
    if (name === 'uniq_orca_workers_focused_per_team' && sql.endsWith(' where focused = true')) sql = sql.replace(/true$/, '1');
    return { name: origin === 'c' ? name : null, unique, origin, partial, columns: rows(db, 'index_xinfo', String(name)).filter(column => column.key === 1).map(({ seqno, cid, ...column }) => column), sql };
  }).sort((a,b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}
function ddl(db: Database.Database, name: string): string {
  return (db.prepare('SELECT sql FROM sqlite_schema WHERE name = ?').pluck().get(name) as string | null) ?? '';
}
// Preserve literal values and token boundaries, normalize only SQLite identifier spelling,
// redundant table qualification used by Drizzle index expressions.
function tokens(sql: string, table: string): string[] {
  const parts = sql.match(/'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|[\w$]+|[^\s]/g) ?? [];
  const normalized = parts.map(token => {
    if (token.startsWith("'")) return token;
    if (/^["`\[]/.test(token)) {
      const identifier = token.slice(1, -1).toLowerCase();
      // Keep ambiguous identifiers quoted, especially "true" vs true.
      return /^[a-z_][a-z0-9_$]*$/.test(identifier) && !/^(true|false|null|check|as|collate|autoincrement|strict|without|deferrable|initially|on|conflict)$/.test(identifier) ? identifier : JSON.stringify(identifier);
    }
    return token.toLowerCase();
  });
  return normalized.filter((token, i) => !(token === table.toLowerCase() && normalized[i+1] === '.') && !(token === '.' && normalized[i-1] === table.toLowerCase()));
}
function normalize(sql: string, table: string) { return tokens(sql, table).join(' '); }
function foreignKeys(db: Database.Database, table: string) {
  const groups = new Map<unknown, unknown[]>();
  for (const { id, ...key } of rows(db, 'foreign_key_list', table)) {
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id)!.push(key);
  }
  return [...groups.values()].map(group => JSON.stringify(group)).sort();
}
// PRAGMA does not expose CHECK, generated expressions, collations, conflict
// clauses, deferrability or AUTOINCREMENT. Compare those DDL clauses as well.
function specialClauses(db: Database.Database, table: string): string[] {
  const parts = tokens(ddl(db, table), table);
  const result: string[] = [];
  // Split table definitions only at top-level commas so expressions retain their
  // owning column (e.g. two generated columns cannot simply swap expressions).
  const first = parts.indexOf('(');
  if (first < 0) return result;
  let start = first + 1, depth = 1;
  const clauses: string[][] = [];
  for (let i = start; i < parts.length; i++) {
    if (parts[i] === '(') depth++;
    if (parts[i] === ')') depth--;
    if ((depth === 1 && parts[i] === ',') || depth === 0) {
      clauses.push(parts.slice(start, i));
      start = i+1;
      if (depth === 0) {
        if (start < parts.length) result.push(parts.slice(start).join(' '));
        break;
      }
    }
  }
  for (const clause of clauses) {
    for (let i = 0; i < clause.length; i++) {
      const token = clause[i];
      if ((token === 'check' || token === 'as') && clause[i+1] === '(') {
        let nested = 1, end = i+2;
        while (nested && end < clause.length) {
          if (clause[end] === '(') nested++;
          if (clause[end] === ')') nested--;
          end++;
        }
        // SQLite CHECK semantics are independent of column/table placement.
        result.push(`${token === 'as' ? `${clause[0]} ` : ''}${clause.slice(i, end).join(' ')}`);
        i = end-1;
      } else if (token === 'collate' || token === 'deferrable' || token === 'initially' || token === 'autoincrement' || (token === 'on' && clause[i+1] === 'conflict')) {
        result.push(`${clause[0]} ${clause.slice(Math.max(0, i-1), i+3).join(' ')}`);
      }
    }
  }
  return result.sort();
}
export function schemaDifferences(actual: Database.Database, expected: Database.Database): string[] {
  const differences: string[] = [];
  const actualTables = tables(actual);
  const expectedTables = tables(expected);
  const compare = (label: string, a: unknown, b: unknown) => {
    if (JSON.stringify(a) !== JSON.stringify(b)) differences.push(`${label}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`);
  };
  for (const table of expectedTables) {
    if (!actualTables.includes(table)) { differences.push(`Missing table ${table}`); continue; }
    const actualColumns = columns(actual, table);
    const expectedColumns = columns(expected, table);
    // 0000 retains the original product name; the historical snapshot already
    // records the newer ORM default. Pin the exact mismatch until a repair migration.
    if (table === 'sessions') {
      const title = actualColumns.find(column => column.name === 'title');
      if (title?.dflt_value === "'New CCS'" && expectedColumns.find(column => column.name === 'title')?.dflt_value === "'New Maker'") title.dflt_value = "'New Maker'";
    }
    compare(`${table} columns`, actualColumns, expectedColumns);
    compare(`${table} indexes`, indexes(actual, table), indexes(expected, table));
    compare(`${table} foreign keys`, foreignKeys(actual, table), foreignKeys(expected, table));
    const expectedClauses = specialClauses(expected, table);
    // Frozen 0034 has an additional CHECK not represented in Drizzle schema.
    const legacyCheck = "check ( status in ( 'pending' , 'running' , 'done' , 'failed' ) )";
    if (table === 'embedding_jobs' && !expectedClauses.includes(legacyCheck)) expectedClauses.push(legacyCheck);
    compare(`${table} constraints`, specialClauses(actual, table), expectedClauses.sort());
    if (/^create view/i.test(ddl(expected, table))) compare(`${table} view`, normalize(ddl(actual, table), table), normalize(ddl(expected, table), table));
  }
  for (const table of actualTables) if (!expectedTables.includes(table)) differences.push(`Unexpected table ${table}`);
  return differences;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const actual = replay();
  const expected = await createExpected(await currentSnapshot());
  try {
    const differences = schemaDifferences(actual, expected);
    if (differences.length) throw new Error(differences.join('\n'));
    console.log('Migration replay matches schema');
  } finally { actual.close(); expected.close(); }
}
