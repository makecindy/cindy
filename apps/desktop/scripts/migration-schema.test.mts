import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { generateSQLiteDrizzleJson } from 'drizzle-kit/api';
import { integer, sqliteTable, index, text } from 'drizzle-orm/sqlite-core';
import { createExpected, currentSnapshot, generateAdditiveStatements, replay, schemaDifferences } from './migration-schema.mjs';

function compare(actualSql: string, expectedSql: string) {
  const actual = new Database(':memory:');
  const expected = new Database(':memory:');
  try {
    actual.exec(actualSql);
    expected.exec(expectedSql);
    return schemaDifferences(actual, expected);
  } finally { actual.close(); expected.close(); }
}

const table = 'CREATE TABLE t (a INTEGER, b TEXT);';
const cases = [
  ['missing column', 'CREATE TABLE t (a INTEGER);', table],
  ['check constraint', 'CREATE TABLE t (a INTEGER CHECK(a > 1));', 'CREATE TABLE t (a INTEGER CHECK(a > 0));'],
  ['generated expression', 'CREATE TABLE t (a INTEGER, b AS (a+1), c AS (a+2));', 'CREATE TABLE t (a INTEGER, b AS (a+2), c AS (a+1));'],
  ['partial predicate', `${table} CREATE INDEX i ON t(a) WHERE b='A';`, `${table} CREATE INDEX i ON t(a) WHERE b='a';`],
  ['expression index', `${table} CREATE INDEX i ON t(lower(b));`, `${table} CREATE INDEX i ON t(upper(b));`],
  ['extra index', `${table} CREATE INDEX extra ON t(a);`, table],
  ['foreign key action', 'CREATE TABLE p(id INTEGER PRIMARY KEY); CREATE TABLE t(a REFERENCES p(id) ON DELETE CASCADE);', 'CREATE TABLE p(id INTEGER PRIMARY KEY); CREATE TABLE t(a REFERENCES p(id) ON DELETE SET NULL);'],
  ['quoted boolean identifier', 'CREATE TABLE t("true" INTEGER); CREATE INDEX i ON t("true") WHERE "true"=1;', 'CREATE TABLE t("true" INTEGER); CREATE INDEX i ON t("true") WHERE true=1;'],
  ['autoincrement', 'CREATE TABLE t(a INTEGER PRIMARY KEY);', 'CREATE TABLE t(a INTEGER PRIMARY KEY AUTOINCREMENT);'],
];
for (const [name, actual, expected] of cases) {
  test(`detects ${name}`, () => assert.notEqual(compare(actual, expected).length, 0));
}

test('equivalent quoting, column order and integer boolean defaults are accepted', () => {
  assert.deepEqual(compare('CREATE TABLE t (a INTEGER DEFAULT 0, b TEXT); CREATE INDEX i ON t(b) WHERE b IS NOT NULL;', 'CREATE TABLE `t` (`b` text, `a` integer DEFAULT false); CREATE INDEX `i` ON `t` (`b`) WHERE "t"."b" IS NOT NULL;'), []);
});

test('generates additive SQL and refuses rename, removal and changed index without interaction', async () => {
  const before = await generateSQLiteDrizzleJson({ t: sqliteTable('t', { a: integer('a'), b: text('b') }, t => [index('i').on(t.a)]) });
  const after = await generateSQLiteDrizzleJson({ t: sqliteTable('t', { a: integer('a'), b: text('b'), c: text('c') }, t => [index('i').on(t.a)]) });
  const actual = await createExpected(before);
  const expected = await createExpected(after);
  try {
    const statements = await generateAdditiveStatements(before, after);
    assert.equal(statements.length, 1);
    actual.exec(statements[0]);
    assert.deepEqual(schemaDifferences(actual, expected), []);
  } finally { actual.close(); expected.close(); }
  const renamed = await generateSQLiteDrizzleJson({ t: sqliteTable('t', { a: integer('a'), renamed: text('renamed') }) });
  await assert.rejects(generateAdditiveStatements(before, renamed), /removal or rename/);
  await assert.rejects(generateAdditiveStatements(before, await generateSQLiteDrizzleJson({})), /removal or rename/);
  const changedIndex = await generateSQLiteDrizzleJson({ t: sqliteTable('t', { a: integer('a'), b: text('b') }, t => [index('i').on(t.b)]) });
  await assert.rejects(generateAdditiveStatements(before, changedIndex), /Only additive/);
});

test('all real migrations replay to current schema without snapshots', async () => {
  const actual = replay();
  const expected = await createExpected(await currentSnapshot());
  try { assert.deepEqual(schemaDifferences(actual, expected), []); }
  finally { actual.close(); expected.close(); }
});

test('new columns can be applied to an existing row', async () => {
  const before = await generateSQLiteDrizzleJson({ t: sqliteTable('t', { a: integer('a') }) });
  const unsafe = await generateSQLiteDrizzleJson({ t: sqliteTable('t', { a: integer('a'), b: text('b').notNull() }) });
  await assert.rejects(generateAdditiveStatements(before, unsafe), /without a non-NULL default/);
  const safe = await generateSQLiteDrizzleJson({ t: sqliteTable('t', { a: integer('a'), b: text('b').notNull().default('ready'), c: text('c') }) });
  const db = await createExpected(before);
  try {
    db.exec('INSERT INTO t (a) VALUES (1)');
    for (const sql of await generateAdditiveStatements(before, safe)) db.exec(sql);
    assert.deepEqual(db.prepare('SELECT b, c FROM t').get(), { b: 'ready', c: null });
  } finally { db.close(); }
});
