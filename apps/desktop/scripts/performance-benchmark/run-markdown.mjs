import { chromium } from 'playwright-core';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { buildPage, root } from '../ui-page/build.mjs';
import { pageResponse } from '../ui-page/run.mjs';
import { findBrowser } from './runner-helpers.mjs';
import definition from '../fixtures/markdown-render-benchmark/ui-page.mjs';

const shapes = { code: [30, 200, 800], table: [10, 80, 300], mermaid: [8, 32, 80] };
const args = process.argv.slice(2);
const values = {};
for (let i = 0; i < args.length; i += 2) {
  const key = args[i];
  if (!['--runs', '--warmups', '--out', '--browser', '--hardware-id', '--kind', '--count'].includes(key) || !args[i + 1] || args[i + 1].startsWith('--') || values[key] !== undefined) throw Error(`Invalid argument: ${key}`);
  values[key] = args[i + 1];
}
const runs = Number(values['--runs'] ?? 3);
const warmups = Number(values['--warmups'] ?? 1);
if (!Number.isInteger(runs) || runs < 3 || runs > 30 || !Number.isInteger(warmups) || warmups < 1 || warmups > 10) throw Error('runs must be 3–30 and warmups 1–10');
if (!/^[a-zA-Z0-9_-]{1,64}$/.test(values['--hardware-id'] ?? '')) throw Error('--hardware-id requires an anonymous alphanumeric label');
if (values['--kind'] && !Object.hasOwn(shapes, values['--kind'])) throw Error('Unknown --kind');
if (values['--count'] && (!values['--kind'] || !shapes[values['--kind']].includes(Number(values['--count'])))) throw Error('--count requires a listed --kind tier');
const selectedShapes = values['--kind'] ? { [values['--kind']]: values['--count'] ? [Number(values['--count'])] : shapes[values['--kind']] } : shapes;
function installedBrowser() {
  if (values['--browser']) return findBrowser(values['--browser'], '');
  // Prefer the package's matching Chromium when it exists. A machine may have
  // an older Playwright shell installed, which still works with the fixture;
  // record its actual runtime version in each manifest.
  const bundled = chromium.executablePath();
  if (existsSync(bundled)) return bundled;
  if (process.platform === 'win32') {
    const base = process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(process.env.LOCALAPPDATA || '', 'ms-playwright');
    if (existsSync(base)) {
      for (const name of readdirSync(base).filter(x => /^chromium_headless_shell-\d+$/.test(x)).sort((a, b) => Number(b.split('-').at(-1)) - Number(a.split('-').at(-1)))) {
        const shell = path.join(base, name, 'chrome-headless-shell-win64', 'chrome-headless-shell.exe');
        if (existsSync(shell)) return shell;
      }
    }
  }
  throw Error('No installed Chromium headless shell: pass --browser with an existing executable. No download or visible fallback.');
}
const executablePath = installedBrowser();
const out = values['--out'] ? path.resolve(values['--out']) : await mkdtemp(path.join(os.tmpdir(), 'cindy-markdown-render-'));
if (values['--out']) await mkdir(out, { recursive: false });
const digest = value => createHash('sha256').update(value).digest('hex');

function workload(kind, count) {
  if (kind === 'code') return ['```typescript', ...Array.from({ length: count }, (_, i) => `const row${i} = { index: ${i}, label: "fixed measurement ${i}" };`), '```'].join('\n');
  if (kind === 'table') return ['| Key | Label | Value | Status |', '| --- | --- | ---: | --- |', ...Array.from({ length: count }, (_, i) => `| row-${i} | fixed measurement ${i} | ${i * 17} | ready |`)].join('\n');
  return ['```mermaid', 'flowchart LR', ...Array.from({ length: count }, (_, i) => `N${i}["Node ${i}"] --> N${i + 1}["Node ${i + 1}"]`), '```'].join('\n');
}

