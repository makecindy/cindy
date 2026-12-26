import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type HostPlatform, hostPlatforms, hostTestWorkers, planHostShards, predictedWall, readShardSteps, serialOn, shardFileMarker } from './host-shard-plan.ts';

type LocalFile = { file: string; wallMs: number; code: number | null; tests: { name: string; ms: number }[] };
type CiJob = { os: string; shard: number; count: number; batchMs: number[]; tests: { name: string; ms: number }[]; files?: string[] };
type CiRun = { run: string; sha: string; jobs: CiJob[] };
type Table = Map<string, Record<HostPlatform, number>>;

const here = fileURLToPath(new URL('.', import.meta.url));
const host = join(here, '..');
const tablePath = join(here, 'host-regression-durations.tsv');
const startupMutexName = 'host-windows-startup-mutex-tests.txt';
const startupMutexPath = join(here, startupMutexName);
const stepsPath = join(here, 'host-shard-step-durations.tsv');
const testStep = 'Run Host regressions';
const patterns = ['src/**/*.test.mjs', 'src/**/*.test.ts'];

function testFiles() {
  return globSync(patterns, { cwd: host, exclude: file => basename(file) === 'node_modules' }).map(file => file.split(sep).join('/')).sort();
}

function readTable(text: string): Table {
  return new Map(text.split(/\r?\n/).filter(line => line && !line.startsWith('#')).map(line => {
    const [file, ...cells] = line.split('\t');
    const ms = (index: number) => Number(cells[index] ?? cells[0]);
    return [file, { ubuntu: ms(0), macos: ms(1), windows: ms(2) }] as const;
  }));
}

function column(table: Table, platform: HostPlatform) {
  return new Map([...table].map(([file, weights]) => [file, weights[platform]] as const));
}

function platformOf(os: string): HostPlatform {
  if (!(hostPlatforms as string[]).includes(os)) throw new Error(`unknown CI platform ${os}`);
  return os as HostPlatform;
}

function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function readList(text: string) {
  return new Set(text.split(/\r?\n/).filter(line => line && !line.startsWith('#')));
}

function startupMutexAt(sha: string) {
  const listed = execFileSync('git', ['ls-tree', '--name-only', sha, '--', `scripts/${startupMutexName}`], { cwd: host, encoding: 'utf8' }).trim();
  return readList(listed ? execFileSync('git', ['show', `${sha}:apps/host/scripts/${startupMutexName}`], { cwd: host, encoding: 'utf8' }) : '');
}

function legacyAssign(files: string[], weights: Map<string, number>, count: number, startupMutex: ReadonlySet<string> = new Set()) {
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
  return shards.map(shard => shard.files);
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
  const files: string[] = [];
  let pending: string | undefined;
  for (const raw of log.split(/\r?\n/)) {
    const line = raw.replace(/^﻿?\d{4}-\d\d-\d\dT[\d:.]+Z /, '');
    if (line.startsWith(shardFileMarker)) {
      files.push(line.slice(shardFileMarker.length));
      continue;
    }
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
  return { tests, batchMs, ...(files.length > 0 ? { files } : {}) };
}

function gh(args: string[]) {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 1 << 30 });
}

function rawLogArgs(apiHelp: string) {
  return /(^|\s)--allow-escape-sequences\b/m.test(apiHelp) ? ['--allow-escape-sequences'] : [];
}

