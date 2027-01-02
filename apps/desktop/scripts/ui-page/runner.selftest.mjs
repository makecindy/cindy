import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises';
import { _electron } from 'playwright-core';
import {
  browserPath,
  chunkOverviewRows,
  createPreviewCapture,
  overviewCaptureScale,
  overviewHtml,
  runPlan,
  sweepScratch,
} from './run.mjs';
import { adhocPage, loadPages } from './registry.mjs';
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

test('loads the real endpoint adapter without manifest bootstrap configuration', async () => {
  const endpoints = fileURLToPath(new URL('../../src/shared/endpoints.ts', import.meta.url));
  const file = await entry('manifest-env', `
import { ENDPOINT_MANIFEST_BASE_URL, ENDPOINT_MANIFEST_PEER_BASE_URL } from ${JSON.stringify(endpoints)};
if (ENDPOINT_MANIFEST_BASE_URL !== '' || ENDPOINT_MANIFEST_PEER_BASE_URL !== '') throw new Error('Fixture endpoints must remain unset');
mountPage({ render: () => <div>Endpoint adapter ready</div> });`);
  const result = await run(['--entry', file, '--theme', 'light', '--json']);
  assert.equal(result.code, 0, result.stderr + result.stdout);
});

test('runs a secure UI page with native crypto.randomUUID', async () => {
  const file = await entry('web-crypto', `
const id = crypto.randomUUID();
if (!window.isSecureContext || !id) throw new Error('Missing secure UI page context');
mountPage({ render: () => <div>Web Crypto ready</div> });`);
  const result = await run(['--entry', file, '--theme', 'light', '--json']);
  assert.equal(result.code, 0, result.stderr + result.stdout);
});

