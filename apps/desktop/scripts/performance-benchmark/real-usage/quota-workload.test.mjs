// Unit/browser tier: real driver, real DOM and trusted Chromium clicks, fake
// owned location receipt/native hover. No Cindy, OS pointer or provider access.
// Covers wrong-instance/racing coordinates, hidden panel, cleanup after failure.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';
import {
  validateQuotaSurface,
  sameQuotaLocation,
  ownedQuotaPages,
  observeOwnedQuotaAttempt,
  OwnedQuotaAttemptError,
} from './quota-workload.mjs';
import { withDelivery } from '../suite-deliveries.mjs';
import { collectionEnvironment } from '../collection-handoff.mjs';
import { prepareCollectionWindow } from '../collection-window.mjs';
import { runDesktopEntryCaptureWindows } from './desktop-workload.mjs';

const identity = {
  runId: 'run',
  buildId: 'build',
  scenarioId: 'entry:measured',
  captureWindowId: 'window',
  processInstanceId: 'sdk-owner',
  mainPid: 123,
};
const surface = {
  ...identity,
  located: true,
  enabled: true,
  boundsDip: { x: -900, y: 800, width: 20, height: 20 },
  centerScreenPixels: { x: -1335, y: 1215 },
  displayScreenPixels: { x: -2880, y: 0, width: 2880, height: 1440 },
};

// run06: an unsafe quota cleanup aborted startup before warm/open. Exercise the
// production capture orchestration, not a source-order assertion: the primary
// window and observation must finish before quota starts; failed quota is still
// failed. Unit tier, one failed auxiliary receipt, explicit completion barriers.
test('primary capture completes before independent quota and every auxiliary error still propagates', async () => {
  for (const mode of ['success','quota-failure','quota-transport','primary-failure','unavailable']) {
    const events=[],captures=[],retained=[],failure=mode==='quota-failure'
      ?new OwnedQuotaAttemptError({confirmed:false,refreshDispatched:false,pointerRestored:true,panelClosed:true,pointerCleanup:{overflowClosed:false},reason:'owned-quota-hover-not-visible'}, {uri:'quota.json'})
      :Error(mode);
    let primaryCompleted=false;
    const run=()=>runDesktopEntryCaptureWindows({
      inPage:async(phase,action)=>{const window={id:phase+'-capture',closed:false};captures.push(window);events.push('open:'+phase);try{return await action({window});}finally{window.closed=true;events.push('close:'+phase);}},
      primary:async({window})=>{events.push('primary:'+window.id);if(mode==='primary-failure')throw failure;events.push('entry-observation-complete');},
      onPrimaryComplete:()=>{assert.equal(captures[0].closed,true);primaryCompleted=true;},
      quotaAvailable:()=>mode!=='unavailable',
      quota:async({window})=>{assert.equal(primaryCompleted,true);assert.notEqual(window.id,captures[0].id);events.push('quota:'+window.id);if(mode.startsWith('quota-'))throw failure;},
      retainQuotaFailure:async error=>{retained.push(error);events.push('failed-quota-retained');},
    });
    if(['success','unavailable'].includes(mode))await run();else await assert.rejects(run,e=>e===failure);
    assert(captures.every(c=>c.closed));
    if(mode==='primary-failure'){assert.equal(primaryCompleted,false);assert.equal(captures.length,1);}
    else if(mode==='unavailable')assert.equal(captures.length,1);
    else {assert.equal(captures.length,2);assert(events.indexOf('close:measured')<events.indexOf('open:quota'));assert(events.indexOf('entry-observation-complete')<events.indexOf('open:quota'));}
    assert.equal(retained.length,mode==='quota-failure'?1:0);
    if(retained.length){assert.equal(retained[0].receipt.confirmed,false);assert.equal(retained[0].receipt.pointerCleanup.overflowClosed,false);assert(events.indexOf('failed-quota-retained')<events.indexOf('close:quota'));}
  }
});

