import test from 'node:test';
import assert from 'node:assert/strict';
import { serviceProcessReceipt } from './service-process.mjs';
test('OS creation timestamps retain fractional precision and require exact owned service identity', async () => {
  const probe = { directory: 'C:\\dedicated-probe', scope: 'owned-nonce' };
  const service = { pid: 7, peer: 42 };
  const read = async () => ({
    exe: 'C:\\node.exe',
    commandLine: 'node C:\\dedicated-probe owned-nonce private-fixture-value',
    created: '2026-11-27T05:00:00.1234567Z',
  });
  const result = await serviceProcessReceipt(probe, service, read);
  assert.equal(
    result.createdTimeUnixNano,
    (BigInt(Date.parse('2026-11-27T05:00:00Z')) * 1000000n + 123456700n).toString(),
  );
  assert.equal(result.observed, true);
  assert(!JSON.stringify(result).includes('private-fixture-value'));
  assert.equal(
    (await serviceProcessReceipt({ ...probe, scope: 'not-owned' }, service, read)).observed,
    false,
  );
  assert.equal(
    (
      await serviceProcessReceipt(probe, service, async () => {
        throw Error('private-error');
      })
    ).observed,
    false,
  );
});
