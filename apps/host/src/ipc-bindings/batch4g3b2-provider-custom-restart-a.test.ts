import test from 'node:test';
import { TEST_TIMEOUT_MS, runRestartSweep } from '../test-support/batch4g3b2-provider-custom-fixture.ts';

test('12a. after a Host restart only missing credentials or orphans remain for create, update, and odd delete writes', { timeout: TEST_TIMEOUT_MS }, async t => {
  await t.test('create', subtest => runRestartSweep(subtest, 'create'));
  await t.test('update', subtest => runRestartSweep(subtest, 'update'));
  await t.test('delete (odd checks)', subtest => runRestartSweep(subtest, 'delete', 1, 2));
});
