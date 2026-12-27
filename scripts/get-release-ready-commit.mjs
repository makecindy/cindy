import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';

const repository = 'makecindy/cindy';
const languages = ['actions', 'c-cpp', 'csharp', 'go', 'java-kotlin', 'javascript-typescript', 'python', 'rust'];
const startupTargets = ['ubuntu-latest', 'macos-26-intel', 'windows-latest'];
const scanJobs = languages.map(language => `Analyze (${language})`);
const startupJobs = startupTargets.map(target => `Packaged Desktop startup / Startup (${target})`);
const advanced = { workflow: 'codeql.yml', path: '.github/workflows/codeql.yml', event: 'push' };
const legacy = { workflow: '319274893', path: 'dynamic/github-code-scanning/codeql', event: 'dynamic' };
const validSha = (value) => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
const succeeded = (check) => check.status === 'completed' && check.conclusion === 'success';

async function github(endpoint) {
  try {
    const { stdout } = await promisify(execFile)('gh', [
      'api', '--hostname', 'github.com', `repos/${repository}/${endpoint}`,
    ], { timeout: 25000, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
    return JSON.parse(stdout);
  } catch {
    throw new Error('GitHub 查询失败，请检查 gh 登录、读取权限、工作流配置和网络。');
  }
}

function mainRuns(runs, source) {
  const latest = new Map();
  for (const run of runs) {
    if (run.path !== source.path || run.event !== source.event || run.head_branch !== 'main'
        || run.head_repository?.full_name !== repository || !validSha(run.head_sha)
        || (source === legacy && run.name !== 'Push on main')) continue;
    const previous = latest.get(run.head_sha);
    if (!previous || previous.run_number < run.run_number) latest.set(run.head_sha, run);
  }
  return latest;
}

async function verifyJobs(api, run, source) {
  if (!Number.isSafeInteger(run.id) || !Number.isSafeInteger(run.run_attempt)) return false;
  const { jobs, total_count } = await api(`actions/runs/${run.id}/jobs?filter=latest&per_page=100`);
  const required = source === legacy ? scanJobs : [...scanJobs, ...startupJobs];
  return jobs.length === total_count && jobs.length === required.length && required.every(name =>
    jobs.some(job => job.name === name && job.head_sha === run.head_sha
      && job.run_id === run.id && job.run_attempt === run.run_attempt && succeeded(job)));
}

export async function findCandidate({ defaultSetup = false, sha, minSha } = {}, api = github) {
  if ([sha, minSha].some(value => value !== undefined && !validSha(value))) {
    throw new Error('请使用完整的 40 位小写提交 SHA。');
  }
  const source = defaultSetup ? legacy : advanced;
  const [commits, runs] = await Promise.all([
    api('commits?sha=main&per_page=100'),
    api(`actions/workflows/${source.workflow}/runs?branch=main&event=${source.event}&per_page=100`),
  ]);
  const bySha = new Map(commits.map(commit => [commit.sha, commit]));
  const scans = mainRuns(runs.workflow_runs, source);
  const missing = [];
  let commit = commits[0];
  while (commit && validSha(commit.sha) && bySha.delete(commit.sha)) {
    const run = scans.get(commit.sha);
    if ((!sha || commit.sha === sha) && run && succeeded(run)) {
      if (!await verifyJobs(api, run, source)) {
        throw new Error('扫描或打包启动检查不完整，或运行批次不一致，请核查该次 CodeQL 运行。');
      }
      if (minSha && minSha !== commit.sha) {
        const comparison = await api(`compare/${minSha}...${commit.sha}?per_page=1`);
        if (comparison.status !== 'ahead' || comparison.merge_base_commit?.sha !== minSha) {
          throw new Error('候选未包含指定的最低版本，请等待后续提交完成扫描。');
        }
      }
      return {
        sha: commit.sha, mainSha: commits[0].sha, behind: missing.length, missing,
        runUrl: `https://github.com/${repository}/actions/runs/${run.id}`,
        runAttempt: run.run_attempt, requiresReleaseGate: true,
      };
    }
    if (commit.sha === sha) break;
    missing.push({ sha: commit.sha, title: commit.commit.message.split(/\r?\n/, 1)[0] });
    commit = bySha.get(commit.parents[0]?.sha);
  }
  throw new Error('最近 100 条 main 提交和扫描记录内没有符合要求的候选，请等待或检查扫描与打包启动检查的状态。');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: {
      'default-setup': { type: 'boolean' }, sha: { type: 'string' },
      'min-sha': { type: 'string' }, help: { type: 'boolean' },
    } });
    if (values.help) {
      console.log('node scripts/get-release-ready-commit.mjs [--default-setup] [--min-sha <最低版本>] [--sha <完整 SHA>]');
      console.log('筛选 main 上已通过八项 CodeQL 分析和三个平台打包启动检查的候选。旧工作流需传 --default-setup，且不含启动检查。');
      console.log('--min-sha 要求包含该提交，--sha 只验证指定提交。发布前须核对缺失改动并对同一 SHA 执行漏洞和发版门禁。');
    } else {
      const candidate = await findCandidate({
        defaultSetup: values['default-setup'], sha: values.sha, minSha: values['min-sha'],
      });
      console.log(JSON.stringify(candidate));
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
