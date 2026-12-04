import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron } from 'playwright-core';
import { buildPage, root } from '../ui-page/build.mjs';
import { origin, pageResponse, writeBundle } from '../ui-page/run.mjs';
import definition from '../fixtures/companion-performance/suite.mjs';
import { COMPANION_SCENARIOS, measureCompanion } from './companion-scenarios.mjs';
import { alignProcessSamples, summarizeCompanionReport } from './companion-metrics.mjs';

const require = createRequire(import.meta.url);
const fixture = fileURLToPath(new URL('../fixtures/companion-performance/suite.mjs', import.meta.url));
const electronEntry = fileURLToPath(new URL('../ui-page/electron.cjs', import.meta.url));
const sampleIntervalMs = 100;
const scenarioTimeoutMs = 25_000;

function optionsFrom(args) {
  const options = {};
  let profile = false;
  if (args[0] === '--profile') {
    profile = true;
    args = args.slice(1);
  }
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    if (!['--scenario', '--out', '--runs', '--warmups', '--hardware-id', '--history-rows'].includes(flag)
      || !args[i + 1] || args[i + 1].startsWith('--') || flag in options) throw new Error('Invalid benchmark options');
    options[flag] = args[i + 1];
  }
  const historyRows = Number(options['--history-rows'] ?? 300);
  if (!Number.isInteger(historyRows) || historyRows < 300 || historyRows > 10000) throw Error('Expected 300-10000 history rows');
  const scenario = options['--scenario'] ?? 'all';
  const runs = Number(options['--runs'] ?? 3);
  const warmups = Number(options['--warmups'] ?? 1);
  const hardwareId = options['--hardware-id'];
  if (scenario !== 'all' && !COMPANION_SCENARIOS.includes(scenario)) throw new Error('Unknown companion scenario');
  if (profile && scenario !== 'companion-open') throw new Error('--profile requires --scenario companion-open');
  if (!Number.isInteger(runs) || runs < 1 || runs > 30 || !Number.isInteger(warmups) || warmups < 0 || warmups > 10
    || !/^[A-Za-z0-9_-]{1,64}$/.test(hardwareId ?? '') || !options['--out']) {
    throw new Error('Expected --hardware-id LABEL --out NEW_DIRECTORY, runs 1–30 and warmups 0–10');
  }
  return { historyRows, scenarios: scenario === 'all' ? COMPANION_SCENARIOS : [scenario], runs, warmups, hardwareId, profile, out: path.resolve(options['--out']) };
}

async function launch(bundleDir, scratch) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR|DISPLAY|WAYLAND_DISPLAY|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS|LANG|LC_ALL)$/i.test(key)));
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const existing = new Map(signals.map(name => [name, process.listeners(name)]));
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
      },
    });
  } finally {
    for (const name of signals) {
      for (const listener of process.listeners(name)) {
        if (!existing.get(name).includes(listener)) process.off(name, listener);
      }
    }
  }
}

