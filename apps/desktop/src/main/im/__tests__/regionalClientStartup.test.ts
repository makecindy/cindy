import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { RegionalLink } from '../../host-ipc-proxy.js';
import { createRegionalClientGate, type RegionalClientPorts } from '../regionalClientHandoff.js';
import { createRegionalClientKeeper } from '../regionalClientKeeperCore.js';
import { createDesktopRegionalClientCoordinator } from '../regionalClientProduction.js';
import { regionalDesktopId } from '../regionalControlProtocolCore.js';
import { createRegionalOwnership } from '../regionalOwnershipCore.js';
import { heldRegionalLocks } from './regionalLockProbe.js';

const tempDirs: string[] = [];

const teardowns: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const stop of teardowns.splice(0).reverse()) await stop();
  const dirs = tempDirs.splice(0);
  expect(heldRegionalLocks(dirs), 'regional lock still held at teardown').toEqual([]);
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

function makeProfile(): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'regional-client-startup-')));
  tempDirs.push(dir);
  return dir;
}

function setup() {
  const profile = makeProfile();
  const { publicKey } = generateKeyPairSync('ed25519');
  const owner = { dataOwnerId: 'owner-startup', ownerGeneration: 1, canEnterApp: true };
  const hostInstance = 'host-startup';
  const stream = { id: 'stream-startup', instance: hostInstance, signal: new AbortController().signal };
  const docAbort = new AbortController();
  const frame = { isDestroyed: () => docAbort.signal.aborted, detached: false, send() {} };
  const sender = { isDestroyed: () => docAbort.signal.aborted, mainFrame: frame };
  const document = { id: 'doc-startup', signal: docAbort.signal };
  const guard = { assertCurrent() {}, assertDeliveryCurrent() {} };
  const hostOwnership = createRegionalOwnership('host', {
    dataOwnerId: owner.dataOwnerId,
    ownerGeneration: owner.ownerGeneration,
    realm: 'cn',
    profile,
    instance: hostInstance,
  }, guard, { preflight() {}, assertDrained() {}, assertActive() {}, assertRecovery() {} });
  const hostControl = {
    ...guard,
    assertConnectionCurrent() {},
    peerInstance: regionalDesktopId(hostInstance, publicKey),
    connectionId: 'conn-startup',
  };

  const state = {
    hostReady: true,
    refuseTakes: 0,
    desktopLive: 0,
    hostLive: 0,
    overlaps: 0,
    neitherAfterServed: 0,
    served: false,
    desktopStarts: 0,
    hostTakes: 0,
    windowCalls: 0,
  };
  const observe = () => {
    if (state.desktopLive > 0 && state.hostLive > 0) state.overlaps += 1;
  };

  const link: RegionalLink = {
    control: {
      assertCurrent() { if (docAbort.signal.aborted) throw new Error('[PERMISSION_DENIED] Regional IM document unavailable'); },
      assertDeliveryCurrent() {},
      assertConnectionCurrent() {},
      peerInstance: hostInstance,
      connectionId: 'conn-startup',
    },
    async request(_identity, operation, operationId, epoch) {
      if (!state.hostReady) throw new Error('[PRECONDITION_FAILED] Regional IM not active');
      if (operation === 'query' || operation === 'drained') return hostOwnership.query(hostControl, operationId);
      if (operation === 'take') {
        if (state.refuseTakes > 0) {
          state.refuseTakes -= 1;
          throw new Error('[PRECONDITION_FAILED] Regional IM Host or caller retired');
        }
        const taken = await hostOwnership.take(hostControl, operationId, epoch);
        if (taken.lease) {
          state.hostTakes += 1;
          state.hostLive = 1;
          observe();
          taken.lease.signal.addEventListener('abort', () => { state.hostLive = 0; }, { once: true });
        }
        return taken.receipt;
      }
      if (operation === 'active') return hostOwnership.active(hostControl, operationId, epoch);
      if (operation === 'abort') return hostOwnership.abort(hostControl, operationId, epoch);
      throw new Error(`unexpected ${operation}`);
    },
    async handover(identity, gate, operationId, epoch) {
      await link.request(identity, 'query', operationId, epoch + 1, true);
      return gate.handover(operationId, epoch);
    },
  };

  const gate = createRegionalClientGate();
  const enableHandoff = (ports: Pick<RegionalClientPorts, 'identity' | 'lifetime' | 'control' | 'proxy'>) => {
    const full: RegionalClientPorts = {
      ...ports,
      personal: (['dingtalk', 'wecom', 'wechat'] as const).map(platform => ({
        platform,
        identity: () => `${platform}-startup`,
        async start() {
          state.desktopStarts += 1;
          state.desktopLive += 1;
          observe();
        },
        async close() {
          state.desktopLive = Math.max(0, state.desktopLive - 1);
        },
      })),
      imStarted: () => true,
      serialize: op => op(),
      quiesce: async () => {},
    };
    if (gate.enabled()) gate.rebind(full);
    else gate.enable(full);
  };

  const coordinator = createDesktopRegionalClientCoordinator({
    gate,
    profileDir: () => profile,
    publicKey,
    readOwner: () => owner,
    readRealm: () => 'cn',
    isOwnerBoundaryPending: () => false,
    currentStream: () => stream,
    captureDocument: () => document,
    openWindow: async () => link,
    isTrusted: () => !docAbort.signal.aborted,
    frameOf: () => frame,
    wechatAuthorization: {
      invokeAuthorize: async (_e, _d, invoke) => invoke(),
      invokeCancel: async (_e, _d, invoke) => invoke(),
    },
    invokeHost: async channel => {
      state.windowCalls += 1;
      return { ok: true, channel };
    },
    receiveRegionalPush: () => true,
    enableHandoff,
    startLocal: async () => { await gate.startLocal(); },
  });

  const timers: Array<{ run: () => void; delayMs: number; cancelled: boolean }> = [];
  let ready = false;
  const keeper = createRegionalClientKeeper({
    ready: () => ready,
    driver: () => (docAbort.signal.aborted ? null : { sender, document }),
    isHostServing: () => coordinator.isHostServing(),
    ensureServed: driver => coordinator.ensureServed(driver.sender, driver.document),
    schedule(run, delayMs) {
      const timer = { run, delayMs, cancelled: false };
      timers.push(timer);
      return () => { timer.cancelled = true; };
    },
    warn() {},
    minDelayMs: 10,
    maxDelayMs: 40,
  });

  teardowns.push(async () => {
    keeper.stop();
    docAbort.abort();
    await (gate.phase() === 'local' ? gate.retireLocal() : gate.closeLocal());
    if (!hostOwnership.retireCleanly()) hostOwnership.releaseRetired();
  });

  const servedNow = () => state.desktopLive > 0 || state.hostLive > 0;
  async function fireNextTimer() {
    const timer = timers.find(entry => !entry.cancelled);
    if (!timer) throw new Error('no retry scheduled');
    timer.cancelled = true;
    timer.run();
    await keeper.settled();
  }
  async function trackServed(run: () => Promise<void>) {
    state.served = servedNow();
    await run();
    if (state.served && !servedNow()) state.neitherAfterServed += 1;
    state.served = servedNow();
  }

  return {
    state, gate, coordinator, keeper, timers, docAbort, sender, document, hostOwnership,
    setReady(value: boolean) { ready = value; },
    servedNow, fireNextTimer, trackServed,
  };
}

