import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { pathToFileURL } from 'node:url';

import { CONFIG_REL_PATH, decide, enforcementFor, findBypass, parseBypass, pullRequestContext, readGatePolicy, resolveScope } from '../host-direction-gate.mjs';

const created = [];
after(() => { for (const dir of created) fs.rmSync(dir, { recursive: true, force: true }); });

const HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const POLICY = { approvers: ['MagicLizi', 'zqchris'], newPullRequestsFrom: '2027-01-02T12:00:00Z', allPullRequestsFrom: '2027-01-16T12:00:00Z' };
const LATER = '2027-01-05T00:00:00Z';
const comment = (login, body, extra = {}) => ({ user: { login }, body, html_url: `https://github.com/o/r/pull/1#issuecomment-${login}`, created_at: '2027-01-05T01:00:00Z', ...extra });
const valid = `/host-direction-bypass ${HEAD.slice(0, 12)} 理由：线上登录崩溃急修；Host 补齐：#30001`;

test('the gate opens on the configured date, reports older PRs during the grace period and never blocks pushes', () => {
  assert.equal(readGatePolicy(JSON.stringify({ allowanceLines: 20 })), null);
  assert.deepEqual(readGatePolicy(JSON.stringify({ gate: POLICY })), POLICY);
  const at = (event, createdAt, now) => enforcementFor({ policy: POLICY, event, createdAt, now }).enforce;
  assert.equal(at('pull_request', '2027-01-03T00:00:00Z', '2027-01-02T11:59:59Z'), false);
  assert.equal(at('pull_request', '2027-01-03T00:00:00Z', LATER), true);
  assert.equal(at('pull_request', '2026-12-20T00:00:00Z', LATER), false);
  assert.equal(at('pull_request', '2026-12-20T00:00:00Z', '2027-01-16T12:00:00Z'), true);
  assert.equal(at('merge_group', '2027-01-03T00:00:00Z', LATER), true);
  assert.equal(at('push', '2027-01-03T00:00:00Z', LATER), false);
  assert.equal(enforcementFor({ policy: null, event: 'pull_request', createdAt: LATER, now: LATER }).enforce, false);
  assert.match(enforcementFor({ policy: POLICY, event: 'pull_request', createdAt: '2026-12-20T00:00:00Z', now: LATER }).reason, /过渡期内只报告；2027-01-16T12:00:00Z 起同样会拦/);
});

test('only an approver other than the author can bypass, for the current head commit, with a reason and a Host follow-up', () => {
  assert.deepEqual(parseBypass(`前面的话\n${valid}\n后面的话`), { sha: HEAD.slice(0, 12), reason: '线上登录崩溃急修', followUp: '#30001', line: valid });
  assert.equal(parseBypass('/host-direction-bypass 理由：没有提交号'), null);
  const decideOne = (comments, author = 'alice') => findBypass({ comments, author, approvers: POLICY.approvers, headSha: HEAD });
  assert.equal(decideOne([comment('zqchris', valid)]).accepted.approver, 'zqchris');
  assert.equal(decideOne([comment('ZQChris', valid)]).accepted.approver, 'ZQChris');
  const own = decideOne([comment('MagicLizi', valid)], 'magiclizi');
  assert.equal(own.accepted, null);
  assert.match(own.rejected[0].problem, /是本 PR 作者，不能给自己放行/);
  assert.match(decideOne([comment('alice', valid)]).rejected[0].problem, /不在放行人名单/);
  assert.match(decideOne([comment('zqchris', valid.replace(HEAD.slice(0, 12), 'deadbeef'))]).rejected[0].problem, /推送新提交后要重新放行/);
  assert.match(decideOne([comment('zqchris', `/host-direction-bypass ${HEAD.slice(0, 7)} 理由：急修`)]).rejected[0].problem, /缺少 Host 补齐的跟进单/);
  assert.match(decideOne([comment('zqchris', `/host-direction-bypass ${HEAD.slice(0, 7)} #30001`)]).rejected[0].problem, /缺少放行理由/);
  assert.equal(decideOne([comment('zqchris', `> ${valid}`)]).accepted, null);
});

const fakeGitHub = (pages) => async (url) => {
  const page = Number(new URL(url).searchParams.get('page'));
  if (pages === 'down') return { ok: false, status: 502, json: async () => ({}) };
  return { ok: true, status: 200, json: async () => pages[page - 1] ?? [] };
};
const request = (fetchImpl) => ({ token: 't', repository: 'o/r', apiUrl: 'https://api.example.invalid', fetchImpl });
const context = { number: 7, author: 'MagicLizi', createdAt: '2027-01-03T00:00:00Z', headSha: HEAD };
const verdict = (analysisExit, comments, overrides = {}) => decide({
  analysisExit, report: '✗ demo violation\n  怎么改：move it into demoCore.ts', event: 'pull_request', policy: POLICY, context,
  request: request(fakeGitHub(comments)), now: LATER, ...overrides,
});

