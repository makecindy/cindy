import assert from 'node:assert/strict';
import test from 'node:test';
import {
  findCompanionBasenameViolations,
  findNewMigrationCommentViolations,
  findPersistentUdfViolations,
  hasSqlComment,
  hasTsComment,
} from '../../apps/desktop/scripts/lib/migration-policy.mjs';

// 测试价值
// - 生产入口与可观察结果：apps/desktop/scripts/lib/migration-policy.mjs（被 db:validate 调用）；
//   拦截 companion 基名不匹配、持久 DDL 引用连接级 UDF、新增 migration 含注释。
// - Bug／规则依据：docs/dev-rules/database-and-migrations.md 三条人工 Review 规则机检化。
// - 现有覆盖缺口：validate-migrations.mjs 原先仅查序号/journal/drift/CJS/冻结。
// - 最小失败输入：孤立 companion、持久 trigger/view/generated column/index 调 UDF（含引号/多语句）、
//   非冻结 SQL/TS 带注释（含模板插值内注释）；合法一次性 DML 回填与正则字面量必须放行。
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

test('findPersistentUdfViolations rejects UDFs in persistent DDL (triggers/views/tables/indexes/alter) including quoted calls and multi-statement triggers', () => {
  const persistentCases = [
    {
      file: '0172_trigger.sql',
      text: `CREATE TRIGGER t AFTER INSERT ON messages BEGIN INSERT INTO fts VALUES (cjk_seg(new.body)); END;`,
      udf: 'cjk_seg',
    },
    {
      file: '0172_quoted_double.sql',
      text: `CREATE TRIGGER t AFTER INSERT ON messages BEGIN INSERT INTO fts VALUES ("cjk_seg"(new.body)); END;`,
      udf: 'cjk_seg',
    },
    {
      file: '0172_quoted_backtick.sql',
      text: 'CREATE VIEW v AS SELECT `cjk_seg`(content) FROM messages;',
      udf: 'cjk_seg',
    },
    {
      file: '0172_quoted_bracket.sql',
      text: `CREATE TABLE t (id INT, seg TEXT GENERATED ALWAYS AS ([cindy_compact_tool_result](body)) STORED);`,
      udf: 'cindy_compact_tool_result',
    },
    {
      file: '0172_alter_generated.sql',
      text: `ALTER TABLE messages ADD COLUMN seg TEXT GENERATED ALWAYS AS (cjk_seg(content)) VIRTUAL;`,
      udf: 'cjk_seg',
    },
    {
      file: '0172_expr_index.sql',
      text: `CREATE INDEX idx_seg ON messages (cjk_seg(content));`,
      udf: 'cjk_seg',
    },
    {
      file: '0172_view_join.sql',
      text: 'CREATE VIEW v AS SELECT m.id FROM messages m JOIN fts f ON cjk_seg(m.body) = f.body;',
      udf: 'cjk_seg',
    },
    {
      file: '0172_trigger_join.sql',
      text: 'CREATE TRIGGER t AFTER INSERT ON messages BEGIN INSERT INTO cjk_seg (id) SELECT m.id FROM messages m JOIN fts f ON "cindy_compact_tool_result"(m.body) = f.body; END;',
      udf: 'cindy_compact_tool_result',
    },
    {
      file: '0172_multi_stmt_trigger_with_case_and_create_temp_text.sql',
      text: `CREATE TRIGGER "CREATE TEMP" AFTER INSERT ON messages
        BEGIN
          DELETE FROM fts WHERE id = old.id;
          INSERT INTO fts VALUES (
            CASE WHEN new.body IS NOT NULL THEN "cjk_seg" /* inline */ (new.body) ELSE '' END
          );
        END;`,
      udf: 'cjk_seg',
    },
    {
      file: '0172_apostrophe_in_comment.sql',
      text: `-- don't hide the trigger below\nCREATE VIEW v AS SELECT cjk_seg(content) FROM messages;`,
      udf: 'cjk_seg',
    },
  ];

  for (const tc of persistentCases) {
    const hits = findPersistentUdfViolations([{ file: tc.file, text: tc.text }]);
    assert.equal(hits.length, 1, `expected violation for ${tc.file}`);
    assert.equal(hits[0].udf, tc.udf);
  }
});

