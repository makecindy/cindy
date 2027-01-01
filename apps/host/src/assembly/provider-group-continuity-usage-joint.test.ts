import '../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  PROVIDER_GROUP_REMOTE_CHANNEL, providerShareGuestPeer, sharedTaskGuestPeer,
} from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createRemoteControlAccess } from '../../../desktop/src/main/device-link/remoteControlAccessCore.js';
import { createProviderGroupExternalLoad } from '../../../desktop/src/main/provider-group/externalLoad.js';
import type { ProviderGroupOwnerScope } from '../../../desktop/src/main/provider-group/runtimeCore.js';
import { createProviderPartyUsageStore, type ProviderPartyUsageStore } from '../../../desktop/src/main/usage/providerPartyUsageStore.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { ProviderGroupConfig } from '../../../desktop/src/shared/providerGroup.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createInputQueue } from '../agent/input-queue.mjs';
import type { ProviderGroupLinkedCommands } from '../agent/wave4/providerGroup/commandCore.js';
import { moveToMember } from '../agent/wave4/providerGroup/rebalanceMoveCore.js';
import { createSharePartyUsage } from '../agent/wave4/providerSharePartyUsageCore.js';
import { createShareWriteAuthority, type ShareWriteLease } from '../agent/wave4/providerShareWriteAuthorityCore.js';
import {
  createHostProviderGroupContinuity, createHostProviderGroupContinuityHoldHooks,
} from './provider-group-continuity-ports.js';
import {
  createHostProviderGroupRemote, createHostProviderGroupRemoteSource, type HostProviderGroupRemoteBundle,
} from './provider-group-remote.js';
import { createHostPartyUsageGrant, hostPartyUsageAccount, inspectPartyUsageFile } from './provider-share-attribution.js';
import { createHostShareWriter } from './provider-share-writer.js';

const SELF = 'host-self';
const PEER = 'member-pc';
const PEER_B = 'member-pc-b';
const EXECUTOR = 'executor-pc';
const MEMBER = 'device:member-pc:anthropic';
const MEMBER_B = 'device:member-pc-b:anthropic';
const DEVICE = { key: 'exec', kind: 'device' as const, agentDeviceId: EXECUTOR, providerId: 'anthropic', limit: 4, weight: 1, paused: false };
const LOCAL = { key: 'local', kind: 'local' as const, agentDeviceId: null, providerId: 'anthropic', limit: 4, weight: 1, paused: false };
const GROUP: ProviderGroupConfig = { strategy: 'expiring', autoSwitch: true, members: [DEVICE, LOCAL] };
const PICK = { action: 'pick', providerId: 'anthropic', agentKind: 'claude-code', model: 'claude-sonnet-4-5', sessionId: 's1', exclude: [] };
const PROVIDER = {
  id: 'anthropic', name: 'Anthropic', source: 'builtin', connected: true, suspended: false,
  models: [{ id: 'claude-sonnet-4-5', name: 'Sonnet', agentKinds: ['claude-code'] }],
} as unknown as ProviderView;

const row = (tokens: number, memberKey = MEMBER) => ['2026-12-25', 'anthropic', memberKey, 'claude-code', 'm', 1, tokens, 0, 0, 0, 0, 1_766_000_000_000];
const usage = (seq: number, tokens: number, memberKey = MEMBER) => ({ action: 'usage', seq, sinceDay: null, rows: [row(tokens, memberKey), row(999, 'local')] });
const failed = (error: unknown) => error instanceof Error;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

