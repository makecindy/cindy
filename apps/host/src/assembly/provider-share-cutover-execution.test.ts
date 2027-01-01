import '../boot-settings.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { groupHost, MINI } from '../test-support/provider-share-cutover-group.js';

test('the assembled cutover hands a shared task to another computer of the owner chosen by the real provider group', async t => {
  const h = await groupHost(t);
  const reply = await h.allocate();
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.equal((reply.ok && reply.result as { deviceId?: string } | null)?.deviceId, MINI, JSON.stringify(reply));
  assert.deepEqual([h.granted.length, h.asked.map(row => [row.op, row.action])], [1, [['delegate', 'grant']]]);
});
