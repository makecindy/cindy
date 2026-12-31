import { realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
const base = pathToFileURL(process.cwd() + '/src/agent/').href;
const now = await import(base + 'retirement-coordinator.ts');
const old = await import(base + 'retirement-coordinator-old.ts');
const root = realpathSync.native(process.argv[2]!);
const threads = (process.argv[3] ?? '1').split(',');
const rounds = Number(process.argv[4] ?? 3);
const purge = process.env.PURGE === '1';
const time = async (name: string, run: () => Promise<{ fingerprint: string }>) => {
  const took: number[] = []; let fingerprint = '';
  for (let i = 0; i < rounds; i++) {
    if (purge) execFileSync('sudo', ['purge']);
    const from = performance.now(); fingerprint = (await run()).fingerprint; took.push(Math.round(performance.now() - from));
  }
  console.log(name.padEnd(12), took.join(' '), fingerprint.slice(0, 12));
  return fingerprint;
};
const expected = await time('old', () => old.scanSharedProfile(root, true));
for (const n of threads) {
  process.env.SCAN_THREADS = n;
  const got = await time('threads=' + n, () => now.scanSharedProfile(root, true));
  if (got !== expected) { console.log('DIFFERENT'); process.exitCode = 1; }
}
