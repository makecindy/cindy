// Runner self-test: `pnpm ui:check:selftest`. It drives the real CLI against throwaway
// entries, so it is node:test (not vitest) and opens Electron; it is not part of test:unit.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises';
import { _electron } from 'playwright-core';
import { chunkOverviewRows, overviewHtml, runPlan, sweepScratch } from './run.mjs';
import { adhocPage } from './registry.mjs';
import { parseOptions, variantsFor } from './options.mjs';
import { scanPage, buildPage, inputsChanged } from './build.mjs';
import { prShots } from './pr.mjs';

const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url));
const harness = fileURLToPath(new URL('./harness/index.tsx', import.meta.url));
let dir;

function run(args, { interruptWhenRunning } = {}) {
  return new Promise((resolve) => {
    const env = { ...process.env, NODE_DEBUG: '', CINDY_UI_PROGRESS: '1' };
    const child = spawn(process.execPath, [cli, ...args], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let interrupted = false;
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      // Interrupt as soon as the runtime is up and a variant is waiting on the page.
      if (interruptWhenRunning && !interrupted && /^UI_VARIANT /m.test(stderr)) {
        interrupted = true;
        child.kill('SIGINT');
      }
    });
    child.on('exit', (code) => resolve({ code, stdout, stderr }));
  });
}

