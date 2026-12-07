// Refresh with the CI Node major version and isolated test environment from apps/host.
// node --import ./src/loaders/test-region.mjs --import tsx --import ./src/loaders/register-raw.mjs --test --test-concurrency=6 --test-reporter=./scripts/test-file-timings.ts --test-reporter-destination=host-times.tsv "src/**/*.test.mjs" "src/**/*.test.ts"
// On a passing run, sort by path (LC_ALL=C sort), replace the data rows in
// host-regression-durations.tsv and update its source header. Check the shard
// inventory contract, compare summed weights and check the next CI wall times.
import { relative, sep } from 'node:path';

type Event = { type: string; data: { file?: string; name?: string; nesting?: number; details?: { duration_ms: number } } };
export default async function* report(events: AsyncIterable<Event>) {
  for await (const { type, data } of events) {
    if (type !== 'test:complete' || !data.file || data.nesting !== 0) continue;
    const file = relative(process.cwd(), data.file).split(sep).join('/');
    const ms = Math.round(data.details?.duration_ms ?? 0);
    if (file === data.name?.replaceAll('\\', '/') && ms >= 1000) yield `${file}\t${ms}\n`;
  }
}
