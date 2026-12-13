#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const HELP = `pnpm repo:worktrees — 只读巡检本仓库全部 git worktree,按风险分类输出报告。

用法:
  pnpm repo:worktrees [--json] [--base <ref>]

参数:
  --json         输出结构化 JSON(供 agent / 脚本消费)
  --base <ref>   合入判定基线,默认 origin/main
  --help         显示本说明

分类(按风险从高到低排序):
  status unavailable          Git 无法读取工作区状态,不能判断是否干净
  detached dirty danger        detached HEAD 且有未提交改动,最危险
  HEAD merged, worktree dirty  分支已合入基线(含以 squash 合入基线的 PR),但工作区有未提交
                               改动(dirty-tail,人工判断弃留)
  dirty WIP                    在途工作,有未提交改动
  local unpushed feature       本地未推送的功能分支(无 upstream,或领先 upstream 有未 push 提交)
  active PR                    关联 open PR,勿动
  clean branch / PR <state>    干净分支 / PR 已关闭或合并
  detached clean               detached HEAD 且干净,用途与任务归属尚未核对
  clean HEAD in base           HEAD 已在基线且工作区干净,也可能是刚建好的任务
  main clean                   main 基线现场

说明:本脚本纯只读、不删除任何东西;PR 状态来自 gh CLI(未登录时该列为 "-")。
squash 合入后分支提交不在基线历史里,base 列显示 pr-merged:表示 HEAD 被一个合入提交已在
本地基线里的 PR 覆盖(HEAD 等于或早于该 PR 的最终提交;基线未 fetch 到该合入时不显示)。
PR 先按分支名与最终提交匹配,
都没匹配上的分支再按 HEAD 提交批量搜索一次。
报告不查询 Cindy 活跃任务,不判定任何工作区可删除。清理前仍须核对任务归属、
PR 终态、未推送修改与保留标记,并走现有 cleanup planner。

