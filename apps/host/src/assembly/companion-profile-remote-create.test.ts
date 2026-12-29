import assert from 'node:assert/strict';
import test from 'node:test';
import { HOST_IPC_CONTRACT_HEADER } from '@cindy/maker-shared/host-ipc-registry';
import { RemoteResourceRegistryError } from '../../../desktop/src/main/device-link/remoteResourceRegistry.js';
import { createHostRemoteCompanionCreator } from './companion-profile.js';

function fakeRoute(body: { ok: true; result?: unknown } | { ok: false; error: { code: string; message: string } }) {
  const calls: Array<{ channel: string; caller: string; headers: Record<string, string>; body: { args: unknown[]; owner: unknown }; assertCallerAuthorized?: () => void }> = [];
  return {
    calls,
    route: { async handle(request: (typeof calls)[number]) { calls.push(request); return { status: body.ok ? 200 : 400, body }; } },
  };
}

const owner = { dataOwnerId: 'owner-1', ownerGeneration: 3 };
const input = { id: 'bot_mobile_0123', name: 'Mochi', avatarImageBase64: 'aW1n', locale: 'zh-CN' };

test('remote companion creator routes through the local bots:create contract with an invitation', async () => {
  const { route, calls } = fakeRoute({ ok: true, result: { id: input.id } });
  let rosterChanges = 0;
  const assertAccess = () => {};
  const create = createHostRemoteCompanionCreator({
    route: route as never, instance: 'instance-1', owner: () => owner, rosterChanged: () => { rosterChanges += 1; },
  });

  await create(input, assertAccess);

  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.channel, 'local-db:bots:create');
  assert.match(call.caller, /^local-api:/);
  assert.equal(call.headers['x-cindy-host-instance'], 'instance-1');
  assert.ok(call.headers[HOST_IPC_CONTRACT_HEADER]);
  assert.deepEqual(call.body, { args: [{ ...input, prepareInvitation: true }], owner });
  assert.equal(call.assertCallerAuthorized, assertAccess);
  assert.equal(rosterChanges, 1);
});

test('remote creation exposes only a fixed model sync error for a typed visibility rejection', async () => {
  const { route } = fakeRoute({ ok: false, error: { code: 'MODEL_VISIBILITY_NOT_READY', message: 'private diagnostics' } });
  let rosterChanges = 0;
  const create = createHostRemoteCompanionCreator({
    route: route as never, instance: 'instance-1', owner: () => owner, rosterChanged: () => { rosterChanges += 1; },
  });
  await assert.rejects(create(input, () => {}), (error: unknown) => {
    assert.ok(error instanceof RemoteResourceRegistryError);
    assert.equal(error.code, 'MODEL_VISIBILITY_NOT_READY');
    assert.equal(error.message, 'Model settings have not synced');
    return true;
  });
  assert.equal(rosterChanges, 0);
});

test('remote companion creator surfaces the Host error code and skips the roster change', async () => {
  const { route } = fakeRoute({ ok: false, error: { code: 'INVALID_PARAMS', message: 'Model route unavailable' } });
  let rosterChanges = 0;
  const create = createHostRemoteCompanionCreator({
    route: route as never, instance: 'instance-1', owner: () => owner, rosterChanged: () => { rosterChanges += 1; },
  });

  await assert.rejects(create(input, () => {}), { message: '[INVALID_PARAMS] Model route unavailable' });
  assert.equal(rosterChanges, 0);
});
