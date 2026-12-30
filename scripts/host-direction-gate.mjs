import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isMainSource } from './lib/host-main-source.mjs';

const scriptRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CONFIG_REL_PATH = 'docs/host/migration-direction-baseline.json';
export const BYPASS_COMMAND = '/host-direction-bypass';
export const CHECKER_FILES = [
  'scripts/check-host-migration-direction.mjs',
  'scripts/host-direction-gate.mjs',
  'scripts/host-direction-sweep.mjs',
  'scripts/lib/host-main-source.mjs',
  'scripts/host-channel-shards.mjs',
  'scripts/__tests__/check-host-migration-direction.test.mjs',
  'scripts/__tests__/host-direction-gate.test.mjs',
  'scripts/__tests__/host-direction-sweep.test.mjs',
  CONFIG_REL_PATH,
];
const SELFTESTS = ['scripts/__tests__/check-host-migration-direction.test.mjs', 'scripts/__tests__/host-direction-gate.test.mjs', 'scripts/__tests__/host-direction-sweep.test.mjs'];
const ZERO = /^0+$/;
const SHA = /^[0-9a-f]{40}$/i;

const git = (repo, args, options = {}) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options }).trim();
const tryGit = (repo, args) => { try { return git(repo, args); } catch { return null; } };
const hasCommit = (repo, sha) => tryGit(repo, ['rev-parse', '--verify', '--quiet', `${sha}^{commit}`]) != null;

export function readGatePolicy(configText) {
  const gate = configText ? JSON.parse(configText).gate : undefined;
  if (!gate || !Array.isArray(gate.approvers) || !gate.approvers.length) return null;
  const time = (value) => (value && !Number.isNaN(Date.parse(value)) ? value : null);
  return { approvers: gate.approvers.map(String), newPullRequestsFrom: time(gate.newPullRequestsFrom), allPullRequestsFrom: time(gate.allPullRequestsFrom) };
}

export function enforcementFor({ policy, event, createdAt, now = new Date().toISOString() }) {
  if (event === 'push') return { enforce: false, reason: '主干推送只报告，不拦。' };
  if (event !== 'pull_request' && event !== 'merge_group') return { enforce: false, reason: `事件 ${event} 只报告，不拦。` };
  if (!policy || !policy.newPullRequestsFrom) return { enforce: false, reason: `主干的 ${CONFIG_REL_PATH} 还没有启用门禁（gate），本次只报告。` };
  const at = (value) => Date.parse(value);
  if (at(now) < at(policy.newPullRequestsFrom)) return { enforce: false, reason: `门禁 ${policy.newPullRequestsFrom} 起生效，本次只报告。` };
  if (policy.allPullRequestsFrom && at(now) >= at(policy.allPullRequestsFrom)) return { enforce: true, reason: `${policy.allPullRequestsFrom} 起所有 PR 都按门禁执行。` };
  if (createdAt && at(createdAt) < at(policy.newPullRequestsFrom)) {
    return { enforce: false, reason: `本 PR 创建于 ${createdAt}，早于门禁生效时间 ${policy.newPullRequestsFrom}，过渡期内只报告${policy.allPullRequestsFrom ? `；${policy.allPullRequestsFrom} 起同样会拦` : ''}。` };
  }
  return { enforce: true, reason: `${policy.newPullRequestsFrom} 之后创建的 PR 按门禁执行。` };
}

const FOLLOW_UP = /#\d+|https:\/\/github\.com\/[^\s/]+\/[^\s/]+\/(?:issues|pull)\/\d+/;

export function parseBypass(body) {
  for (const line of String(body ?? '').split(/\r?\n/)) {
    const match = /^\s*\/host-direction-bypass\s+([0-9a-f]{7,40})\b\s*(.*)$/i.exec(line);
    if (!match) continue;
    const rest = match[2].trim();
    const followUp = FOLLOW_UP.exec(rest)?.[0] ?? null;
    const reason = rest.replace(FOLLOW_UP, '').replace(/(理由|原因|reason|Host\s*补齐|follow[- ]?up)\s*[:：]?/gi, '').replace(/[\s;；,，。.:：]+/g, ' ').trim();
    return { sha: match[1].toLowerCase(), reason, followUp, line: line.trim() };
  }
  return null;
}

export function findBypass({ comments, author, approvers, headSha }) {
  const allowed = new Set(approvers.map((login) => login.toLowerCase()));
  const head = String(headSha ?? '').toLowerCase();
  const rejected = [];
  let accepted = null;
  for (const comment of comments) {
    const parsed = parseBypass(comment.body);
    if (!parsed) continue;
    const login = comment.user?.login ?? '';
    const lower = login.toLowerCase();
    const problem = !allowed.has(lower) ? `${login} 不在放行人名单（${approvers.join('、')}）里`
      : lower === String(author ?? '').toLowerCase() ? `${login} 是本 PR 作者，不能给自己放行`
      : !head || !head.startsWith(parsed.sha) ? `放行的提交 ${parsed.sha} 不是当前 PR 头 ${head.slice(0, 12)}，推送新提交后要重新放行`
      : parsed.reason.length < 2 ? '缺少放行理由'
      : !parsed.followUp ? '缺少 Host 补齐的跟进单（#编号或 issue/PR 链接）'
      : null;
    if (problem) rejected.push({ login, url: comment.html_url, problem });
    else accepted = { approver: login, url: comment.html_url, at: comment.created_at, sha: parsed.sha, reason: parsed.reason, followUp: parsed.followUp };
  }
  return { accepted, rejected };
}