async function checkWorker(declaration) {
  const value = path.join(dir, 'worker-value.ts');
  const worker = path.join(dir, 'sample.worker.ts');
  await writeFile(value, 'export const value = 17;');
  await writeFile(worker, `import { value } from './worker-value';
self.onmessage = ({ data }) => {
  if (typeof document !== 'undefined') throw new Error('Worker ran on the page');
  data[0] += value;
  self.postMessage(data, [data.buffer]);
};`);
  const file = await entry('worker', `${declaration}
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
  assert.ok(scanned.inputs.includes(worker));
  assert.ok(scanned.inputs.includes(value));
  const bundle = await buildPage(definition);
  const alternate = await buildPage(definition, {
    has: file => file === value,
    get: file => file === value ? 'export const value = 18;' : undefined,
    resolve: () => undefined,
  });
  assert.notEqual(bundle.fingerprints.get(value), alternate.fingerprints.get(value));
  assert.notEqual(bundle.bundleDigest, alternate.bundleDigest);
  const result = await run(['--entry', file, '--theme', 'light', '--json']);
  assert.equal(result.code, 0, result.stderr + result.stdout);
}

test('bundles a real worker and tracks its transitive sources for compare and changed scans', () =>
  checkWorker(`import SampleWorker from './sample.worker.ts?worker';
const worker = new SampleWorker();`));

test('bundles a real worker from a static module URL and tracks its transitive sources', () =>
  checkWorker(`const worker = new Worker(new URL('./sample.worker.ts', import.meta.url), { type: 'module' });`));

test('Chromium settings search script fits the 100 MiB DevTools pipe after base64 encoding', async () => {
  const pages = await loadPages();
  const bundle = await buildPage(pages['settings-search'], undefined, 'chromium');
  const bytes = bundle.files.get('/page.js').body.byteLength;
  const encodedBytes = 4 * Math.ceil(bytes / 3);
  assert.ok(encodedBytes < 100 * 1024 * 1024, `page.js needs ${encodedBytes} bytes before protocol headers`);
});

test('ignores worker-like text and non-module or unrelated URLs', async () => {
  const ignored = path.join(dir, 'ignored.worker.ts');
  await writeFile(ignored, 'self.onmessage = () => self.postMessage(1);');
  const file = await entry('other-urls', `
const text = "new Worker(new URL('./ignored.worker.ts', import.meta.url), { type: 'module' })";
export const asset = new URL('./asset.worker.ts', import.meta.url);
export const classic = () => new Worker(new URL('./classic.worker.ts', import.meta.url));
export const outside = () => new Worker(new URL('../outside.worker.ts', import.meta.url), { type: 'module' });
export const ordinary = () => new Worker(new URL('./ordinary.ts', import.meta.url), { type: 'module' });
export const other = () => new Worker(new URL('./other.worker.ts', location.href), { type: 'module' });
export const remote = () => new Worker(new URL('https://example.invalid/remote.worker.ts', import.meta.url), { type: 'module' });
export const dynamic = path => new Worker(new URL(path, import.meta.url), { type: 'module' });
mountPage({ render: () => <div>{text}</div> });`);
  const scanned = await scanPage(adhocPage(file));
  assert.ok(scanned.inputs.includes(file));
  assert.ok(!scanned.inputs.includes(ignored));
});

test('resolves only global Worker and URL constructors in the same module', async () => {
  const local = path.join(dir, 'local.worker.ts');
  const global = path.join(dir, 'global.worker.ts');
  await writeFile(local, 'self.postMessage(1);');
  await writeFile(global, 'self.postMessage(2);');
  const file = path.join(dir, 'constructors.ts');
  await writeFile(file, `
export function customWorker() {
  class Worker { constructor(public url: URL, public options: object) {} }
  return new Worker(new URL('./local.worker.ts', import.meta.url), { type: 'module' });
}
export const customURL = (URL: typeof globalThis.URL) =>
  new Worker(new URL('./local.worker.ts', import.meta.url), { type: 'module' });
export const standard = () => new Worker(new URL('./global.worker.ts', import.meta.url), { type: 'module' });`);
  const { inputs } = await scanPage(adhocPage(file));
  assert.ok(inputs.includes(global));
  assert.ok(!inputs.includes(local));
});

test('requires an exact in-scope file for static worker URLs', async () => {
  const source = path.join(dir, 'worker-source');
  const sibling = path.join(dir, 'worker-sibling');
  await mkdir(source);
  await mkdir(sibling);
  await symlink(sibling, path.join(source, 'linked'), 'junction');
  const outside = path.join(sibling, 'outside.worker.ts');
  const fallback = path.join(source, 'fallback.worker.ts');
  await writeFile(outside, 'self.postMessage(1);');
  await writeFile(fallback, 'self.postMessage(2);');
  const file = path.join(source, 'paths.ts');
  await writeFile(file, `
export const direct = () => new Worker(new URL('./linked/outside.worker.ts', import.meta.url), { type: 'module' });
export const indirect = () => new Worker(new URL('./linked/outside.worker.js', import.meta.url), { type: 'module' });
export const other = () => new Worker(new URL('./fallback.worker.js', import.meta.url), { type: 'module' });`);
  const { inputs } = await scanPage(adhocPage(file));
  assert.ok(!inputs.includes(outside));
  assert.ok(!inputs.includes(fallback));
});

test('tracks a worker and its dependencies through a linked base directory', async () => {
  const source = path.join(dir, 'worker-base');
  const linked = path.join(dir, 'worker-alias');
  await mkdir(source);
  await symlink(source, linked, 'junction');
  const worker = path.join(source, 'local.worker.ts');
  const value = path.join(source, 'value.ts');
  const content = "new Worker(new URL('./local.worker.ts', import.meta.url), { type: 'module' });";
  await writeFile(value, 'export const value = 17;');
  await writeFile(worker, "import { value } from './value'; self.postMessage(value);");
  const file = path.join(linked, 'start.ts');
  await writeFile(file, content);
  const scanned = await scanPage(adhocPage(file));
  assert.ok(scanned.inputs.includes(worker));
  assert.ok(scanned.inputs.includes(value));

  const main = path.join(dir, 'linked-comparison.ts');
  await writeFile(main, "import './worker-alias/start';");
  const old = path.join(linked, 'start.tsx');
  const bundle = await buildPage(adhocPage(main), {
    has: file => file === old,
    get: file => file === old ? content : undefined,
    resolve: candidate => candidate + '.tsx' === old ? old : undefined,
  });
  assert.ok(bundle.inputs.includes(old));
  assert.ok(bundle.inputs.includes(worker));
  assert.ok(bundle.inputs.includes(value));
});

test('uses the exact static worker from the comparison snapshot', async () => {
  const file = path.join(dir, 'comparison.ts');
  const old = path.join(dir, 'before.worker.js');
  const current = path.join(dir, 'before.worker.ts');
  await writeFile(current, 'self.postMessage(1);');
  await writeFile(file, "new Worker(new URL('./before.worker.js', import.meta.url), { type: 'module' });");
  const bundle = await buildPage(adhocPage(file), {
    has: file => file === old,
    get: file => file === old ? 'self.postMessage(2);' : undefined,
    resolve: () => undefined,
  });
  assert.ok(bundle.inputs.includes(old));
  assert.ok(!bundle.inputs.includes(current));
});

test('loads PDF URL assets as real workers and tracks URL asset changes', async () => {
  const inlineCss = path.join(dir, 'card.css');
  await writeFile(inlineCss, '.card { display: flex; }');
  const asset = path.join(dir, 'url-asset.mjs');
  const original = 'export const value = 17; self.onmessage = () => self.postMessage(value);';
  const changed = 'export const value = 18; self.onmessage = () => self.postMessage(value);';
  await writeFile(asset, original);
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

test('loads same-origin and blob GLB URL assets under the isolated CSP in both engines', async () => {
  const asset = path.join(dir, 'model.glb');
  const glb = Buffer.alloc(12);
  glb.write('glTF', 0, 'ascii');
  glb.writeUInt32LE(2, 4);
  glb.writeUInt32LE(glb.length, 8);
  await writeFile(asset, glb);
  const file = await entry('glb-url', [
    "const modelUrl = new URL('./model.glb', import.meta.url).href;",
    'const response = await fetch(modelUrl);',
    "if (response.status !== 200 || response.headers.get('content-type') !== 'model/gltf-binary')",
    "  throw new Error('GLB same-origin response was not served with its binary MIME type');",
    'const bytes = new Uint8Array(await response.arrayBuffer());',
    "if (new TextDecoder().decode(bytes.slice(0, 4)) !== 'glTF' || bytes[4] !== 2)",
    "  throw new Error('GLB response body was not preserved');",
    "const blobUrl = URL.createObjectURL(new Blob([bytes], { type: 'model/gltf-binary' }));",
    'const blobResponse = await fetch(blobUrl);',
    "if (blobResponse.status !== 200 || (await blobResponse.arrayBuffer()).byteLength !== 12)",
    "  throw new Error('GLB blob response was not readable');",
    'URL.revokeObjectURL(blobUrl);',
    "mountPage({ render: () => <div>GLB asset ready</div> });",
  ].join('\n'));
  const definition = adhocPage(file);
  const bundle = await buildPage(definition);
  const emitted = [...bundle.files].find(([url]) => url.endsWith('.glb'));
  assert.ok(emitted, 'GLB asset was not emitted');
  assert.equal(emitted[1].contentType, 'model/gltf-binary');
  for (const engine of ['electron', 'chromium']) {
    const result = await run(['--entry', file, '--theme', 'light', '--engine', engine, '--json']);
    assert.equal(result.code, 0, engine + ': ' + result.stderr + result.stdout);
  }
});

test('loads eager default globs and preserves compare membership', async () => {
  const first = path.join(dir, 'one.settings-search.ts');
  const added = path.join(dir, 'two.settings-search.ts');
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
  assert.equal(byCase.ok.screenshots[0], `${byCase.ok.id}/initial.png`);
  assert.ok(existsSync(path.join(summary.evidence, byCase.ok.screenshots[0])));
  assert.match(byCase.throws.errors.join('\n'), /selftest render failure/);
  assert.match(byCase.network.errors.join('\n'), /example\.com/);
  assert.match(byCase.mutation.errors.join('\n'), /maker\.send/);
  assert.equal(byCase.missing.status, 'passed');
  assert.ok(byCase.missing.hostMissing.some((key) => key.startsWith('selftest')));
  assert.match(byCase['raw-key'].errors.join('\n'), /bots\.list\.startChat, bots\.send$/m);
  assert.ok(existsSync(path.join(summary.evidence, 'summary.json')));
  assert.match(await readFile(summary.pr, 'utf8'), /未通过：`entry\.throws\./);
});