`;

function git(args, options = {}) {
  return execFileSync('git', args, {
    cwd: options.cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', options.allowFailure ? 'ignore' : 'pipe'],
  }).trimEnd();
}

function tryGit(args, options = {}) {
  try {
    return git(args, { ...options, allowFailure: true });
  } catch {
    return null;
  }
}

function tryExec(command, args, options = {}) {
  try {
    return execFileSync(command, args, {
      cwd: options.cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trimEnd();
  } catch {
    return null;
  }
}

function commandOk(command, args, options = {}) {
  try {
    execFileSync(command, args, {
      cwd: options.cwd,
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}

function parseWorktrees(text) {
  return text
    .split(/\n\n+/)
    .filter(Boolean)
    .map((block) => {
      const item = {};
      for (const line of block.split('\n')) {
        const index = line.indexOf(' ');
        const key = index === -1 ? line : line.slice(0, index);
        const value = index === -1 ? true : line.slice(index + 1);
        if (key === 'worktree') item.path = value;
        if (key === 'HEAD') item.head = value;
        if (key === 'branch') item.branchRef = value;
        if (key === 'detached') item.detached = true;
      }
      return item;
    });
}

function fetchPrRows(root, state) {
  const gh = tryExec(
    'gh',
    [
      'pr',
      'list',
      '--state',
      state,
      '--limit',
      '200',
      '--json',
      PR_FIELDS,
    ],
    { cwd: root },
  );
  if (!gh) return [];
  try {
    return JSON.parse(gh);
  } catch {
    return [];
  }
}

const PR_FIELDS = 'headRefName,headRefOid,mergeCommit,number,state,isDraft,title,url,isCrossRepository';

function preferPr(map, key, row) {
  const prev = map.get(key);
  const openDelta = Number(row.state === 'OPEN') - Number(prev?.state === 'OPEN');
  if (!prev || openDelta > 0 || (openDelta === 0 && row.number > prev.number)) map.set(key, row);
}

export function buildPrIndex(rows) {
  const byBranch = new Map();
  const byHead = new Map();
  for (const row of rows) {
    if (row.headRefOid) preferPr(byHead, row.headRefOid, row);
    if (!row.isCrossRepository) preferPr(byBranch, row.headRefName, row);
  }
  return { byBranch, byHead };
}

export function selectPr({ branch, head, index }) {
  const named = branch && branch !== 'DETACHED' ? index.byBranch.get(branch) ?? null : null;
  if (named?.state === 'OPEN') return named;
  return (head && index.byHead.get(head)) || named;
}

function loadPrIndex(root) {
  return [...fetchPrRows(root, 'open'), ...fetchPrRows(root, 'all')];
}

function searchPrsByHead(root, heads) {
  if (!heads.length) return [];
  const slug = tryExec('gh', ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], { cwd: root });
  if (!slug || !/^[\w.-]+\/[\w.-]+$/.test(slug)) return [];
  const fields = 'number state isDraft title url isCrossRepository headRefName headRefOid mergeCommit { oid }';
  const found = [];
  for (let start = 0; start < heads.length; start += 20) {
    const chunk = heads.slice(start, start + 20);
    const query = `query {${chunk
      .map((sha, i) => ` q${i}: search(query: "repo:${slug} is:pr ${sha}", type: ISSUE, first: 5) { nodes { ... on PullRequest { ${fields} } } }`)
      .join('')} }`;
    const output = tryExec('gh', ['api', 'graphql', '-f', `query=${query}`], { cwd: root });
    if (!output) continue;
    try {
      const data = JSON.parse(output).data ?? {};
      chunk.forEach((sha, i) => {
        for (const node of data[`q${i}`]?.nodes ?? []) if (node?.headRefOid === sha) found.push(node);
      });
    } catch {
    }
  }
  return found;
}

export function mergedPrCoversHead({ head, base, pr, isAncestor }) {
  const mergeCommit = pr?.mergeCommit?.oid;
  if (pr?.state !== 'MERGED' || !pr.headRefOid || !mergeCommit || !isAncestor(mergeCommit, base)) return false;
  return pr.headRefOid === head || isAncestor(head, pr.headRefOid);
}

export function countStatus(path) {
  const configured = tryGit(['-C', path, 'config', '--default', 'normal', '--get', 'status.showUntrackedFiles']);
  const mode = configured?.toLowerCase() === 'all' ? 'all' : 'normal';
  const output = tryGit(['-C', path, 'status', '--porcelain=v1', `--untracked-files=${mode}`]);
  return parseWorktreeStatus(output);
}

export function parseWorktreeStatus(output) {
  if (output === null) return { dirty: null, untracked: null, tracked: null };
  const lines = output.split('\n').filter(Boolean);
  return {
    dirty: lines.length,
    untracked: lines.filter((line) => line.startsWith('??')).length,
    tracked: lines.filter((line) => !line.startsWith('??')).length,
  };
}

function aheadBehind(path, base) {
  const output = tryGit(['-C', path, 'rev-list', '--left-right', '--count', `${base}...HEAD`]);
  if (!output) return { behind: null, ahead: null };
  const [behind, ahead] = output.split(/\s+/).map((value) => Number.parseInt(value, 10));
  return {
    behind: Number.isFinite(behind) ? behind : null,
    ahead: Number.isFinite(ahead) ? ahead : null,
  };
}

export function classifyWorktree(row) {
  if (row.dirty === null) return 'status unavailable';
  if (row.detached && row.dirty > 0) return 'detached dirty danger';
  if (row.dirty > 0 && (row.inBase || row.mergedByPr)) return 'HEAD merged, worktree dirty';
  if (row.dirty > 0) return 'dirty WIP';
  if (row.detached) return 'detached clean';
  if (row.branch !== 'main' && row.pr?.state === 'OPEN') return 'active PR';
  if (!row.inBase && row.upstream !== 'none' && row.aheadOfUpstream === null) return 'status unavailable';
  if (row.branch === 'main') {
    return (row.aheadOfUpstream ?? 0) > 0 ? 'local unpushed feature' : 'main clean';
  }
  if (row.inBase) return 'clean HEAD in base';
  if (row.pr && (row.pr.state !== 'MERGED' || row.mergedByPr)) return `PR ${row.pr.state.toLowerCase()}`;
  if (row.upstream === 'none') return 'local unpushed feature';
  if ((row.aheadOfUpstream ?? 0) > 0) return 'local unpushed feature';
  return 'clean branch';
}

function formatPr(pr) {
  if (!pr) return '-';
  const draft = pr.isDraft ? ' draft' : '';
  return `#${pr.number} ${pr.state}${draft}`;
}

function pad(value, width) {
  const string = String(value);
  return string.length >= width ? string : string + ' '.repeat(width - string.length);
}

function printTable(rows) {
  const columns = [
    ['class', 28],
    ['dirty', 7],
    ['branch', 40],
    ['base', 12],
    ['ahead/behind', 13],
    ['pr', 14],
    ['path', 0],
  ];
  console.log(columns.map(([name, width]) => (width ? pad(name, width) : name)).join('  '));
  console.log(columns.map(([, width]) => (width ? '-'.repeat(width) : '----')).join('  '));
  for (const row of rows) {
    const values = {
      class: row.classification,
      dirty: `${row.dirty ?? '?'}/${row.untracked ?? '?'}`,
      branch: row.branch,
      base: row.inBase ? 'in-main' : row.mergedByPr ? 'pr-merged' : 'not-main',
      'ahead/behind': `${row.ahead ?? '?'}/${row.behind ?? '?'}`,
      pr: formatPr(row.pr),
      path: row.path,
    };
    console.log(columns.map(([name, width]) => (width ? pad(values[name], width) : values[name])).join('  '));
  }
}

