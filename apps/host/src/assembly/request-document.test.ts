import assert from 'node:assert/strict';
import test from 'node:test';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { createRequestDocumentRegistry } from './request-document.js';

test('authenticated request registration captures exactly one original document and owner generation', () => {
  const registry = createRequestDocumentRegistry();
  const navigation = new AbortController();
  const controller = new AbortController();
  const owner = { dataOwnerId: 'one', ownerGeneration: 1 };
  let live = owner;
  let reply = () => true;
  let finish = () => {};
  const context: HostIpcHandlerContext = {
    owner, signal: controller.signal, caller: 'local', callerDocument: 'tab', nativeHostInstance: 'fixture',
    assertCallerAuthorized() {}, registerReplyCheck(check) { reply = check; }, onReplyFinished(fn) { finish = fn; },
  };
  const registration = { owner, connection: Symbol(), document: 'tab', signal: navigation.signal };
  const capture = (ctx: HostIpcHandlerContext) => registry.capture(ctx, () => live, { assertCurrent() {} });
  assert.equal(capture(context), null);
  registry.bindAuthenticatedRequest(context, registration);
  assert.equal(capture({ ...context }), null);
  const other = { ...context, callerDocument: 'other-document' };
  registry.bindAuthenticatedRequest(other, registration);
  assert.equal(capture(other), null);
  const original = capture(context);
  assert.ok(original);
  assert.equal(capture(context), null);
  assert.equal(reply(), true);
  live = { ...owner, ownerGeneration: 3 };
  assert.equal(reply(), false);
  assert.throws(original.assertCurrent);
  finish();
  assert.equal(original.signal.aborted, true);
});

test('navigation and request cancellation independently invalidate a captured reply', () => {
  for (const which of ['request', 'navigation']) {
    const registry = createRequestDocumentRegistry();
    const request = new AbortController();
    const navigation = new AbortController();
    const owner = { dataOwnerId: 'A', ownerGeneration: 7 };
    let reply = () => true;
    const ctx: HostIpcHandlerContext = { owner, signal: request.signal, caller: 'local', callerDocument: 'd',
      nativeHostInstance: 'fixture', assertCallerAuthorized() {}, registerReplyCheck(fn) { reply = fn; }, onReplyFinished() {} };
    registry.bindAuthenticatedRequest(ctx, { connection: Symbol(), document: 'd', owner, signal: navigation.signal });
    const scope = registry.capture(ctx, () => owner, { assertCurrent() {} });
    assert.ok(scope);
    (which === 'navigation' ? navigation : request).abort();
    assert.equal(reply(), false);
    assert.throws(scope.assertCurrent);
  }
});
