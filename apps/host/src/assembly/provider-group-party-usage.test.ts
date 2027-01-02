import '../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import {
  isProviderSharePeer, PROVIDER_GROUP_REMOTE_CHANNEL, providerShareGuestPeer, providerShareHostPeer,
} from '@cindy/device-link';
import {
  activeOwnerScopeKey, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending,
} from '../../../desktop/src/main/appSessionState.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createProviderGroupExternalLoad } from '../../../desktop/src/main/provider-group/externalLoad.js';
import type { ProviderGroupOwnerScope } from '../../../desktop/src/main/provider-group/runtimeCore.js';
import { createProviderPartyUsageStore, type ProviderPartyUsageStore } from '../../../desktop/src/main/usage/providerPartyUsageStore.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { ProviderGroupConfig } from '../../../desktop/src/shared/providerGroup.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createProviderGroupInbound } from '../agent/wave4/providerGroup/inboundCore.js';
import { createSharePartyUsage } from '../agent/wave4/providerSharePartyUsageCore.js';
import { createShareWriteAuthority, type ShareWriteLease } from '../agent/wave4/providerShareWriteAuthorityCore.js';
import { createHostPartyUsageGrant, hostPartyUsageAccount, inspectPartyUsageFile } from './provider-share-attribution.js';
import { createHostShareWriter } from './provider-share-writer.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const SELF = 'host-self';
const PEER = 'member-pc';
const MEMBER = 'device:member-pc:anthropic';
const LOCAL = { key: 'local', kind: 'local' as const, agentDeviceId: null, providerId: 'anthropic', limit: 4, weight: 1, paused: false };
const GROUP: ProviderGroupConfig = { strategy: 'expiring', autoSwitch: true, members: [LOCAL] };

const row = (tokens: number, memberKey = MEMBER) => ['2026-12-23', 'anthropic', memberKey, 'claude-code', 'm', 1, tokens, 0, 0, 0, 0, 1_766_000_000_000];
const usage = (seq: number, tokens: number) => ({ action: 'usage', seq, sinceDay: null, rows: [row(tokens), row(999, 'local')] });
const failed = (error: unknown) => error instanceof Error;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