test('findPersistentUdfViolations allows TEMP DDL, one-shot DML backfills, CTAS, and string literals', () => {
  const allowedCases = [
    {
      file: '0172_temp_trigger.sql',
      text: `CREATE TEMP TRIGGER t AFTER INSERT ON messages BEGIN DELETE FROM fts WHERE id = old.id; INSERT INTO fts VALUES (cjk_seg(new.body)); END;`,
    },
    {
      file: '0172_temporary_view.sql',
      text: `CREATE TEMPORARY VIEW v AS SELECT cjk_seg(content) FROM messages;`,
    },
    {
      file: '0172_temp_qualified_trigger.sql',
      text: `CREATE TRIGGER IF NOT EXISTS temp.t AFTER INSERT ON messages BEGIN INSERT INTO fts VALUES (cjk_seg(new.body)); END;`,
    },
    {
      file: '0172_update_backfill.sql',
      text: `UPDATE messages_fts SET content = cjk_seg(content);`,
    },
    {
      file: '0172_insert_backfill.sql',
      text: `INSERT INTO messages_fts SELECT id, cjk_seg(content) FROM messages;`,
    },
    {
      file: '0172_cte_backfill.sql',
      text: `WITH rows AS (SELECT id, cindy_compact_tool_result(content) AS c FROM messages) UPDATE messages SET content = (SELECT c FROM rows WHERE rows.id = messages.id);`,
    },
    {
      file: '0172_ctas.sql',
      text: `CREATE TABLE tmp_backfill AS SELECT id, cjk_seg(content) AS seg FROM messages;`,
    },
    {
      file: '0172_string_literal.sql',
      text: `CREATE TRIGGER t AFTER INSERT ON messages BEGIN INSERT INTO logs VALUES ('cjk_seg(not_a_call)'); END;`,
    },
    {
      file: '0172_table_named_after_udf.sql',
      text: `CREATE TABLE cjk_seg (id INTEGER PRIMARY KEY);`,
    },
    {
      file: '0172_object_names.sql',
      text: 'CREATE VIEW IF NOT EXISTS main."cjk_seg" (id) AS SELECT id FROM messages; CREATE UNIQUE INDEX IF NOT EXISTS main.idx ON "cindy_compact_tool_result" (id); CREATE TABLE refs (id REFERENCES cjk_seg (id));',
    },
    {
      file: '0172_insert_target_name.sql',
      text: 'CREATE TRIGGER t AFTER INSERT ON messages BEGIN INSERT OR IGNORE INTO cjk_seg (id) VALUES (new.id); END;',
    },
  ];

  for (const tc of allowedCases) {
    const hits = findPersistentUdfViolations([{ file: tc.file, text: tc.text }]);
    assert.equal(hits.length, 0, `expected no violation for ${tc.file}, got ${JSON.stringify(hits)}`);
  }
});

test('hasTsComment distinguishes regex literals and template interpolations accurately', () => {
  assert.equal(hasTsComment(`const re = /[/*]/;\nexport const x = re.test('a/b');`), false);
  assert.equal(hasTsComment(`const re = /https?:\\/\\/foo\\/*bar/g;`), false);
  assert.equal(hasTsComment(`const s = \`http://example.com /* not */ // not \${/[/*]/.test(x)}/* tail */\`;`), false);
  assert.equal(hasTsComment(`const x = (1) / /[/*]/.source.length;`), false);
  assert.equal(hasTsComment(`const s = \`prefix \${/* real comment */ x}\`;`), true);
  assert.equal(hasTsComment(`const s = \`prefix \${x // real line comment\n}\`;`), true);
  assert.equal(hasTsComment(`const s = \`outer // ok \${\`inner \${/* nested */ 1}\`}\`;`), true);
  assert.equal(hasTsComment(`function run(/* inline */) { return 1; }`), true);
  assert.equal(hasTsComment(`const x = 1; // trailing eof`), true);
});

test('hasTsComment rejects own-line comments throughout companion scripts', () => {
  for (const comment of ['// own line', '/* own line */']) {
    for (const source of [
      '${comment}\nfunction run() {}',
      'const first = 1;\n${comment}\nconst second = 2;',
      'function run() {\n  ${comment}\n  return 1;\n}',
      'const value = `${\n  ${comment}\n  1\n}`;',
      'module.exports = { run };\n${comment}',
    ]) {
      assert.equal(hasTsComment(source.replaceAll('${comment}', comment)), true, source);
    }
  }
});

test('hasSqlComment handles quotes, comments with apostrophes, and Drizzle statement-breakpoint', () => {
  assert.equal(hasSqlComment(`CREATE TABLE b(id INT);\n--> statement-breakpoint\nINSERT INTO b VALUES ('-- not a comment', '/* also not */');`), false);
  assert.equal(hasSqlComment(`SELECT "col--name" FROM b;`), false);
  assert.equal(hasSqlComment(`-- don't allow\nSELECT 1;`), true);
  assert.equal(hasSqlComment('SELECT 1;--> statement-breakpoint\r\nSELECT 2;'), false);
  assert.equal(hasSqlComment('SELECT 1;--> statement-breakpoint\rSELECT 2;'), true);
  assert.equal(hasSqlComment('SELECT 1; --> statement-breakpoint'), false);
  assert.equal(hasSqlComment('SELECT 1;--> statement-breakpoint extra text'), true);
  assert.equal(hasSqlComment(`/* block */ SELECT 1;`), true);
});

