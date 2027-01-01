import '../boot-settings.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises';
import { PROTOCOL_VERSION, PROVIDER_SHARE_RELAY_CAPABILITY, REMOTE_AGENT_CHANNEL, providerShareGuestPeer, providerShareHostPeer } from '@cindy/device-link';
import { groupFastPolicyStore } from '../../../desktop/src/main/provider-group/fastPolicyStore.js';
import { hostSessionIdFor } from '../../../desktop/src/main/remote-agent/host/sessionIdentity.js';
import { groupHost, MINI } from '../test-support/provider-share-cutover-group.js';
import { cutoverHost, type CutoverHostOptions } from '../test-support/provider-share-cutover-host.js';
import { GUEST_DEVICE, MODEL_ALLOWED } from '../test-support/provider-share-device-link-owner.js';
import { until } from '../test-support/provider-share-relay.js';
import { DEVICE, MEMBER, PROVIDER } from '../test-support/provider-share-world.js';

const CHECK = '/api/device-link/provider-shares/delegations/check';
const FRIEND_DESK = 'owner-desk', FRIEND_SHARE = 'share-of-owner-desk';

function manualSweeps(t: TestContext) {
  const open = globalThis.setInterval, sweeps = new Set<() => void>();
  t.mock.method(globalThis, 'setInterval', ((run: () => void, ms?: number, ...rest: unknown[]) => {
    if (ms !== 5_000 && ms !== 60_000) return open(run, ms, ...rest as []);
    sweeps.add(run);
    return open(() => {}, ms);
  }) as typeof open);
  return () => { for (const run of [...sweeps]) run(); };
}

async function sharingHost(t: TestContext, options: CutoverHostOptions = {}) {
  const sweep = manualSweeps(t);
  const h = await cutoverHost(t, options);
  await h.begin();
  h.desktopCommits();
  async function startedBy(ask: () => Promise<unknown>) {
    const before = h.maker.runs.length;
    await ask();
    await until(() => h.maker.runs.length > before, 'the task to start');
    return h.maker.runs[before]!;
  }
  const open = (sessionId: string) => ({ op: 'open', runId: randomUUID(), agentKind: 'claude-code', payload: { json: {
    sessionId, virtualWorkspace: true, workspace: { workingDir: h.f.profile, platform: process.platform, shell: 'zsh' },
    options: { providerId: PROVIDER, model: MODEL_ALLOWED },
  } } });
  async function computer(device: string, share?: { shareId: string; memberId: string }) {
    const client = h.relay.spawnClient(device, share);
    await until(() => client.getStatus() === 'online', `${device} to connect`);
    const target = share ? providerShareHostPeer(share.shareId, DEVICE) : DEVICE;
    await client.openLink(target, {
      controllerName: device, protocolVersion: PROTOCOL_VERSION, appVersion: 'test', capabilities: share ? [PROVIDER_SHARE_RELAY_CAPABILITY] : [],
    }, 3_000);
    return async (request: object) => {
      const reply = await client.invoke(target, { channel: REMOTE_AGENT_CHANNEL, args: [request] }, 3_000);
      assert.equal(reply.ok, true, JSON.stringify(reply));
    };
  }
  const guestTask = async (sessionId: string) => {
    const guest = await h.guest(GUEST_DEVICE);
    return startedBy(() => guest.talk(sessionId));
  };
  const ownTask = async (device: string) => {
    const ask = await computer(device);
    return startedBy(() => ask(open(`task-of-${device}`)));
  };
  return { ...h, sweep, computer, startedBy, open, guestTask, ownTask };
}

test('turning remote control off ends every task run from elsewhere at once', async t => {
  const h = await sharingHost(t);
  const own = await h.ownTask('my-laptop');
  const guest = await h.guestTask('guest-task');
  assert.deepEqual([own.closed, guest.closed], [false, false]);
  await h.link()!.setEnabled(false);
  await until(() => guest.closed && own.closed, 'both tasks to end', 3_000);
});

test('revoking a computer leaves the tasks of guests who do not depend on it running', async t => {
  const h = await sharingHost(t);
  const guest = await h.guestTask('guest-task');
  await h.link()!.revoke('some-other-computer');
  h.sweep();
  await nextTurn();
  assert.equal(guest.closed, false);
});