test('a blocked PR is told how to fix it and who may bypass; a valid bypass passes with a visible record', async () => {
  const blocked = await verdict(1, [[comment('MagicLizi', valid)]]);
  assert.equal(blocked.pass, false);
  const text = blocked.lines.join('\n');
  assert.match(text, /怎么改：move it into demoCore\.ts/);
  assert.match(text, /不需要顺手迁旧代码/);
  assert.match(text, /请 zqchris（不能是本 PR 作者）/);
  assert.match(text, new RegExp(`/host-direction-bypass ${HEAD.slice(0, 12)} 理由：`));
  assert.match(text, /MagicLizi 是本 PR 作者，不能给自己放行/);
  const many = Array.from({ length: 100 }, (_, i) => comment(`user${i}`, 'LGTM'));
  const bypassed = await verdict(1, [many, [comment('zqchris', valid)]]);
  assert.equal(bypassed.pass, true);
  assert.match(bypassed.lines.join('\n'), /急修放行：zqchris 于 2027-01-05T01:00:00Z 放行提交 a1b2c3d4e5f6。理由：线上登录崩溃急修。Host 补齐：#30001。记录：https:\/\/github\.com/);
  assert.equal((await verdict(0, [])).pass, true);
  const incomplete = await verdict(2, [[comment('alice', valid)]]);
  assert.equal(incomplete.pass, false);
  assert.match(incomplete.lines.join('\n'), /方向分析没有跑完，按规则算不通过[\s\S]*\/host-direction-bypass/);
  const crashed = await verdict(null, []);
  assert.equal(crashed.pass, false);
  const incompleteBypassed = await verdict(2, [[comment('zqchris', valid)]]);
  assert.equal(incompleteBypassed.pass, true);
  assert.match(incompleteBypassed.lines.join('\n'), /急修放行：zqchris/);
  const incompleteDuringGrace = await verdict(2, [], { context: { ...context, createdAt: '2026-12-20T00:00:00Z' } });
  assert.equal(incompleteDuringGrace.pass, true);
  assert.equal(incompleteDuringGrace.warning, '方向分析没跑完，结论不能算数');
  assert.match(incompleteDuringGrace.lines.join('\n'), /⚠ 方向分析没跑完，结论不能算数。本 PR 创建于/);
  const apiDown = await verdict(1, 'down');
  assert.equal(apiDown.pass, false);
  assert.match(apiDown.lines.join('\n'), /读不到 PR 评论[\s\S]*稍后重跑/);
  const grace = await verdict(1, [], { context: { ...context, createdAt: '2026-12-20T00:00:00Z' } });
  assert.equal(grace.pass, true);
  assert.match(grace.lines.join('\n'), /过渡期内只报告/);
  assert.equal((await verdict(1, [], { event: 'push' })).pass, true);
});

test('a merge-queue run looks up the queued PR so the same author, age and bypass rules apply', async () => {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(new URL(url).pathname);
    return { ok: true, status: 200, json: async () => ({ user: { login: 'alice' }, created_at: '2027-01-03T00:00:00Z', head: { sha: HEAD } }) };
  };
  const queued = await pullRequestContext({ event: 'merge_group', env: { MERGE_GROUP_HEAD_REF: `refs/heads/gh-readonly-queue/main/pr-4321-${'c'.repeat(40)}` }, request: request(fetchImpl) });
  assert.deepEqual(queued, { number: 4321, author: 'alice', createdAt: '2027-01-03T00:00:00Z', headSha: HEAD });
  assert.deepEqual(seen, ['/repos/o/r/pulls/4321']);
  await assert.rejects(pullRequestContext({ event: 'merge_group', env: { MERGE_GROUP_HEAD_REF: 'refs/heads/main' }, request: request(fetchImpl) }), /找不到 PR 编号/);
  assert.equal(await pullRequestContext({ event: 'push', env: {}, request: request(fetchImpl) }), null);
});

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hdg-'));
  created.push(dir);
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'test');
  const change = (files, message = 'change') => {
    for (const [rel, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), text);
    }
    git('add', '-A');
    git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  const base = change({ 'README.md': 'base\n' });
  return { dir, git, change, base };
}

function checkout(r, branch, depth) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hdg-checkout-'));
  created.push(cwd);
  r.git('clone', '-q', '--depth', String(depth), '--branch', branch, pathToFileURL(r.dir).href, cwd);
  return cwd;
}

