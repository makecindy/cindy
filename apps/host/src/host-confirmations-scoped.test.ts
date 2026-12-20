import assert from 'node:assert/strict';
import test from 'node:test';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { createHostConfirmations } from './host-confirmations.js';

const owner = { dataOwnerId: 'a', ownerGeneration: 2 };
const prompt = { ghostId: 'fixture', ghostName: 'fixture', body: 'approve?', danger: false, cancelText: null, confirmText: null };

function client(controller: ReturnType<typeof createHostConfirmations>, document: string) {
  const events: string[] = [];
  const disconnect = controller.connect('same caller', () => assert.fail('unexpected connection-wide confirmation'));
  const connection = disconnect.registerDocument(document, owner, event => {
    events.push((event.payload as { requestId: string }).requestId);
    return true;
  });
  assert.ok(connection);
  const context: HostIpcHandlerContext = { caller: 'local', callerDocument: document, nativeHostInstance: 'fixture',
    owner, signal: new AbortController().signal, assertCallerAuthorized() {}, registerReplyCheck() {}, onReplyFinished() {} };
  assert.ok(connection.bindAuthenticatedRequest(context));
  const scope = controller.captureDocument(context, () => owner, { assertCurrent() {} });
  assert.ok(scope);
  return { connection, scope, events, disconnect };
}

test('two same-caller connections cannot confirm or dismiss each other’s requests', async () => {
  const controller = createHostConfirmations({ current: () => true });
  const a = client(controller, 'a');
  const b = client(controller, 'b');
  const decision = controller.confirmDocument(a.scope, prompt);
  assert.equal(a.events.length, 1);
  assert.deepEqual(b.events, []);
  const id = a.events[0];
  assert.equal(controller.resolve('same caller', 'confirm', id, true), false);
  assert.equal(b.connection.resolve('confirm', id, true), false);
  assert.equal(a.connection.resolve('confirm', 'wrong', true), false);
  assert.equal(a.connection.resolve('install', id, true), false);
  assert.equal(a.connection.resolve('confirm', id, true), true);
  assert.equal(await decision, true);
  assert.equal(a.connection.resolve('confirm', id, true), false);
  assert.deepEqual(a.events, [id, id]);
  assert.deepEqual(b.events, []);
  controller.close();
});

test('navigation, disconnect and owner retirement cancel an outstanding confirmation', async () => {
  for (const reason of ['navigate', 'disconnect', 'owner']) {
    const controller = createHostConfirmations({ current: () => true });
    const a = client(controller, 'same-document');
    const request = controller.confirmDocument(a.scope, prompt);
    if (reason === 'owner') controller.close();
    else if (reason === 'disconnect') a.disconnect();
    else a.connection.retire();
    assert.equal(await request, false);
    assert.equal(a.connection.resolve('confirm', a.events[0], true), false);
    if (reason !== 'owner') {
      const replacement = client(controller, 'same-document');
      assert.equal(await controller.confirmDocument(a.scope, prompt), false);
      assert.deepEqual(replacement.events, []);
    }
    controller.close();
  }
});
