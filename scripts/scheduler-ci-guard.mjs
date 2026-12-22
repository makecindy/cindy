#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const failures = [];

function failure(rule, detail) {
  failures.push({ rule, detail });
  console.error(`❌  [${rule}] FAIL`);
  if (detail) console.error(detail);
}

function ok(rule, note) {
  console.log(`✅  [${rule}] PASS${note ? ' — ' + note : ''}`);
}

function collectSourceFiles(dir, exts = ['.ts', '.tsx', '.mjs', '.js']) {
  const out = [];
  if (!existsSync(dir)) return out;
  const stack = [dir];
  while (stack.length) {
    const p = stack.pop();
    let entries;
    try {
      entries = readdirSync(p, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.name === 'node_modules' || e.name === 'dist' || e.name === '.vite' || e.name === 'out') continue;
      const full = path.join(p, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (exts.some((x) => e.name.endsWith(x))) out.push(full);
    }
  }
  return out;
}

function grepAcross(files, pattern, options = {}) {
  const { excludeTypeOnly = false } = options;
  const hits = [];
  for (const f of files) {
    let lines;
    try {
      lines = readFileSync(f, 'utf8').split(/\r?\n/);
    } catch {
      continue;
    }
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!pattern.test(line)) continue;
      if (excludeTypeOnly && /import\s+type\b/.test(line)) continue;
      hits.push(`${path.relative(ROOT, f)}:${i + 1}: ${line.trim()}`);
    }
  }
  return hits;
}

const schedSrc = collectSourceFiles(path.join(ROOT, 'packages/maker-scheduler/src'));
{
  const electronHits = grepAcross(schedSrc, /from\s+['"]electron['"]/);
  const drizzleHits = grepAcross(schedSrc, /from\s+['"]drizzle/);
  const makerCoreHits = grepAcross(schedSrc, /from\s+['"]@cindy\/maker-core['"]/, { excludeTypeOnly: true });
  const liziImHits = grepAcross(schedSrc, /from\s+['"]@cindy\/im['"]/);
  const liziMcpsHits = grepAcross(schedSrc, /from\s+['"]@cindy\/mcps['"]/);
  const allHits = [...electronHits, ...drizzleHits, ...makerCoreHits, ...liziImHits, ...liziMcpsHits];
  if (allHits.length) {
    failure(
      '#1 scheduler-pure',
      `packages/maker-scheduler/src 不能 import host 类（electron / drizzle / maker-core[非 type-only] / @cindy/im / @cindy/mcps）。\n命中：\n` +
        allHits.map((h) => '  ' + h).join('\n'),
    );
  } else {
    ok('#1 scheduler-pure', 'maker-scheduler/src 无 host 类 import');
  }
}

{
  const forbidden = ['node-cron', 'cron-parser', 'cronstrue'];
  const pkgJsons = [
    'package.json',
    'apps/desktop/package.json',
    'packages/maker-scheduler/package.json',
    'packages/maker-core/package.json',
    'packages/lizi-im/package.json',
    'packages/lizi-mcps/package.json',
  ];
  const hits = [];
  for (const rel of pkgJsons) {
    const full = path.join(ROOT, rel);
    if (!existsSync(full)) continue;
    let json;
    try {
      json = JSON.parse(readFileSync(full, 'utf8'));
    } catch {
      continue;
    }
    const sections = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
    for (const section of sections) {
      const deps = json[section] || {};
      for (const dep of forbidden) {
        if (Object.prototype.hasOwnProperty.call(deps, dep)) {
          hits.push(`${rel} ${section}.${dep}`);
        }
      }
    }
  }
  if (hits.length) {
    failure(
      '#3 no-cron-lib',
      'RFC §3.1 / Phase 1 决策：cron 解析自实现，不允许引入第三方 cron 库。\n命中：\n' +
        hits.map((h) => '  ' + h).join('\n'),
    );
  } else {
    ok('#3 no-cron-lib', '所有 package.json 无 node-cron / cron-parser / cronstrue');
  }
}

{
  const coreSrc = collectSourceFiles(path.join(ROOT, 'packages/maker-core/src'));
  const hits = grepAcross(coreSrc, /from\s+['"]@cindy\/maker-scheduler(?:\/[^'"]*)?['"]/);
  if (hits.length) {
    failure(
      '#6 core-no-scheduler',
      'packages/maker-core 不能 import @cindy/maker-scheduler（反向依赖）。\n' +
        '调度在 host 层（apps/desktop/src/main/scheduler-host/）组装并消费 maker-core，maker-core 不感知调度。\n命中：\n' +
        hits.map((h) => '  ' + h).join('\n'),
    );
  } else {
    ok('#6 core-no-scheduler', 'maker-core 0 处 import @cindy/maker-scheduler');
  }
}

{
  const r = spawnSync('pnpm', ['--filter', '@cindy/maker-scheduler', 'lint'], {
    cwd: ROOT,
    encoding: 'utf8',
    shell: process.platform === 'win32',
    stdio: 'pipe',
  });
  if (r.status !== 0) {
    failure(
      'lint:@cindy/maker-scheduler',
      `maker-scheduler lint 失败 (exit ${r.status})\nSTDOUT:\n${r.stdout}\nSTDERR:\n${r.stderr}`,
    );
  } else {
    ok('lint:@cindy/maker-scheduler', '@cindy/maker-scheduler eslint 通过（含 no-restricted-imports 反向依赖规则）');
  }
}

{
  const mcpsSrc = collectSourceFiles(path.join(ROOT, 'packages/lizi-mcps/src'));
  const hits = grepAcross(mcpsSrc, /from\s+['"]@cindy\/maker-scheduler\/engine[^'"]*['"]/);
  if (hits.length) {
    failure(
      '#5 mcps-no-engine-deepimport',
      'packages/lizi-mcps 不能深入 import @cindy/maker-scheduler/engine/*；只允许从顶层 `@cindy/maker-scheduler` 拿 type。\n命中：\n' +
        hits.map((h) => '  ' + h).join('\n'),
    );
  } else {
    ok('#5 mcps-no-engine-deepimport', '@cindy/mcps 全部 import 走顶层 @cindy/maker-scheduler');
  }
}

console.log('');
if (failures.length) {
  console.error(`\n❌  scheduler-ci-guard FAILED (${failures.length} rule(s)):`);
  for (const f of failures) console.error(`  - ${f.rule}`);
  process.exit(1);
}
console.log('✅  scheduler-ci-guard PASSED — 所有 ' + 5 + ' 条守门规则通过');
