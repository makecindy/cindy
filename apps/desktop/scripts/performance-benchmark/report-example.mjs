// Reuse existing recordings. The argument is the parent containing cindy-otel and cindy-performance-benchmark.
import { join, resolve, relative } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { main } from './unified-report.mjs';
import { readBoundedJson } from './analyze.mjs';
const [root, out] = process.argv.slice(2);
if (!root || !out) throw Error('Usage: node report-example.mjs EVIDENCE_ROOT NEW_OUTPUT_DIRECTORY');
const bench = join(root, 'cindy-performance-benchmark'),
  sources = [];
for (const rows of [1000, 1800]) {
  const dir = join(bench, 'abg-f2-' + rows + '-r2-20261123');
  const index = join(dir, 'index.json'),
    { value } = await readBoundedJson(index);
  for (const a of value.attempts.filter((a) => /^run\d+$/.test(a.name))) {
    for (const [suffix, expected] of [
      ['report', a.rawSha256],
      ['otel', a.otelSha256],
    ]) {
      const raw = await readBoundedJson(join(dir, a.name + '-' + suffix + '.json'));
      if (raw.sha256 !== expected) throw Error('F2 source hash mismatch');
    }
  }
  sources.push(index);
  for (const batch of ['a', 'b', 'c'])
    sources.push(
      join(bench, 'storage-history-f2-' + rows + '-final-20261123-' + batch, 'report.json'),
    );
}
sources.push(join(root, 'cindy-otel', 'reply-stream-three-pairs-final-20261123.json'));
for (const n of [1, 2, 3]) {
  for (const engine of ['codex', 'claude'])
    sources.push(
      join(
        bench,
        's4-s5-central-20261123-a',
        'S4',
        'growth-' + engine + '-run-' + n,
        'report.json',
      ),
    );
  sources.push(
    join(bench, 'f4-pi-growth-50-formal-20261123', 'run-' + n, 'report.json'),
    join(bench, 'all-headless-20261117', 'long-scroll-' + n, 'summary.json'),
  );
}
sources.push(
  ...[
    's2-live-accept-cn-01.json',
    'b1-b3-task-cohort-history-02.json',
    'markdown-render-g3-20261123-1421-shell/index.json',
    'abg-f2-1800-r2-20261123/run1-report.json',
    'abg-f2-1800-r2-20261123/run1-otel.json',
    'resource-soak-30m-main-pid-formal-20261123-b/report.json',
  ].map((f) => join(bench, f)),
);
sources.push(
  join(bench, 'cde-e23-formal-20261123', 'report.json'),
  join(bench, 'p6-mcp-30ms-4calls-formal-20261123', 'summary.json'),
);
for (const n of [1, 2, 3]) {
  sources.push(
    join(bench, 'storage-write-f1-f4-final-20261123', 'run-' + n, 'report.json'),
    join(bench, 'full-desktop-fresh-p1p4-f' + n + '-20261123', 'report.json'),
  );
  for (const bytes of [0, 65536, 1048576, 4194304])
    sources.push(join(bench, 'cde-d3-formal-20261123', n + '-' + bytes, 'sample.json'));
  for (const size of [10000, 100000, 500000])
    sources.push(join(bench, 'cde-c4-formal-20261123', n + '-' + size, 'sample.json'));
}
sources.push(
  join(root, 'cindy-otel', 'i3-ssh-fault-injection-20261123.json'),
  join(bench, 'b4-direct-stages-history-02.json'),
);
for (const engine of ['pi', 'claude', 'codex']) {
  sources.push(
    join(
      bench,
      'a4-provider-source-v1',
      'smoke-03.' + (engine === 'claude' ? 'claude-code' : engine) + '.json',
    ),
  );
  sources.push(join(bench, 'engine-resources-' + engine + '-smoke-20261123-a', 'report.json'));
}
for (const n of [1, 2, 3]) {
  for (const engine of ['pi', 'codex'])
    sources.push(
      join(bench, 'f3-' + engine + '-clone-1000x512-formal-20261123', 'run-' + n, 'report.json'),
    );
  for (const bytes of [0, 65536, 1048576, 4194304])
    sources.push(join(bench, 'cde-d5-formal-20261123', n + '-' + bytes, 'sample.json'));
  sources.push(
    join(bench, 'composer-input-g4-formal-20261123', 'sample' + n, 'report.json'),
    join(bench, 'companion-idle-h1-final-20261123', 'idle-' + n, 'report.json'),
    join(bench, 'tool-output-h5-formal-20261123-1410', 'h5-1048576-' + n, 'report.json'),
    join(bench, 'h6-logical-bytes-formal-20261123-' + ['a', 'b', 'c'][n - 1], 'report.json'),
  );
}
sources.push(
  process.env.CINDY_PERF_LINUX_REPORT || join(bench, 'resource-platform-linux-smoke-20261124-b', 'report.json'),
  join(bench, 'resource-platform-windows-smoke-20261124-b', 'report.json'),
);
// Six report IDs match the retained win32/x64 recordings. The Codex attribution comes from response-stream-benchmark.md.
const metadata = new Map([
  [
    'c275fc282a92155cbc2752eee5799404e33d3d0e3141f0b7135e3c85dba3e1a0',
    { engine: 'codex', platform: 'win32', arch: 'x64' },
  ],
]);
const report = await main(
  [...sources.flatMap((file) => ['--baseline', resolve(file)]), '--out', out],
  metadata,
);
// Only this fixed recipe publishes portable relative locators. Arbitrary CLI paths may contain private names.
const locations = Object.fromEntries(
  report.inputs.map((input, i) => [input.sha256, relative(root, sources[i]).split('\\').join('/')]),
);
await writeFile(join(out, 'source-locations.json'), JSON.stringify(locations, null, 2) + '\n', {
  flag: 'wx',
});
