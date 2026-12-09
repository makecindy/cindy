#!/usr/bin/env node
/* global console, process */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import { validateMigrationFreeze } from './lib/migration-freeze.mjs';
import {
  findCompanionBasenameViolations,
  findNewMigrationCommentViolations,
  findPersistentUdfViolations,
} from './lib/migration-policy.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DESKTOP_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(DESKTOP_ROOT, '..', '..');
const DRIZZLE_DIR = path.join(DESKTOP_ROOT, 'drizzle');
const META_DIR = path.join(DRIZZLE_DIR, 'meta');
const JOURNAL_PATH = path.join(META_DIR, '_journal.json');

/**
 * 失败时统一打印格式 + exit 1。
 * @param {string} msg
 */
function fail(msg) {
  console.error(`[db:validate] FAIL: ${msg}`);
  process.exit(1);
}

function info(msg) {
  console.log(`[db:validate] ${msg}`);
}

if (!fs.existsSync(DRIZZLE_DIR)) {
  fail(`drizzle 目录不存在：${DRIZZLE_DIR}`);
}

/** @type {{ seq: number, file: string, tag: string }[]} */
const sqlFiles = [];
for (const entry of fs.readdirSync(DRIZZLE_DIR, { withFileTypes: true })) {
  if (entry.isDirectory()) continue;
  if (!entry.isFile()) continue;
  const match = entry.name.match(/^(\d{4})_(.+)\.sql$/);
  if (!match) continue;
  const seq = parseInt(match[1], 10);
  const tag = `${match[1]}_${match[2]}`;
  sqlFiles.push({ seq, file: entry.name, tag });
}

if (sqlFiles.length === 0) {
  fail(`drizzle/ 下没有任何 NNNN_*.sql migration 文件`);
}

sqlFiles.sort((a, b) => a.seq - b.seq);

const seenSeqs = new Set();
for (let i = 0; i < sqlFiles.length; i++) {
  const { seq, file } = sqlFiles[i];
  if (seenSeqs.has(seq)) {
    fail(`序号 ${String(seq).padStart(4, '0')} 重复（${file}）`);
  }
  seenSeqs.add(seq);
  if (seq !== i) {
    if (i === 0) {
      fail(`序号必须从 0000 开始，但首个文件是 ${file}（seq=${seq}）`);
    } else {
      const missing = String(i).padStart(4, '0');
      fail(`序号 ${missing} 缺失（${file} 跳到 ${String(seq).padStart(4, '0')}）`);
    }
  }
}
const maxSeq = sqlFiles[sqlFiles.length - 1].seq;
info(`step 1/5 ok — ${sqlFiles.length} sql file(s), seq 0000..${String(maxSeq).padStart(4, '0')}`);

if (!fs.existsSync(JOURNAL_PATH)) {
  fail(`drizzle/meta/_journal.json 不存在，请恢复迁移历史`);
}

let journal;
try {
  journal = JSON.parse(fs.readFileSync(JOURNAL_PATH, 'utf-8'));
} catch (err) {
  fail(`_journal.json 解析失败：${err instanceof Error ? err.message : String(err)}`);
}

if (!Array.isArray(journal.entries)) {
  fail(`_journal.json 缺少 entries 数组`);
}

/** @type {{ idx: number, tag: string }[]} */
const entries = journal.entries;

if (entries.length !== sqlFiles.length) {
  fail(
    `_journal.json.entries 数量 ${entries.length} ≠ sql 文件数量 ${sqlFiles.length}；` +
      `请核对 SQL 与 journal 的迁移序号。`,
  );
}

