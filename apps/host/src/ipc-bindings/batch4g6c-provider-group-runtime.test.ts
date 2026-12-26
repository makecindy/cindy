import '../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';
import { DeviceLinkError, MetadataContinuityReader, PROTOCOL_VERSION } from '@cindy/device-link';
import { describeRemoteError, isAccessRevokedRemoteError } from '@cindy/maker-shared/device-link-contract';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.ts';
import { DEVICE_LINK_PUSH } from '../../../desktop/src/shared/deviceLinkIpc.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostProviderGroupContinuity } from '../agent/provider-group-continuity.ts';
import { createHostProviderGroupRuntime } from '../agent/provider-group-runtime.ts';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.ts';
import { createHostDeviceLink } from '../device-link.ts';
import { startClassicDeviceLinkRelay } from '../test-support/classic-device-link-relay.mjs';
import { LOCAL, MINI, MINI_KEY, identity, minicomputer, providerGroupFixture as fixture, self } from '../test-support/provider-group-fixture.ts';

type HostGroupLink = NonNullable<ReturnType<Parameters<typeof createHostProviderGroupRuntime>[0]['deviceLink']>>;
const SHARE = { ...LOCAL, key: 'share:share-1:anthropic', kind: 'share', agentDeviceId: 'share:share-1', providerId: 'anthropic' };
const DESK_SELF_KEY = `device:${self}:anthropic`;
const oldVersion = () => ({ ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'not offered' } });
const wire = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;

async function waitFor(check: () => boolean, label: string) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    // real-wait: polls state owned by real loopback sockets and the Desktop's asynchronous settings write; neither offers the test an event to await.
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for ${label}`);
}

for (const scenario of [
  { name: 'the Mini answers', providerId: 'anthropic', mini: 'online', state: 'available' },
  { name: 'the Mini is offline', providerId: 'anthropic', mini: 'offline', state: null },
  { name: 'the Mini is an old version', providerId: 'anthropic', mini: 'old', state: null },
  { name: 'an API key account group', providerId: 'work-key', mini: 'online', state: undefined },
] as const) {
  test(`get matches the Desktop runtime field by field: ${scenario.name}`, async t => {
    const f = await fixture(t);
    if (scenario.mini === 'offline') f.peers.delete('mini');
    if (scenario.mini === 'old') f.peers.set('mini', oldVersion);
    f.hold();
    const before = f.snapshot();
    const host = await f.command({ action: 'get', providerId: scenario.providerId }) as { members: { key: string; state: string }[] };
    assert.deepEqual(f.statuses, [200]);
    assert.deepEqual(f.writes, [], 'the Host read writes nothing');
    assert.deepEqual(f.snapshot(), before);
    const desktop = await f.desktopRuntime().router.view(scenario.providerId, { includeGuestSupport: true });
    assert.deepEqual(host, wire(desktop));
    if (scenario.providerId === 'anthropic') {
      const local = host.members.find(member => member.key === 'local') as { running?: number; quota?: { usedPercent: number } };
      assert.equal(local.running, 1);
      assert.equal(local.quota?.usedPercent, 10);
      assert.ok(f.usageReads.includes('claude:anthropic') && f.usageReads.includes('local-load'), JSON.stringify(f.usageReads));
      const mini = host.members.find(member => member.key === MINI_KEY) as { quota?: { usedPercent: number } };
      assert.equal(mini.quota?.usedPercent, scenario.mini === 'online' ? 55 : undefined);
    }
    if (scenario.state !== undefined) {
      const mini = host.members.find(member => member.key === MINI_KEY);
      assert.ok(mini, 'the Mini stays in the view');
      if (scenario.state) assert.equal(mini.state, scenario.state);
      else assert.notEqual(mini.state, 'available');
      assert.ok(f.invokes.length > 0 && f.invokes.every(call => call.peer === 'mini'
        && ['maker:provider:list', 'maker:usage:claude-subscription', 'maker:remote-agent:v1'].includes(call.channel)), JSON.stringify(f.invokes));
    }
  });
}

test('get keeps a legacy cooling file and leaves an account group unmigrated during a hold; the Desktop would write', async t => {
  const f = await fixture(t);
  const until = Date.now() + 3_600_000;
  f.desktopReplace(f.files.cooling, { cooling: { anthropic: { local: until } } });
  f.hold();
  const before = f.snapshot();
  const first = await f.command({ action: 'get', providerId: 'anthropic' }) as { members: { key: string; state: string }[] };
  await f.command({ action: 'get', providerId: 'work-key' });
  const again = await f.command({ action: 'get', providerId: 'anthropic' });
  assert.deepEqual(f.statuses, [200, 200, 200]);
  assert.deepEqual(f.writes, [], 'cooling is remembered in memory, the group setup is not migrated');
  assert.deepEqual(f.snapshot(), before);
  assert.notEqual(first.members.find(member => member.key === 'local')?.state, 'available', 'the legacy cooling still applies');
  assert.deepEqual(again, first, 'the next read sees the converted cooling from memory');
  const desktop = wire(await f.desktopRuntime().router.view('anthropic', { includeGuestSupport: true })) as typeof first;
  const coolingUntil = (view: typeof first) => (view.members.find(member => member.key === 'local') as { coolingUntil?: number }).coolingUntil;
  const [hostUntil, desktopUntil] = [coolingUntil(first), coolingUntil(desktop)];
  assert.ok(typeof hostUntil === 'number' && typeof desktopUntil === 'number' && Math.abs(hostUntil - desktopUntil) < 5_000);
  const withoutCooling = (view: typeof first) => ({ ...view, members: view.members.map(member => ({ ...member, coolingUntil: 0 })) });
  assert.deepEqual(withoutCooling(first), withoutCooling(desktop));
  await waitFor(() => identity(f.files.cooling) !== before.cooling, 'the Desktop cooling write');
});

test('a computer revoking this Host drops its cached directory: the next get asks again', async t => {
  const f = await fixture(t);
  f.hold();
  const first = await f.command({ action: 'get', providerId: 'anthropic' }) as { members: { key: string; state: string }[] };
  assert.equal(first.members.find(member => member.key === MINI_KEY)?.state, 'available');
  const asked = f.invokes.length;
  f.peers.delete('mini');
  await f.command({ action: 'get', providerId: 'anthropic' });
  assert.equal(f.invokes.length, asked);
  f.remotePush('mini', DEVICE_LINK_PUSH.ACCESS_REVOKED);
  const after = await f.command({ action: 'get', providerId: 'anthropic' }) as typeof first;
  assert.ok(f.invokes.length > asked, 'the revoke invalidated the Mini directory');
  assert.notEqual(after.members.find(member => member.key === MINI_KEY)?.state, 'available');
  assert.deepEqual(f.writes, []);
});

test('get refuses a group with a shared computer as unsupported: no partial view, nothing asked or written', async t => {
  const f = await fixture(t);
  f.desktopReplace(f.files.groups, { groups: { anthropic: { members: [LOCAL, MINI, SHARE] } } });
  f.hold();
  const before = f.snapshot();
  await assert.rejects(f.command({ action: 'get', providerId: 'anthropic' }),
    (error: { code?: string; message?: string }) => error.code === 'UNSUPPORTED_CAPABILITY' && !/unreachable|removed/i.test(error.message ?? ''));
  assert.deepEqual(f.statuses, [501]);
  assert.deepEqual(f.invokes, [], 'refused before any computer is asked');
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.snapshot(), before);
  assert.equal((await f.command({ action: 'get', providerId: 'work-key' }) as { providerId: string }).providerId, 'work-key');
});

test('candidates are refused as a whole until shared computers have a Host source', async t => {
  const f = await fixture(t);
  f.hold();
  await assert.rejects(f.command({ action: 'candidates', providerId: 'anthropic' }), { code: 'UNSUPPORTED_CAPABILITY' });
  assert.deepEqual(f.statuses, [501]);
  assert.deepEqual(f.invokes, [], 'no computer was listed or asked');
  assert.deepEqual(f.writes, []);
});

function deskGroup(extra: Record<string, unknown>[] = []) {
  const members = [MINI, { ...LOCAL, key: DESK_SELF_KEY, kind: 'device', agentDeviceId: self }, ...extra];
  return {
    providerId: 'anthropic',
    config: { members },
    members: members.map(member => ({ key: member.key, kind: member.kind, state: 'available', running: 0, limit: 4 })),
  };
}

for (const mini of ['online', 'offline'] as const) {
  test(`remote-view asks the group's computer and marks members this Host cannot reach: the Mini is ${mini}`, async t => {
    const f = await fixture(t);
    const requests: unknown[] = [];
    f.peers.set('desk', (channel, args) => {
      requests.push([channel, args[0]]);
      return { ok: true, result: deskGroup() };
    });
    if (mini === 'offline') f.peers.delete('mini');
    f.hold();
    const before = f.snapshot();
    const view = await f.command({ action: 'remote-view', deviceId: 'desk', providerId: 'anthropic' }) as {
      members: { key: string; state: string; unreachableHere?: boolean }[];
    };
    assert.deepEqual(f.statuses, [200]);
    assert.deepEqual(requests, [['provider-group:remote', { action: 'view', providerId: 'anthropic', includeGuestSupport: true }]]);
    assert.deepEqual(view.members.map(member => [member.key, member.state, member.unreachableHere === true]), [
      [MINI_KEY, 'available', mini === 'offline'],
      [DESK_SELF_KEY, 'available', false],
    ]);
    assert.deepEqual(f.invokes, [
      { peer: 'desk', channel: 'provider-group:remote', noResultCache: false },
      { peer: 'mini', channel: 'maker:provider:list', noResultCache: false },
    ]);
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.snapshot(), before);
  });
}

