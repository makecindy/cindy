import assert from 'node:assert/strict';
import test from 'node:test';
import { hostAttachmentTargetResolver } from './host-tools.ts';

test('host attachment confirmation uses the live group before the session fallback', async () => {
  const target = { ok: true, groupName: '合作群', isExternal: true, threadTitle: '会议' };
  const service = {
    defaultGroupForSession: () => 'session',
    async resolveDirectAttachmentTarget(input) {
      assert.deepEqual(input, { groupId: 'current', defaultGroupId: 'live', targetMessageId: 'reply' });
      return target;
    },
  };
  const resolve = hostAttachmentTargetResolver({
    getService: () => service,
    readLiveGroupSource: () => ({ groupId: 'live' }),
  }, async (id, read) => {
    assert.equal(id, 'caller');
    return read(async () => {});
  });
  assert.deepEqual(await resolve('caller', 'current', 'reply'), target);
});