function setup(t: TestContext, options: { withUsage?: boolean } = {}) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pg-party-usage-')));
  configureAppDataDir(dir);
  configureHostOwner({ userDataDir: dir, ownerId: 'owner-a' });
  t.after(() => { configureHostOwner({ userDataDir: dir, ownerId: null }); fs.rmSync(dir, { recursive: true, force: true }); });

  const state = {
    held: false, generation: 0, alive: true, linkVersion: 1, connected: true, writable: true,
    scopeCurrent: true, disconnected: new Set<string>(),
  };
  const lease: ShareWriteLease = { profile: dir, assertCurrent() {}, assertDeliveryCurrent() {} };
  const authoritySources = {
    lease: () => lease, leaseProfile: () => dir,
    ownerStamp: getActiveDataOwnerPushStamp,
    shareScope: () => (state.connected && !state.held ? `scope-${state.generation}` : null),
    holdGeneration: () => state.generation, policyGeneration: () => 0,
    isAuthenticated: () => true, isBoundaryPending: isAppSessionBoundaryPending, isProfileHeld: () => state.held,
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
  const hooks = { beforeFlush: null as null | (() => Promise<void>), beforeReplace: null as null | (() => void), flushes: 0, opened: 0 };
  const party = createSharePartyUsage({
    writer,
    account: grant.writes(writer),
    scope: () => {
      const now = hostPartyUsageAccount();
      return now ? { ...now, self: SELF } : null;
    },
    holdGeneration: () => state.generation,
    isProfileHeld: () => state.held,
    open(target, options) {
      hooks.opened++;
      const store = createProviderPartyUsageStore(target, { transactionCheck: () => { hooks.beforeReplace?.(); options.transactionCheck(); } });
      return {
        ...store,
        async flush() {
          hooks.flushes++;
          await hooks.beforeFlush?.();
          await store.flush();
        },
      } satisfies ProviderPartyUsageStore;
    },
    inspect: inspectPartyUsageFile,
  });

  let router = {};
  let externalLoad = createProviderGroupExternalLoad({ now: () => Date.now() });
  const lifetime = new AbortController();
  const inbound = createProviderGroupInbound({ readLocalReservePercent: () => 0, 
    lifetime: lifetime.signal,
    localDeviceId: () => SELF,
    sameAccount: peer => !isProviderSharePeer(peer),
    captureController: controller => {
      const linkVersion = state.linkVersion;
      return () => state.alive && state.linkVersion === linkVersion && !state.disconnected.has(controller);
    },
    readOwner: getActiveDataOwnerPushStamp,
    ownerKey: activeOwnerScopeKey,
    isBoundaryPending: isAppSessionBoundaryPending,
    isProfileHeld: () => state.held,
    holdGeneration: () => state.generation,
    assertWritable() {
      if (!state.writable) throw Object.assign(new Error('[PERMISSION_DENIED] the group writer moved'), { code: 'PERMISSION_DENIED' });
    },
    isRemoteAllowed: () => true,
    readGroup: id => (id === 'anthropic' ? GROUP : null),
    scope: () => ({ router, externalLoad, isCurrent: () => state.scopeCurrent }) as unknown as ProviderGroupOwnerScope,
    now: () => Date.now(),
    ...(options.withUsage === false ? {} : { acceptReportedUsage: (controller, report, admit) => party.acceptReport(controller, report, admit) }),
    sessionGroup: async () => ({}) as never,
    management: { read: async () => null, write: async () => null },
    bindFastPolicy: async () => {},
  });
  t.after(async () => {
    lifetime.abort();
    await inbound.close();
    await writer.close();
  });
  const send = (raw: unknown, controller = PEER) => runDeviceLinkInvokeContext(
    { channel: PROVIDER_GROUP_REMOTE_CHANNEL, controllerDeviceId: controller },
    () => inbound.handler.handle(controller, raw),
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
  const rotateScope = () => {
    router = {};
    externalLoad = createProviderGroupExternalLoad({ now: () => Date.now() });
  };
  const switchOwner = (ownerId: string) => {
    configureHostOwner({ userDataDir: dir, ownerId });
  };
  return { currentFile, state, party, hooks, send, disk, reported, parties, pause, rotateScope, switchOwner };
}

test('a same-account usage report is acknowledged only after it is on disk, and a repeat of a committed report is acknowledged without a second write', async t => {
  const f = setup(t);
  const gate = f.pause();
  let answered = false;
  const pending = f.send(usage(1, 40)).then(reply => { answered = true; return reply; });
  await gate.reached;
  for (let turn = 0; turn < 5; turn++) await tick();
  assert.equal(answered, false);
  assert.equal(f.disk(), null);
  gate.release();
  assert.deepEqual(await pending, {});
  assert.deepEqual(f.reported(), [[PEER, 40]]);
  assert.equal(f.hooks.flushes, 1);
  assert.deepEqual(await f.send(usage(1, 40)), {});
  assert.deepEqual(await f.send(usage(0, 7)), {});
  assert.equal(f.hooks.flushes, 1);
  assert.deepEqual(await f.send(usage(2, 55)), {});
  assert.deepEqual(f.reported(), [[PEER, 55]]);
  assert.equal(f.hooks.opened, 1);
  assert.equal(f.party.views.partyUsage(), f.party.views.partyUsage());
  assert.equal(f.hooks.opened, 1);
});

test('controller disconnect, link swap, hold, hold generation change, owner change or group writer loss inside the write leaves nothing on disk and no acknowledgement, and resending commits', async t => {
  const f = setup(t);
  let seq = 0;
  const cases: Array<[string, () => void, () => void]> = [
    ['controller disconnects before the file is replaced', () => { f.hooks.beforeReplace = () => { f.hooks.beforeReplace = null; f.state.alive = false; }; }, () => { f.state.alive = true; }],
    ['link is replaced during the write', () => { f.state.linkVersion++; }, () => {}],
    ['hold starts during the write', () => { f.state.held = true; f.state.generation++; }, () => { f.state.held = false; }],
    ['hold generation changes during the write', () => { f.state.generation++; }, () => {}],
    ['the account owner changes during the write', () => { f.switchOwner('owner-b'); }, () => {}],
    ['the group writer moves during the write', () => { f.state.writable = false; }, () => { f.state.writable = true; }],
  ];
  for (const [name, change, restore] of cases) {
    seq++;
    const beforeFile = f.currentFile();
    const before = f.disk(beforeFile);
    if (name.startsWith('controller')) {
      change();
      await assert.rejects(f.send(usage(seq, seq * 10)), failed, name);
    } else {
      const gate = f.pause();
      const pending = f.send(usage(seq, seq * 10));
      await gate.reached;
      change();
      gate.release();
      await assert.rejects(pending, failed, name);
    }
    const afterFile = f.currentFile();
    assert.equal(f.disk(beforeFile), before, name);
    if (afterFile !== beforeFile) {
      assert.equal(f.disk(afterFile), null, `${name}: pre-switch write must not land in new owner file`);
    }
    restore();
    assert.deepEqual(await f.send(usage(seq, seq * 10)), {}, name);
    assert.deepEqual(f.reported(afterFile), [[PEER, seq * 10]], name);
    if (afterFile !== beforeFile) {
      assert.equal(f.disk(beforeFile), before, `${name}: retry under new owner must leave prior owner file unchanged`);
    }
  }
});

test('a queued report still checks its original AsyncLocalStorage request context at commit even when released under another invoke context', async t => {
  const f = setup(t);
  const firstGate = f.pause();
  const first = f.send(usage(1, 30));
  await firstGate.reached;
  const second = f.send(usage(2, 45));
  await tick();
  runDeviceLinkInvokeContext(
    { channel: PROVIDER_GROUP_REMOTE_CHANNEL, controllerDeviceId: 'other-peer' },
    () => firstGate.release(),
  );
  assert.deepEqual(await Promise.all([first, second]), [{}, {}]);
  assert.deepEqual(f.reported(), [[PEER, 45]]);

  const revokeGate = f.pause();
  const revoked = f.send(usage(3, 60));
  await revokeGate.reached;
  const before = f.disk();
  f.state.alive = false;
  runDeviceLinkInvokeContext(
    { channel: PROVIDER_GROUP_REMOTE_CHANNEL, controllerDeviceId: 'other-peer' },
    () => revokeGate.release(),
  );
  await assert.rejects(revoked, failed);
  assert.equal(f.disk(), before);
  f.state.alive = true;
  assert.deepEqual(await f.send(usage(3, 60)), {});
  assert.deepEqual(f.reported(), [[PEER, 60]]);
});

test('after a desktop hold writes the party file, releasing hold reloads a fresh store instance and preserves desktop rows alongside new reports', async t => {
  const f = setup(t);
  assert.deepEqual(await f.send(usage(1, 25)), {});
  assert.equal(f.hooks.opened, 1);

  f.state.held = true;
  f.state.generation++;
  await assert.rejects(f.send(usage(2, 35)), failed);

  const desktopStore = createProviderPartyUsageStore(f.currentFile());
  desktopStore.record({ kind: 'local' }, {
    kind: 'claude-code',
    providerId: 'anthropic',
    memberKey: 'local',
    samples: [{ model: 'm', turns: 1, inputTokens: 88, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 }],
  });
  await desktopStore.flush();

  f.state.held = false;
  assert.deepEqual(await f.send(usage(2, 35)), {});
  assert.equal(f.hooks.opened, 2);
  assert.deepEqual(f.parties().sort(), [['local', null, 88], ['reported', PEER, 35]]);
});

test('a usage report in parts commits once the last part is on disk; a failed last part is not acknowledged and its retry commits all rows', async t => {
  const f = setup(t);
  const part = (offset: number, tokens: number) => ({ action: 'usage-part', seq: 3, sinceDay: null, total: 2, offset, rows: [row(tokens, offset ? 'device:member-pc:openai' : MEMBER)] });
  assert.deepEqual(await f.send(part(0, 11)), { seq: 3, received: 1, committed: false });
  assert.equal(f.disk(), null);
  f.hooks.beforeReplace = () => { f.hooks.beforeReplace = null; f.state.alive = false; };
  await assert.rejects(f.send(part(1, 22)));
  assert.equal(f.disk(), null);
  f.state.alive = true;
  assert.deepEqual(await f.send(part(1, 22)), { seq: 3, received: 2, committed: true });
  assert.deepEqual(f.reported().sort(), [[PEER, 11], [PEER, 22]]);
  assert.deepEqual(await f.send(part(1, 22)), { seq: 3, received: 2, committed: true });
  assert.equal(f.hooks.flushes, 2);
});

test('two copies of the same report racing write once and both are acknowledged', async t => {
  const f = setup(t);
  const gate = f.pause();
  const first = f.send(usage(4, 70));
  await gate.reached;
  const second = f.send(usage(4, 70));
  for (let turn = 0; turn < 5; turn++) await tick();
  gate.release();
  assert.deepEqual(await Promise.all([first, second]), [{}, {}]);
  assert.equal(f.hooks.flushes, 1);
  assert.deepEqual(f.reported(), [[PEER, 70]]);
});

test('with sharing disconnected, same-account reports and device usage commit via the account grant, relay waits for sharing, and share peers are refused on every path', async t => {
  const f = setup(t);
  const sample = (tokens: number) => ({
    kind: 'codex' as const,
    providerId: 'anthropic',
    memberKey: 'local',
    samples: [{ model: 'm', turns: 1, inputTokens: tokens, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 }],
  });
  const guestPeer = providerShareGuestPeer('s1', 'm1', 'guest-pc');
  const hostPeer = providerShareHostPeer('s1', 'owner-pc');
  for (const sharePeer of [guestPeer, hostPeer]) {
    await assert.rejects(f.send(usage(1, 99), sharePeer), failed, sharePeer);
    for (const via of ['device', 'relay'] as const) {
      assert.throws(() => f.party.captureDevice(sharePeer, via), { code: 'PERMISSION_DENIED' }, `${sharePeer}:${via}`);
    }
  }
  assert.equal(f.disk(), null);
  assert.equal(f.hooks.flushes, 0);

  f.state.connected = false;
  assert.deepEqual(await f.send(usage(1, 40)), {});
  await f.party.captureDevice('phone-1', 'device').record('phone-1', sample(3));
  const beforeRelay = f.disk();
  await assert.rejects(f.party.captureDevice('relay-1', 'relay').record('relay-1', sample(5)), failed);
  assert.equal(f.disk(), beforeRelay);

  f.state.connected = true;
  await f.party.captureDevice('relay-1', 'relay').record('relay-1', sample(5));
  assert.deepEqual(f.parties().sort(), [['device', 'phone-1', 3], ['relay', 'relay-1', 5], ['reported', PEER, 40]]);
});

test('a report without an admit check is refused before anything is written or acknowledged, and the same report through the inbound path commits', async t => {
  const f = setup(t);
  const report = { seq: 2, sinceDay: null, rows: [row(60)] as never };
  await assert.rejects(f.party.acceptReport(PEER, report, undefined as never), (error: unknown) => /PERMISSION_DENIED/.test(String((error as { code?: unknown }).code ?? error)));
  assert.equal(f.disk(), null);
  assert.equal(f.hooks.flushes, 0);
  assert.deepEqual(await f.send(usage(2, 60)), {});
  assert.deepEqual(f.reported(), [[PEER, 60]]);
  let checks = 0;
  assert.equal(await f.party.acceptReport(PEER, { seq: 3, sinceDay: null, rows: [row(61)] as never }, () => { checks++; }), true);
  assert.ok(checks >= 2, `admit ran ${checks} times`);
});

test('unwired usage writer fails closed for both full and multi-part reports without buffering or writing', async t => {
  const f = setup(t, { withUsage: false });
  await assert.rejects(f.send(usage(1, 20)), { code: 'UNSUPPORTED_CAPABILITY' });
  await assert.rejects(
    f.send({ action: 'usage-part', seq: 2, sinceDay: null, total: 2, offset: 0, rows: [row(15)] }),
    { code: 'UNSUPPORTED_CAPABILITY' },
  );
  f.state.held = true;
  await assert.rejects(f.send(usage(3, 25)), { code: 'PRECONDITION_FAILED' });
  assert.equal(f.disk(), null);
  assert.equal(f.hooks.flushes, 0);
});

test('stale or rotated ownerScope refuses usage reports at entry and mid-write instead of returning a fake ack', async t => {
  const f = setup(t);
  f.state.scopeCurrent = false;
  await assert.rejects(f.send(usage(1, 10)), { code: 'PRECONDITION_FAILED' });
  assert.equal(f.disk(), null);
  assert.equal(f.hooks.flushes, 0);

  f.state.scopeCurrent = true;
  const gate = f.pause();
  const pending = f.send(usage(1, 10));
  await gate.reached;
  f.rotateScope();
  gate.release();
  await assert.rejects(pending, { code: 'PRECONDITION_FAILED' });
  assert.equal(f.disk(), null);

  assert.deepEqual(await f.send(usage(1, 10)), {});
  assert.deepEqual(f.reported(), [[PEER, 10]]);
});

test('out-of-order reports never regress sequence numbers or overwrite newer committed rows, and a failed higher sequence still allows retry after a lower one', async t => {
  const f = setup(t);
  const gate = f.pause();
  const newer = f.send(usage(5, 50));
  await gate.reached;
  const older = f.send(usage(3, 30));
  for (let turn = 0; turn < 5; turn++) await tick();
  gate.release();
  assert.deepEqual(await Promise.all([newer, older]), [{}, {}]);
  assert.equal(f.hooks.flushes, 1);
  assert.deepEqual(f.reported(), [[PEER, 50]]);

  assert.deepEqual(await f.send(usage(4, 40)), {});
  assert.equal(f.hooks.flushes, 1);
  assert.deepEqual(f.reported(), [[PEER, 50]]);

  const failGate = f.pause();
  const failedHigh = f.send(usage(8, 80));
  await failGate.reached;
  f.hooks.beforeReplace = () => { f.hooks.beforeReplace = null; throw new Error('disk replace refused'); };
  const queuedLower = f.send(usage(7, 70));
  for (let turn = 0; turn < 5; turn++) await tick();
  failGate.release();
  await assert.rejects(failedHigh, failed);
  assert.deepEqual(await queuedLower, {});
  assert.deepEqual(f.reported(), [[PEER, 70]]);

  assert.deepEqual(await f.send(usage(8, 80)), {});
  assert.deepEqual(f.reported(), [[PEER, 80]]);
});

test('concurrent reports from different controllers stay isolated in the write queue without cross-request authorization bleed', async t => {
  const f = setup(t);
  const peerB = 'member-pc-b';
  const usageFor = (seq: number, tokens: number, memberKey: string) => ({ action: 'usage', seq, sinceDay: null, rows: [row(tokens, memberKey)] });

  const gate = f.pause();
  const fromA = f.send(usageFor(1, 31, MEMBER), PEER);
  await gate.reached;
  const fromB = f.send(usageFor(1, 42, 'device:member-pc-b:anthropic'), peerB);
  for (let turn = 0; turn < 5; turn++) await tick();
  f.state.disconnected.add(PEER);
  gate.release();

  await assert.rejects(fromA, { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(await fromB, {});
  assert.deepEqual(f.reported(), [[peerB, 42]]);

  f.state.disconnected.delete(PEER);
  assert.deepEqual(await f.send(usageFor(1, 31, MEMBER), PEER), {});
  assert.deepEqual(f.reported().sort(), [[PEER, 31], [peerB, 42]]);
});

test('no Host provider group production file writes the party usage store directly', () => {
  const root = path.join(here, '..');
  const writers = fs.readdirSync(root, { recursive: true }).map(String).filter(file =>
    /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support')
    && /provider-?group/i.test(file)
    && /currentProviderPartyUsageStore|replaceReported\(/.test(fs.readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(writers, []);
});
