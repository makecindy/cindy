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
import { summarizeIdlePhase, summarizeIdleRuns } from './idle-metrics.mjs';

const require = createRequire(import.meta.url);
const fixture = fileURLToPath(
  new URL('../fixtures/companion-performance/suite.mjs', import.meta.url),
);
const electronEntry = fileURLToPath(new URL('../ui-page/electron.cjs', import.meta.url));
const durationMs = 5_000;
const intervalMs = 500;

export function parseIdleOptions(args) {
  const raw = {};
  for (let i = 0; i < args.length; i += 2) {
    if (
      !['--out', '--runs', '--warmups', '--hardware-id'].includes(args[i]) ||
      !args[i + 1] ||
      args[i + 1].startsWith('--') ||
      args[i] in raw
    )
      throw new Error('Invalid idle options');
    raw[args[i]] = args[i + 1];
  }
  const runs = Number(raw['--runs'] ?? 3);
  const warmups = Number(raw['--warmups'] ?? 1);
  if (
    !raw['--out'] ||
    !/^[A-Za-z0-9_-]{1,64}$/.test(raw['--hardware-id'] ?? '') ||
    !Number.isInteger(runs) ||
    runs < 1 ||
    runs > 20 ||
    !Number.isInteger(warmups) ||
    warmups < 0 ||
    warmups > 5
  ) {
    throw new Error(
      'Expected --hardware-id ANONYMOUS_LABEL --out NEW_DIRECTORY; runs 1–20, warmups 0–5',
    );
  }
  return { out: path.resolve(raw['--out']), hardwareId: raw['--hardware-id'], runs, warmups };
}

