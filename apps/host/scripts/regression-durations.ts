import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

type LocalFile = { file: string; wallMs: number; code: number | null; tests: { name: string; ms: number }[] };
type CiJob = { os: string; shard: number; count: number; batchMs: number[]; tests: { name: string; ms: number }[] };
type CiRun = { run: string; sha: string; jobs: CiJob[] };

const here = fileURLToPath(new URL('.', import.meta.url));
const host = join(here, '..');
const tablePath = join(here, 'host-regression-durations.tsv');
const startupMutexName = 'host-windows-startup-mutex-tests.txt';
const startupMutexPath = join(here, startupMutexName);
const patterns = ['src/**/*.test.mjs', 'src/**/*.test.ts'];
const windowsSequential = [
  'src/archived-input.test.mjs',
  'src/startup-account.test.mjs',
  'src/assembly/agent-termination-executor.test.ts',
  'src/assembly/wave4-worker-lifecycle.test.ts',
];
const slowestWorkers = 3;

function testFiles() {
  return globSync(patterns, { cwd: host, exclude: file => basename(file) === 'node_modules' }).map(file => file.split(sep).join('/')).sort();
}

function readTable(text: string) {
  return new Map(text.split(/\r?\n/).filter(line => line && !line.startsWith('#')).map(line => {
    const [file, ms] = line.split('\t');
    return [file, Number(ms)] as const;
  }));
}

function readList(text: string) {
  return new Set(text.split(/\r?\n/).filter(line => line && !line.startsWith('#')));
}

function startupMutexAt(sha: string) {
  const listed = execFileSync('git', ['ls-tree', '--name-only', sha, '--', `scripts/${startupMutexName}`], { cwd: host, encoding: 'utf8' }).trim();
  return readList(listed ? execFileSync('git', ['show', `${sha}:apps/host/scripts/${startupMutexName}`], { cwd: host, encoding: 'utf8' }) : '');
}

function assign(files: string[], weights: Map<string, number>, count: number, startupMutex: ReadonlySet<string> = new Set()) {
  const weight = (file: string) => weights.get(file) ?? 1000;
  const shards = Array.from({ length: count }, () => ({ files: [] as string[], ms: 0, mutexMs: 0 }));
  const ordered = [...files].sort((a, b) => weight(b) - weight(a));
  for (const file of [...ordered.filter(file => startupMutex.has(file)), ...ordered.filter(file => !startupMutex.has(file))]) {
    const mutex = startupMutex.has(file);
    const target = shards.reduce((lightest, candidate) =>
      (mutex ? candidate.mutexMs - lightest.mutexMs || candidate.ms - lightest.ms : candidate.ms - lightest.ms) < 0 ? candidate : lightest);
    target.files.push(file);
    target.ms += weight(file);
    if (mutex) target.mutexMs += weight(file);
  }
  return shards;
}

function makespan(files: string[], weight: (file: string) => number, workers: number, sequential: string[]) {
  const parallel = files.filter(file => !sequential.includes(file));
  const lanes = Array.from({ length: workers }, () => 0);
  for (const file of parallel) {
    const lane = lanes.indexOf(Math.min(...lanes));
    lanes[lane] += weight(file);
  }
  return Math.max(0, ...lanes) + files.filter(file => sequential.includes(file)).reduce((sum, file) => sum + weight(file), 0);
}

async function measure(out: string, concurrency: number, only: string[]) {
  const files = only.length > 0 ? only : testFiles();
  const scratch = mkdtempSync(join(tmpdir(), 'host-regression-timing-'));
  const reporter = join(here, 'regression-timing-reporter.mjs');
  const results: LocalFile[] = [];
  let next = 0;
  async function worker() {
    while (next < files.length) {
      const index = next++;
      const file = files[index];
      const destination = join(scratch, `${index}.jsonl`);
      const started = performance.now();
      const child = spawn(process.execPath, ['--import', './src/loaders/test-region.mjs', '--import', 'tsx', '--import', './src/loaders/register-raw.mjs',
        '--test', '--test-reporter', reporter, '--test-reporter-destination', destination, file], { cwd: host, stdio: 'ignore' });
      const [code] = await once(child, 'exit') as [number | null];
      const wallMs = performance.now() - started;
      let tests: LocalFile['tests'] = [];
      try {
        tests = readFileSync(destination, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
      } catch {
        tests = [];
      }
      results.push({ file, wallMs: Math.round(wallMs), code, tests });
      console.log(`${results.length}/${files.length}\t${Math.round(wallMs)}\t${code}\t${file}`);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  rmSync(scratch, { recursive: true, force: true });
  results.sort((a, b) => a.file.localeCompare(b.file));
  writeFileSync(out, JSON.stringify({ node: process.version, platform: process.platform, concurrency, files: results }, null, 1));
}

function unescapeTap(text: string) {
  let name = '';
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '\\' && i + 1 < text.length) {
      const escaped = text[++i];
      name += ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v' } as Record<string, string>)[escaped] ?? escaped;
    } else if (char === ' ' && text.startsWith(' # ', i)) {
      break;
    } else {
      name += char;
    }
  }
  return name;
}

function parseTap(log: string) {
  const tests: CiJob['tests'] = [];
  const batchMs: number[] = [];
  let pending: string | undefined;
  for (const raw of log.split(/\r?\n/)) {
    const line = raw.replace(/^﻿?\d{4}-\d\d-\d\dT[\d:.]+Z /, '');
    const top = /^(?:not )?ok \d+ - (.*)$/.exec(line);
    if (top) {
      pending = unescapeTap(top[1]);
      continue;
    }
    const duration = /^ {2}duration_ms: ([\d.]+)$/.exec(line);
    if (duration && pending !== undefined) {
      tests.push({ name: pending, ms: Number(duration[1]) });
      pending = undefined;
      continue;
    }
    const total = /^# duration_ms ([\d.]+)$/.exec(line);
    if (total) batchMs.push(Number(total[1]));
  }
  return { tests, batchMs };
}

function gh(args: string[]) {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 1 << 30 });
}