const leftoverRunners = () => {
  try {
    return execFileSync('pgrep', ['-f', 'ui-page/electron.cjs'], { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
};

async function entry(name, source) {
  const file = path.join(dir, `${name}.tsx`);
  await writeFile(file, `import { mountPage, forbid } from ${JSON.stringify(harness)};\n${source}`);
  return file;
}

before(async () => {
  dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'cindy-ui-selftest-')));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

// Runtime regression: missing Vite manifest variables must remain unset instead
// of crashing pages which import the real Desktop endpoint adapter.
test('loads the real endpoint adapter without manifest bootstrap configuration', async () => {
  const endpoints = fileURLToPath(new URL('../../src/shared/endpoints.ts', import.meta.url));
  const file = await entry('manifest-env', `
import { ENDPOINT_MANIFEST_BASE_URL, ENDPOINT_MANIFEST_PEER_BASE_URL } from ${JSON.stringify(endpoints)};
if (ENDPOINT_MANIFEST_BASE_URL !== '' || ENDPOINT_MANIFEST_PEER_BASE_URL !== '') throw new Error('Fixture endpoints must remain unset');
mountPage({ render: () => <div>Endpoint adapter ready</div> });`);
  const result = await run(['--entry', file, '--theme', 'light', '--json']);
  assert.equal(result.code, 0, result.stderr + result.stdout);
});

// GIF encoding now imports a Vite worker. Guard the real worker runtime, transfer
// semantics and source tracking; replacing it with a synchronous stub would hide
// precisely the scheduling boundary the recording tests need. Explicit E2E tier.
test('bundles a real worker and tracks its transitive sources for compare and changed scans', async () => {
  const value = path.join(dir, 'worker-value.ts');
  const worker = path.join(dir, 'sample.worker.ts');
  await writeFile(value, 'export const value = 17;');
  await writeFile(worker, `import { value } from './worker-value';
self.onmessage = ({ data }) => {
  if (typeof document !== 'undefined') throw new Error('Worker ran on the page');
  data[0] += value;
  self.postMessage(data, [data.buffer]);
};`);
  const file = await entry('worker', `import SampleWorker from './sample.worker.ts?worker';
const worker = new SampleWorker();
const input = new Uint8Array([3]);
await new Promise<void>((resolve, reject) => {
  worker.onerror = reject;
  worker.onmessage = ({ data }) => { worker.terminate(); data[0] === 20 ? resolve() : reject(new Error('Wrong worker result')); };
  worker.postMessage(input, [input.buffer]);
  if (input.byteLength !== 0) reject(new Error('Input was not transferred'));
});
mountPage({ render: () => <div>Worker finished</div> });`);
  const definition = adhocPage(file);
  const scanned = await scanPage(definition);
  assert.ok(scanned.inputs.includes(value));
  const bundle = await buildPage(definition);
  const alternate = await buildPage(definition, {
    has: file => file === value,
    get: file => file === value ? 'export const value = 18;' : undefined,
    resolve: () => undefined,
  });
  assert.notEqual(bundle.fingerprints.get(value), alternate.fingerprints.get(value));
  assert.notEqual(bundle.bundleDigest, alternate.bundleDigest);
  assert.equal((await run(['--entry', file, '--theme', 'light', '--json'])).code, 0);
});

// PDF preview blocked every changed-page scan: ?url parsed the worker as JS,
// with no default export. Existing ?worker coverage bundles source, not URL assets.
// Exercise scan/build/watch/compare, a real PDF module worker and a relative URL
// worker's message round trip through the CLI.
// Minimal input: pdfjs-dist's ?url import. Explicit Electron integration tier.
test('loads PDF URL assets as real workers and tracks URL asset changes', async () => {
  // Regression: GhostToolCard uses CSS ?inline for its sandbox. Scan/build must
  // track the real file, and the imported value must remain a string.
  const inlineCss = path.join(dir, 'card.css');
  await writeFile(inlineCss, '.card { display: flex; }');
  const asset = path.join(dir, 'url-asset.mjs');
  const original = 'export const value = 17; self.onmessage = () => self.postMessage(value);';
  const changed = 'export const value = 18; self.onmessage = () => self.postMessage(value);';
  await writeFile(asset, original);
  // A self-contained blank page with a valid xref; no font or network dependencies.
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const body of [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Resources << >> >>',
  ]) {
    offsets.push(pdf.length);
    pdf += `${offsets.length - 1} 0 obj\n${body}\nendobj\n`;
  }
  const xref = pdf.length;
  pdf += `xref\n0 4\n0000000000 65535 f \n${offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  const file = await entry('pdf-url', `import css from './card.css?inline';
if (css !== '.card { display: flex; }') throw new Error('Inline CSS was not preserved');
import * as pdfjs from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import assetUrl from './url-asset.mjs?url';
if ((await import(assetUrl)).value !== 17) throw new Error('URL asset failed to load');
const relativeWorker = new Worker(assetUrl, { type: 'module' });
try {
  await new Promise<void>((resolve, reject) => {
    relativeWorker.onerror = reject;
    relativeWorker.onmessage = ({ data }) => data === 17 ? resolve() : reject(new Error('Wrong URL worker result'));
    relativeWorker.postMessage(null);
  });
} finally {
  relativeWorker.terminate();
}
pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
const worker = new pdfjs.PDFWorker();
await worker.promise;
if (!(worker.port instanceof Worker)) throw new Error('PDF fell back to the main thread');
const task = pdfjs.getDocument({ data: new TextEncoder().encode(${JSON.stringify(pdf)}), worker });
try {
  const document = await task.promise;
  const page = await document.getPage(1);
  const viewport = page.getViewport({ scale: 1 });
  if (document.numPages !== 1 || viewport.width !== 200 || viewport.height !== 100) throw new Error('PDF parsing failed');
} finally {
  await task.destroy();
  worker.destroy();
}
mountPage({ render: () => <div>PDF worker finished</div> });`);
  const definition = adhocPage(file);
  const scanned = await scanPage(definition);
  assert.ok(scanned.inputs.includes(asset));
  assert.ok(scanned.inputs.includes(inlineCss));
  assert.ok(scanned.inputs.some(input => input.endsWith('pdf.worker.min.mjs')));
  const bundle = await buildPage(definition);
  const emitted = [...bundle.files].filter(([url]) => url.endsWith('.mjs'));
  assert.equal(emitted.length, 2);
  assert.ok(emitted.every(([, file]) => file.contentType === 'text/javascript'));
  assert.ok(emitted.some(([, file]) => file.body.toString() === original));
  const alternate = await buildPage(definition, {
    has: file => file === asset,
    get: file => file === asset ? changed : undefined,
    resolve: () => undefined,
  });
  assert.notEqual(bundle.fingerprints.get(asset), alternate.fingerprints.get(asset));
  assert.notEqual(bundle.bundleDigest, alternate.bundleDigest);
  assert.ok([...alternate.files.values()].some(file => file.body.toString() === changed));
  assert.equal(await inputsChanged(bundle.fingerprints), false);
  const result = await run(['--entry', file, '--theme', 'light', '--json']);
  assert.equal(result.code, 0, result.stderr + result.stdout);
  await writeFile(asset, changed);
  assert.equal(await inputsChanged(bundle.fingerprints), true);
});

// E2E: the real settings route previously crashed on import.meta.glob. Verify
// executed catalog imports, input discovery, and the older revision's membership.
test('loads eager default globs and preserves compare membership', async () => {
  const first = path.join(dir, 'one.settings-search.ts');
  const added = path.join(dir, 'two.settings-search.ts');
  // A historical module may already be deleted from the worktree; resolving it
  // must reach the revision overlay before esbuild checks the current filesystem.
  const deleted = path.join(dir, 'deleted.settings-search.ts');
  await writeFile(first, 'export default { title: "First" };');
  await writeFile(added, 'export default { title: "Second" };');
  const file = await entry('eager-glob', `
type Entry = { title: string };
const modules = import.meta.glob<Entry>('./**/*.settings-search.ts', { eager: true, import: 'default' });
if (Object.values(modules).map(item => item.title).join(',') !== 'First,Second') throw new Error('Glob catalog mismatch');
mountPage({ render: () => <div>{Object.values(modules).map(item => item.title).join(',')}</div> });`);
  const definition = adhocPage(file);
  const scanned = await scanPage(definition);
  assert.ok(scanned.inputs.includes(first));
  assert.ok(scanned.inputs.includes(added));
  const before = await buildPage(definition, {
    atRef: new Set([file, first, deleted]),
    has: candidate => candidate === first || candidate === deleted,
    get: candidate => candidate === first ? 'export default { title: "Original" };'
      : candidate === deleted ? 'export default { title: "Deleted" };' : undefined,
    resolve: candidate => candidate === deleted ? deleted : undefined,
  });
  assert.ok(before.fingerprints.has(first));
  assert.ok(before.fingerprints.has(deleted));
  assert.equal(before.fingerprints.has(added), false);
  const result = await run(['--entry', file, '--theme', 'light', '--json']);
  assert.equal(result.code, 0, result.stdout + result.stderr);
});

test('one run reports each failure kind on its own variant', async () => {
  const file = await entry(
    'matrix',
    `
function Page({ kind }: { kind: string }) {
  if (kind === 'throws') throw new Error('selftest render failure');
  if (kind === 'network') void fetch('https://example.com/selftest').catch(() => {});
  if (kind === 'mutation') try { (window as any).electronAPI.maker.send({}); } catch {}
  if (kind === 'missing') void (window as any).electronAPI.selftest?.unknownCall;
  return kind === 'raw-key' ? (
    <div>
      <p>bots.list.startChat</p>
      <p>bots.send</p>
      <p>cindy.app</p>
      <p>v1.0.0</p>
    </div>
  ) : (
    <div>Ready <span>v1.0.0</span></div>
  );
}
mountPage({
  cases: ['ok', 'throws', 'network', 'mutation', 'missing', 'raw-key'],
  host: { maker: { send: forbid('maker.send') } },
  render: (ctx) => <Page kind={ctx.case} />,
});
`,
  );
  const { code, stdout } = await run([
    '--entry',
    file,
    '--case',
    'all',
    '--json',
    '--timeout',
    '8000',
  ]);
  assert.equal(code, 1);
  const summary = JSON.parse(stdout);
  const byCase = Object.fromEntries(summary.variants.map((variant) => [variant.case, variant]));
  assert.deepEqual(Object.keys(byCase).sort(), [
    'missing',
    'mutation',
    'network',
    'ok',
    'raw-key',
    'throws',
  ]);
  assert.equal(byCase.ok.status, 'passed');
  assert.ok(existsSync(path.join(summary.evidence, byCase.ok.screenshots[0])));
  assert.match(byCase.throws.errors.join('\n'), /selftest render failure/);
  assert.match(byCase.network.errors.join('\n'), /example\.com/);
  assert.match(byCase.mutation.errors.join('\n'), /maker\.send/);
  assert.equal(byCase.missing.status, 'passed');
  assert.ok(byCase.missing.hostMissing.some((key) => key.startsWith('selftest')));
  // Two-segment keys count when they are real keys; ordinary dotted text does not.
  assert.match(byCase['raw-key'].errors.join('\n'), /bots\.list\.startChat, bots\.send$/m);
  assert.ok(existsSync(path.join(summary.evidence, 'summary.json')));
  // The PR description lists the failing variants it came from.
  assert.match(await readFile(summary.pr, 'utf8'), /未通过：`entry\.throws\./);
});

