import test from 'node:test';
import assert from 'node:assert/strict';
import { applyLiveSessionSettings, applyQueuedSessionSettings } from './session-settings.mjs';

test('provider-only changes retain the model and clear the previous credential route', async () => {
  const calls = [];
  await applyLiveSessionSettings({ setModel: async (...args) => calls.push(args) }, { providerId: null }, { model: 'model-a' });
  assert.deepEqual(calls, [['model-a', { providerId: null }]]);
});

test('unsupported effort, fast and plan changes propagate instead of claiming success', async () => {
  for (const [field, setter, value] of [['effort', 'setEffort', 'high'], ['fastMode', 'setFastMode', true], ['planModeEnabled', 'setPlanMode', true]]) {
    const error = Object.assign(new Error('unsupported'), { name: 'NotSupportedError' });
    await assert.rejects(applyLiveSessionSettings({ [setter]: async () => { throw error; } }, { [field]: value }, {}), error);
  }
});

test('queued settings request a live rebuild before calling setModel when requiresModelSwitchRebuild is true', async () => {
  const calls = [];
  const live = {
    model: 'auto/deepseek-v4.1-flash-1214',
    requiresModelSwitchRebuild: async (model, opts) => {
      calls.push(['check', model, opts]);
      return true;
    },
    setPermissionMode: async mode => calls.push(['permission', mode]),
    setModel: async (...args) => calls.push(['setModel', ...args]),
  };
  const outcome = await applyQueuedSessionSettings(
    live,
    { model: 'antdigital/deepseek-v4.1-flash-1214', providerId: 'prov-a', permissionMode: 'bypassPermissions' },
    { model: 'antdigital/deepseek-v4.1-flash-1214', providerId: 'prov-a', permissionMode: 'ask' },
    { allowRebuild: true },
  );
  assert.equal(outcome, 'rebuild-required');
  assert.deepEqual(calls, [['check', 'antdigital/deepseek-v4.1-flash-1214', undefined]]);
});

test('queued settings fall back to rebuild only when allowRebuild is enabled and setModel throws a rebuild-required code', async () => {
  const rebuildError = Object.assign(
    new Error('Codex model switch requires rebuilding the current session handle'),
    { code: 'CODEX_MODEL_SWITCH_REQUIRES_REBUILD' },
  );
  const live = {
    model: 'auto/deepseek-v4.1-flash-1214',
    setModel: async () => { throw rebuildError; },
  };
  await assert.rejects(
    applyQueuedSessionSettings(
      live,
      { model: 'antdigital/deepseek-v4.1-flash-1214', providerId: 'prov-a' },
      { model: 'antdigital/deepseek-v4.1-flash-1214', providerId: 'prov-a' },
    ),
    rebuildError,
  );
  assert.equal(
    await applyQueuedSessionSettings(
      live,
      { model: 'antdigital/deepseek-v4.1-flash-1214', providerId: 'prov-a' },
      { model: 'antdigital/deepseek-v4.1-flash-1214', providerId: 'prov-a' },
      { allowRebuild: true },
    ),
    'rebuild-required',
  );
});

test('provider-only queued setting changes pass desired model instead of stale stored model', async () => {
  const calls = [];
  const live = {
    model: 'override-model',
    setModel: async (...args) => calls.push(args),
  };
  await applyQueuedSessionSettings(
    live,
    { model: 'override-model', providerId: 'prov-b' },
    { model: 'stale-db-model', providerId: 'prov-a' },
  );
  assert.deepEqual(calls, [['override-model', { providerId: 'prov-b' }]]);
});
