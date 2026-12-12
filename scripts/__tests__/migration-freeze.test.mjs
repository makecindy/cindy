import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

import {
  findBaselineMigrationChanges,
  findFrozenMigrationChanges,
  normalizedSha256,
  readGitBlobsBatch,
  resolveMainBaseline,
  validateMigrationFreeze,
} from '../../apps/desktop/scripts/lib/migration-freeze.mjs';

function git(repo, ...args) {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf-8' }).trim();
}

function createFixture() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-migration-freeze-'));
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Migration Freeze Test');
  git(repo, 'config', 'user.email', 'migration-freeze@example.invalid');
  const drizzleDir = path.join(repo, 'apps', 'desktop', 'drizzle');
  fs.mkdirSync(drizzleDir, { recursive: true });
  const initialSql = 'CREATE TABLE sample (id TEXT PRIMARY KEY);\n';
  fs.writeFileSync(path.join(drizzleDir, '0000_init.sql'), initialSql);
  const scriptsDir = path.join(drizzleDir, 'scripts');
  fs.mkdirSync(scriptsDir, { recursive: true });
  const initialScript = 'function run() {}\nmodule.exports = { run };\n';
  fs.writeFileSync(path.join(scriptsDir, '0000_init.ts'), initialScript);
  const baselinePath = path.join(drizzleDir, 'migration-baseline.json');
  fs.writeFileSync(
    baselinePath,
    `${JSON.stringify({
      version: 1,
      algorithm: 'sha256',
      lineEndings: 'lf',
      sourceCommit: '1'.repeat(40),
      migrations: { '0000_init.sql': normalizedSha256(initialSql) },
    }, null, 2)}\n`,
  );
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'initial migration');
  const runtimeSourceCommit = git(repo, 'rev-parse', 'HEAD');
  fs.writeFileSync(
    baselinePath,
    `${JSON.stringify({
      version: 2,
      algorithm: 'sha256',
      lineEndings: 'lf',
      sourceCommit: '1'.repeat(40),
      runtimeSourceCommit,
      migrations: { '0000_init.sql': normalizedSha256(initialSql) },
      runtimeScripts: { '0000_init.ts': normalizedSha256(initialScript) },
    }, null, 2)}\n`,
  );
  git(repo, 'add', baselinePath);
  git(repo, 'commit', '-m', 'freeze migrated runtime scripts');
  const anchor = git(repo, 'rev-parse', 'HEAD');
  return {
    repo,
    anchor,
    cleanup: () => fs.rmSync(repo, { recursive: true, force: true }),
  };
}

test('fixed baseline allows new migrations while migrated SQL stays unchanged', () => {
  const fixture = createFixture();
  try {
    fs.writeFileSync(
      path.join(fixture.repo, 'apps', 'desktop', 'drizzle', '0001_new.sql'),
      'ALTER TABLE sample ADD COLUMN name TEXT;\n',
    );
    assert.deepEqual(findBaselineMigrationChanges(fixture.repo).violations, []);
  } finally {
    fixture.cleanup();
  }
});

test('fixed baseline rejects modifying or deleting migrated SQL', () => {
  const fixture = createFixture();
  const migrationPath = path.join(fixture.repo, 'apps', 'desktop', 'drizzle', '0000_init.sql');
  try {
    fs.writeFileSync(migrationPath, 'CREATE TABLE sample (id TEXT PRIMARY KEY, name TEXT);\n');
    assert.deepEqual(findBaselineMigrationChanges(fixture.repo).violations, [
      { path: 'apps/desktop/drizzle/0000_init.sql', kind: 'modified' },
    ]);
    fs.rmSync(migrationPath);
    assert.deepEqual(findBaselineMigrationChanges(fixture.repo).violations, [
      { path: 'apps/desktop/drizzle/0000_init.sql', kind: 'deleted' },
    ]);
  } finally {
    fixture.cleanup();
  }
});

