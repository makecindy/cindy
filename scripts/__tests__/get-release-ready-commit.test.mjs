import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { findCandidate } from '../get-release-ready-commit.mjs';

const head = 'a'.repeat(40);
const base = 'b'.repeat(40);
const side = 'c'.repeat(40);
const languages = ['actions', 'c-cpp', 'csharp', 'go', 'java-kotlin', 'javascript-typescript', 'python', 'rust'];
const startupTargets = ['ubuntu-latest', 'macos-26-intel', 'windows-latest'];

function run(sha, number, overrides) {
  return {
    head_sha: sha, head_branch: 'main', head_repository: { full_name: 'makecindy/cindy' },
    id: number, run_number: number, run_attempt: 1, path: '.github/workflows/codeql.yml',
    event: 'push', status: 'completed', conclusion: 'success', ...overrides,
  };
}

function fixture({ runs = [run(base, 1)], changeJobs, comparison, legacy = false } = {}) {
  const commit = (sha, parents) => ({ sha, commit: { message: '标题\n\n正文' }, parents: parents.map(sha => ({ sha })) });
  const workflow = legacy ? '319274893/runs?branch=main&event=dynamic' : 'codeql.yml/runs?branch=main&event=push';
  return async path => {
    if (path === 'commits?sha=main&per_page=100') return [commit(head, [base, side]), commit(side, []), commit(base, [])];
    if (path === `actions/workflows/${workflow}&per_page=100`) return { workflow_runs: runs };
    if (path === `compare/${side}...${base}?per_page=1`) return comparison;
    assert.equal(path, 'actions/runs/1/jobs?filter=latest&per_page=100');
    const names = languages.map(language => `Analyze (${language})`);
    if (!legacy) names.push(...startupTargets.map(target => `Packaged Desktop startup / Startup (${target})`));
    const jobs = names.map(name => ({
      name, status: 'completed', conclusion: 'success',
      run_id: 1, run_attempt: 1, head_sha: base,
    }));
    changeJobs?.(jobs);
    return { jobs, total_count: jobs.length };
  };
}

test('选择主线最近成功的提交，忽略侧分支、非推送事件、同名工作流和被新运行取代的结果', async () => {
  const runs = [
    run(head, 9, { status: 'in_progress', conclusion: null }), run(head, 8),
    run(head, 10, { event: 'schedule' }), run(head, 11, { head_branch: 'other' }),
    run(head, 12, { path: '.github/workflows/fake.yml' }), run(head, 13, { head_repository: null }),
    run(side, 5), run(base, 1),
  ];
  assert.deepEqual(await findCandidate({}, fixture({ runs })), {
    sha: base, mainSha: head, behind: 1, missing: [{ sha: head, title: '标题' }],
    runUrl: 'https://github.com/makecindy/cindy/actions/runs/1', runAttempt: 1, requiresReleaseGate: true,
  });
});

test('只在显式选择旧工作流时识别原有的 main 推送扫描', async () => {
  const runs = [run(base, 1, { path: 'dynamic/github-code-scanning/codeql', event: 'dynamic', name: 'Push on main' })];
  await assert.rejects(findCandidate({}, fixture({ runs })), /没有符合要求/);
  assert.equal((await findCandidate({ defaultSetup: true }, fixture({ runs, legacy: true }))).sha, base);
});

test('指定版本时不允许换成更早的成功提交，也不接受侧分支或缺失扫描', async () => {
  for (const conclusion of ['failure', 'cancelled', 'skipped', 'neutral']) {
    const runs = [run(head, 2, { conclusion }), run(side, 3), run(base, 1)];
    await assert.rejects(findCandidate({ sha: head }, fixture({ runs })), /没有符合要求/);
    await assert.rejects(findCandidate({ sha: side }, fixture({ runs })), /没有符合要求/);
  }
  await assert.rejects(findCandidate({}, fixture({ runs: [] })), /没有符合要求/);
});

test('不允许缺少语言、重复任务、混用不同提交或批次、跳过和未结束的任务', async () => {
  for (const changeJobs of [
    jobs => jobs.pop(), jobs => { jobs[1] = jobs[0]; },
    ...[{ head_sha: head }, { run_id: 3 }, { run_attempt: 2 }, { conclusion: 'skipped' },
      { status: 'in_progress' }].map(override => jobs => Object.assign(jobs[0], override)),
  ]) {
    await assert.rejects(findCandidate({}, fixture({ changeJobs })), /启动检查不完整/);
  }
});

test('三个平台的打包启动检查缺少、失败、取消或跳过任何一个都不能作为候选', async () => {
  for (const target of startupTargets) {
    const name = `Packaged Desktop startup / Startup (${target})`;
    await assert.rejects(findCandidate({}, fixture({
      changeJobs: jobs => jobs.splice(jobs.findIndex(job => job.name === name), 1),
    })), /启动检查不完整/);
    for (const conclusion of ['failure', 'cancelled', 'skipped']) {
      await assert.rejects(findCandidate({}, fixture({
        changeJobs: jobs => Object.assign(jobs.find(job => job.name === name), { conclusion }),
      })), /启动检查不完整/);
    }
  }
});

test('发版候选要求的启动检查与工作流实际产生的任务一致', async () => {
  const read = async name =>
    (await readFile(new URL(`../../.github/workflows/${name}`, import.meta.url), 'utf8')).replaceAll('\r\n', '\n');
  const [codeql, startup] = await Promise.all([read('codeql.yml'), read('packaged-desktop-startup.yml')]);
  const caller = codeql.slice(codeql.indexOf('\n  startup:'));
  assert.match(caller, /\n    name: Packaged Desktop startup\n/);
  assert.match(caller, /uses: \.\/\.github\/workflows\/packaged-desktop-startup\.yml/);
  assert.deepEqual(JSON.parse(caller.match(/targets: '(.+)'/)[1]), startupTargets);
  assert.match(startup, /\n    name: Startup \(\$\{\{ matrix\.os \}\}\)\n/);
  assert.match(startup, /- name: Package Desktop\n        env:\n          NODE_ENV: production\n/);
});

test('最低版本必须等于候选或已包含在候选的历史里', async () => {
  assert.equal((await findCandidate({ minSha: base }, fixture())).sha, base);
  const comparison = { status: 'ahead', merge_base_commit: { sha: side } };
  assert.equal((await findCandidate({ minSha: side }, fixture({ comparison }))).sha, base);
  for (const status of ['behind', 'diverged']) {
    await assert.rejects(findCandidate({ minSha: side }, fixture({ comparison: { status } })), /最低版本/);
  }
});

test('输入不合法、GitHub 不可用时不输出候选', async () => {
  const down = async () => { throw new Error('网络异常'); };
  await assert.rejects(findCandidate({ sha: '' }, down), /40 位/);
  await assert.rejects(findCandidate({ minSha: 'main' }, down), /40 位/);
  await assert.rejects(findCandidate({}, down), /网络异常/);
});