function ci(runId: string, repo: string, out: string) {
  const sha = gh(['api', `repos/${repo}/actions/runs/${runId}`, '--jq', '.head_sha']).trim();
  const jobs = gh(['api', '--paginate', `repos/${repo}/actions/runs/${runId}/jobs?per_page=100`, '--jq', `.jobs[] | [.id, .name, ([.steps[]? | select(.name == "${testStep}") | .conclusion][0] // "missing")] | @tsv`])
    .split('\n').filter(Boolean).map(line => line.split('\t'));
  const result: CiRun = { run: runId, sha, jobs: [] };
  const rawLogs = rawLogArgs(gh(['api', '--help']));
  for (const [id, name, conclusion] of jobs) {
    const match = /^Host regressions \(([a-z]+)-latest, (\d+)\/(\d+)\)$/.exec(name);
    if (!match) continue;
    if (conclusion !== 'success') throw new Error(`${name} did not finish its tests (${conclusion}); pick a run where every Host shard ran all its tests`);
    const log = gh(['api', ...rawLogs, `repos/${repo}/actions/jobs/${id}/logs`]).replace(/\x1b\[[0-9;]*m/g, '');
    const [section, ended] = log.split(`##[group]Run pnpm --filter @cindy/host test:shard ${match[2]}/${match[3]}`)[1]?.split(/##\[group\]Run |Z Post job cleanup\./) ?? [];
    const parsed = parseTap(section ?? '');
    if (ended === undefined || !parsed.files || parsed.batchMs.length === 0) throw new Error(`${name} has an incomplete test log`);
    result.jobs.push({ os: match[1], shard: Number(match[2]), count: Number(match[3]), ...parsed });
  }
  if (result.jobs.length === 0) throw new Error(`run ${runId} has no Host regression jobs`);
  for (const { os, count } of result.jobs) {
    if (new Set(result.jobs.filter(job => job.os === os).map(job => job.shard)).size !== count) throw new Error(`run ${runId} is missing ${os} Host shards`);
  }
  writeFileSync(out, JSON.stringify(result, null, 1));
}

function filesAt(sha: string) {
  const listed = execFileSync('git', ['ls-tree', '-r', '--name-only', sha, '--', 'src'], { cwd: host, encoding: 'utf8' }).split('\n');
  return listed.filter(file => /\.test\.(mjs|ts)$/.test(file) && !file.split('/').includes('node_modules')).sort();
}

function shardsOf(run: CiRun) {
  const table = readTable(execFileSync('git', ['show', `${run.sha}:apps/host/scripts/host-regression-durations.tsv`], { cwd: host, encoding: 'utf8' }));
  const files = filesAt(run.sha);
  const startupMutex = startupMutexAt(run.sha);
  const plans = new Map<string, string[][]>();
  return {
    startupMutex,
    members(job: CiJob) {
      if (job.files) return job.files;
      const platform = platformOf(job.os);
      const key = `${platform} ${job.count}`;
      if (!plans.has(key)) plans.set(key, legacyAssign(files, column(table, platform), job.count, platform === 'windows' ? startupMutex : undefined));
      return plans.get(key)![job.shard - 1];
    },
  };
}

function build(localPath: string, ciPaths: string[], out: string) {
  const local = JSON.parse(readFileSync(localPath, 'utf8')) as { node: string; platform: string; concurrency: number; files: LocalFile[] };
  const failed = local.files.filter(entry => entry.code !== 0).map(entry => entry.file);
  if (failed.length > 0) throw new Error(`these files failed locally, so their times are unusable; measure them again: ${failed.join(', ')}`);
  const runs = ciPaths.map(path => JSON.parse(readFileSync(path, 'utf8')) as CiRun);
  const owners = new Map<string, Set<string>>();
  for (const entry of local.files) for (const test of entry.tests) owners.set(test.name, (owners.get(test.name) ?? new Set()).add(entry.file));
  const samples = new Map(hostPlatforms.map(platform => [platform, new Map<string, number[]>()]));
  const coverage = new Map(hostPlatforms.map(platform => [platform, { matched: 0, total: 0 }]));
  for (const run of runs) {
    const shards = shardsOf(run);
    for (const job of run.jobs) {
      const platform = platformOf(job.os);
      const members = new Set(shards.members(job));
      const seen = coverage.get(platform)!;
      const sums = new Map<string, number>();
      for (const test of job.tests) {
        seen.total += test.ms;
        const candidates = [...owners.get(test.name) ?? []].filter(file => members.has(file));
        if (candidates.length !== 1) continue;
        seen.matched += test.ms;
        sums.set(candidates[0], (sums.get(candidates[0]) ?? 0) + test.ms);
      }
      const perFile = samples.get(platform)!;
      for (const [file, ms] of sums) perFile.set(file, [...perFile.get(file) ?? [], ms]);
    }
  }
  const missing = hostPlatforms.filter(platform => samples.get(platform)!.size === 0);
  if (missing.length > 0) throw new Error(`no CI test times for ${missing.join(', ')}; pass runs where every platform's Host shards passed`);
  const localTests = new Map(local.files.map(entry => [entry.file, entry.tests.reduce((sum, test) => sum + test.ms, 0)]));
  const localWall = new Map(local.files.map(entry => [entry.file, entry.wallMs]));
  const measured = new Map(hostPlatforms.map(platform => [platform, new Map([...samples.get(platform)!].map(([file, values]) => [file, median(values)]))]));
  const ratios = new Map(hostPlatforms.map(platform => {
    let ciTotal = 0;
    let localTotal = 0;
    for (const [file, ms] of measured.get(platform)!) {
      ciTotal += ms;
      localTotal += localTests.get(file) ?? 0;
    }
    return [platform, localTotal > 0 ? ciTotal / localTotal : 1];
  }));
  const current = testFiles();
  const rows = current.map(file => {
    const wall = localWall.get(file) ?? 1000;
    const startup = Math.max(0, wall - (localTests.get(file) ?? 0));
    const cells = hostPlatforms.map(platform => {
      const ratio = ratios.get(platform)!;
      const ms = measured.get(platform)!.get(file);
      return Math.max(1, Math.round(ms === undefined ? wall * ratio : ms + startup * ratio));
    });
    return [file, ...cells].join('\t');
  });
  const header = [
    `# Columns: test file, then its wall time in ms on the ${hostPlatforms.join(', ')} CI runners. Regenerate with apps/host/scripts/regression-durations.ts (see its usage).`,
    `# CI test times: per-file median over client-ci runs ${runs.map(run => `${run.run} (${run.sha.slice(0, 11)})`).join(', ')}; per-file startup measured locally (${local.platform}, Node ${local.node}, ${local.concurrency} files at a time) and scaled per platform.`,
    `# Platform ratios to local: ${hostPlatforms.map(platform => `${platform} ${ratios.get(platform)!.toFixed(2)}`).join(', ')}. CI time attributed: ${hostPlatforms.map(platform => {
      const seen = coverage.get(platform)!;
      return `${platform} ${(100 * seen.matched / seen.total).toFixed(1)}%`;
    }).join(', ')}.`,
    '# New files use a 1000ms estimate.',
  ];
  writeFileSync(out, [...header, ...rows].join('\n') + '\n');
  console.log(header.join('\n'));
}

function shardCounts(spec: string) {
  return spec.split(',').flatMap(token => {
    const [name, value] = token.includes('=') ? token.split('=') : [undefined, token];
    const count = Number(value);
    if (!Number.isInteger(count) || count < 1) throw new Error(`invalid shard count ${token}`);
    return (name === undefined ? hostPlatforms : [platformOf(name)]).map(platform => ({ platform, count }));
  });
}

function plan(tsv: string, spec: string, ciPaths: string[]) {
  const table = readTable(readFileSync(tsv, 'utf8'));
  const startupMutex = readList(readFileSync(startupMutexPath, 'utf8'));
  const files = testFiles();
  const minutes = (ms: number) => `${(ms / 60000).toFixed(1)}m`;
  console.log(`files ${files.length}, without a weight ${files.filter(file => !table.has(file)).length}`);
  for (const { platform, count } of shardCounts(spec)) {
    const weights = column(table, platform);
    const weight = (file: string) => weights.get(file) ?? 1000;
    const stepMs = readShardSteps(readFileSync(stepsPath, 'utf8'), platform);
    const shards = planHostShards(files, weight, count, platform, startupMutex, stepMs);
    const rows = shards.map((shard, index) => {
      const wall = predictedWall(shard.files, weight, platform, serialOn(platform, startupMutex));
      return `  ${index + 1}/${count}\tfiles ${shard.files.length}\tsum ${minutes(shard.ms)}\twall ${minutes(wall)}\twith steps ${minutes(wall + stepMs(index + 1))}`;
    });
    console.log(`${platform}, ${count} shards, ${hostTestWorkers[platform]} test workers\n${rows.join('\n')}`);
  }
  for (const run of ciPaths.map(path => JSON.parse(readFileSync(path, 'utf8')) as CiRun)) {
    const shards = shardsOf(run);
    const jobs = [...run.jobs].sort((a, b) => a.os.localeCompare(b.os) || a.shard - b.shard);
    for (const job of jobs) {
      const platform = platformOf(job.os);
      const weights = column(table, platform);
      const predicted = predictedWall(shards.members(job), file => weights.get(file) ?? 1000, platform, serialOn(platform, shards.startupMutex));
      const actual = job.batchMs.reduce((sum, ms) => sum + ms, 0);
      console.log(`run ${run.run} ${job.os} ${job.shard}/${job.count}: actual ${minutes(actual)}, new table predicts ${minutes(predicted)}`);
    }
  }
}

const [command, ...args] = process.argv.slice(2);
if (command === 'measure') await measure(args[0], Number(args[1] ?? 4), args.slice(2));
else if (command === 'ci') ci(args[0], args[2] ?? 'makecindy/cindy', args[1]);
else if (command === 'build') build(args[0], args[1].split(','), args[2] ?? tablePath);
else if (command === 'plan') plan(args[0] ?? tablePath, args[1] ?? '8', args[2] ? args[2].split(',') : []);
else if (command !== undefined) throw new Error(`unknown command ${command}`);
else console.log([
  'Usage (run from apps/host with tsx, inside pnpm test:isolated for measure):',
  '  measure <local.json> [concurrency] [files] time each Host test file (default all) in its own node --test process',
  '  ci <runId> <ci.json> [repo]              collect top-level TAP times of a client-ci run whose Host test steps all passed,\n'
  + '                                           even if a job hit its time limit afterwards',
  '  build <local.json> <ci.json,...> [out.tsv]  write host-regression-durations.tsv from the per-file median over the runs',
  '  plan [tsv] [counts] [ci.json,...]        simulate each platform\'s shard sums and wall time, optionally against runs;',
  '                                           counts like 8,10 apply to every platform, ubuntu=8,macos=12,windows=14 to one each',
].join('\n'));