test('remote-view refuses a remote group with a shared computer instead of marking it unreachable', async t => {
  const f = await fixture(t);
  f.peers.set('desk', () => ({ ok: true, result: deskGroup([SHARE]) }));
  f.hold();
  await assert.rejects(f.command({ action: 'remote-view', deviceId: 'desk', providerId: 'anthropic' }), { code: 'UNSUPPORTED_CAPABILITY' });
  assert.deepEqual(f.statuses, [501]);
  assert.deepEqual(f.invokes.map(call => call.peer), ['desk'], 'the shared computer itself is never probed');
  assert.deepEqual(f.writes, []);
});

for (const revoked of ['desk', 'mini'] as const) {
  test(`remote-view after the ${revoked === 'desk' ? "group's computer" : 'member'} revokes this Host during the member lookup`, async t => {
    const f = await fixture(t);
    f.peers.set('desk', () => ({ ok: true, result: deskGroup() }));
    const mini = f.peers.get('mini')!;
    let lookups = 0;
    f.peers.set('mini', (channel, args) => {
      lookups += 1;
      f.revoke(revoked);
      return mini(channel, args);
    });
    f.hold();
    const command = f.command({ action: 'remote-view', deviceId: 'desk', providerId: 'anthropic' });
    if (revoked === 'desk') {
      await assert.rejects(command, (error: { code?: string; message?: string; config?: unknown }) => {
        assert.equal(error.config, undefined);
        assert.equal(error.code, 'PRECONDITION_FAILED');
        assert.match(error.message ?? '', /ACCESS_REVOKED/, 'the window shows it as a revoke');
        return true;
      });
      assert.equal(lookups, 1, 'the revoke happened while the member lookup was in flight');
    } else {
      const view = await command as { config?: unknown; members: { key: string; unreachableHere?: boolean }[] };
      assert.ok(view.config, 'a member revoking is not the group computer revoking');
      assert.equal(view.members.find(member => member.key === MINI_KEY)?.unreachableHere, true, 'the Mini answer read across its revoke is discarded');
    }
    assert.deepEqual(f.invokes.map(call => call.peer), ['desk', 'mini']);
    assert.deepEqual(f.writes, []);
  });
}

const assertRevokedForWindow = (error: { code?: string; message?: string; config?: unknown }) => {
  assert.equal(error.config, undefined);
  assert.equal(error.code, 'PRECONDITION_FAILED');
  assert.match(error.message ?? '', /ACCESS_REVOKED/);
  assert.equal(isAccessRevokedRemoteError(error), true);
  assert.equal(describeRemoteError(error.message ?? null), '这台电脑已撤销手机访问权限。');
  return true;
};

