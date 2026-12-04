/* global URL, process, document, window, console */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { _electron } from 'playwright-core';
import { buildPage, root } from '../ui-page/build.mjs';
import { origin, pageResponse, writeBundle } from '../ui-page/run.mjs';
import definition from '../fixtures/tool-output-memory/ui-page.mjs';
import { collectStartupSourceFingerprint } from './full-desktop-startup-source.mjs';
import { H5_SCOPE, H5_SIZES, summarizeToolOutputRun, summarizeToolOutputRuns } from './tool-output-memory-metrics.mjs';

const require = createRequire(import.meta.url);
const fixture = fileURLToPath(new URL('../fixtures/tool-output-memory/ui-page.mjs', import.meta.url));
const electronEntry = fileURLToPath(new URL('./tool-output-memory-electron.cjs', import.meta.url));
const files = [
  import.meta.url, new URL('./tool-output-memory-metrics.mjs', import.meta.url),
  new URL('./tool-output-memory-electron.cjs', import.meta.url),
  new URL('./tool-output-memory-preload.cjs', import.meta.url),
  new URL('./tool-output-memory-child.cjs', import.meta.url),
];

export function parseToolOutputOptions(args) {
  const raw = {};
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    const value = args[index + 1];
    if (!['--out', '--hardware-id', '--runs', '--sizes'].includes(key)
      || !value || value.startsWith('--') || key in raw)
      throw new Error('Invalid H5 options');
    raw[key] = value;
  }
  const runs = Number(raw['--runs'] ?? 3);
  const sizes = (raw['--sizes'] ?? H5_SIZES.join(',')).split(',').map(Number);
  if (!raw['--out'] || !/^[A-Za-z0-9_-]{1,64}$/.test(raw['--hardware-id'] ?? '')
    || !Number.isInteger(runs) || runs < 1 || runs > 3
    || !sizes.length || new Set(sizes).size !== sizes.length
    || sizes.some((bytes) => !H5_SIZES.includes(bytes)))
    throw new Error('Expected new --out, anonymous --hardware-id, runs 1–3 and fixed byte sizes');
  return { out: path.resolve(raw['--out']), hardwareId: raw['--hardware-id'], runs, sizes };
}

async function launch(bundleDir, scratch) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR|DISPLAY|WAYLAND_DISPLAY|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS|LANG|LC_ALL)$/i.test(key)));
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const existing = new Map(signals.map((name) => [name, process.listeners(name)]));
  try {
    return await _electron.launch({
      executablePath: require('electron'),
      args: [electronEntry, '--disable-background-networking', '--disable-component-update'],
      timeout: 30_000,
      env: {
        ...env,
        CINDY_UI_PROFILE: path.join(scratch, 'profile'),
        CINDY_UI_BUNDLE_DIR: bundleDir,
        CINDY_UI_EVIDENCE_DIR: scratch,
        CINDY_UI_WIDTH: String(definition.viewport.width),
        CINDY_UI_HEIGHT: String(definition.viewport.height),
        CINDY_UI_PREVIEW: '0',
        CINDY_H5_NODE_EXE: process.execPath,
      },
    });
  } finally {
    for (const name of signals)
      for (const listener of process.listeners(name))
        if (!existing.get(name).includes(listener)) process.off(name, listener);
  }
}

