import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgentNetSharingError, type AgentNetSharingClient } from '@cindy/agent-net';
import { providerShareHostPeer, type DeviceLinkClientOptions } from '@cindy/device-link';
import type { Delegation } from '@cindy/agent-net-protocol';
import type { JoinedLink } from '../../../../desktop/src/main/device-link/agentNetLinkedSharesVaultCore.js';
import { LINKED_JOIN_LIMITS } from '../../../../desktop/src/main/device-link/agentNetLinkedSharesJoinCore.js';
import { PROVIDER_SHARE_LINKED_LIVE_LIMITS, createLinkedLive, type ProviderShareLinkedLiveSources } from './providerShareLinkedLiveCore.js';

const seed = Buffer.alloc(32, 7).toString('base64url');
const link = (overrides: Partial<JoinedLink> = {}): JoinedLink => ({ shareId: 'share-1', memberId: 'member-1', seed,
  route: { server: 'https://agent-net.example', networkId: 'account:owner', rootPublicKey: 'root', hostDeviceId: 'host-1', region: 'global' },
  ...overrides });
const hostPeer = providerShareHostPeer('share-1', 'host-1');

function fixture(options: {
  failClient?: boolean;
  afterOpen?: () => void;
  openSocketImpl?: (api: unknown, assertCurrent: () => void, onRelayClosed?: (code: number, serverReason?: string, localReason?: string, grant?: { id: string; expiresAt: number }) => void) => Promise<unknown>;
  replaceClientImpl?: (socket: { closeListeners: Array<() => void>; replaced: unknown[]; targets: Set<string>; closed: number }, api: unknown) => Promise<void>;
} = {}) {
  const state = { owner: true, joined: [link()] as JoinedLink[], noted: new Set<string>(), now: 1_000_000, bindingOn: true, nodeOn: true };
  const timers: Array<{ run: () => void; at: number; handle: number; live: boolean }> = [];
  let nextHandle = 0;
  const clients: Array<{ options: DeviceLinkClientOptions; started: number; stopped: number; calls: string[]; issue: { kind: string } | null;
    issueListeners: Set<(issue: { kind: string } | null) => void> }> = [];
  const leases: Array<{ acquires: Array<{ resolve(d: Delegation): void; reject(e: unknown): void }>; invalidated: Array<unknown>; closed: boolean }> = [];
  const sockets: Array<{ closeListeners: Array<() => void>; replaced: unknown[]; targets: Set<string>; closed: number;
    onRelayClosed?: (code: number, serverReason?: string, localReason?: string, grant?: { id: string; expiresAt: number }) => void }> = [];
  const events: string[] = [];
  const businesses: Array<{ closed: boolean }> = [];
  const left: string[] = [];
  const unavailable: string[] = [];
  const binding = { scopedOptions: () => ({ timing: { pingIntervalMs: 15_000 } }) as Omit<DeviceLinkClientOptions, 'getWsUrl' | 'getToken'> };
  const node = {
    async openScopedSocket(api: unknown, assertCurrent: () => void, socketOptions?: { onRelayClosed?: (code: number, serverReason?: string, localReason?: string, grant?: { id: string; expiresAt: number }) => void }) {
      const onRelayClosed = socketOptions?.onRelayClosed;
      if (options.openSocketImpl) return options.openSocketImpl(api, assertCurrent, onRelayClosed) as never;
      assertCurrent();
      const socket = { closeListeners: [] as Array<() => void>, replaced: [] as unknown[], targets: new Set<string>(), closed: 0, onRelayClosed };
      sockets.push(socket);
      options.afterOpen?.();
      return {
        close: () => { socket.closed++; },
        once: (event: string, listener: () => void) => { if (event === 'close') socket.closeListeners.push(listener); },
        replaceClient: async (nextApi: unknown) => {
          if (options.replaceClientImpl) return options.replaceClientImpl(socket, nextApi);
          socket.replaced.push(nextApi);
        },
        scopedPeerTarget: (peer: string) => socket.targets.has(peer) ? {} : null,
      } as never;
    },
  };
  const failClient = options.failClient === true;
  const sources: ProviderShareLinkedLiveSources = {
    binding: () => state.bindingOn ? binding : null,
    node: () => state.nodeOn ? node : null,
    current: () => { if (!state.owner) throw new Error('AGENT_NET_OWNER_CHANGED'); },
    device: () => 'guest-device',
    guestSubject: () => 'subject',
    business: () => { const b = { closed: false, close() { b.closed = true; } }; businesses.push(b); return b as unknown as AgentNetSharingClient; },
    transport: { fetch: globalThis.fetch },
    joined: () => state.joined,
    notedExecutor: (shareId, device) => state.noted.has(`${shareId}:${device}`),
    leave: (shareId, joined) => { left.push(shareId); assert.equal(joined.seed, seed); },
    hostUnavailable: (shareId, joined) => { unavailable.push(shareId); assert.equal(joined.seed, seed); },
    timers: {
      set: (run, delayMs) => { const t = { run, at: state.now + delayMs, handle: ++nextHandle, live: true }; timers.push(t); return t.handle; },
      clear: handle => { const t = timers.find(x => x.handle === handle); if (t) t.live = false; },
    },
    now: () => state.now,
    random: () => 1,
    log: { info() {}, warn() {} },
    createClient: options => {
      if (failClient) throw new Error('no client');
      const c = { options, started: 0, stopped: 0, calls: [] as string[], issue: null as { kind: string } | null,
        issueListeners: new Set<(issue: { kind: string } | null) => void>() };
      clients.push(c);
      return {
        start: () => { c.started++; },
        stop: () => { c.stopped++; },
        connectNow: (reason: string) => { c.calls.push(`connect:${reason}`); },
        notifyNetworkChanged: () => { c.calls.push('network'); },
        restartConnection: (reason: string) => { c.calls.push(`restart:${reason}`); },
        getConnectionIssue: () => c.issue,
        onConnectionIssue: (cb: (issue: { kind: string } | null) => void) => { c.issueListeners.add(cb); return () => { c.issueListeners.delete(cb); }; },
      } as never;
    },
    createLease: () => {
      const l = { acquires: [] as Array<{ resolve(d: Delegation): void; reject(e: unknown): void }>, invalidated: [] as Array<unknown>, closed: false, cached: null as Delegation | null };
      leases.push(l);
      return {
        acquire: () => new Promise<Delegation>((resolve, reject) => { l.acquires.push({ resolve: (d: Delegation) => { l.cached = d; resolve(d); }, reject }); }),
        invalidate: (grant?: { id?: string }) => {
          l.invalidated.push(grant ?? 'all');
          if (!l.cached) return false;
          if (grant?.id !== undefined && l.cached.id !== grant.id) return false;
          l.cached = null;
          return true;
        },
        close: () => { l.closed = true; },
      } as never;
    },
    createApi: (_route, _identity, delegation) => ({ delegation, transport: {} }) as never,
  };
  const live = createLinkedLive(sources);
  live.onSocketState(event => { events.push(`${event.kind}:${event.shareId}`); });
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const delegation = (expiresAt: number, id = 'grant-1') => ({ id, expiresAt, issuerCertificate: {} }) as unknown as Delegation;
  async function connect(c = clients[clients.length - 1]!, l = leases[leases.length - 1]!, expiresAt = state.now + 10 * 60_000) {
    const opening = (c.options.createWebSocket as () => Promise<unknown>)();
    await tick();
    l.acquires.shift()!.resolve(delegation(expiresAt));
    return opening;
  }
  function fire(handle?: number) {
    const due = timers.filter(t => t.live && (handle === undefined || t.handle === handle)).sort((a, b) => a.at - b.at)[0];
    if (!due) return false;
    due.live = false;
    state.now = Math.max(state.now, due.at);
    due.run();
    return true;
  }
  return { live, state, timers, clients, leases, sockets, events, businesses, left, unavailable, connect, fire, tick, delegation };
}