// Windows regression: forced 2x DPI plus native window decorations added one
// CSS pixel, and hidden windows could not capture a frame. Drive the real CLI
// across sizes/themes and inspect PNG dimensions; existing failure tests do not
// verify resizing. Dedicated Electron integration tier, not default unit tests.
test('captures exact viewports and overviews in a hidden Electron window', async (t) => {
  // #10254: closeMs must include every process, not just the final cleanup.
  // Measure real shutdowns at the process boundary; no artificial timing delay.
  const shutdowns = [];
  const launch = _electron.launch.bind(_electron);
  t.mock.method(_electron, 'launch', async (options) => {
    const runtime = await launch(options);
    const close = runtime.close.bind(runtime);
    t.mock.method(runtime, 'close', async () => {
      const started = performance.now();
      try { return await close(); }
      finally { shutdowns.push(performance.now() - started); }
    });
    return runtime;
  });
  const file = await entry('viewport', 'mountPage({ render: () => <div>Viewport ready</div> });');
  const options = parseOptions([
    '--entry',
    file,
    '--engine',
    'electron',
    '--theme',
    'all',
    '--viewport',
    '560x400,360x640',
    '--json',
  ]);
  const definition = adhocPage(file);
  // Integration regression: region capture changes CDP viewport size. It must not
  // leak into the next variant, even when a scenario fails after changing it.
  // #10177's broad UI run also exposed context-wide clock/init-script leakage:
  // a new Electron window alone cannot isolate later sandboxed mail/PR frames.
  definition.check = async (page, ui) => {
    if (ui.theme === 'light' && ui.viewport.width === 560) {
      await page.setViewportSize({ width: 700, height: 500 });
      await page.clock.install({ time: 0 });
      await page.context().addInitScript(() => { window.contextLeak = true; });
      await page.evaluate(() => localStorage.setItem('context-leak', 'present'));
      throw new Error('intentional scenario failure after resizing');
    }
    assert.equal(await page.evaluate(() => window.contextLeak), undefined);
    assert.equal(await page.evaluate(() => localStorage.getItem('context-leak')), null);
    assert.ok(Math.abs(await page.evaluate(() => Date.now()) - Date.now()) < 10000,
      'the next variant uses the real clock');
    await page.evaluate(() => {
      const frame = document.createElement('iframe');
      frame.setAttribute('sandbox', 'allow-same-origin');
      frame.srcdoc = '<p>Sandbox ready</p>';
      document.body.append(frame);
    });
    await page.frameLocator('iframe').getByText('Sandbox ready').waitFor();
    // Real HTML fullscreen must resolve on the isolated test origin. Media
    // permission remains denied; enabling fullscreen is not a general grant.
    await page.locator('#root').evaluate((el) => el.requestFullscreen());
    assert.equal(await page.evaluate(() => document.fullscreenElement?.id), 'root');
    await page.evaluate(() => document.exitFullscreen());
    assert.equal(await page.evaluate(() => document.fullscreenElement), null);
    assert.equal(
      await page.evaluate(
        async () => (await navigator.permissions.query({ name: 'camera' })).state,
      ),
      'denied',
    );
  };
  const summary = await runPlan(
    { pages: [{ definition, variants: variantsFor(definition, options) }] },
    options,
  );
  assert.equal(summary.status, 'failed');
  assert.equal(summary.variants.length, 4);
  for (const variant of summary.variants) {
    if (variant === summary.variants[0])
      assert.match(variant.errors.join('\n'), /intentional scenario failure/);
    else assert.equal(variant.status, 'passed', JSON.stringify(variant.errors));
    assert.ok(variant.screenshots.length);
    const png = await readFile(path.join(summary.evidence, variant.screenshots[0]));
    assert.deepEqual(
      { width: png.readUInt32BE(16), height: png.readUInt32BE(20) },
      variant.viewport,
    );
  }
  assert.ok(summary.overviews.length);
  for (const overview of summary.overviews) assert.ok(existsSync(overview));
  assert.equal(summary.cleanup.scratchRemoved, true);
  assert.ok(shutdowns.length > 1);
  assert.ok(summary.timings.closeMs >= Math.floor(shutdowns.reduce((a, b) => a + b, 0)) - shutdowns.length,
    'closeMs includes all real Electron shutdowns, allowing per-measurement rounding');
});

