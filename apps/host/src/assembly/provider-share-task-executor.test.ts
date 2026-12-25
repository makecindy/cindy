import '../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { providerShareHostPeer } from '@cindy/device-link';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.ts';
import { owner } from '../test-support/provider-group-fixture.ts';
import { shareDirectoryFixture, until } from '../test-support/share-directory-fixture.ts';
import type { ShareTaskAllocateRequest } from '../agent/wave4/providerShareTaskExecutorCore.ts';
import type { HostShareExecutorLink } from '../agent/wave4/providerShareExecutorLinkContract.ts';
import { createHostShareTaskExecutor } from './provider-share-task-executor.ts';

const OWNER = providerShareHostPeer('a', 'desk');
const EXEC = providerShareHostPeer('a', 'exec-1');
const GEN = '00000001-0000-4000-8000-000000000000';
const TARGET = Object.freeze({ memberKey: 'share:a', providerId: 'anthropic', agentDeviceId: 'share:a', shareId: 'a' });
const TASK = Object.freeze({ agentKind: 'claude-code' as const, model: 'model-a' });
const refused = /REMOTE_AGENT_UNAVAILABLE|REMOTE_AGENT_SHARE_UNAVAILABLE|SHARED_TASK_RECOVERY_|DEVICE_LINK_TARGET_CLOSED|revoked|changed/i;
const CAPS = {
  version: 1, maxRuns: 4, uploadChunkBytes: 1024, maxPayloadBytes: 1 << 20, directGuestExecution: true,
  agents: [{ kind: 'claude-code', available: true }],
};

async function joint(t: TestContext) {
  const f = await shareDirectoryFixture(t, 'desktop', [['a', 'desk']]);
  f.list.reply({ rows: [{ shareId: 'a' }] });
  f.received.guest.start();
  await until(() => f.received.guest.state() === 'confirmed');
  f.release();
  const seen = {
    allocations: [] as { peer: string; request: ShareTaskAllocateRequest }[],
    releases: [] as { peer: string; generation: string }[],
    opened: [] as string[],
    beforeReply: async () => {},
  };
  const ports = new WeakMap<object, HostShareExecutorLink>();
  let links = 0;
  const portFor = (live: object) => {
    let port = ports.get(live);
    if (!port) {
      const generation = String(++links);
      const stamp = (peer: string) => (peer === OWNER || peer === EXEC) && f.current() === live ? generation : null;
      port = {
        connectionStamp: stamp,
        async connect(target) {
          if (target.role === 'executor') seen.opened.push(target.wirePeer);
          return stamp(target.wirePeer) ?? 'closed';
        },
        async send(target, args, options) {
          const request = args[0] as ShareTaskAllocateRequest | { op: 'direct-release'; generation: string } | { op: 'caps' };
          options.beforeDispatch();
          options.preSend();
          options.onRequestWritten();
          if (request.op === 'allocate') {
            seen.allocations.push({ peer: target.wirePeer, request });
            await seen.beforeReply();
            return { ok: true, result: { deviceId: 'exec-1', generation: GEN, leaseDurationMs: 30 * 60_000 } };
          }
          if (request.op === 'direct-release') {
            seen.releases.push({ peer: target.wirePeer, generation: request.generation });
            return { ok: true, result: {} };
          }
          return { ok: true, result: CAPS };
        },
        onPeerClosed: () => () => {},
      };
      ports.set(live, port);
    }
    return port;
  };
  const executor = createHostShareTaskExecutor({
    writable: () => !f.received.profileHold.held,
    shareDirectory: () => f.directory,
    link: () => { const live = f.current(); return live ? portFor(live) : null; },
    sameRegion: shareId => shareId === 'a',
  });
  t.after(() => executor.dispose());
  return { f, seen, executor };
}

