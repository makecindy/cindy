import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, globSync, readFileSync } from 'node:fs';
import { basename, join, sep } from 'node:path';
import { withHostTestBudget } from '../../../scripts/shared/node-test-budget.mjs';
import { hostPlatformOf, planHostShards, readFileTimes, shardFileMarker, shardFileTimeMarker, windowsLiveTermination } from './host-shard-plan.ts';

const [flag, selector] = process.argv.slice(2);
const all = flag === '--all';
const runnerFlags = process.argv.slice(all ? 3 : 4);
if (runnerFlags[0] === '--') runnerFlags.shift();
const patterns = ['src/**/*.test.mjs', 'src/**/*.test.ts'];
const files = all ? [] : globSync(patterns, { exclude: file => basename(file) === 'node_modules' }).map(file => file.split(sep).join('/')).sort();
const tableLines = (name: string) => readFileSync(new URL(name, import.meta.url), 'utf8')
  .split(/\r?\n/).filter(line => line && !line.startsWith('#'));
const platform = hostPlatformOf(process.platform);
const platformColumn = { ubuntu: 1, macos: 2, windows: 3 }[platform];
const windows = platform === 'windows';
const startupMutex = new Set(windows ? tableLines('./host-windows-startup-mutex-tests.txt') : []);

let label: string;
let selected: string[];
if (all) {
  selected = patterns;
  label = 'all';
} else if (flag === '--test-shard') {
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(selector ?? '');
  const index = Number(match?.[1]);
  const count = Number(match?.[2]);
  if (!match || index > count || count > files.length) {
    throw new Error('Pass a valid Host test shard, for example 1/2');
  }
  const durations = new Map(tableLines('./host-regression-durations.tsv').map(line => {
    const cells = line.split('\t');
    return [cells[0], Number(cells[platformColumn] ?? cells[1])] as const;
  }));
  selected = planHostShards(files, file => durations.get(file) ?? 1000, count, platform, startupMutex)[index - 1].files;
  label = `shard ${selector}`;
} else if (flag === '--test-files-env' && selector) {
  const raw = process.env[selector];
  if (!raw?.trim()) throw new Error(`Missing Host test file list in ${selector}`);
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every(item => typeof item === 'string' && item.trim())) {
    throw new Error(`${selector} must be a non-empty JSON string array`);
  }
  const known = new Set(files);
  const normalized = parsed.map(item => item.replaceAll('\\', '/').replace(/^apps\/host\//, ''));
  for (const file of normalized) {
    if (!known.has(file)) throw new Error(`Unknown Host regression test file: ${file}`);
  }
  selected = [...new Set(normalized)].sort();
  label = 'targeted';
} else {
  throw new Error('Pass --test-shard <index>/<count> or --test-files-env <envName>');
}
if (!all) {
  console.log(`::group::Host ${label} runs ${selected.length} files on ${platform}`);
  for (const file of selected) console.log(shardFileMarker + file);
  console.log('::endgroup::');
}
const isolate = (file: string) => windows && windowsLiveTermination.includes(file);
const batches = [
  { files: selected.filter(file => !isolate(file) && !startupMutex.has(file)), flags: [] as string[] },
  { files: selected.filter(file => !isolate(file) && startupMutex.has(file)), flags: ['--test-concurrency=1'] },
  ...selected.filter(isolate).map(file => ({ files: [file], flags: [] as string[] })),
].filter(batch => batch.files.length > 0);
const signals = ['SIGINT', 'SIGTERM'] as const;
const started = performance.now();
const warning = all ? undefined : setTimeout(() => {
  const seconds = Math.round((performance.now() - started) / 1000);
  const message = `Host regressions ${label} has run for ${seconds}s. Consider adding a shard.`;
  console.warn('::warning::' + message);
  try {
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n🟨 **${message}**\n`);
  } catch {
    console.warn('::warning::Could not write the Host regressions warning to the job summary.');
  }
}, 12 * 60_000).unref();

const times = process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_TEMP && join(process.env.RUNNER_TEMP, `host-shard-times-${process.pid}.tsv`);

async function runTests([node, ...args]: string[]) {
  const child = spawn(node, args, { stdio: 'inherit', env: times ? { ...process.env, CINDY_HOST_TEST_TIMES: times } : process.env });
  let forwarded: NodeJS.Signals | undefined;
  const forward = (signal: NodeJS.Signals) => { forwarded = signal; child.kill(signal); };
  for (const signal of signals) process.on(signal, forward);
  try {
    const [code, signal] = await once(child, 'exit') as [number | null, NodeJS.Signals | null];
    if (code !== 0) process.exitCode = code ?? 1;
    return signal ?? forwarded;
  } finally {
    for (const watched of signals) process.off(watched, forward);
  }
}

for (const batch of batches) {
  const interrupted = await withHostTestBudget([
    process.execPath,
    '--import', './src/loaders/test-region.mjs',
    '--import', 'tsx',
    '--import', './src/loaders/register-raw.mjs',
    '--test', ...runnerFlags, ...batch.flags, ...batch.files,
  ], process.env, runTests);
  if (interrupted) {
    process.kill(process.pid, interrupted);
    break;
  }
}
clearTimeout(warning);
if (times) {
  try {
    const measured = readFileTimes(readFileSync(times, 'utf8').split('\n'));
    console.log(`::group::Host ${label} file times`);
    for (const file of selected) if (measured.has(file)) console.log(`${shardFileTimeMarker}${file}\t${measured.get(file)}`);
    console.log('::endgroup::');
  } catch {
    console.warn('::warning::Could not read the Host test file times.');
  }
}