// #10254: previous interrupt tests only stopped an already-published runtime.
// Hold the second real launch's result at the asynchronous process boundary;
// runPlan must not finish/delete its profile while that owned process is pending.
// Dedicated Electron E2E tier: a controlled Node clock advances timeout/settling
// deadlines while process launch, IPC and filesystem cleanup remain real.
test('timeout and interrupt wait for an in-flight Electron relaunch', async (t) => {
  for (const mode of ['interrupt', 'timeout']) {
    const file = await entry(`relaunch-${mode}`, 'mountPage({ render: () => <div>Ready</div> });');
    const options = parseOptions(['--entry', file, '--theme', 'all', '--json']);
    const definition = adhocPage(file);
    const controller = new AbortController();
    const held = Promise.withResolvers();
    const gate = Promise.withResolvers();
    const runtimes = [];
    const children = [];
    let clockActive = false;
    const resetClock = () => {
      if (!clockActive) return;
      t.mock.timers.reset();
      syncBuiltinESMExports();
      clockActive = false;
    };
    let checks = 0;
    definition.check = async () => {
      checks++;
      if (checks !== 1) return;
      // The first variant already has a native deadline. Keep its cancellation
      // working when the next variant switches to controlled numeric timer IDs.
      const clearNative = globalThis.clearTimeout;
      t.mock.timers.enable({ apis: ['setTimeout'] });
      clockActive = true;
      syncBuiltinESMExports();
      const clearControlled = globalThis.clearTimeout;
      globalThis.clearTimeout = timer => typeof timer === 'object'
        ? clearNative(timer) : clearControlled(timer);
    };
    const launch = _electron.launch.bind(_electron);
    const mocked = t.mock.method(_electron, 'launch', async (launchOptions) => {
      const runtime = await launch(launchOptions);
      runtimes.push(runtime);
      children.push(runtime.process());
      if (runtimes.length === 2) {
        held.resolve(launchOptions.env.CINDY_UI_PROFILE);
        await gate.promise;
      }
      return runtime;
    });
    const running = runPlan(
      { pages: [{ definition, variants: variantsFor(definition, options) }] }, options, controller.signal,
    );
    let finished = false;
    void running.then(() => { finished = true; });
    try {
      const profile = await Promise.race([
        held.promise,
        running.then(() => { throw new Error('run ended before the second launch'); }),
      ]);
      if (mode === 'interrupt') controller.abort(new Error('selftest interrupt during relaunch'));
      else t.mock.timers.tick(options.timeout);
      await nextTurn();
      t.mock.timers.tick(Math.min(options.timeout, 10000) + 2000);
      await nextTurn();
      assert.equal(finished, false, 'cleanup waits for the owned in-flight launch');
      assert.ok(existsSync(profile), 'the live process keeps its profile until shutdown');
      resetClock();
      gate.resolve();
      const summary = await running;
      assert.equal(summary.status, 'failed');
      assert.equal(summary.variants.length, 2, 'no later variant or overview starts');
      assert.equal(checks, 1, 'the abandoned launch cannot execute its scenario');
      assert.equal(summary.cleanup.runtimeClosed, true);
      assert.equal(summary.cleanup.scratchRemoved, true);
      assert.equal(existsSync(profile), false);
      for (const child of children) {
        assert.ok(child.exitCode !== null || child.signalCode !== null, `Electron ${child.pid} exited`);
      }
      t.diagnostic(JSON.stringify({ mode, pids: children.map(child => child.pid), cleanup: summary.cleanup }));
    } finally {
      // The red regression must also close the real process it deliberately withheld.
      resetClock();
      controller.abort();
      gate.resolve();
      await running;
      await Promise.all(runtimes.map(runtime => runtime.close().catch(() => {})));
      mocked.mock.restore();
    }
  }
});