function rawLogArgs(apiHelp: string) {
  return /(^|\s)--allow-escape-sequences\b/m.test(apiHelp) ? ['--allow-escape-sequences'] : [];
}

function ci(runId: string, repo: string, out: string) {
  const sha = gh(['api', `repos/${repo}/actions/runs/${runId}`, '--jq', '.head_sha']).trim();
  const jobs = gh(['api', '--paginate', `repos/${repo}/actions/runs/${runId}/jobs?per_page=100`, '--jq', '.jobs[] | [.id, .name, .conclusion] | @tsv'])
    .split('\n').filter(Boolean).map(line => line.split('\t'));
  const result: CiRun = { run: runId, sha, jobs: [] };
  const rawLogs = rawLogArgs(gh(['api', '--help']));
  for (const [id, name, conclusion] of jobs) {
    const match = /^Host regressions \(([a-z]+)-latest, (\d+)\/(\d+)\)$/.exec(name);
    if (!match) continue;
    if (conclusion !== 'success') throw new Error(`${name} did not succeed (${conclusion}); pick a run where every Host shard passed`);
    const parsed = parseTap(gh(['api', ...rawLogs, `repos/${repo}/actions/jobs/${id}/logs`]).replace(/\x1b\[[0-9;]*m/g, ''));
    result.jobs.push({ os: match[1], shard: Number(match[2]), count: Number(match[3]), ...parsed });
  }
  if (result.jobs.length === 0) throw new Error(`run ${runId} has no Host regression jobs`);
  writeFileSync(out, JSON.stringify(result, null, 1));
}

function filesAt(sha: string) {
  const listed = execFileSync('git', ['ls-tree', '-r', '--name-only', sha, '--', 'src'], { cwd: host, encoding: 'utf8' }).split('\n');
  return listed.filter(file => /\.test\.(mjs|ts)$/.test(file) && !file.split('/').includes('node_modules')).sort();
}

function build(localPath: string, ciPath: string, out: string) {
  const local = JSON.parse(readFileSync(localPath, 'utf8')) as { node: string; platform: string; concurrency: number; files: LocalFile[] };
  const run = JSON.parse(readFileSync(ciPath, 'utf8')) as CiRun;
  const owners = new Map<string, Set<string>>();
  for (const entry of local.files) for (const test of entry.tests) owners.set(test.name, (owners.get(test.name) ?? new Set()).add(entry.file));
  const oldTable = readTable(execFileSync('git', ['show', `${run.sha}:apps/host/scripts/host-regression-durations.tsv`], { cwd: host, encoding: 'utf8' }));
  const ranFiles = filesAt(run.sha);
  const ranStartupMutex = startupMutexAt(run.sha);
  const ciSums = new Map<string, Map<string, number>>();
  const coverage = new Map<string, { matched: number; total: number }>();
  for (const job of run.jobs) {
    const members = new Set(assign(ranFiles, oldTable, job.count, job.os === 'windows' ? ranStartupMutex : undefined)[job.shard - 1].files);
    const sums = ciSums.get(job.os) ?? new Map<string, number>();
    ciSums.set(job.os, sums);
    const seen = coverage.get(job.os) ?? { matched: 0, total: 0 };
    coverage.set(job.os, seen);
    for (const test of job.tests) {
      seen.total += test.ms;
      const candidates = [...owners.get(test.name) ?? []].filter(file => members.has(file));
      if (candidates.length !== 1) continue;
      seen.matched += test.ms;
      sums.set(candidates[0], (sums.get(candidates[0]) ?? 0) + test.ms);
    }
  }
  const localTests = new Map(local.files.map(entry => [entry.file, entry.tests.reduce((sum, test) => sum + test.ms, 0)]));
  const localWall = new Map(local.files.map(entry => [entry.file, entry.wallMs]));
  const ratios = new Map<string, number>();
  for (const [os, sums] of ciSums) {
    let ciTotal = 0;
    let localTotal = 0;
    for (const [file, ms] of sums) {
      ciTotal += ms;
      localTotal += localTests.get(file) ?? 0;
    }
    ratios.set(os, localTotal > 0 ? ciTotal / localTotal : 1);
  }
  const current = testFiles();
  const weights = new Map<string, number>();
  for (const file of current) {
    const wall = localWall.get(file) ?? 1000;
    const startup = Math.max(0, wall - (localTests.get(file) ?? 0));
    let worst = 0;
    for (const [os, sums] of ciSums) {
      const ratio = ratios.get(os) ?? 1;
      const measured = sums.get(file);
      worst = Math.max(worst, measured === undefined ? wall * ratio : measured + startup * ratio);
    }
    weights.set(file, Math.max(1, Math.round(worst)));
  }
  const header = [
    '# File wall time in ms, the maximum over the CI platforms. Regenerate with apps/host/scripts/regression-durations.ts (see its usage).',
    `# CI test times from client-ci run ${run.run} (${run.sha.slice(0, 11)}); per-file startup measured locally (${local.platform}, Node ${local.node}, ${local.concurrency} files at a time) and scaled per platform.`,
    `# Platform ratios to local: ${[...ratios].map(([os, ratio]) => `${os} ${ratio.toFixed(2)}`).join(', ')}. CI time attributed: ${[...coverage].map(([os, seen]) => `${os} ${(100 * seen.matched / seen.total).toFixed(1)}%`).join(', ')}.`,
    '# New files use a 1000ms estimate.',
  ];
  writeFileSync(out, [...header, ...current.map(file => `${file}\t${weights.get(file)}`)].join('\n') + '\n');
  console.log(header.join('\n'));
}

function plan(tsv: string, counts: number[], ciPath?: string) {
  const weights = readTable(readFileSync(tsv, 'utf8'));
  const startupMutex = readList(readFileSync(startupMutexPath, 'utf8'));
  const windowsSerial = [...windowsSequential, ...startupMutex];
  const files = testFiles();
  const unknown = files.filter(file => !weights.has(file));
  console.log(`files ${files.length}, without a weight ${unknown.length}`);
  for (const count of counts) {
    const shards = assign(files, weights, count);
    const windowsShards = assign(files, weights, count, startupMutex);
    const weight = (file: string) => weights.get(file) ?? 1000;
    const minutes = (ms: number) => `${(ms / 60000).toFixed(1)}m`;
    const rows = shards.map((shard, index) => {
      const windowsShard = windowsShards[index];
      return `  ${index + 1}/${count}\tfiles ${shard.files.length}\tsum ${minutes(shard.ms)}\t` +
        `windows: files ${windowsShard.files.length}\tsum ${minutes(windowsShard.ms)}\t` +
        `wall ${minutes(makespan(windowsShard.files, weight, slowestWorkers, windowsSerial))}`;
    });
    console.log(`${count} shards\n${rows.join('\n')}`);
  }
  if (ciPath) {
    const run = JSON.parse(readFileSync(ciPath, 'utf8')) as CiRun;
    const ranFiles = filesAt(run.sha);
    const oldTable = readTable(execFileSync('git', ['show', `${run.sha}:apps/host/scripts/host-regression-durations.tsv`], { cwd: host, encoding: 'utf8' }));
    const ranStartupMutex = startupMutexAt(run.sha);
    for (const job of run.jobs.filter(job => job.os === 'windows').sort((a, b) => a.shard - b.shard)) {
      const members = assign(ranFiles, oldTable, job.count, ranStartupMutex)[job.shard - 1].files;
      const predicted = makespan(members, file => weights.get(file) ?? 1000, slowestWorkers, [...windowsSequential, ...ranStartupMutex]);
      const actual = job.batchMs.reduce((sum, ms) => sum + ms, 0);
      console.log(`run ${run.run} ${job.os} ${job.shard}/${job.count}: actual ${(actual / 60000).toFixed(1)}m, new table predicts ${(predicted / 60000).toFixed(1)}m`);
    }
  }
}

const [command, ...args] = process.argv.slice(2);
if (command === 'measure') await measure(args[0], Number(args[1] ?? 4), args.slice(2));
else if (command === 'ci') ci(args[0], args[2] ?? 'makecindy/cindy', args[1]);
else if (command === 'build') build(args[0], args[1], args[2] ?? tablePath);
else if (command === 'plan') plan(args[0] ?? tablePath, (args[1] ?? '6').split(',').map(Number), args[2]);
else if (command !== undefined) throw new Error(`unknown command ${command}`);
else console.log([
  'Usage (run from apps/host with tsx, inside pnpm test:isolated for measure):',
  '  measure <local.json> [concurrency] [files] time each Host test file (default all) in its own node --test process',
  '  ci <runId> <ci.json> [repo]              collect top-level TAP times of a fully green client-ci run',
  '  build <local.json> <ci.json> [out.tsv]   write host-regression-durations.tsv',
  '  plan [tsv] [counts] [ci.json]            simulate shard sums and Windows wall time, optionally against a run',
].join('\n'));
