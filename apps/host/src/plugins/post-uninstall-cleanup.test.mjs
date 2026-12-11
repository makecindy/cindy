import assert from 'node:assert/strict';
import test from 'node:test';

import { PostUninstallSupersededError, runPostUninstallSteps } from './post-uninstall-cleanup.ts';

function recorder() {
  const ran = [];
  const warnings = [];
  return {
    ran,
    warnings,
    step: (name) => ({ name, run: () => { ran.push(name); } }),
    log: { warn: (message, meta) => warnings.push({ message, meta }) },
  };
}

test('runs every step in order while admission holds', async () => {
  const r = recorder();
  const outcome = await runPostUninstallSteps(
    [r.step('ledger'), r.step('recent'), r.step('unread')],
    { assertCurrent: () => {}, log: r.log },
  );
  assert.deepEqual(r.ran, ['ledger', 'recent', 'unread']);
  assert.deepEqual(outcome.pending, []);
});

test('stops before the write whose admission was withdrawn and returns the rest', async () => {
  const r = recorder();
  let checks = 0;
  const steps = [r.step('ledger'), r.step('recent'), r.step('unread'), r.step('library')];
  const outcome = await runPostUninstallSteps(steps, {
    assertCurrent: () => { checks += 1; if (checks > 2) throw new Error('HOST_PROFILE_IN_USE_BY_DESKTOP'); },
    log: r.log,
  });
  assert.deepEqual(r.ran, ['ledger', 'recent']);
  assert.deepEqual(outcome.pending.map((step) => step.name), ['unread', 'library']);
});

test('a failing step is logged and does not block the remaining writes', async () => {
  const r = recorder();
  const outcome = await runPostUninstallSteps([
    r.step('ledger'),
    { name: 'recent', run: () => { throw new Error('store unavailable'); } },
    r.step('unread'),
  ], { assertCurrent: () => {}, log: r.log });
  assert.deepEqual(r.ran, ['ledger', 'unread']);
  assert.deepEqual(outcome.pending, []);
  assert.equal(r.warnings.length, 1);
  assert.equal(r.warnings[0].meta.step, 'recent');
  assert.match(r.warnings[0].meta.error, /store unavailable/);
});

test('pending steps resume exactly once admission returns', async () => {
  const r = recorder();
  const steps = [r.step('recent'), r.step('unread')];
  const first = await runPostUninstallSteps(steps, {
    assertCurrent: () => { throw new Error('HOST_PROFILE_IN_USE_BY_DESKTOP'); }, log: r.log,
  });
  assert.deepEqual(r.ran, []);
  assert.deepEqual(first.pending.map((step) => step.name), ['recent', 'unread']);

  const second = await runPostUninstallSteps(first.pending, { assertCurrent: () => {}, log: r.log });
  assert.deepEqual(r.ran, ['recent', 'unread']);
  assert.deepEqual(second.pending, []);
  assert.equal(second.superseded, false);
});

test('permanent supersession discards remaining steps immediately without deferring', async () => {
  const r = recorder();
  let checks = 0;
  const steps = [r.step('ledger'), r.step('recent'), r.step('unread'), r.step('library')];
  const outcome = await runPostUninstallSteps(steps, {
    assertCurrent: () => {
      checks += 1;
      if (checks > 1) throw new PostUninstallSupersededError('PLUGIN_REINSTALLED');
    },
    log: r.log,
  });
  assert.deepEqual(r.ran, ['ledger']);
  assert.deepEqual(outcome.pending, []);
  assert.equal(outcome.superseded, true);
  assert.deepEqual(r.warnings, []);
});