// Scenario-only controls (e.g. "Finish fixture") showed up in PR screenshots. Captures hide
// `data-ui-page-control` elements while the check can still click them. Electron tier.
test('captures leave out scenario controls that the check still uses', async () => {
  const file = await entry(
    'controls',
    `mountPage({ cases: ['plain', 'control'], render: (ctx) => <div>Ready{ctx.case === 'control' &&
      <button data-ui-page-control style={{ position: 'absolute', top: 0, left: 0 }}
        onClick={(event) => { event.currentTarget.dataset.clicked = '1'; }}>Finish</button>}</div> });`,
  );
  const options = parseOptions(['--entry', file, '--case', 'all', '--json']);
  const definition = adhocPage(file);
  definition.check = async (page, ui) => {
    if (ui.case !== 'control') return;
    await page.getByRole('button', { name: 'Finish' }).click();
    assert.equal(await page.locator('[data-clicked]').count(), 1);
  };
  const summary = await runPlan(
    { pages: [{ definition, variants: variantsFor(definition, options) }] },
    options,
  );
  assert.equal(summary.status, 'passed', JSON.stringify(summary.variants.map((v) => v.errors)));
  const [plain, control] = await Promise.all(
    summary.variants.map((variant) =>
      readFile(path.join(summary.evidence, variant.screenshots[0])),
    ),
  );
  assert.ok(plain.equals(control));
});