test('the comparison base is the merge parent in a shallow PR checkout, is fetched when missing, and fails closed when unknown', () => {
  const r = repo();
  r.git('switch', '-q', '-c', 'topic');
  r.change({ 'apps/desktop/src/main/demo/ipc.ts': 'export const demo = 1;\n' });
  r.git('switch', '-q', 'main');
  const latest = r.change({ 'docs/other.md': 'upstream\n' });
  r.git('merge', '-q', '--no-ff', 'topic', '-m', 'PR merge');
  const merged = resolveScope({ repo: checkout(r, 'main', 2), event: 'pull_request', env: { PR_BASE_SHA: r.base } });
  assert.deepEqual([merged.base, merged.run, merged.selftest, merged.touched], [latest, true, false, ['apps/desktop/src/main/demo/ipc.ts']]);
  const r2 = repo();
  r2.change({ 'apps/desktop/src/renderer/page.ts': 'export const page = 1;\n', 'apps/desktop/src/main/demo/__tests__/x.test.ts': 'export {};\n' });
  const single = checkout(r2, 'main', 1);
  assert.notEqual(spawnStatus('git', ['-C', single, 'cat-file', '-e', r2.base]), 0);
  const fetched = resolveScope({ repo: single, event: 'pull_request', env: { PR_BASE_SHA: r2.base } });
  assert.deepEqual([fetched.base, fetched.run], [r2.base, false]);
  const r3 = repo();
  r3.change({ [CONFIG_REL_PATH]: '{}\n' });
  const checker = resolveScope({ repo: r3.dir, event: 'push', env: { PUSH_BEFORE: r3.base } });
  assert.deepEqual([checker.run, checker.selftest], [true, true]);
  assert.match(resolveScope({ repo: r3.dir, event: 'merge_group', env: { MERGE_GROUP_BASE_SHA: '0'.repeat(40) } }).error, /取不到比较基点/);
  assert.match(resolveScope({ repo: single, event: 'pull_request', env: { PR_BASE_SHA: 'f'.repeat(40) }, fetchBase: () => { throw new Error('not our ref'); } }).error, /取不到比较基点 f{40}：not our ref/);
});

function spawnStatus(cmd, args) {
  try { execFileSync(cmd, args, { stdio: 'ignore' }); return 0; } catch (error) { return error.status ?? 1; }
}

function runGate(cwd, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(import.meta.dirname, '../host-direction-gate.mjs'), 'check', '--repo', cwd, '--base', env.BASE], {
      cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.on('exit', (status) => resolve({ status, stdout }));
  });
}

test('the CLI reads the gate from the base commit, so a PR cannot switch it off, and only an outside approver unblocks it', async () => {
  const r = repo();
  const analyzer = "console.log('✗ demo violation\\n  怎么改：move it into demoCore.ts'); process.exit(1);\n";
  const base = r.change({ [CONFIG_REL_PATH]: JSON.stringify({ gate: { approvers: POLICY.approvers, newPullRequestsFrom: '2020-01-01T00:00:00Z' } }), 'scripts/check-host-migration-direction.mjs': analyzer });
  const head = r.change({ [CONFIG_REL_PATH]: JSON.stringify({ gate: { approvers: ['alice'] } }), 'apps/desktop/src/main/demo/ipc.ts': 'export const demo = 1;\n' });
  let comments = [];
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(req.url.includes('/issues/7/comments') && req.url.includes('page=1') ? comments : []));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  after(() => server.close());
  const summary = path.join(r.dir, 'summary.md');
  const env = {
    BASE: base, EVENT_NAME: 'pull_request', PR_NUMBER: '7', PR_AUTHOR: 'alice', PR_CREATED_AT: '2021-01-01T00:00:00Z', PR_HEAD_SHA: head,
    GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'o/r', GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`, GITHUB_STEP_SUMMARY: summary,
  };
  comments = [comment('alice', `/host-direction-bypass ${head.slice(0, 12)} 理由：自己放行；Host 补齐：#1`)];
  const blocked = await runGate(r.dir, env);
  assert.equal(blocked.status, 1, blocked.stdout);
  assert.match(blocked.stdout, /不在放行人名单（MagicLizi、zqchris）/);
  assert.match(fs.readFileSync(summary, 'utf8'), /## Host 迁移方向[\s\S]*被拦下/);
  comments = [comment('MagicLizi', `/host-direction-bypass ${head.slice(0, 12)} 理由：线上急修；Host 补齐：#30001`)];
  const bypassed = await runGate(r.dir, env);
  assert.equal(bypassed.status, 0, bypassed.stdout);
  assert.match(bypassed.stdout, /急修放行：MagicLizi/);
});

test('a coverage run that dies of memory, or an analyzer killed outright, turns the enforced gate red', async () => {
  for (const analyzer of [
    "console.log('[host-migration-direction] ⚠ 分析未完成：覆盖清单脚本被信号 SIGABRT 终止，先修 pnpm check:host-channels 报出的问题。'); process.exit(2);\n",
    "process.kill(process.pid, 'SIGABRT');\n",
  ]) {
    const r = repo();
    const base = r.change({ [CONFIG_REL_PATH]: JSON.stringify({ gate: { approvers: POLICY.approvers, newPullRequestsFrom: '2020-01-01T00:00:00Z' } }), 'scripts/check-host-migration-direction.mjs': analyzer });
    const head = r.change({ 'apps/desktop/src/main/demo/ipc.ts': 'export const demo = 1;\n' });
    const result = await runGate(r.dir, { BASE: base, EVENT_NAME: 'pull_request', PR_NUMBER: '7', PR_AUTHOR: 'alice', PR_CREATED_AT: '2021-01-01T00:00:00Z', PR_HEAD_SHA: head, GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'o/r', GITHUB_API_URL: 'http://127.0.0.1:9', GITHUB_STEP_SUMMARY: path.join(r.dir, 'summary.md') });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stdout, /方向分析没有跑完，按规则算不通过/);
    assert.doesNotMatch(result.stdout, /检查通过/);
  }
});