function setup(t: TestContext, options: { withUsage?: boolean; withContinuity?: boolean; realQueue?: boolean } = {}) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pg-cu-joint-')));
  configureAppDataDir(dir);
  configureHostOwner({ userDataDir: dir, ownerId: 'owner-a' });
  t.after(() => { configureHostOwner({ userDataDir: dir, ownerId: null }); fs.rmSync(dir, { recursive: true, force: true }); });

  const state = {
    held: false, generation: 0, alive: true, connected: true, writable: true,
    scopeCurrent: true, disconnected: new Set<string>(),
  };
  const holdHooks = createHostProviderGroupContinuityHoldHooks();
  const queue = options.realQueue
    ? createInputQueue({ getMaker: () => null, hub: { publish() {} }, beforeProfileHold: holdHooks.beforeProfileHold })
    : null;
  const isHeld = () => (queue ? queue.isHeldForDesktop() : state.held);
  const holdGen = () => (queue ? queue.profileHoldGeneration() : state.generation);

  const lease: ShareWriteLease = { profile: dir, assertCurrent() {}, assertDeliveryCurrent() {} };
  const authoritySources = {
    lease: () => lease, leaseProfile: () => dir,
    ownerStamp: getActiveDataOwnerPushStamp,
    shareScope: () => (state.connected && !isHeld() ? `scope-${holdGen()}` : null),
    holdGeneration: holdGen, policyGeneration: () => 0,
    isAuthenticated: () => true, isBoundaryPending: isAppSessionBoundaryPending, isProfileHeld: isHeld,
    deliveryScope: () => {
      const now = hostPartyUsageAccount();
      return now ? `${now.key}:0` : null;
    },
  };
  const currentFile = () => {
    const now = hostPartyUsageAccount();
    assert.ok(now, 'active party usage account must exist');
    return now.file;
  };
  const grant = createHostPartyUsageGrant({
    share: createShareWriteAuthority(authoritySources),
    sources: authoritySources,
    authority: createShareWriteAuthority,
    account: hostPartyUsageAccount,
  });
  const admission = { profile: dir, assertCurrent() {} };
  const writer = createHostShareWriter({ authority: grant.authority, admission: () => admission, userDataDir: dir });
  const hooks = {
    beforeFlush: null as null | (() => Promise<void>),
    afterFlush: null as null | (() => Promise<void> | void),
    beforeReplace: null as null | (() => void),
    onConditionalWrite: null as null | (() => Promise<void> | void),
    onRebalance: null as null | (() => Promise<void> | void),
    onBind: null as null | (() => Promise<void> | void),
    afterAccept: null as null | ((applied: boolean) => void),
    flushes: 0,
    opened: 0,
    acceptCalls: 0,
  };
  const party = createSharePartyUsage({
    writer,
    account: grant.writes(writer),
    scope: () => {
      const now = hostPartyUsageAccount();
      return now ? { ...now, self: SELF } : null;
    },
    holdGeneration: holdGen,
    isProfileHeld: isHeld,
    open(target, openOptions) {
      hooks.opened++;
      const store = createProviderPartyUsageStore(target, {
        transactionCheck: () => { hooks.beforeReplace?.(); openOptions.transactionCheck(); },
      });
      return {
        ...store,
        async flush() {
          hooks.flushes++;
          await hooks.beforeFlush?.();
          await store.flush();
          await hooks.afterFlush?.();
        },
      } satisfies ProviderPartyUsageStore;
    },
    inspect: inspectPartyUsageFile,
  });

  const sentContinuity: Array<{ action: string; held: boolean }> = [];
  let continuity: ReturnType<typeof createHostProviderGroupContinuity> | null = null;
  if (options.withContinuity) {
    const settings = {
      remoteControlEnabled: true, remoteControlRevocationVersion: 0,
      revokedControllers: [] as string[], controllerRevocationVersions: {} as Record<string, number>,
    };
    const access = createRemoteControlAccess({ readDeviceLinkSettings: () => settings as never });
    access.syncRemoteControlAccessGeneration();
    const deviceLink = {
      getSelfDeviceId: () => SELF,
      getRemoteLinkCloseEpoch: () => 1,
      remoteControlAccess: Object.freeze({
        generation: access.remoteControlAccessGeneration,
        deviceGeneration: access.deviceAccessGeneration,
        isControllerAllowed: access.isControllerAccessAllowed,
        onChanged: access.onRemoteControlAccessChanged,
      }),
      async invokeRemoteWorker(_peer: string, _channel: string, args: unknown[], preSend?: () => void) {
        preSend?.();
        const body = (args[0] ?? {}) as { op?: string; action?: string; grant?: { id: string; remainingMs: number } };
        sentContinuity.push({ action: body.op ?? body.action ?? 'unknown', held: isHeld() });
        if (body.op === 'caps') {
          return {
            ok: true,
            result: {
              version: 1, agents: [{ kind: 'claude-code', available: true }], maxRuns: 1,
              uploadChunkBytes: 1024, maxPayloadBytes: 2048, groupContinuity: true,
            },
          };
        }
        if (body.action === 'continuity-prepare') {
          return { ok: true, result: { id: body.grant?.id ?? 'g-1', remainingMs: body.grant?.remainingMs ?? 60_000 } };
        }
        return { ok: true, result: { ok: true } };
      },
    };
    const providerAccess = {
      remoteProviderAccessEpoch: () => '1',
      isRemoteProviderInvocationAllowed: () => true,
      onRemoteProviderAccessChanged: () => () => {},
    };
    continuity = createHostProviderGroupContinuity({
      deviceLink: () => deviceLink,
      remoteProviderAccess: () => providerAccess,
      isProfileHeld: isHeld,
      holdGeneration: holdGen,
      storage: {
        groups: {
          readProviderGroup: id => (id === 'anthropic' ? GROUP : null),
          onProviderGroupChanged: () => () => {},
        },
        withWriter: task => task(),
      },
      listProviders: async () => [PROVIDER],
      readRunningTurns: () => new Map([['anthropic', 1]]),
      holdHooks,
      onOwnerChanging: () => () => {},
      catalog: () => ({ providers: [{ id: 'anthropic', auth: { method: 'api-key' } }] as never }),
      fastPolicy: { received: () => null, receive: async () => ({}), suppress() {} },
      newId: (() => { let n = 0; return () => `grant-${++n}`; })(),
      wall: () => 1_000_000,
      mono: () => 5_000,
      wait: () => ({ done: new Promise<void>(() => {}), cancel() {} }),
    });
    continuity.attach();
  }

  const makeRouter = () => ({
    async pick(input: { onPicked?: (key: string) => void }) {
      input.onPicked?.('exec');
      return { kind: 'member', member: DEVICE, label: 'Executor' };
    },
  });
  let router = makeRouter();
  let externalLoad = createProviderGroupExternalLoad({ now: () => Date.now() });
  const inboundCommands: ProviderGroupLinkedCommands = {
    async read() { return { providerId: 'anthropic', config: GROUP, members: [] }; },
    async conditionalWrite(link) {
      link.assertBeforeCommit();
      await hooks.onConditionalWrite?.();
      return { providerId: 'anthropic', config: { ...GROUP, autoSwitch: false }, members: [] };
    },
    async rebalance(link) {
      link.assertBeforeCommit();
      await hooks.onRebalance?.();
      return { ok: true };
    },
    async bindFastPolicy(link) {
      link.assertBeforeCommit();
      await hooks.onBind?.();
    },
  };
  const makeBundle = (freshLoad = false): HostProviderGroupRemoteBundle => {
    const bundleLoad = freshLoad ? createProviderGroupExternalLoad({ now: () => Date.now() }) : externalLoad;
    return {
      command: { inbound: inboundCommands },
      runtime: {
        ownerScope: () => ({ router, externalLoad: bundleLoad, isCurrent: () => state.scopeCurrent }) as unknown as ProviderGroupOwnerScope,
        captureRemoteAccess: controller => () => state.alive && !state.disconnected.has(controller),
      },
      policy: {
        check() {
          if (!state.writable) throw Object.assign(new Error('[PERMISSION_DENIED] the group writer moved'), { code: 'PERMISSION_DENIED' });
        },
      },
    };
  };
  let currentBundle: HostProviderGroupRemoteBundle | null = makeBundle();
  const remote = createHostProviderGroupRemote();
  const makeSource = () => createHostProviderGroupRemoteSource({ readLocalReservePercent: () => 0, 
    bundle: () => currentBundle,
    localDeviceId: () => SELF,
    isProfileHeld: isHeld,
    holdGeneration: holdGen,
    isRemoteAllowed: () => true,
    readGroup: id => (id === 'anthropic' ? GROUP : null),
    ...(options.withUsage === false ? {} : {
      acceptReportedUsage: async (controller, report, admit) => {
        hooks.acceptCalls++;
        const applied = await party.acceptReport(controller, report, admit);
        hooks.afterAccept?.(applied);
        return applied;
      },
    }),
    ...(continuity ? {
      continuity: {
        ...(continuity.prepareContinuity ? { prepareContinuity: continuity.prepareContinuity } : {}),
        ...(continuity.continuity ? { continuity: continuity.continuity } : {}),
        runningTurns: continuity.runningTurns,
      },
    } : {}),
  });
  let detach = remote.attach(makeSource());
  t.after(async () => {
    continuity?.close();
    await detach();
    await writer.close();
    if (queue) await queue.dispose();
  });

  const send = (raw: unknown, controller = PEER) => runDeviceLinkInvokeContext(
    { channel: PROVIDER_GROUP_REMOTE_CHANNEL, controllerDeviceId: controller },
    () => remote.handler.handle(controller, raw),
  );
  const disk = (target = currentFile()) => fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null;
  const parties = (target = currentFile()) => fs.existsSync(target)
    ? (JSON.parse(fs.readFileSync(target, 'utf8')) as { rows: Array<{ party: string; deviceId: string | null; inputTokens: number }> }).rows
      .map(entry => [entry.party, entry.deviceId, entry.inputTokens])
    : [];
  const reported = (target = currentFile()) => fs.existsSync(target)
    ? (JSON.parse(fs.readFileSync(target, 'utf8')) as { rows: Array<{ party: string; deviceId: string | null; inputTokens: number }> }).rows
      .filter(entry => entry.party === 'reported').map(entry => [entry.deviceId, entry.inputTokens])
    : [];
  const pause = () => {
    const gate = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    hooks.beforeFlush = async () => { hooks.beforeFlush = null; reached.resolve(); await gate.promise; };
    return { reached: reached.promise, release: gate.resolve };
  };
  const replaceBundle = (freshLoad = false) => { currentBundle = makeBundle(freshLoad); };
  const rotateScope = () => {
    router = makeRouter();
    externalLoad = createProviderGroupExternalLoad({ now: () => Date.now() });
  };
  const reattach = () => { detach = remote.attach(makeSource()); };
  const switchOwner = (ownerId: string) => {
    configureHostOwner({ userDataDir: dir, ownerId });
  };
  return {
    dir, currentFile, state, party, hooks, queue, sentContinuity, detach: () => detach(), reattach,
    send, disk, reported, parties, pause, replaceBundle, rotateScope, switchOwner,
  };
}