test('the joiner socket is dormant until the Device Link binding and the node are provided', () => {
  const f = fixture();
  f.state.bindingOn = false;
  f.live.port.install(link());
  f.state.bindingOn = true; f.state.nodeOn = false;
  f.live.port.install(link());
  f.state.nodeOn = true; f.state.owner = false;
  f.live.port.install(link());
  assert.equal(f.clients.length, 0);
  assert.equal(f.live.live('share-1'), null);
  assert.equal(f.live.sessionSocket(hostPeer), null);
});

test('install opens one scoped guest connection per link and repeats are harmless', async () => {
  const f = fixture();
  f.live.port.install(link());
  f.live.port.install(link());
  assert.equal(f.clients.length, 1);
  const c = f.clients[0]!;
  assert.equal(c.started, 1);
  assert.equal(c.options.scopedPeersOnly, true);
  assert.equal(c.options.getWsUrl(), 'wss://agent-net.example' + PROVIDER_SHARE_LINKED_LIVE_LIMITS.scopedSocketPath);
  assert.equal(await (c.options.getToken as () => Promise<string>)(), PROVIDER_SHARE_LINKED_LIVE_LIMITS.scopedToken);
  assert.equal(c.options.timing?.pingIntervalMs, 15_000);
  assert.equal((c.options.transportAllowed as () => boolean)(), true);
  f.state.bindingOn = false;
  assert.equal((c.options.transportAllowed as () => boolean)(), false);
  f.state.bindingOn = true; f.state.nodeOn = false;
  await assert.rejects((c.options.getToken as () => Promise<string>)(), /AGENT_NET_OWNER_CHANGED/);
  f.state.nodeOn = true;
  f.live.port.install(link({ seed: Buffer.alloc(32, 9).toString('base64url') }));
  assert.equal(f.clients.length, 2);
  assert.equal(c.stopped, 1);
  assert.equal(f.leases[0]!.closed, true);
});

