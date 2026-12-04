import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { _electron } from 'playwright-core';
import { buildPage, root } from '../ui-page/build.mjs';
import { origin, pageResponse, writeBundle } from '../ui-page/run.mjs';
import definition from '../fixtures/companion-performance/suite.mjs';
import {
  STABILITY_SCOPE,
  summarizeStabilityRun,
  summarizeStabilityRuns,
} from './resource-stability-metrics.mjs';

const require = createRequire(import.meta.url);
const fixture = fileURLToPath(
  new URL('../fixtures/companion-performance/suite.mjs', import.meta.url),
);
const electronEntry = fileURLToPath(new URL('../ui-page/electron.cjs', import.meta.url));
const sampleIntervalMs = 1_000;

const knownFailureCodes = new Set([
  'fixture-error',
  'fixture-audit-failed',
  'window-isolation-lost',
  'cycle-timeout',
]);

/** Keep failure diagnostics useful without writing exception text or local paths. */
export function classifyStabilityFailure(error, crashed) {
  if (crashed) return 'renderer-crash';
  const message = error instanceof Error ? error.message : '';
  return knownFailureCodes.has(message) ? message : 'host-error';
}

export function parseStabilityOptions(args) {
  const raw = {};
  for (let i = 0; i < args.length; i += 2) {
    if (
      !['--out', '--runs', '--warmups', '--hardware-id', '--cycles', '--interval-ms'].includes(
        args[i],
      ) ||
      !args[i + 1] ||
      args[i + 1].startsWith('--') ||
      args[i] in raw
    ) {
      throw new Error('Invalid resource stability options');
    }
    raw[args[i]] = args[i + 1];
  }
  const runs = Number(raw['--runs'] ?? 3);
  const warmups = Number(raw['--warmups'] ?? 1);
  const cycles = Number(raw['--cycles'] ?? 18);
  const intervalMs = Number(raw['--interval-ms'] ?? 1_000);
  if (
    !raw['--out'] ||
    !/^[A-Za-z0-9_-]{1,64}$/.test(raw['--hardware-id'] ?? '') ||
    !Number.isInteger(runs) ||
    runs < 1 ||
    runs > 10 ||
    !Number.isInteger(warmups) ||
    warmups < 0 ||
    warmups > 3 ||
    !Number.isInteger(cycles) ||
    cycles < 6 ||
    cycles > 120 ||
    !Number.isInteger(intervalMs) ||
    intervalMs < 200 ||
    intervalMs > 5_000
  ) {
    throw new Error(
      'Expected anonymous --hardware-id, new --out, runs 1–10, warmups 0–3, cycles 6–120, interval 200–5000 ms',
    );
  }
  return {
    out: path.resolve(raw['--out']),
    hardwareId: raw['--hardware-id'],
    runs,
    warmups,
    cycles,
    intervalMs,
  };
}

export async function launch(bundleDir, scratch) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      /^(PATH|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR|DISPLAY|WAYLAND_DISPLAY|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS|LANG|LC_ALL)$/i.test(
        key,
      ),
    ),
  );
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
      },
    });
  } finally {
    for (const name of signals)
      for (const listener of process.listeners(name)) {
        if (!existing.get(name).includes(listener)) process.off(name, listener);
      }
  }
}