test('ad-hoc case discovery keeps a later default paired with its rendered content and captures', async () => {
  const file = await entry(
    'mounted-default',
    `mountPage({
      cases: ['plain', 'default'],
      render: (ctx) => <div data-case={ctx.case}>{ctx.case}</div>,
    });`,
  );
  const options = parseOptions([
    '--entry', file, '--case', 'all', '--theme', 'all', '--focus', '[data-case]', '--output', dir,
  ]);
  const definition = adhocPage(file);
  definition.check = async (page, ui) => {
    assert.equal(await page.locator('[data-case]').textContent(), ui.case);
    assert.deepEqual(await page.evaluate(() => {
      const prior = [localStorage.getItem('marker'), document.cookie, Boolean(window.pageLeak)];
      localStorage.setItem('marker', 'set');
      document.cookie = 'marker=set; SameSite=Strict';
      return prior;
    }), [null, '', false]);
    await page.addInitScript(() => { window.pageLeak = true; });
  };
  const summary = await runPlan(
    { pages: [{ definition, variants: variantsFor(definition, options) }] },
    options,
  );
  assert.equal(summary.status, 'passed', JSON.stringify(summary.variants.map((v) => v.errors)));
  assert.equal(summary.electronLaunches, 1, 'one Electron process for all four windows and overview');
  assert.deepEqual(
    summary.variants.map((v) => [v.case, v.theme]),
    [['default', 'light'], ['default', 'dark'], ['plain', 'light'], ['plain', 'dark']],
  );
  for (const variant of summary.variants) {
    assert.equal(variant.screenshots[0], `${variant.id}/initial.png`);
    assert.equal(variant.focus[0]?.file, `${variant.id}/initial.focus.png`);
  }
});

