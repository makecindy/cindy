import test from 'node:test';
import { TEST_TIMEOUT_MS, runDeleteHoldSlice } from '../test-support/batch4g3b2-provider-custom-fixture.ts';

test('11b. a hold at any even write of a delete fails it before the row goes and lets it stand after; nothing follows, and a new connection of the id inherits nothing', { timeout: TEST_TIMEOUT_MS }, async t => {
  await runDeleteHoldSlice(t, 2, 2);
});
