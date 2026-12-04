import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { buildPage } from '../ui-page/build.mjs';
import { origin, pageResponse } from '../ui-page/run.mjs';
import definition from '../fixtures/companion-performance/suite.mjs';
import { readStartupDocumentTimings, readStartupDocumentOverCdp } from './startup-document-timings.mjs';
import { armComposerInput } from './composer-input-stages.mjs';

const [executablePath, output, mode = 'headless'] = process.argv.slice(2);
assert(executablePath && output && ['headless', 'headed'].includes(mode));
const file = fileURLToPath(new URL('../fixtures/companion-performance/suite.mjs', import.meta.url));
const bundle = await buildPage({ ...definition, file, dir: path.dirname(file) });
const contextData = { page: definition.name, case: 'default', theme: 'light', locale: 'en',
  platform: process.platform, viewport: definition.viewport, data: {} };
const hashes = {};
for (const name of ['./run-document-input-smoke.mjs','./startup-document-timings.mjs','./composer-input-stages.mjs']) {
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
  const parent = await browser.newBrowserCDPSession(), frame = await ctx.newCDPSession(page);
  const mainPid = (await parent.send('SystemInfo.getProcessInfo')).processInfo.find(p=>p.type === 'browser').id;
  const {targetInfo} = await frame.send('Target.getTargetInfo');
  await Promise.all([parent.detach(),frame.detach()]);
  result.cdpStartup = await readStartupDocumentOverCdp(browser,page,{mainPid,targetId:targetInfo.targetId});
  assert.equal(result.cdpStartup.reason,null);
  result.foreignTarget = await readStartupDocumentOverCdp(browser,page,{mainPid,targetId:'other-target'});
  assert.equal(result.foreignTarget.timings,null);
  result.fixtureStartup = result.cdpStartup.timings;
  assert.equal(result.fixtureStartup.navigationCount,1);
  assert(result.fixtureStartup.domInteractiveMs > 0);
  assert(Object.values(result.fixtureStartup.resources).every(v => v === null));
  const editor = page.locator('.ProseMirror[role="textbox"][contenteditable="true"]');
  await editor.focus();
  const cdp = await ctx.newCDPSession(page);
  result.inputs = [];
  const initial = await editor.textContent();
  for (const [i, suffix] of ['a','ani','a你','never','missing'].entries()) {
    await page.evaluate(armComposerInput,{attempt:i+1,expectedText:initial + suffix});
    if (i === 0) await page.keyboard.press('a');
    if (i === 1) await cdp.send('Input.imeSetComposition',{text:'ni',selectionStart:2,selectionEnd:2});
    if (i === 2) await cdp.send('Input.insertText',{text:'你'});
    if (i === 3) await page.keyboard.press('Shift');
    await page.waitForTimeout(160);
    const receipt = await page.evaluate(()=>window.__composerInputStages.finish());
    result.inputs.push(receipt);
    if (i < 3) {
      assert(receipt.expectedDomAtMs !== null);
      assert(receipt.stages.beforeinput.some(e=>e.toExpectedDomMs !== null));
    } else if (i === 3) {
      assert.equal(receipt.stages.keydown?.length,1);
      assert.equal(receipt.stages.keydown[0].toExpectedDomMs,null);
      assert.equal(receipt.expectedDomAtMs,null);
    } else {
      assert.equal(receipt.expectedDomAtMs,null);
      assert(Object.values(receipt.stages).every(events=>events === null));
    }
  }
  await cdp.detach();
  // A separate document checks the dev URL classifier and HTTP failure boundary.
  const diagnostic = await ctx.newPage();
  await diagnostic.route('**/*',async route => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === '/check') await route.fulfill({contentType:'text/html',body:'<!doctype html><title>check</title>'});
    else await route.fulfill({status:pathname.endsWith('/App.tsx') ? 404 : 200, contentType:'text/plain',body:'fixture'});
  });
  await diagnostic.goto(origin + '/check');
  await diagnostic.evaluate(async () => {
    for (const key of ['index','main-entry','App']) await (await fetch('/src/renderer/' + key + '.tsx')).text();
  });
  result.syntheticResourceCheck = await diagnostic.evaluate(readStartupDocumentTimings);
  for (const [stage,status] of [['dispatch',200],['mainEntry',200],['app',404]]) {
    const entries = result.syntheticResourceCheck.resources[stage];
    assert.equal(entries.length,1); assert.equal(entries[0].httpStatus,status);
  }
  assert.equal(result.blocked + result.pageErrors,0);
  result.passed = true;
} finally {
  await browser.close();
  await writeFile(output,JSON.stringify(result,null,2),{flag:'wx'});
}
