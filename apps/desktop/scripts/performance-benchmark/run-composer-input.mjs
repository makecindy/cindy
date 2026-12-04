import { measureComposition } from './composer-composition.mjs';
import { chromium } from 'playwright-core';
import { mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPage, root } from '../ui-page/build.mjs';
import { pageResponse } from '../ui-page/run.mjs';
import definition from '../fixtures/companion-composer/ui-page.mjs';
import { findBrowser } from './runner-helpers.mjs';
import { collectStartupSourceFingerprint } from './full-desktop-startup-source.mjs';

const args = process.argv.slice(2);
const options = {};
for (let i = 0; i < args.length; i += 2) {
  const key = args[i];
  if (!['--out', '--browser', '--hardware-id', '--runs', '--warmups', '--input'].includes(key) || !args[i + 1] || args[i + 1].startsWith('--') || options[key] !== undefined) throw Error(`Invalid argument: ${key}`);
  options[key] = args[i + 1];
}
if (options['--input'] && !['keyboard', 'composition'].includes(options['--input'])) throw Error('Unknown input mode');
const composition = options['--input'] === 'composition';
const runs = Number(options['--runs'] ?? 3);
const warmups = Number(options['--warmups'] ?? 1);
if (!Number.isInteger(runs) || runs < 3 || runs > 30 || !Number.isInteger(warmups) || warmups < 1 || warmups > 10) throw Error('runs must be 3–30 and warmups 1–10');
if (!/^[a-zA-Z0-9_-]{1,64}$/.test(options['--hardware-id'] ?? '')) throw Error('--hardware-id requires an anonymous alphanumeric label');
if (!options['--out']) throw Error('--out requires a new local output directory');
if (!options['--browser']) throw Error('--browser requires an existing headless Chromium executable');
const executablePath = findBrowser(options['--browser'], '');
const out = path.resolve(options['--out']);
await mkdir(out, { recursive: false });

const inputCount = 20;
const delayMs = 20;
// The existing UI fixture intentionally omits these unrelated desktop
// services. An unexpected new missing capability invalidates the baseline.
const allowedMissing = new Set([
  'onSessionAttentionCleared', 'onUsageSessionSpendChanged', 'localDb', 'maker',
  'onAuthStateChange', 'modelAccess', 'authHasPersistedSessionHintSync',
  'appearanceSettings', 'voiceInput.setGlobalShortcut',
  'maker.listDesktopCommands', 'skillhub', 'workLouderCodex',
  'setClassicalReplyStyle', 'setUpdateRelaunchTheme',
  // Only the keydown fixture queries the desktop shortcut service.
  ...(composition ? [] : ['appShortcuts']),
]);
async function measureKeyboard(page) {
  await page.evaluate(() => {
    const node = document.querySelector('.ProseMirror[role="textbox"][contenteditable="true"]');
    if (!node) throw Error('Production editor absent');
    let pending = null, lastLength = node.textContent?.length ?? 0;
    const measurements = [], counts = { keydown: 0, beforeinput: 0, trustedKeydown: 0, trustedBeforeinput: 0, composition: 0 };
    const onKeydown = e => { counts.keydown++; if (!e.isTrusted) return; counts.trustedKeydown++; pending = { keydownAt: e.timeStamp, beforeInputAt: null }; };
    const onBeforeInput = e => { counts.beforeinput++; if (!e.isTrusted) return; counts.trustedBeforeinput++; if (pending) pending.beforeInputAt = e.timeStamp; };
    const onComposition = () => { counts.composition++; pending = null; };
    node.addEventListener('keydown', onKeydown, true);
    node.addEventListener('beforeinput', onBeforeInput, true);
    node.addEventListener('compositionstart', onComposition, true);
    node.addEventListener('compositionend', onComposition, true);
    const observer = new MutationObserver(() => {
      const length = node.textContent?.length ?? 0;
      if (length <= lastLength || !pending) { lastLength = length; return; }
      const now = performance.now();
      measurements.push({ keydownToMutationMs: now - pending.keydownAt,
        beforeInputToMutationMs: pending.beforeInputAt === null ? null : now - pending.beforeInputAt,
        addedCharacters: length - lastLength });
      lastLength = length; pending = null;
    });
    observer.observe(node, { childList: true, characterData: true, subtree: true });
    window.__composerInputBenchmark = { measurements, counts, stop: () => { observer.disconnect(); node.removeEventListener('keydown', onKeydown, true); node.removeEventListener('beforeinput', onBeforeInput, true); node.removeEventListener('compositionstart', onComposition, true); node.removeEventListener('compositionend', onComposition, true); return { measurements, counts, finalLength: node.textContent?.length ?? 0, documentVisible: document.visibilityState === 'visible' }; } };
  });
  for (let i = 0; i < inputCount; i++) { await page.keyboard.press('a'); await page.waitForTimeout(delayMs); }
  return page.evaluate(() => window.__composerInputBenchmark.stop());
}

