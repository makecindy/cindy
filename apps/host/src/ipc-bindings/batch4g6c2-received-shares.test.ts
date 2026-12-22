import '../boot-settings.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createParityServer } from '../../../desktop/src/main/device-link/__tests__/providerShareReceivedParity.ts';
import { LOCAL, MINI, providerGroupFixture as fixture } from '../test-support/provider-group-fixture.ts';
import { assembleHostReceivedShares } from '../test-support/received-shares.ts';

const SHARE = { ...LOCAL, key: 'share:a:anthropic', kind: 'share', agentDeviceId: 'share:a', providerId: 'anthropic' };
const settle = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };

async function withShareList(t: TestContext, encryptedSharing = false) {
  const server = createParityServer();
  const shares = assembleHostReceivedShares(t, server, { encryptedSharing: () => encryptedSharing });
  const f = await fixture(t, { receivedShares: shares.guest, profileHold: shares.profileHold });
  f.desktopReplace(f.files.groups, { groups: { anthropic: { members: [LOCAL, MINI, SHARE] } } });
  return { f, server, ...shares };
}

async function refusal(command: Promise<unknown>): Promise<string> {
  let message = '';
  await assert.rejects(command, (error: { code?: string; message?: string }) => {
    message = error.message ?? '';
    return error.code === 'UNSUPPORTED_CAPABILITY';
  });
  return message;
}

test('with the received-share list known, get and candidates refuse a shared computer as known but unreachable, asking and writing nothing', async t => {
  const { f, server, guest } = await withShareList(t);
  server.reply({ rows: ['a'] });
  guest.start();
  await settle();
  assert.equal(guest.state(), 'confirmed');
  f.hold();
  const before = f.snapshot();
  assert.match(await refusal(f.command({ action: 'get', providerId: 'anthropic' })), /knows the shared computer list but cannot reach/);
  assert.match(await refusal(f.command({ action: 'candidates', providerId: 'anthropic' })), /knows the shared computer list but cannot reach/);
  assert.deepEqual(f.statuses, [501, 501]);
  assert.deepEqual(f.invokes, [], 'no computer was asked');
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.snapshot(), before);
  assert.equal((await f.command({ action: 'get', providerId: 'work-key' }) as { providerId: string }).providerId, 'work-key');
});

test('while the list is unavailable, or Agent-Net sharing hides it, the refusal says the list is unavailable', async t => {
  for (const [label, encrypted, reply] of [['server refusal', false, { status: 403, code: 'PERMISSION_DENIED' }],
    ['Agent-Net sharing', true, undefined]] as const) {
    await t.test(label, async t => {
      const { f, server, guest } = await withShareList(t, encrypted);
      if (reply) server.reply(reply);
      guest.start();
      await settle();
      assert.equal(guest.state(), 'unavailable');
      assert.equal(server.hits, reply ? 1 : 0);
      f.hold();
      assert.match(await refusal(f.command({ action: 'get', providerId: 'anthropic' })), /shared computer list is unavailable/);
      assert.match(await refusal(f.command({ action: 'candidates', providerId: 'anthropic' })), /shared computer list is unavailable/);
      assert.deepEqual(f.writes, []);
    });
  }
});

test('during a profile hold the Host share poller writes nothing as members change, shares leave and the list fails', async t => {
  const { f, server, guest } = await withShareList(t);
  f.hold();
  const before = f.snapshot();
  server.reply({ rows: ['a', 'b'] });
  guest.start();
  await settle();
  for (const reply of [{ rows: ['a'] }, { rows: [] }, { status: 403, code: 'PERMISSION_DENIED' }, { offline: true as const }, { rows: ['b'] }]) {
    server.reply(reply);
    await guest.refresh('hold');
    await settle();
  }
  assert.equal(server.hits, 6);
  assert.deepEqual(guest.list().map(share => share.shareId), ['b']);
  assert.deepEqual(f.writes, [], 'guest prefs pruning and removal are no-ops on the Host');
  assert.deepEqual(f.snapshot(), before);
});
