import test from 'node:test';
import assert from 'node:assert/strict';
import { STARTUP_SCOPE, summarizeStartup, validateStartupSample } from './startup-metrics.mjs';

const valid = (n) => ({
  scope: STARTUP_SCOPE, windowHidden: true, offscreen: true, interactive: true,
  networkBlockedRequests: 0, processCreatedAtEpochMs: 100, promptInteractiveAtEpochMs: 100 + n,
  metrics: { launchToWindowMs: n / 2, navigationToFixtureReadyMs: 20, routeToPromptMs: 25, processToPromptMs: n },
});

test('uses independent process samples and reports median without pooling phases', () => {
  const result = summarizeStartup([valid(300), valid(100), valid(200)]);
  assert.equal(result.metrics.processToPromptMs.median, 200);
  assert.equal(result.metrics.processToPromptMs.count, 3);
  assert.equal(result.metrics.launchToWindowMs.median, 100);
});

test('rejects background visibility loss, external requests, wrong scope, and impossible clocks', () => {
  assert.equal(validateStartupSample({ ...valid(100), windowHidden: false }), false);
  assert.equal(validateStartupSample({ ...valid(100), networkBlockedRequests: 1 }), false);
  assert.equal(validateStartupSample({ ...valid(100), scope: 'full-desktop-startup' }), false);
  assert.equal(validateStartupSample({ ...valid(100), promptInteractiveAtEpochMs: 90 }), false);
  assert.throws(() => summarizeStartup([valid(100), { ...valid(200), offscreen: false }]), /ineligible/);
});