async function runSample(bundleDir, scratch, options) {
  const report = {
    kind: 'cindy-resource-stability-report',
    version: 1,
    scope: STABILITY_SCOPE,
    cyclesPlanned: options.cycles,
    cycleIntervalMs: options.intervalMs,
    outcome: 'host-error',
    failureCode: null,
    failedPhase: null,
    cycles: [],
    samples: [],
    hidden: false,
    offscreen: false,
    documentVisible: false,
    networkBlockedRequests: 0,
  };
  let app;
  let page;
  let crashed = false;
  let timedOut = false;
  let blocked = 0;
  let collectorStarted = false;
  let phase = 'launch';
  const failures = [];
  try {
    app = await launch(bundleDir, scratch);
    phase = 'navigation';
    page = await app.firstWindow({ timeout: 15_000 });
    page.on('crash', () => {
      crashed = true;
    });
    page.on('pageerror', () => {
      failures.push('renderer-page-error');
    });
    page.on('requestfailed', (request) => {
      if (new URL(request.url()).origin !== origin) blocked++;
    });
    await page.goto(`${origin}/stability.html`, { timeout: 15_000 });
    await page.waitForFunction(
      () =>
        document.documentElement.dataset.uiPageError ||
        (window.__uiPage?.ready && window.__companionPerformance),
      {},
      { timeout: 12_000 },
    );
    if (await page.evaluate(() => document.documentElement.dataset.uiPageError))
      throw new Error('fixture-error');
    phase = 'sampling';
    await app.evaluate(({ app, BrowserWindow }, sampleIntervalMs) => {
      const win = BrowserWindow.getAllWindows()[0];
      if (!win || win.isVisible() || win.isFocused() || !win.webContents.isOffscreen())
        throw new Error('window-isolation-lost');
      const rendererPid = win.webContents.getOSProcessId();
      const samples = [];
      const take = () => {
        const start = performance.timeOrigin + performance.now();
        const processes = app
          .getAppMetrics()
          .filter((metric) => metric.pid === process.pid || metric.pid === rendererPid)
          .map((metric) => ({
            role: metric.pid === process.pid ? 'main' : 'renderer',
            pid: metric.pid,
            createdAt: metric.creationTime,
            cpuSeconds: metric.cpu.cumulativeCPUUsage ?? null,
            workingSetKB: metric.memory?.workingSetSize ?? null,
          }));
        const end = performance.timeOrigin + performance.now();
        samples.push({ atEpochMs: (start + end) / 2, collectionMs: end - start, processes });
      };
      take();
      const timer = setInterval(take, sampleIntervalMs);
      app.cindyStabilityStop = () => {
        clearInterval(timer);
        take();
        return {
          samples,
          hidden: !win.isVisible() && !win.isFocused(),
          offscreen: win.webContents.isOffscreen(),
        };
      };
    }, sampleIntervalMs);
    collectorStarted = true;
    for (let i = 0; i < options.cycles; i++) {
      phase = 'cycle';
      const target = i % 2 ? 'beta' : 'alpha';
      let timer;
      try {
        const cycle = await Promise.race([
          page.evaluate(async (target) => {
            const fixture = window.__companionPerformance;
            const started = performance.now();
            fixture.open(target);
            const deadline = performance.now() + 8_000;
            while (true) {
              const row = document.querySelector(
                `[data-message-client-id="fixture-${target}-${fixture.workload.historyRows}"]`,
              );
              if (
                row?.textContent?.includes(fixture.lastLine(target)) &&
                document.querySelector('[contenteditable="true"]')
              )
                break;
              if (performance.now() > deadline) throw new Error('cycle-timeout');
              await new Promise((resolve) => requestAnimationFrame(resolve));
            }
            await new Promise((resolve) => requestAnimationFrame(resolve));
            return { durationMs: performance.now() - started, status: 'completed' };
          }, target),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('cycle-timeout')), 8_500);
          }),
        ]);
        report.cycles.push({ index: i + 1, target, ...cycle });
      } finally {
        clearTimeout(timer);
      }
      if (i < options.cycles - 1) await page.waitForTimeout(options.intervalMs);
    }
    const audit = await page.evaluate(() => ({
      missingCount: window.__uiPage.hostMissing.length,
      writeCount: window.__uiPage.mutations.length,
      documentVisible: document.visibilityState === 'visible',
    }));
    report.documentVisible = audit.documentVisible;
    phase = 'audit';
    if (audit.missingCount || audit.writeCount || failures.length || blocked)
      throw new Error('fixture-audit-failed');
    report.outcome = 'completed';
  } catch (error) {
    const failureCode = classifyStabilityFailure(error, crashed);
    timedOut = failureCode === 'cycle-timeout';
    report.outcome = crashed ? 'renderer-crash' : timedOut ? 'cycle-timeout' : 'host-error';
    report.failureCode = failureCode;
    report.failedPhase = phase;
  } finally {
    report.networkBlockedRequests = blocked;
    if (collectorStarted && app) {
      const collected = await app
        .evaluate(({ app }) => app.cindyStabilityStop?.())
        .catch(() => null);
      if (collected) {
        report.samples = collected.samples;
        report.hidden = collected.hidden;
        report.offscreen = collected.offscreen;
      }
    }
    if (app) await app.close().catch(() => undefined);
  }
  return report;
}

