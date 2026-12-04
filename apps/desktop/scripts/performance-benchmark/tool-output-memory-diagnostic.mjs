/* global URL, process, console */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildPage, root } from '../ui-page/build.mjs';
import { origin, pageResponse, writeBundle } from '../ui-page/run.mjs';
import definition from '../fixtures/tool-output-memory/ui-page.mjs';
import { collectStartupSourceFingerprint } from './full-desktop-startup-source.mjs';
import { runSample } from './tool-output-memory.mjs';
import { summarizeH5DiagnosticRun, summarizeH5DiagnosticRuns } from './tool-output-memory-diagnostic-metrics.mjs';

const require = createRequire(import.meta.url);
const fixture = fileURLToPath(new URL('../fixtures/tool-output-memory/ui-page.mjs', import.meta.url));

export function parseH5DiagnosticOptions(args) {
  const raw = {};
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    const value = args[index + 1];
    if (!['--out', '--hardware-id', '--runs'].includes(key)
      || !value || value.startsWith('--') || key in raw) throw new Error('Invalid H5 diagnostic options');
    raw[key] = value;
  }
  const runs = Number(raw['--runs'] ?? 3);
  if (!raw['--out'] || !/^[A-Za-z0-9_-]{1,64}$/.test(raw['--hardware-id'] ?? '')
    || !Number.isInteger(runs) || runs < 1 || runs > 3)
    throw new Error('Expected new --out, anonymous --hardware-id and runs 1–3');
  return { out: path.resolve(raw['--out']), hardwareId: raw['--hardware-id'], runs };
}

export async function main(args = process.argv.slice(2)) {
  const options = parseH5DiagnosticOptions(args);
  if (process.platform !== 'win32') throw new Error('H5 diagnostic offscreen fixture requires Windows');
  await mkdir(options.out);
  const index = { schemaVersion: 1, scope: 'h5-4mib-gc-diagnostic', status: 'running', samples: [] };
  const saveIndex = () => writeFile(path.join(options.out, 'index.json'), JSON.stringify(index, null, 2));
  await saveIndex();
  const tempRoot = path.resolve(os.tmpdir());
  let scratch;
  try {
    scratch = await mkdtemp(path.join(tempRoot, 'cindy-h5-diagnostic-'));
    const sourcePreBuild = await collectStartupSourceFingerprint(root);
    const bundleDir = path.join(scratch, 'bundle');
    const bundle = await buildPage({ ...definition, dir: path.dirname(fixture), file: fixture });
    await writeBundle(bundleDir, bundle);
    const context = {
      page: definition.name, case: 'h5-gc', data: {}, theme: 'light', locale: 'en',
      platform: process.platform, viewport: definition.viewport,
    };
    await writeFile(path.join(bundleDir, 'h5.html'), pageResponse(origin + '/', bundle, context).body);
    const sourceBefore = await collectStartupSourceFingerprint(root);
    await writeFile(path.join(options.out, 'source-prebuild.json'), JSON.stringify(sourcePreBuild, null, 2), { flag: 'wx' });
    await writeFile(path.join(options.out, 'source-before.json'), JSON.stringify(sourceBefore, null, 2), { flag: 'wx' });
    if (sourcePreBuild.digest !== sourceBefore.digest) throw new Error('source-changed-during-build');
    const fingerprint = createHash('sha256').update(bundle.sourceDigest);
    for (const url of [import.meta.url, new URL('./tool-output-memory.mjs', import.meta.url),
      new URL('./tool-output-memory-electron.cjs', import.meta.url),
      new URL('./tool-output-memory-preload.cjs', import.meta.url),
      new URL('./tool-output-memory-child.cjs', import.meta.url)])
      fingerprint.update(await readFile(new URL(url)));
    const reports = [];
    for (let run = 1; run <= options.runs; run++) {
      // Alternate mode order to limit one-direction OS cache and allocator drift.
      const modes = run % 2
        ? ['expanded', 'collapsed', 'discarded']
        : ['discarded', 'collapsed', 'expanded'];
      for (const cardMode of modes) {
        const name = `h5-4194304-${cardMode}-${run}`;
        const report = await runSample(bundleDir, path.join(scratch, name), 4_194_304, {
          cardMode, recoveryMs: 30_000, gcAtMs: 5_000,
        });
        await mkdir(path.join(options.out, name));
        await writeFile(path.join(options.out, name, 'report.json'), JSON.stringify(report, null, 2), { flag: 'wx' });
        const result = summarizeH5DiagnosticRun(report);
        index.samples.push({ path: name, eligible: result.eligible, reasons: result.reasons });
        await saveIndex();
        if (!result.eligible) throw new Error(`H5 diagnostic sample ineligible: ${name}`);
        reports.push(report);
        console.log(`H5_DIAGNOSTIC_SAMPLE=${name}`);
      }
    }
    const sourceAfter = await collectStartupSourceFingerprint(root);
    await writeFile(path.join(options.out, 'source-after.json'), JSON.stringify(sourceAfter, null, 2), { flag: 'wx' });
    if (sourceBefore.digest !== sourceAfter.digest) throw new Error('source-changed-during-run');
    const summary = {
      ...summarizeH5DiagnosticRuns(reports),
      conditions: {
        revision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
        sourceFingerprint: sourceBefore.digest, fixtureDigest: fingerprint.digest('hex'),
        hardwareId: options.hardwareId, platform: process.platform, arch: process.arch,
        electronVersion: require('electron/package.json').version,
        viewport: definition.viewport, bytes: 4_194_304, samplingMs: 100,
        baselineMs: 1_000, loadedMs: 1_500, recoveryMs: 30_000, gcAtMs: 5_000,
        gc: 'renderer-cdp-heap-profiler-and-tool-node-explicit',
        osCache: 'uncontrolled', window: 'hidden-offscreen',
      },
    };
    await writeFile(path.join(options.out, 'summary.json'), JSON.stringify(summary, null, 2), { flag: 'wx' });
    index.status = 'passed';
    await saveIndex();
    return summary;
  } catch (error) {
    index.status = 'failed';
    await saveIndex();
    throw error;
  } finally {
    if (scratch && path.resolve(scratch).startsWith(tempRoot + path.sep))
      await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().then(() => console.log('H5_DIAGNOSTIC_STATUS=passed')).catch((error) => {
    console.error(`H5_DIAGNOSTIC_STATUS=failed ${error.message}`);
    process.exitCode = 1;
  });
}
