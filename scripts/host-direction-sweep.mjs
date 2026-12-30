#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { analyze, isTestPath, MAIN_PREFIX, prepare, touchedMainSources } from './check-host-migration-direction.mjs';

const scriptRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY_SITE = /apps\/desktop\/src\/main\/(bootstrap-electron|host-ipc-proxy)\.ts:/;
const HOST_SIDE = /^(apps\/host\/src\/|packages\/[^/]+\/src\/)|^apps\/desktop\/src\/main\/.*Core\.tsx?$/;
const COVERAGE_TIMEOUT_MS = 15 * 60 * 1000;

const git = (repo, ...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 256 << 20, stdio: ['ignore', 'pipe', 'pipe'] }).trim();

export function firstParentCommits(repo, from, to) {
  const out = git(repo, 'log', '--first-parent', '--reverse', '--format=%H%x09%an%x09%cI%x09%s', `${from}..${to}`);
  return out.split('\n').filter(Boolean).map((line) => {
    const [sha, author, date, ...rest] = line.split('\t');
    const subject = rest.join('\t');
    const pr = subject.match(/\(#(\d+)\)\s*$/)?.[1];
    return { sha, author, date, subject, pr: pr ? Number(pr) : null };
  });
}

export function contractCoverage(coverage) {
  return {
    rows: coverage.rows
      .filter((row) => row.category === 'contract')
      .map((row) => ({ ...row, category: 'A', sites: (row.sites ?? [`${row.file}:${row.line}`]).filter((site) => !ENTRY_SITE.test(site)) }))
      .filter((row) => row.sites.length),
  };
}

export function hostSideChanges(changes) {
  return [...new Set(changes.map((change) => change.to ?? change.from).filter((rel) => rel && HOST_SIDE.test(rel) && !isTestPath(rel)))];
}

const brief = (violation) => {
  if (violation.check === 'a-impl') return `旧通道加逻辑 +${violation.net} 行：${violation.files.map((file) => `${file.file}（${file.before}→${file.after}）`).join('、')}`;
  const label = violation.check === 'sqlite' ? 'SQLite 写入' : 'profile 目录写入';
  return `新增${label} ${violation.delta} 处：${violation.file}${violation.sites?.[0] ? ` 第 ${violation.sites[0].line} 行` : ''}`;
};

export function classifyCommit({ repo, commit, coverage, coverageError, gapMinLines = 5 }) {
  const base = commit.base ?? `${commit.sha}^`;
  const prepared = prepare({ repo, base, head: commit.sha, keepParsed: true });
  const record = { ...commit, status: 'skip', violations: [], incomplete: [], gaps: [], hostSide: hostSideChanges(prepared.changes) };
  if (!prepared.touched.length && !prepared.unreadable.length) return record;
  const gate = analyze({ repo, base, head: commit.sha, coverage: coverage ?? { rows: [] }, coverageError: coverage ? coverageError : coverageError ?? '没有覆盖清单', prepared });
  record.incomplete = gate.incomplete;
  record.violations = gate.violations.map((violation) => ({ check: violation.check, text: brief(violation) }));
  if (coverage?.rows.length) {
    const served = analyze({ repo, base, head: commit.sha, coverage: contractCoverage(coverage), prepared });
    record.gaps = served.aImpl.channels.filter((entry) => entry.delta >= gapMinLines)
      .map((entry) => ({ site: entry.site, channels: entry.channels, before: entry.before, after: entry.after, delta: entry.delta }));
    if (served.aImpl.unresolved.length) record.incomplete.push(...served.aImpl.unresolved.map((site) => `Host 已接管通道的注册点找不到注册调用：${site}`));
  }
  record.status = record.incomplete.length ? 'incomplete' : record.violations.length ? 'blocked' : 'ok';
  return record;
}

const prLabel = (record) => (record.pr ? `#${record.pr}` : record.sha.slice(0, 10));
const cell = (text) => String(text).replace(/\|/g, '\\|').replace(/\n/g, ' ');

export function renderSweep(records, { from, to }) {
  const touched = records.filter((record) => record.status !== 'skip');
  const blocked = records.filter((record) => record.violations.length);
  const incomplete = records.filter((record) => record.incomplete.length);
  const gaps = records.filter((record) => record.gaps.length)
    .sort((a, b) => (a.hostSide.length > 0) - (b.hostSide.length > 0) || Math.max(...b.gaps.map((g) => g.delta)) - Math.max(...a.gaps.map((g) => g.delta)));
  const lines = [
    `# Host 迁移方向补扫：${from.slice(0, 12)}..${to.slice(0, 12)}`,
    '',
    `- 主干提交 ${records.length} 个，改到桌面主进程源码的 ${touched.length} 个。`,
    `- 方向检查会拦：${blocked.length} 个。`,
    `- Host 可能缺（Host 已接管的通道，桌面那份新增了 ≥ 阈值行逻辑，需要人工核对）：${gaps.length} 个。`,
    `- 分析没跑完：${incomplete.length} 个${incomplete.length ? '，这些提交的结论不能算数，修好后重跑同一条命令会只补跑它们' : ''}。`,
  ];
  lines.push('', '## 方向检查会拦的提交', '');
  if (!blocked.length) lines.push('没有。');
  else {
    lines.push('| PR | 标题 | 作者 | 原因 |', '| --- | --- | --- | --- |');
    for (const record of blocked) lines.push(`| ${prLabel(record)} | ${cell(record.subject)} | ${cell(record.author)} | ${cell(record.violations.map((v) => v.text).join('；'))} |`);
  }
  lines.push('', '## Host 可能缺的功能', '', '同一个 PR 没改 Host 或共享代码的排在前面，最值得先核对。', '');
  if (!gaps.length) lines.push('没有。');
  else {
    lines.push('| PR | 标题 | 桌面新增逻辑的通道 | 同 PR 改到的 Host/共享代码 |', '| --- | --- | --- | --- |');
    for (const record of gaps) {
      const channels = record.gaps.map((gap) => `${gap.channels.slice(0, 2).join('、')} +${gap.delta}（${gap.site}）`).join('；');
      const side = record.hostSide.length ? `${record.hostSide.slice(0, 3).join('、')}${record.hostSide.length > 3 ? ` 等 ${record.hostSide.length} 个` : ''}` : '没有';
      lines.push(`| ${prLabel(record)} | ${cell(record.subject)} | ${cell(channels)} | ${cell(side)} |`);
    }
  }
  if (incomplete.length) {
    lines.push('', '## 分析没跑完', '');
    for (const record of incomplete) lines.push(`- ${prLabel(record)} ${record.subject}：${record.incomplete.slice(0, 3).join('；')}`);
  }
  return `${lines.join('\n')}\n`;
}

function mainCheckout(repo) {
  const first = git(repo, 'worktree', 'list', '--porcelain').split('\n').find((line) => line.startsWith('worktree '));
  return first ? first.slice('worktree '.length) : repo;
}

function run(cmd, args, { cwd, log, timeoutMs }) {
  return new Promise((resolve) => {
    const out = fs.openSync(log, 'a');
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', out, out], env: { ...process.env, GITHUB_STEP_SUMMARY: '' } });
    const timer = timeoutMs ? setTimeout(() => child.kill('SIGKILL'), timeoutMs) : null;
    const done = (result) => { if (timer) clearTimeout(timer); fs.closeSync(out); resolve(result); };
    child.on('error', (error) => done({ code: null, error: error.message }));
    child.on('exit', (code, signal) => done({ code, signal }));
  });
}

function ensureWorktree(repo, dir, sha) {
  if (!fs.existsSync(path.join(dir, '.git'))) {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    git(repo, 'worktree', 'add', '-q', '--detach', dir, sha);
  }
  return { dir, lock: null };
}

async function coverageAt(repo, slot, commit, covPath, logDir) {
  git(slot.dir, 'checkout', '-q', '--detach', '-f', commit.sha);
  const log = path.join(logDir, `${commit.sha}.log`);
  const lock = (() => { try { return git(repo, 'rev-parse', `${commit.sha}:pnpm-lock.yaml`); } catch { return null; } })();
  if (lock && lock !== slot.lock) {
    const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
    const installed = await run(pnpm, ['install', '--frozen-lockfile', '--prefer-offline', '--ignore-scripts'], { cwd: slot.dir, log });
    if (installed.code !== 0) return `依赖安装失败（${installed.error ?? `退出码 ${installed.code}`}），见 ${log}`;
    slot.lock = lock;
  }
  fs.rmSync(covPath, { force: true });
  const result = await run(process.execPath, ['--max-old-space-size=8192', 'scripts/host-channel-coverage.mjs', '--stdout', '--json', covPath], { cwd: slot.dir, log, timeoutMs: COVERAGE_TIMEOUT_MS });
  if (result.code === 0 && fs.existsSync(covPath)) return undefined;
  return `覆盖清单没生成（${result.error ?? (result.signal ? `信号 ${result.signal}` : `退出码 ${result.code}`)}），见 ${log}`;
}

export async function sweep({ repo = scriptRoot, from, to = 'origin/main', jobs = 4, out, gapMinLines = 5, keepWorktrees = false, log = console.error }) {
  const fromSha = git(repo, 'rev-parse', '--verify', `${from}^{commit}`);
  const toSha = git(repo, 'rev-parse', '--verify', `${to}^{commit}`);
  try { git(repo, 'merge-base', '--is-ancestor', fromSha, toSha); } catch { throw new Error(`${from} 不是 ${to} 的祖先，给的起止提交不对`); }
  const outDir = out ?? path.join(os.tmpdir(), `host-direction-sweep-${fromSha.slice(0, 10)}-${toSha.slice(0, 10)}`);
  const recordDir = path.join(outDir, 'commits');
  const logDir = path.join(outDir, 'logs');
  fs.mkdirSync(recordDir, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });
  const commits = firstParentCommits(repo, fromSha, toSha);
  const records = new Map();
  const queue = [];
  for (const commit of commits) {
    const file = path.join(recordDir, `${commit.sha}.json`);
    if (fs.existsSync(file)) {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (saved.status !== 'incomplete') { records.set(commit.sha, saved); continue; }
    }
    const quick = touchedMainSources(repo, `${commit.sha}^`, commit.sha);
    if (quick.touched.length || quick.unreadable.some((name) => name.startsWith(MAIN_PREFIX))) { queue.push(commit); continue; }
    const skipped = { ...commit, status: 'skip', violations: [], incomplete: [], gaps: [], hostSide: hostSideChanges(quick.changes) };
    records.set(commit.sha, skipped);
    fs.writeFileSync(file, JSON.stringify(skipped));
  }
  log(`[host-direction-sweep] ${commits.length} 个提交，${queue.length} 个要生成覆盖清单后分析（${jobs} 路并行）。`);
  const total = queue.length;
  let finished = 0;
  const slots = [];
  const root = mainCheckout(repo);
  const worker = async (index) => {
    if (!queue.length) return;
    const slot = ensureWorktree(repo, path.join(root, '.cindy-worktrees', `host-direction-sweep-${index + 1}`), queue[0].sha);
    slots.push(slot);
    while (queue.length) {
      const commit = queue.shift();
      const covPath = path.join(outDir, `coverage-${index + 1}.json`);
      const coverageError = await coverageAt(repo, slot, commit, covPath, logDir);
      const coverage = coverageError ? null : JSON.parse(fs.readFileSync(covPath, 'utf8'));
      let record;
      try { record = classifyCommit({ repo, commit, coverage, coverageError, gapMinLines }); } catch (error) {
        record = { ...commit, status: 'incomplete', violations: [], gaps: [], hostSide: [], incomplete: [`分析出错：${error.message}`] };
      }
      fs.rmSync(covPath, { force: true });
      records.set(commit.sha, record);
      fs.writeFileSync(path.join(recordDir, `${commit.sha}.json`), JSON.stringify(record));
      finished += 1;
      log(`[host-direction-sweep] ${finished}/${total} ${prLabel(record)} ${record.status}${record.gaps.length ? '，Host 可能缺' : ''}`);
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.max(1, jobs) }, (_, index) => worker(index)));
  } finally {
    if (!keepWorktrees) for (const slot of slots) { try { git(repo, 'worktree', 'remove', '--force', slot.dir); } catch (error) { log(`[host-direction-sweep] 临时工作树没删掉：${slot.dir}（${error.message}）`); } }
  }
  const ordered = commits.map((commit) => records.get(commit.sha));
  const report = renderSweep(ordered, { from: fromSha, to: toSha });
  fs.writeFileSync(path.join(outDir, 'report.md'), report);
  fs.writeFileSync(path.join(outDir, 'report.json'), `${JSON.stringify({ from: fromSha, to: toSha, records: ordered }, null, 2)}\n`);
  return { outDir, records: ordered, report };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const option = (name) => { const at = args.indexOf(name); return at >= 0 ? args[at + 1] : undefined; };
  const from = option('--from');
  if (!from) {
    console.error('用法：pnpm check:host-migration-direction:sweep --from <起点提交，不含> [--to <终点提交，默认 origin/main>] [--jobs 4] [--out 目录] [--gap-min-lines 5] [--keep-worktrees]');
    process.exit(64);
  }
  const result = await sweep({
    repo: option('--repo') ?? scriptRoot, from, to: option('--to') ?? 'origin/main', jobs: Number(option('--jobs') ?? Math.min(4, Math.max(1, Math.floor(os.cpus().length / 4)))),
    out: option('--out'), gapMinLines: Number(option('--gap-min-lines') ?? 5), keepWorktrees: args.includes('--keep-worktrees'),
  });
  process.stdout.write(result.report);
  console.log(`\n完整结果：${path.join(result.outDir, 'report.md')}（逐提交明细在 ${path.join(result.outDir, 'commits')}）`);
  if (result.records.some((record) => record.status === 'incomplete')) process.exitCode = 2;
}