test('multi-page checks preserve page and theme order without retaining bundles on the plan', async () => {
  const options = parseOptions(['--theme', 'all', '--output', dir]);
  const pages = [];
  for (const name of ['first', 'second']) {
    const file = await entry(name, `mountPage({ render: () => <main>${name}</main> });`);
    const definition = { ...adhocPage(file), name };
    definition.check = async (page) => {
      assert.equal(await page.locator('main').textContent(), name);
      assert.ok(pages.every(item => !Object.hasOwn(item, 'bundles')));
    };
    pages.push({ definition, variants: variantsFor(definition, options) });
  }
  const summary = await runPlan({ pages }, options);
  assert.equal(summary.status, 'passed', JSON.stringify([summary.errors, summary.variants.map(v => v.errors)]));
  assert.deepEqual(summary.pages.map(page => page.name), ['first', 'second']);
  assert.deepEqual(summary.variants.map(v => [v.page, v.theme]), [
    ['first', 'light'], ['first', 'dark'], ['second', 'light'], ['second', 'dark'],
  ]);
  assert.ok(summary.variants.every(v => v.screenshots.length > 0));
  assert.ok(summary.cleanup.runtimeClosed && summary.cleanup.scratchRemoved);
});

test('late ad-hoc case discovery preserves the theme after a failed start', async () => {
  const file = await entry(
    'late-discovery',
    "mountPage({ cases: ['default'], render: (ctx) => <div data-theme-name>{ctx.theme}</div> });",
  );
  const options = parseOptions(['--entry', file, '--case', 'all', '--theme', 'all', '--output', dir]);
  const definition = adhocPage(file);
  definition.ready = async (page) => {
    if ((await page.locator('[data-theme-name]').textContent()) === 'light')
      throw new Error('light startup failed');
  };
  const variants = variantsFor(definition, options);
  const [light, dark] = variants.map((variant) => variant.id);
  const summary = await runPlan({ pages: [{ definition, variants }] }, options);
  assert.deepEqual(
    summary.variants.map((v) => [v.id, v.theme, v.status]),
    [[light, 'light', 'failed'], [dark, 'dark', 'passed']],
  );
  assert.match(summary.variants[0].errors.join('\n'), /light startup failed/);
  assert.equal(summary.variants[1].screenshots[0], `${dark}/initial.png`);
});

test('Electron uses an isolated home alongside its profile until the run finishes', async (t) => {
  const file = await entry('isolated-home', 'mountPage({ render: () => <div>Ready</div> });');
  const options = parseOptions(['--entry', file, '--engine', 'electron', '--output', dir]);
  const definition = adhocPage(file);
  const launch = _electron.launch.bind(_electron);
  let runtime, home, profile;
  t.mock.method(_electron, 'launch', async (launchOptions) => {
    const { env } = launchOptions;
    home = env.HOME;
    profile = env.CINDY_UI_PROFILE;
    assert.equal(home, path.join(path.dirname(profile), 'home'));
    assert.deepEqual(await readdir(home), []);
    assert.equal(existsSync(profile), false);
    assert.equal(existsSync(env.CINDY_UI_BUNDLE_DIR), false);
    runtime = await launch(launchOptions);
    return runtime;
  });
  definition.check = async () => {
    const paths = await runtime.evaluate(({ app }) => ({
      home: process.env.HOME,
      userData: app.getPath('userData'),
      sessionData: app.getPath('sessionData'),
    }));
    assert.deepEqual(paths, { home, userData: profile, sessionData: profile });
    await writeFile(path.join(home, 'sentinel'), 'child', { flag: 'wx' });
  };
  const summary = await runPlan(
    { pages: [{ definition, variants: variantsFor(definition, options) }] },
    options,
  );
  assert.equal(summary.status, 'passed', JSON.stringify([summary.errors, summary.variants]));
  assert.equal(summary.cleanup.runtimeClosed, true);
  assert.equal(summary.cleanup.scratchRemoved, true);
  assert.equal(existsSync(home), false);
  assert.equal(existsSync(profile), false);
});