test('remote-view refuses when the group computer revokes while answering: the members are never asked', async t => {
  const f = await fixture(t);
  f.peers.set('desk', () => {
    f.revoke('desk');
    return { ok: true, result: deskGroup() };
  });
  f.hold();
  await assert.rejects(f.command({ action: 'remote-view', deviceId: 'desk', providerId: 'anthropic' }), assertRevokedForWindow);
  assert.deepEqual(f.statuses, [409]);
  assert.deepEqual(f.invokes.map(call => call.peer), ['desk']);
  assert.deepEqual(f.writes, []);
});

for (const desk of ['internal error', 'explicit denial'] as const) {
  test(`remote-view when the group computer answers with ${desk === 'internal error' ? 'an internal error: the error stays, not a revoke' : 'an explicit denial: a revoke'}`, async t => {
    const f = await fixture(t);
    f.peers.set('desk', () => (desk === 'internal error'
      ? { ok: false, error: { code: 'IPC_ERROR', message: '[INTERNAL] provider index read failed' } }
      : { ok: false, error: { code: 'ACCESS_DENIED', message: 'this computer stopped sharing its groups' } }));
    f.hold();
    const before = f.runtime.captureRemoteAccess('desk');
    const command = f.command({ action: 'remote-view', deviceId: 'desk', providerId: 'anthropic' });
    if (desk === 'internal error') {
      await assert.rejects(command, (error: { code?: string; message?: string }) => {
        assert.equal(error.code, 'INTERNAL');
        assert.doesNotMatch(error.message ?? '', /ACCESS_REVOKED/);
        assert.equal(isAccessRevokedRemoteError(error), false);
        return true;
      });
      assert.deepEqual(f.statuses, [500]);
      assert.equal(before(), true, 'an ordinary failure leaves the authority as it was');
    } else {
      await assert.rejects(command, assertRevokedForWindow);
      assert.deepEqual(f.statuses, [409]);
      assert.equal(before(), false);
    }
    assert.deepEqual(f.invokes.map(call => call.peer), ['desk']);
    assert.deepEqual(f.writes, []);
  });
}

for (const late of ['desk denies a concurrent directory read', 'desk closes the link', 'the unrelated Mini revokes', 'a hold begins'] as const) {
  test(`remote-view after the binding returns and before the reply is written: ${late}`, async t => {
    const f = await fixture(t);
    f.peers.set('desk', () => ({ ok: true, result: deskGroup() }));
    f.release();
    let latched = false;
    f.afterBinding(async () => {
      latched = true;
      if (late === 'a hold begins') f.hold();
      else if (late === 'the unrelated Mini revokes') f.revoke('mini');
      else if (late === 'desk closes the link') f.closePeerLink('desk');
      else {
        const before = f.runtime.captureRemoteAccess('desk');
        f.peers.set('desk', () => ({ ok: false, error: { code: 'ACCESS_DENIED', message: 'this computer stopped sharing its directory' } }));
        f.runtime.directory.invalidate('desk');
        await assert.rejects(f.runtime.directory.readDeviceCatalogState!('desk'));
        assert.equal(before(), false, 'the denial advanced the Desk authority inside a promise continuation');
      }
    });
    const command = f.command({ action: 'remote-view', deviceId: 'desk', providerId: 'anthropic' });
    if (late === 'desk denies a concurrent directory read' || late === 'desk closes the link') {
      await assert.rejects(command, assertRevokedForWindow);
      assert.deepEqual(f.statuses, [409]);
    } else {
      assert.ok((await command as { config?: unknown }).config);
      assert.deepEqual(f.statuses, [200]);
    }
    assert.equal(latched, true);
    assert.deepEqual(f.writes, []);
  });
}

const BUDGET_MS = 600_000;
const briefOffline = () => { throw new DeviceLinkError('DEVICE_OFFLINE', 'target device offline'); };
function stampedMini(name = 'Claude on Mini') {
  return (channel: string, args: unknown[]) => {
    const reply = minicomputer(channel, args) as { ok: boolean; result?: { providers: Record<string, unknown>[] } };
    if (channel !== 'maker:provider:list' || !reply.result) return reply;
    return { ok: true, result: { providers: reply.result.providers.map(view => ({ ...view, name })),
      providerContinuity: { stale: false, remainingMs: BUDGET_MS } } };
  };
}

test('a computer briefly offline after a successful read: its last directory stands in, marked stale within its budget', async t => {
  const f = await fixture(t);
  f.peers.set('mini', stampedMini());
  const first = await f.runtime.directory.readDeviceCatalogState!('mini');
  assert.equal(first.stale, false);
  f.peers.set('mini', briefOffline);
  f.runtime.directory.invalidate('mini');
  const offline = await f.runtime.directory.readDeviceCatalogState!('mini');
  assert.equal(offline.stale, true);
  assert.deepEqual(offline.views, first.views);
  assert.ok(offline.remainingMs !== undefined && offline.remainingMs > 0 && offline.remainingMs <= BUDGET_MS, String(offline.remainingMs));
  f.hold();
  f.runtime.directory.invalidate('mini');
  const view = await f.command({ action: 'get', providerId: 'anthropic' }) as { members: { key: string; state: string }[] };
  assert.equal(view.members.find(member => member.key === MINI_KEY)?.state, 'available');
  assert.deepEqual(f.writes, []);
});

test('after a revoke the last directory never stands in again', async t => {
  const f = await fixture(t);
  f.peers.set('mini', stampedMini());
  await f.runtime.directory.readDeviceCatalogState!('mini');
  f.revoke('mini');
  f.peers.set('mini', briefOffline);
  f.runtime.directory.invalidate('mini');
  await assert.rejects(f.runtime.directory.readDeviceCatalogState!('mini'));
});

test('a terminal close without a revoke push drops both the fresh directory and its offline stand-in', async t => {
  const f = await fixture(t);
  f.peers.set('mini', stampedMini());
  assert.ok((await f.runtime.directory.readDeviceCatalog('mini')).length > 0);
  f.closePeerLink('mini');
  f.peers.set('mini', briefOffline);
  await assert.rejects(f.runtime.directory.readDeviceCatalog('mini'), { code: 'DEVICE_OFFLINE' });
});