// The PR body used to embed every overview. It now carries only captures whose before and
// after differ, as before | after pairs.
test('PR screenshots keep only changed captures as before/after pairs', async () => {
  const evidence = await mkdtemp(path.join(dir, 'pr-shots-'));
  const variants = [];
  for (const theme of ['light', 'dark'])
    for (const name of ['a', 'b', 'c']) {
      const id = `p.${name}.${theme}.zh-CN.720x600`;
      for (const role of ['before', 'after']) {
        const shots = [];
        for (const capture of ['initial', 'final']) {
          const rel = `${id}/${role === 'before' ? 'before/' : ''}${capture}.png`;
          await mkdir(path.dirname(path.join(evidence, rel)), { recursive: true });
          // Case a is unchanged; b and c differ at both captures.
          await writeFile(path.join(evidence, rel), name === 'a' ? capture : `${role}-${capture}`);
          shots.push(rel);
        }
        variants.push({
          id,
          role,
          page: 'p',
          case: name,
          theme,
          locale: 'zh-CN',
          viewport: { width: 720, height: 600 },
          screenshots: shots,
          focus: [],
        });
      }
    }
  const summary = { compare: { ref: 'main' }, variants };
  const rows = await prShots(summary, evidence);
  // Case a is identical on both sides and drops out; nothing is capped.
  assert.deepEqual(
    rows.map((row) => `${row.title} ${row.subtitle.split(' · ')[0]}`),
    ['light', 'dark'].flatMap((theme) =>
      ['b', 'c'].flatMap((name) => [`${name} · initial ${theme}`, `${name} · final ${theme}`]),
    ),
  );
  assert.deepEqual(
    rows[1].columns.map((column) => column.file),
    ['p.b.light.zh-CN.720x600/before/final.png', 'p.b.light.zh-CN.720x600/final.png'],
  );
  // A crop that exists on one side only must not be paired with the other side's full page.
  const mixed = structuredClone(variants);
  const lone = mixed.find((v) => v.role === 'after' && v.case === 'b' && v.theme === 'light');
  lone.focus = [{ capture: 'final', file: 'p.b.light.zh-CN.720x600/final.focus.png' }];
  await writeFile(path.join(evidence, lone.focus[0].file), 'crop');
  const final = (await prShots({ ...summary, variants: mixed }, evidence)).find(
    (row) => row.title === 'b · final' && row.subtitle.startsWith('light'),
  );
  assert.deepEqual(
    final.columns.map((column) => column.file),
    ['p.b.light.zh-CN.720x600/before/final.png', 'p.b.light.zh-CN.720x600/final.png'],
  );
  const plain = await prShots({ variants }, evidence, { cases: ['a'] });
  assert.deepEqual(
    plain.map((row) => row.columns.map((column) => column.label)),
    [['Light', 'Dark']],
  );
});

// #7395 extended UI regression: the idle editor installs a 900x400 CDP
// override. The next theme must return to its declared native 900x700 viewport.
// The existing viewport test never resizes within a scenario. Electron tier.
test('a scenario viewport resize does not leak into the next theme', async () => {
  const { code, stdout } = await run([
    '--page', 'region-capture', '--case', 'idle', '--theme', 'all', '--json',
  ]);
  const summary = JSON.parse(stdout);
  assert.equal(code, 0, JSON.stringify(summary.variants.map((v) => v.errors)));
  assert.equal(summary.variants.length, 2);
  assert.ok(summary.variants.every((v) => v.status === 'passed'));
  assert.equal(summary.cleanup.runtimeClosed, true);
});

test('a page that never mounts fails at the timeout and leaves no runtime behind', async () => {
  const file = await entry('stuck', `export {};\n`);
  const started = Date.now();
  const { code, stdout } = await run(['--entry', file, '--json', '--timeout', '1000']);
  assert.equal(code, 1);
  assert.match(
    JSON.parse(stdout).variants[0].errors.join('\n'),
    /mountPage\(\) never finished|timed out/,
  );
  assert.ok(Date.now() - started < 15000);
  assert.equal(leftoverRunners(), '');
});

// Windows has no POSIX signals: a child killed with 'SIGINT' is terminated outright, so the
// CLI's own interrupt handling cannot be observed from here.
test(
  'an interrupt still writes the summary and stops the runtime',
  {
    skip: process.platform === 'win32' && 'Windows cannot deliver SIGINT to the child',
  },
  async () => {
    // Never mounts, so the run is still waiting when the interrupt arrives.
    const file = await entry('waiting', `export {};\n`);
    const { code, stdout } = await run(['--entry', file, '--timeout', '60000'], {
      interruptWhenRunning: true,
    });
    assert.equal(code, 1);
    const summaryFile = /summary:\s+(\S+)/.exec(stdout)?.[1];
    assert.ok(summaryFile, stdout);
    const summary = JSON.parse(await readFile(summaryFile, 'utf8'));
    assert.match(summary.errors.join('\n'), /用户中断/);
    assert.equal(leftoverRunners(), '');
  },
);

// Old previews have no owner identity; age alone cannot prove that their files are unused.
// Integration tier: sweepScratch must preserve an old legacy directory and a live runner.
test('scratch sweep preserves legacy previews and live runners', async () => {
  const tmp = await mkdtemp(path.join(dir, 'scratch-sweep-'));
  const legacy = path.join(tmp, 'cindy-ui-check-AbCdEf');
  const live = path.join(tmp, `cindy-ui-check-${process.pid}-AbCdEf`);
  for (const folder of [legacy, live]) {
    await mkdir(folder);
    await writeFile(path.join(folder, 'preview.html'), 'still open');
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await utimes(folder, old, old);
  }
  await sweepScratch(tmp);
  for (const folder of [legacy, live])
    assert.equal(await readFile(path.join(folder, 'preview.html'), 'utf8'), 'still open');
});

