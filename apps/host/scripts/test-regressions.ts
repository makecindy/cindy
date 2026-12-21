import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, globSync, readFileSync } from 'node:fs';
import { basename, sep } from 'node:path';

const [flag, shard, ...runnerFlags] = process.argv.slice(2);
const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(shard ?? '');
const patterns = ['src/**/*.test.mjs', 'src/**/*.test.ts'];
const files = globSync(patterns, { exclude: file => basename(file) === 'node_modules' }).map(file => file.split(sep).join('/')).sort();
const index = Number(match?.[1]);
const count = Number(match?.[2]);
if (flag !== '--test-shard' || !match || index > count || count > files.length) {
  throw new Error('Pass a valid Host test shard, for example 1/2');
}

const tableLines = (name: string) => readFileSync(new URL(name, import.meta.url), 'utf8')
  .split(/\r?\n/).filter(line => line && !line.startsWith('#'));
const durations = new Map(tableLines('./host-regression-durations.tsv').map(line => {
  const [file, ms] = line.split('\t');
  return [file, Number(ms)] as const;
}));
const windows = process.platform === 'win32';
const startupMutex = new Set(windows ? tableLines('./host-windows-startup-mutex-tests.txt') : []);
const byDuration = (file: string) => durations.get(file) ?? 1000;
const shards = Array.from({ length: count }, () => ({ files: [] as string[], ms: 0, mutexMs: 0 }));
const ordered = files.sort((a, b) => byDuration(b) - byDuration(a));
for (const file of [...ordered.filter(file => startupMutex.has(file)), ...ordered.filter(file => !startupMutex.has(file))]) {
  const mutex = startupMutex.has(file);
  const target = shards.reduce((lightest, candidate) =>
    (mutex ? candidate.mutexMs - lightest.mutexMs || candidate.ms - lightest.ms : candidate.ms - lightest.ms) < 0 ? candidate : lightest);
  target.files.push(file);
  target.ms += byDuration(file);
  if (mutex) target.mutexMs += byDuration(file);
}

const selected = shards[index - 1].files;
const windowsIsolatedSuites = new Set([
  'src/archived-input.test.mjs',
  'src/startup-account.test.mjs',
  'src/assembly/agent-termination-executor.test.ts',
  'src/assembly/wave4-worker-lifecycle.test.ts',
]);
const isolate = (file: string) => windows && windowsIsolatedSuites.has(file);
const batches = [
  { files: selected.filter(file => !isolate(file) && !startupMutex.has(file)), flags: [] as string[] },
  { files: selected.filter(file => !isolate(file) && startupMutex.has(file)), flags: ['--test-concurrency=1'] },
  ...selected.filter(isolate).map(file => ({ files: [file], flags: [] as string[] })),
].filter(batch => batch.files.length > 0);
const signals = ['SIGINT', 'SIGTERM'] as const;
const started = performance.now();
const warning = setTimeout(() => {
  const seconds = Math.round((performance.now() - started) / 1000);
  const message = `Host regressions shard ${shard} has run for ${seconds}s. Consider adding a shard.`;
  console.warn('::warning::' + message);
  try {
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n🟨 **${message}**\n`);
  } catch {
    console.warn('::warning::Could not write the Host regressions warning to the job summary.');
  }
}, 12 * 60_000).unref();

for (const batch of batches) {
  const child = spawn(process.execPath, [
    '--import', './src/loaders/test-region.mjs',
    '--import', 'tsx',
    '--import', './src/loaders/register-raw.mjs',
    '--test', ...runnerFlags, ...batch.flags, ...batch.files,
  ], { stdio: 'inherit' });
  let forwarded: NodeJS.Signals | undefined;
  const forward = (signal: NodeJS.Signals) => { forwarded = signal; child.kill(signal); };
  for (const signal of signals) process.on(signal, forward);
  const [code, signal] = await once(child, 'exit') as [number | null, NodeJS.Signals | null];
  for (const watched of signals) process.off(watched, forward);
  const interrupted = signal ?? forwarded;
  if (interrupted) {
    process.kill(process.pid, interrupted);
    break;
  }
  if (code !== 0) process.exitCode = code ?? 1;
}
clearTimeout(warning);
