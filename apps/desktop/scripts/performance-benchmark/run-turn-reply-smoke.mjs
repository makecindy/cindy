import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { buildPage } from '../ui-page/build.mjs';
import { origin, pageResponse } from '../ui-page/run.mjs';
import definition from '../fixtures/companion-performance/suite.mjs';
import { installForegroundTurnReply } from './foreground-turn-reply.mjs';

const [executablePath, output, mode = 'headless'] = process.argv.slice(2);
assert(executablePath && output && ['headless', 'headed'].includes(mode));
const file = fileURLToPath(new URL('../fixtures/companion-performance/suite.mjs', import.meta.url));
const bundle = await buildPage({ ...definition, file, dir: path.dirname(file) });
const contextData = { page: definition.name, case: 'default', theme: 'light', locale: 'en',
  platform: process.platform, viewport: definition.viewport, data: {} };
const hashes = {};
for (const name of ['./run-turn-reply-smoke.mjs', './foreground-turn-reply.mjs']) {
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
  result.receipts = [];
  for (const [index, engine] of ['claude-code', 'codex', 'pi'].entries()) {
    const attempt = index + 1;
    const sessionId = 'fixture-session-beta';
    const marker = randomBytes(16).toString('hex');
    await page.evaluate(installForegroundTurnReply, { sessionId, engine, marker, attempt });
    await page.evaluate(async ({ engine, sessionId, marker, attempt }) => {
      window.__foregroundTurnReply.start();
      const emit = (id, text, source = engine, session = sessionId) => window.__uiPage.emit('maker-event', {
        sessionId: session, persistId: id, event: { source, type: 'text', data: { text, isFinal: false } },
      });
      emit('foreign-' + attempt, marker, engine, 'unrelated-session');
      emit('correct-' + attempt, marker.slice(0, 15));
      emit('correct-' + attempt, marker.slice(15) + '\n\n');
      // Wait for the identified row to commit before sending another increment.
      const deadline = performance.now() + 2500;
      while (!document.querySelector('[data-message-client-id="correct-' + attempt + '"]')?.textContent.includes(marker)) {
        if (performance.now() > deadline) throw new Error('First controlled increment not committed');
        await new Promise(resolve => requestAnimationFrame(resolve));
      }
      emit('correct-' + attempt, 'second paragraph.\n\n');
    }, { sessionId, engine, marker, attempt });
    await page.waitForTimeout(650);
    const receipt = await page.evaluate(() => window.__foregroundTurnReply.finish());
    result.receipts.push(receipt);
    assert.equal(receipt.streamCadence.ingressDeltaCount, 3);
    assert.equal(receipt.streamCadence.ingressGapsMs.length, 2);
    assert(receipt.streamCadence.visibleRowTextChanges >= 2);
    assert(!receipt.ambiguous && receipt.submitToMarkerIngressMs !== null && receipt.submitToMarkerDomMs !== null);
    assert(receipt.submitToMarkerRenderMs !== null && receipt.inViewport && receipt.visibleAtDom);
    if (mode === 'headed') assert(receipt.focusAtDom && receipt.visibilityChanges === 0);
    // A fresh collector, same session/engine and no matching event: no carried-over receipts.
    await page.evaluate(installForegroundTurnReply, { sessionId, engine, marker: randomBytes(16).toString('hex'), attempt: attempt + 3 });
    const missing = await page.evaluate(() => {
      window.__foregroundTurnReply.start();
      return window.__foregroundTurnReply.finish();
    });
    result.receipts.push(missing);
    assert.equal(missing.streamCadence, null);
    assert(missing.submitToMarkerIngressMs === null && missing.submitToMarkerDomMs === null &&
      missing.submitToMarkerRenderMs === null && missing.submitToMarkerPresentationMs === null);
  }
  result.audit = await page.evaluate(() => ({ missing: window.__uiPage.hostMissing.length, writes: window.__uiPage.mutations.length }));
  assert.equal(result.blocked + result.pageErrors + result.audit.missing + result.audit.writes, 0);
  result.passed = true;
} finally {
  await browser.close();
  await writeFile(output, JSON.stringify(result, null, 2), { flag: 'wx' });
}