test('suite writes the narrow location grant only for the explicitly selected capture', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'quota-window-grant-'));
  try {
    let env;
    await withDelivery({ root, runId: 'run', sceneId: 'startup' }, () => {
      env = collectionEnvironment({ runId: 'run', buildId: 'build' }, 'startup');
    });
    const launchFile = path.join(root, 'launch.json');
    await writeFile(
      launchFile,
      JSON.stringify({ collectionDeliveryDirectory: env.CINDY_PERFORMANCE_DELIVERY_DIR }),
    );
    for (const grant of [undefined, ['quota-tray']])
      await withDelivery({ root, runId: 'run', sceneId: 'entry:measured' }, async () => {
        const request = await prepareCollectionWindow({
          launchFile,
          runId: 'run',
          sceneId: 'entry:measured',
          buildId: 'build',
          uiSurfaceLocations: grant,
        });
        assert.deepEqual(request.uiSurfaceLocations, grant);
        const original = JSON.parse(
          await readFile(
            path.join(
              path.dirname(env.CINDY_PERFORMANCE_DELIVERY_DIR),
              'windows',
              request.windowId,
              'request.json',
            ),
            'utf8',
          ),
        );
        assert.deepEqual(original.uiSurfaceLocations, grant);
      });
    await withDelivery({ root, runId: 'run', sceneId: 'entry:measured' }, () =>
      assert.rejects(
        () =>
          prepareCollectionWindow({
            launchFile,
            runId: 'run',
            sceneId: 'entry:measured',
            buildId: 'build',
            uiSurfaceLocations: ['other-surface'],
          }),
        /Invalid read-only surface/,
      ),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('quota surface requires exact launch and capture identity and on-screen physical coordinates', () => {
  assert.equal(validateQuotaSurface(surface, identity), surface);
  for (const field of Object.keys(identity))
    assert.throws(
      () => validateQuotaSurface({ ...surface, [field]: 'other' }, identity),
      /identity/,
    );
  for (const v of [
    { ...surface, located: false, reason: 'not-granted' },
    { ...surface, enabled: false },
    { ...surface, centerScreenPixels: { x: 99, y: 99 } },
    { ...surface, boundsDip: { ...surface.boundsDip, width: 0 } },
  ])
    assert.throws(() => validateQuotaSurface(v, identity));
  assert.equal(sameQuotaLocation(surface, { ...surface }), true);
  assert.equal(
    sameQuotaLocation(surface, { ...surface, centerScreenPixels: { x: -1300, y: 1215 } }),
    false,
  );
});

// Regression: run05 hidden owned panel aborted unrelated startup actions. The
// existing click matrix did not distinguish a safe failed attempt from unsafe
// cleanup. Browser integration tier: hidden panel + exact owner + fresh cleanup;
// real driver and DOM, injected native pointer; no Cindy or native input.
// Targeted Windows browser integration: 7.83s for the file (20 scenarios share one browser).
test('real owned quota control retains safe auxiliary failure and rejects unsafe continuation', async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'quota-driver-'));
  const html = path.join(temp, 'index.html');
  await writeFile(
    html,
    '<style>.panel[data-visible="false"]{display:none}.panel{width:300px;height:200px}</style><div class="panel" data-visible="false"><header><button class="refresh">Refresh</button></header></div><script>document.addEventListener("keydown",e=>{if(e.key==="Escape")document.querySelector(".panel").dataset.visible="false"})</script>',
  );
  const edge = path.join(
    process.env['ProgramFiles(x86)'] ?? '',
    'Microsoft',
    'Edge',
    'Application',
    'msedge.exe',
  );
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.CINDY_TEST_CHROMIUM
      ? { executablePath: process.env.CINDY_TEST_CHROMIUM }
      : process.platform === 'win32' && existsSync(edge)
        ? { channel: 'msedge' }
        : {}),
  });
  t.after(async () => {
    await browser.close();
    await rm(temp, { recursive: true, force: true });
  });
  const page = await browser.newPage(),
    panel = await browser.newPage(),
    other = await browser.newPage();
  await page.goto(pathToFileURL(html).href);
  await panel.goto(pathToFileURL(html).href + '?quotaTray=1#/quota-tray');
  await other.goto(pathToFileURL(html).href + '?other=1#/quota-tray');
  assert.deepEqual(ownedQuotaPages(browser, page), [panel]);
  const reset = async (scenario) => {
    await other.goto(pathToFileURL(html).href + '?other=1#/quota-tray');
    await panel.evaluate(() => (document.querySelector('.panel').dataset.visible = 'false'));
    await page.evaluate(
      ({ surface, scenario }) => {
        let count = 0,
          expandedCount = 0;
        window.__overflowExpanded = false;
        window.__quotaCleaned = false;
        window.electronAPI = {
          performanceTrace: {
            collectionWindowId: () => scenario === 'hidden-capture-changed' && window.__quotaCleaned ? 'other-window' : surface.captureWindowId,
            quotaTraySurface: async () => {
              count++;
              if (window.__overflowExpanded) expandedCount++;
              return {
                ...surface,
                ...(scenario === 'wrong-instance' ||
                (scenario === 'overflow-owner-changed' && expandedCount)
                  ? { mainPid: 999 }
                  : {}),
                ...(scenario === 'coordinate-race' && count >= 3
                  ? { centerScreenPixels: { x: -1300 + (count % 2), y: 1215 } }
                  : {}),
                ...(scenario === 'relocated' && count >= 3
                  ? { centerScreenPixels: { x: -1300, y: 1215 } }
                  : {}),
                ...(scenario === 'overflow-relocated' && expandedCount
                  ? { centerScreenPixels: { x: -1300 + Math.min(expandedCount, 3), y: 1215 } }
                  : {}),
                ...(scenario === 'overflow-unstable' && expandedCount
                  ? { centerScreenPixels: { x: -1300 + (expandedCount % 2), y: 1215 } }
                  : {}),
              };
            },
          },
        };
      },
      { surface, scenario },
    );
  };
  const launch = { pid: 123 };
  for (const scenario of [
    'success',
    'wrong-instance',
    'coordinate-race',
    'hidden',
    'hidden-user-preserved',
    'hidden-owner-changed',
    'hidden-overflow-open',
    'hidden-capture-changed',
    'hidden-visible-after-cleanup',
    'hidden-ambiguous-after-cleanup',
    'hidden-save-error',
    'hidden-aborted',
    'user-moved',
    'user-took-pointer',
    'overflow',
    'relocated',
    'overflow-relocated',
    'overflow-unstable',
    'overflow-owner-changed',
    'overflow-user-took-pointer',
  ]) {
    await reset(scenario);
    let moves = 0,
      closes = 0,
      expanded = 0;
    const saved = [];
    const controller = new AbortController();
    const run = () =>
      observeOwnedQuotaAttempt({
        page,
        browser,
        launch,
        expected: identity,
        signal: controller.signal,
        timeoutMs: 150,
        locationTimeoutMs: 550,
        save: async (_name, value) => {
          saved.push(value);
          if (scenario === 'hidden-save-error') throw Error('evidence-save-failed');
          return {uri:'quota-action.json',sha256:'a'.repeat(64)};
        },
        pointerFactory: () => ({
          move: async () => {
            moves++;
            if (scenario.startsWith('overflow') && !expanded)
              throw Error('owned-icon-not-on-exposed-tray');
            if (!scenario.startsWith('hidden'))
              await panel.evaluate(
                () => (document.querySelector('.panel').dataset.visible = 'true'),
              );
          },
          openOverflow: async () => {
            expanded++;
            await page.evaluate(() => {
              window.__overflowExpanded = true;
            });
            return { opened: true, owned: true };
          },
          check: async () => {
            if (
              scenario === 'user-took-pointer' ||
              (scenario === 'overflow-user-took-pointer' && expanded)
            )
              throw Error('pointer-moved');
            return { unchanged: true };
          },
          close: async () => {
            closes++;
            await page.evaluate(() => { window.__quotaCleaned = true; });
            if (scenario === 'hidden-visible-after-cleanup')
              await panel.evaluate(() => { document.querySelector('.panel').dataset.visible = 'true'; });
            if (scenario === 'hidden-ambiguous-after-cleanup')
              await other.goto(pathToFileURL(html).href + '?quotaTray=2#/quota-tray');
            if (scenario === 'hidden-aborted') controller.abort(Error('cancelled-by-owner'));
            return {
              restored: true,
              ownerMatched: scenario !== 'hidden-owner-changed',
              overflowClosed: scenario !== 'hidden-overflow-open',
              policy:
                ['user-moved','hidden-user-preserved'].includes(scenario)
                  ? 'user-position-preserved'
                  : 'original-position-restored',
            };
          },
        }),
      });
    if (scenario === 'hidden') {
      const receipt = await run();
      assert.equal(receipt.confirmed, false);
      assert.equal(receipt.refreshDispatched, false);
      assert.equal(receipt.continuation.confirmed, true);
      assert.equal(receipt.reason, 'owned-quota-hover-not-visible');
      assert.equal(receipt.durationMs, receipt.endedAtMs - receipt.startedAtMs);
      assert.match(receipt.clockDomain, /^driver:\d+$/);
      assert.equal(receipt.auxiliaryEvidenceRef.uri, 'quota-action.json');
      assert.equal(receipt.continuation.allOwnedPanelsHidden, true);
    } else if (
      ['success', 'user-moved', 'overflow', 'relocated', 'overflow-relocated'].includes(scenario)
    ) {
      const receipt = await run();
      assert.equal(receipt.confirmed, true);
      assert.equal(receipt.refreshDispatched, true);
      if (scenario === 'overflow-relocated') {
        assert.equal(receipt.surface.centerScreenPixels.x, -1297);
        assert(
          receipt.locationSamples.filter((s) => s.phase === 'overflow-location-stabilize').length >=
            5,
        );
      }
      assert.equal(
        receipt.pointerCleanup.policy,
        scenario === 'user-moved' ? 'user-position-preserved' : 'original-position-restored',
      );
    } else {
      await assert.rejects(run, error => {
        if (scenario === 'hidden-save-error') return error.message === 'evidence-save-failed' && !(error instanceof OwnedQuotaAttemptError);
        if (scenario === 'hidden-aborted') return error.message === 'cancelled-by-owner';
        return error instanceof OwnedQuotaAttemptError;
      });
      assert.equal(saved[0].refreshDispatched, false);
      if (['coordinate-race', 'overflow-unstable'].includes(scenario))
        assert.equal(saved[0].reason, 'quota-tray-location-unstable');
      if (scenario === 'overflow-owner-changed')
        assert.equal(saved[0].reason, 'quota-surface-identity-mismatch');
      if (scenario.includes('took-pointer')) assert.equal(saved[0].reason, 'pointer-moved');
    }
    assert.equal(saved.length, 1);
    assert.equal(saved[0].pointerRestored, true);
    assert.equal(
      moves,
      ['wrong-instance', 'user-took-pointer'].includes(scenario)
        ? 0
        : scenario.startsWith('hidden') || ['overflow', 'relocated', 'overflow-relocated'].includes(scenario)
          ? 2
          : 1,
    );
    assert.equal(closes, scenario === 'wrong-instance' ? 0 : 1);
    assert.equal(expanded, scenario.startsWith('overflow') || scenario.startsWith('hidden') ? 1 : 0);
    assert(saved[0].locationSamples.length <= 48);
    assert.equal(saved[0].panelClosed, true);
  }
});
