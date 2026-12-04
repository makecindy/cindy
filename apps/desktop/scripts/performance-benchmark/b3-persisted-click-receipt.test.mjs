import test from 'node:test';
import assert from 'node:assert/strict';
import { readB3PersistedSnapshot, bindB3PersistedClick, hasB3PersistenceProof } from './b3-persisted-click-receipt.mjs';

test('production renderer callback reads bounded owned IPC rows and exact structured nonce without returning content', async () => {
  const saved = { window: globalThis.window, location: globalThis.location };
  const sessionId = 'owned-session', attempt = 'owned-attempt', prompt = 'B3 probe ' + attempt;
  let rows = [], fail = false, changeRoute = false, calls = 0;
  globalThis.location = { hash: '#/cc-agent/' + sessionId };
  globalThis.window = { electronAPI: { localDb: { messages: { list: async (sid, opts) => {
    calls++; assert.equal(sid, sessionId); assert.deepEqual(opts, { limit: 16 });
    if (fail) throw Error('sensitive IPC exception');
    if (changeRoute) location.hash = '#/cc-agent/foreign';
    return rows;
  } } } } };
  const args = { sessionId, attempt, prompt };
  const read = () => readB3PersistedSnapshot({ ...args, phase: 'after' });
  const message = { sessionId, clientId: 'actual-client', role: 'user', content: { text: prompt, images: [], files: [], slashCommandRanges: [] } };
  try {
    const before = await readB3PersistedSnapshot({ ...args, phase: 'before' });
    const click = { attempt, sessionId, clickedAt: performance.now(), clicks: 1, routeMatches: true };
    rows = [message, { ...message, role: 'error', clientId: 'error', content: 'other' }];
    const after = await read();
    assert.deepEqual(after.clientIds, ['actual-client']);
    assert.equal(after.rowCount, 2);
    assert(hasB3PersistenceProof(bindB3PersistedClick(click, before, after)));
    assert(!JSON.stringify(after).includes(prompt));
    for (const content of [{ text: prompt + ' extra' }, { text: prompt, images: ['extra'] }, { text: prompt, hidden: 'extra' }]) {
      rows = [{ ...message, content }]; assert.equal((await read()).candidateCount, 0);
    }
    rows = [{ ...message, sessionId: 'foreign' }];
    const foreign = await read(); assert.equal(foreign.ownerMatches, false); assert.equal(foreign.candidateCount, 0);
    rows = [message, { ...message, clientId: 'second' }]; assert.equal((await read()).candidateCount, 2);
    rows = [message, message]; assert.equal((await read()).ownerMatches, false);
    rows = Array.from({ length: 16 }, (_, i) => ({ ...message, clientId: 'item' + i }));
    assert.equal((await read()).complete, false);
    rows = { result: [message] }; assert.equal((await read()).reason, 'invalid-shape');
    fail = true; const failed = await read(); assert.equal(failed.returned, false); assert.equal(failed.reason, 'read-failed');
    assert(!JSON.stringify(failed).includes('sensitive'));
    fail = false; rows = [message]; changeRoute = true; assert.equal((await read()).routeAfter, false);
    assert(calls > 1);
  } finally { Object.assign(globalThis, saved); }
});