test('an explicit remote-view denial without a push invalidates the fresh catalog for the next get', async t => {
  const f = await fixture(t);
  f.peers.set('mini', stampedMini());
  const get = async () => (await f.command({ action: 'get', providerId: 'anthropic' }) as {
    members: { key: string; state: string }[];
  }).members.find(member => member.key === MINI_KEY)?.state;
  assert.equal(await get(), 'available');

  f.peers.set('mini', () => ({ ok: false, error: { code: 'ACCESS_REVOKED', message: 'group access revoked' } }));
  await assert.rejects(f.command({ action: 'remote-view', deviceId: 'mini', providerId: 'anthropic' }), assertRevokedForWindow);
  assert.equal(f.invokes.at(-1)?.channel, 'provider-group:remote');
  f.peers.set('mini', briefOffline);
  assert.notEqual(await get(), 'available');
  assert.equal(f.invokes.at(-1)?.channel, 'maker:provider:list');
  assert.deepEqual(f.statuses, [200, 409, 200]);
});

for (const denial of ['ACCESS_REVOKED', 401, 403] as const) {
  test(`a live catalog probe denied with ${denial} invalidates the previously readable directory`, async t => {
    const f = await fixture(t);
    f.peers.set('mini', stampedMini());
    const first = await f.runtime.directory.readDeviceCatalogState!('mini');
    assert.ok(first.views.length > 0);
    const access = f.runtime.captureRemoteAccess('mini');
    f.peers.set('mini', () => {
      if (typeof denial === 'number') throw Object.assign(new Error('catalog denied'), { status: denial });
      return { ok: false, error: { code: denial, message: 'catalog denied' } };
    });
    assert.notEqual(await f.runtime.directory.probe('mini', 'anthropic'), 'ok');
    assert.equal(f.invokes.at(-1)?.noResultCache, true);
    assert.equal(access(), false);
    f.peers.set('mini', briefOffline);
    await assert.rejects(f.runtime.directory.readDeviceCatalogState!('mini'), { code: 'DEVICE_OFFLINE' });
  });
}

test('a refusal during a burst of directory changes ends the candidate read without asking again', async t => {
  const f = await fixture(t);
  const answer = stampedMini();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let parked!: () => void;
  const asked = new Promise<void>(resolve => { parked = resolve; });
  let calls = 0;
  f.peers.set('mini', async (channel: string, args: unknown[]) => {
    if (channel !== 'maker:provider:list') return answer(channel, args);
    calls += 1;
    if (calls <= 2) f.remotePush('mini', 'maker:provider:changed');
    if (calls === 3) { parked(); await held; }
    return answer(channel, args);
  });
  const listing = f.runtime.directory.listCandidates('anthropic', null);
  await asked;
  f.peers.set('mini', () => ({ ok: false, error: { code: 'ACCESS_REVOKED', message: 'catalog denied' } }));
  assert.notEqual(await f.runtime.directory.probe('mini', 'anthropic'), 'ok');
  const sent = f.invokes.filter(row => row.peer === 'mini').length;
  release();
  assert.equal((await listing).some(row => row.agentDeviceId === 'mini'), false);
  assert.equal(f.invokes.filter(row => row.peer === 'mini').length, sent);
});

test('a reply that arrives after a directory change push never refills the stand-in: the newer directory wins', async t => {
  const f = await fixture(t);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let parked!: () => void;
  const asked = new Promise<void>(resolve => { parked = resolve; });
  let calls = 0;
  const older = stampedMini('older');
  const newer = stampedMini('newer');
  f.peers.set('mini', async (channel: string, args: unknown[]) => {
    if (channel !== 'maker:provider:list') return newer(channel, args);
    calls += 1;
    if (calls === 1) { parked(); await held; return older(channel, args); }
    return newer(channel, args);
  });
  const reading = f.runtime.directory.readDeviceCatalogState!('mini');
  await asked;
  f.remotePush('mini', 'maker:provider:changed');
  release();
  const read = await reading;
  assert.equal(calls, 2, 'the obsolete reply is read again within the same authority');
  assert.deepEqual(read.views.map(view => view.name), ['newer']);
  f.peers.set('mini', briefOffline);
  f.runtime.directory.invalidate('mini');
  const offline = await f.runtime.directory.readDeviceCatalogState!('mini');
  assert.equal(offline.stale, true);
  assert.deepEqual(offline.views.map(view => view.name), ['newer'], 'the stand-in is the newer directory, not the late older reply');
});

test('an ordinary failure drops the computer\'s other stand-ins without counting as a revoke', async () => {
  const link = { getRemoteLinkCloseEpoch: () => 0 };
  const continuity = createHostProviderGroupContinuity({
    ownerKey: () => 'owner-a', isBoundaryPending: () => false, deviceLinkEndpoint: () => 'wss://relay.invalid', deviceLink: () => link,
  });
  const stamped = (value: Record<string, unknown>) => ({ ok: true as const, result: { ...value, providerContinuity: { stale: false, remainingMs: BUDGET_MS } } });
  const read = (channel: string, request: () => unknown) => continuity.read({
    deviceId: 'mini', link, channel, args: [], ownFreshness: true, allowed: () => true,
    request: async () => request() as Awaited<ReturnType<Parameters<typeof continuity.read>[0]['request']>>,
  });
  await read('maker:provider:list', () => stamped({ providers: [] }));
  await read('maker:get-capabilities', () => stamped({ caps: { chat: true } }));
  const standIn = await read('maker:get-capabilities', briefOffline) as { ok: true; result: { providerContinuity: { stale: boolean } } };
  assert.equal(standIn.result.providerContinuity.stale, true, 'control: before the failure the snapshot stands in');
  const before = continuity.captureAccess('mini');
  const failed = await read('maker:provider:list', () => ({ ok: false, error: { code: 'IPC_ERROR', message: '[INTERNAL] provider index read failed' } }));
  assert.deepEqual(failed, { ok: false, error: { code: 'IPC_ERROR', message: '[INTERNAL] provider index read failed' } });
  assert.equal(before(), true, 'the authority is unchanged');
  await assert.rejects(read('maker:get-capabilities', briefOffline), { code: 'DEVICE_OFFLINE' });
});