test('fixed baseline rejects modifying or deleting migrated runtime scripts', () => {
  const fixture = createFixture();
  const scriptPath = path.join(fixture.repo, 'apps', 'desktop', 'drizzle', 'scripts', '0000_init.ts');
  try {
    fs.writeFileSync(scriptPath, 'function run() { return 1; }\nmodule.exports = { run };\n');
    assert.deepEqual(findBaselineMigrationChanges(fixture.repo).violations, [
      { path: 'apps/desktop/drizzle/scripts/0000_init.ts', kind: 'modified' },
    ]);
    fs.rmSync(scriptPath);
    assert.deepEqual(findBaselineMigrationChanges(fixture.repo).violations, [
      { path: 'apps/desktop/drizzle/scripts/0000_init.ts', kind: 'deleted' },
    ]);
  } finally {
    fixture.cleanup();
  }
});

test('fixed baseline rejects paired runtime script and hash tampering', () => {
  const fixture = createFixture();
  const drizzleDir = path.join(fixture.repo, 'apps', 'desktop', 'drizzle');
  const scriptPath = path.join(drizzleDir, 'scripts', '0000_init.ts');
  const baselinePath = path.join(drizzleDir, 'migration-baseline.json');
  try {
    const changedScript = 'function run() { return 1; }\nmodule.exports = { run };\n';
    fs.writeFileSync(scriptPath, changedScript);
    const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf-8'));
    baseline.runtimeScripts['0000_init.ts'] = normalizedSha256(changedScript);
    fs.writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`);

    assert.throws(
      () => findBaselineMigrationChanges(fixture.repo),
      /runtime script 指纹与 .* 不一致/,
    );
    assert.deepEqual(
      findFrozenMigrationChanges(
        fixture.repo,
        fixture.anchor,
        new Set(['apps/desktop/drizzle/scripts/0000_init.ts']),
      ).violations,
      [
        {
          path: 'apps/desktop/drizzle/migration-baseline.json',
          kind: 'modified-runtime-baseline',
        },
      ],
    );
  } finally {
    fixture.cleanup();
  }
});

test('new repository main baseline keeps freezing committed migrations', () => {
  const fixture = createFixture();
  try {
    assert.deepEqual(findFrozenMigrationChanges(fixture.repo, fixture.anchor).violations, []);
    assert.deepEqual(
      resolveMainBaseline(fixture.repo, { XDT_MIGRATION_BASE_REF: fixture.anchor }),
      { ref: fixture.anchor, commit: fixture.anchor },
    );
  } finally {
    fixture.cleanup();
  }
});

test('new repository main baseline freezes companion runtime scripts', () => {
  const fixture = createFixture();
  const scriptPath = path.join(
    fixture.repo,
    'apps',
    'desktop',
    'drizzle',
    'scripts',
    '0000_init.ts',
  );
  try {
    fs.writeFileSync(
      scriptPath,
      'function run() { return 1; }\nmodule.exports = { run };\n',
    );
    assert.deepEqual(findFrozenMigrationChanges(fixture.repo, fixture.anchor).violations, [
      { path: 'apps/desktop/drizzle/scripts/0000_init.ts', kind: 'modified' },
    ]);

    fs.rmSync(scriptPath);
    assert.deepEqual(findFrozenMigrationChanges(fixture.repo, fixture.anchor).violations, [
      { path: 'apps/desktop/drizzle/scripts/0000_init.ts', kind: 'deleted' },
    ]);
  } finally {
    fixture.cleanup();
  }
});

test('adding a runtime script to an already-frozen SQL changes its identity', () => {
  const fixture = createFixture();
  const scriptPath = path.join(
    fixture.repo,
    'apps',
    'desktop',
    'drizzle',
    'scripts',
    '0000_init.ts',
  );
  try {
    fs.rmSync(scriptPath);
    git(fixture.repo, 'add', '-u');
    git(fixture.repo, 'commit', '-m', 'baseline without runtime script');
    const noScriptAnchor = git(fixture.repo, 'rev-parse', 'HEAD');
    fs.writeFileSync(scriptPath, 'function run() {}\nmodule.exports = { run };\n');
    assert.deepEqual(findFrozenMigrationChanges(fixture.repo, noScriptAnchor).violations, [
      {
        path: 'apps/desktop/drizzle/scripts/0000_init.ts',
        kind: 'added-runtime-script',
      },
    ]);
  } finally {
    fixture.cleanup();
  }
});

test('a new migration may add its companion runtime script', () => {
  const fixture = createFixture();
  try {
    const drizzleDir = path.join(fixture.repo, 'apps', 'desktop', 'drizzle');
    fs.writeFileSync(path.join(drizzleDir, '0001_new.sql'), 'SELECT 1;\n');
    fs.writeFileSync(
      path.join(drizzleDir, 'scripts', '0001_new.ts'),
      'function run() {}\nmodule.exports = { run };\n',
    );
    assert.deepEqual(findFrozenMigrationChanges(fixture.repo, fixture.anchor).violations, []);
  } finally {
    fixture.cleanup();
  }
});

test('fixed runtime baseline permits restoring a script after main recorded a bad identity', () => {
  const fixture = createFixture();
  const scriptPath = path.join(
    fixture.repo,
    'apps',
    'desktop',
    'drizzle',
    'scripts',
    '0000_init.ts',
  );
  try {
    const canonical = fs.readFileSync(scriptPath, 'utf-8');
    fs.writeFileSync(
      scriptPath,
      'function run() { return 1; }\nmodule.exports = { run };\n',
    );
    git(fixture.repo, 'add', scriptPath);
    git(fixture.repo, 'commit', '-m', 'bad historical edit');
    const badMain = git(fixture.repo, 'rev-parse', 'HEAD');

    fs.writeFileSync(scriptPath, canonical);
    const result = validateMigrationFreeze(fixture.repo, {
      XDT_MIGRATION_BASE_REF: badMain,
    });
    assert.deepEqual(result.fixedCheck.violations, []);
    assert.deepEqual(result.mainCheck?.violations, []);
  } finally {
    fixture.cleanup();
  }
});

test('readGitBlobsBatch returns empty map for empty path list and rejects missing or tree objects', () => {
  const fixture = createFixture();
  try {
    const empty = readGitBlobsBatch(fixture.repo, fixture.anchor, []);
    assert.equal(empty.size, 0);

    assert.throws(
      () => readGitBlobsBatch(fixture.repo, fixture.anchor, ['apps/desktop/drizzle/does-not-exist.sql']),
      /missing/,
    );

    assert.throws(
      () => readGitBlobsBatch(fixture.repo, fixture.anchor, ['apps/desktop/drizzle']),
      /expected blob .* got tree/,
    );

    assert.throws(
      () => readGitBlobsBatch(fixture.repo, fixture.anchor, ['apps/desktop/drizzle/0000_init.sql\nHEAD']),
      /invalid path/,
    );
  } finally {
    fixture.cleanup();
  }
});

test('readGitBlobsBatch preserves multibyte UTF-8 boundaries and CRLF normalization across batched blobs', () => {
  const fixture = createFixture();
  try {
    const drizzleDir = path.join(fixture.repo, 'apps', 'desktop', 'drizzle');
    const scriptsDir = path.join(drizzleDir, 'scripts');
    const utf8Sql = [
      '-- 中文注释：验证多字节字节长度切分与 CRLF 归一化 🚀',
      "CREATE TABLE utf8_notes (id TEXT PRIMARY KEY, label TEXT DEFAULT '测试数据：中文边界');",
      '',
    ].join('\n');
    const utf8Script = [
      'function run() {',
      '  const label = "中文脚本内容：确保后续 blob 零偏移错位 🎯";',
      '  return label;',
      '}',
      'module.exports = { run };',
      '',
    ].join('\n');
    const trailingSql = "CREATE TABLE trailing_check (id TEXT PRIMARY KEY, note TEXT DEFAULT '末尾文件');\n";

    fs.writeFileSync(path.join(drizzleDir, '0001_utf8_notes.sql'), utf8Sql);
    fs.writeFileSync(path.join(scriptsDir, '0001_utf8_notes.ts'), utf8Script);
    fs.writeFileSync(path.join(drizzleDir, '0002_trailing.sql'), trailingSql);
    git(fixture.repo, 'add', '.');
    git(fixture.repo, 'commit', '-m', 'add multibyte UTF-8 migrations');
    const utf8Anchor = git(fixture.repo, 'rev-parse', 'HEAD');

    const blobs = readGitBlobsBatch(fixture.repo, utf8Anchor, [
      'apps/desktop/drizzle/0001_utf8_notes.sql',
      'apps/desktop/drizzle/scripts/0001_utf8_notes.ts',
      'apps/desktop/drizzle/0002_trailing.sql',
      'apps/desktop/drizzle/0001_utf8_notes.sql',
    ]);
    assert.equal(blobs.size, 3);
    assert.equal(blobs.get('apps/desktop/drizzle/0001_utf8_notes.sql'), utf8Sql);
    assert.equal(blobs.get('apps/desktop/drizzle/scripts/0001_utf8_notes.ts'), utf8Script);
    assert.equal(blobs.get('apps/desktop/drizzle/0002_trailing.sql'), trailingSql);

    fs.writeFileSync(
      path.join(drizzleDir, '0001_utf8_notes.sql'),
      utf8Sql.replace(/\n/g, '\r\n'),
    );
    fs.writeFileSync(
      path.join(scriptsDir, '0001_utf8_notes.ts'),
      utf8Script.replace(/\n/g, '\r\n'),
    );
    assert.deepEqual(findFrozenMigrationChanges(fixture.repo, utf8Anchor).violations, []);
  } finally {
    fixture.cleanup();
  }
});

test('batched freeze validation handles large multi-file sets and reports exact violations', () => {
  const fixture = createFixture();
  try {
    const drizzleDir = path.join(fixture.repo, 'apps', 'desktop', 'drizzle');
    const scriptsDir = path.join(drizzleDir, 'scripts');
    const total = 40;
    for (let i = 1; i <= total; i += 1) {
      const seq = String(i).padStart(4, '0');
      const sqlPayload = `-- 迁移 ${seq} 中文说明\nCREATE TABLE t_${seq} (id TEXT PRIMARY KEY, body TEXT DEFAULT '${'甲'.repeat(120)}');\n`;
      fs.writeFileSync(path.join(drizzleDir, `${seq}_batch.sql`), sqlPayload);
      if (i % 2 === 0) {
        fs.writeFileSync(
          path.join(scriptsDir, `${seq}_batch.ts`),
          `function run() { return "${'乙'.repeat(80)}_${seq}"; }\nmodule.exports = { run };\n`,
        );
      }
    }
    git(fixture.repo, 'add', '.');
    git(fixture.repo, 'commit', '-m', 'add large migration batch');
    const batchAnchor = git(fixture.repo, 'rev-parse', 'HEAD');

    const clean = findFrozenMigrationChanges(fixture.repo, batchAnchor);
    assert.equal(clean.migrationCount, total + 1);
    assert.equal(clean.runtimeScriptCount, total / 2 + 1);
    assert.deepEqual(clean.violations, []);

    fs.rmSync(path.join(drizzleDir, '0005_batch.sql'));
    fs.writeFileSync(path.join(drizzleDir, '0012_batch.sql'), 'SELECT 12;\n');
    fs.writeFileSync(
      path.join(scriptsDir, '0013_batch.ts'),
      'function run() {}\nmodule.exports = { run };\n',
    );
    fs.writeFileSync(
      path.join(scriptsDir, '0020_batch.ts'),
      'function run() { return "changed"; }\nmodule.exports = { run };\n',
    );

    assert.deepEqual(findFrozenMigrationChanges(fixture.repo, batchAnchor).violations, [
      { path: 'apps/desktop/drizzle/0005_batch.sql', kind: 'deleted' },
      { path: 'apps/desktop/drizzle/0012_batch.sql', kind: 'modified' },
      { path: 'apps/desktop/drizzle/scripts/0013_batch.ts', kind: 'added-runtime-script' },
      { path: 'apps/desktop/drizzle/scripts/0020_batch.ts', kind: 'modified' },
    ]);
  } finally {
    fixture.cleanup();
  }
});

test('findFrozenMigrationChanges wraps missing baseline commit errors consistently', () => {
  const fixture = createFixture();
  try {
    const baselinePath = path.join(fixture.repo, 'apps', 'desktop', 'drizzle', 'migration-baseline.json');
    fs.rmSync(baselinePath);
    git(fixture.repo, 'add', '-u');
    git(fixture.repo, 'commit', '-m', 'remove baseline');
    const missingBaselineAnchor = git(fixture.repo, 'rev-parse', 'HEAD');

    assert.throws(
      () => findFrozenMigrationChanges(fixture.repo, missingBaselineAnchor),
      /无法核对 .* 的 runtime baseline/,
    );
  } finally {
    fixture.cleanup();
  }
});