function pullRequestCheckout(r, head) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hdg-ci-'));
  created.push(cwd);
  const git = (...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  git('fetch', '-q', '--no-tags', '--depth=2', pathToFileURL(r.dir).href, `+${head}:refs/remotes/pull/7/merge`);
  git('checkout', '-q', '--detach', 'refs/remotes/pull/7/merge');
  return cwd;
}

test('in a CI-style checkout with two commits and no origin/main, the real analyzer finishes with the comparison base the gate passes', async () => {
  const scripts = path.resolve(import.meta.dirname, '..');
  const realChecker = path.join(scripts, 'check-host-migration-direction.mjs');
  const shards = pathToFileURL(path.join(scripts, 'host-channel-shards.mjs')).href;
  const r = repo();
  const base = r.change({
    [CONFIG_REL_PATH]: JSON.stringify({ allowanceLines: 20, exemptions: [], gate: { approvers: POLICY.approvers, newPullRequestsFrom: '2020-01-01T00:00:00Z' } }),
    'scripts/check-host-migration-direction.mjs': [
      "import { spawnSync } from 'node:child_process';",
      `const run = spawnSync(process.execPath, [${JSON.stringify(realChecker)}, ...process.argv.slice(2)], { stdio: 'inherit' });`,
      'process.exit(run.status ?? 2);',
      '',
    ].join('\n'),
    'scripts/host-channel-coverage.mjs': [
      "import { execFileSync } from 'node:child_process';",
      "import fs from 'node:fs';",
      `import { readInventoryAt } from ${JSON.stringify(shards)};`,
      'const args = process.argv.slice(2);',
      "const flag = args.indexOf('--base');",
      "const base = (flag >= 0 ? args[flag + 1] : undefined) ?? process.env.HOST_CHANNEL_BASE ?? execFileSync('git', ['merge-base', 'origin/main', 'HEAD'], { encoding: 'utf8' }).trim();",
      'readInventoryAt(process.cwd(), base);',
      "fs.writeFileSync(args[args.indexOf('--json') + 1], JSON.stringify({ rows: [] }));",
      '',
    ].join('\n'),
  });
  const head = r.change({ 'apps/desktop/src/main/demo/ipc.ts': 'export const demo = 1;\n' });
  const cwd = pullRequestCheckout(r, head);
  assert.notEqual(spawnStatus('git', ['-C', cwd, 'rev-parse', '--verify', '-q', 'refs/remotes/origin/main']), 0);
  assert.equal(execFileSync('git', ['-C', cwd, 'rev-parse', '--is-shallow-repository'], { encoding: 'utf8' }).trim(), 'true');
  const result = await runGate(cwd, {
    BASE: base, EVENT_NAME: 'pull_request', PR_NUMBER: '7', PR_AUTHOR: 'alice', PR_CREATED_AT: '2021-01-01T00:00:00Z', PR_HEAD_SHA: head,
    GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'o/r', GITHUB_API_URL: 'http://127.0.0.1:9', HOST_CHANNEL_BASE: undefined,
  });
  assert.doesNotMatch(result.stdout, /分析未完成|没有跑完/);
  assert.match(result.stdout, /✓ Host 迁移方向检查通过/);
  assert.equal(result.status, 0, result.stdout);
});
