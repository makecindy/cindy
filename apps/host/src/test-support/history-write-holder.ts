import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mock } from 'node:test';
import path from 'node:path';
import { withSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { HistoryWriteIsolation, physicalHistoryDirectory } from '../agent/history-write-isolation.js';

const [root, execution] = process.argv.slice(2);
const store = new HistoryWriteIsolation(path.join(root, 'isolation.db'));
const directory = physicalHistoryDirectory(root);
mock.timers.enable({ apis: ['setTimeout'] });
const started = Promise.withResolvers<void>();
void withSendToSessionLock('A', async () => {
  store.claim(execution, { resources: [directory], executor: execution, baseline: 'no-object' });
  started.resolve();
  await new Promise<void>(() => {});
});
await started.promise;
process.send!('claimed');
await once(process, 'message');
const next = withSendToSessionLock('A', async () => {
  assert.throws(() => store.claim('next', { resources: [directory], executor: 'next', baseline: 'no-object' }), /pending/);
});
mock.timers.tick(300_001);
await next;
process.send!('bailed');
await once(process, 'message');
process.exit(73);
