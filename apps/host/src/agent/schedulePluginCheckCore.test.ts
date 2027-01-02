import assert from 'node:assert/strict';
import test from 'node:test';
import { createSchedulePluginCheck, SchedulePluginNotReadyError } from './schedulePluginCheckCore.js';

const target = { pluginId: 'late', onFailure: 'block' } as never;
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

test('a plugin that becomes ready shortly after the computer wakes is still asked', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  let ready = false, asked = 0;
  const check = createSchedulePluginCheck({
    readiness: () => ready ? { isCurrent: () => true } : null,
    screen: async () => { asked++; return { action: 'allow' } as never; },
  }, () => undefined);
  let outcome: unknown;
  void check('will-schedule-run', {} as never, target).then(value => { outcome = value; }, error => { outcome = error; });
  await flush();
  t.mock.timers.setTime(8 * 3_600_000);
  t.mock.timers.tick(500); await flush();
  ready = true;
  for (let i = 0; i < 4; i++) { t.mock.timers.tick(500); await flush(); }
  assert.deepEqual(outcome, { action: 'allow' });
  assert.equal(asked, 1);
});

test('a plugin that never becomes ready still ends the wait after about a minute', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const check = createSchedulePluginCheck({ readiness: () => null, screen: async () => assert.fail('never asked') }, () => undefined);
  let outcome: unknown;
  void check('will-schedule-run', {} as never, target).then(value => { outcome = value; }, error => { outcome = error; });
  for (let i = 0; i < 125; i++) { await flush(); t.mock.timers.tick(500); }
  await flush();
  assert(outcome instanceof SchedulePluginNotReadyError);
});

test('a plugin that restarts during every question still ends the wait after about a minute', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  let asked = 0;
  const check = createSchedulePluginCheck({
    readiness: () => ({ isCurrent: () => false }),
    screen: async () => { asked++; t.mock.timers.tick(10_000); return { action: 'allow' } as never; },
  }, () => undefined);
  let outcome: unknown;
  void check('will-schedule-run', {} as never, target).then(value => { outcome = value; }, error => { outcome = error; });
  for (let i = 0; i < 150; i++) { await flush(); t.mock.timers.tick(500); }
  await flush();
  assert(outcome instanceof SchedulePluginNotReadyError);
  assert.equal(asked, 6);
});

test('cancelling the run ends the wait at the next check', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const cancel = new AbortController();
  const check = createSchedulePluginCheck({ readiness: () => null, screen: async () => assert.fail('never asked') }, () => cancel.signal);
  let outcome: unknown;
  void check('will-schedule-run', {} as never, target).then(value => { outcome = value; }, error => { outcome = error; });
  await flush();
  cancel.abort();
  t.mock.timers.tick(500); await flush();
  assert.equal(outcome, cancel.signal.reason);
});