test('a connected share serves its host peer, wakes waiters and reports ready and closed', async () => {
  const f = fixture();
  f.live.port.install(link());
  assert.equal(await f.live.wait(hostPeer, 1_000), null);
  const opening = (f.clients[0]!.options.createWebSocket as () => Promise<unknown>)();
  await f.tick();
  assert.equal(f.live.isConnecting(hostPeer), true);
  const waiting = f.live.wait(hostPeer, 5_000);
  f.leases[0]!.acquires.shift()!.resolve(f.delegation(f.state.now + 600_000));
  const socket = await opening;
  assert.equal(await waiting, socket);
  assert.equal(f.live.sessionSocket(hostPeer), socket);
  assert.equal(await f.live.wait(hostPeer, 0), socket);
  assert.deepEqual(f.events, ['ready:share-1']);
  f.sockets[0]!.closeListeners.forEach(close => close());
  assert.equal(f.live.sessionSocket(hostPeer), null);
  assert.deepEqual(f.events, ['ready:share-1', 'closed:share-1']);
});

test('waiting gives up after its limit and when the share stops', async () => {
  const f = fixture();
  f.live.port.install(link());
  void (f.clients[0]!.options.createWebSocket as () => Promise<unknown>)().catch(() => undefined);
  await f.tick();
  const timedOut = f.live.wait(hostPeer, 2_000);
  assert.equal(f.timers.filter(t => t.live).length, 1);
  assert.equal(f.timers.find(t => t.live)!.at, f.state.now + 2_000);
  assert.equal(f.fire(), true);
  assert.equal(await timedOut, null);
  const stopped = f.live.wait(hostPeer, 60_000);
  f.live.port.stop('share-1');
  assert.equal(await stopped, null);
  assert.ok(f.timers.every(t => !t.live));
  assert.equal(f.leases[0]!.closed, true);
  assert.equal(f.businesses[0]!.closed, true);
});

test('lease refusals return the share to Device Link; a 404 only after it is confirmed', async () => {
  for (const [errors, leaves] of [[[403], true], [[400], true], [[404], false], [[404, 404], true], [[500], false]] as Array<[number[], boolean]>) {
    const f = fixture();
    f.live.port.install(link());
    for (const status of errors) {
      const opening = (f.clients[0]!.options.createWebSocket as () => Promise<unknown>)();
      await f.tick();
      f.leases[0]!.acquires.shift()!.reject(new AgentNetSharingError(status, 'X'));
      await assert.rejects(opening);
    }
    await f.tick();
    assert.deepEqual(f.left, leaves ? ['share-1'] : [], JSON.stringify(errors));
  }
});