export async function runSample(bundleDir, scratch, bytes, config = {}) {
  const cardMode = config.cardMode ?? 'expanded';
  const recoveryMs = config.recoveryMs ?? 5_000;
  const gcAtMs = config.gcAtMs ?? null;
  if (!['expanded', 'collapsed', 'discarded'].includes(cardMode) || !Number.isInteger(recoveryMs)
    || recoveryMs < 5_000 || recoveryMs > 30_000
    || (gcAtMs !== null && (!Number.isInteger(gcAtMs) || gcAtMs < 3_000
      || gcAtMs + 1_000 >= recoveryMs)))
    throw new Error('Invalid H5 diagnostic configuration');
  const report = {
    schemaVersion: 1, scope: H5_SCOPE, bytes, cardMode, recoveryMs, outcome: 'host-error',
    failedPhase: null,
    pageErrors: 0, externalRequests: 0, renderedBytes: null, acknowledgedBytes: null,
    retainedBytes: null, clearedBytes: null,
    hidden: false, offscreen: false, childAlive: false, phases: {}, samples: [], heap: null,
  };
  let app;
  let cdp;
  let phase = 'launch';
  try {
    app = await launch(bundleDir, scratch);
    phase = 'navigation';
    const page = await app.firstWindow({ timeout: 15_000 });
    page.on('pageerror', () => { report.pageErrors++; });
    page.on('requestfailed', (request) => {
      if (new URL(request.url()).origin !== origin) report.externalRequests++;
    });
    await page.goto(`${origin}/h5.html`, { timeout: 15_000 });
    await page.waitForFunction(() => document.querySelector('main[data-h5-result-bytes]')
      && window.__h5Bridge, null, { timeout: 12_000 });
    if (cardMode === 'discarded')
      await page.evaluate(() => { window.__h5DiscardResult = true; });
    if (cardMode === 'expanded') {
      await page.evaluate(() => document.querySelector('button[aria-expanded]')?.click());
      await page.waitForFunction(() => document.querySelector('button[aria-expanded="true"]'));
    }
    if (gcAtMs !== null) {
      cdp = await page.context().newCDPSession(page);
      await cdp.send('Runtime.enable');
      await cdp.send('HeapProfiler.enable');
      report.heap = { baselineRenderer: await cdp.send('Runtime.getHeapUsage') };
    }
    for (let attempt = 0; attempt < 30; attempt++) {
      if (await app.evaluate(({ app }) => app.h5Memory.ready())) break;
      await delay(100);
    }
    if (!await app.evaluate(({ app }) => app.h5Memory.ready())) throw new Error('tool-host-unavailable');
    phase = 'baseline';
    await app.evaluate(({ app }) => app.h5Memory.startSamples());
    await delay(1_000);
    report.phases.baselineEndAt = Date.now();
    phase = 'delivery';
    const delivered = await app.evaluate(({ app }, size) => app.h5Memory.deliver(size), bytes);
    if (delivered.bytes !== bytes) throw new Error('delivery-size-mismatch');
    await page.waitForFunction((size) =>
      document.querySelector('main')?.getAttribute('data-h5-result-bytes') === String(size),
    bytes, { timeout: 10_000 });
    const observedBytes = Number(await page.locator('main').getAttribute('data-h5-result-bytes'));
    if (cardMode === 'discarded') report.acknowledgedBytes = observedBytes;
    else report.renderedBytes = observedBytes;
    report.retainedBytes = Number(await page.locator('main').getAttribute('data-h5-retained-bytes'));
    if (cdp) report.heap.loadedRenderer = await cdp.send('Runtime.getHeapUsage');
    phase = 'loaded';
    await delay(1_500);
    report.phases.clearAt = Date.now();
    phase = 'clear';
    await app.evaluate(({ app }) => app.h5Memory.clear());
    await page.waitForFunction(() =>
      document.querySelector('main')?.getAttribute('data-h5-result-bytes') === '0',
    null, { timeout: 10_000 });
    report.clearedBytes = Number(await page.locator('main').getAttribute('data-h5-result-bytes'));
    phase = 'recovery';
    if (cdp) {
      await delay(gcAtMs);
      phase = 'gc';
      report.heap.beforeRendererGc = await cdp.send('Runtime.getHeapUsage');
      report.heap.beforeToolGc = await app.evaluate(({ app }) => app.h5Memory.toolHeap());
      report.phases.gcAt = Date.now();
      await cdp.send('HeapProfiler.collectGarbage');
      report.heap.afterToolGc = await app.evaluate(({ app }) => app.h5Memory.collectToolGc());
      await delay(500);
      report.heap.afterRendererGc = await cdp.send('Runtime.getHeapUsage');
      phase = 'recovery';
      await delay(recoveryMs - gcAtMs - 500);
      report.heap.endRenderer = await cdp.send('Runtime.getHeapUsage');
      report.heap.endTool = await app.evaluate(({ app }) => app.h5Memory.toolHeap());
    } else {
      await delay(recoveryMs);
    }
    const captured = await app.evaluate(({ app }) => app.h5Memory.stopSamples());
    report.phases.endedAt = Date.now();
    Object.assign(report, captured);
    report.outcome = 'completed';
  } catch {
    report.outcome = 'host-error';
    report.failedPhase = phase;
  } finally {
    if (cdp) await cdp.detach().catch(() => {});
    if (app) await app.close().catch(() => {});
  }
  return report;
}