for (let i = 0; i < entries.length; i++) {
  const entry = entries[i];
  if (typeof entry.idx !== 'number') {
    fail(`_journal.json entries[${i}] 缺少 idx 字段`);
  }
  if (entry.idx !== i) {
    fail(`_journal.json entries[${i}].idx = ${entry.idx}（应为 ${i}）`);
  }
  if (typeof entry.tag !== 'string') {
    fail(`_journal.json entries[${i}] 缺少 tag 字段`);
  }
  const expectedTag = sqlFiles[i].tag;
  if (entry.tag !== expectedTag) {
    fail(
      `_journal.json entries[${i}].tag = "${entry.tag}"，但对应的 sql 文件 tag 是 "${expectedTag}"（${sqlFiles[i].file}）`,
    );
  }
}
const snapshotFiles = fs.readdirSync(META_DIR).filter(file => /^\d{4}_snapshot\.json$/.test(file)).sort();
let prevSnapshotId = '00000000-0000-0000-0000-000000000000';
for (const file of snapshotFiles) {
  const idx = Number(file.slice(0, 4));
  if (!entries[idx]) fail(`孤儿 snapshot：${file}`);
  let snapshot;
  try {
    snapshot = JSON.parse(fs.readFileSync(path.join(META_DIR, file), 'utf8'));
  } catch (err) {
    fail(`snapshot 解析失败：${file} — ${err instanceof Error ? err.message : String(err)}`);
  }
  if (typeof snapshot.id !== 'string' || snapshot.prevId !== prevSnapshotId) {
    fail(`snapshot 链断裂：${file}`);
  }
  prevSnapshotId = snapshot.id;
}
info(`step 2/5 ok — journal entries 与 SQL 文件对齐，已有 ${snapshotFiles.length} 份 snapshot 链连续`);

const SCRIPTS_DIR = path.join(DRIZZLE_DIR, 'scripts');
const ESM_EXPORT_RE = /^[ \t]*export\b/m;
const ESM_VALUE_IMPORT_RE = /^[ \t]*import\b(?![ \t]+type\b)/m;
if (fs.existsSync(SCRIPTS_DIR)) {
  const scriptFiles = fs
    .readdirSync(SCRIPTS_DIR)
    .filter((f) => /^\d{4}_.+\.ts$/.test(f))
    .sort();
  for (const file of scriptFiles) {
    const src = fs.readFileSync(path.join(SCRIPTS_DIR, file), 'utf-8');
    if (ESM_EXPORT_RE.test(src)) {
      fail(
        `drizzle/scripts/${file} 含顶层 ESM \`export\`，但该脚本以 CommonJS require() 加载，` +
          `生产 Electron 会报 Unexpected token 'export'。请改用 \`function run(db){...}\` + ` +
          `\`module.exports = { run }\`（参考 0038_add_session_remote_host_id.ts）。`,
      );
    }
    if (ESM_VALUE_IMPORT_RE.test(src)) {
      fail(
        `drizzle/scripts/${file} 含顶层 value \`import\`（ESM），同样会在生产 require() 时炸。` +
          `依赖请用 \`import type ...\`（type-only，会被擦除）或在 run() 内 \`require()\`。`,
      );
    }
  }
  info(`step 3/5 ok — ${scriptFiles.length} 个配套迁移脚本均为 CommonJS（无顶层 ESM export/import）`);
} else {
  info(`step 3/5 ok — 无 drizzle/scripts/ 目录，跳过`);
}

let freezeResult;
try {
  freezeResult = validateMigrationFreeze(REPO_ROOT);
} catch (err) {
  fail(`migration 冻结校验无法执行：${err instanceof Error ? err.message : String(err)}`);
}

const freezeChecks = [
  {
    label: `migrated baseline (${freezeResult.fixedCheck.sourceCommit.slice(0, 10)})`,
    result: freezeResult.fixedCheck,
  },
];
if (freezeResult.baseline && freezeResult.mainCheck) {
  freezeChecks.push({
    label: `main baseline ${freezeResult.baseline.ref} (${freezeResult.baseline.commit.slice(0, 10)})`,
    result: freezeResult.mainCheck,
  });
}
for (const check of freezeChecks) {
  if (check.result.violations.length === 0) continue;
  const detail = check.result.violations
    .map((violation) => `${violation.path} (${violation.kind})`)
    .join(', ');
  fail(
    `${check.label} 中已有的 migration SQL / companion TS identity 被改写：${detail}。` +
      `已进入 main/发版的 migration runtime 不可增删或修改，请新增 migration 修正。`,
  );
}
const mainSummary = freezeResult.mainCheck
  ? `，main 基线冻结 ${freezeResult.mainCheck.migrationCount} 条 SQL + ` +
    `${freezeResult.mainCheck.runtimeScriptCount} 条 runtime script`
  : '；新仓尚无 main commit，跳过增量 Git 基线';
