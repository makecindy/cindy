import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron } from 'playwright-core';
import { buildPage } from '../ui-page/build.mjs';
import { origin, pageResponse, writeBundle } from '../ui-page/run.mjs';
import definition from '../fixtures/companion-performance/suite.mjs';
import { readBoundStartupDocument } from './startup-document-timings.mjs';
import { prepareDesktopReplyAttempt } from './observe-desktop-reply-attempt.mjs';

import { checkTerminalRows } from './terminal-row-controls.mjs';

const [output, mode = 'hidden', scenario = 'foreground-receipts'] = process.argv.slice(2);
assert(output && ['hidden','foreground'].includes(mode) && ['foreground-receipts','terminal-rows'].includes(scenario));
const file = fileURLToPath(new URL('../fixtures/companion-performance/suite.mjs', import.meta.url));
const host = fileURLToPath(new URL('../ui-page/electron.cjs', import.meta.url));
const result = { passed: false, mode, scenario, receipts: [], hashes: {} };
for (const name of ['./run-native-turn-reply.mjs','./foreground-turn-reply.mjs','./observe-desktop-reply-attempt.mjs','./startup-document-timings.mjs','./terminal-row-controls.mjs','./terminal-row-receipt.mjs','../ui-page/electron.cjs'])
  result.hashes[name] = createHash('sha256').update(await readFile(new URL(name, import.meta.url))).digest('hex');
const scratch = await mkdtemp(path.join(tmpdir(), 'cindy-task-ui-'));
let app;
try {
  const bundle = await buildPage({ ...definition, file, dir: path.dirname(file) });
  result.bundleDigest = bundle.sourceDigest;
  const bundleDir = path.join(scratch, 'bundle');
  await writeBundle(bundleDir, bundle);
  const pageData = { page: definition.name, case: 'default', theme: 'light', locale: 'en',
    platform: process.platform, viewport: definition.viewport, data: {} };
  await writeFile(path.join(bundleDir,'case.html'), pageResponse(origin + '/', bundle, pageData).body);
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    /^(PATH|SYSTEMROOT|WINDIR|TEMP|TMP|DISPLAY|WAYLAND_DISPLAY|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS|LANG|LC_ALL)$/i.test(k)));
  app = await _electron.launch({ executablePath: createRequire(import.meta.url)('electron'),
    args: [host, '--disable-background-networking'], env: { ...env, CINDY_UI_PROFILE: path.join(scratch,'profile'),
      CINDY_UI_BUNDLE_DIR: bundleDir, CINDY_UI_EVIDENCE_DIR: scratch, CINDY_UI_PREVIEW: mode === 'foreground' ? '1':'0' } });
  const page = await app.firstWindow();
  await page.goto(origin + '/case.html');
  await page.waitForFunction(() => window.__companionPerformance);
  await page.evaluate(() => window.__companionPerformance.open('beta'));
  await page.locator('[data-message-client-id="fixture-beta-300"]').waitFor();
  // Playwright on Windows may launch Electron through a wrapper. The full
  // Desktop driver supplies its verified Main PID from the launcher receipt.
  const mainPid = await app.evaluate(() => process.pid);
  result.launcherReportedPid = app.process().pid;
  result.runtimeMainPid = mainPid;
  result.startupDocument = await readBoundStartupDocument(app,page,mainPid);
  assert.equal(result.startupDocument.reason,null);
  result.foreignPidCheck = await readBoundStartupDocument(app,page,mainPid + 1);
  assert.equal(result.foreignPidCheck.timings,null);
  let attempt = 0;
  if (scenario === 'terminal-rows') await checkTerminalRows(page,result);
  else for (const engine of ['claude-code','codex','pi']) {
    attempt++;
    const scope = { sessionId:'fixture-session-beta', engine, attempt };
    const probe = await prepareDesktopReplyAttempt(app,page,scope);
    await probe.start();
    await page.evaluate(({sessionId, engine, attempt, marker}) => window.__uiPage.emit('maker-event', {
      sessionId, persistId: 'native-' + attempt, event: { type:'text', source:engine, data:{ text:marker + '\n\n', isFinal:false } }
    }), { ...scope, marker:probe.marker });
    await page.waitForTimeout(650);
    const receipt = await probe.finish();
    result.receipts.push(receipt);
    assert(receipt.submitToMarkerIngressMs !== null && receipt.submitToMarkerDomMs !== null);
    if (mode === 'foreground') assert(receipt.foregroundSampledPresentationMs !== null);
    else assert(!receipt.nativeBefore.visible && !receipt.nativeAfter.visible && receipt.foregroundSampledPresentationMs === null);
  }
  result.passed = true;
} finally {
  try { if (app) await app.close(); } finally {
    await writeFile(output, JSON.stringify(result, null, 2), { flag:'wx' });
    await rm(scratch, {recursive:true, force:true, maxRetries:3, retryDelay:150});
  }
}