test('captures exact viewports and overviews in a hidden Electron window', async (t) => {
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
    definition.check = async (page) => {
      checks++;
      await page.context().addInitScript(() => { window.relaunchLeak = true; });
      if (checks !== 1) return;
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
      resetClock();
      controller.abort();
      gate.resolve();
      await running;
      await Promise.all(runtimes.map(runtime => runtime.close().catch(() => {})));
      mocked.mock.restore();
    }
  }
});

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

test('platform lists produce distinct variants, evidence groups and a single-platform preview', async () => {
  const file = await entry('matrix', 'mountPage({ render: () => <main>Ready</main> });');
  const definition = adhocPage(file);
  const variants = (...args) => variantsFor(definition, parseOptions(['--entry', file, ...args]));
  const [single] = variants('--platform', 'linux');
  assert.equal(single.platform, 'linux');
  assert.equal(single.id, variants()[0].id);
  assert.deepEqual(variants('--platform=linux,linux'), [single]);
  assert.throws(() => variants('--preview', '--platform', 'linux,darwin'), /single.*platform/);
  assert.throws(() => variants('--platform', 'linux,other'), /--platform/);
  const all = variants('--theme', 'all', '--platform', 'all');
  assert.deepEqual(all.map((v) => v.platform), ['darwin', 'win32', 'linux', 'darwin', 'win32', 'linux']);
  assert.equal(new Set(all.map((v) => v.id)).size, 6);
  const rows = await prShots({
    variants: all.map((v) => ({ ...v, role: 'after', screenshots: [v.id + '/final.png'] })),
  }, dir);
  assert.equal(rows.length, 3);
  assert.equal(new Set(rows.map((row) => row.subtitle)).size, 3);
  for (const row of rows) assert.deepEqual(row.columns.map((column) => column.theme), ['light', 'dark']);
});

test('explicit platform selections reach the page even when the fixture sets a host default', async () => {
  const file = await entry('platforms', `mountPage({
    host: { platform: 'darwin' },
    render: () => <main>{window.electronAPI.platform}</main>,
  });`);
  const options = parseOptions(['--entry', file, '--platform', 'win32,linux']);
  const definition = adhocPage(file);
  definition.check = async (page, ui) => {
    assert.equal(await page.getByRole('main').innerText(), ui.platform);
    assert.equal(await page.locator('html').getAttribute('data-platform'), ui.platform);
  };
  const summary = await runPlan(
    { pages: [{ definition, variants: variantsFor(definition, options) }] },
    options,
  );
  assert.equal(summary.status, 'passed', JSON.stringify(summary.variants.map((v) => v.errors)));
  assert.deepEqual(summary.variants.map((v) => v.platform), ['win32', 'linux']);
  assert.equal(new Set(summary.variants.flatMap((v) => v.screenshots)).size, 4);
});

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

test('a case timeout can extend the default variant timeout', async () => {
  const file = await entry('slow-case', 'mountPage({ render: () => <div>Ready</div> });');
  const options = parseOptions(['--entry', file, '--case', 'slow', '--json', '--timeout', '1000']);
  const definition = adhocPage(file);
  definition.cases = {
    default: { about: 'default' },
    slow: { about: 'slow case', timeout: 8000 },
  };
  definition.check = async (page) => {
    await page.waitForTimeout(1200);
  };
  const summary = await runPlan(
    { pages: [{ definition, variants: variantsFor(definition, options) }] },
    options,
  );
  assert.equal(summary.status, 'passed', JSON.stringify(summary.variants));
  assert.equal(summary.variants[0].status, 'passed');
});