test('pre-commit and post-commit hold with real X3 beforeProfileHold: pre-commit refuses without swallowing seq; post-commit preserves receipt, revokes grants, blocks writes under hold, and avoids duplicates after release', async t => {
  const f = setup(t, { withContinuity: true, realQueue: true });
  const picked1 = await f.send(PICK) as { kind: string; continuity?: { id: string } };
  assert.equal(picked1.continuity?.id, 'grant-1');

  const preGate = f.pause();
  const preHeld = f.send(usage(1, 20));
  await preGate.reached;
  f.queue!.holdForDesktop('pre-commit hold');
  preGate.release();
  await assert.rejects(preHeld, { code: 'PRECONDITION_FAILED' });
  assert.equal(f.disk(), null);
  const revokes1 = f.sentContinuity.filter(row => row.action === 'continuity-revoke');
  assert.equal(revokes1.length, 1);
  assert.equal(revokes1[0]!.held, false);

  const acceptBeforeHold = f.hooks.acceptCalls;
  await assert.rejects(f.send(usage(1, 20)), { code: 'PRECONDITION_FAILED' });
  assert.equal(f.hooks.acceptCalls, acceptBeforeHold);

  assert.equal(await f.queue!.releaseDesktopHold(), true);
  assert.deepEqual(await f.send(usage(1, 20)), {});
  assert.deepEqual(f.reported(), [[PEER, 20]]);

  const picked2 = await f.send(PICK) as { kind: string; continuity?: { id: string } };
  assert.equal(picked2.continuity?.id, 'grant-2');

  f.hooks.afterFlush = () => {
    f.hooks.afterFlush = null;
    f.queue!.holdForDesktop('post-commit hold');
  };
  assert.deepEqual(await f.send(usage(2, 35)), {});
  assert.equal(f.queue!.isHeldForDesktop(), true);
  assert.deepEqual(f.reported(), [[PEER, 35]]);
  const revokes2 = f.sentContinuity.filter(row => row.action === 'continuity-revoke');
  assert.equal(revokes2.length, 2);
  assert.equal(revokes2[1]!.held, false);

  const flushesUnderHold = f.hooks.flushes;
  const acceptUnderHold = f.hooks.acceptCalls;
  await assert.rejects(f.send(usage(3, 50)), { code: 'PRECONDITION_FAILED' });
  assert.equal(f.hooks.flushes, flushesUnderHold);
  assert.equal(f.hooks.acceptCalls, acceptUnderHold);

  const desktopStore = createProviderPartyUsageStore(f.currentFile());
  desktopStore.record({ kind: 'local' }, {
    kind: 'claude-code',
    providerId: 'anthropic',
    memberKey: 'local',
    samples: [{ model: 'm', turns: 1, inputTokens: 88, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 }],
  });
  await desktopStore.flush();

  assert.equal(await f.queue!.releaseDesktopHold(), true);
  const flushesBeforeDup = f.hooks.flushes;
  assert.deepEqual(await f.send(usage(2, 35)), {});
  assert.equal(f.hooks.flushes, flushesBeforeDup);

  assert.deepEqual(await f.send(usage(3, 50)), {});
  assert.deepEqual(f.parties().sort(), [['local', null, 88], ['reported', PEER, 50]]);
});