test('a host that stays unavailable asks the joiner to relink, and a server retry time holds the connection back', async () => {
  const f = fixture();
  f.live.port.install(link());
  for (let i = 0; i < LINKED_JOIN_LIMITS.relinkOnHostUnavailableStreak; i++) {
    const opening = (f.clients[0]!.options.createWebSocket as () => Promise<unknown>)();
    await f.tick();
    f.leases[0]!.acquires.shift()!.reject(new Error('AGENT_NET_SHARING_HOST_UNAVAILABLE'));
    await assert.rejects(opening);
  }
  assert.deepEqual(f.unavailable, ['share-1']);
  const opening = (f.clients[0]!.options.createWebSocket as () => Promise<unknown>)();
  await f.tick();
  f.leases[0]!.acquires.shift()!.reject(new AgentNetSharingError(429, 'RATE', f.state.now + 30_000));
  await assert.rejects(opening);
  assert.equal(f.live.live('share-1')!.serverRetryUntil, f.state.now + 30_000);
  f.live.port.wake!('share-1');
  f.live.wake('network-changed');
  assert.deepEqual(f.clients[0]!.calls, []);
});

test('the delegation is renewed a minute before it expires and a failed renewal backs off and can be woken', async () => {
  const f = fixture();
  f.live.port.install(link());
  await f.connect(undefined, undefined, f.state.now + 10 * 60_000);
  const renewal = f.timers.find(t => t.live)!;
  assert.equal(renewal.at, f.state.now + 9 * 60_000);
  f.fire();
  await f.tick();
  f.leases[0]!.acquires.shift()!.reject(new Error('BOOM'));
  await f.tick(); await f.tick();
  const retry = f.timers.find(t => t.live)!;
  assert.equal(retry.at, f.state.now + LINKED_JOIN_LIMITS.transientBackoffLadderMs[0]!);
  f.live.wake('network-changed');
  await f.tick();
  assert.equal(retry.live, false);
  f.leases[0]!.acquires.shift()!.resolve(f.delegation(f.state.now + 20 * 60_000));
  await f.tick(); await f.tick();
  assert.equal(f.sockets[0]!.replaced.length, 1);
  assert.equal(f.timers.filter(t => t.live)[0]!.at, f.state.now + 19 * 60_000);
});

test('an owner change while the lease is pending closes the attempt and installs nothing new', async () => {
  const f = fixture();
  f.live.port.install(link());
  const opening = (f.clients[0]!.options.createWebSocket as () => Promise<unknown>)();
  await f.tick();
  f.state.owner = false;
  f.leases[0]!.acquires.shift()!.resolve(f.delegation(f.state.now + 600_000));
  await assert.rejects(opening, /AGENT_NET_OWNER_CHANGED/);
  assert.equal(f.sockets.length, 0);
  assert.equal(f.live.sessionSocket(hostPeer), null);
  assert.deepEqual(f.left, []);
  assert.equal((f.clients[0]!.options.transportAllowed as () => boolean)(), false);
});

test('once its guard fails a connected share is no longer handed out and is shut down', async () => {
  const f = fixture();
  f.live.port.install(link());
  const socket = await f.connect();
  assert.equal(f.live.sessionSocket(hostPeer), socket);
  f.state.owner = false;
  assert.equal(f.live.sessionSocket(hostPeer), null);
  assert.equal(await f.live.wait(hostPeer, 1_000), null);
  assert.equal(f.live.isConnecting(hostPeer), false);
  await f.tick();
  assert.equal(f.live.live('share-1'), null);
  assert.equal(f.clients[0]!.stopped, 1);
  assert.equal(f.leases[0]!.closed, true);
  assert.equal(f.businesses[0]!.closed, true);
  assert.ok(f.timers.every(t => !t.live));
  assert.deepEqual(f.events, ['ready:share-1', 'closed:share-1']);
  f.state.owner = true;
  f.live.port.install(link());
  assert.equal(f.clients.length, 2);
});