async function launch(bundleDir, scratch) {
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

async function samplePhase(app, page, networkBlockedRequests) {
  const result = await app.evaluate(
    async ({ app, BrowserWindow }, { durationMs, intervalMs }) => {
      const win = BrowserWindow.getAllWindows()[0];
      if (!win || win.isVisible() || win.isFocused() || !win.webContents.isOffscreen()) {
        throw new Error('Idle benchmark lost window isolation');
      }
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
      await new Promise((resolve) => {
        const interval = setInterval(take, intervalMs);
        setTimeout(() => {
          clearInterval(interval);
          take();
          resolve();
        }, durationMs);
      });
      return {
        samples,
        hidden: !win.isVisible() && !win.isFocused(),
        offscreen: win.webContents.isOffscreen(),
      };
    },
    { durationMs, intervalMs },
  );
  return {
    ...result,
    documentVisible: await page.evaluate(() => document.visibilityState === 'visible'),
    networkBlockedRequests: networkBlockedRequests(),
  };
}

async function runSample(bundleDir, scratch) {
  const app = await launch(bundleDir, scratch);
  try {
    const page = await app.firstWindow({ timeout: 15_000 });
    const failures = [];
    let blocked = 0;
    page.on('pageerror', (error) => failures.push(error.message));
    page.on('requestfailed', (request) => {
      if (new URL(request.url()).origin !== origin) blocked++;
    });
    await page.goto(`${origin}/idle.html`, { timeout: 15_000 });
    await page.waitForFunction(
      () =>
        document.documentElement.dataset.uiPageError ||
        (window.__uiPage?.ready && window.__companionPerformance),
      {},
      { timeout: 12_000 },
    );
    if (await page.evaluate(() => document.documentElement.dataset.uiPageError))
      throw new Error('Idle fixture failed');
    await page.waitForTimeout(1_000);
    const blank = await samplePhase(app, page, () => blocked);
    await page.evaluate(async () => {
      const fixture = window.__companionPerformance;
      fixture.open('alpha');
      const deadline = performance.now() + 8_000;
      while (true) {
        const row = document.querySelector(
          `[data-message-client-id="fixture-alpha-${fixture.workload.historyRows}"]`,
        );
        if (
          row?.textContent?.includes(fixture.lastLine('alpha')) &&
          document.querySelector('[contenteditable="true"]')
        )
          break;
        if (performance.now() > deadline) throw new Error('Companion did not open');
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
    }).catch(async (error) => {
      const detail = await page.evaluate(() => ({
        rows: document.querySelectorAll('[data-message-client-id]').length,
        editors: document.querySelectorAll('[contenteditable="true"]').length,
        hostMissing: window.__uiPage.hostMissing,
        mutations: window.__uiPage.mutations,
      })).catch(() => null);
      throw new Error(`${error.message}; ${JSON.stringify({ failures, detail })}`, { cause: error });
    });
    await page.waitForTimeout(1_000);
    const companion = await samplePhase(app, page, () => blocked);
    const audit = await page.evaluate(() => ({
      missing: window.__uiPage.hostMissing,
      writes: window.__uiPage.mutations,
    }));
    if (failures.length || blocked || audit.missing.length || audit.writes.length)
      throw new Error(`Idle fixture audit failed: ${JSON.stringify({ failures, blocked, audit })}`);
    summarizeIdlePhase(blank);
    summarizeIdlePhase(companion);
    const runtimeVersion = await app.evaluate(() => process.versions.electron);
    return { blank, companion, runtimeVersion };
  } finally {
    await app.close();
  }
}

export async function main(args = process.argv.slice(2)) {
  const options = parseIdleOptions(args);
  if (process.platform !== 'win32')
    throw new Error('Offscreen Electron idle fixture requires Windows');
  await mkdir(options.out);
  const index = { schemaVersion: 1, status: 'running', warmups: options.warmups, samples: [] };
  const saveIndex = () =>
    writeFile(path.join(options.out, 'index.json'), JSON.stringify(index, null, 2));
  const tempRoot = path.resolve(os.tmpdir());
  let scratch;
  try {
    scratch = await mkdtemp(path.join(tempRoot, 'cindy-idle-bench-'));
    const bundleDir = path.join(scratch, 'bundle');
    const bundle = await buildPage({ ...definition, dir: path.dirname(fixture), file: fixture });
    await writeBundle(bundleDir, bundle);
    const context = {
      page: definition.name,
      case: 'idle',
      data: {},
      theme: 'light',
      locale: 'en',
      platform: process.platform,
      viewport: definition.viewport,
    };
    await writeFile(
      path.join(bundleDir, 'idle.html'),
      pageResponse(origin + '/', bundle, context).body,
    );
    const revision = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
    }).trim();
    const inputs = await Promise.all(
      [
        import.meta.url,
        new URL('./idle-metrics.mjs', import.meta.url),
        new URL('../ui-page/electron.cjs', import.meta.url),
      ].map((url) => readFile(new URL(url))),
    );
    const hash = createHash('sha256').update(bundle.sourceDigest);
    for (const input of inputs) hash.update(createHash('sha256').update(input).digest());
    const dirtyFingerprint = hash.digest('hex');
    const runs = [];
    for (let i = -options.warmups; i < options.runs; i++) {
      const report = await runSample(bundleDir, path.join(scratch, `run-${i}`));
      if (i < 0) continue;
      const name = `idle-${i + 1}`;
      await mkdir(path.join(options.out, name));
      await writeFile(
        path.join(options.out, name, 'report.json'),
        JSON.stringify(report, null, 2),
        { flag: 'wx' },
      );
      runs.push(report);
      index.samples.push({ path: name, eligible: true });
      await saveIndex();
      console.log(`IDLE_SAMPLE=${name}`);
    }
    if (!runs.every((run) => run.runtimeVersion === runs[0].runtimeVersion)) {
      throw new Error('Electron runtime changed between idle samples');
    }
    const summary = {
      ...summarizeIdleRuns(runs),
      conditions: {
        workload: 'blank-fixture-then-companion-alpha-300-rows',
        cacheState: 'fresh-profile-os-cache-uncontrolled',
        platform: process.platform,
        arch: process.arch,
        runtimeVersion: runs[0].runtimeVersion,
        hardwareId: options.hardwareId,
        viewport: definition.viewport,
        revision,
        dirtyFingerprint,
        durationMs,
        intervalMs,
      },
    };
    await writeFile(path.join(options.out, 'summary.json'), JSON.stringify(summary, null, 2), {
      flag: 'wx',
    });
    index.status = 'passed';
    await saveIndex();
    return summary;
  } catch (error) {
    index.status = 'failed';
    await saveIndex();
    throw error;
  } finally {
    if (scratch && path.resolve(scratch).startsWith(tempRoot + path.sep)) {
      await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main()
    .then(() => console.log('IDLE_STATUS=passed'))
    .catch((error) => {
      console.error(`IDLE_STATUS=failed ${error.message}`);
      process.exitCode = 1;
    });
}