// A runner killed outright (stopped task, tool timeout) runs no cleanup at all. Its hidden
// Electron window used to stay for days and its scratch folder was never removed.
test(
  'a runner killed outright leaves no Electron or scratch folder behind',
  { skip: process.platform === 'win32' && 'finds the runtime with pgrep' },
  async (t) => {
    const file = await entry('killed', `export {};\n`);
    const child = spawn(process.execPath, [cli, '--entry', file, '--timeout', '60000'], {
      env: { ...process.env, NODE_DEBUG: '', CINDY_UI_PROGRESS: '1' },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    const exited = new Promise((resolve) => child.on('exit', resolve));
    const electron = new Set();
    const ownedElectron = () => {
      try {
        const args = ['-P', String(child.pid), '-f', 'ui-page/electron.cjs'];
        return execFileSync('pgrep', args, { encoding: 'utf8' })
          .trim()
          .split('\n')
          .map(Number);
      } catch (error) {
        if (error.status === 1) return [];
        throw error;
      }
    };
    // Cleanup is independent of the watchdog and sweep under test, even on a failed assertion.
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        for (const pid of ownedElectron()) electron.add(pid);
        child.kill('SIGKILL');
      }
      await exited;
      for (const pid of electron) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch (error) {
          if (error.code !== 'ESRCH') throw error;
        }
      }
      // Wait for process exit before removing its profile, without the production watchdog.
      const deadline = Date.now() + 5000;
      while ([...electron].some(alive) && Date.now() < deadline) await delay(50);
      for (const name of await readdir(os.tmpdir()))
        if (name.startsWith(`cindy-ui-check-${child.pid}-`))
          await rm(path.join(os.tmpdir(), name), { recursive: true, force: true, maxRetries: 3 });
    });
    const alive = (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        return error.code !== 'ESRCH';
      }
    };
    let stderr = '';
    await new Promise((resolve, reject) => {
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
        if (/^UI_VARIANT /m.test(stderr)) resolve();
      });
      child.on('exit', () => reject(new Error(`runner ended before its variant ran:\n${stderr}`)));
    });
    for (const pid of ownedElectron()) electron.add(pid);
    assert.ok(electron.size, 'the runner owns an Electron process');
    const tmp = os.tmpdir();
    const scratch = (await readdir(tmp))
      .filter((name) => name.startsWith(`cindy-ui-check-${child.pid}-`))
      .map((name) => path.join(tmp, name));
    assert.equal(scratch.length, 1, 'the scratch folder names its runner');
    child.kill('SIGKILL');
    await exited;
    const deadline = Date.now() + 10000;
    while ([...electron].some(alive) && Date.now() < deadline) await delay(200);
    assert.deepEqual([...electron].filter(alive), [], 'Electron quits once its runner is gone');
    await sweepScratch();
    assert.equal(existsSync(scratch[0]), false, "the next run removes the dead runner's scratch");
  },
);