test('a socket that cannot be prepared leaves nothing open behind', () => {
  const f = fixture({ failClient: true });
  f.live.port.install(link());
  assert.equal(f.live.live('share-1'), null);
  assert.equal(f.leases[0]!.closed, true);
  assert.equal(f.businesses[0]!.closed, true);
});

test('other devices of the share are reached only when they are the socket target or a noted executor', async () => {
  const f = fixture();
  f.live.port.install(link());
  const socket = await f.connect();
  const executor = providerShareHostPeer('share-1', 'exec-1');
  assert.equal(f.live.sessionSocket(executor), undefined);
  assert.equal(f.live.isConnecting(executor), false);
  f.sockets[0]!.targets.add(executor);
  assert.equal(f.live.sessionSocket(executor), socket);
  f.sockets[0]!.targets.clear();
  f.state.noted.add('share-1:exec-1');
  assert.equal(f.live.sessionSocket(executor), socket);
  assert.equal(f.live.sessionSocket(providerShareHostPeer('share-9', 'host-1')), undefined);
});

test('waking reconnects idle shares, restarts on system resume and leaves removed devices alone', async () => {
  const f = fixture();
  f.live.port.install(link());
  f.live.wake('network-changed');
  assert.deepEqual(f.clients[0]!.calls, ['network', 'connect:network-changed']);
  f.live.port.wake!('share-1');
  f.state.now += LINKED_JOIN_LIMITS.hostReconnectWakeFloorMs;
  f.live.port.wake!('share-1');
  f.state.now += LINKED_JOIN_LIMITS.hostReconnectWakeFloorMs - 1;
  f.live.port.wake!('share-1');
  assert.deepEqual(f.clients[0]!.calls.slice(2), ['connect:host-online']);
  await f.connect();
  f.live.wake('system-resume');
  assert.ok(f.clients[0]!.calls.includes('restart:system-resume'));
  f.state.joined = [link({ shareId: 'share-2' })];
  f.live.wake('agent-net-ready');
  const second = f.clients[1]!;
  second.issue = { kind: 'device-removed' };
  assert.equal(f.live.port.deviceRemoved!('share-2'), true);
  f.live.wake('network-changed');
  assert.deepEqual(second.calls, ['connect:agent-net-ready']);
  f.live.stopAll();
  assert.equal(f.clients.every(c => c.stopped === 1), true);
  assert.deepEqual(f.events, ['ready:share-1', 'closed:share-1']);
});

test('a socket whose guard fails right after it opens is closed instead of being left to the old owner', async () => {
  let f: ReturnType<typeof fixture> | undefined;
  f = fixture({ afterOpen: () => { f!.state.owner = false; } });
  f.live.port.install(link());
  await assert.rejects(f.connect());
  assert.equal(f.sockets.length, 1);
  assert.equal(f.sockets[0]!.closed, 1);
  assert.deepEqual(f.events, []);
  await f.tick();
  assert.equal(f.live.live('share-1'), null);
  assert.equal(f.leases[0]!.closed, true);
});

test('a refusal or an unavailable host seen after the link stopped being current does not leave or relink', async () => {
  const f = fixture();
  f.live.port.install(link());
  const opening = (f.clients[0]!.options.createWebSocket as () => Promise<unknown>)();
  await f.tick();
  f.state.owner = false;
  f.leases[0]!.acquires.shift()!.reject(new AgentNetSharingError(403, 'FORBIDDEN'));
  await assert.rejects(opening);
  await f.tick();
  assert.deepEqual(f.left, []);
  const g = fixture();
  g.live.port.install(link());
  for (let i = 0; i < LINKED_JOIN_LIMITS.relinkOnHostUnavailableStreak; i++) {
    const attempt = (g.clients[0]!.options.createWebSocket as () => Promise<unknown>)();
    await g.tick();
    if (i === LINKED_JOIN_LIMITS.relinkOnHostUnavailableStreak - 1) g.state.owner = false;
    g.leases[0]!.acquires.shift()!.reject(new Error('AGENT_NET_SHARING_HOST_UNAVAILABLE'));
    await assert.rejects(attempt);
  }
  assert.deepEqual(g.unavailable, []);
});

