import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { buildPage } from '../ui-page/build.mjs';
import { origin, pageResponse } from '../ui-page/run.mjs';
import definition from '../fixtures/companion-performance/suite.mjs';
import { installReplyElementPresentation } from './reply-element-presentation.mjs';

const [executablePath, output, mode = 'headless'] = process.argv.slice(2);
assert(executablePath && output && ['headless', 'headed'].includes(mode));
const file = fileURLToPath(new URL('../fixtures/companion-performance/suite.mjs', import.meta.url));
const bundle = await buildPage({ ...definition, file, dir: path.dirname(file) });
const contextData = { page: definition.name, case: 'default', theme: 'light', locale: 'en',
  platform: process.platform, viewport: definition.viewport, data: {} };
const hashes = {};
for (const name of ['./run-reply-element-presentation.mjs', './reply-element-presentation.mjs']) {
  hashes[name] = createHash('sha256').update(await readFile(new URL(name, import.meta.url))).digest('hex');
}
const result = { passed: false, mode, bundleDigest: bundle.sourceDigest, hashes, blocked: 0, pageErrors: 0 };
const browser = await chromium.launch({ executablePath, headless: mode === 'headless' });
try {
  result.version = browser.version();
  const ctx = await browser.newContext({ viewport: definition.viewport, serviceWorkers: 'block' });
  await ctx.route('**/*', async route => {
    const response = pageResponse(route.request().url(), bundle, contextData);
    if (response) await route.fulfill(response);
    else { result.blocked++; await route.abort(); }
  });
  const page = await ctx.newPage();
  page.on('pageerror', () => result.pageErrors++);
  await page.goto(origin);
  await page.waitForFunction(() => window.__companionPerformance);
  await page.evaluate(() => window.__companionPerformance.open('beta'));
  await page.locator('[data-message-client-id="fixture-beta-300"]').waitFor();
  await page.evaluate(installReplyElementPresentation, { expectedCount: 3 });
  for (let i = 1; i <= 3; i++) {
    await page.evaluate(index => {
      window.__replyElementPresentation.mark(index);
      if (!window.__companionPerformance.emit(index, false)) throw new Error('No subscriber');
    }, i);
    await page.waitForTimeout(120);
  }
  await page.waitForTimeout(500);
  result.capture = await page.evaluate(() => window.__replyElementPresentation.finish());
  result.audit = await page.evaluate(() => ({ missing: window.__uiPage.hostMissing.length, writes: window.__uiPage.mutations.length }));
  const records = result.capture.records;
  assert.equal(result.blocked + result.pageErrors + result.audit.missing + result.audit.writes, 0);
  assert(records.every(r => r.domMs !== null && r.domMs >= r.emittedMs));
  result.counts = {
    expected: records.length,
    dom: records.filter(r => r.domMs !== null).length,
    elementRender: records.filter(r => r.renderMs !== null && r.visibleAtDom && r.documentVisibleAtDom &&
      r.renderMs >= r.emittedMs).length,
    presentation: records.filter(r => r.presentationMs !== null && r.presentationMs >= r.emittedMs).length,
  };
  assert.equal(result.counts.elementRender, result.counts.expected);
  if (mode === 'headed') assert(records.every(r => r.focusedAtDom) && result.capture.visibilityChanges === 0);
  result.passed = true;
} finally {
  await browser.close();
  await writeFile(output, JSON.stringify(result, null, 2), { flag: 'wx' });
}