test('persistent UDF validation shares SQL rules across files and companion database calls', () => {
  const trigger = `CREATE TRIGGER t AFTER INSERT ON messages BEGIN
    INSERT INTO fts VALUES (new.id);
    INSERT INTO fts VALUES (cjk_seg(new.content));
  END;`;
  const violations = findPersistentUdfViolations([
    { file: '0172_placeholder.sql', text: 'SELECT 1;' },
    { file: '0173_split.sql', text: 'SELECT 1;--> statement-breakpoint\nCREATE VIEW v AS SELECT cjk_seg(content) FROM messages;' },
    {
      file: 'scripts/0172_placeholder.ts',
      kind: 'ts',
      text: [
        'function run(db) {',
        '  db.exec(`' + trigger.replace('ON messages BEGIN', 'ON messages WHEN new.role IN ${roles} BEGIN') + '`);',
        `  db.prepare('CREATE VIEW v AS SELECT "cindy_compact_tool_result"(content) FROM messages').run();`,
        '  db.exec(`' + trigger.replace('CREATE TRIGGER', 'CREATE TEMP TRIGGER') + '`);',
        "  db.prepare('UPDATE messages SET content = cjk_seg(content)').run();",
        '  console.log(`' + trigger + '`);',
        '}',
      ].join('\n'),
    },
  ]);

  assert.deepEqual(violations.map(({ file, udf }) => [file, udf]), [
    ['drizzle/0173_split.sql', 'cjk_seg'],
    ['drizzle/scripts/0172_placeholder.ts', 'cjk_seg'],
    ['drizzle/scripts/0172_placeholder.ts', 'cindy_compact_tool_result'],
  ]);
});

test('SQL file and companion statement boundaries preserve the whole trigger but not the following backfill', () => {
  const firstSteps = `CREATE TRIGGER t AFTER INSERT ON messages
    --> statement-breakpoint
    BEGIN
      INSERT INTO fts VALUES (CASE WHEN new.id > 0 THEN new.end ELSE 'END;' END);--> statement-breakpoint
      INSERT INTO fts VALUES (new.end);
      --> statement-breakpoint`;
  const closing = `END;--> statement-breakpoint
    UPDATE messages SET content = cjk_seg(content);`;
  for (const kind of ['sql', 'ts']) {
    const file = kind === 'sql' ? '0174_trigger.sql' : 'scripts/0174_trigger.ts';
    for (const inside of ['', 'INSERT INTO fts VALUES (cindy_compact_tool_result(new.content));']) {
      const sql = [firstSteps, inside, closing].join('\n');
      const text = kind === 'sql' ? sql : 'db.exec(' + JSON.stringify(sql) + ');';
      const violations = findPersistentUdfViolations([{ file, kind, text }]);
      assert.deepEqual(violations.map(({ udf }) => udf), inside ? ['cindy_compact_tool_result'] : [], kind);
    }
  }
});

test('both companion SQL policies inspect the same static arguments through TypeScript wrappers', () => {
  const gitPath = 'apps/desktop/drizzle/scripts/0172_policy.ts';
  const ddl = 'CREATE VIEW v AS SELECT cjk_seg(content) FROM messages;';
  const cases = [
    [`db.exec((` + JSON.stringify(ddl + ' -- comment') + ') as string);', true, true],
    [`db.prepare((` + JSON.stringify('/* comment */ ' + ddl) + ') satisfies string);', true, true],
    ['db.prepare((<string>' + JSON.stringify(ddl) + ')!);', true, false],
    ['db.exec(' + JSON.stringify(ddl.replace('cjk_seg', 'lower') + ' --> statement-breakpoint') + ');', false, true],
    [`db.exec("INSERT INTO logs VALUES ('-- content', '/* content */')");`, false, false],
    ['console.log(' + JSON.stringify(ddl + ' -- log') + ');', false, false],
    ['db.exec(tag`' + ddl + ' -- tag output unknown`);', false, false],
  ];
  for (const [text, udf, commented] of cases) {
    const entry = { gitPath, file: 'scripts/0172_policy.ts', kind: 'ts', text };
    assert.equal(findPersistentUdfViolations([entry]).length, Number(udf), text);
    assert.equal(findNewMigrationCommentViolations([entry], []).length, Number(commented), text);
    assert.deepEqual(findNewMigrationCommentViolations([entry], [gitPath]), [], text);
  }
});

test('findNewMigrationCommentViolations blocks comments in unfrozen migrations and allows frozen history, statement-breakpoint, and regexes', () => {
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
        gitPath: 'apps/desktop/drizzle/scripts/0174_bad_template.ts',
        kind: 'ts',
        text: 'function run(x: string) { return `${/* hidden */ x}`; }\nmodule.exports = { run };',
      },
      {
        gitPath: 'apps/desktop/drizzle/scripts/0172_clean.ts',
        kind: 'ts',
        text: `function run(p: string) { const re = /[/*]/; return re.test('http://example.com/' + p); }\nmodule.exports = { run };`,
      },
    ],
    frozen,
  );
  assert.equal(violations.length, 3);
  assert.deepEqual(
    violations.map((v) => v.file).sort(),
    [
      'apps/desktop/drizzle/0173_bad.sql',
      'apps/desktop/drizzle/scripts/0173_bad.ts',
      'apps/desktop/drizzle/scripts/0174_bad_template.ts',
    ],
  );
});
