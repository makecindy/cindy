import assert from 'node:assert/strict';
import test from 'node:test';
import {
  findCompanionBasenameViolations,
  findNewMigrationCommentViolations,
  findPersistentUdfViolations,
} from '../../apps/desktop/scripts/lib/migration-policy.mjs';

// 测试价值
// - 生产入口与可观察结果：apps/desktop/scripts/lib/migration-policy.mjs（被 db:validate 调用）；
//   拦截 companion 基名不匹配、持久 DDL 引用连接级 UDF、新增 migration 含注释。
// - Bug／规则依据：docs/dev-rules/database-and-migrations.md 三条人工 Review 规则机检化。
// - 现有覆盖缺口：validate-migrations.mjs 原先仅查序号/journal/drift/CJS/冻结。
// - 最小失败输入：孤立 companion、持久 trigger 调 cjk_seg()、非冻结 SQL/TS 带注释。
// - tier：runner（纯逻辑单元测试）。

test('findCompanionBasenameViolations requires 1:1 SQL basename match', () => {
  assert.deepEqual(
    findCompanionBasenameViolations(['0001_init', '0002_foo'], ['0002_foo.ts']),
    [],
  );
  const bad = findCompanionBasenameViolations(['0001_init'], ['0002_orphan.ts']);
  assert.equal(bad.length, 1);
  assert.match(bad[0].file, /0002_orphan\.ts/);
});

test('findPersistentUdfViolations rejects connection-level UDFs in persistent triggers but allows TEMP', () => {
  const bad = findPersistentUdfViolations([
    {
      file: '0172_bad.sql',
      text: `CREATE TRIGGER t AFTER INSERT ON messages BEGIN INSERT INTO fts VALUES (cjk_seg(new.body)); END;`,
    },
  ]);
  assert.equal(bad.length, 1);
  assert.equal(bad[0].udf, 'cjk_seg');

  const okTemp = findPersistentUdfViolations([
    {
      file: '0172_ok.sql',
      text: `CREATE TEMP TRIGGER t AFTER INSERT ON messages BEGIN INSERT INTO fts VALUES (cjk_seg(new.body)); END;`,
    },
  ]);
  assert.equal(okTemp.length, 0);

  const okStringLiteral = findPersistentUdfViolations([
    {
      file: '0172_lit.sql',
      text: `INSERT INTO logs VALUES ('cjk_seg(not_a_call)');`,
    },
  ]);
  assert.equal(okStringLiteral.length, 0);
});

test('findNewMigrationCommentViolations blocks comments in unfrozen migrations and allows frozen history & statement-breakpoint', () => {
  const frozen = new Set(['apps/desktop/drizzle/0000_init.sql']);
  const violations = findNewMigrationCommentViolations(
    [
      {
        gitPath: 'apps/desktop/drizzle/0000_init.sql',
        kind: 'sql',
        text: '-- legacy comment allowed because frozen\nCREATE TABLE a(id INT);',
      },
      {
        gitPath: 'apps/desktop/drizzle/0172_clean.sql',
        kind: 'sql',
        text: `CREATE TABLE b(id INT);\n--> statement-breakpoint\nINSERT INTO b VALUES ('-- not a comment');`,
      },
      {
        gitPath: 'apps/desktop/drizzle/0173_bad.sql',
        kind: 'sql',
        text: '-- PR #999 internal note\nCREATE TABLE c(id INT);',
      },
      {
        gitPath: 'apps/desktop/drizzle/scripts/0173_bad.ts',
        kind: 'ts',
        text: '/* comment */\nfunction run() {}\nmodule.exports = { run };',
      },
      {
        gitPath: 'apps/desktop/drizzle/scripts/0172_clean.ts',
        kind: 'ts',
        text: `function run() { return 'http://example.com'; }\nmodule.exports = { run };`,
      },
    ],
    frozen,
  );
  assert.equal(violations.length, 2);
  assert.deepEqual(
    violations.map((v) => v.file).sort(),
    ['apps/desktop/drizzle/0173_bad.sql', 'apps/desktop/drizzle/scripts/0173_bad.ts'],
  );
});