async function runningForFriend(t: TestContext) {
  const generation = randomUUID();
  const h = await sharingHost(t, { server: route => route === CHECK
    ? { active: true, generation, expiresAt: Date.now() + 20 * 60_000, ownerDeviceId: FRIEND_DESK } : undefined });
  const guest = { shareId: FRIEND_SHARE, memberId: MEMBER };
  const desk = await h.computer(FRIEND_DESK);
  const grant = { op: 'delegate', action: 'grant', ...guest, guestDeviceId: 'friend-guest', providerId: PROVIDER, model: MODEL_ALLOWED, sessionId: 'delegated', generation,
    fastPolicy: { group: PROVIDER, revision: 1, allowFast: true } };
  for (let tries = 0; !await desk(grant).then(() => true, () => false); tries++) {
    assert.ok(tries < 400, 'the grant was never accepted');
    await delay(10);
  }
  const ask = await h.computer('friend-guest', guest);
  const delegated = await h.startedBy(() => ask(h.open('delegated')));
  return { ...h, delegated, desk, guest: ask };
}

test('revoking the computer this one runs shared tasks for ends those tasks at once and leaves everyone else running', async t => {
  const h = await runningForFriend(t);
  const own = await h.ownTask('my-laptop');
  const guest = await h.guestTask('guest-of-this-computer');
  await h.link()!.revoke(FRIEND_DESK);
  await until(() => h.delegated.closed, 'the task run for the revoked computer to end', 3_000);
  h.sweep();
  await nextTurn();
  assert.deepEqual([own.closed, guest.closed], [false, false]);
});

test('a computer revoked in the desktop window loses the tasks run for it without waiting for the next sweep', async t => {
  const h = await runningForFriend(t);
  const guest = await h.guestTask('guest-of-this-computer');
  h.desktopCommits(settings => { settings.revokedControllers = [...settings.revokedControllers ?? [], FRIEND_DESK]; });
  await until(() => h.delegated.closed, 'the task run for the revoked computer to end', 4_000);
  h.sweep();
  await nextTurn();
  assert.equal(guest.closed, false);
});

test('turning remote control off ends the tasks run for another computer at once', async t => {
  const h = await runningForFriend(t);
  await h.link()!.setEnabled(false);
  await until(() => h.delegated.closed, 'the task run for another computer to end', 3_000);
});

test('when the computer that shares turns Fast off, the shared task this computer runs for it stops using Fast', async t => {
  const h = await runningForFriend(t);
  const task = hostSessionIdFor(providerShareGuestPeer(FRIEND_SHARE, MEMBER, 'friend-guest'), 'delegated');
  assert.equal(groupFastPolicyStore.allows(task), true);
  await h.desk({ op: 'fast-policy', group: PROVIDER, revision: 2, allowFast: false });
  assert.equal(groupFastPolicyStore.allows(task), false);
});

async function lentToMini(t: TestContext) {
  manualSweeps(t);
  const h = await groupHost(t);
  h.desktopCommits();
  const reply = await h.allocate();
  assert.equal(reply.ok && (reply.result as { deviceId?: string } | null)?.deviceId, MINI, JSON.stringify(reply));
  async function takenBackWhileServerIsSlow(change: () => Promise<unknown>, within: number) {
    h.server.silent = true;
    try {
      await change();
      await until(() => h.withdrawn.length > 0, 'the lent task to be taken back', within).catch(() => {});
      return h.withdrawn.length > 0;
    } finally { h.server.answer(); }
  }
  return { ...h, takenBackWhileServerIsSlow };
}

test('revoking a computer takes back the shared tasks lent to it at once and leaves those lent to others alone', async t => {
  const h = await lentToMini(t);
  assert.equal(await h.takenBackWhileServerIsSlow(() => h.link()!.revoke('some-other-computer'), 500), false);
  assert.equal(await h.takenBackWhileServerIsSlow(() => h.link()!.revoke(MINI), 3_000), true);
});

test('turning remote control off takes back the shared tasks lent to other computers at once', async t => {
  const h = await lentToMini(t);
  assert.equal(await h.takenBackWhileServerIsSlow(() => h.link()!.setEnabled(false), 3_000), true);
});