test('the share task executor stays dormant without production imports or registration', () => {
  const root = path.join(import.meta.dirname, '..');
  const files = fs.readdirSync(root, { recursive: true }).map(String).filter(file =>
    /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support') &&
    /provider-share-task-executor|providerShareTaskExecutorCore|createProviderShareTaskExecutorCore|createHostShareTaskExecutor|provider-share-executor-outbound|createHostShareExecutorOutbound/.test(
      fs.readFileSync(path.join(root, file), 'utf8')));
  // The dormant group handoff core only borrows the lease limits; it is as unregistered as the executor.
  assert.deepEqual(files.sort(), ['agent/wave4/providerGroup/shareHandoffCore.ts', 'agent/wave4/providerShareTaskExecutorCore.ts',
    'assembly/provider-share-executor-outbound.ts', 'assembly/provider-share-task-executor.ts']
    .map(file => path.normalize(file)));
  for (const file of files) assert.doesNotMatch(fs.readFileSync(path.join(root, file), 'utf8'),
    /setInterval|registerHost|hostIpcEntries|hostIpcDomains|REMOTE_AGENT_CHANNEL|device-link\.js'/);
  assert.doesNotThrow(() => createHostShareTaskExecutor({
    writable: () => { throw new Error('eager'); }, shareDirectory: () => { throw new Error('eager'); },
    link: () => { throw new Error('eager'); }, sameRegion: () => { throw new Error('eager'); },
  }));
});

test('a received share hands a task to the executor the owner picked and exposes the authorization', { timeout: 40_000 }, async t => {
  const { f, seen, executor } = await joint(t);
  if (!f.trusted) return t.skip('profile directory identity unavailable');
  assert.equal(executor.reachable(TARGET), true);
  await executor.handoff('s1', TARGET, () => {}, new AbortController().signal, TASK);
  assert.deepEqual(seen.allocations.map(a => [a.peer, a.request.op, a.request.agentKind, a.request.model]),
    [[OWNER, 'allocate', 'claude-code', 'model-a']]);
  assert.deepEqual(seen.opened, [EXEC]);
  const grant = executor.authorization('s1', TARGET.memberKey);
  assert.equal(grant?.executorPeer, EXEC);
  assert.equal(grant?.generation, GEN);
  await executor.release('s1', TARGET);
  assert.deepEqual(seen.releases, [{ peer: OWNER, generation: GEN }]);
  assert.equal(executor.authorization('s1', TARGET.memberKey), null);
});

test('each real share, account, hold and link change voids the authorization', { timeout: 120_000 }, async t => {
  const changes: Record<string, (j: Awaited<ReturnType<typeof joint>>) => Promise<void> | void> = {
    async 'the share leaves the received list'({ f }) {
      f.list.reply({ rows: [] });
      await f.received.guest.refresh('poll');
    },
    async 'the member changes'({ f }) {
      f.list.reply({ rows: [{ shareId: 'a', memberId: 'member-a-2' }] });
      await f.received.guest.refresh('poll');
    },
    async 'only the access epoch advances'({ f }) {
      const epoch = f.received.guest.accessEpoch('a');
      f.list.reply({ rows: [{ shareId: 'a', providerId: 'anthropic-relabelled' }] });
      await f.received.guest.refresh('poll');
      assert.notEqual(f.received.guest.accessEpoch('a'), epoch);
    },
    async 'a committed share setting close'({ f }) { await f.closeSetting(['share', 'a']); },
    'the profile hold generation changes'({ f }) { f.holdChanged(); },
    'the profile is held'({ f }) { f.hold(); },
    'the account changes'() { commitVolatileAppSession('cloud', 'synthetic-other-owner', true); },
    async 'the device link restarts'({ f }) {
      await f.stopLink();
      await f.relink();
    },
  };
  for (const [label, change] of Object.entries(changes)) {
    await t.test(label, async t => {
      const j = await joint(t);
      t.after(() => commitVolatileAppSession('cloud', owner, true));
      if (!j.f.trusted) return t.skip('profile directory identity unavailable');
      await j.executor.handoff('s1', TARGET, () => {}, new AbortController().signal, TASK);
      const grant = j.executor.authorization('s1', TARGET.memberKey)!;
      await change(j);
      assert.equal(j.executor.authorization('s1', TARGET.memberKey), null);
      assert.throws(() => grant.assertCurrent(), refused);
    });
  }
});

test('a hold that lands while the owner allocates writes nothing, not even the release, and leaves it to the owner lease', { timeout: 40_000 }, async t => {
  const { f, seen, executor } = await joint(t);
  if (!f.trusted) return t.skip('profile directory identity unavailable');
  seen.beforeReply = async () => { f.hold(); };
  await assert.rejects(executor.handoff('s1', TARGET, () => {}, new AbortController().signal, TASK), refused);
  assert.deepEqual(seen.opened, []);
  assert.deepEqual(seen.releases, []);
  assert.equal(executor.authorization('s1', TARGET.memberKey), null);
});

test('cross-region assembly refuses when crossRegion is missing, uses the cross-region link for all ops, and reacts to its peerClosed', { timeout: 40_000 }, async t => {
  const f = await shareDirectoryFixture(t, 'desktop', [['a', 'desk']]);
  f.list.reply({ rows: [{ shareId: 'a' }] });
  f.received.guest.start();
  await until(() => f.received.guest.state() === 'confirmed');
  f.release();
  if (!f.trusted) return t.skip('profile directory identity unavailable');

  const sameCalls: string[] = [];
  const crossCalls: string[] = [];
  let crossAvailable = false;
  let crossGen = 1;
  const crossClosed = new Set<(wirePeer: string | null) => void>();
  const sameLink: HostShareExecutorLink = {
    connectionStamp: () => null,
    connect: async () => { sameCalls.push('connect'); throw new Error('wrong region: same connect'); },
    send: async () => { sameCalls.push('send'); throw new Error('wrong region: same send'); },
    onPeerClosed: () => () => {},
  };
  const crossLink: HostShareExecutorLink = {
    connectionStamp: peer => (peer === OWNER || peer === EXEC ? `cross-${crossGen}` : null),
    async connect(target) {
      crossCalls.push(`connect:${target.role}:${target.wirePeer}`);
      return `cross-${crossGen}`;
    },
    async send(target, args, options) {
      const request = args[0] as { op: string };
      options.beforeDispatch();
      options.preSend();
      options.onRequestWritten();
      crossCalls.push(`send:${request.op}:${target.wirePeer}`);
      if (request.op === 'allocate') return { ok: true, result: { deviceId: 'exec-1', generation: GEN, leaseDurationMs: 30 * 60_000 } };
      if (request.op === 'direct-release') return { ok: true, result: {} };
      return { ok: true, result: CAPS };
    },
    onPeerClosed(listener) {
      crossClosed.add(listener);
      return () => { crossClosed.delete(listener); };
    },
  };
  const executor = createHostShareTaskExecutor({
    writable: () => !f.received.profileHold.held,
    shareDirectory: () => f.directory,
    link: () => sameLink,
    sameRegion: () => false,
    crossRegion: () => (crossAvailable ? crossLink : null),
  });
  t.after(() => executor.dispose());

  assert.equal(executor.reachable(TARGET), false);
  await assert.rejects(executor.handoff('s1', TARGET, () => {}, new AbortController().signal, TASK), refused);
  assert.deepEqual(sameCalls, []);
  assert.deepEqual(crossCalls, []);

  crossAvailable = true;
  let dropAfterOwnerConnect = true;
  const origConnect = crossLink.connect;
  crossLink.connect = async (target, signal) => {
    const stamp = await origConnect(target, signal);
    if (dropAfterOwnerConnect && target.role === 'owner') {
      dropAfterOwnerConnect = false;
      crossAvailable = false;
    }
    return stamp;
  };
  await assert.rejects(executor.handoff('s0', TARGET, () => {}, new AbortController().signal, TASK), refused);
  assert.deepEqual(sameCalls, []);
  crossLink.connect = origConnect;
  crossCalls.length = 0;

  crossAvailable = true;
  assert.equal(executor.reachable(TARGET), true);
  await executor.handoff('s1', TARGET, () => {}, new AbortController().signal, TASK);
  const grant = executor.authorization('s1', TARGET.memberKey)!;
  assert.equal(grant.executorPeer, EXEC);
  assert.deepEqual(sameCalls, []);
  assert.deepEqual(crossCalls, [
    `connect:owner:${OWNER}`,
    `send:allocate:${OWNER}`,
    `connect:executor:${EXEC}`,
    `send:caps:${EXEC}`,
  ]);
  const ended: string[] = [];
  executor.onEnded((_s, _m, reason) => ended.push(reason));
  crossGen += 1;
  for (const listener of [...crossClosed]) listener(EXEC);
  await until(() => ended.length === 1);
  assert.equal(executor.authorization('s1', TARGET.memberKey), null);
  assert.throws(() => grant.assertCurrent(), refused);
  assert.deepEqual(sameCalls, []);
});

test('cross-region renewal stops before executor connect on region flip and rejects commit on mid-connect hold', { timeout: 40_000 }, async t => {
  for (const mode of ['flip-during-allocate', 'hold-during-executor-connect'] as const) {
    await t.test(mode, async st => {
      const f = await shareDirectoryFixture(st, 'desktop', [['a', 'desk']]);
      f.list.reply({ rows: [{ shareId: 'a' }] });
      f.received.guest.start();
      await until(() => f.received.guest.state() === 'confirmed');
      f.release();
      if (!f.trusted) return st.skip('profile directory identity unavailable');

      let now = 2_000_000_000;
      let mono = 10_000;
      const timers = new Set<{ at: number; fire: () => void }>();
      let same = false;
      let allocCount = 0;
      let execConnects = 0;
      const crossLink: HostShareExecutorLink = {
        connectionStamp: peer => (peer === OWNER || peer === EXEC ? 'cross-1' : null),
        async connect(target) {
          if (target.role === 'executor') {
            execConnects += 1;
            if (mode === 'hold-during-executor-connect' && execConnects === 2) f.hold();
          }
          return 'cross-1';
        },
        async send(_target, args, options) {
          const request = args[0] as { op: string };
          options.beforeDispatch();
          options.preSend();
          options.onRequestWritten();
          if (request.op === 'allocate') {
            allocCount += 1;
            const generation = allocCount === 1 ? GEN : '00000002-0000-4000-8000-000000000000';
            if (mode === 'flip-during-allocate' && allocCount === 2) same = true;
            return { ok: true, result: { deviceId: 'exec-1', generation, leaseDurationMs: 30 * 60_000 } };
          }
          if (request.op === 'direct-release') return { ok: true, result: {} };
          return { ok: true, result: CAPS };
        },
        onPeerClosed: () => () => {},
      };
      const executor = createHostShareTaskExecutor({
        writable: () => !f.received.profileHold.held,
        shareDirectory: () => f.directory,
        link: () => null,
        sameRegion: () => same,
        crossRegion: () => crossLink,
        setTimer(delayMs, fire) {
          const timer = { at: mono + Math.max(0, delayMs), fire };
          timers.add(timer);
          return () => { timers.delete(timer); };
        },
        now: () => now,
        monotonic: () => mono,
      });
      st.after(() => executor.dispose());

      await executor.handoff('s1', TARGET, () => {}, new AbortController().signal, TASK);
      assert.equal(execConnects, 1);
      const ended: string[] = [];
      executor.onEnded((_s, _m, reason) => ended.push(reason));

      const targetAt = mono + 20 * 60_000;
      const due = [...timers].filter(timer => timer.at <= targetAt).sort((a, b) => a.at - b.at)[0]!;
      timers.delete(due);
      now += due.at - mono;
      mono = due.at;
      due.fire();
      await until(() => ended.length === 1);
      assert.equal(executor.authorization('s1', TARGET.memberKey), null);
      assert.equal(timers.size, 0);
      if (mode === 'flip-during-allocate') assert.equal(execConnects, 1);
    });
  }
});