async function runSample(bundleDir, scratch, scenario, captureProfile) {
  const app = await launch(bundleDir, scratch);
  let timer;
  try {
    const page = await app.firstWindow({ timeout: 15_000 });
    const failures = [];
    let networkBlockedRequests = 0;
    page.on('pageerror', error => failures.push(error.message));
    page.on('requestfailed', request => {
      if (new URL(request.url()).origin !== origin) networkBlockedRequests++;
    });
    await page.goto(`${origin}/${scenario}.html`, { timeout: 15_000 });
    await page.waitForFunction(() => document.documentElement.dataset.uiPageError
      || (window.__uiPage?.ready && window.__companionPerformance), {}, { timeout: 12_000 }).catch(async error => {
      const missing = await page.evaluate(() => window.__uiPage?.hostMissing).catch(() => null);
      throw new Error(JSON.stringify({ error: error.message, failures, missing }));
    });
    const startupError = await page.evaluate(() => document.documentElement.dataset.uiPageError);
    if (startupError) throw new Error(startupError);

    const environment = await app.evaluate(({ BrowserWindow, app }, interval) => {
      const win = BrowserWindow.getAllWindows()[0];
      if (!win || win.isVisible() || win.isFocused()) throw new Error('Benchmark window is not isolated offscreen');
      const rendererPid = win.webContents.getOSProcessId();
      const samples = [];
      const take = () => {
        const start = performance.timeOrigin + performance.now();
        const processes = app.getAppMetrics()
          .filter(metric => metric.pid === process.pid || metric.pid === rendererPid)
          .map(metric => ({
            role: metric.pid === process.pid ? 'main' : 'renderer',
            pid: metric.pid, createdAt: metric.creationTime,
            cpuSeconds: metric.cpu.cumulativeCPUUsage ?? null, workingSetKB: metric.memory?.workingSetSize ?? null,
          }));
        const end = performance.timeOrigin + performance.now();
        samples.push({ atEpochMs: (start + end) / 2, collectionMs: end - start, processes });
      };
      take();
      const handle = setInterval(take, interval);
      app.companionBenchmarkStop = () => {
        clearInterval(handle);
        take();
        return { samples, hidden: !win.isVisible() && !win.isFocused() };
      };
      return { runtimeVersion: process.versions.electron, chrome: process.versions.chrome, offscreen: win.webContents.isOffscreen() };
    }, sampleIntervalMs);

    const cdp = captureProfile ? await page.context().newCDPSession(page) : null;
    if (cdp) {
      await cdp.send('Profiler.enable');
      await cdp.send('Profiler.setSamplingInterval', { interval: 1000 });
      await cdp.send('Profiler.start');
    }
    const measurements = await Promise.race([
      page.evaluate(measureCompanion, scenario).catch(async error => {
        const detail = await page.evaluate(() => ({
          rowCount: document.querySelectorAll('[data-message-client-id]').length,
          editors: document.querySelectorAll('[contenteditable]').length,
          missing: window.__uiPage.hostMissing, writes: window.__uiPage.mutations,
        })).catch(() => null);
        throw new Error(JSON.stringify({ error: error.message, failures, detail }));
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Companion scenario deadline exceeded')), scenarioTimeoutMs);
      }),
    ]);
    // Diagnostic profiles include the idle period after the measured action.
    // This exposes work deferred out of the open window instead of mistaking
    // a shorter open measurement for removed CPU cost.
    if (cdp) await page.waitForTimeout(1_500);
    const cpuProfile = cdp ? (await cdp.send('Profiler.stop')).profile : null;
    if (cdp) await cdp.detach();
    const processCapture = await app.evaluate(({ app }) => app.companionBenchmarkStop());
    const audit = await page.evaluate(() => ({ missing: window.__uiPage.hostMissing, writes: window.__uiPage.mutations }));
    if (failures.length || networkBlockedRequests || audit.missing.length || audit.writes.length || !processCapture.hidden) {
      throw new Error(`Companion fixture rejected: errors=${failures.join(', ')}; blocked=${networkBlockedRequests}; host=${audit.missing.join(', ')}; writes=${audit.writes.join(', ')}; hidden=${processCapture.hidden}`);
    }
    return {
      measurements: { ...measurements, ...environment, processSamples: processCapture.samples, hidden: processCapture.hidden, networkBlockedRequests },
      cpuProfile,
    };
  } finally {
    clearTimeout(timer);
    await app.close();
  }
}