info(
  `step 4/5 ok — 固定 SHA256 基线冻结 ${freezeResult.fixedCheck.migrationCount} 条 migration SQL + ` +
    `${freezeResult.fixedCheck.runtimeScriptCount} 条 runtime script${mainSummary}`,
);

const companionScriptFiles = fs.existsSync(SCRIPTS_DIR)
  ? fs
      .readdirSync(SCRIPTS_DIR)
      .filter((f) => /^\d{4}_.+\.ts$/.test(f))
      .sort()
  : [];

const companionViolations = findCompanionBasenameViolations(
  sqlFiles.map((item) => item.tag),
  companionScriptFiles,
);
if (companionViolations.length > 0) {
  fail(companionViolations.map((v) => `${v.file}: ${v.reason}`).join('; '));
}

const sqlFilesWithText = sqlFiles.map(({ file }) => ({
  file,
  kind: 'sql',
  text: fs.readFileSync(path.join(DRIZZLE_DIR, file), 'utf-8'),
}));
const companionFilesWithText = companionScriptFiles.map((file) => ({
  file: `scripts/${file}`,
  kind: 'ts',
  text: fs.readFileSync(path.join(SCRIPTS_DIR, file), 'utf-8'),
}));
const migrationFiles = [...sqlFilesWithText, ...companionFilesWithText];
const udfViolations = findPersistentUdfViolations(migrationFiles);
if (udfViolations.length > 0) {
  fail(udfViolations.map((v) => `${v.file} (${v.udf}): ${v.reason}`).join('; '));
}

const frozenPaths = new Set();
const baselineJson = JSON.parse(
  fs.readFileSync(path.join(DRIZZLE_DIR, 'migration-baseline.json'), 'utf-8'),
);
for (const fileName of Object.keys(baselineJson.migrations ?? {})) {
  frozenPaths.add(`apps/desktop/drizzle/${fileName}`);
}
for (const fileName of Object.keys(baselineJson.runtimeScripts ?? {})) {
  frozenPaths.add(`apps/desktop/drizzle/scripts/${fileName}`);
}
if (freezeResult.baseline?.commit) {
  const lsRes = spawnSync(
    'git',
    ['ls-tree', '-r', '--name-only', freezeResult.baseline.commit, '--', 'apps/desktop/drizzle'],
    { cwd: REPO_ROOT, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  if (lsRes.status === 0) {
    for (const p of lsRes.stdout.split(/\r?\n/).filter(Boolean)) {
      frozenPaths.add(p);
    }
  }
}

const policyCommentEntries = migrationFiles.map(({ file, kind, text }) => ({
  gitPath: `apps/desktop/drizzle/${file}`,
  kind,
  text,
}));
const commentViolations = findNewMigrationCommentViolations(policyCommentEntries, frozenPaths);
if (commentViolations.length > 0) {
  fail(commentViolations.map((v) => `${v.file}: ${v.reason}`).join('; '));
}
info(
  `step 5/5 ok — companion 基名对齐 + 持久 DDL 无连接级 UDF + 新增 migration 零注释`,
);

const replayResult = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/migration-schema.mts'], {
  cwd: DESKTOP_ROOT,
  stdio: 'inherit',
});
if (replayResult.status !== 0) fail('migration replay / schema consistency check failed');

const maxSeqTag = String(maxSeq).padStart(4, '0');
console.log(
  `✅ migration validation passed: 0000..${maxSeqTag} sql files + journal aligned + no schema drift + scripts CJS-only + historical runtime identities frozen + policy checks ok`,
);
process.exit(0);
