// Run from the checkout, with an unused output directory and installed Chromium executable.
import path from 'node:path';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
const [outArg, browser, extra] = process.argv.slice(2);
if (!outArg || !browser || extra)
  throw Error('Usage: node capture-a2.mjs <new-output-dir> <chromium-executable|--prepare-only>');
const output = path.resolve(outArg);
const root = path.resolve(process.env.CINDY_REPO_ROOT ?? process.cwd()),
  probe = path.resolve(root, 'apps/desktop/scripts/performance-benchmark/plugin-load.ts');
const require = createRequire(probe);
const hash = (b) => createHash('sha256').update(b).digest('hex');
const original = await readFile(probe);
if (
  hash(original.toString('utf8').replaceAll('\r\n', '\n')) !==
  'c68f42f06ee1950c08f59b35671295491fb5494389407ab64ecd5c75e219de2f'
)
  throw Error('review fixture revision first');
await mkdir(output);
let code = original
  .toString()
  .replaceAll('\r\n', '\n')
  .replace(
    /from '(\.[^']+)'/g,
    (_, p) => 'from ' + JSON.stringify(path.resolve(path.dirname(probe), p).replaceAll('\\', '/')),
  );
code = code.replace(
  "from 'playwright-core'",
  'from ' + JSON.stringify(require.resolve('playwright-core').replaceAll('\\', '/')),
);
code = code.replace(
  'const ghosts = await manager.listAsync();',
  'const discoveryStartMs = performance.now();\n    const ghosts = await manager.listAsync();',
);
code = code.replace(
  '      if (running) {',
  '      const callableObservedMs = browserPhases?.fixtureCallable ? performance.now() : null;\n      if (running) {',
);
code = code.replace(
  '        browserContextAndPageMs,\n',
  '        browserContextAndPageMs,\n        discoveryStartMs, callableObservedMs, discoveryToCallableMs: callableObservedMs === null ? null : callableObservedMs-discoveryStartMs,\n',
);
const entry = path.resolve(output, 'instrumented.ts');
await writeFile(entry, code, { flag: 'wx' });
if (browser === '--prepare-only') process.exit(0);
const dest = path.resolve(output, 'recording');
execFileSync(process.execPath, [require.resolve('tsx/cli'), entry, 'smoke', browser, dest], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, LOG_LEVEL: 'fatal' },
});
const sample = JSON.parse(await readFile(path.join(dest, 'smoke.json')));
const index = JSON.parse(await readFile(path.join(dest, 'index.json')));
const [r] = sample.rows;
if (
  index.status !== 'passed' ||
  index.before !== index.after ||
  sample.dropped ||
  sample.incomplete ||
  r.scenario !== 'success' ||
  r.creates !== 1 ||
  r.fixtureCallable !== true ||
  r.entryResponses !== 1 ||
  r.pageErrors !== 0 ||
  !Number.isFinite(r.discoveryToCallableMs)
)
  throw Error('invalid closure');
await writeFile(
  path.resolve(output, 'ready.json'),
  JSON.stringify(
    {
      schema: 'abg-discovery-callable-v1',
      clock: 'driver-performance.now-ms',
      scope: 'isolated-plugin-headless-first-discovered-fixture',
      source: index,
      probeSha256: hash(code),
      sampleSha256: hash(await readFile(path.join(dest, 'smoke.json'))),
      observed: r,
    },
    null,
    2,
  ),
  { flag: 'wx' },
);