test('MODEL_VISIBILITY_NOT_READY keeps sibling stand-ins and coalesced failures return ok:false to all waiters', async () => {
  const link = { getRemoteLinkCloseEpoch: () => 0 };
  const continuity = createHostProviderGroupContinuity({
    ownerKey: () => 'owner-a', isBoundaryPending: () => false, deviceLinkEndpoint: () => 'wss://relay.invalid', deviceLink: () => link,
  });
  const stamped = (value: Record<string, unknown>) => ({ ok: true as const, result: { ...value, providerContinuity: { stale: false, remainingMs: BUDGET_MS } } });
  const read = (channel: string, request: () => Promise<unknown> | unknown) => continuity.read({
    deviceId: 'mini', link, channel, args: [], ownFreshness: true, allowed: () => true,
    request: async () => await request() as Awaited<ReturnType<Parameters<typeof continuity.read>[0]['request']>>,
  });
  await read('maker:get-capabilities', () => stamped({ caps: { chat: true } }));
  const before = continuity.captureAccess('mini');
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  const notReady = { ok: false as const, error: { code: 'MODEL_VISIBILITY_NOT_READY', message: 'directory not ready yet' } };
  const leader = read('maker:provider:list', async () => {
    calls += 1;
    await gate;
    return notReady;
  });
  const follower = read('maker:provider:list', async () => {
    calls += 1;
    return notReady;
  });
  release();
  const [first, second] = await Promise.all([leader, follower]);
  assert.equal(calls, 1);
  assert.deepEqual(first, notReady);
  assert.deepEqual(second, notReady);
  assert.equal(before(), true);
  const standIn = await read('maker:get-capabilities', briefOffline) as { ok: true; result: { providerContinuity: { stale: boolean } } };
  assert.equal(standIn.result.providerContinuity.stale, true);
});

function continuityHarness() {
  const links = { current: { getRemoteLinkCloseEpoch: () => 0 } };
  const continuity = createHostProviderGroupContinuity({
    ownerKey: () => 'owner-a', isBoundaryPending: () => false, deviceLinkEndpoint: () => 'wss://relay.invalid', deviceLink: () => links.current,
  });
  type Reply = Awaited<ReturnType<Parameters<typeof continuity.read>[0]['request']>>;
  const read = (channel: string, request: () => unknown, link = links.current) => continuity.read({
    deviceId: 'desk', link, channel, args: [], ownFreshness: true, allowed: () => true,
    request: async () => await request() as Reply,
  });
  const parked = () => {
    let settle!: (reply: () => unknown) => void;
    let asked!: () => void;
    const wasAsked = new Promise<void>(resolve => { asked = resolve; });
    let calls = 0;
    const request = () => {
      calls += 1;
      if (calls > 1) return stampedReply({ providers: ['reread'] });
      asked();
      return new Promise((resolve, reject) => {
        settle = reply => { try { resolve(reply()); } catch (error) { reject(error); } };
      });
    };
    return { request, wasAsked, answerWith: (reply: () => unknown) => settle(reply), calls: () => calls };
  };
  return { links, continuity, read, parked };
}
const stampedReply = (value: Record<string, unknown>) => ({ ok: true as const, result: { ...value, providerContinuity: { stale: false, remainingMs: BUDGET_MS } } });
const revokedReply = () => ({ ok: false as const, error: { code: 'ACCESS_REVOKED', message: 'this computer stopped sharing with this Host' } });
const internalReply = () => ({ ok: false as const, error: { code: 'IPC_ERROR', message: '[INTERNAL] provider index read failed' } });

const READ_OUTCOMES = [
  { name: 'Desk answers', reply: () => stampedReply({ providers: ['answered'] }), revokes: false },
  { name: 'ordinary failure', reply: internalReply, revokes: false },
  { name: 'ACCESS_REVOKED reply', reply: revokedReply, revokes: true },
  { name: 'HTTP 401', reply: () => { throw Object.assign(new Error('unauthorized'), { status: 401 }); }, revokes: true },
  { name: 'HTTP 403', reply: () => { throw Object.assign(new Error('forbidden'), { statusCode: 403 }); }, revokes: true },
] as const;
type FenceEvent = 'outcome' | 'change' | 'revoke';
function orderings(items: FenceEvent[]): FenceEvent[][] {
  if (items.length <= 1) return [items];
  return items.flatMap((first, i) => orderings([...items.slice(0, i), ...items.slice(i + 1)]).map(rest => [first, ...rest]));
}
const FENCE_ORDERS = ([[], ['change'], ['revoke'], ['change', 'revoke']] as FenceEvent[][])
  .flatMap(pushes => orderings(['outcome', ...pushes]));