export function bypassInstructions({ approvers, author, headSha }) {
  const eligible = approvers.filter((login) => login.toLowerCase() !== String(author ?? '').toLowerCase());
  return [
    '线上急修必须先合入时：请 ' + (eligible.join(' 或 ') || approvers.join(' 或 ')) + '（不能是本 PR 作者）在 PR 里单独评论一行：',
    `  ${BYPASS_COMMAND} ${String(headSha ?? '<PR 头提交>').slice(0, 12)} 理由：<为什么必须现在合入>；Host 补齐：#<跟进单编号>`,
    '然后重跑这个检查（Re-run failed jobs）。放行只对这一版提交有效，再推送需要重新放行；评论本身就是放行记录，Host 那份由跟进单补上。',
  ];
}

export function resolveScope({ repo, event, env, fetchBase = (sha) => git(repo, ['fetch', '--no-tags', '--depth=1', 'origin', sha]) }) {
  const valid = (sha) => sha && SHA.test(sha) && !ZERO.test(sha);
  let base = null;
  if (event === 'pull_request') base = hasCommit(repo, 'HEAD^2') ? git(repo, ['rev-parse', 'HEAD^1']) : env.PR_BASE_SHA;
  else if (event === 'merge_group') base = env.MERGE_GROUP_BASE_SHA;
  else if (event === 'push') base = valid(env.PUSH_BEFORE) ? env.PUSH_BEFORE : tryGit(repo, ['rev-parse', 'HEAD^1']);
  else base = tryGit(repo, ['rev-parse', 'HEAD^1']);
  if (!valid(base)) return { error: `取不到比较基点（事件 ${event}，基点 ${base || '空'}）` };
  if (!hasCommit(repo, base)) {
    try { fetchBase(base); } catch (error) { return { error: `取不到比较基点 ${base}：${String(error.message ?? error).split('\n')[0]}` }; }
    if (!hasCommit(repo, base)) return { error: `取不到比较基点 ${base}` };
  }
  const changed = git(repo, ['diff', '--name-only', '-z', base, 'HEAD'], { encoding: 'utf8' }).split('\0').filter(Boolean);
  const selftest = changed.some((rel) => CHECKER_FILES.includes(rel));
  const touched = changed.filter(isMainSource);
  return { base, run: touched.length > 0 || selftest, selftest, touched };
}

async function github(apiPath, { token, repository, apiUrl = 'https://api.github.com', fetchImpl = fetch }) {
  const response = await fetchImpl(`${apiUrl.replace(/\/$/, '')}/repos/${repository}/${apiPath}`, {
    headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28' },
  });
  if (!response.ok) throw new Error(`GitHub API ${apiPath} 返回 ${response.status}`);
  return response.json();
}

export async function pullRequestContext({ event, env, request }) {
  if (event === 'pull_request') {
    return { number: Number(env.PR_NUMBER), author: env.PR_AUTHOR, createdAt: env.PR_CREATED_AT, headSha: env.PR_HEAD_SHA };
  }
  if (event !== 'merge_group') return null;
  const number = Number(/\/pr-(\d+)-[0-9a-f]+$/i.exec(env.MERGE_GROUP_HEAD_REF ?? '')?.[1]);
  if (!number) throw new Error(`合并队列分支 ${env.MERGE_GROUP_HEAD_REF || '空'} 里找不到 PR 编号`);
  const pull = await github(`pulls/${number}`, request);
  return { number, author: pull.user?.login, createdAt: pull.created_at, headSha: pull.head?.sha };
}

export async function listComments(number, request) {
  const out = [];
  for (let page = 1; page <= 20; page++) {
    const batch = await github(`issues/${number}/comments?per_page=100&page=${page}`, request);
    out.push(...batch);
    if (batch.length < 100) break;
  }
  return out;
}

