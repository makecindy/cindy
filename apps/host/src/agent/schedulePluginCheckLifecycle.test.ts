import assert from 'node:assert/strict';
import test from 'node:test';
import { createSchedulePluginCheck, SchedulePluginNotReadyError } from './schedulePluginCheckCore.js';

const data = {
  scheduleId: 'schedule', runId: 'run', name: 'check', prompt: '',
  executionMode: 'agent', trigger: 'manual', firedAt: 0,
} as const;

for (const outcome of ['allow', 'skip', 'stale', 'error'] as const) {
  test(`an automation releases the readiness check after ${outcome}`, async () => {
    let releases = 0;
    const failure = new Error('screen failed');
    const check = createSchedulePluginCheck({
      waitMs: 0,
      readiness: () => ({
        isCurrent: () => releases === 0 && outcome !== 'stale',
        release: () => { releases++; },
      }),
      screen: async () => {
        if (outcome === 'error') throw failure;
        if (outcome === 'skip') return { action: 'skip', ghostId: 'fixture', ghostName: 'Fixture', reason: '', failure: false };
        return { action: 'allow' };
      },
    }, () => undefined);
    const result = check('will-schedule-run', data, { pluginId: 'fixture', onFailure: 'block' });
    if (outcome === 'error') await assert.rejects(result, error => error === failure);
    else if (outcome === 'stale') await assert.rejects(result, SchedulePluginNotReadyError);
    else assert.equal((await result).action, outcome);
    assert.equal(releases, 1);
  });
}