test('every order of a directory read outcome, a directory change and a revoke push: a revoke or 401/403 never delivers or revives, an ordinary failure never revokes', async t => {
  assert.equal(FENCE_ORDERS.length, 11);
  for (const outcome of READ_OUTCOMES) {
    for (const order of FENCE_ORDERS) {
      await t.test(`read → ${order.map(event => event === 'outcome' ? outcome.name : `${event} push`).join(' → ')}`, async () => {
        const h = continuityHarness();
        await h.read('maker:get-capabilities', () => stampedReply({ caps: { chat: true } }));
        const before = h.continuity.captureAccess('desk');
        const pending = h.parked();
        const settled = h.read('maker:provider:list', pending.request)
          .then(value => ({ value, error: undefined }), (error: unknown) => ({ value: undefined, error }));
        await pending.wasAsked;
        for (const event of order) {
          if (event === 'outcome') {
            pending.answerWith(outcome.reply);
            await settled;
          } else {
            h.continuity.onPush('desk', event === 'revoke' ? DEVICE_LINK_PUSH.ACCESS_REVOKED : 'maker:provider:changed');
          }
        }
        const result = await settled;
        const precedesOutcome = (event: FenceEvent) => order.includes(event) && order.indexOf(event) < order.indexOf('outcome');
        const revoked = outcome.revokes || order.includes('revoke');
        assert.equal(before(), !revoked, revoked ? 'the authority captured before the revoke stays revoked' : 'an ordinary failure or a directory change is not a revoke');
        if (outcome.name === 'Desk answers') {
          if (precedesOutcome('revoke')) {
            assert.match(String((result.error as Error | undefined)?.message), /Metadata scope changed/, 'an answer after the revoke is not delivered');
          } else {
            const delivered = result.value as { ok: true; result: { providers: string[] } };
            assert.deepEqual(delivered.result.providers, precedesOutcome('change') ? ['reread'] : ['answered']);
            assert.equal(pending.calls(), precedesOutcome('change') ? 2 : 1);
          }
        } else if (outcome.name === 'HTTP 401' || outcome.name === 'HTTP 403') {
          const error = result.error as { status?: number; statusCode?: number } | undefined;
          assert.equal(error?.status ?? error?.statusCode, outcome.name === 'HTTP 401' ? 401 : 403);
        } else {
          assert.deepEqual(result.value, outcome.reply(), 'the failure is delivered as it came, never as data');
        }
        const standsIn = await h.read('maker:get-capabilities', briefOffline).then(() => true, () => false);
        assert.equal(standsIn, !revoked && outcome.name === 'Desk answers' && !order.includes('change'),
          revoked ? 'nothing from before the revoke stands in again' : 'only an untouched answer keeps the stand-in');
      });
    }
  }
});

test('a burst of directory changes still delivers the newest answer and stays bounded', async () => {
  const h = continuityHarness();
  let calls = 0;
  const burst = (changes: number) => () => {
    calls += 1;
    if (calls <= changes) h.continuity.onPush('desk', 'maker:provider:changed');
    return stampedReply({ providers: [`answer-${calls}`] });
  };
  const delivered = await h.read('maker:provider:list', burst(3)) as { ok: true; result: { providers: string[] } };
  assert.deepEqual(delivered.result.providers, ['answer-4']);
  calls = 0;
  await assert.rejects(h.read('maker:get-capabilities', burst(Number.POSITIVE_INFINITY)), /Metadata scope changed/);
  assert.equal(calls, 4);
});

test('a slow computer that keeps changing its directory gets one replacement read', async t => {
  const h = continuityHarness();
  let now = performance.now();
  t.mock.method(performance, 'now', () => now);
  let calls = 0;
  const slow = () => {
    calls += 1;
    now += 30_000;
    h.continuity.onPush('desk', 'maker:provider:changed');
    throw Object.assign(new Error('timed out'), { code: 'INVOKE_TIMEOUT' });
  };
  await assert.rejects(h.read('maker:provider:list', slow), /Metadata scope changed/);
  assert.equal(calls, 2);
});

test('a late denial over a replaced link leaves the new link\'s authority alone', async () => {
  const h = continuityHarness();
  const pending = h.parked();
  const settled = h.read('maker:provider:list', pending.request);
  await pending.wasAsked;
  h.links.current = { getRemoteLinkCloseEpoch: () => 0 };
  const after = h.continuity.captureAccess('desk');
  pending.answerWith(revokedReply);
  assert.deepEqual(await settled, revokedReply());
  assert.equal(after(), true, 'the denial answered the old link, not the new one');
});

test('a close generation that turns without a revoke push settles like a revoke: no stand-in from before it', async () => {
  const h = continuityHarness();
  let epoch = 0;
  h.links.current = { getRemoteLinkCloseEpoch: () => epoch };
  await h.read('maker:get-capabilities', () => stampedReply({ caps: { chat: true } }));
  const before = h.continuity.captureAccess('desk');
  epoch += 1;
  assert.equal(before(), false);
  await assert.rejects(h.read('maker:get-capabilities', briefOffline), { code: 'DEVICE_OFFLINE' });
  const after = h.continuity.captureAccess('desk');
  assert.equal(after(), true, 'the new close generation is the current authority');
});

test('a computer refreshed many times keeps one continuity key: one revoke clears one scope', async t => {
  const f = await fixture(t);
  f.peers.set('mini', stampedMini());
  for (let i = 0; i < 12; i++) {
    f.remotePush('mini', 'maker:provider:changed');
    f.runtime.directory.invalidate('mini');
    await f.runtime.directory.readDeviceCatalogState!('mini');
  }
  const invalidate = t.mock.method(MetadataContinuityReader.prototype, 'invalidate');
  f.revoke('mini');
  assert.equal(invalidate.mock.callCount(), 1, 'only the current generation is still indexed');
  invalidate.mock.restore();
  f.peers.set('mini', briefOffline);
  f.runtime.directory.invalidate('mini');
  await assert.rejects(f.runtime.directory.readDeviceCatalogState!('mini'));
});

for (const inject of ['hold', 'account', 'device link'] as const) {
  test(`remote-view after the binding's last check: ${inject} ${inject === 'hold' ? 'still delivers' : 'is refused'}`, async t => {
    const f = await fixture(t);
    f.peers.set('desk', () => ({ ok: true, result: deskGroup() }));
    f.release();
    f.afterBinding(() => {
      if (inject === 'hold') f.hold();
      else if (inject === 'account') commitVolatileAppSession('cloud', 'synthetic-provider-group-other-owner', true);
      else f.replaceLink();
    });
    const command = f.command({ action: 'remote-view', deviceId: 'desk', providerId: 'anthropic' });
    if (inject === 'hold') {
      const view = await command as { config?: unknown };
      assert.ok(view.config);
      assert.deepEqual(f.statuses, [200]);
    } else {
      await assert.rejects(command);
      assert.equal(f.statuses[0], 409, JSON.stringify(f.statuses));
    }
    assert.deepEqual(f.writes, []);
  });
}