async function main() {
  const options = optionsFrom(process.argv.slice(2));
  if (process.platform !== 'win32') throw new Error('The existing UI-page Electron host only enables offscreen capture on Windows');
  await mkdir(options.out);
  const index = { schemaVersion: 1, status: 'running', samples: [], warmups: options.warmups };
  const saveIndex = () => writeFile(path.join(options.out, 'index.json'), JSON.stringify(index, null, 2));
  const tempRoot = path.resolve(os.tmpdir());
  let scratch;
  try {
    scratch = await mkdtemp(path.join(tempRoot, 'cindy-companion-bench-'));
    const bundleDir = path.join(scratch, 'bundle');
    const bundle = await buildPage({ ...definition, dir: path.dirname(fixture), file: fixture, sourceMap: options.profile });
    await writeBundle(bundleDir, bundle);
    if (options.profile) {
      await writeFile(path.join(options.out, 'page.js.map'), bundle.files.get('/page.js.map').body, { flag: 'wx' });
    }
    const executionInputs = await Promise.all([
      import.meta.url, new URL('./companion-scenarios.mjs', import.meta.url),
      new URL('../ui-page/electron.cjs', import.meta.url),
    ].map(file => readFile(new URL(file))));
    const fingerprint = createHash('sha256').update(bundle.sourceDigest);
    for (const bytes of executionInputs) fingerprint.update(createHash('sha256').update(bytes).digest());
    const dirtyFingerprint = fingerprint.digest('hex');
    const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    for (const scenario of options.scenarios) {
      const context = { page: definition.name, case: scenario, data: { historyRows: options.historyRows }, theme: 'light', locale: 'en', platform: process.platform, viewport: definition.viewport };
      await writeFile(path.join(bundleDir, `${scenario}.html`), pageResponse(origin + '/', bundle, context).body);
      for (let run = -options.warmups; run < options.runs; run++) {
        // Separate fresh profile, Electron process tree, and renderer for every sample.
        const { measurements: sample, cpuProfile } = await runSample(
          bundleDir, path.join(scratch, `${scenario}-${run}`), scenario, options.profile && run >= 0,
        );
        if (run < 0) continue;
        const report = {
          kind: 'cindy-companion-electron-report', version: 1, scenario, sampleIntervalMs,
          platform: process.platform, arch: process.arch, viewport: definition.viewport,
          ...(cpuProfile ? { rendererProfile: { file: 'renderer.cpuprofile', intervalUs: 1000, postActionCaptureMs: 1_500 } } : {}),
          ...sample,
        };
        const workloadDigest = createHash('sha256').update(JSON.stringify(sample.workload)).digest('hex').slice(0, 16);
        const manifest = {
          scenario, workloadId: `companion-route-v1-${workloadDigest}`, scope: 'offscreen-electron-companion',
          cacheState: `fresh-process-warmups-${options.warmups}`,
          platform: process.platform, arch: process.arch, runtimeVersion: sample.runtimeVersion,
          hardwareId: options.hardwareId, viewport: definition.viewport, revision, dirtyFingerprint,
        };
        const body = JSON.stringify(report, null, 2);
        const sha256 = createHash('sha256').update(body).digest('hex');
        const summary = summarizeCompanionReport(report, manifest, { sha256 });
        const name = `${scenario}-${run + 1}`;
        const directory = path.join(options.out, name);
        await mkdir(directory);
        await writeFile(path.join(directory, 'report.json'), body, { flag: 'wx' });
        if (cpuProfile) await writeFile(path.join(directory, 'renderer.cpuprofile'), JSON.stringify(cpuProfile), { flag: 'wx' });
        await writeFile(path.join(directory, 'manifest.json'), JSON.stringify(manifest, null, 2), { flag: 'wx' });
        await writeFile(path.join(directory, 'summary.json'), JSON.stringify(summary, null, 2), { flag: 'wx' });
        const timeline = alignProcessSamples(report.processSamples, report.startEpochMs, report.durationMs);
        await writeFile(path.join(directory, 'process-timeline.json'), JSON.stringify(timeline, null, 2), { flag: 'wx' });
        index.samples.push({ scenario, path: name, eligible: summary.quality.eligible });
        await saveIndex();
        console.log(`COMPANION_SAMPLE=${name}`);
      }
    }
    index.status = options.profile
      ? 'diagnostic'
      : index.samples.every(sample => sample.eligible) ? 'passed' : 'ineligible';
    if (index.status === 'ineligible') process.exitCode = 1;
  } catch (error) {
    index.status = 'failed';
    index.error = error.message;
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    try {
      if (scratch && path.dirname(scratch) === tempRoot && path.basename(scratch).startsWith('cindy-companion-bench-')) {
        await rm(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        index.scratchRemoved = true;
      }
    } finally {
      await saveIndex();
    }
  }
}

await main();