export async function main(args = process.argv.slice(2)) {
  const options = parseToolOutputOptions(args);
  if (process.platform !== 'win32') throw new Error('H5 offscreen fixture currently requires Windows');
  await mkdir(options.out);
  const index = { schemaVersion: 1, scope: H5_SCOPE, status: 'running', samples: [] };
  const saveIndex = () => writeFile(path.join(options.out, 'index.json'), JSON.stringify(index, null, 2));
  await saveIndex();
  const tempRoot = path.resolve(os.tmpdir());
  let scratch;
  try {
    scratch = await mkdtemp(path.join(tempRoot, 'cindy-tool-memory-'));
    const bundleDir = path.join(scratch, 'bundle');
    const sourcePreBuild = await collectStartupSourceFingerprint(root);
    const bundle = await buildPage({ ...definition, dir: path.dirname(fixture), file: fixture });
    await writeBundle(bundleDir, bundle);
    const context = {
      page: definition.name, case: 'h5', data: {}, theme: 'light', locale: 'en',
      platform: process.platform, viewport: definition.viewport,
    };
    await writeFile(path.join(bundleDir, 'h5.html'), pageResponse(origin + '/', bundle, context).body);
    const sourceBefore = await collectStartupSourceFingerprint(root);
    if (sourcePreBuild.digest !== sourceBefore.digest) throw new Error('source-changed-during-build');
    const codeHash = createHash('sha256').update(bundle.sourceDigest);
    for (const file of files) codeHash.update(await readFile(new URL(file)));
    const fixtureDigest = codeHash.digest('hex');
    const reports = [];
    for (const bytes of options.sizes) for (let run = 1; run <= options.runs; run++) {
      const name = `h5-${bytes}-${run}`;
      const report = await runSample(bundleDir, path.join(scratch, name), bytes);
      await mkdir(path.join(options.out, name));
      await writeFile(path.join(options.out, name, 'report.json'), JSON.stringify(report, null, 2), { flag: 'wx' });
      const result = summarizeToolOutputRun(report);
      reports.push(report);
      index.samples.push({ path: name, eligible: result.eligible, reasons: result.reasons });
      await saveIndex();
      if (!result.eligible) throw new Error(`H5 sample ineligible: ${name}`);
      console.log(`H5_SAMPLE=${name}`);
    }
    const sourceAfter = await collectStartupSourceFingerprint(root);
    if (sourceBefore.digest !== sourceAfter.digest) throw new Error('source-changed-during-run');
    const summary = {
      ...summarizeToolOutputRuns(reports),
      conditions: {
        revision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
        sourceFingerprint: sourceBefore.digest, fixtureDigest,
        hardwareId: options.hardwareId, platform: process.platform, arch: process.arch,
        electronVersion: require('electron/package.json').version,
        viewport: definition.viewport, samplingMs: 100,
        baselineMs: 1_000, loadedMs: 1_500, recoveryMs: 5_000,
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
  main().then(() => console.log('H5_STATUS=passed')).catch((error) => {
    console.error(`H5_STATUS=failed ${error.message}`);
    process.exitCode = 1;
  });
}
