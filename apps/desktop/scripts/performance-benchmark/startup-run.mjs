import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { _electron } from 'playwright-core';
import { buildPage, root } from '../ui-page/build.mjs';
import { origin, pageResponse, writeBundle } from '../ui-page/run.mjs';
import definition from '../fixtures/companion-performance/suite.mjs';
import { STARTUP_SCOPE, summarizeStartup, validateStartupSample } from './startup-metrics.mjs';

const require = createRequire(import.meta.url);
const fixture = fileURLToPath(new URL('../fixtures/companion-performance/suite.mjs', import.meta.url));
const electronEntry = fileURLToPath(new URL('../ui-page/electron.cjs', import.meta.url));
const nowEpochMs = () => performance.timeOrigin + performance.now();

export function parseStartupOptions(args) {
  const options = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!['--out', '--runs', '--warmups', '--hardware-id'].includes(args[i]) ||
        !args[i + 1] || args[i + 1].startsWith('--') || args[i] in options) {
      throw new Error('Invalid startup benchmark options');
    }
    options[args[i]] = args[i + 1];
  }
  const runs = Number(options['--runs'] ?? 3);
  const warmups = Number(options['--warmups'] ?? 1);
  const hardwareId = options['--hardware-id'];
  if (!options['--out'] || !Number.isInteger(runs) || runs < 1 || runs > 30 ||
      !Number.isInteger(warmups) || warmups < 0 || warmups > 10 ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(hardwareId ?? '')) {
    throw new Error('Expected --hardware-id ANONYMOUS_LABEL --out NEW_DIRECTORY; runs 1–30, warmups 0–10');
  }
  return { out: path.resolve(options['--out']), runs, warmups, hardwareId };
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
        ...env, CINDY_UI_PROFILE: path.join(scratch, 'profile'),
        CINDY_UI_BUNDLE_DIR: bundleDir, CINDY_UI_EVIDENCE_DIR: scratch,
        CINDY_UI_WIDTH: String(definition.viewport.width),
        CINDY_UI_HEIGHT: String(definition.viewport.height), CINDY_UI_PREVIEW: '0',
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