test('pre-commit and post-commit disconnect and owner switch: pre-commit leaves seq unswallowed; post-commit refuses delivery without duplicating usage on retry, and revoked authority initiates no writes', async t => {
  const f = setup(t);

  const discGate = f.pause();
  const preDisc = f.send(usage(1, 15));
  await discGate.reached;
  f.state.alive = false;
  discGate.release();
  await assert.rejects(preDisc, { code: 'PRECONDITION_FAILED' });
  assert.equal(f.disk(), null);

  const acceptWhileOff = f.hooks.acceptCalls;
  await assert.rejects(f.send(usage(1, 15)), { code: 'PRECONDITION_FAILED' });
  assert.equal(f.hooks.acceptCalls, acceptWhileOff);

  f.state.alive = true;
  assert.deepEqual(await f.send(usage(1, 15)), {});
  assert.deepEqual(f.reported(), [[PEER, 15]]);

  f.hooks.afterFlush = () => {
    f.hooks.afterFlush = null;
    f.state.alive = false;
  };
  await assert.rejects(f.send(usage(2, 25)), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(f.reported(), [[PEER, 25]]);

  f.state.alive = true;
  const flushesAfterCommit = f.hooks.flushes;
  assert.deepEqual(await f.send(usage(2, 25)), {});
  assert.equal(f.hooks.flushes, flushesAfterCommit);
  assert.deepEqual(f.reported(), [[PEER, 25]]);

  f.replaceBundle(true);
  assert.deepEqual(await f.send(usage(2, 25)), {});
  assert.deepEqual(f.reported(), [[PEER, 25]]);

  const fileA = f.currentFile();
  const rawABeforeSwitch = f.disk(fileA);
  assert.ok(rawABeforeSwitch !== null);

  const ownerGate = f.pause();
  const preOwner = f.send(usage(3, 35));
  await ownerGate.reached;
  f.switchOwner('owner-b');
  const fileB = f.currentFile();
  assert.notEqual(fileB, fileA);
  ownerGate.release();
  await assert.rejects(preOwner, { code: 'PRECONDITION_FAILED' });
  assert.equal(f.disk(fileA), rawABeforeSwitch);
  assert.deepEqual(f.reported(fileA), [[PEER, 25]]);
  assert.equal(f.disk(fileB), null);

  assert.deepEqual(await f.send(usage(3, 35)), {});
  assert.equal(f.disk(fileA), rawABeforeSwitch);
  assert.deepEqual(f.reported(fileA), [[PEER, 25]]);
  assert.deepEqual(f.reported(fileB), [[PEER, 35]]);

  f.hooks.afterFlush = () => {
    f.hooks.afterFlush = null;
    f.switchOwner('owner-c');
  };
  await assert.rejects(f.send(usage(4, 45)), { code: 'PRECONDITION_FAILED' });
  const fileC = f.currentFile();
  assert.notEqual(fileC, fileB);
  assert.notEqual(fileC, fileA);
  assert.equal(f.disk(fileA), rawABeforeSwitch);
  assert.deepEqual(f.reported(fileB), [[PEER, 45]]);
  assert.equal(f.disk(fileC), null);

  f.state.writable = false;
  const acceptWhileRevoked = f.hooks.acceptCalls;
  const flushesWhileRevoked = f.hooks.flushes;
  await assert.rejects(f.send(usage(5, 55)), { code: 'PERMISSION_DENIED' });
  assert.equal(f.hooks.acceptCalls, acceptWhileRevoked);
  assert.equal(f.hooks.flushes, flushesWhileRevoked);
  assert.equal(f.disk(fileA), rawABeforeSwitch);
  assert.equal(f.disk(fileC), null);
});

test('D7 committed-receipt semantics stay intact alongside Package B usage: committed conditionalWrite, rebalance, usage and usage-part survive post-commit bundle swap or detach while pre-commit and non-final chunks refuse', async t => {
  const f = setup(t);
  const save = { action: 'manage-group', command: { action: 'save-if-current', providerId: 'anthropic', expectedConfig: GROUP, config: { ...GROUP, autoSwitch: false } } };
  const pref = { action: 'rebalance-preference', sessionId: 's1', enabled: false };

  f.hooks.onConditionalWrite = () => {
    f.hooks.onConditionalWrite = null;
    f.replaceBundle();
  };
  const saved = await f.send(save) as { result: { config: ProviderGroupConfig } };
  assert.equal(saved.result.config.autoSwitch, false);

  f.hooks.onRebalance = () => {
    f.hooks.onRebalance = null;
    f.state.held = true;
    f.state.generation++;
  };
  assert.deepEqual(await f.send(pref), { ok: true });
  f.state.held = false;

  f.hooks.afterFlush = () => {
    f.hooks.afterFlush = null;
    f.replaceBundle();
  };
  assert.deepEqual(await f.send(usage(1, 18)), {});
  assert.deepEqual(f.reported(), [[PEER, 18]]);

  const part = (offset: number, tokens: number) => ({
    action: 'usage-part', seq: 2, sinceDay: null, total: 2, offset,
    rows: [row(tokens, offset ? 'device:member-pc:openai' : MEMBER)],
  });
  assert.deepEqual(await f.send(part(0, 11)), { seq: 2, received: 1, committed: false });
  let detached: Promise<void> | null = null;
  f.hooks.afterFlush = () => {
    f.hooks.afterFlush = null;
    detached = f.detach();
  };
  assert.deepEqual(await f.send(part(1, 22)), { seq: 2, received: 2, committed: true });
  assert.ok(detached);
  await detached;
  assert.deepEqual(f.reported().sort(), [[PEER, 11], [PEER, 22]]);

  f.reattach();
  const preSwapGate = f.pause();
  const preSwap = f.send(usage(3, 33));
  await preSwapGate.reached;
  f.replaceBundle();
  preSwapGate.release();
  await assert.rejects(preSwap, { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(f.reported().sort(), [[PEER, 11], [PEER, 22]]);
  assert.deepEqual(await f.send(usage(3, 33)), {});
  assert.deepEqual(f.reported(), [[PEER, 33]]);
});

test('unwired source, share peers, out-of-order reports, multi-controller isolation and D4 post-write move rollback all hold together in the assembled stack', async t => {
  const unwired = setup(t, { withUsage: false });
  await assert.rejects(unwired.send(usage(1, 10)), { code: 'UNSUPPORTED_CAPABILITY' });
  await assert.rejects(
    unwired.send({ action: 'usage-part', seq: 2, sinceDay: null, total: 2, offset: 0, rows: [row(10)] }),
    { code: 'UNSUPPORTED_CAPABILITY' },
  );
  assert.equal(unwired.disk(), null);

  const f = setup(t);
  for (const peer of [providerShareGuestPeer('s1', 'm1', 'guest-pc'), sharedTaskGuestPeer('t1', 'm1', 'guest-pc')]) {
    await assert.rejects(f.send(usage(1, 99), peer), { code: 'PERMISSION_DENIED' }, peer);
  }
  assert.equal(f.hooks.acceptCalls, 0);

  const orderGate = f.pause();
  const seq5 = f.send(usage(5, 50));
  await orderGate.reached;
  const seq3 = f.send(usage(3, 30));
  const peerB = f.send(usage(1, 42, MEMBER_B), PEER_B);
  for (let turn = 0; turn < 5; turn++) await tick();
  orderGate.release();
  assert.deepEqual(await Promise.all([seq5, seq3, peerB]), [{}, {}, {}]);
  assert.equal(f.hooks.flushes, 2);
  assert.deepEqual(f.reported().sort(), [[PEER, 50], [PEER_B, 42]]);

  type MoveBinding = ReturnType<Parameters<typeof moveToMember>[0]['readBinding']>;
  let binding: MoveBinding = { providerId: 'anthropic', memberKey: 'm-a', at: 100 };
  let authorized = true;
  let relocateCalls = 0;
  const outcome = await moveToMember({
    check() {
      if (!authorized) throw Object.assign(new Error('[PRECONDITION_FAILED] authority lost'), { code: 'PRECONDITION_FAILED' });
    },
    readBinding: () => binding,
    async writeBinding(next, check, expected, at = Date.now()) {
      assert.deepEqual(binding, expected);
      const stored: MoveBinding = next
        ? { providerId: next.providerId, memberKey: next.memberKey, ...(next.groupDeviceId ? { groupDeviceId: next.groupDeviceId } : {}), at }
        : null;
      if (stored && stored.memberKey === 'm-b') {
        check();
        binding = stored;
        authorized = false;
        return;
      }
      binding = stored;
    },
    readRow: async () => ({ providerId: 'anthropic', kind: 'claude-code' } as never),
    async relocate() { relocateCalls++; },
  }, {
    providerId: 'anthropic',
    from: 'm-a',
    to: { key: 'm-b', agentDeviceId: null, providerId: 'anthropic' },
    row: { providerId: 'anthropic', kind: 'claude-code' } as never,
    locate: async () => 'm-a',
    restorable: () => true,
  });
  assert.equal(outcome.moved, false);
  assert.equal(outcome.current, false);
  assert.equal(relocateCalls, 0);
  assert.equal(binding?.memberKey, 'm-a');
});

test('joint remote source separates committed usage receipts from pick validity across bundle swap, hold, abort and no-op duplicate usage', async t => {
  const f = setup(t, { withContinuity: true });
  for (const invalidate of [
    () => { f.replaceBundle(); },
    () => { f.state.held = true; },
    () => { f.state.generation += 1; },
  ]) {
    f.state.held = false;
    let bound = 0;
    f.hooks.onBind = () => {
      bound += 1;
      invalidate();
    };
    await assert.rejects(f.send(PICK), { code: 'PRECONDITION_FAILED' });
    assert.equal(bound, 1);
  }

  f.state.held = false;
  let detached: Promise<void> | undefined;
  f.hooks.onBind = () => {
    detached = f.detach();
  };
  await assert.rejects(f.send(PICK), { code: 'PRECONDITION_FAILED' });
  await detached;

  f.reattach();
  f.hooks.onBind = null;
  const freshPick = await f.send(PICK) as { kind: string; member?: { key: string }; continuity?: { id: string } };
  assert.equal(freshPick.kind, 'member');
  assert.equal(freshPick.member?.key, DEVICE.key);
  assert.ok(freshPick.continuity?.id);

  assert.deepEqual(await f.send(usage(10, 88)), {});
  f.replaceBundle(true);
  f.hooks.afterAccept = applied => {
    assert.equal(applied, false);
    f.state.held = true;
  };
  await assert.rejects(f.send(usage(10, 88)), { code: 'PRECONDITION_FAILED' }, 'duplicate no-op usage does not bypass post-call hold');
});