describe('attached Desktop regional IM startup', () => {
  it('arms the gate at startup, serves nothing locally, and lets the Host serve as soon as the attachment is ready without a window call', async () => {
    const f = setup();
    expect(f.gate.isAttachedArmed()).toBe(true);
    f.keeper.kick();
    await f.keeper.settled();
    expect(f.state.desktopStarts).toBe(0);
    expect(f.state.hostTakes).toBe(0);

    f.setReady(true);
    f.keeper.kick();
    await f.keeper.settled();
    expect(f.gate.phase()).toBe('remote');
    expect(f.coordinator.isRemoteActive()).toBe(true);
    expect(f.state.hostLive).toBe(1);
    expect(f.state.desktopLive).toBe(0);
    expect(f.state.desktopStarts).toBe(0);
    expect(f.state.windowCalls).toBe(0);
    expect(f.state.overlaps).toBe(0);

    const pendingTimers = f.timers.filter(timer => !timer.cancelled).length;
    f.keeper.kick();
    await f.keeper.settled();
    expect(f.state.hostTakes).toBe(1);
    expect(f.timers.filter(timer => !timer.cancelled).length).toBe(pendingTimers);
  });

  it('serves on the Desktop under its own lease while the Host is not ready, then moves to the Host without both sides connecting', async () => {
    const f = setup();
    f.setReady(true);
    f.state.hostReady = false;
    f.keeper.kick();
    await f.keeper.settled();
    expect(f.gate.phase()).toBe('local');
    expect(f.state.desktopLive).toBe(3);
    expect(f.state.hostLive).toBe(0);
    expect(f.timers.some(timer => !timer.cancelled)).toBe(true);

    await f.trackServed(() => f.fireNextTimer());
    expect(f.gate.phase()).toBe('local');
    expect(f.state.desktopLive).toBe(3);

    f.state.hostReady = true;
    await f.fireNextTimer();
    expect(f.gate.phase()).toBe('remote');
    expect(f.coordinator.isRemoteActive()).toBe(true);
    expect(f.state.desktopLive).toBe(0);
    expect(f.state.hostLive).toBe(1);
    expect(f.state.overlaps).toBe(0);
    expect(f.state.neitherAfterServed).toBe(0);
  });

  it('keeps one side connected when the Host refuses before draining, and serves locally without overlap when the Host refuses a take after the Desktop drained', async () => {
    const f = setup();
    f.setReady(true);
    f.state.hostReady = false;
    f.keeper.kick();
    await f.keeper.settled();
    expect(f.state.desktopLive).toBe(3);

    f.state.hostReady = true;
    f.state.refuseTakes = 1;
    await f.fireNextTimer();
    expect(f.state.overlaps).toBe(0);
    expect(f.state.desktopLive).toBe(3);
    expect(f.state.hostLive).toBe(0);
    expect(f.gate.phase()).toBe('local');
    expect(f.coordinator.isRemoteActive()).toBe(false);

    await f.fireNextTimer();
    expect(f.coordinator.isRemoteActive()).toBe(true);
    expect(f.state.hostLive).toBe(1);
    expect(f.state.desktopLive).toBe(0);
    expect(f.state.hostTakes).toBe(1);
    expect(f.state.overlaps).toBe(0);
  });

  it('hands back to the Desktop and returns to the Host on the next kick without both sides connecting', async () => {
    const f = setup();
    f.setReady(true);
    f.keeper.kick();
    await f.keeper.settled();
    expect(f.state.hostLive).toBe(1);

    const back = await f.coordinator.handbackToDesktop(f.sender, f.document, { maxAbortAttempts: 2, retryDelayMs: 1 });
    expect(back.holder).toBe('desktop');
    expect(f.gate.phase()).toBe('local');
    expect(f.state.hostLive).toBe(0);
    expect(f.state.desktopLive).toBe(3);
    expect(f.state.overlaps).toBe(0);

    await f.trackServed(async () => {
      f.keeper.kick();
      await f.keeper.settled();
    });
    expect(f.coordinator.isRemoteActive()).toBe(true);
    expect(f.state.hostLive).toBe(1);
    expect(f.state.desktopLive).toBe(0);
    expect(f.state.hostTakes).toBe(2);
    expect(f.state.overlaps).toBe(0);
  });

  it('retries with bounded backoff until ready and re-kicks when the driving window document goes away', async () => {
    const f = setup();
    f.keeper.kick();
    await f.keeper.settled();
    f.keeper.kick();
    await f.keeper.settled();
    const delays = f.timers.map(timer => timer.delayMs);
    expect(delays.length).toBeGreaterThan(0);
    expect(Math.max(...delays)).toBeLessThanOrEqual(40);

    f.setReady(true);
    await f.fireNextTimer();
    expect(f.coordinator.isRemoteActive()).toBe(true);

    f.docAbort.abort();
    await f.keeper.settled();
    expect(f.coordinator.isHostServing()).toBe(false);
    expect(f.timers.some(timer => !timer.cancelled)).toBe(true);

    f.keeper.stop();
    expect(f.timers.every(timer => timer.cancelled)).toBe(true);
    f.keeper.kick();
    await f.keeper.settled();
    expect(f.state.hostTakes).toBe(1);
    expect(f.state.overlaps).toBe(0);
  });
});