test('a renewal timer that fires after holdOff pushed the cooldown later does not ask for a lease and asks exactly once after it', async () => {
  const f = fixture();
  f.live.port.install(link());
  const t0 = f.state.now;
  await f.connect(undefined, undefined, t0 + 60 * 60_000);
  f.fire();
  await f.tick();
  f.leases[0]!.acquires.shift()!.reject(new Error('BOOM'));
  await f.tick(); await f.tick();
  assert.equal(f.timers.filter(t => t.live).length, 1);
  const retryAt = t0 + 59 * 60_000 + 40_000;
  f.live.port.holdOff!('share-1', link(), retryAt);
  f.fire();
  await f.tick();
  assert.equal(f.leases[0]!.acquires.length, 0, 'no lease is requested inside the cooldown');
  const pending = f.timers.filter(t => t.live);
  assert.equal(pending.length, 1);
  assert.ok(pending[0]!.at >= retryAt);
  f.fire();
  await f.tick();
  assert.equal(f.leases[0]!.acquires.length, 1);
  assert.equal(f.timers.filter(t => t.live).length, 0);
});

test('without earlier failures a renewal rescheduled for a cooldown waits at least the remaining cooldown', async () => {
  const f = fixture();
  f.live.port.install(link());
  const t0 = f.state.now;
  await f.connect(undefined, undefined, t0 + 60 * 60_000);
  assert.equal(f.live.live('share-1')!.transientFailures, 0);
  const retryAt = t0 + 59 * 60_000 + 30_000;
  f.live.port.holdOff!('share-1', link(), retryAt);
  f.fire();
  await f.tick();
  assert.equal(f.leases[0]!.acquires.length, 0);
  const pending = f.timers.filter(t => t.live);
  assert.equal(pending.length, 1);
  assert.ok(pending[0]!.at - f.state.now >= retryAt - f.state.now);
});

test('a renewal held by a cooldown is not woken inside it, can be woken after it, and never leaves two timers', async () => {
  const f = fixture();
  f.live.port.install(link());
  const t0 = f.state.now;
  await f.connect(undefined, undefined, t0 + 60 * 60_000);
  const retryAt = t0 + 59 * 60_000 + 30_000;
  f.live.port.holdOff!('share-1', link(), retryAt);
  f.fire();
  await f.tick();
  assert.equal(f.timers.filter(t => t.live).length, 1);
  f.state.now = retryAt - 10_000;
  f.live.wake('network-changed');
  await f.tick();
  assert.equal(f.leases[0]!.acquires.length, 0, 'woken inside the cooldown');
  assert.equal(f.timers.filter(t => t.live).length, 1);
  f.state.now = retryAt + 1;
  f.live.wake('network-changed');
  await f.tick();
  assert.equal(f.leases[0]!.acquires.length, 1);
  assert.equal(f.timers.filter(t => t.live).length, 0);
  f.live.wake('network-changed');
  await f.tick();
  assert.equal(f.leases[0]!.acquires.length, 1, 'a second wake while renewing asks for nothing more');
  f.leases[0]!.acquires.shift()!.resolve(f.delegation(f.state.now + 60 * 60_000));
  await f.tick(); await f.tick();
  assert.equal(f.sockets[0]!.replaced.length, 1);
  assert.equal(f.timers.filter(t => t.live).length, 1);
});