async function runSample(bundleDir, scratch) {
  const launchStartedAtEpochMs = nowEpochMs();
  const app = await launch(bundleDir, scratch);
  try {
    const page = await app.firstWindow({ timeout: 15_000 });
    const windowObservedAtEpochMs = nowEpochMs();
    const failures = [];
    let networkBlockedRequests = 0;
    page.on('pageerror', error => failures.push(error.message));
    page.on('requestfailed', request => {
      if (new URL(request.url()).origin !== origin) networkBlockedRequests++;
    });
    const navigationStartedAtEpochMs = nowEpochMs();
    await page.goto(`${origin}/startup.html`, { timeout: 15_000 });
    await page.waitForFunction(() => document.documentElement.dataset.uiPageError ||
      (window.__uiPage?.ready && window.__companionPerformance), {}, { timeout: 12_000 });
    const fixtureReadyAtEpochMs = nowEpochMs();
    const startupError = await page.evaluate(() => document.documentElement.dataset.uiPageError);
    if (startupError) throw new Error('Synthetic companion fixture did not initialize');
    const prompt = await page.evaluate(async () => {
      const fixture = window.__companionPerformance;
      const routeStartedAtEpochMs = performance.timeOrigin + performance.now();
      fixture.open('alpha');
      const deadline = performance.now() + 8_000;
      while (true) {
        const row = document.querySelector(`[data-message-client-id="fixture-alpha-${fixture.workload.historyRows}"]`);
        const editor = document.querySelector('[contenteditable="true"]');
        if (row?.textContent?.includes(fixture.lastLine('alpha')) && editor &&
            editor.getAttribute('contenteditable') === 'true') break;
        if (performance.now() > deadline) throw new Error('Companion prompt deadline exceeded');
        await new Promise(resolve => requestAnimationFrame(resolve));
      }
      await new Promise(resolve => requestAnimationFrame(resolve));
      return { routeStartedAtEpochMs, promptInteractiveAtEpochMs: performance.timeOrigin + performance.now() };
    });
    const environment = await app.evaluate(({ app, BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      const metric = app.getAppMetrics().find(item => item.pid === process.pid);
      return {
        windowHidden: Boolean(win && !win.isVisible() && !win.isFocused()),
        offscreen: Boolean(win?.webContents.isOffscreen()),
        processCreatedAtEpochMs: metric?.creationTime ?? null,
        runtimeVersion: process.versions.electron,
      };
    });
    const audit = await page.evaluate(() => ({
      missing: window.__uiPage.hostMissing,
      writes: window.__uiPage.mutations,
    }));
    if (failures.length || networkBlockedRequests || audit.missing.length || audit.writes.length ||
        !environment.windowHidden || !environment.offscreen) {
      throw new Error('Startup fixture failed isolation or page audit');
    }
    return {
      schemaVersion: 1, scope: STARTUP_SCOPE, platform: process.platform, arch: process.arch,
      viewport: definition.viewport, networkBlockedRequests, interactive: true,
      ...environment, launchStartedAtEpochMs, windowObservedAtEpochMs,
      navigationStartedAtEpochMs, fixtureReadyAtEpochMs, ...prompt,
      metrics: {
        launchToWindowMs: windowObservedAtEpochMs - launchStartedAtEpochMs,
        navigationToFixtureReadyMs: fixtureReadyAtEpochMs - navigationStartedAtEpochMs,
        routeToPromptMs: prompt.promptInteractiveAtEpochMs - prompt.routeStartedAtEpochMs,
        processToPromptMs: prompt.promptInteractiveAtEpochMs - environment.processCreatedAtEpochMs,
      },
    };
  } finally {
    await app.close();
  }
}

export async function main(args = process.argv.slice(2)) {
  const options = parseStartupOptions(args);
  if (process.platform !== 'win32') throw new Error('Offscreen Electron startup fixture currently requires Windows');
  await mkdir(options.out);
  const index = { schemaVersion: 1, scope: STARTUP_SCOPE, status: 'running', warmups: options.warmups, samples: [] };
  const saveIndex = () => writeFile(path.join(options.out, 'index.json'), JSON.stringify(index, null, 2));
  const tempRoot = path.resolve(os.tmpdir());
  let scratch;
  try {
    scratch = await mkdtemp(path.join(tempRoot, 'cindy-startup-bench-'));
    const bundleDir = path.join(scratch, 'bundle');
    const bundle = await buildPage({ ...definition, dir: path.dirname(fixture), file: fixture });
    await writeBundle(bundleDir, bundle);
    const context = { page: definition.name, case: 'startup', data: {}, theme: 'light', locale: 'en',
      platform: process.platform, viewport: definition.viewport };
    await writeFile(path.join(bundleDir, 'startup.html'), pageResponse(origin + '/', bundle, context).body);
    const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    const inputBytes = await Promise.all([import.meta.url, new URL('./startup-metrics.mjs', import.meta.url),
      new URL('../ui-page/electron.cjs', import.meta.url)]
      .map(url => readFile(new URL(url))));
    const fingerprint = createHash('sha256').update(bundle.sourceDigest);
    for (const bytes of inputBytes) fingerprint.update(createHash('sha256').update(bytes).digest());
    const dirtyFingerprint = fingerprint.digest('hex');
    const samples = [];
    for (let i = -options.warmups; i < options.runs; i++) {
      const sample = await runSample(bundleDir, path.join(scratch, `run-${i}`));
      if (i < 0) continue;
      const eligible = validateStartupSample(sample);
      const name = `startup-${i + 1}`;
      await mkdir(path.join(options.out, name));
      await writeFile(path.join(options.out, name, 'report.json'), JSON.stringify(sample, null, 2), { flag: 'wx' });
      index.samples.push({ path: name, eligible });
      samples.push(sample);
      await saveIndex();
      console.log(`STARTUP_SAMPLE=${name}`);
    }
    if (!samples.every(validateStartupSample)) throw new Error('One or more startup samples were ineligible');
    const summary = { ...summarizeStartup(samples),
      conditions: { workload: 'companion-alpha-300-rows-and-composer',
        cacheState: 'fresh-profile-os-cache-uncontrolled', platform: process.platform, arch: process.arch,
        runtimeVersion: samples[0].runtimeVersion, hardwareId: options.hardwareId,
        viewport: definition.viewport, revision, dirtyFingerprint },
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
    if (scratch && path.resolve(scratch).startsWith(tempRoot + path.sep)) {
      await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().then(() => console.log('STARTUP_STATUS=passed')).catch(error => {
    console.error(`STARTUP_STATUS=failed ${error.message}`);
    process.exitCode = 1;
  });
}
