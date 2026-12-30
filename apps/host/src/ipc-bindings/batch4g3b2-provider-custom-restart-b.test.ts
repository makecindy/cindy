import test from 'node:test';
import { TEST_TIMEOUT_MS, runRestartSweep } from '../test-support/batch4g3b2-provider-custom-fixture.ts';

test('12b. after a Host restart only missing credentials or orphans remain for even delete writes', { timeout: TEST_TIMEOUT_MS }, async t => {
  await t.test('delete (even checks)', subtest => runRestartSweep(subtest, 'delete', 2, 2));
});