test(
  'an interrupt still writes the summary and stops the runtime',
  {
    skip: process.platform === 'win32' && 'Windows cannot deliver SIGINT to the child',
  },
  async () => {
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

test('preview keeps the last five successful reload screenshots within one run', async (t) => {
  const evidence = await mkdtemp(path.join(dir, 'preview-'));
  const other = await mkdtemp(path.join(dir, 'preview-'));
  const page = { screenshot: async () => Buffer.from('shot') };
  const capture = createPreviewCapture(page, evidence);
  await createPreviewCapture(page, other)(1);
  const untouched = ['initial.png', 'notes.txt', 'reload-7.png'];
  for (const name of untouched) await writeFile(path.join(evidence, name), 'keep');
  const check = async (...numbers) => {
    const expected = [...untouched, ...numbers.map((n) => `reload-${n}.png`)];
    assert.deepEqual((await readdir(evidence)).sort(), expected.sort());
  };
  for (let n = 1; n <= 5; n++) await capture(n);
  await check(1, 2, 3, 4, 5);
  t.mock.method(page, 'screenshot', async () => {
    throw new Error('capture failed');
  }, { times: 1 });
  await assert.rejects(capture(6), /capture failed/);
  await assert.rejects(capture(7), { code: 'EEXIST' });
  await check(1, 2, 3, 4, 5);
  await capture(8);
  await check(2, 3, 4, 5, 8);
  for (let n = 9; n <= 13; n++) await capture(n);
  await check(9, 10, 11, 12, 13);
  for (const name of untouched)
    assert.equal(await readFile(path.join(evidence, name), 'utf8'), 'keep');
  assert.equal(await readFile(path.join(other, 'reload-1.png'), 'utf8'), 'shot');
});

test('missing or blocked old screenshots do not stop preview rotation', async (t) => {
  const evidence = await mkdtemp(path.join(dir, 'preview-'));
  const capture = createPreviewCapture({ screenshot: async () => Buffer.from('shot') }, evidence);
  const warn = t.mock.method(console, 'warn', () => {});
  for (let n = 1; n <= 5; n++) await capture(n);
  for (let n = 1; n <= 3; n++) {
    const file = path.join(evidence, `reload-${n}.png`);
    await rm(file);
    if (n > 1) await mkdir(file);
  }
  await capture(6);
  assert.equal(warn.mock.callCount(), 0);
  for (let n = 7; n <= 9; n++) await capture(n);
  assert.equal(warn.mock.callCount(), 1);
  assert.deepEqual(
    (await readdir(evidence)).sort(),
    [2, 3, 5, 6, 7, 8, 9].map((n) => `reload-${n}.png`),
  );
});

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

test('overview capture doubles 1x macOS output and caps the target height at 15000 pixels', () => {
  assert.deepEqual(overviewCaptureScale(7500, 1, 'darwin'), { clipScale: 2 });
  assert.deepEqual(overviewCaptureScale(7501, 1, 'darwin'), { clipScale: 1 });
  assert.deepEqual(overviewCaptureScale(7500, 2, 'darwin'), { scale: 'device' });
  assert.deepEqual(overviewCaptureScale(7501, 2, 'darwin'), { scale: 'css' });
  assert.deepEqual(overviewCaptureScale(7500, 2, 'win32'), { clipScale: 2 });
  assert.deepEqual(overviewCaptureScale(7501, 1, 'win32'), { clipScale: 1 });
  assert.deepEqual(overviewCaptureScale(7500, 2), { scale: 'device' });
  assert.deepEqual(overviewCaptureScale(7501, 2), { scale: 'css' });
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

test('browserPath prefers cached Playwright chrome-headless-shell on macOS only in headless mode', () => {
  const home = path.join(path.sep, 'Users', 'tester');
  const cacheDir = path.join(home, 'Library', 'Caches', 'ms-playwright');
  const olderShell = path.join(cacheDir, 'chromium_headless_shell-1180', 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell');
  const newerShell = path.join(cacheDir, 'chromium_headless_shell-1223', 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell');
  const desktopChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const existing = new Set([olderShell, newerShell, desktopChrome]);
  const baseOpts = {
    platform: 'darwin',
    env: {},
    homedir: home,
    arch: 'arm64',
    exists: (p) => existing.has(p),
    readdir: (d) => (d === cacheDir ? ['chromium_headless_shell-1180', 'chromium_headless_shell-1223'] : []),
    playwrightExecutablePath: () => path.join(cacheDir, 'chromium-9999', 'missing'),
  };

  assert.equal(browserPath(undefined, { ...baseOpts, headless: true }), newerShell);
  assert.equal(browserPath(undefined, { ...baseOpts, headless: false }), desktopChrome);
  assert.equal(browserPath('/custom/chrome', { ...baseOpts, headless: true }), '/custom/chrome');
});