test('a cooldown pushed later while a lease request is in flight survives that request succeeding', async () => {
  const f = fixture();
  f.live.port.install(link());
  const t0 = f.state.now;
  const create = f.clients[0]!.options.createWebSocket as () => Promise<unknown>;
  const failing = create();
  await f.tick();
  f.leases[0]!.acquires.shift()!.reject(new AgentNetSharingError(500, 'X'));
  await assert.rejects(failing);
  assert.equal(f.live.live('share-1')!.transientFailures, 1);
  const opening = create();
  await f.tick();
  const firstHold = t0 + 20 * 60_000;
  f.live.port.holdOff!('share-1', link(), firstHold);
  f.leases[0]!.acquires.shift()!.resolve(f.delegation(t0 + 60 * 60_000));
  await opening;
  assert.equal(f.live.live('share-1')!.serverRetryUntil, firstHold, 'first connection');
  assert.equal(f.live.live('share-1')!.transientFailures, 0);
  f.fire();
  await f.tick();
  assert.equal(f.leases[0]!.acquires.length, 1);
  const secondHold = f.state.now + 30_000;
  f.live.port.holdOff!('share-1', link(), secondHold);
  f.leases[0]!.acquires.shift()!.resolve(f.delegation(f.state.now + 60 * 60_000));
  await f.tick(); await f.tick();
  assert.equal(f.sockets[0]!.replaced.length, 1);
  assert.equal(f.live.live('share-1')!.serverRetryUntil, secondHold, 'renewal');
});

test('a cooldown longer than the delegation closes the socket when the delegation expires and reconnecting asks for no lease until it ends', async () => {
  const f = fixture();
  f.live.port.install(link());
  const expiresAt = f.state.now + 10 * 60_000;
  await f.connect(undefined, undefined, expiresAt);
  const retryAt = f.state.now + 30 * 60_000;
  f.live.port.holdOff!('share-1', link(), retryAt);
  f.fire();
  await f.tick();
  const pending = f.timers.filter(t => t.live);
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.at, expiresAt, 'held no longer than the delegation lasts');
  f.fire();
  await f.tick();
  assert.equal(f.sockets[0]!.closed, 1, 'the expired delegation is not used any longer');
  for (const listener of f.sockets[0]!.closeListeners) listener();
  for (let i = 0; i < 3; i++) {
    await assert.rejects((f.clients[0]!.options.createWebSocket as () => Promise<unknown>)(), /AGENT_NET_SHARING_RATE_LIMITED/);
  }
  assert.equal(f.leases[0]!.acquires.length, 0);
  assert.equal(f.timers.filter(t => t.live).length, 0);
  f.state.now = retryAt + 1;
  const reopening = (f.clients[0]!.options.createWebSocket as () => Promise<unknown>)();
  await f.tick();
  assert.equal(f.leases[0]!.acquires.length, 1);
  f.leases[0]!.acquires.shift()!.reject(new AgentNetSharingError(500, 'X'));
  await assert.rejects(reopening);
});

test('deduplicates handshake auth-rejection counting, preserves failure streak across rapid device-removed reinstalls, and resets after 60s stability', async () => {
  let openMode: 'fail-4401' | 'open' = 'fail-4401';
  const f = fixture({
    openSocketImpl: async (api, assertCurrent, onRelayClosed) => {
      assertCurrent();
      const del = (api as { delegation: { id: string; expiresAt: number } }).delegation;
      if (openMode === 'fail-4401') {
        onRelayClosed?.(4401, 'access revoked', undefined, { id: del.id, expiresAt: del.expiresAt });
        throw new Error('AGENT_NET_CLOSED_4401');
      }
      const socket = { closeListeners: [] as Array<() => void>, replaced: [] as unknown[], targets: new Set<string>(), closed: 0, onRelayClosed };
      f.sockets.push(socket);
      return {
        close: () => { socket.closed++; },
        once: (event: string, listener: () => void) => { if (event === 'close') socket.closeListeners.push(listener); },
        replaceClient: async (nextApi: unknown) => { socket.replaced.push(nextApi); },
        scopedPeerTarget: (peer: string) => socket.targets.has(peer) ? {} : null,
      };
    },
  });
  f.live.port.install(link());
  const firstAttempt = (f.clients[0]!.options.createWebSocket as () => Promise<unknown>)();
  await f.tick();
  f.leases[0]!.acquires.shift()!.resolve(f.delegation(f.state.now + 600_000, 'g-handshake'));
  await assert.rejects(firstAttempt, /AGENT_NET_CLOSED_4401/);
  assert.equal(f.leases[0]!.invalidated.length >= 1, true);
  assert.deepEqual(f.left, []);

  openMode = 'open';
  const opened = (f.clients[0]!.options.createWebSocket as () => Promise<unknown>)();
  await f.tick();
  f.leases[0]!.acquires.shift()!.resolve(f.delegation(f.state.now + 600_000, 'g-live-1'));
  await opened;
  f.state.now += 61_000;
  f.sockets[0]!.onRelayClosed?.(4410, 'access unavailable', undefined, { id: 'g-live-1', expiresAt: f.state.now + 500_000 });
  await f.tick();
  assert.deepEqual(f.left, []);

  f.live.port.stop('share-1');
  f.live.port.install(link());
  assert.equal(f.clients.length, 2);
  assert.equal(f.leases.length, 2);
  const secondOpened = (f.clients[1]!.options.createWebSocket as () => Promise<unknown>)();
  await f.tick();
  f.leases[1]!.acquires.shift()!.resolve(f.delegation(f.state.now + 600_000, 'g-live-2'));
  await secondOpened;
  f.state.now += 5_000;
  f.sockets[1]!.onRelayClosed?.(4410, 'access unavailable', undefined, { id: 'g-live-2', expiresAt: f.state.now + 500_000 });
  await f.tick();
  assert.deepEqual(f.left, ['share-1']);
});

