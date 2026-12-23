import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, existsSync, globSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { SourceMap } from 'node:module';
import { hostPlatformOf, planHostShards, shardFileMarker, windowsLiveTermination } from './host-shard-plan.ts';
import type { HostFileCounts, HostSiteCounts } from './host-test-counts-reporter.ts';

const hostFileCountsMarker = 'Host file counts: ';

const [flag, selector, ...runnerFlags] = process.argv.slice(2);
const patterns = ['src/**/*.test.mjs', 'src/**/*.test.ts'];
const files = globSync(patterns, { exclude: file => basename(file) === 'node_modules' }).map(file => file.split(sep).join('/')).sort();
const tableLines = (name: string) => readFileSync(new URL(name, import.meta.url), 'utf8')
  .split(/\r?\n/).filter(line => line && !line.startsWith('#'));
const platform = hostPlatformOf(process.platform);
const platformColumn = { ubuntu: 1, macos: 2, windows: 3 }[platform];
const windows = platform === 'windows';
const startupMutex = new Set(windows ? tableLines('./host-windows-startup-mutex-tests.txt') : []);

let label: string;
let selected: string[];
if (flag === '--test-shard') {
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
console.log(`::group::Host ${label} runs ${selected.length} files on ${platform}`);
for (const file of selected) console.log(shardFileMarker + file);
console.log('::endgroup::');
const summary = (message: string) => {
  try {
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n${message}\n`);
  } catch {
    console.warn('::warning::Could not write to the job summary.');
  }
};
const bundleMode = process.env.XDT_CI_HOST_TEST_BUNDLE;
const customReporter = runnerFlags.some(arg => arg.startsWith('--test-reporter'));
const countsReporter = (bundleMode === '1' || bundleMode === '0') && !customReporter
  ? new URL('./host-test-counts-reporter.ts', import.meta.url).href : null;
const bundling = bundleMode === '1' && flag === '--test-shard';
const workDir = bundling || countsReporter ? realpathSync(mkdtempSync(join(tmpdir(), 'cindy-host-tests-'))) : null;
const bundleOut = workDir === null ? null : join(workDir, 'bundle');
const cleanUp = () => {
  if (workDir === null) return;
  try {
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5 });
  } catch (error) {
    console.warn(`::warning::Could not remove the Host test work folder ${workDir}: ${error instanceof Error ? error.message : String(error)}`);
  }
};
if (workDir !== null) process.once('exit', cleanUp);
const bundled = new Map<string, string>();
if (bundleMode === '1' && !bundling) {
  console.log(`Targeted Host runs skip bundling; ${selected.length} files run from source.`);
} else if (bundling && bundleOut !== null) {
  const plain = new Set(tableLines('./host-bundle-plain-tests.txt'));
  const candidates = selected.filter(file => !plain.has(file));
  try {
    const { bundleHostTests } = await import('./host-test-bundle.ts');
    const { outputs, ms } = await bundleHostTests(process.cwd(), bundleOut, candidates);
    for (const [file, output] of outputs) bundled.set(file, output);
    console.log(`Bundled ${outputs.size} Host test files in ${ms} ms; ${selected.length - outputs.size} run from source.`);
  } catch (error) {
    const message = `Bundling Host tests failed, so all ${selected.length} files run from source: ${error instanceof Error ? error.message : String(error)}`;
    console.warn('::warning::' + message.split('\n')[0]);
    console.warn(message);
    summary(`🟨 **${message.split('\n')[0]}**`);
  }
}
const isolate = (file: string) => windows && windowsLiveTermination.includes(file);
const batches = [
  { files: selected.filter(file => !isolate(file) && !startupMutex.has(file)), flags: [] as string[] },
  { files: selected.filter(file => !isolate(file) && startupMutex.has(file)), flags: ['--test-concurrency=1'] },
  ...selected.filter(isolate).map(file => ({ files: [file], flags: [] as string[] })),
].filter(batch => batch.files.length > 0);
const signals = ['SIGINT', 'SIGTERM'] as const;
const started = performance.now();
const warning = setTimeout(() => {
  const seconds = Math.round((performance.now() - started) / 1000);
  const message = `Host regressions ${label} has run for ${seconds}s. Consider adding a shard.`;
  console.warn('::warning::' + message);
  summary(`🟨 **${message}**`);
}, 12 * 60_000).unref();

const reporters = (counts: string | null) => countsReporter && counts ? [
  `--test-reporter=${process.stdout.isTTY ? 'spec' : 'tap'}`, '--test-reporter-destination=stdout',
  `--test-reporter=${countsReporter}`, `--test-reporter-destination=${counts}`,
] : [];
const countFiles: string[] = [];
for (const batch of batches) {
  const counts = countsReporter && workDir !== null ? join(workDir, `counts-${countFiles.length}.jsonl`) : null;
  if (counts) countFiles.push(counts);
  const child = spawn(process.execPath, [
    '--import', './src/loaders/test-region.mjs',
    '--import', 'tsx',
    '--import', './src/loaders/register-raw.mjs',
    '--test', ...reporters(counts),
    ...runnerFlags, ...batch.flags, ...batch.files.map(file => bundled.get(file) ?? file),
  ], { stdio: 'inherit' });
  let forwarded: NodeJS.Signals | undefined;
  const forward = (signal: NodeJS.Signals) => { forwarded = signal; child.kill(signal); };
  for (const signal of signals) process.on(signal, forward);
  const [code, signal] = await once(child, 'exit') as [number | null, NodeJS.Signals | null];
  for (const watched of signals) process.off(watched, forward);
  const interrupted = signal ?? forwarded;
  if (interrupted) {
    cleanUp();
    process.kill(process.pid, interrupted);
    break;
  }
  if (code !== 0) process.exitCode = code ?? 1;
}
clearTimeout(warning);

const sourceOf = new Map([...bundled].map(([file, output]) => [output, file]));
const bundleDir = bundleOut === null ? null : bundleOut + sep;
const maps = new Map<string, SourceMap | null>();
const sourceMapOf = (output: string) => {
  if (!maps.has(output)) maps.set(output, existsSync(`${output}.map`) ? new SourceMap(JSON.parse(readFileSync(`${output}.map`, 'utf8'))) : null);
  return maps.get(output);
};
const definedIn = ({ file, line, column }: HostSiteCounts) => {
  if (bundleDir !== null && file.startsWith(bundleDir) && line && column) {
    const original = (sourceMapOf(file)?.findEntry(line - 1, column - 1) as { originalSource?: string } | undefined)?.originalSource;
    if (original) return relative(process.cwd(), resolve(dirname(file), original)).split(sep).join('/');
  }
  return sourceOf.get(file) ?? relative(process.cwd(), file).split(sep).join('/');
};
const perFile = new Map<string, HostFileCounts>();
const add = (file: string, entry: HostFileCounts) => {
  const total = perFile.get(file) ?? { tests: 0, pass: 0, fail: 0, skip: 0, todo: 0 };
  for (const key of ['tests', 'pass', 'fail', 'skip', 'todo'] as const) total[key] += entry[key];
  perFile.set(file, total);
};
if (countsReporter) {
  for (const counts of countFiles.filter(file => existsSync(file))) {
    for (const line of readFileSync(counts, 'utf8').split('\n').filter(Boolean)) {
      const site = JSON.parse(line) as HostSiteCounts;
      const file = definedIn(site);
      add(selected.includes(file) ? file : '(other)', site);
    }
  }
  console.log('::group::Host per-file test counts (file, mode, tests, pass, fail, skip, todo); (other) sums tests registered outside the entry files');
  for (const file of [...selected, '(other)']) {
    const entry = perFile.get(file) ?? { tests: 0, pass: 0, fail: 0, skip: 0, todo: 0 };
    const mode = file === '(other)' ? '-' : bundled.has(file) ? 'bundled' : 'source';
    console.log(`${hostFileCountsMarker}${[file, mode, entry.tests, entry.pass, entry.fail, entry.skip, entry.todo].join('\t')}`);
  }
  console.log('::endgroup::');
}