// Serialized into the isolated Chromium page. Measures a first mount of the
// production MarkdownRenderer; no model, database or application window.
async function measure({ content, kind, count }) {
  const target = document.querySelector('[data-markdown-benchmark]');
  if (!target || !window.__markdownBenchmark) throw Error('Markdown fixture unavailable');
  const selector = kind === 'code' ? 'pre code' : kind === 'table' ? 'table tbody tr' : '[data-chat-mermaid] svg';
  const start = performance.now();
  let firstMutationMs = null;
  let readyMutationMs = null;
  let mutations = 0;
  const longTasks = [];
  const taskObserver = typeof PerformanceObserver === 'function' && PerformanceObserver.supportedEntryTypes.includes('longtask')
    ? new PerformanceObserver(list => longTasks.push(...list.getEntries().map(e => ({ startMs: e.startTime - start, durationMs: e.duration })))) : null;
  taskObserver?.observe({ type: 'longtask' });
  const observer = new MutationObserver(() => {
    mutations++;
    if (firstMutationMs === null) firstMutationMs = performance.now() - start;
    if (readyMutationMs === null && target.querySelector(selector)) readyMutationMs = performance.now() - start;
  });
  observer.observe(target, { subtree: true, childList: true, characterData: true });
  try {
    const before = performance.now();
    window.__markdownBenchmark.mount(content);
    const syncCommitMs = performance.now() - before;
    const deadline = performance.now() + 30000;
    while (readyMutationMs === null && performance.now() < deadline) await new Promise(r => setTimeout(r, 10));
    if (readyMutationMs === null) throw Error('Expected production Markdown DOM did not commit');
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    await new Promise(r => setTimeout(r, 60)); // allow longtask observer delivery
    const nodes = target.querySelectorAll(selector).length;
    if (kind === 'table' && nodes !== count) throw Error(`Table row count ${nodes} != ${count}`);
    if (kind === 'mermaid' && (nodes !== 1 || target.textContent?.includes('Render failed'))) throw Error('Mermaid SVG missing or failed');
    if (kind === 'code' && nodes !== 1) throw Error('Highlighted code block missing');
    return {
      syncCommitMs, firstMutationMs, readyMutationMs,
      settleMs: performance.now() - start, mutationBatches: mutations,
      longTasks: [...longTasks, ...(taskObserver?.takeRecords().map(e => ({ startMs: e.startTime - start, durationMs: e.duration })) ?? [])],
      longTaskSupported: !!taskObserver, nodes, documentVisible: document.visibilityState === 'visible',
    };
  } finally { observer.disconnect(); taskObserver?.disconnect(); }
}

let browser;
const index = { schemaVersion: 1, kind: 'cindy-markdown-render-benchmark', mode: 'headless-fixture', status: 'running', samples: [], failures: [], warmups, cleanup: { browserClosed: false } };
const save = () => writeFile(path.join(out, 'index.json'), JSON.stringify(index, null, 2));
try {
  const fixtureFile = fileURLToPath(new URL('../fixtures/markdown-render-benchmark/ui-page.mjs', import.meta.url));
  const bundle = await buildPage({ ...definition, dir: path.dirname(fixtureFile), file: fixtureFile });
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  browser = await chromium.launch({ executablePath, headless: true, timeout: 30000 });
  for (const [kind, counts] of Object.entries(selectedShapes)) for (const count of counts) {
    const content = workload(kind, count);
    const sourceHash = digest(content);
    for (let run = -warmups; run < runs; run++) {
      const sample = `${kind}-${count}-${run < 0 ? `warmup${-run}` : run + 1}`;
      const context = await browser.newContext({ viewport: definition.viewport, serviceWorkers: 'block' });
      let blocked = 0;
      const errors = [];
      try {
        const ctx = { page: definition.name, case: 'default', theme: 'light', locale: 'en', platform: process.platform, viewport: definition.viewport, data: {} };
        await context.route('**/*', async route => { const response = pageResponse(route.request().url(), bundle, ctx); if (response) await route.fulfill(response); else { blocked++; await route.abort('blockedbyclient'); } });
        const page = await context.newPage();
        page.on('pageerror', e => errors.push(e.name));
        await page.goto('http://cindy-ui.test/');
        await page.waitForFunction(() => window.__uiPage?.ready && window.__markdownBenchmark, {}, { timeout: 30000 });
        await page.evaluate(() => document.fonts.ready);
        const result = await page.evaluate(measure, { content, kind, count });
        const audit = await page.evaluate(() => ({ missing: window.__uiPage.hostMissing, mutations: window.__uiPage.mutations }));
        if (blocked || errors.length || audit.missing.length || audit.mutations.length || !result.documentVisible) throw Error(`Invalid sample blocked=${blocked} errors=${errors.join(',')} missing=${audit.missing.join(',')}`);
        if (run >= 0) {
          const dir = path.join(out, sample); await mkdir(dir);
          const report = { schemaVersion: 1, scope: 'production-markdown-component-in-headless-fixture', kind, count, sourceBytes: Buffer.byteLength(content), sourceSha256: sourceHash, ...result, blockedRequests: blocked, pageErrors: errors, partial: false };
          const manifest = { workloadId: `markdown-render-v1-${kind}-${count}-${sourceHash.slice(0, 16)}`, scope: report.scope, mode: 'headless-fixture', cacheState: 'fresh-context-after-discarded-warmup', platform: process.platform, arch: process.arch, runtimeVersion: browser.version(), hardwareId: values['--hardware-id'], viewport: definition.viewport, revision, dirtyFingerprint: bundle.sourceDigest };
          await writeFile(path.join(dir, 'report.json'), JSON.stringify(report, null, 2));
          await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
          index.samples.push({ sample, kind, count, sourceBytes: report.sourceBytes, readyMutationMs: report.readyMutationMs, syncCommitMs: report.syncCommitMs });
          await save(); console.log(`MARKDOWN_SAMPLE=${sample}`);
        }
      } catch (error) {
        index.failures.push({ sample, message: String(error.message), blocked, errors });
        await save(); throw error;
      } finally { await context.close(); }
    }
  }
  index.status = 'passed';
} catch (error) { index.status = 'failed'; index.error = String(error.message); process.exitCode = 1; }
finally { if (browser) await browser.close(); index.cleanup.browserClosed = true; await save(); console.log(`MARKDOWN_REPORT=${path.join(out, 'index.json')}`); }