for (const inject of ['hold', 'device link'] as const) {
  test(`get after the binding returns: ${inject === 'hold' ? 'a hold still delivers' : 'a replaced device link is refused by the registered scope'}`, async t => {
    const f = await fixture(t);
    f.release();
    f.afterBinding(() => { if (inject === 'hold') f.hold(); else f.replaceLink(); });
    const command = f.command({ action: 'get', providerId: 'anthropic' });
    if (inject === 'hold') {
      assert.ok((await command as { members?: unknown[] }).members);
      assert.deepEqual(f.statuses, [200]);
    } else {
      await assert.rejects(command);
      assert.deepEqual(f.statuses, [409]);
    }
    assert.deepEqual(f.writes, []);
  });
}

test('the Host background invoke adapter: shared computers, account checks, the result cache and a missing link', async t => {
  await fixture(t);
  const calls: { peer: string; channel: string; noResultCache: boolean }[] = [];
  let owner = 'cloud:a:1';
  let boundary = false;
  const connected: HostGroupLink = {
    async invokeRemoteWorker(peer, channel, _args, assertRequestCurrent, noResultCache) {
      assertRequestCurrent?.();
      calls.push({ peer, channel, noResultCache: noResultCache === true });
      const reply = { ok: true as const, result: { providers: [] } };
      assertRequestCurrent?.();
      return reply;
    },
    async listAccountDevices() {
      return { devices: ['mini', 'desk'].map(deviceId => ({ deviceId, name: deviceId, platform: 'darwin', appVersion: '9.9.9',
        lastSeenAt: '2026-12-07T00:00:00.000Z', online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: false })) };
    },
    getRemoteLinkCloseEpoch: () => 0,
    onRemoteLinkClosed: () => () => {},
    onRemotePushChannel: () => () => {},
  };
  let link: HostGroupLink | null = connected;
  const runtime = createHostProviderGroupRuntime({
    pluginGroups: null,
    ownerKey: () => owner, isBoundaryPending: () => boundary, deviceLink: () => link,
    listLocalProviders: async () => [], localDeviceName: () => 'This Mac', localAppVersion: () => '9.9.9',
    deviceLinkEndpoint: () => 'https://device-link.invalid',
    groups: { listProviderGroups: () => ({}), readProviderGroup: () => null }, listBindings: () => ({}), readSubscriptionPoolUsage: async () => undefined,
  });
  assert.equal(runtime.receivedShareState(), 'absent');
  await runtime.directory.readDeviceCatalog('mini');
  assert.deepEqual(calls, [{ peer: 'mini', channel: 'maker:provider:list', noResultCache: false }]);
  calls.length = 0;
  await runtime.directory.probe('mini', 'anthropic');
  assert.ok(calls.length > 0 && calls.every(call => call.noResultCache), JSON.stringify(calls));
  calls.length = 0;
  await assert.rejects(runtime.directory.readDeviceCatalog('share:share-1'), { code: 'UNSUPPORTED_CAPABILITY' });
  assert.deepEqual(calls, []);
  runtime.directory.invalidate('desk');
  link = { ...connected, invokeRemoteWorker: async (...args) => { owner = 'cloud:b:1'; return connected.invokeRemoteWorker(...args); } };
  await assert.rejects(runtime.directory.readDeviceCatalog('desk'));
  assert.deepEqual(calls, [], 'the send boundary rechecks the account before anything is sent');
  owner = 'cloud:a:1'; boundary = true;
  await assert.rejects(runtime.remoteClient().view('desk', 'anthropic'));
  boundary = false; link = null;
  await assert.rejects(runtime.remoteClient().view('desk', 'anthropic'), /device link unavailable|NOT_CONNECTED/);
  assert.deepEqual(calls, []);
});

test('the Host device link advances terminal close generations and only broadcasts revocation for a revoke', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-provider-group-link-'));
  configureHostOwner({ userDataDir: profile, ownerId: 'synthetic-provider-group-link-owner' });
  commitVolatileAppSession('cloud', 'synthetic-provider-group-link-owner', true);
  const relay = await startClassicDeviceLinkRelay({ devices: ['host', 'desk'] } as never);
  let host: ReturnType<typeof createHostDeviceLink> | undefined;
  let desk: WebSocket | undefined;
  t.after(async () => {
    desk?.terminate();
    await host?.stop();
    await relay.close();
    commitVolatileAppSession('signed-out', null, true);
    configureHostOwner({ userDataDir: profile, ownerId: null });
    fs.rmSync(profile, { recursive: true, force: true });
  });
  host = createHostDeviceLink({ profileDir: profile, worktree: createHostWorktreeLifecycle(profile), version: 'test', sessionInTurn: () => false,
    getWsUrl: () => relay.url, getToken: async () => 'synthetic-host', canRegister: () => true,
    invoke: async (route: string) => ({ status: 404, body: { message: `unexpected ${route}` } }),
    subscribe: () => () => {},
    createRuntimeSession: async () => { throw new Error('Not part of this test'); },
    closeRuntimeSession: async () => { throw new Error('Not part of this test'); },
    disableShareAvailability: async () => { throw new Error('This fixture owns no standby grants'); },
    profileHold: () => null,
    deviceDirectory: async () => ['desk', 'host'],
  } as unknown as Parameters<typeof createHostDeviceLink>[0]);
  await host.setEnabled(true);
  await waitFor(() => host!.state().status === 'online', 'the Host online');
  const pushes: unknown[][] = [];
  const off = host.onRemotePushChannel((...event) => { pushes.push(event); });
  desk = new WebSocket(relay.url, { headers: { authorization: 'Bearer synthetic-desk' } });
  await new Promise(resolve => desk!.once('open', resolve));
  const send = (kind: string, payload: unknown) => desk!.send(JSON.stringify({ v: PROTOCOL_VERSION, kind, dst: 'host', payload }));
  send('hello', { deviceName: 'desk', platform: 'darwin', appVersion: 'test', remoteControlEnabled: true, protocolVersion: PROTOCOL_VERSION });
  await waitFor(() => relay.sockets.has('desk'), 'the Desk online');

  send('push', { channel: 'subscription-accounts:changed', payload: {
    providerId: 'anthropic', change: 'usage', accountId: 'synthetic-account', email: 'someone@example.invalid', token: 'synthetic-secret',
  } });
  send('push', { channel: 'subscription-accounts:changed', payload: { providerId: 'gemini', change: 'quota' } });
  send('link-close', { reason: 'transport-timeout' });
  send('link-close', { reason: 'toggle-off' });
  send('link-close', { reason: 'user' });
  send('link-close', { reason: 'revoked' });
  await waitFor(() => pushes.length === 3, 'three observed events');
  assert.deepEqual(pushes, [
    ['desk', 'subscription-accounts:changed', { providerId: 'anthropic', change: 'usage' }],
    ['desk', 'subscription-accounts:changed', {}],
    ['desk', DEVICE_LINK_PUSH.ACCESS_REVOKED, undefined],
  ]);
  assert.equal(host.getRemoteLinkCloseEpoch('desk'), 3, 'a transient transport timeout does not turn the generation');
  assert.equal(host.getRemoteLinkCloseEpoch('mini'), 0);
  off();
  send('link-close', { reason: 'revoked' });
  await waitFor(() => host!.getRemoteLinkCloseEpoch('desk') === 4, 'the second revoke');
  assert.equal(pushes.length, 3);
});

