import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { createProviderGroupExternalLoad } from '../../../desktop/src/main/provider-group/externalLoad.js';
import { RemoteAgentPoller, type RemoteAgentInvoke } from '../../../desktop/src/main/remote-agent/controller/poller.js';
import { RemoteAgentRunClient } from '../../../desktop/src/main/remote-agent/controller/runClient.js';
import type { ShareGroupRelayPorts } from '../agent/wave4/providerShareGroupRelayCore.js';
import { createHostShareGroupRelay } from './provider-share-group-relay.js';

type Config = NonNullable<ReturnType<ShareGroupRelayPorts['readGroup']>>;
type Row = Config['members'][number];
type Router = ShareGroupRelayPorts['owner']['router'];
const local: Row = { key: 'local', kind: 'local', agentDeviceId: null, providerId: 'p', paused: false, limit: 4, weight: 1 };
const peer: Row = { ...local, kind: 'device', key: 'device:a:q', agentDeviceId: 'a', providerId: 'q' };
const friend: Row = { ...local, kind: 'share', key: 'share:s:p', agentDeviceId: 'share:s' };
const member = { memberKey: peer.key, sameAccount: true, agentDeviceId: 'a', providerId: 'q' };
const shared = { memberKey: friend.key, sameAccount: false, agentDeviceId: 'share:s', providerId: 'p' };
const input = { kind: 'claude-code' as const, model: 'opus', providerId: 'p', exclude: new Set<string>(), reshareKey: 'guest' };
const busy = new Error('[REMOTE_AGENT_BUSY] [DEVICE_LIMIT] full');
const refused = /PROVIDER_SHARE_GROUP_RELAY_UNAVAILABLE/;
const no = { kind: 'unavailable' };
const picked = (row: Row) => ({ kind: 'member' as const, member: row, label: row.key, resolved: [] });

function fixture(...rows: Row[]) {
  const state = {
    now: 1000, current: true, hold: false, revision: 0, allows: true, full: false,
    creates: 0, releases: 0, sends: 0, probes: 0, bindings: 0, switches: 0,
    config: { autoSwitch: true, members: structuredClone(rows), strategy: 'order' } as Config | null,
    denied: [] as string[][], cooling: [] as Parameters<Router['markCooling']>[],
    beforeReply() {}, beforeWrite() {}, onRead() {},
  };
  const externalLoad = createProviderGroupExternalLoad({ now: () => state.now });
  const track = externalLoad.trackRelay;
  externalLoad.trackRelay = (id, key) => {
    const load = track(id, key);
    state.creates++;
    return { setRunning: load.setRunning, release() { state.releases++; load.release(); } };
  };
  const router: Router = {
    async pick(request) {
      const row = state.config?.members.find(m => !m.paused && !request.exclude?.has(m.key));
      if (!row) return { kind: 'unavailable', resolved: [] };
      request.onPicked?.(row.key);
      return picked(row);
    },
    memberViews: id => new Map(rows.map(row => [row.key, () => router.view(id)])),
    async view(id) {
      return { providerId: id, config: state.config, members: rows.map(row =>
        ({ ...row, label: row.key, state: 'available' as const, running: 0 })) };
    },
    markCooling: (...args) => { state.cooling.push(args); },
    running: externalLoad.running, coolingUntil: () => null, rebalanceCandidates: () => [],
    markTried: () => new Set(), triedThisTurn: () => new Set(), resetTurn() {},
  };
  const invoke: RemoteAgentInvoke = async (args, options) => {
    state.beforeWrite();
    options?.beforeDispatch?.();
    options?.preSend?.();
    state.sends++;
    options?.onRequestWritten?.();
    state.beforeReply();
    if (JSON.stringify(args) === '[{"op":"caps"}]') state.probes++;
    return { version: 1, agents: [], maxRuns: 16, uploadChunkBytes: 1024, maxPayloadBytes: 1024,
      runCapacityAvailable: !state.full, virtualWorkspace: true, guestRelay: true, reshareConsent: true };
  };
  const ports: ShareGroupRelayPorts = {
    owner: { router, externalLoad, isCurrent: () => state.current },
    now: () => state.now,
    capture() {
      const revision = state.revision;
      return () => { if (revision !== state.revision) throw new Error('stale'); };
    },
    admit() { if (state.hold) throw new Error('hold'); },
    readGroup(id) {
      state.onRead();
      return id === 'p' ? state.config : null;
    },
    readLocalReservePercent: () => 0,
    reshareAllows: (device, key) => state.allows && device === 'share:s' && key === 'guest',
    reshareNeedsUpdate: () => true,
    noteReshareDenied(device, key) { state.denied.push([device, key]); },
    connect: () => ({ poller: new RemoteAgentPoller(invoke), invoke }),
    async bindFastPolicy(_, check) { state.beforeWrite(); check(); state.bindings++; state.beforeReply(); },
    async canSwitchMemberAccount(_, check) { check(); state.switches++; state.beforeReply(); return true; },
  };
  const port = createHostShareGroupRelay(ports);
  return { port, relay: port.groupRelay, ports, router, externalLoad, state };
}