export async function decide({ analysisExit, report, event, policy, context, request, now }) {
  const lines = [report.trimEnd()];
  if (analysisExit === 0) return { pass: true, lines: [...lines, '', '✓ Host 迁移方向检查通过。'] };
  const mode = enforcementFor({ policy, event, createdAt: context?.createdAt, now });
  const unfinished = analysisExit !== 1;
  if (!mode.enforce) {
    return { pass: true, warning: unfinished ? '方向分析没跑完，结论不能算数' : undefined, lines: [...lines, '', unfinished ? `⚠ 方向分析没跑完，结论不能算数。${mode.reason}` : `· ${mode.reason}`] };
  }
  const headline = unfinished
    ? '✗ 方向分析没有跑完，按规则算不通过。按上面的提示修好（多半是 pnpm check:host-channels 报的问题）后重新推送或重跑；线上急修可按下面的方式放行。'
    : '✗ 本 PR 往旧桌面路径里加了新内容，按「新内容写成新旧后台共用的一份」被拦下。照上面每条「怎么改」调整后重新推送即可，不需要顺手迁旧代码。';
  const instructions = bypassInstructions({ approvers: policy.approvers, author: context.author, headSha: context.headSha });
  let found;
  try {
    found = findBypass({ comments: await listComments(context.number, request), author: context.author, approvers: policy.approvers, headSha: context.headSha });
  } catch (error) {
    return { pass: false, lines: [...lines, '', headline, `✗ 读不到 PR 评论，没法确认有没有急修放行：${error.message}。稍后重跑这个检查。`, ...instructions] };
  }
  if (found.accepted) {
    const a = found.accepted;
    return { pass: true, bypass: a, lines: [...lines, '', `⚠ 急修放行：${a.approver} 于 ${a.at} 放行提交 ${a.sha}。理由：${a.reason}。Host 补齐：${a.followUp}。记录：${a.url}`] };
  }
  return {
    pass: false,
    lines: [...lines, '', headline,
      ...found.rejected.map((item) => `  · 没有采用的放行评论（${item.url}）：${item.problem}`), '', ...instructions],
  };
}

const option = (args, name) => { const at = args.indexOf(name); return at >= 0 ? args[at + 1] : undefined; };

async function main(args) {
  const repo = option(args, '--repo') ?? scriptRoot;
  const env = process.env;
  const event = env.EVENT_NAME || env.GITHUB_EVENT_NAME || 'workflow_dispatch';
  const output = (pairs) => { if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, Object.entries(pairs).map(([k, v]) => `${k}=${v}\n`).join('')); };
  const summary = (lines) => { if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, ['## Host 迁移方向', '', '~~~~text', ...lines, '~~~~', ''].join('\n')); };
  if (args[0] === 'scope') {
    const scope = resolveScope({ repo, event, env });
    if (scope.error) {
      console.log(`✗ ${scope.error}。重跑这个检查；仍然失败时把分支和主干同步一次再推。`);
      summary([`✗ ${scope.error}`]);
      process.exitCode = 1;
      return;
    }
    output({ base: scope.base, run: scope.run, selftest: scope.selftest });
    console.log(scope.run ? `比较基点 ${scope.base}；改到桌面主进程源码 ${scope.touched.length} 个文件${scope.selftest ? '，并改了检查器' : ''}。` : `比较基点 ${scope.base}；没有改到桌面主进程源码，跳过。`);
    return;
  }
  if (args[0] !== 'check') throw new Error('用法：host-direction-gate.mjs scope | check --base <sha> [--selftest]');
  const base = option(args, '--base');
  const lines = [];
  if (args.includes('--selftest')) {
    const test = spawnSync(process.execPath, ['--test', ...SELFTESTS], { cwd: repo, encoding: 'utf8' });
    if (test.status !== 0) {
      process.stdout.write(test.stdout ?? '');
      process.stderr.write(test.stderr ?? '');
      lines.push('✗ 本 PR 改了方向检查器，检查器自己的单测没通过，先修单测。');
      console.log(lines.join('\n'));
      summary(lines);
      process.exitCode = 1;
      return;
    }
  }
  const analysis = spawnSync(process.execPath, [path.join(repo, 'scripts/check-host-migration-direction.mjs'), '--repo', repo, '--base', base, '--head', 'HEAD'], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 64 << 20 });
  const policy = readGatePolicy(tryGit(repo, ['show', `${base}:${CONFIG_REL_PATH}`]));
  const request = { token: env.GITHUB_TOKEN, repository: env.GITHUB_REPOSITORY, apiUrl: env.GITHUB_API_URL };
  let context = null;
  let contextError = null;
  try { context = await pullRequestContext({ event, env, request }); } catch (error) { contextError = error.message; }
  const exit = analysis.status ?? 2;
  let verdict;
  if (contextError && exit !== 0 && enforcementFor({ policy, event, createdAt: null }).enforce) {
    verdict = { pass: false, lines: [analysis.stdout.trimEnd(), '', `✗ 读不到 PR 信息：${contextError}。稍后重跑这个检查。`] };
  } else {
    verdict = await decide({ analysisExit: exit, report: analysis.stdout ?? '', event, policy, context, request });
  }
  console.log(verdict.lines.join('\n'));
  if (verdict.warning) console.log(`::warning title=Host 迁移方向::${verdict.warning}`);
  summary(verdict.lines);
  if (!verdict.pass) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