export function main() {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    process.stdout.write(HELP);
    return;
  }
  const root = git(['rev-parse', '--show-toplevel']);
  const base = process.argv.includes('--base') ? process.argv[process.argv.indexOf('--base') + 1] : 'origin/main';
  const asJson = process.argv.includes('--json');

  if (!base || base.startsWith('-')) {
    console.error('error: --base 缺少值(用法: pnpm repo:worktrees --base <ref>)');
    process.exit(1);
  }
  if (!commandOk('git', ['rev-parse', '--verify', '--quiet', `${base}^{commit}`], { cwd: root })) {
    console.error(
      `error: 基线 "${base}" 无法解析为 commit。origin/* 基线请先 git fetch origin;自定义 --base 请检查拼写。`,
    );
    process.exit(1);
  }

  const prRows = loadPrIndex(root);
  const worktrees = parseWorktrees(git(['worktree', 'list', '--porcelain']));
  const rawRows = worktrees.map((worktree) => {
    const branch = tryGit(['-C', worktree.path, 'symbolic-ref', '--short', '-q', 'HEAD']) ?? 'DETACHED';
    const upstream =
      tryGit(['-C', worktree.path, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']) ?? 'none';
    const aheadOfUpstreamRaw =
      upstream === 'none' ? null : tryGit(['-C', worktree.path, 'rev-list', '--count', '@{u}..HEAD']);
    const aheadOfUpstream = aheadOfUpstreamRaw === null ? null : Number.parseInt(aheadOfUpstreamRaw, 10) || 0;
    const status = countStatus(worktree.path);
    const inBase = commandOk('git', ['-C', worktree.path, 'merge-base', '--is-ancestor', 'HEAD', base]);
    const counts = aheadBehind(worktree.path, base);
    const subject = tryGit(['-C', worktree.path, 'log', '-1', '--format=%s']) ?? '';
    const row = {
      path: worktree.path,
      branch,
      head: (worktree.head ?? '').slice(0, 12),
      detached: branch === 'DETACHED',
      upstream,
      aheadOfUpstream,
      inBase,
      ahead: counts.ahead,
      behind: counts.behind,
      dirty: status.dirty,
      tracked: status.tracked,
      untracked: status.untracked,
      subject,
      fullHead: worktree.head ?? '',
    };
    return row;
  });

  let index = buildPrIndex(prRows);
  const unmatched = rawRows
    .filter((row) => !row.inBase && !row.detached && row.branch !== 'main' && row.fullHead)
    .filter((row) => {
      const pr = selectPr({ branch: row.branch, head: row.fullHead, index });
      return !pr || (pr.state !== 'OPEN' && pr.headRefOid !== row.fullHead);
    })
    .map((row) => row.fullHead);
  const searched = searchPrsByHead(root, [...new Set(unmatched)]);
  if (searched.length) index = buildPrIndex([...prRows, ...searched]);

  const rows = rawRows.map(({ fullHead, ...row }) => {
    const pr = selectPr({ branch: row.branch, head: fullHead, index }) ?? null;
    const mergedByPr = !row.inBase && mergedPrCoversHead({
      head: fullHead,
      base,
      pr,
      isAncestor: (ancestor, descendant) =>
        commandOk('git', ['-C', row.path, 'merge-base', '--is-ancestor', ancestor, descendant]),
    });
    const full = { ...row, pr, mergedByPr };
    return { ...full, classification: classifyWorktree(full) };
  });

  rows.sort((a, b) => {
    const rank = {
      'status unavailable': -1,
      'detached dirty danger': 0,
      'HEAD merged, worktree dirty': 1,
      'dirty WIP': 2,
      'local unpushed feature': 3,
      'active PR': 4,
      'clean branch': 5,
      'detached clean': 6,
      'clean HEAD in base': 7,
      'main clean': 8,
    };
    return (rank[a.classification] ?? 5) - (rank[b.classification] ?? 5) || a.path.localeCompare(b.path);
  });

  if (asJson) {
    console.log(JSON.stringify({ base, cleanupVerified: false, rows }, null, 2));
  } else {
    console.log(`Base: ${base}`);
    console.log('dirty is total/untracked');
    console.log('Task ownership is not checked; no classification authorizes removal.');
    printTable(rows);
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
