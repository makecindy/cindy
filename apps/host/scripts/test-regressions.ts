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
// Stable path order breaks equal-weight ties. Each next file goes to the lightest shard.
const shards = Array.from({ length: count }, () => ({ files: [] as string[], ms: 0 }));
for (const file of files.sort((a, b) => byDuration(b) - byDuration(a))) {
  const target = shards.reduce((lightest, candidate) => candidate.ms < lightest.ms ? candidate : lightest);
  target.files.push(file);
  target.ms += byDuration(file);
}

const started = performance.now();
const child = spawn(process.execPath, [
  '--import', './src/loaders/test-region.mjs',
  '--import', 'tsx',
  '--import', './src/loaders/register-raw.mjs',
  '--test', ...runnerFlags, ...shards[index - 1].files,
], { stdio: 'inherit' });
const signals = ['SIGINT', 'SIGTERM'] as const;
const forward = (signal: NodeJS.Signals) => { child.kill(signal); };
for (const signal of signals) process.on(signal, forward);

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

const [code, signal] = await once(child, 'exit') as [number | null, NodeJS.Signals | null];
clearTimeout(warning);
for (const watched of signals) process.off(watched, forward);
if (signal) process.kill(process.pid, signal);
else process.exitCode = code ?? 1;
