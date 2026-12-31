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
import { createRegionalOwnership, type RegionalReceipt } from '../regionalOwnershipCore.js';
import { heldRegionalLocks } from './regionalLockProbe.js';

const tempDirs: string[] = [];

const teardowns: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const stop of teardowns.splice(0).reverse()) await stop();
  const dirs = tempDirs.splice(0);
  expect(heldRegionalLocks(dirs), 'regional lock still held at teardown').toEqual([]);
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

function deny(message = 'Regional IM not active'): never {
  throw new Error(`[PRECONDITION_FAILED] ${message}`);
}

function setup() {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'regional-client-recovery-')));
  tempDirs.push(profile);
  const { publicKey } = generateKeyPairSync('ed25519');
  const owner = { dataOwnerId: 'owner-recovery', ownerGeneration: 1, canEnterApp: true };
  const hostInstance = 'host-recovery';
  const desktopInstance = regionalDesktopId(hostInstance, publicKey);
  const stream = { id: 'stream-recovery', instance: hostInstance, signal: new AbortController().signal };

  const state = {
    hostReady: true,
    refuseTakes: 0,
    failStarts: 0,
    dropActiveReplies: 0,
    failDesktopClose: false,
    deferHostRelease: false,
    desktopLive: 0,
    hostLive: 0,
    overlaps: 0,
    hostTakes: 0,
    hostAborts: 0,
    teamBroken: false,
    teamFailures: 0,
    refusePreflights: 0,
    now: 1_000_000,
  };
  const observe = () => {
    if (state.desktopLive > 0 && state.hostLive > 0) state.overlaps += 1;
  };

  const host = {
    session: null as null | { op: string; epoch: number; connection: string; active: boolean; row: RegionalReceipt },
    previous: undefined as RegionalReceipt | undefined,
    previousConnectionLost: false,
    pendingRelease: [] as Array<() => void>,
  };
  const guard = { assertCurrent() {}, assertDeliveryCurrent() {} };
  const hostOwnership = createRegionalOwnership('host', {
    dataOwnerId: owner.dataOwnerId,
    ownerGeneration: owner.ownerGeneration,
    realm: 'cn',
    profile,
    instance: hostInstance,
  }, guard, {
    preflight() {},
    assertDrained() { if (host.session) deny(); },
    assertActive() {},
    assertRecovery(last) {
      const released = last?.phase === 'active' || (host.previousConnectionLost && last?.phase === 'abort' && last.holder === 'host');
      if (!host.previous || !released || last?.operationId !== host.previous.operationId) deny();
    },
  });

  function releaseHostSession(connection: string) {
    const run = () => {
      const current = host.session;
      if (!current || current.connection !== connection) return;
      host.session = null;
      state.hostLive = 0;
      if (current.active) {
        host.previous = current.row;
        host.previousConnectionLost = true;
      }
      if (!hostOwnership.retireCleanly()) hostOwnership.releaseRetired();
    };
    if (state.deferHostRelease) host.pendingRelease.push(run);
    else run();
  }

  type Win = ReturnType<typeof openWindow>;
  const windows = new Map<object, Win>();
  let docSeq = 0;

  function openWindow(label: string) {
    docSeq += 1;
    const docAbort = new AbortController();
    const frame = { isDestroyed: () => docAbort.signal.aborted, detached: false, send() {} };
    const sender = { isDestroyed: () => docAbort.signal.aborted, mainFrame: frame };
    const document = { id: `doc-${label}-${docSeq}`, signal: docAbort.signal };
    const connectionId = `conn-${label}-${docSeq}`;
    const hostControl = {
      ...guard,
      assertConnectionCurrent() { if (docAbort.signal.aborted) deny('connection lost'); },
      peerInstance: desktopInstance,
      connectionId,
    };
    docAbort.signal.addEventListener('abort', () => releaseHostSession(connectionId), { once: true });
    const link: RegionalLink = {
      control: {
        assertCurrent() { if (docAbort.signal.aborted) throw new Error('[PERMISSION_DENIED] Regional IM document unavailable'); },
        assertDeliveryCurrent() {},
        assertConnectionCurrent() {},
        peerInstance: hostInstance,
        connectionId,
      },
      async request(_identity, operation, operationId, epoch) {
        link.control.assertCurrent();
        if (!state.hostReady) deny();

        if (operation === 'query' || operation === 'drained') return hostOwnership.query(hostControl, operationId);
        if (operation === 'take') {
          const known = hostOwnership.query(hostControl, operationId);
          if (known && known.epoch === epoch && ['take', 'active', 'abort'].includes(known.phase)) return known;
          if (state.refuseTakes > 0) {
            state.refuseTakes -= 1;
            deny('Regional IM Host or caller retired');
          }
          if (host.session) deny();
          const recover = Boolean(host.previous && epoch === host.previous.epoch + 1 && !known);
          const taken = recover ? hostOwnership.recover(hostControl, operationId, epoch - 1) : await hostOwnership.take(hostControl, operationId, epoch);
          if (!taken.lease) return taken.receipt;
          host.previous = undefined;
          host.previousConnectionLost = false;
          if (state.failStarts > 0) {
            state.failStarts -= 1;
            hostOwnership.abort(hostControl, operationId, epoch);
            state.hostAborts += 1;
            throw new Error('IM_TRANSPORT_CLOSE_UNCONFIRMED');
          }
          host.session = { op: operationId, epoch, connection: connectionId, active: false, row: taken.receipt };
          state.hostTakes += 1;
          state.hostLive = 1;
          observe();
          taken.lease.signal.addEventListener('abort', () => {
            if (host.session?.op === operationId) {
              host.session = null;
              state.hostLive = 0;
            }
          }, { once: true });
          return taken.receipt;
        }
        if (operation === 'active') {
          const row = hostOwnership.active(hostControl, operationId, epoch);
          if (host.session?.op === operationId) {
            host.session.active = true;
            host.session.row = row;
          }
          if (state.teamBroken && host.session?.op === operationId) {
            const failed = host.session;
            void Promise.resolve().then(() => {
              if (host.session !== failed) return;
              host.session = null;
              state.hostLive = 0;
              state.teamFailures += 1;
              if (!hostOwnership.retireCleanly()) hostOwnership.releaseRetired();
            });
          }
          if (state.dropActiveReplies > 0) {
            state.dropActiveReplies -= 1;
            throw new Error('D8_RECEIPT_DROPPED');
          }
          return row;
        }
        if (operation === 'abort') return hostOwnership.abort(hostControl, operationId, epoch);
        throw new Error(`unexpected ${operation}`);
      },
      async handover(identity, gate, operationId, epoch) {
        const prior = await link.request(identity, 'query', operationId, epoch + 1, true);
        if (state.refusePreflights > 0) {
          state.refusePreflights -= 1;
          deny('Regional IM Host preflight refused');
        }
        if (prior && prior.phase !== 'prepare') return prior;
        return gate.handover(operationId, epoch);
      },
    };
    const win = {
      sender,
      document,
      frame,
      link,
      close() { docAbort.abort(); },
      invoke: (channel = 'wecomBot:get-status') =>
        coordinator.invokeWindowCall({ sender, senderFrame: frame } as never, channel, [], document),
    };
    windows.set(sender, win);
    return win;
  }

  const gate = createRegionalClientGate();
  const enableHandoff = (ports: Pick<RegionalClientPorts, 'identity' | 'lifetime' | 'control' | 'proxy'>) => {
    const full: RegionalClientPorts = {
      ...ports,
      personal: (['dingtalk', 'wecom', 'wechat'] as const).map(platform => ({
        platform,
        identity: () => `${platform}-recovery`,
        async start() {
          state.desktopLive += 1;
          observe();
        },
        async close() {
          if (state.failDesktopClose) throw new Error('IM_TRANSPORT_CLOSE_UNCONFIRMED');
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
    captureDocument: sender => windows.get(sender)?.document ?? null,
    openWindow: async sender => {
      const win = windows.get(sender);
      if (!win || win.document.signal.aborted) throw new Error('[PERMISSION_DENIED] Regional IM window unavailable');
      return win.link;
    },
    isTrusted: sender => windows.has(sender) && !windows.get(sender)!.document.signal.aborted,
    frameOf: sender => windows.get(sender)?.frame ?? null,
    wechatAuthorization: {
      invokeAuthorize: async (_e, _d, invoke) => invoke(),
      invokeCancel: async (_e, _d, invoke) => invoke(),
    },
    invokeHost: async channel => ({ ok: true, channel }),
    receiveRegionalPush: () => true,
    enableHandoff,
    startLocal: async () => { await gate.startLocal(); },
    now: () => state.now,
    hostRetryBaseMs: 1_000,
    hostRetryMaxMs: 8_000,
  } as Parameters<typeof createDesktopRegionalClientCoordinator>[0]);

  const timers: Array<{ run: () => void; delayMs: number; cancelled: boolean }> = [];
  const keeper = createRegionalClientKeeper({
    ready: () => true,
    driver: () => {
      for (const win of windows.values()) if (!win.document.signal.aborted) return { sender: win.sender, document: win.document };
      return null;
    },
    isHostServing: () => coordinator.isHostServing(),
    hostSignal: () => coordinator.hostSignal?.() ?? null,
    probeHost: (coordinator as { probeHost?: () => Promise<boolean> }).probeHost
      ? () => (coordinator as unknown as { probeHost: () => Promise<boolean> }).probeHost()
      : undefined,
    ensureServed: driver => coordinator.ensureServed(driver.sender, driver.document),
    serveWithoutDriver: coordinator.serveLocally ? () => coordinator.serveLocally() : undefined,
    schedule(run, delayMs) {
      const timer = { run, delayMs, cancelled: false };
      timers.push(timer);
      return () => { timer.cancelled = true; };
    },
    warn() {},
    minDelayMs: 10,
    maxDelayMs: 40,
  });

  async function kick() {
    keeper.kick();
    await keeper.settled();
    await keeper.settled();
  }
  async function fireNextTimer() {
    const timer = timers.find(entry => !entry.cancelled);
    if (!timer) throw new Error('no retry scheduled');
    timer.cancelled = true;
    timer.run();
    await keeper.settled();
    await keeper.settled();
  }
  function releaseHost() {
    for (const run of host.pendingRelease.splice(0)) run();
  }
  const servedBy = () => (state.hostLive > 0 ? 'host' : state.desktopLive > 0 ? 'desktop' : 'none');
  teardowns.push(async () => {
    keeper.stop();
    state.failDesktopClose = false;
    state.deferHostRelease = false;
    releaseHost();
    for (const win of windows.values()) win.close();
    await (gate.phase() === 'local' ? gate.retireLocal() : gate.closeLocal());
    if (!hostOwnership.retireCleanly()) hostOwnership.releaseRetired();
  });

  return { state, host, gate, coordinator, keeper, timers, hostOwnership, openWindow, kick, fireNextTimer, releaseHost, servedBy };
}

describe('attached Desktop regional IM recovery after interrupted handovers', () => {
  it('serves locally when the Host aborts the boot take after writing it, then hands over on the next keeper attempt', async () => {
    const f = setup();
    f.openWindow('a');
    f.state.failStarts = 1;
    await f.kick();
    expect(f.state.hostAborts).toBe(1);
    expect(f.servedBy()).toBe('desktop');
    expect(f.gate.phase()).toBe('local');
    expect(f.state.overlaps).toBe(0);

    await f.fireNextTimer();
    expect(f.servedBy()).toBe('host');
    expect(f.coordinator.isHostServing()).toBe(true);
    expect(f.state.desktopLive).toBe(0);
    expect(f.state.overlaps).toBe(0);
  });

  it('serves locally when the Host aborts a resume take after a window reload, then returns to the Host', async () => {
    const f = setup();
    const a = f.openWindow('a');
    await f.kick();
    expect(f.servedBy()).toBe('host');

    a.close();
    f.openWindow('b');
    f.state.failStarts = 1;
    await f.kick();
    expect(f.state.hostAborts).toBe(1);
    expect(f.servedBy()).toBe('desktop');
    expect(f.state.overlaps).toBe(0);

    await f.fireNextTimer();
    expect(f.servedBy()).toBe('host');
    expect(f.state.desktopLive).toBe(0);
    expect(f.state.overlaps).toBe(0);
  });

  it('completes a handover interrupted after the Desktop drained once the driving window reloads', async () => {
    const f = setup();
    const a = f.openWindow('a');
    f.state.refuseTakes = 1;
    await expect(a.invoke()).rejects.toThrow(/Host or caller retired/);
    expect(f.servedBy()).toBe('none');

    a.close();
    f.openWindow('b');
    await f.kick();
    expect(f.servedBy()).toBe('host');
    expect(f.coordinator.isHostServing()).toBe(true);
    expect(f.state.overlaps).toBe(0);
  });

  it('completes a handover whose active reply was lost once the driving window reloads', async () => {
    const f = setup();
    const a = f.openWindow('a');
    f.state.dropActiveReplies = 1;
    await expect(a.invoke()).rejects.toThrow(/D8_RECEIPT_DROPPED/);
    expect(f.servedBy()).toBe('host');

    a.close();
    expect(f.servedBy()).toBe('none');
    const b = f.openWindow('b');
    await f.kick();
    expect(f.servedBy()).toBe('host');
    expect(f.coordinator.isHostServing()).toBe(true);
    await expect(b.invoke()).resolves.toEqual({ ok: true, channel: 'wecomBot:get-status' });
    expect(f.state.overlaps).toBe(0);
  });

  it('abandons a quarantined drain whose window is gone and hands over on the reopened window', async () => {
    const f = setup();
    const seed = f.openWindow('seed');
    f.state.hostReady = false;
    await f.kick();
    expect(f.servedBy()).toBe('desktop');

    f.state.hostReady = true;
    f.state.failDesktopClose = true;
    await expect(seed.invoke()).rejects.toThrow(/IM_TRANSPORT_CLOSE_UNCONFIRMED/);
    expect(f.gate.phase()).toBe('quarantined');

    f.state.failDesktopClose = false;
    seed.close();
    f.openWindow('b');
    await f.kick();
    if (f.servedBy() !== 'host') await f.fireNextTimer();
    expect(f.servedBy()).toBe('host');
    expect(f.state.desktopLive).toBe(0);
    expect(f.state.overlaps).toBe(0);
  });

  it('serves locally once the last window closes and hands back to the Host when a window reopens', async () => {
    const f = setup();
    const a = f.openWindow('a');
    await f.kick();
    expect(f.servedBy()).toBe('host');

    f.state.deferHostRelease = true;
    a.close();
    await f.keeper.settled();
    await f.keeper.settled();
    expect(f.state.hostLive).toBe(1);
    expect(f.state.desktopLive).toBe(0);

    f.releaseHost();
    expect(f.servedBy()).toBe('none');
    await f.fireNextTimer();
    expect(f.servedBy()).toBe('desktop');
    expect(f.gate.phase()).toBe('local');
    expect(f.state.overlaps).toBe(0);
    expect(f.timers.filter(timer => !timer.cancelled)).toHaveLength(0);

    f.state.deferHostRelease = false;
    f.openWindow('b');
    await f.kick();
    expect(f.servedBy()).toBe('host');
    expect(f.state.desktopLive).toBe(0);
    expect(f.coordinator.isHostServing()).toBe(true);
    expect(f.state.overlaps).toBe(0);
  });

  it('serves locally when a Host teammate fails to start after active, backs off, and returns to the Host once it starts', async () => {
    const f = setup();
    const a = f.openWindow('a');
    f.state.teamBroken = true;
    await f.kick();
    await Promise.resolve();
    expect(f.state.teamFailures).toBe(1);
    expect(f.servedBy()).toBe('none');
    expect(f.timers.some(timer => !timer.cancelled)).toBe(true);

    await f.fireNextTimer();
    expect(f.servedBy()).toBe('desktop');
    expect(f.gate.phase()).toBe('local');
    expect(f.coordinator.isHostServing()).toBe(false);
    expect(f.state.overlaps).toBe(0);

    const takes = f.state.hostTakes;
    await expect(a.invoke()).rejects.toThrow(/retrying later/);
    const delays: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      const pending = f.timers.find(timer => !timer.cancelled);
      expect(pending).toBeDefined();
      delays.push(pending!.delayMs);
      await f.fireNextTimer();
    }
    expect(f.state.hostTakes).toBe(takes);
    expect(delays[1]).toBeGreaterThan(delays[0]);
    expect(delays[2]).toBeGreaterThan(delays[1]);
    expect(f.servedBy()).toBe('desktop');
    expect(f.state.overlaps).toBe(0);

    f.state.now += 1_500;
    await f.fireNextTimer();
    await Promise.resolve();
    expect(f.state.hostTakes).toBe(takes + 1);
    expect(f.state.teamFailures).toBe(2);
    await f.fireNextTimer();
    expect(f.servedBy()).toBe('desktop');
    f.state.now += 1_500;
    await expect(a.invoke()).rejects.toThrow(/retrying later/);
    expect(f.state.hostTakes).toBe(takes + 1);

    f.state.teamBroken = false;
    f.state.now += 10_000;
    while (f.servedBy() !== 'host') await f.fireNextTimer();
    expect(f.coordinator.isHostServing()).toBe(true);
    expect(f.state.desktopLive).toBe(0);
    await expect(a.invoke()).resolves.toEqual({ ok: true, channel: 'wecomBot:get-status' });
    expect(f.state.overlaps).toBe(0);
  });

  it('drops a local handover that failed before the Desktop drained once its window reloads, then hands over', async () => {
    const f = setup();
    const seed = f.openWindow('seed');
    f.state.hostReady = false;
    await f.kick();
    expect(f.servedBy()).toBe('desktop');
    f.state.hostReady = true;

    f.state.refusePreflights = 1;
    await expect(seed.invoke()).rejects.toThrow(/preflight refused/);
    expect(f.gate.phase()).toBe('local');
    expect(f.servedBy()).toBe('desktop');

    seed.close();
    const b = f.openWindow('b');
    await f.kick();
    expect(f.servedBy()).toBe('host');
    expect(f.coordinator.isHostServing()).toBe(true);
    expect(f.state.desktopLive).toBe(0);
    await expect(b.invoke()).resolves.toEqual({ ok: true, channel: 'wecomBot:get-status' });
    expect(f.state.overlaps).toBe(0);
  });

  it('serializes a local-serve request with a concurrent window handover so the two sides never both serve', async () => {
    for (const localFirst of [false, true]) {
      const f = setup();
      const a = f.openWindow('a');
      const serveLocally = f.coordinator.serveLocally as unknown as (sender?: unknown) => Promise<boolean>;
      const handover = () => f.coordinator.ensureServed(a.sender as never, a.document);
      const local = () => serveLocally(a.sender);
      const results = await Promise.allSettled(localFirst ? [local(), handover()] : [handover(), local()]);
      expect(results.map(result => result.status)).toEqual(['fulfilled', 'fulfilled']);
      expect(f.state.overlaps).toBe(0);
      expect(f.servedBy()).not.toBe('none');
      expect(f.gate.phase()).toBe(f.servedBy() === 'host' ? 'remote' : 'local');
      expect(f.coordinator.isHostServing()).toBe(f.servedBy() === 'host');

      await a.invoke();
      expect(f.servedBy()).toBe('host');
      expect(f.state.desktopLive).toBe(0);
      expect(f.state.overlaps).toBe(0);
    }
  });

  it('serves locally right away when the last window closes after the Host released, without any retry', async () => {
    const f = setup();
    const a = f.openWindow('a');
    await f.kick();
    expect(f.servedBy()).toBe('host');
    a.close();
    await f.keeper.settled();
    await f.keeper.settled();
    expect(f.servedBy()).toBe('desktop');
    expect(f.state.overlaps).toBe(0);

    f.openWindow('b');
    await f.kick();
    expect(f.servedBy()).toBe('host');
    expect(f.state.overlaps).toBe(0);
  });
});
