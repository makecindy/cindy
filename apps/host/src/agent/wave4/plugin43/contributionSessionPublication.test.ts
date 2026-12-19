import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { REMOTE_RESOURCE_INVOKE_CHANNEL } from '@cindy/device-link';
import { runDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { OPERATION } from './contributionBackend.fixture.js';
import { createSessionHarness, runPeer } from './contributionSession.fixture.js';

test('the original task prepares, is refused without an explicit approval, then submits once after approval', async t => {
  const f = await createSessionHarness(t);
  const author = f.session('author');
  const other = f.session('other');

  const prepared = await author.prepare();
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  const id = prepared.result.preparedId as string;
  assert.equal(f.prepares(), 0, 'preparing a preview never reaches the service');

  const refused = await author.submit(id);
  assert.deepEqual(refused, { ok: false, errorCode: 'MUTATION_CANCELLED' });
  assert.equal(f.confirmations.length, 1);
  assert.deepEqual(f.confirmations[0].metadata, { hostOwnedConfirmation: 'plugin_contribution' });
  assert.equal(f.confirmations[0].input.prepared_id, id);
  assert.equal(f.confirmations[0].input.sha256, prepared.result.sha256);
  assert.equal(f.confirmations[0].input.version, '1.0.0');
  assert.equal(f.prepares(), 0);

  for (const action of [other.submit(id), other.status(id), other.cancel(id)]) {
    const result = await action;
    assert.equal(result.ok, false, JSON.stringify(result));
  }
  assert.equal(f.confirmations.length, 1, 'another task never reaches a confirmation for this draft');

  f.decisions.push('allow');
  assert.equal((await author.submit(id)).ok, true);
  const done = await f.settled(author, id);
  assert.equal(done.operation?.status, 'succeeded');
  const replay = await author.submit(id);
  assert.equal(replay.ok, false, 'a finished preview cannot be submitted again');
  assert.equal(f.confirmations.length, 2, 'the replay is refused before asking again');
  assert.equal(f.prepares(), 1);
  assert.equal(f.backend.uploads.length, 1);
  assert.equal(f.commits(), 1);
  await f.tempEmpty();

  const borrowed = await runDeviceLinkInvokeContext({ controllerDeviceId: 'device-1', channel: REMOTE_RESOURCE_INVOKE_CHANNEL },
    () => author.prepare());
  assert.deepEqual(borrowed.ok, false, 'a device link context cannot borrow the task source');
});

test('a withdrawn permission, an account switch or a hold while the confirmation is pending never uploads', async t => {
  const f = await createSessionHarness(t);
  const author = f.session('author');

  const first = (await author.prepare()).result.preparedId as string;
  f.decisions.push('allow');
  f.onConfirm(() => { author.live.current = false; });
  assert.equal((await author.submit(first)).ok, false);
  author.live.current = true;

  const second = (await author.prepare()).result.preparedId as string;
  f.decisions.push('allow');
  f.onConfirm(() => { author.live.allowed = false; });
  assert.equal((await author.submit(second)).errorCode, 'PERMISSION_DENIED');
  author.live.allowed = true;

  const third = (await author.prepare()).result.preparedId as string;
  f.decisions.push('allow');
  f.onConfirm(() => { f.state.held = true; f.state.generation++; });
  assert.equal((await author.submit(third)).ok, false);
  f.state.held = false;

  const fourth = (await author.prepare()).result.preparedId as string;
  f.decisions.push('allow');
  f.onConfirm(() => f.boot.auth.switchAccount('someone-else'));
  assert.equal((await author.submit(fourth)).ok, false);
  f.onConfirm(() => {});

  assert.equal(f.prepares(), 0);
  assert.equal(f.backend.uploads.length, 0);
  assert.equal(f.commits(), 0);
});

test('Full Access submits without a prompt and the original task can cancel an in-flight submission', async t => {
  const f = await createSessionHarness(t);
  const author = f.session('author', 'bypassPermissions');
  const holdServer = Promise.withResolvers<unknown>();
  const serverHit = Promise.withResolvers<void>();
  f.backend.replies.set('POST /api/plugin-contributions/prepare', holdServer.promise);
  f.backend.hooks.set('POST /api/plugin-contributions/prepare', () => serverHit.resolve());

  const id = (await author.prepare()).result.preparedId as string;
  assert.equal((await author.submit(id)).ok, true);
  assert.equal(f.confirmations.length, 0);
  await serverHit.promise;
  assert.equal((await f.session('other', 'bypassPermissions').cancel(id)).ok, false);
  assert.equal((await author.cancel(id)).ok, true);
  const cancelled = await f.settled(author, id);
  assert.equal(cancelled.errorCode, 'MUTATION_CANCELLED');
  holdServer.resolve({});
  await f.tempEmpty();
  assert.equal(f.backend.uploads.length, 0);
  assert.equal(f.commits(), 0);
});

test('an upload whose receipt is lost is never sent again after the Host exits and the next Host process reconciles it', async t => {
  const f = await createSessionHarness(t);
  const author = f.session('author', 'bypassPermissions');
  const stalled = Promise.withResolvers<unknown>();
  const polled = Promise.withResolvers<void>();
  f.backend.replies.set(`GET /api/plugin-contributions/operations/${OPERATION}`, stalled.promise);
  f.backend.hooks.set(`GET /api/plugin-contributions/operations/${OPERATION}`, () => polled.resolve());

  const id = (await author.prepare()).result.preparedId as string;
  assert.equal((await author.submit(id)).ok, true);
  await polled.promise;
  const pending = f.journal();
  assert.ok(pending, 'the pending commit is in the ledger before any result is known');
  assert.equal((await author.submit(id)).ok, true, 'a replay while the result is unknown does not resend');
  assert.equal(f.commits(), 1);

  const exiting = f.boot.owners.retire();
  stalled.resolve({});
  await exiting;
  assert.equal(f.boot.owners.sessionContribution(), null);
  assert.equal((await author.status(id)).ok, false, 'a late call after Host exit finds no executor');
  assert.equal((await author.submit(id)).ok, false);
  assert.equal(f.commits(), 1);
  assert.equal(f.backend.uploads.length, 1);

  f.backend.replies.delete(`GET /api/plugin-contributions/operations/${OPERATION}`);
  f.backend.hooks.delete(`GET /api/plugin-contributions/operations/${OPERATION}`);
  f.boot.closeDb();
  await f.boot.releaseLease();
  const peerTemp = path.join(f.root, 'temp-next');
  fs.mkdirSync(peerTemp, { recursive: true });
  const next = await runPeer(f.root, {
    mode: 'reconcile-succeed',
    root: f.root, profile: f.profile, importSource: f.importSource,
    tempDir: peerTemp, backendOrigin: f.backend.origin, ownerId: f.ownerId, instanceId: f.instanceId(),
  });
  assert.equal(next.admitted, true);
  assert.notEqual(next.pid, process.pid);
  assert.equal(next.operationStatus, 'succeeded');
  assert.equal(f.prepares(), 1);
  assert.equal(f.backend.uploads.length, 1);
  assert.equal(f.commits(), 1);
  assert.equal(fs.readFileSync(pending, 'utf8'), '[]');
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const sf = next.slowFs as { seed: number; positiveCount: number; maxMs: number };
    t.diagnostic(`peer-reconcile pid=${next.pid} seed=${sf.seed} positive=${sf.positiveCount} maxMs=${sf.maxMs}`);
  }
});