test('plugin computer groups with local engine facts have the same read-only view as Desktop', async t => {
  const providerId = 'acp-plugin:example:engine';
  const f = await fixture(t, { pluginGroups: {
    listEngines: async () => [{ key: 'example:engine', providerId, ghostId: 'example', harnessId: 'engine',
      name: 'Example', availability: { state: 'available' }, models: [{ id: 'test', displayName: 'Test' }],
      permissionModes: [], defaultPermissionMode: 'ask',
    }],
    readQuota: async () => [{ eligible: true, usage: { updatedAt: Date.now(),
      windows: [{ label: 'quota', remainingPercent: 70, windowMinutes: 60 }] } }],
  } });
  const remoteProviderId = 'acp-plugin:_root__example:engine';
  const remoteKey = 'device:mini:' + remoteProviderId;
  f.peers.set('mini', (channel, args) => {
    if (channel === 'maker:remote-agent:v1') return { ok: true, result: { version: 1, agents: [], maxRuns: 8, uploadChunkBytes: 1024, maxPayloadBytes: 1024,
      virtualWorkspace: true, pluginEngines: true, pluginEngineGroupAssigned: true } };
    if (channel === 'maker:list-plugin-engines') return { ok: true, result: [{
      key: '_root__example:engine', providerId: remoteProviderId, ghostId: '_root__example', harnessId: 'engine',
      name: 'Example', availability: { state: 'available' }, models: [{ id: 'test', displayName: 'Test' }],
      remoteUse: { enabled: true, supported: true }, accounts: { methods: [{ id: 'browser', label: 'Browser', kind: 'browser' }] },
      reportsUsage: true, permissionModes: [], defaultPermissionMode: 'ask',
    }] };
    if (channel === 'maker:subscription-accounts') {
      assert.deepEqual(args, [{ action: 'read', providerId: remoteProviderId }]);
      return { ok: true, result: { providerId: remoteProviderId, configured: true, accounts: [
        { id: 'first', paused: false, running: 0, status: 'limited', usage: { plugin: {
          updatedAt: Date.now(), windows: [{ label: 'quota', remainingPercent: 0, windowMinutes: 60 }],
        } } },
        { id: 'second', paused: false, running: 0, status: 'ready', usage: { plugin: {
          updatedAt: Date.now(), windows: [{ label: 'quota', remainingPercent: 80, windowMinutes: 60 }],
        } } },
      ] } };
    }
    return oldVersion();
  });
  f.desktopReplace(f.files.groups, { groups: { [providerId]: { members: [{ kind: 'local' },
    { kind: 'device', agentDeviceId: 'mini', providerId: remoteProviderId }] } } });
  f.hold();
  const before = f.snapshot();
  assert.deepEqual(await f.command({ action: 'session-group', sessionId: 's-plugin' }), { groupDeviceId: null, providerId });
  await assert.rejects(f.command({ action: 'rebalance-suggestion', sessionId: 's-plugin' }), /UNSUPPORTED_CAPABILITY/);
  const host = await f.command({ action: 'get', providerId });
  const desktop = wire(await f.desktopRuntime().router.view(providerId, { includeGuestSupport: true }));
  assert.deepEqual(host, desktop);
  assert.deepEqual((host as { members: { key: string; state: string }[] }).members.map(member => [member.key, member.state]),
    [['local', 'available'], [remoteKey, 'available']]);
  assert.deepEqual(f.invokes.map(call => call.channel).sort(), [
    'maker:list-plugin-engines', 'maker:remote-agent:v1', 'maker:subscription-accounts',
  ].sort());
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.snapshot(), before);
});

test('the Host shows a shared computer it cannot confirm as offline under its saved name and removed only on evidence', async t => {
  await fixture(t);
  const runtime = createHostProviderGroupRuntime({
    pluginGroups: null,
    ownerKey: () => 'cloud:a:1', isBoundaryPending: () => false, deviceLink: () => null,
    listLocalProviders: async () => [], localDeviceName: () => 'This Mac', localAppVersion: () => '9.9.9',
    deviceLinkEndpoint: () => 'https://device-link.invalid',
    groups: { listProviderGroups: () => ({}), readProviderGroup: () => null }, listBindings: () => ({}), readSubscriptionPoolUsage: async () => undefined,
    receivedShares: { list: () => [], accessEpoch: () => 0, state: () => 'unavailable', removed: shareId => shareId === 'share-gone' },
  });
  const unknown = { ...SHARE, label: 'Kai PC' };
  const gone = { ...SHARE, key: 'share:share-gone:anthropic', agentDeviceId: 'share:share-gone', label: 'Old PC' };
  const resolved = await runtime.directory.resolveMembers('anthropic', { strategy: 'order', autoSwitch: true, members: [unknown, gone] } as never);
  assert.deepEqual(resolved.map(entry => [entry.member.key, entry.label, entry.state, entry.reason ?? null]), [
    [unknown.key, 'Kai PC', 'offline', null],
    [gone.key, 'Old PC', 'unavailable', 'share-removed'],
  ]);
  assert.equal(await runtime.directory.probe('share:share-1', 'anthropic'), 'unavailable',
    'the live check before waiting or switching still treats an unlisted share as unusable');
});