// UI integration tier: Kimi's quota warning uses the existing accessible-only
// label. The audit must distinguish it from an actually clipped visible label.
test('clipping audit ignores accessible-only text but retains visible clipping warnings', async () => {
  const file = await entry('accessible-clipping', `mountPage({render:()=> <main>
    <span className="sr-only">Accessible quota warning</span>
    <span style={{display:'block',width:20,overflow:'hidden',whiteSpace:'nowrap'}}>Visible quota warning clipped</span>
  </main>});`);
  const result = await run(['--entry', file, '--json']);
  assert.equal(result.code, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  const warnings = report.variants.flatMap(variant => variant.warnings);
  assert.ok(warnings.some(warning => warning.includes('Visible quota warning clipped')));
  assert.ok(!warnings.some(warning => warning.includes('Accessible quota warning')));
});

test('button audit warns on overflowing or wrapped fixed-height buttons and passes truncated ones', async () => {
  const file = await entry('button-overflow-audit', `mountPage({render:()=> <main style={{width:140}}>
    <button type="button" className="cindy-button inline-flex h-9 w-full items-center justify-center whitespace-nowrap rounded-full px-6 text-13">
      Import from local apps overflowing
    </button>
    <button type="button" className="cindy-button inline-flex h-9 w-full min-w-0 items-center justify-center whitespace-nowrap rounded-full px-3 text-13" title="Import from local apps truncated">
      <span className="min-w-0 truncate">Import from local apps truncated</span>
    </button>
    <button type="button" className="cindy-button inline-flex h-9 w-full items-center justify-center whitespace-normal rounded-full px-3 text-13">
      Wrapped fixed-height button label
    </button>
    <button type="button" className="cindy-button inline-flex h-auto min-h-9 w-full items-center justify-center whitespace-normal rounded-full px-3 py-1.5 text-13">
      Adaptive multiline button label that grows vertically
    </button>
  </main>});`);
  const result = await run(['--entry', file, '--json']);
  assert.equal(result.code, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  const warnings = report.variants.flatMap(variant => variant.warnings);
  assert.ok(warnings.some(warning => warning.includes('button overflow-x') && warning.includes('Import from local apps overflowing')));
  assert.ok(!warnings.some(warning => warning.includes('Import from local apps truncated')));
  assert.ok(warnings.some(warning => warning.includes('button ') && warning.includes('wrapped') && warning.includes('Wrapped fixed-height button label')));
  assert.ok(!warnings.some(warning => warning.includes('Adaptive multiline button label')));
});

// UI integration tier: multi-stage `--compare` overviews previously flattened all stages
// into one 6–9 column strip with a hardcoded 440px img height and 1x scale, making text
// unreadable. Verify 2-column before/after pairs, natural aspect ratio, visual-row paging,
// and real 2x Retina PNG output through the CLI.
test('overview layout keeps 2-column before/after pairs, natural height, and visual-row paging', () => {
  const makeCompareRow = (index) => ({
    title: `providers · case-${index}`,
    subtitle: 'light · en · 1280×760',
    status: 'passed',
    warnings: 0,
    compare: true,
    viewportWidth: 1280,
    pairs: [
      [
        { src: `v${index}/before/initial.png`, label: 'initial · origin/main' },
        { src: `v${index}/initial.png`, label: 'initial · now' },
      ],
      [
        { src: `v${index}/before/final.png`, label: 'final · origin/main' },
        { src: `v${index}/final.png`, label: 'final · now' },
      ],
      [{ src: `v${index}/new-only.png`, label: 'new-only · now' }],
    ],
  });
  const rows = Array.from({ length: 6 }, (_, index) => makeCompareRow(index));
  const chunks = chunkOverviewRows(rows);
  assert.deepEqual(
    chunks.map((chunk) => chunk.length),
    [2, 2, 2],
    '6 variants × 3 compare pairs split into 3 sheets of 6 visual rows each',
  );
  const html = overviewHtml(chunks[0]);
  assert.match(html, /\.pair\{display:grid;grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/);
  assert.doesNotMatch(html, /height:440px/);
  assert.match(html, /height:auto/);
  assert.match(html, /<div class="pair"><figure class="empty" aria-hidden="true"><\/figure><figure><figcaption>new-only · now<\/figcaption>/);
});

test('overview pages split a single long variant without losing its title, order, or columns', () => {
  for (const { compare, viewportWidth, columns, pairsPerPage } of [
    { compare: true, viewportWidth: 760, columns: 2, pairsPerPage: 6 },
    { compare: false, viewportWidth: 1280, columns: 2, pairsPerPage: 12 },
    { compare: false, viewportWidth: 760, columns: 3, pairsPerPage: 18 },
  ]) {
    const pairs = Array.from({ length: pairsPerPage + 1 }, (_, index) => [
      ...(compare && index < pairsPerPage ? [{ src: 'before/step-' + index + '.png', label: 'before ' + index }] : []),
      { src: 'step-' + index + '.png', label: 'now ' + index },
    ]);
    const row = { title: 'chat-bidi · lists', compare, viewportWidth, pairs };
    const pages = chunkOverviewRows([row]);
    assert.deepEqual(pages.map(([part]) => part.pairs), [pairs.slice(0, pairsPerPage), pairs.slice(pairsPerPage)]);
    const continuation = overviewHtml(pages[1]);
    assert.match(continuation, /chat-bidi · lists/);
    if (compare) {
      assert.ok(continuation.includes('<div class="pair"><figure class="empty" aria-hidden="true"></figure><figure>'));
    } else {
      assert.ok(continuation.includes('grid-template-columns:repeat(' + columns + ',minmax(0,1fr))'));
    }
  }
});

test('overview.png renders at 2x Retina width without giant vertical whitespace', async () => {
  const file = await entry('overview-retina', `mountPage({render:()=> <main className="p-6 text-14">Readable overview check</main>});`);
  const result = await run(['--entry', file, '--viewport', '1280x760', '--json']);
  assert.equal(result.code, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.ok(report.overview && existsSync(report.overview));
  const png = await readFile(report.overview);
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  assert.equal(width, 3200, '1600px overview viewport renders at 2x device scale');
  assert.ok(height > 800 && height < 2000, `expected compact natural height at 2x, got ${height}`);
});