let browser;
const index = { schemaVersion: 1, kind: 'cindy-composer-input-benchmark', status: 'running', samples: [], failures: [], warmups, cleanup: { browserClosed: false } };
const save = () => writeFile(path.join(out, 'index.json'), JSON.stringify(index, null, 2));
try {
  const sourcePreBuild = await collectStartupSourceFingerprint(root);
  const fixtureFile = fileURLToPath(new URL('../fixtures/companion-composer/ui-page.mjs', import.meta.url));
  const bundle = await buildPage({ ...definition, dir: path.dirname(fixtureFile), file: fixtureFile });
  const sourceBefore = await collectStartupSourceFingerprint(root);
  if (sourcePreBuild.digest !== sourceBefore.digest) throw Error('source-changed-during-build');
  index.sourceFingerprint = { scope: sourceBefore.scope, beforeDigest: sourceBefore.digest, stable: false };
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  browser = await chromium.launch({ executablePath, headless: true, timeout: 30000 });
  for (let run = -warmups; run < runs; run++) {
    const sample = run < 0 ? `warmup${-run}` : `sample${run + 1}`;
    const context = await browser.newContext({ viewport: definition.viewport, serviceWorkers: 'block' });
    let blocked = 0; const errors = [];
    try {
      const ctx = { page: definition.name, case: 'default', theme: 'light', locale: 'en', platform: process.platform, viewport: definition.viewport, data: {} };
      await context.route('**/*', async route => { const response = pageResponse(route.request().url(), bundle, ctx); if (response) await route.fulfill(response); else { blocked++; await route.abort('blockedbyclient'); } });
      const page = await context.newPage();
      page.on('pageerror', e => errors.push(e.name));
      await page.goto('http://cindy-ui.test/');
      const editor = page.locator('.ProseMirror[role="textbox"][contenteditable="true"]');
      await editor.waitFor(); await editor.click();
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const result = composition ? await measureComposition(page, inputCount) : await measureKeyboard(page);
      const audit = await page.evaluate(() => ({ missing: window.__uiPage.hostMissing, mutations: window.__uiPage.mutations }));
      const unexpectedMissing = audit.missing.filter(name => !allowedMissing.has(name));
      if (blocked || errors.length || unexpectedMissing.length || audit.mutations.length || !result.documentVisible
        || (!composition && (result.counts.trustedKeydown !== inputCount || result.counts.trustedBeforeinput !== inputCount
        || result.measurements.length !== inputCount || result.finalLength !== inputCount
        || result.counts.composition !== 0 || result.measurements.some(m => m.addedCharacters !== 1 || m.keydownToMutationMs < 0 || m.beforeInputToMutationMs < 0)))) {
        await writeFile(path.join(out, `${sample}-invalid.json`), JSON.stringify({ result, audit, blocked, errors }, null, 2));
        throw Error(`Invalid input sample: counts=${JSON.stringify(result.counts)} echo=${result.measurements.length} blocked=${blocked} errors=${errors.join(',')} unexpectedMissing=${unexpectedMissing.join(',')} missing=${audit.missing.join(',')} mutations=${audit.mutations.join(',')}`);
      }
      if (run >= 0) {
        const dir = path.join(out, sample); await mkdir(dir);
        const report = { schemaVersion: 1, scope: 'production-chatinput-headless-fixture', source: composition ? 'CDP-composition' : 'trusted-CDP-keyboard', inputCount, targetDelayMs: composition ? null : delayMs, ...result, expectedMissingHostServices: audit.missing, blockedRequests: blocked, pageErrors: errors, partial: false };
        const manifest = { workloadId: `composer-input-v1-${createHash('sha256').update(JSON.stringify(composition ? { inputCount, composition: 'ni-to-CJK' } : { inputCount, delayMs, key: 'a' })).digest('hex').slice(0, 16)}`, scope: report.scope, mode: 'headless-fixture', cacheState: 'fresh-context-after-discarded-warmup', platform: process.platform, arch: process.arch, runtimeVersion: browser.version(), hardwareId: options['--hardware-id'], viewport: definition.viewport, revision, dirtyFingerprint: bundle.sourceDigest };
        await writeFile(path.join(dir, 'report.json'), JSON.stringify(report, null, 2));
        await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
        index.samples.push({ sample, received: result.measurements.length }); await save();
      }
      console.log(`COMPOSER_INPUT_SAMPLE=${sample}`);
    } catch (error) { index.failures.push({ sample, message: String(error.message), blocked, errors }); await save(); throw error; }
    finally { await context.close(); }
  }
  const sourceAfter = await collectStartupSourceFingerprint(root);
  index.sourceFingerprint.afterDigest = sourceAfter.digest;
  index.sourceFingerprint.stable = sourceAfter.digest === index.sourceFingerprint.beforeDigest;
  if (!index.sourceFingerprint.stable) throw Error('source-changed-during-samples');
  index.status = 'passed';
} catch (error) { index.status = 'failed'; index.error = String(error.message); process.exitCode = 1; }
finally { if (browser) await browser.close(); index.cleanup.browserClosed = true; await save(); console.log(`COMPOSER_INPUT_REPORT=${path.join(out, 'index.json')}`); }
