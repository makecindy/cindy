import assert from 'node:assert/strict';
import test from 'node:test';
import { PROVIDER_GROUP_REMOTE_CHANNEL } from '@cindy/device-link';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { runDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { createProviderGroupExternalLoad } from '../../../../../desktop/src/main/provider-group/externalLoad.js';
import type { ProviderGroupOwnerScope } from '../../../../../desktop/src/main/provider-group/runtimeCore.js';
import type { ProviderGroupConfig, ProviderGroupRemoteUsageRow } from '../../../../../desktop/src/shared/providerGroup.js';
import {
  createProviderGroupInbound, PROVIDER_GROUP_INBOUND_ACTIONS, PROVIDER_GROUP_INBOUND_MANAGEMENT_ACTIONS,
  type ProviderGroupInboundLink, type ProviderGroupInboundSources,
} from './inboundCore.js';

const CONTROLLER = 'peer-1';
const LOCAL = { key: 'local', kind: 'local' as const, agentDeviceId: null, providerId: 'anthropic', limit: 4, weight: 1, paused: false };
const GROUP: ProviderGroupConfig = { strategy: 'expiring', autoSwitch: true, members: [LOCAL] };
const OWNER: HostIpcOwnerStamp = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
const PICK = { action: 'pick', providerId: 'anthropic', agentKind: 'claude-code', model: 'claude-sonnet-4-5', sessionId: 's1', exclude: [] };
const USAGE_ROW = ['2026-12-23', 'anthropic', 'local', 'claude-code', 'm', 1, 10, 5, 0, 0, 0.1, 1_766_000_000_000];

function fixture(options: { withFastPolicy?: boolean; withRebalance?: boolean; withContinuity?: boolean; remoteAllowed?: boolean; extra?: Partial<ProviderGroupInboundSources> } = {}) {
  const calls = {
    pick: 0, cooled: [] as unknown[], bound: [] as unknown[], reported: [] as Array<{ controller: string; rows: ProviderGroupRemoteUsageRow[] }>,
    rebalance: [] as unknown[], read: [] as unknown[], write: [] as unknown[], warned: [] as unknown[], continuity: [] as unknown[],
  };
  const state = {
    alive: true, sameAccount: true, owner: OWNER as HostIpcOwnerStamp | null, ownerKey: 'key-a', boundary: false, held: false,
    generation: 0, writable: true, self: 'self-1' as string | null, scopeCurrent: true, remoteAllowed: options.remoteAllowed ?? true, connected: true,
    onPick: undefined as (() => void) | undefined, onBind: undefined as (() => void) | undefined,
  };
  const externalLoad = createProviderGroupExternalLoad({ now: () => Date.now() });
  const router = {
    async pick(input: { onPicked?: (memberKey: string) => void }) {
      calls.pick++;
      state.onPick?.();
      input.onPicked?.('local');
      return { kind: 'member', member: LOCAL, label: 'This computer' };
    },
    async view(providerId: string) { return { providerId, config: GROUP, members: [] }; },
    markCooling(providerId: string, memberKey: string, until: number, model?: string) { calls.cooled.push({ providerId, memberKey, model, until }); },
  };
  const scope = { router, externalLoad, isCurrent: () => state.scopeCurrent } as unknown as ProviderGroupOwnerScope;
  const lifetime = new AbortController();
  const sources: ProviderGroupInboundSources = {
    lifetime: lifetime.signal,
    localDeviceId: () => state.self,
    sameAccount: () => state.sameAccount,
    captureController: () => state.connected ? () => state.alive : null,
    readOwner: () => state.owner,
    ownerKey: () => state.ownerKey,
    isBoundaryPending: () => state.boundary,
    isProfileHeld: () => state.held,
    holdGeneration: () => state.generation,
    assertWritable() { if (!state.writable) throw Object.assign(new Error('[PRECONDITION_FAILED] writer lost'), { code: 'PRECONDITION_FAILED' }); },
    isRemoteAllowed: () => state.remoteAllowed,
    readGroup: providerId => providerId === 'anthropic' ? GROUP : null,
    readLocalReservePercent: () => 0,
    runningTurns: async () => new Map([['anthropic', 2]]),
    scope: () => scope,
    now: () => Date.now(),
    acceptReportedUsage: async (controller, report, admit) => { admit(); calls.reported.push({ controller, rows: report.rows }); return true; },
    sessionGroup: async () => ({ providerId: 'anthropic', memberKey: 'local' }) as never,
    management: {
      async read(_link, command) { calls.read.push(command); return { providerId: 'anthropic', config: GROUP, members: [] }; },
      async write(link, command) { calls.write.push({ command, controller: link.controller }); link.assertBeforeCommit(); return { providerId: 'anthropic', config: null, members: [] }; },
    },
    warn: (code, detail) => { calls.warned.push({ code, ...detail }); },
    ...(options.withFastPolicy === false ? {} : {
      bindFastPolicy: async (input, link: ProviderGroupInboundLink) => { calls.bound.push({ input, controller: link.controller }); state.onBind?.(); },
    }),
    ...(options.withRebalance === false ? {} : {
      executeRebalance: async (_link, command) => { calls.rebalance.push(command); return { ok: true }; },
    }),
    ...(options.withContinuity ? { continuity: { async handle(controller, raw) { calls.continuity.push({ controller, raw }); return { ok: true }; } } } : {}),
    ...options.extra,
  };
  const inbound = createProviderGroupInbound(sources);
  const ctx = { controllerDeviceId: CONTROLLER, channel: PROVIDER_GROUP_REMOTE_CHANNEL };
  const send = (raw: unknown, controller = CONTROLLER, context: object | null = ctx) =>
    context ? runDeviceLinkInvokeContext(context as never, () => inbound.handler.handle(controller, raw)) : inbound.handler.handle(controller, raw);
  return { inbound, calls, state, send, externalLoad, lifetime, sources };
}

const refused = (code: string) => ({ code });

test('only a verified same-account computer on the right channel passes the gate', async () => {
  const f = fixture();
  await assert.rejects(f.send(PICK, CONTROLLER, null), refused('PERMISSION_DENIED'));
  await assert.rejects(f.send(PICK, CONTROLLER, { controllerDeviceId: CONTROLLER, channel: 'maker:other' }), refused('PERMISSION_DENIED'));
  await assert.rejects(f.send(PICK, CONTROLLER, { controllerDeviceId: 'someone-else', channel: PROVIDER_GROUP_REMOTE_CHANNEL }), refused('PERMISSION_DENIED'));
  await assert.rejects(f.send(PICK, '', { controllerDeviceId: '', channel: PROVIDER_GROUP_REMOTE_CHANNEL }), refused('PERMISSION_DENIED'));
  await assert.rejects(f.send(PICK, 'self-1', { controllerDeviceId: 'self-1', channel: PROVIDER_GROUP_REMOTE_CHANNEL }), refused('PERMISSION_DENIED'));
  f.state.self = null;
  await assert.rejects(f.send(PICK), refused('PERMISSION_DENIED'));
  f.state.self = 'self-1'; f.state.sameAccount = false;
  await assert.rejects(f.send(PICK), refused('PERMISSION_DENIED'));
  f.state.sameAccount = true; f.state.connected = false;
  await assert.rejects(f.send(PICK), refused('PRECONDITION_FAILED'));
  f.state.connected = true; f.state.owner = { dataOwnerId: null, ownerGeneration: 0 };
  await assert.rejects(f.send(PICK), refused('PRECONDITION_FAILED'));
  assert.equal(f.calls.pick, 0);
  assert.deepEqual(f.calls.bound, []);
  f.state.owner = OWNER;
  assert.equal(((await f.send(PICK)) as { kind: string }).kind, 'member');
});

test('pick records load, binds the fast policy for the calling computer and answers with the member', async () => {
  const f = fixture();
  const reply = await f.send(PICK) as { kind: string; member: { key: string }; label: string };
  assert.equal(reply.kind, 'member');
  assert.equal(reply.member.key, 'local');
  assert.deepEqual(f.calls.bound, [{ input: { group: 'anthropic', deviceId: null, sessionId: 's1', controllerDeviceId: CONTROLLER }, controller: CONTROLLER }]);
  assert.equal(f.externalLoad.running('anthropic', 'local') + f.externalLoad.pending('anthropic', 'local') > 0, true);
});

test('pick is refused, not faked, without a fast policy port, under hold, after losing the writer and for a group not shared', async () => {
  const bare = fixture({ withFastPolicy: false });
  await assert.rejects(bare.send(PICK), refused('UNSUPPORTED_CAPABILITY'));
  assert.equal(bare.calls.pick, 0);
  assert.equal(bare.externalLoad.pending('anthropic', 'local'), 0);

  const f = fixture();
  f.state.held = true;
  await assert.rejects(f.send(PICK), refused('PRECONDITION_FAILED'));
  f.state.held = false; f.state.writable = false;
  await assert.rejects(f.send(PICK), refused('PRECONDITION_FAILED'));
  f.state.writable = true; f.state.remoteAllowed = false;
  assert.deepEqual(await f.send(PICK), { kind: 'none' });
  assert.equal(f.calls.pick, 0);
  assert.deepEqual(f.calls.bound, []);
  assert.equal(f.externalLoad.pending('anthropic', 'local'), 0);
});

test('pick drops the reply when the peer disconnects, the account switches or the scope retires while it is routing', async () => {
  for (const mutate of [
    (f: ReturnType<typeof fixture>) => { f.state.alive = false; },
    (f: ReturnType<typeof fixture>) => { f.state.owner = { dataOwnerId: 'owner-a', ownerGeneration: 2 }; },
    (f: ReturnType<typeof fixture>) => { f.state.ownerKey = 'key-b'; },
    (f: ReturnType<typeof fixture>) => { f.state.boundary = true; },
    (f: ReturnType<typeof fixture>) => { f.state.sameAccount = false; },
  ]) {
    const f = fixture();
    f.state.onPick = () => mutate(f);
    await assert.rejects(f.send(PICK));
  }
  const retired = fixture();
  retired.state.onPick = () => { retired.state.scopeCurrent = false; };
  assert.deepEqual(await retired.send(PICK), { kind: 'none' });
  const hold = fixture();
  hold.state.onBind = () => { hold.state.held = true; };
  await assert.rejects(hold.send(PICK));
});

test('cool and cool-model mark the router only for known members and refuse under hold or a lost peer', async () => {
  const f = fixture();
  assert.deepEqual(await f.send({ action: 'cool', providerId: 'anthropic', memberKey: 'local', cause: 'auth' }), {});
  assert.equal(f.calls.cooled.length, 1);
  assert.deepEqual(await f.send({ action: 'cool', providerId: 'anthropic', memberKey: 'ghost', cause: 'auth' }), {});
  assert.equal(f.calls.cooled.length, 1);
  assert.deepEqual(await f.send({ action: 'cool-model', providerId: 'anthropic', memberKey: 'local', cause: 'usage-limit', model: 'm1', resetAt: Date.now() + 60_000 }), {});
  assert.equal((f.calls.cooled[1] as { model: string }).model, 'm1');
  f.state.held = true;
  await assert.rejects(f.send({ action: 'cool', providerId: 'anthropic', memberKey: 'local', cause: 'auth' }), refused('PRECONDITION_FAILED'));
  f.state.held = false; f.state.alive = false;
  await assert.rejects(f.send({ action: 'cool', providerId: 'anthropic', memberKey: 'local', cause: 'auth' }), refused('PRECONDITION_FAILED'));
  assert.equal(f.calls.cooled.length, 2);
});

test('leases replace the controller set once and a replayed older sequence does not resurrect it', async () => {
  const f = fixture();
  const lease = (seq: number, sessionId: string) => ({ action: 'leases', seq, entries: [{ providerId: 'anthropic', memberKey: 'local', sessionId, running: true }] });
  await f.send(lease(2, 'a'));
  assert.equal(f.externalLoad.running('anthropic', 'local'), 1);
  await f.send(lease(1, 'b'));
  assert.equal(f.externalLoad.running('anthropic', 'local'), 1);
  await f.send(lease(3, 'c'));
  assert.equal(f.externalLoad.running('anthropic', 'local'), 1);
  f.state.held = true;
  await assert.rejects(f.send(lease(4, 'd')), refused('PRECONDITION_FAILED'));
  assert.equal(f.externalLoad.running('anthropic', 'local'), 1);
});

test('usage reports commit once per sequence, assemble parts in order and refuse under hold', async () => {
  const f = fixture();
  const usage = { action: 'usage', seq: 5, sinceDay: null, rows: [USAGE_ROW] };
  await f.send(usage);
  await f.send(usage);
  assert.equal(f.calls.reported.length, 1);
  assert.equal(f.calls.reported[0].controller, CONTROLLER);
  const first = { action: 'usage-part', seq: 6, sinceDay: null, total: 2, offset: 0, rows: [USAGE_ROW] };
  assert.deepEqual(await f.send(first), { seq: 6, received: 1, committed: false });
  assert.deepEqual(await f.send({ ...first, offset: 1 }), { seq: 6, received: 2, committed: true });
  assert.equal(f.calls.reported.length, 2);
  await assert.rejects(f.send({ ...first, seq: 7, offset: 1 }));
  f.state.held = true;
  await assert.rejects(f.send({ ...usage, seq: 8 }), refused('PRECONDITION_FAILED'));
  assert.equal(f.calls.reported.length, 2);
});

test('a usage report written from a queue outside its request still checks that request at commit, and refuses once write access or the link is lost', async () => {
  const queue: Array<() => void> = [];
  let queued: () => void = () => {};
  const next = () => new Promise<void>(resolve => { queued = resolve; });
  const f = fixture({ extra: {
    acceptReportedUsage: (controller, report, admit) => new Promise<boolean>((resolve, reject) => {
      queue.push(() => {
        try { admit(); f.calls.reported.push({ controller, rows: report.rows }); resolve(true); } catch (error) { reject(error); }
      });
      queued();
    }),
  } });
  const other = { controllerDeviceId: 'peer-2', channel: PROVIDER_GROUP_REMOTE_CHANNEL };
  let pushed = next();
  const first = f.send({ action: 'usage', seq: 5, sinceDay: null, rows: [USAGE_ROW] });
  await pushed;
  runDeviceLinkInvokeContext(other as never, () => queue.shift()!());
  await first;
  assert.equal(f.calls.reported.length, 1);

  pushed = next();
  const second = f.send({ action: 'usage', seq: 6, sinceDay: null, rows: [USAGE_ROW] });
  await pushed;
  queue.shift()!();
  await second;
  assert.equal(f.calls.reported.length, 2);

  pushed = next();
  const revoked = f.send({ action: 'usage', seq: 7, sinceDay: null, rows: [USAGE_ROW] });
  await pushed;
  f.state.writable = false;
  queue.shift()!();
  await assert.rejects(revoked, refused('PRECONDITION_FAILED'));
  f.state.writable = true;

  pushed = next();
  const dropped = f.send({ action: 'usage', seq: 8, sinceDay: null, rows: [USAGE_ROW] });
  await pushed;
  f.state.alive = false;
  runDeviceLinkInvokeContext(other as never, () => queue.shift()!());
  await assert.rejects(dropped, refused('PRECONDITION_FAILED'));
  assert.equal(f.calls.reported.length, 2);
});

test('usage and multi-part usage-part refuse immediately when no usage writer is wired or the owner scope is stale', async () => {
  const unwired = fixture({ extra: { acceptReportedUsage: undefined } });
  await assert.rejects(unwired.send({ action: 'usage', seq: 1, sinceDay: null, rows: [USAGE_ROW] }), refused('UNSUPPORTED_CAPABILITY'));
  await assert.rejects(
    unwired.send({ action: 'usage-part', seq: 2, sinceDay: null, total: 2, offset: 0, rows: [USAGE_ROW] }),
    refused('UNSUPPORTED_CAPABILITY'),
  );
  unwired.state.held = true;
  await assert.rejects(unwired.send({ action: 'usage', seq: 3, sinceDay: null, rows: [USAGE_ROW] }), refused('PRECONDITION_FAILED'));

  let current = false;
  const router = {} as never;
  const externalLoad = createProviderGroupExternalLoad({ now: () => 1 });
  const staleScope = fixture({
    extra: { scope: () => ({ router, externalLoad, isCurrent: () => current }) as unknown as ProviderGroupOwnerScope },
  });
  await assert.rejects(staleScope.send({ action: 'usage', seq: 1, sinceDay: null, rows: [USAGE_ROW] }), refused('PRECONDITION_FAILED'));
  assert.equal(staleScope.calls.reported.length, 0);
  current = true;
  assert.deepEqual(await staleScope.send({ action: 'usage', seq: 1, sinceDay: null, rows: [USAGE_ROW] }), {});
  assert.equal(staleScope.calls.reported.length, 1);
});

test('view shows the public group only while sharing is allowed and the link is current', async () => {
  const f = fixture();
  const view = await f.send({ action: 'view', providerId: 'anthropic' }) as { config: ProviderGroupConfig | null };
  assert.deepEqual(view.config?.members.map(m => m.key), ['local']);
  f.state.remoteAllowed = false;
  assert.deepEqual(await f.send({ action: 'view', providerId: 'anthropic' }), { providerId: 'anthropic', config: null, members: [] });
  f.state.remoteAllowed = true; f.state.alive = false;
  await assert.rejects(f.send({ action: 'view', providerId: 'anthropic' }), refused('PRECONDITION_FAILED'));
});

test('management reads and conditional writes use the shared ports and hold the caller to the same gates', async () => {
  const f = fixture();
  const read = await f.send({ action: 'manage-group', command: { action: 'get', providerId: 'anthropic' } }) as { result: { config: ProviderGroupConfig }; respondedAt: number };
  assert.equal(read.result.config.members.length, 1);
  assert.ok(Number.isFinite(read.respondedAt));
  await f.send({ action: 'manage-group', command: { action: 'candidates', providerId: 'anthropic' } });
  assert.deepEqual(f.calls.read.map(c => (c as { action: string }).action), ['get', 'candidates']);
  const save = { action: 'manage-group', command: { action: 'save-if-current', providerId: 'anthropic', expectedConfig: GROUP, config: { ...GROUP, autoSwitch: false } } };
  assert.equal(((await f.send(save)) as { result: { config: null } }).result.config, null);
  assert.equal(f.calls.write.length, 1);
  assert.equal((f.calls.write[0] as { controller: string }).controller, CONTROLLER);
  f.state.held = true;
  await assert.rejects(f.send(save), refused('PRECONDITION_FAILED'));
  f.state.held = false; f.state.writable = false;
  await assert.rejects(f.send(save), refused('PRECONDITION_FAILED'));
  f.state.writable = true;
  assert.equal(f.calls.write.length, 3);
});

test('management refuses unconditional writes, plugin groups, share management and anything outside the allowlist', async () => {
  const f = fixture();
  const manage = (command: object) => f.send({ action: 'manage-group', command });
  await assert.rejects(manage({ action: 'save', providerId: 'anthropic', config: GROUP }), refused('UNSUPPORTED_CAPABILITY'));
  await assert.rejects(manage({ action: 'delete', providerId: 'anthropic' }), refused('UNSUPPORTED_CAPABILITY'));
  await assert.rejects(manage({ action: 'get', providerId: 'acp-plugin:_root__ex:eng' }), refused('UNSUPPORTED_CAPABILITY'));
  await assert.rejects(manage({ action: 'account-remove', providerId: 'work-key', accountId: 'lab' }), refused('PERMISSION_DENIED'));
  await assert.rejects(manage({ action: 'list' }), refused('PERMISSION_DENIED'));
  await assert.rejects(f.send({ action: 'manage-share', command: { action: 'owned' } }), refused('PERMISSION_DENIED'));
  await assert.rejects(f.send({ action: 'receive-share', link: 'https://x', requestId: 'r' }), refused('PERMISSION_DENIED'));
  await assert.rejects(f.send({ action: 'continuity-prepare' }), refused('UNSUPPORTED_CAPABILITY'));
  await assert.rejects(f.send({ action: 'drop-everything' }));
  assert.deepEqual([f.calls.read, f.calls.write], [[], []]);
  assert.deepEqual(f.calls.warned.map(w => (w as { reason: string }).reason), ['unconditional-write', 'unconditional-write', 'plugin-group', 'not-allowlisted', 'not-allowlisted', 'share-lifecycle', 'share-lifecycle', 'no-port']);
});

test('rebalance choices go through the single rebalance writer and are refused without one', async () => {
  const f = fixture();
  assert.deepEqual(await f.send({ action: 'rebalance-decision', sessionId: 's1', memberKey: 'local', remember: true, clientId: 'c1' }), { ok: true });
  assert.deepEqual(await f.send({ action: 'rebalance-preference', sessionId: 's1', enabled: false }), { ok: true });
  assert.deepEqual(f.calls.rebalance, [
    { action: 'rebalance-decision', sessionId: 's1', memberKey: 'local', remember: true, clientId: 'c1' },
    { action: 'rebalance-preference', sessionId: 's1', enabled: false },
  ]);
  f.state.held = true;
  await assert.rejects(f.send({ action: 'rebalance-preference', sessionId: 's1', enabled: true }), refused('PRECONDITION_FAILED'));
  assert.equal(f.calls.rebalance.length, 2);

  const bare = fixture({ withRebalance: false });
  await assert.rejects(bare.send({ action: 'rebalance-preference', sessionId: 's1', enabled: false }), refused('UNSUPPORTED_CAPABILITY'));
  await assert.rejects(bare.send({ action: 'rebalance-decision', sessionId: 's1', memberKey: 'local', remember: true }), refused('UNSUPPORTED_CAPABILITY'));
});

test('rebalance reply from a broken writer, or a peer that left meanwhile, is never turned into success', async () => {
  const f = fixture();
  const sources = f.sources;
  const bad = createProviderGroupInbound({ ...sources, executeRebalance: async () => ({ ok: 'yes' }) });
  await assert.rejects(runDeviceLinkInvokeContext({ controllerDeviceId: CONTROLLER, channel: PROVIDER_GROUP_REMOTE_CHANNEL }, () =>
    bad.handler.handle(CONTROLLER, { action: 'rebalance-preference', sessionId: 's1', enabled: false })), refused('PRECONDITION_FAILED'));
  const leaving = createProviderGroupInbound({ ...sources, executeRebalance: async () => { f.state.alive = false; return { ok: true }; } });
  await assert.rejects(runDeviceLinkInvokeContext({ controllerDeviceId: CONTROLLER, channel: PROVIDER_GROUP_REMOTE_CHANNEL }, () =>
    leaving.handler.handle(CONTROLLER, { action: 'rebalance-preference', sessionId: 's1', enabled: false })), refused('PRECONDITION_FAILED'));
});

test('continuity requests reach the host port only when it exists and writes are possible', async () => {
  const f = fixture({ withContinuity: true });
  assert.deepEqual(await f.send({ action: 'continuity-prepare' }), { ok: true });
  assert.equal(f.calls.continuity.length, 1);
  f.state.held = true;
  await assert.rejects(f.send({ action: 'continuity-prepare' }), refused('PRECONDITION_FAILED'));
  assert.equal(f.calls.continuity.length, 1);
});

test('continuity revoke and inspect need only a current link; prepare and admit need the commit gate before and after', async () => {
  const gates: Array<{ action: string; held: boolean }> = [];
  let after: (() => void) | undefined;
  const f = fixture({ extra: { continuity: { async handle(_controller, raw, gate) {
    const action = (raw as { action: string }).action;
    after?.();
    let held = false;
    try { gate.assertBeforeSend(); } catch { held = true; }
    gates.push({ action, held });
    return { ok: true };
  } } } });
  f.state.held = true;
  assert.deepEqual(await f.send({ action: 'continuity-revoke', id: 'g1' }), { ok: true });
  assert.deepEqual(await f.send({ action: 'continuity-inspect', id: 'g1' }), { ok: true });
  await assert.rejects(f.send({ action: 'continuity-prepare' }), refused('PRECONDITION_FAILED'));
  await assert.rejects(f.send({ action: 'continuity-admit' }), refused('PRECONDITION_FAILED'));
  assert.deepEqual(gates, [{ action: 'continuity-revoke', held: true }, { action: 'continuity-inspect', held: true }]);
  f.state.held = false;
  after = () => { f.state.generation += 1; };
  await assert.rejects(f.send({ action: 'continuity-prepare' }), refused('PRECONDITION_FAILED'));
  assert.deepEqual(gates.at(-1), { action: 'continuity-prepare', held: true });
  after = () => { f.state.alive = false; };
  await assert.rejects(f.send({ action: 'continuity-revoke', id: 'g1' }), refused('PRECONDITION_FAILED'));
});

const OFFER = { id: 'grant-1', remainingMs: 60_000, config: GROUP };

test('pick hands the request gate to continuity preparation and attaches only a valid offer', async () => {
  const seen: Array<{ controller: string; held: boolean }> = [];
  const f = fixture({ extra: { prepareContinuity: async (controller, _request, member, gate) => {
    assert.equal(member.key, 'local');
    let held = false;
    try { gate.assertBeforeSend(); } catch { held = true; }
    seen.push({ controller, held });
    return OFFER;
  } } });
  const reply = await f.send(PICK) as { kind: string; continuity?: unknown };
  assert.equal(reply.kind, 'member');
  assert.deepEqual(reply.continuity, OFFER);
  assert.deepEqual(seen, [{ controller: CONTROLLER, held: false }]);
  for (const bad of [{ ...OFFER, remainingMs: 0 }, { ...OFFER, remainingMs: 31 * 60_000 }, { ...OFFER, id: '' }, { ...OFFER, config: null }, null]) {
    const g = fixture({ extra: { prepareContinuity: async () => bad as never } });
    const out = await g.send(PICK) as { kind: string; continuity?: unknown };
    assert.equal(out.kind, 'member');
    assert.equal(out.continuity, undefined);
  }
});

test('pick never asks for continuity once the commit gate fails, and drops an offer that comes back after it failed', async () => {
  let asked = 0;
  const held = fixture({ extra: { prepareContinuity: async () => { asked++; return OFFER; } } });
  held.state.onBind = () => { held.state.generation += 1; };
  const reply = await held.send(PICK) as { kind: string; continuity?: unknown };
  assert.equal(reply.continuity, undefined);
  assert.equal(asked, 0);
  const writer = fixture({ extra: { prepareContinuity: async () => { asked++; return OFFER; } } });
  writer.state.onBind = () => { writer.state.writable = false; };
  assert.equal((await writer.send(PICK) as { continuity?: unknown }).continuity, undefined);
  assert.equal(asked, 0);
  const late = fixture({ extra: { prepareContinuity: async () => { asked++; late.state.generation += 1; return OFFER; } } });
  const out = await late.send(PICK) as { kind: string; continuity?: unknown };
  assert.equal(asked, 1);
  assert.equal(out.continuity, undefined);
  const gone = fixture({ extra: { prepareContinuity: async () => { gone.state.alive = false; return OFFER; } } });
  await assert.rejects(gone.send(PICK), refused('PRECONDITION_FAILED'));
  const holdStarts = fixture({ extra: { prepareContinuity: async () => { holdStarts.state.held = true; return OFFER; } } });
  await assert.rejects(holdStarts.send(PICK), refused('PRECONDITION_FAILED'));
});

test('the continuity gate still checks this request when the transport runs the write outside the request context', async () => {
  const run = async (loseAccess: boolean) => {
    const outcome: string[] = [];
    let release: (() => void) | undefined;
    const f = fixture({ extra: { prepareContinuity: async (_controller, _request, _member, gate) => {
      await new Promise<void>(resolve => {
        release = () => {
          try { gate.assertBeforeSend(); outcome.push('sent'); } catch (error) { outcome.push((error as { code?: string }).code ?? 'error'); }
          resolve();
        };
      });
      return OFFER;
    } } });
    const reply = f.send(PICK) as Promise<{ continuity?: unknown }>;
    for (let i = 0; i < 10 && !release; i++) await new Promise<void>(resolve => setImmediate(resolve));
    assert.ok(release, 'the pick reached continuity preparation');
    if (loseAccess) f.state.sameAccount = false;
    release!();
    return { reply, outcome };
  };
  const ok = await run(false);
  assert.deepEqual((await ok.reply).continuity, OFFER);
  assert.deepEqual(ok.outcome, ['sent']);
  const lost = await run(true);
  await assert.rejects(lost.reply, refused('PERMISSION_DENIED'));
  assert.deepEqual(lost.outcome, ['PERMISSION_DENIED']);
});

test('continuity preparation is offered to pick only, never to other actions', async () => {
  let asked = 0;
  const f = fixture({ extra: { prepareContinuity: async () => { asked++; return OFFER; } } });
  await f.send({ action: 'cool', providerId: 'anthropic', memberKey: 'local', cause: 'auth' });
  await f.send({ action: 'view', providerId: 'anthropic' });
  assert.equal(asked, 0);
});

test('bound reserve reads only while the link is current and treats non-boolean answers as unknown', async () => {
  const BOUND = { action: 'bound-reserve', providerId: 'anthropic', sessionId: 's1', model: 'm', reservePercent: 20 };
  const reads: string[] = [];
  let answer: unknown = true;
  let during: (() => void) | undefined;
  const f = fixture({ extra: { readBoundReserve: async controller => { reads.push(controller); during?.(); return answer as boolean; } } });
  assert.deepEqual(await f.send(BOUND), { belowReserve: true });
  answer = 'yes';
  assert.deepEqual(await f.send(BOUND), {});
  answer = false;
  f.state.held = true;
  assert.deepEqual(await f.send(BOUND), { belowReserve: false });
  f.state.held = false;
  during = () => { f.state.alive = false; };
  await assert.rejects(f.send(BOUND), refused('PRECONDITION_FAILED'));
  during = () => { f.state.ownerKey = 'key-b'; };
  f.state.alive = true;
  await assert.rejects(f.send(BOUND), refused('PRECONDITION_FAILED'));
  assert.deepEqual(reads, [CONTROLLER, CONTROLLER, CONTROLLER, CONTROLLER, CONTROLLER]);
  f.state.ownerKey = 'key-a'; f.state.alive = false;
  await assert.rejects(f.send(BOUND), refused('PRECONDITION_FAILED'));
  assert.equal(reads.length, 5);
  const bare = fixture();
  assert.deepEqual(await bare.send(BOUND), {});
});

test('session group and rebalance suggestions are readable while the link is current', async () => {
  const f = fixture();
  assert.deepEqual(await f.send({ action: 'session-group', sessionId: 's1' }), { group: { providerId: 'anthropic', memberKey: 'local' } });
  assert.equal(await f.send({ action: 'rebalance-suggestion', sessionId: 's1' }), null);
  f.state.alive = false;
  await assert.rejects(f.send({ action: 'session-group', sessionId: 's1' }), refused('PRECONDITION_FAILED'));
});

test('session reads and rebalance choices do not need the routing scope, routing actions do', async () => {
  const f = fixture();
  const sources = { ...f.sources, scope: () => null };
  const inbound = createProviderGroupInbound(sources);
  const ctx = { controllerDeviceId: CONTROLLER, channel: PROVIDER_GROUP_REMOTE_CHANNEL };
  const send = (raw: unknown) => runDeviceLinkInvokeContext(ctx, () => inbound.handler.handle(CONTROLLER, raw));
  assert.deepEqual(await send({ action: 'session-group', sessionId: 's1' }), { group: { providerId: 'anthropic', memberKey: 'local' } });
  assert.deepEqual(await send({ action: 'rebalance-preference', sessionId: 's1', enabled: true }), { ok: true });
  await assert.rejects(send(PICK), refused('PRECONDITION_FAILED'));
  await assert.rejects(send({ action: 'cool', providerId: 'anthropic', memberKey: 'local', cause: 'auth' }), refused('PRECONDITION_FAILED'));
});

test('list decoration and shared size follow the group and stop after close', async () => {
  const f = fixture();
  const decorated = await f.inbound.handler.decorateProviderList({ providers: [{ id: 'anthropic', remoteInvocationEnabled: true }] }) as { providers: Array<{ group?: unknown }> };
  assert.ok(decorated.providers[0].group);
  assert.equal(f.inbound.handler.sharedGroupSize('anthropic'), 1);
  assert.equal(f.inbound.handler.sharedGroupSize('missing'), null);
  assert.equal(f.inbound.live(), true);
  await f.inbound.close();
  assert.equal(f.inbound.live(), false);
  assert.equal(f.inbound.handler.sharedGroupSize('anthropic'), null);
  const raw = { providers: [{ id: 'anthropic' }] };
  assert.equal(await f.inbound.handler.decorateProviderList(raw), raw);
  await assert.rejects(f.send(PICK), refused('PRECONDITION_FAILED'));
});

test('lifetime abort and in-flight requests: close waits and late replies are refused', async () => {
  const f = fixture();
  f.state.onPick = () => f.lifetime.abort();
  await assert.rejects(f.send(PICK), refused('PRECONDITION_FAILED'));
  assert.equal(f.inbound.live(), false);
  await f.inbound.close();
});

test('the allowlist is exactly the in-domain actions and never includes share lifecycle or account setup', () => {
  assert.deepEqual([...PROVIDER_GROUP_INBOUND_ACTIONS], [
    'bound-reserve', 'cool', 'cool-model', 'leases', 'pick', 'rebalance-decision', 'rebalance-preference', 'rebalance-suggestion',
    'session-group', 'usage', 'usage-part', 'view',
  ]);
  assert.deepEqual([...PROVIDER_GROUP_INBOUND_MANAGEMENT_ACTIONS], ['candidates', 'delete-if-current', 'get', 'save-if-current']);
});

test('committed management writes and rebalance choices survive post-commit lifetime abort while peer loss and pre-commit abort still refuse', async () => {
  const save = { action: 'manage-group', command: { action: 'save-if-current', providerId: 'anthropic', expectedConfig: GROUP, config: { ...GROUP, autoSwitch: false } } };
  const pref = { action: 'rebalance-preference', sessionId: 's1', enabled: false };

  const f1 = fixture();
  const inbound1 = createProviderGroupInbound({
    ...f1.sources,
    management: {
      ...f1.sources.management,
      async write(link) {
        link.assertBeforeCommit();
        f1.lifetime.abort();
        return { providerId: 'anthropic', config: { ...GROUP, autoSwitch: false }, members: [] };
      },
    },
  });
  const ctx = { controllerDeviceId: CONTROLLER, channel: PROVIDER_GROUP_REMOTE_CHANNEL };
  const saved = await runDeviceLinkInvokeContext(ctx, () => inbound1.handler.handle(CONTROLLER, save)) as { result: { config: ProviderGroupConfig } };
  assert.equal(saved.result.config.autoSwitch, false);

  const f2 = fixture();
  const inbound2 = createProviderGroupInbound({
    ...f2.sources,
    executeRebalance: async (link) => {
      link.assertBeforeCommit();
      f2.lifetime.abort();
      return { ok: true };
    },
  });
  assert.deepEqual(await runDeviceLinkInvokeContext(ctx, () => inbound2.handler.handle(CONTROLLER, pref)), { ok: true });

  const f3 = fixture();
  let wrote = 0;
  const inbound3 = createProviderGroupInbound({
    ...f3.sources,
    management: {
      ...f3.sources.management,
      async write(link) {
        f3.lifetime.abort();
        link.assertBeforeCommit();
        wrote++;
        return { providerId: 'anthropic', config: GROUP, members: [] };
      },
    },
  });
  await assert.rejects(runDeviceLinkInvokeContext(ctx, () => inbound3.handler.handle(CONTROLLER, save)), refused('PRECONDITION_FAILED'));
  assert.equal(wrote, 0);

  const f4 = fixture();
  const inbound4 = createProviderGroupInbound({
    ...f4.sources,
    management: {
      ...f4.sources.management,
      async write(link) {
        link.assertBeforeCommit();
        f4.state.alive = false;
        return { providerId: 'anthropic', config: GROUP, members: [] };
      },
    },
  });
  await assert.rejects(runDeviceLinkInvokeContext(ctx, () => inbound4.handler.handle(CONTROLLER, save)), refused('PRECONDITION_FAILED'));
});

test('pick rejects after post-bind hold or lifetime abort, and no-op usage does not bypass stale checks', async () => {
  const pick = { action: 'pick', providerId: 'anthropic', agentKind: 'claude-code', model: 'claude-sonnet-4-5', sessionId: 's1', exclude: [] };
  for (const mutate of [
    (f: ReturnType<typeof fixture>) => { f.state.held = true; },
    (f: ReturnType<typeof fixture>) => { f.lifetime.abort(); },
  ]) {
    let bound = 0;
    const f = fixture({
      extra: {
        bindFastPolicy: async (_input, link) => {
          link.assertBeforeCommit();
          bound += 1;
          mutate(f);
        },
      },
    });
    await assert.rejects(f.send(pick), refused('PRECONDITION_FAILED'));
    assert.equal(bound, 1);
  }

  const fNoopUsage = fixture({
    extra: {
      acceptReportedUsage: async (_controller, _report, admit) => {
        admit();
        fNoopUsage.state.held = true;
        fNoopUsage.lifetime.abort();
        return false;
      },
    },
  });
  await assert.rejects(
    fNoopUsage.send({ action: 'usage', seq: 21, sinceDay: null, rows: [USAGE_ROW] }),
    refused('PRECONDITION_FAILED'),
  );
});

test('committed usage reports survive post-commit hold or lifetime abort while pre-commit loss and post-commit disconnect or owner switch still refuse', async () => {
  const report = { action: 'usage', seq: 11, sinceDay: null, rows: [USAGE_ROW] };

  const f1 = fixture({
    extra: {
      acceptReportedUsage: async (controller, payload, admit) => {
        admit();
        f1.calls.reported.push({ controller, rows: payload.rows });
        f1.state.held = true;
        f1.state.generation += 1;
        f1.lifetime.abort();
        return true;
      },
    },
  });
  assert.deepEqual(await f1.send(report), {});
  assert.equal(f1.calls.reported.length, 1);

  const f2 = fixture({
    extra: {
      acceptReportedUsage: async (_controller, _payload, admit) => {
        f2.state.held = true;
        admit();
        f2.calls.reported.push({ controller: CONTROLLER, rows: [] });
        return true;
      },
    },
  });
  await assert.rejects(f2.send(report), refused('PRECONDITION_FAILED'));
  assert.equal(f2.calls.reported.length, 0);

  const f3 = fixture({
    extra: {
      acceptReportedUsage: async (controller, payload, admit) => {
        admit();
        f3.calls.reported.push({ controller, rows: payload.rows });
        f3.state.alive = false;
        return true;
      },
    },
  });
  await assert.rejects(f3.send(report), refused('PRECONDITION_FAILED'));
  assert.equal(f3.calls.reported.length, 1);

  const f4 = fixture({
    extra: {
      acceptReportedUsage: async (controller, payload, admit) => {
        admit();
        f4.calls.reported.push({ controller, rows: payload.rows });
        f4.state.owner = { dataOwnerId: 'owner-b', ownerGeneration: 2 };
        f4.state.ownerKey = 'key-b';
        return true;
      },
    },
  });
  await assert.rejects(f4.send(report), refused('PRECONDITION_FAILED'));
  assert.equal(f4.calls.reported.length, 1);
});

test('concurrent usage reports from one controller keep newer snapshot when serialized port enforces per-controller seq (matching B9 acceptReport)', async () => {
  const olderGate = Promise.withResolvers<void>();
  const olderEntered = Promise.withResolvers<void>();
  const appliedSeqByController = new Map<string, number>();
  const persistedByController = new Map<string, ProviderGroupRemoteUsageRow[]>();
  const persistWrites: Array<{ seq: number; costUsd: number }> = [];
  let acceptCalls = 0;
  let queue: Promise<void> = Promise.resolve();
  const enqueueWrite = <T>(work: () => Promise<T>): Promise<T> => {
    const run = queue.then(work, work);
    queue = run.then(() => undefined, () => undefined);
    return run;
  };
  const olderRow = ['2026-12-23', 'anthropic', 'remote-peer-a', 'claude-code', 'm', 1, 10, 5, 0, 0, 1.25, 1_766_000_000_000];
  const newerRow = ['2026-12-23', 'anthropic', 'remote-peer-a', 'claude-code', 'm', 2, 20, 10, 0, 0, 4.5, 1_766_000_000_000];

  const f = fixture({
    extra: {
      acceptReportedUsage: async (controller, payload, admit) => {
        acceptCalls += 1;
        if (payload.seq === 10) {
          olderEntered.resolve();
          await olderGate.promise;
        }
        return enqueueWrite(async () => {
          admit();
          const last = appliedSeqByController.get(controller) ?? 0;
          if (payload.seq <= last) return false;
          appliedSeqByController.set(controller, payload.seq);
          persistedByController.set(controller, payload.rows);
          persistWrites.push({ seq: payload.seq, costUsd: payload.rows[0]?.sdkCostUsd ?? 0 });
          return true;
        });
      },
    },
  });

  const olderReq = f.send({ action: 'usage', seq: 10, sinceDay: null, rows: [olderRow] });
  await olderEntered.promise;
  const newerReq = f.send({ action: 'usage', seq: 12, sinceDay: null, rows: [newerRow] });
  assert.deepEqual(await newerReq, {});
  assert.deepEqual(persistWrites, [{ seq: 12, costUsd: 4.5 }]);

  olderGate.resolve();
  assert.deepEqual(await olderReq, {});
  assert.deepEqual(persistWrites, [{ seq: 12, costUsd: 4.5 }]);
  assert.equal(persistedByController.get(CONTROLLER)?.[0]?.sdkCostUsd, 4.5);
  assert.equal(persistedByController.get(CONTROLLER)?.[0]?.turns, 2);
  assert.equal(acceptCalls, 2);

  assert.deepEqual(await f.send({ action: 'usage', seq: 10, sinceDay: null, rows: [olderRow] }), {});
  assert.equal(acceptCalls, 2);

  const olderHeldGate = Promise.withResolvers<void>();
  const olderHeldEntered = Promise.withResolvers<void>();
  const appliedHeld = new Map<string, number>();
  let heldQueue: Promise<void> = Promise.resolve();
  const enqueueHeld = <T>(work: () => Promise<T>): Promise<T> => {
    const run = heldQueue.then(work, work);
    heldQueue = run.then(() => undefined, () => undefined);
    return run;
  };
  const fHeld = fixture({
    extra: {
      acceptReportedUsage: async (controller, payload, admit) => {
        if (payload.seq === 10) {
          olderHeldEntered.resolve();
          await olderHeldGate.promise;
        }
        return enqueueHeld(async () => {
          admit();
          const last = appliedHeld.get(controller) ?? 0;
          if (payload.seq <= last) {
            fHeld.state.held = true;
            return false;
          }
          appliedHeld.set(controller, payload.seq);
          return true;
        });
      },
    },
  });
  const staleOlder = fHeld.send({ action: 'usage', seq: 10, sinceDay: null, rows: [olderRow] });
  await olderHeldEntered.promise;
  assert.deepEqual(await fHeld.send({ action: 'usage', seq: 12, sinceDay: null, rows: [newerRow] }), {});
  olderHeldGate.resolve();
  await assert.rejects(staleOlder, refused('PRECONDITION_FAILED'));
});