test('ignores delayed relay auth closes carrying a grant that is no longer the cached one so they never count against a valid grant', async () => {
  const f = fixture();
  f.live.port.install(link());
  const first = (f.clients[0]!.options.createWebSocket as () => Promise<unknown>)();
  await f.tick();
  f.leases[0]!.acquires.shift()!.resolve(f.delegation(f.state.now + 600_000, 'g-live-1'));
  await first;
  f.state.now += 61_000;
  f.sockets[0]!.onRelayClosed?.(4410, 'access unavailable', undefined, { id: 'g-stale', expiresAt: f.state.now + 500_000 });
  await f.tick();
  assert.deepEqual(f.left, []);

  f.live.port.stop('share-1');
  f.live.port.install(link());
  const second = (f.clients[1]!.options.createWebSocket as () => Promise<unknown>)();
  await f.tick();
  f.leases[1]!.acquires.shift()!.resolve(f.delegation(f.state.now + 600_000, 'g-live-2'));
  await second;
  f.state.now += 5_000;
  f.sockets[1]!.onRelayClosed?.(4410, 'access unavailable', undefined, { id: 'g-live-2', expiresAt: f.state.now + 500_000 });
  await f.tick();
  assert.deepEqual(f.left, []);
});

test('invalidates lease and counts auth rejection when renewal fails with 401 after socket already closed', async () => {
  let rejectReplace!: (err: Error) => void;
  const f = fixture({
    replaceClientImpl: () => new Promise<void>((_resolve, reject) => { rejectReplace = reject; }),
  });
  f.live.port.install(link());
  const expiresAt = f.state.now + 10 * 60_000;
  await f.connect(undefined, undefined, expiresAt);
  f.fire();
  await f.tick();
  f.leases[0]!.acquires.shift()!.resolve(f.delegation(f.state.now + 600_000, 'g-renew-1'));
  await f.tick();
  for (const listener of f.sockets[0]!.closeListeners) listener();
  rejectReplace(new Error('AGENT_NET_UPGRADE_401'));
  await f.tick();
  await f.tick();
  assert.equal(f.leases[0]!.invalidated.length, 1);
  assert.deepEqual(f.left, []);

  const second = (f.clients[0]!.options.createWebSocket as () => Promise<unknown>)();
  await f.tick();
  f.leases[0]!.acquires.shift()!.resolve(f.delegation(f.state.now + 600_000, 'g-after-renew'));
  await second;
  f.sockets[1]!.onRelayClosed?.(4401, 'access revoked', undefined, { id: 'g-after-renew', expiresAt: f.state.now + 600_000 });
  await f.tick();
  assert.deepEqual(f.left, ['share-1']);
});