export async function main(args = process.argv.slice(2)) {
  const options = parseStabilityOptions(args);
  if (process.platform !== 'win32')
    throw new Error('Offscreen Electron stability fixture currently requires Windows');
  await mkdir(options.out);
  const index = {
    schemaVersion: 1,
    scope: STABILITY_SCOPE,
    status: 'running',
    warmups: options.warmups,
    samples: [],
  };
  const saveIndex = () =>
    writeFile(path.join(options.out, 'index.json'), JSON.stringify(index, null, 2));
  const tempRoot = path.resolve(os.tmpdir());
  let scratch;
  try {
    scratch = await mkdtemp(path.join(tempRoot, 'cindy-resource-stability-'));
    const bundleDir = path.join(scratch, 'bundle');
    const bundle = await buildPage({ ...definition, dir: path.dirname(fixture), file: fixture });
    await writeBundle(bundleDir, bundle);
    const context = {
      page: definition.name,
      case: 'stability',
      data: {},
      theme: 'light',
      locale: 'en',
      platform: process.platform,
      viewport: definition.viewport,
    };
    await writeFile(
      path.join(bundleDir, 'stability.html'),
      pageResponse(origin + '/', bundle, context).body,
    );
    const revision = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
    }).trim();
    const inputs = await Promise.all(
      [
        import.meta.url,
        new URL('./resource-stability-metrics.mjs', import.meta.url),
        new URL('../ui-page/electron.cjs', import.meta.url),
      ].map((url) => readFile(new URL(url))),
    );
    const fingerprint = createHash('sha256').update(bundle.sourceDigest);
    for (const input of inputs) fingerprint.update(createHash('sha256').update(input).digest());
    const dirtyFingerprint = fingerprint.digest('hex');
    const reports = [];
    for (let i = -options.warmups; i < options.runs; i++) {
      const report = await runSample(bundleDir, path.join(scratch, `run-${i}`), options);
      if (i < 0) {
        if (report.outcome !== 'completed') throw new Error('Stability warmup failed');
        continue;
      }
      const name = `stability-${i + 1}`;
      await mkdir(path.join(options.out, name));
      await writeFile(
        path.join(options.out, name, 'report.json'),
        JSON.stringify(report, null, 2),
        { flag: 'wx' },
      );
      reports.push(report);
      index.samples.push({
        path: name,
        eligible: summarizeStabilityRun(report).eligible,
        outcome: report.outcome,
      });
      await saveIndex();
      console.log(`STABILITY_SAMPLE=${name}`);
    }
    const summary = {
      ...summarizeStabilityRuns(reports),
      conditions: {
        workload: 'alternating-companion-alpha-beta-300-rows',
        cacheState: 'fresh-profile-os-cache-uncontrolled',
        platform: process.platform,
        arch: process.arch,
        runtimeVersion: require('electron/package.json').version,
        hardwareId: options.hardwareId,
        viewport: definition.viewport,
        revision,
        dirtyFingerprint,
        cycles: options.cycles,
        cycleIntervalMs: options.intervalMs,
        sampleIntervalMs,
      },
    };
    await writeFile(path.join(options.out, 'summary.json'), JSON.stringify(summary, null, 2), {
      flag: 'wx',
    });
    index.status = index.samples.every((sample) => sample.eligible) ? 'passed' : 'partial';
    await saveIndex();
    if (index.status !== 'passed') process.exitCode = 1;
    return summary;
  } catch {
    index.status = 'failed';
    await saveIndex();
    throw new Error('Stability benchmark failed');
  } finally {
    if (scratch && path.resolve(scratch).startsWith(tempRoot + path.sep))
      await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main()
    .then(() => console.log('STABILITY_STATUS=passed'))
    .catch(() => {
      console.error('STABILITY_STATUS=failed');
      process.exitCode = 1;
    });
}