test('group relay is loaded only by the cutover execution, without a registration of its own', () => {
  const root = path.join(import.meta.dirname, '..');
  const files = fs.readdirSync(root, { recursive: true }).map(String).filter(file =>
    /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support') &&
    /provider-share-group-relay|providerShareGroupRelayCore|createProviderShareGroupRelayCore|createHostShareGroupRelay/.test(
      fs.readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(files.sort(), ['agent/wave4/providerShareGroupRelayCore.ts', 'assembly/provider-share-cutover-execution.ts', 'assembly/provider-share-group-relay.ts']
    .map(file => path.normalize(file)));
  for (const file of files) assert.doesNotMatch(fs.readFileSync(path.join(root, file), 'utf8'),
    /setInterval|registerHost|hostIpcEntries|hostIpcDomains/);
  const { ports } = fixture();
  ports.readGroup = () => { throw new Error('eager'); };
  ports.connect = () => { throw new Error('eager'); };
  assert.doesNotThrow(() => createHostShareGroupRelay(ports));
});

test('a current ungrouped provider allows the ordinary local route', async () => {
  const { relay } = fixture();
  assert.equal(await relay.plan({ ...input, providerId: 'other' }), null);
  assert.equal(relay.isMemberAllowed?.('other', 'local'), true);
  assert.equal(relay.isMemberAllowed?.('other', peer.key), false);
});

test('retired group lookup never falls through to a default local route', async () => {
  const { relay, state } = fixture(local);
  state.current = false;
  assert.deepEqual(await relay.plan({ ...input, providerId: 'other' }), no);
  assert.equal(relay.isMemberAllowed?.('other', 'local'), false);
});

test('a member plan reserves and releases the shared owner load once', async () => {
  const { relay, externalLoad, state } = fixture(peer);
  const plan = await relay.plan({ ...input, reserve: true });
  assert.ok(plan?.kind === 'member' && plan.load);
  assert.deepEqual({ ...plan, load: undefined }, { kind: 'member', ...member, load: undefined });
  assert.equal(externalLoad.pending('p', peer.key), 1);
  plan.load.setRunning(true);
  assert.equal(externalLoad.running('p', peer.key), 1);
  plan.load.release();
  plan.load.release();
  plan.load.setRunning(true);
  assert.equal(externalLoad.running('p', peer.key), 0);
  assert.equal(state.releases, 1);
});

test('local planning keeps a local reservation and respects exclusions', async () => {
  const { relay, state } = fixture(peer, local);
  const plan = await relay.plan({ ...input, exclude: new Set([peer.key]), reserve: true });
  assert.ok(plan?.kind === 'local' && plan.load);
  plan.load.release();
  assert.equal(state.releases, 1);
});

test('a fixed candidate cannot be silently replaced', async () => {
  const { relay } = fixture(peer, local);
  assert.deepEqual(await relay.plan({ ...input, onlyMember: 'local' }), { kind: 'local' });
  assert.deepEqual(await relay.plan({ ...input, onlyMember: 'gone' }), no);
});

test('shared routes require current consent for the exact guest', async () => {
  const { relay, state } = fixture(friend);
  assert.deepEqual(await relay.plan(input), { kind: 'member', ...shared });
  assert.deepEqual(await relay.plan({ ...input, reshareKey: 'other' }), no);
  assert.deepEqual(await relay.plan({ ...input, reshareKey: undefined }), no);
  state.allows = false;
  assert.deepEqual(await relay.plan(input), no);
});

for (const reason of ['account', 'revision', 'paused', 'device', 'provider', 'kind', 'consent', 'config', 'throw', 'none', 'full']) {
  test('reserved selection is discarded on ' + reason, async () => {
    const { relay, state, router } = fixture(friend);
    router.pick = async request => {
      request.onPicked?.(friend.key);
      const row = state.config!.members[0];
      if (reason === 'account') state.current = false;
      if (reason === 'revision') state.revision++;
      if (reason === 'paused') row.paused = true;
      if (reason === 'device') row.agentDeviceId = 'other';
      if (reason === 'provider') row.providerId = 'other';
      if (reason === 'kind') row.kind = 'device';
      if (reason === 'consent') state.allows = false;
      if (reason === 'config') state.config = null;
      if (reason === 'throw') throw new Error('lost candidate');
      if (reason === 'none') return { kind: 'none' };
      if (reason === 'full') return { kind: 'unavailable', resolved: [], full: true };
      return picked(friend);
    };
    assert.deepEqual(await relay.plan({ ...input, reserve: true }), reason === 'full' ? { ...no, full: true } : no);
    assert.equal(state.creates, 1);
    assert.equal(state.releases, 1);
  });
}

for (const change of ['kind', 'device', 'provider', 'missing', 'wrong', 'double', 'excluded', 'only', 'paused', 'duplicate']) {
  test('router receipt is checked for ' + change, async () => {
    const { relay, state, router } = fixture(peer, local);
    const row = { ...peer };
    if (change === 'kind') row.kind = 'share';
    if (change === 'device') row.agentDeviceId = null;
    if (change === 'provider') row.providerId = 'other';
    if (change === 'paused') state.config!.members[0].paused = true;
    if (change === 'duplicate') state.config!.members.push(peer);
    router.pick = async request => {
      if (change !== 'missing') request.onPicked?.(change === 'wrong' ? local.key : peer.key);
      if (change === 'double') request.onPicked?.(peer.key);
      return picked(row);
    };
    assert.deepEqual(await relay.plan({ ...input, reserve: true,
      onlyMember: change === 'only' ? 'local' : undefined,
      exclude: change === 'excluded' ? new Set([peer.key]) : new Set() }), no);
    assert.equal(state.creates, state.releases);
  });
}

test('concurrent selections keep the released reservation isolated', async () => {
  const { relay, router, externalLoad, state } = fixture(peer, local);
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const first = Promise.withResolvers<void>();
  router.pick = async request => {
    const row = request.exclude?.has(peer.key) ? local : peer;
    request.onPicked?.(row.key);
    if (row === peer) {
      first.resolve();
      await gate;
      throw new Error('failed');
    }
    return picked(row);
  };
  const abandoned = relay.plan({ ...input, reserve: true });
  await first.promise;
  const accepted = await relay.plan({ ...input, reserve: true, onlyMember: 'local' });
  finish();
  assert.deepEqual(await abandoned, no);
  assert.ok(accepted?.kind === 'local' && accepted.load);
  assert.equal(externalLoad.pending('p', peer.key), 0);
  assert.equal(externalLoad.pending('p', 'local'), 1);
  accepted.load.release();
  assert.equal(state.releases, 2);
});

test('a delayed callback cannot reserve after the pick failed', async () => {
  const { relay, router, state } = fixture(peer);
  let late!: () => void;
  router.pick = async request => {
    late = () => request.onPicked?.(peer.key);
    return { kind: 'none' };
  };
  assert.deepEqual(await relay.plan({ ...input, reserve: true }), no);
  assert.throws(late, refused);
  assert.equal(state.creates, 0);
});

test('hold before reservation prevents accounting writes', async () => {
  const { relay, router, state } = fixture(peer);
  router.pick = async request => {
    state.hold = true;
    request.onPicked?.(peer.key);
    return picked(peer);
  };
  assert.deepEqual(await relay.plan({ ...input, reserve: true }), no);
  assert.equal(state.creates, 0);
});

test('hold before planning blocks even a non reserving pick', async () => {
  const { relay, state } = fixture(peer);
  state.hold = true;
  assert.deepEqual(await relay.plan(input), no);
});

test('a committed reservation survives hold until release', async () => {
  const { relay, state } = fixture(peer);
  const result = await relay.plan({ ...input, reserve: true });
  assert.ok(result?.kind === 'member' && result.load);
  state.hold = true;
  result.load.release();
  assert.equal(state.releases, 1);
});

test('a later configuration edit does not hide an already running session', async () => {
  const { relay, state, externalLoad } = fixture(peer);
  const result = await relay.plan({ ...input, reserve: true });
  assert.ok(result?.kind === 'member' && result.load);
  state.config!.autoSwitch = false;
  state.revision++;
  result.load.setRunning(true);
  assert.equal(externalLoad.running('p', peer.key), 1);
  result.load.release();
});

test('retired callbacks release old load without disrupting event delivery', () => {
  const { relay, state, externalLoad } = fixture(peer);
  const load = relay.trackRun('p', peer.key);
  state.current = false;
  load.setRunning(true);
  assert.equal(externalLoad.running('p', peer.key), 0);
  assert.equal(state.releases, 1);
});

test('resume rejects missing or paused members', () => {
  const { relay, state } = fixture({ ...peer, paused: true });
  assert.throws(() => relay.trackRun('p', peer.key), refused);
  assert.throws(() => relay.trackRun('other', peer.key), refused);
  assert.equal(state.creates, 0);
  relay.trackRun('other', 'local').release();
  assert.equal(state.releases, 1);
});

test('resume rechecks a hold before reserving load', () => {
  const { relay, state } = fixture(local);
  state.hold = true;
  assert.throws(() => relay.trackRun('p', 'local'), /hold/);
  assert.equal(state.creates, 0);
});

test('shared images and decisions require the same live grant', () => {
  const { port, state } = fixture(friend);
  for (const check of [port.sharedImageMemberAllowed, port.decisionMemberAllowed]) {
    assert.equal(check('p', shared, 'guest'), true);
    assert.equal(check('p', shared), false);
    assert.equal(check('p', shared, 'other'), false);
    assert.equal(check('p', { ...shared, sameAccount: true }, 'guest'), false);
    assert.equal(check('p', { ...shared, agentDeviceId: 'other' }, 'guest'), false);
    assert.equal(check('p', { ...shared, providerId: 'other' }, 'guest'), false);
  }
  state.allows = false;
  assert.equal(port.sharedImageMemberAllowed('p', shared, 'guest'), false);
});

test('local identity cannot be supplied by a remote member', () => {
  const { port } = fixture(local);
  assert.equal(port.decisionMemberAllowed('p', { memberKey: 'local', agentDeviceId: '', sameAccount: false, providerId: 'p' }), true);
  assert.equal(port.decisionMemberAllowed('p', { ...member, memberKey: 'local', providerId: 'p' }), false);
});

test('a malformed remote member cannot downgrade to local', async () => {
  const { relay } = fixture({ ...peer, agentDeviceId: null });
  assert.deepEqual(await relay.plan(input), no);
});

test('only auto switch groups may reuse the exact target', () => {
  const { relay, state } = fixture(peer, friend);
  assert.equal(relay.isSwitchMemberCurrent?.('p', member), true);
  assert.equal(relay.isSwitchMemberCurrent?.('p', shared), false);
  state.config!.autoSwitch = false;
  assert.equal(relay.isSwitchMemberCurrent?.('p', member), false);
});

test('an unavailable owner cannot reuse a connection', () => {
  const { relay, state } = fixture();
  assert.throws(() => relay.connect(''), refused);
  state.current = false;
  assert.throws(() => relay.connect('a'), refused);
});

for (const step of ['beforeDispatch', 'preSend'] as const) {
  test('sends check admission after the caller hook ' + step, async () => {
    const { relay, state } = fixture(peer);
    const connection = relay.connect('a');
    await assert.rejects(connection.invoke([], { [step]() { state.hold = true; } }), /hold/);
    assert.equal(state.sends, 0);
  });
}

test('delivery preserves request written and allows a later hold', async () => {
  const { relay, state } = fixture(peer);
  let receipts = 0;
  state.beforeReply = () => { state.hold = true; };
  await relay.connect('a').invoke([], { onRequestWritten() { receipts++; } });
  assert.equal(receipts, 1);
});

test('old owner cannot receive a delayed reply', async () => {
  const { relay, state } = fixture(peer);
  state.beforeReply = () => { state.current = false; };
  await assert.rejects(relay.forget('a', 'relay'), refused);
  assert.equal(state.sends, 1);
});

test('fast policy binding checks current admission before writing', async () => {
  const { relay, state } = fixture(peer);
  state.beforeWrite = () => { state.hold = true; };
  await assert.rejects(relay.bindFastPolicy!({ group: 'p', sessionId: 'session' }), /hold/);
  assert.equal(state.bindings, 0);
});

test('a switched owner cannot consume the policy receipt', async () => {
  const { relay, state } = fixture(peer);
  state.beforeReply = () => { state.current = false; };
  await assert.rejects(relay.bindFastPolicy!({ group: 'p', sessionId: 'session' }), refused);
  assert.equal(state.bindings, 1);
});

test('only same account devices can probe an account switch', async () => {
  const { relay, state } = fixture(peer);
  const args = { member, relay: 'relay', sessionId: 'session', model: 'opus' };
  assert.equal(await relay.canSwitchMemberAccount!({ ...args, member: shared }), false);
  assert.equal(await relay.canSwitchMemberAccount!(args), true);
  state.beforeReply = () => { state.current = false; };
  assert.equal(await relay.canSwitchMemberAccount!(args), false);
  assert.equal(state.switches, 2);
});

test('denied consent updates the correct device and guest', () => {
  const { relay, state } = fixture(friend);
  relay.noteReshareDenied!('share:s', 'guest');
  assert.throws(() => relay.noteReshareDenied!('share:s', ''), refused);
  state.current = false;
  assert.throws(() => relay.noteReshareDenied!('share:s', 'other'), refused);
  assert.deepEqual(state.denied, [['share:s', 'guest']]);
});

test('status skips paused members and reports blocked reshares without probing', async () => {
  const { port, state } = fixture({ ...peer, paused: true }, friend);
  assert.deepEqual(await port.sharedStatus('p'), ['paused', 'needs-update']);
  assert.equal(state.probes, 0);
});

test('status checks the generation after resolving member views', async () => {
  const { port, state } = fixture(local);
  const pending = port.sharedStatus('p');
  state.revision++;
  assert.equal(await pending, null);
});

test('a failed capacity probe is not needed for direct or image dispatch', async () => {
  const { relay, state } = fixture(peer);
  state.full = true;
  relay.noteStartFailure('p', member, busy);
  assert.equal((await relay.plan({ ...input, direct: true }))?.kind, 'member');
  assert.equal((await relay.plan({ ...input, capability: 'image.generate' }))?.kind, 'member');
  assert.equal(state.probes, 0);
});

test('capacity is shared across requests and recovers on fresh evidence', async () => {
  const { relay, state } = fixture(peer);
  state.full = true;
  relay.noteStartFailure('p', member, busy);
  assert.deepEqual(await Promise.all([relay.plan(input), relay.plan(input)]), [{ ...no, full: true }, { ...no, full: true }]);
  assert.equal(state.probes, 1);
  state.full = false;
  assert.deepEqual(await relay.plan(input), { kind: 'member', ...member });
  assert.equal(state.probes, 2);
});

test('legacy peers cool for ten minutes without disabling other accounts', async () => {
  const { relay, state } = fixture(peer);
  assert.equal(relay.noteStartFailure('p', member, new Error('[REMOTE_AGENT_PEER_TOO_OLD]')), true);
  assert.deepEqual(await relay.plan(input), no);
  state.now += 600000;
  assert.deepEqual(await relay.plan(input), { kind: 'member', ...member });
});

test('reset time is scoped to the current model and device', () => {
  const { relay, state, ports } = fixture(peer);
  ports.readResetAt = () => 31000;
  assert.equal(relay.noteRunFailure('p', member, { usageLimit: true }, 'opus'), true);
  assert.deepEqual(state.cooling, [['p', peer.key, 31000, 'opus', 'usage-limit']]);
});

test('a replaced peer cannot be cooled by an old failure', () => {
  const { relay, state } = fixture(peer);
  state.config!.members[0].agentDeviceId = 'other';
  assert.equal(relay.noteRunFailure('p', member, { usageLimit: true }, 'opus'), false);
  assert.equal(relay.noteStartFailure('p', member, busy), false);
  assert.equal(state.cooling.length, 0);
});

test('a hold blocks failure writes', () => {
  const { relay, state } = fixture(peer);
  state.hold = true;
  assert.equal(relay.noteRunFailure('p', member, { usageLimit: true }), false);
  assert.equal(state.cooling.length, 0);
});

for (const reason of ['hold', 'consent', 'guest', 'generation', 'provider', 'member', 'release', 'device', 'login']) {
  test('relay open refuses a change in ' + reason, async () => {
    const { relay, state, ports } = fixture(friend);
    const plan = await relay.plan({ ...input, reserve: true });
    assert.ok(plan?.kind === 'member' && plan.load?.assertOpen);
    plan.load.assertOpen('p', shared, 'guest');
    if (reason === 'hold') state.hold = true;
    if (reason === 'consent') state.allows = false;
    if (reason === 'guest') ports.reshareAllows = () => true;
    if (reason === 'generation') state.revision++;
    if (reason === 'release') plan.load.release();
    if (reason === 'login') state.current = false;
    const target = reason === 'device' ? { ...shared, agentDeviceId: 'other' } : shared;
    if (reason === 'member') {
      state.config!.members.push(peer);
      const other = relay.trackRun('p', peer.key);
      assert.throws(() => other.assertOpen!('p', shared, 'guest'), refused);
      other.release();
    }
    assert.throws(() => plan.load!.assertOpen!(reason === 'provider' ? 'other' : 'p', target, reason === 'guest' ? 'other' : 'guest'));
    plan.load.release();
  });
}

test('a group removed while planning cannot be treated as ungrouped', async () => {
  const { relay, router } = fixture(peer);
  router.pick = async () => ({ kind: 'none' });
  assert.deepEqual(await relay.plan(input), no);
});

test('an exhausted member cannot bypass the planner exclusion', async () => {
  const { relay, router } = fixture(peer);
  relay.noteStartFailure('p', member, new Error('[REMOTE_AGENT_PEER_TOO_OLD]'));
  router.pick = async () => picked(peer);
  assert.deepEqual(await relay.plan(input), no);
});

test('only the intended member can claim a resumed load', () => {
  const { relay } = fixture(peer, friend);
  const load = relay.trackRun('p', peer.key);
  load.assertOpen!('p', member, 'guest');
  assert.throws(() => load.assertOpen!('p', shared, 'guest'), refused);
  load.release();
});

test('a retiring admission callback cannot pass on a stale owner', () => {
  const { relay, state, ports } = fixture(peer);
  ports.admit = () => { state.current = false; };
  assert.throws(() => relay.noteReshareDenied!('a', 'guest'), refused);
  assert.equal(state.denied.length, 0);
});

test('a stale read cannot report an active member', () => {
  const { relay, state } = fixture(peer);
  state.onRead = () => { state.current = false; };
  assert.equal(relay.isMemberAllowed!('p', peer.key), false);
});

test('a retired grant lookup cannot authorize an image', () => {
  const { port, state, ports } = fixture(friend);
  ports.reshareAllows = () => { state.current = false; return true; };
  assert.equal(port.sharedImageMemberAllowed('p', shared, 'guest'), false);
});

test('updates during pick invalidate the configuration even without new revision data', async () => {
  const { relay, state, router } = fixture(peer);
  router.pick = async () => {
    state.config!.members[0].weight++;
    return picked(peer);
  };
  assert.deepEqual(await relay.plan(input), no);
});

test('a switch probe cannot target an empty device', async () => {
  const { relay, state } = fixture(peer);
  const target = { ...member, agentDeviceId: '' };
  assert.equal(await relay.canSwitchMemberAccount!({ member: target, relay: 'relay', sessionId: 'session', model: 'opus' }), false);
  assert.equal(state.switches, 0);
});

test('an owner change during connection setup prevents use', () => {
  const { relay, state, ports } = fixture(peer);
  const connect = ports.connect;
  ports.connect = (id, check) => { state.current = false; return connect(id, check); };
  assert.throws(() => relay.connect('a'), refused);
});

test('blocked consent cannot be bypassed by a custom picker', async () => {
  const { relay, router, state } = fixture(friend);
  state.allows = false;
  router.pick = async request => { request.onPicked?.(friend.key); return picked(friend); };
  assert.deepEqual(await relay.plan({ ...input, reserve: true }), no);
  assert.equal(state.creates, 0);
});

test('relay poller refuses a hold entered before dispatch', async () => {
  const { relay, state } = fixture(peer);
  const connection = relay.connect('a');
  state.hold = true;
  await assert.rejects(connection.poller.invoke([{ op: 'caps' }]), /hold/);
  assert.equal(state.sends, 0);
});
test('relay poller rejects a reply after the owner retires', async () => {
  const { relay, state } = fixture(peer);
  const connection = relay.connect('a');
  state.beforeReply = () => { state.current = false; };
  await assert.rejects(connection.poller.invoke([{ op: 'caps' }]), refused);
});

for (const action of ['open', 'upload', 'call'] as const) {
  test('the run client rechecks hold before writing ' + action, async () => {
    const { relay, state, ports } = fixture(peer);
    const raw = new RemoteAgentPoller(async (_, options) => {
      state.hold = true;
      options?.beforeDispatch?.();
      options?.preSend?.();
      state.sends++;
      throw new Error('unprotected write');
    });
    ports.connect = () => ({ invoke: async () => { throw new Error('wrong path'); }, poller: raw });
    const client = new RemoteAgentRunClient('relay-run', relay.connect('a').poller, {
      onEvent() {}, onState() {}, onWs() {}, onClosed() {},
      async onRequest() { throw new Error('unused'); },
    }, () => 'payload');
    try {
      const send = action === 'open' ? client.open(input.kind, {}, () => {}, undefined, true)
        : action === 'call' ? client.call('abort', []) : client.payload('x'.repeat(70_000));
      await assert.rejects(send, /hold/);
      assert.equal(state.sends, 0);
    } finally {
      client.abandon('test');
    }
  });
}

for (const step of ['preSend', 'beforeDispatch'] as const) {
  test('poller checks admission after the last caller hook ' + step, async () => {
    const { ports, relay, state } = fixture(peer);
    const raw = new RemoteAgentPoller(async (_, options) => {
      options?.[step]?.();
      state.sends++;
    });
    ports.connect = () => ({ poller: raw, invoke: raw.invoke });
    const invoke = relay.connect('a').poller.invoke;
    await assert.rejects(invoke([], { [step]() { state.hold = true; } }), /hold/);
    assert.equal(state.sends, 0);
  });
}

test('a cached poller refuses an old owner before entering transport', async () => {
  const { state, relay } = fixture(peer);
  const { invoke } = relay.connect('a').poller;
  state.beforeWrite = () => { throw new Error('transport entered'); };
  state.current = false;
  await assert.rejects(invoke([]), refused);
});


test('the poller preserves write receipts and allows a hold after writing', async () => {
  const { state, relay } = fixture(peer);
  let receipts = 0;
  await relay.connect('a').poller.invoke([], { onRequestWritten() {
    state.hold = true;
    receipts++;
  } });
  assert.equal(receipts, 1);
  assert.equal(state.sends, 1);
});

test('the same underlying poller retains one delivery gate per scope and the original read lifecycle', async () => {
  const { ports, relay, state } = fixture(peer);
  const calls: string[] = [];
  const rawInvoke: RemoteAgentInvoke = async () => 'run';
  const raw = new RemoteAgentPoller(rawInvoke);
  raw.register = function (this: RemoteAgentPoller, run) { assert.equal(this, raw); calls.push('add-' + run.runId); };
  raw.unregister = function (this: RemoteAgentPoller, id) { assert.equal(this, raw); calls.push('remove-' + id); };
  raw.wake = function (this: RemoteAgentPoller) { assert.equal(this, raw); calls.push('wake'); };
  ports.connect = () => ({ invoke: async () => 'caps', poller: raw });
  const connection = relay.connect('a');
  assert.equal(connection.poller, relay.connect('a').poller);
  assert.equal(await connection.invoke([]), 'caps');
  assert.equal(await connection.poller.invoke([]), 'run');
  connection.poller.register({ runId: 'id', onData() {}, onLost() {} });
  connection.poller.wake();
  state.hold = true;
  connection.poller.unregister('id');
  assert.deepEqual(calls, ['add-id', 'wake', 'remove-id']);
  assert.equal(raw.invoke, rawInvoke);
  await assert.rejects(connection.poller.invoke([]), /hold/);
  const fresh = fixture(peer);
  fresh.ports.connect = ports.connect;
  assert.equal(await fresh.relay.connect('a').poller.invoke([]), 'run');
});
for (const change of ['hold', 'owner'] as const) {
  test('a shared poll rechecks the returning ' + change + ' without retiring another run', async () => {
    const { relay, state, ports } = fixture(peer);
    const seen: string[] = [];
    const runId = '4a1f97dd-5992-413b-8a9d-f6e1473199c2';
    const other = 'a2c4ba73-67c1-4bb8-b038-8d4fa18e2aaf';
    const raw = new RemoteAgentPoller(async args => {
      const request = args[0] as { runs: { runId: string }[] };
      return { runs: request.runs.map(row => ({ runId: row.runId, cursor: 3, data: 'YWJj', done: true })) };
    });
    ports.connect = () => ({ invoke: raw.invoke, poller: raw });
    const view = relay.connect('a').poller;
    try {
      view.register({ runId, onData() { seen.push('relay'); }, onLost() {} });
      raw.register({ runId: other, onData() { seen.push('other'); }, onLost() {} });
      if (change === 'hold') state.hold = true;
      else state.current = false;
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.deepEqual(seen, change === 'hold' ? ['relay', 'other'] : ['other']);
      assert.equal(raw.size, 0);
    } finally {
      view.unregister(runId);
      raw.unregister(other);
    }
  });
}

test('a poll that reaches hold before write is not sent and can resume on the shared wake', async () => {
  const { relay, state, ports } = fixture(peer);
  const runId = 'bd61c7db-1bb6-4f07-8942-c9cab4e12cfc';
  const events: string[] = [];
  let attempt = 0;
  const raw = new RemoteAgentPoller(async (_, options) => {
    if (++attempt === 1) state.hold = true;
    options?.beforeDispatch?.();
    options?.preSend?.();
    state.sends++;
    return { runs: [{ runId, cursor: 3, data: 'YWJj', done: true }] };
  });
  ports.connect = () => ({ invoke: raw.invoke, poller: raw });
  const view = relay.connect('a').poller;
  try {
    view.register({ runId, onData(data) { events.push(data.toString()); }, onLost() { events.push('lost'); } });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(state.sends, 0);
    assert.deepEqual(events, []);
    assert.equal(raw.size, 1);
    state.hold = false;
    raw.wake();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(events, ['abc']);
    assert.equal(state.sends, 1);
    assert.equal(raw.size, 0);
  } finally {
    view.unregister(runId);
  }
});

test('a rejected poller call cannot deliver a retired owner error', async () => {
  const { ports, relay, state } = fixture(peer);
  const raw = new RemoteAgentPoller(async () => {
    state.current = false;
    throw new Error('old session');
  });
  ports.connect = () => ({ invoke: raw.invoke, poller: raw });
  await assert.rejects(relay.connect('a').poller.invoke([]), refused);
});

test('a held relay does not add a run to the wire or suspend an independent reader', async () => {
  const { ports, relay, state } = fixture(peer);
  const runId = 'b092c297-d81e-45d6-ad1b-e074e7bf0c06';
  const other = '497855c9-38b1-4724-b2b1-a801436de167';
  const seen: string[][] = [];
  const delivered: string[] = [];
  const raw = new RemoteAgentPoller(async args => {
    const { runs } = args[0] as { runs: { runId: string }[] };
    seen.push(runs.map(r => r.runId));
    return { runs: runs.map(row => ({ runId: row.runId, cursor: 3, data: 'YWJj', done: true })) };
  });
  ports.connect = () => ({ invoke: raw.invoke, poller: raw });
  const view = relay.connect('a').poller;
  try {
    raw.register({ runId: other, onData() { delivered.push('other'); }, onLost() {} });
    state.hold = true;
    view.register({ runId, onData() { delivered.push('relay'); }, onLost() {} });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.ok(seen.length);
    assert.ok(seen.every(batch => batch.length === 1 && batch[0] === other));
    assert.deepEqual(delivered, ['other']);
    assert.equal(raw.size, 1);
    state.hold = false;
    view.wake();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(delivered, ['other', 'relay']);
    assert.equal(raw.size, 0);
  } finally {
    view.unregister(runId);
    raw.unregister(other);
  }
});

test('a poll completing after a run id is reused cannot feed its replacement', async () => {
  const { ports, relay } = fixture(peer);
  const runId = 'b06e7b7c-87c3-4bc8-b745-1bb8b88ff70e';
  const replies: Array<(result: unknown) => void> = [];
  const delivered: string[] = [];
  const raw = new RemoteAgentPoller(() => new Promise(resolve => { replies.push(resolve); }));
  ports.connect = () => ({ invoke: raw.invoke, poller: raw });
  const view = relay.connect('a').poller;
  try {
    view.register({ runId, onData() { delivered.push('old'); }, onLost() {} });
    view.unregister(runId);
    view.register({ runId, onData(data) { delivered.push(data.toString()); }, onLost() {} });
    assert.equal(replies.length, 2);
    replies[0]!({ runs: [{ runId, cursor: 3, data: 'YWJj', done: true }] });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(delivered, []);
    replies[1]!({ runs: [{ runId, cursor: 3, data: 'ZGVm', done: true }] });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(delivered, ['def']);
    assert.equal(raw.size, 0);
  } finally {
    view.unregister(runId);
    for (const reply of replies) reply({ runs: [] });
  }
});

test('a share recovery scheduled after a poll cannot start on hold', async () => {
  const { ports, relay, state } = fixture(peer);
  const runId = 'bb96be2c-646b-4cb8-9abd-1f00e57bfa38';
  const raw = new RemoteAgentPoller(async () => {
    state.hold = true;
    throw new Error('[REMOTE_AGENT_SHARE_UNAVAILABLE] unavailable');
  });
  ports.connect = () => ({ invoke: raw.invoke, poller: raw });
  const view = relay.connect('a').poller;
  try {
    view.register({ runId, onData() {}, onLost() {}, async recoverAuthorization() { state.sends++; } });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(state.sends, 0);
    assert.equal(view.size, 1);
  } finally {
    view.unregister(runId);
  }
});

test('a poll failure does not close a run replaced during another loss callback', async () => {
  const { ports, relay } = fixture(peer);
  const first = '30423660-fc15-4d91-8d9f-423337736d72';
  const second = '689bc0d5-bb4d-45ac-99ba-3004ab1b7d73';
  const lost: string[] = [];
  const replies: Array<(result: unknown) => void> = [];
  const raw = new RemoteAgentPoller(args => {
    const request = args[0] as { runs: unknown[] };
    if (request.runs.length === 2) return Promise.reject(new Error('[REMOTE_AGENT_INVALID] old stream'));
    return new Promise(resolve => { replies.push(resolve); });
  });
  ports.connect = () => ({ invoke: raw.invoke, poller: raw });
  const view = relay.connect('a').poller;
  try {
    view.register({ runId: first, onData() {}, onLost() {
      lost.push('first');
      view.unregister(second);
      raw.register({ runId: second, onData() {}, onLost() { lost.push('replacement'); } });
    } });
    view.register({ runId: second, onData() {}, onLost() { lost.push('second'); } });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(lost, ['first']);
    assert.equal(raw.size, 1);
  } finally {
    view.unregister(first);
    raw.unregister(second);
    for (const reply of replies) reply({ runs: [] });
  }
});
