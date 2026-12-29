import { execFileSync } from 'node:child_process';
import { globSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type HostPlatform, hostPlatforms, hostTestWorkers, planHostShards, predictedWall, readFileTimes, serialOn, shardFileMarker, shardFileTimeMarker } from './host-shard-plan.ts';
import { hostShardSteps } from './host-shard-steps.ts';

type CiJob = { os: string; shard: number; count: number; batchMs: number[]; files?: string[]; fileMs?: Record<string, number> };
type CiRun = { run: string; sha: string; jobs: CiJob[] };
type Table = Map<string, Record<HostPlatform, number>>;

const here = fileURLToPath(new URL('.', import.meta.url));
const host = join(here, '..');
const tablePath = join(here, 'host-regression-durations.tsv');
const startupMutexName = 'host-windows-startup-mutex-tests.txt';
const startupMutexPath = join(here, startupMutexName);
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

const weightOf = (measured: ReadonlyMap<string, number>) => (file: string) => measured.get(file) ?? 1000;

function stepMsOn(platform: HostPlatform, shard: number) {
  return hostShardSteps.reduce((sum, step) => sum + (step.shard === shard ? step.ms[platform] ?? 0 : 0), 0);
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

function parseLog(log: string) {
  const batchMs: number[] = [];
  const files: string[] = [];
  const timed: string[] = [];
  for (const raw of log.split(/\r?\n/)) {
    const line = raw.replace(/^﻿?\d{4}-\d\d-\d\dT[\d:.]+Z /, '');
    const total = /^# duration_ms ([\d.]+)$/.exec(line);
    if (line.startsWith(shardFileMarker)) files.push(line.slice(shardFileMarker.length));
    else if (line.startsWith(shardFileTimeMarker)) timed.push(line.slice(shardFileTimeMarker.length));
    else if (total) batchMs.push(Number(total[1]));
  }
  const fileMs = readFileTimes(timed);
  return { batchMs, ...(files.length > 0 ? { files } : {}), ...(fileMs.size > 0 ? { fileMs: Object.fromEntries(fileMs) } : {}) };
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
    const parsed = parseLog(gh(['api', ...rawLogs, `repos/${repo}/actions/jobs/${id}/logs`]).replace(/\x1b\[[0-9;]*m/g, ''));
    result.jobs.push({ os: match[1], shard: Number(match[2]), count: Number(match[3]), ...parsed });
  }
  if (result.jobs.length === 0) throw new Error(`run ${runId} has no Host regression jobs`);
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

function build(ciPaths: string[], out: string) {
  const runs = ciPaths.map(path => JSON.parse(readFileSync(path, 'utf8')) as CiRun);
  const current = testFiles();
  const samples = new Map(hostPlatforms.map(platform => [platform, new Map<string, number[]>()]));
  for (const job of runs.flatMap(run => run.jobs)) {
    const perFile = samples.get(platformOf(job.os))!;
    for (const [file, ms] of Object.entries(job.fileMs ?? {})) {
      if (current.includes(file) && Number.isSafeInteger(ms)) perFile.set(file, [...perFile.get(file) ?? [], ms]);
    }
  }
  const without = hostPlatforms.filter(platform => samples.get(platform)!.size === 0);
  if (without.length > 0) throw new Error(`no "${shardFileTimeMarker.trim()}" lines of current test files for ${without.join(', ')}; pass runs that log them on every platform`);
  const measured = new Map(hostPlatforms.map(platform => [platform, new Map([...samples.get(platform)!].map(([file, values]) => [file, median(values)]))]));
  const timed = current.filter(file => hostPlatforms.some(platform => measured.get(platform)!.has(file)));
  const rows = timed.map(file => [file, ...hostPlatforms.map(platform => Math.max(1, Math.round(weightOf(measured.get(platform)!)(file))))].join('\t'));
  const header = [
    `# Columns: test file, then its wall time in ms, process startup included, on the ${hostPlatforms.join(', ')} CI runners. Regenerate with apps/host/scripts/regression-durations.ts (see its usage).`,
    `# Per-file median of the "${shardFileTimeMarker.trim()}" log lines in client-ci runs ${runs.map(run => `${run.run} (${run.sha.slice(0, 11)})`).join(', ')}.`,
    '# Files without a time, such as new ones, count as 1000 ms.',
  ];
  writeFileSync(out, [...header, ...rows].join('\n') + '\n');
  console.log(header.join('\n'));
  for (const platform of hostPlatforms) {
    const absent = current.filter(file => !measured.get(platform)!.has(file));
    console.log(`${platform}: ${current.length - absent.length}/${current.length} files timed${absent.length > 0 ? `; without a time: ${absent.join(', ')}` : ''}`);
  }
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
    const weight = weightOf(column(table, platform));
    const shards = planHostShards(files, weight, count, platform, startupMutex);
    const rows = shards.map((shard, index) => `  ${index + 1}/${count}\tfiles ${shard.files.length}\tsum ${minutes(shard.ms)}\t` +
      `wall ${minutes(predictedWall(shard.files, weight, platform, serialOn(platform, startupMutex)) + stepMsOn(platform, index + 1))}`);
    console.log(`${platform}, ${count} shards, ${hostTestWorkers[platform]} test workers\n${rows.join('\n')}`);
  }
  for (const run of ciPaths.map(path => JSON.parse(readFileSync(path, 'utf8')) as CiRun)) {
    const shards = shardsOf(run);
    const jobs = [...run.jobs].sort((a, b) => a.os.localeCompare(b.os) || a.shard - b.shard);
    for (const job of jobs) {
      const platform = platformOf(job.os);
      const predicted = predictedWall(shards.members(job), weightOf(column(table, platform)), platform, serialOn(platform, shards.startupMutex));
      const actual = job.batchMs.reduce((sum, ms) => sum + ms, 0);
      console.log(`run ${run.run} ${job.os} ${job.shard}/${job.count}: actual ${minutes(actual)}, new table predicts ${minutes(predicted)}`);
    }
  }
}

const [command, ...args] = process.argv.slice(2);
if (command === 'ci') ci(args[0], args[2] ?? 'makecindy/cindy', args[1]);
else if (command === 'build') build(args[0].split(','), args[1] ?? tablePath);
else if (command === 'plan') plan(args[0] ?? tablePath, args[1] ?? '8', args[2] ? args[2].split(',') : []);
else if (command !== undefined) throw new Error(`unknown command ${command}`);
else console.log([
  'Usage (run from apps/host with tsx):',
  '  ci <runId> <ci.json> [repo]              collect the file and batch times of a fully green client-ci run',
  '  build <ci.json,...> [out.tsv]            write host-regression-durations.tsv from the per-file median over the runs',
  '  plan [tsv] [counts] [ci.json,...]        simulate each platform\'s shard sums and wall time, optionally against runs;',
  '                                           counts like 8,10 apply to every platform, ubuntu=8,macos=12,windows=16 to one each',
].join('\n'));
