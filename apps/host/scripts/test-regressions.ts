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

const durations = new Map(readFileSync(new URL('./host-regression-durations.tsv', import.meta.url), 'utf8')
  .split(/\r?\n/).filter(line => line && !line.startsWith('#')).map(line => {
    const [file, ms] = line.split('\t');
    return [file, Number(ms)] as const;
  }));
const byDuration = (file: string) => durations.get(file) ?? 1000;
const shards = Array.from({ length: count }, () => ({ files: [] as string[], ms: 0 }));
for (const file of files.sort((a, b) => byDuration(b) - byDuration(a))) {
  const target = shards.reduce((lightest, candidate) => candidate.ms < lightest.ms ? candidate : lightest);
  target.files.push(file);
  target.ms += byDuration(file);
}

const selected = shards[index - 1].files;
const windowsIsolatedSuites = new Set([
  'src/archived-input.test.mjs',
  'src/assembly/agent-termination-executor.test.ts',
  'src/assembly/wave4-worker-lifecycle.test.ts',
]);
const isolate = (file: string) => process.platform === 'win32' && windowsIsolatedSuites.has(file);
const batches = [
  selected.filter(file => !isolate(file)),
  ...selected.filter(isolate).map(file => [file]),
].filter(batch => batch.length > 0);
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
    '--test', ...runnerFlags, ...batch,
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
