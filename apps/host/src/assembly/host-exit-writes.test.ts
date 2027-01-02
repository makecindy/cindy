import assert from 'node:assert/strict';
import test from 'node:test';
import { createHostExitWrites } from './host-exit-writes.js';

function exitWrites(closeLocalAgent = () => Promise.resolve()) {
  const warnings: [string[], string][] = [];
  return { warnings, writes: createHostExitWrites({ closeLocalAgent, warn: (unfinished, reason) => warnings.push([unfinished, reason]) }) };
}

test('work that was still running when the cleanup used up the limit gets one last short moment', async () => {
  const { writes, warnings } = exitWrites();
  const finish = writes.close(0);
  const removing = Promise.withResolvers<void>();
  void writes.hold(removing.promise);
  const finished = finish();
  setImmediate(removing.resolve);
  await finished;
  assert.deepEqual(warnings, []);
});

test('everything that is still open when the limit passes is named once, and failed work that already ended is not', async () => {
  const { writes, warnings } = exitWrites(() => new Promise(() => {}));
  await assert.rejects(writes.hold(Promise.reject(new Error('already reported'))));
  void writes.hold(new Promise(() => {}));
  await assert.rejects(writes.close(0)(), { message: 'HOST_EXIT_WRITES_TIMED_OUT' });
  assert.deepEqual(warnings, [[['local-agent', 'deleted-tasks'], 'HOST_EXIT_WRITES_TIMED_OUT']]);
});
