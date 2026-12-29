import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as turn, setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import WebSocket, { WebSocketServer } from 'ws';
import { afterEach, expect, it, vi } from 'vitest';
import {
  createDirectRtcRuntime, createDirectRuntimeHost, RoutedDeviceLinkClient, SHARED_TASK_ACCOUNT_CHANNEL,
  SHARED_TASK_HOST_CHANNEL, type DeviceLinkClientOptions, type DirectRuntimeCommand, type DirectRuntimeEvent, type TransportCloseReceipt,
} from '@cindy/device-link';
import { createRtcTrafficObserver } from '../../../capture-renderer/rtcTraffic';
import { DIRECT_LINK_LOCAL } from '../../../shared/directLink';
import { setHostClientMode } from '../../host-client-mode';
import { retiredWriterPath, sharedRetirementBinder, withSharedRetirement } from '../../sharedTaskRetirementProofCore';
import * as directLink from '../directLink';
import { openLinkWebSocket } from '../linkWebSocket.desktop';
import { createSqliteExclusiveFileLock, DEFAULT_LOCK_RETRY_MS, DeviceLinkOwnershipArbiter } from '../ownership';
import { bindSharedTaskCommands, registerSharedTaskIpc } from '../sharedTaskIpc';
import {
  createDesktopSharedTaskWiring, captureDesktopSharedTaskCommand, retireDeviceLinkForSharedTasks,
  startSharedTaskRuntime, stopSharedTaskRuntime,
} from '../sharedTaskRuntime';

const state = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, raw: unknown) => unknown>(),
  db: { client: { query: vi.fn() }, clientEpoch: 5, userId: 'alice' },
  owner: 'alice', generation: 2, device: 'desktop', write: vi.fn(),
  savedSettings: {} as { sharedTaskGuestDelegation?: boolean },
  inspect: vi.fn(() => ({ status: 'ready' as const, value: state.savedSettings })),
  sender: { mainFrame: {}, send: vi.fn(), isDestroyed: vi.fn(() => false) },
  retired: new Set<unknown>(), retiring: false, receive: vi.fn((_: object, work: () => void) => work()), destroyed: vi.fn(), finish: vi.fn(),
}));
vi.mock('electron', () => ({ ipcMain: { handle: (key: string, fn: never) => state.handlers.set(key, fn) } }));
vi.mock('../../remote-desktop/captureWindow', () => ({ DesktopCaptureWindow: class {
  get contents() { return state.retiring ? null : state.sender; }
  async start() { expect(state.retiring).toBe(false); }
  assertSender(event: { sender: unknown }) { if (event.sender !== this.contents) throw Error('untrusted'); }
  retiringSender(event: { sender: unknown }) { return state.retired.has(event.sender); }
  dispose(finish: typeof state.finish) {
    if (!this.contents) return;
    state.retiring = true;
    const sender = state.sender;
    state.retired.add(sender);
    finish(sender, () => { state.retired.delete(sender); state.destroyed(sender); });
  }
} }));
vi.mock('../linkTraffic.desktop', () => ({
  registerRtcTraffic: () => Object.assign(state.finish, { receive: state.receive }),
  currentLinkTraffic: () => ({ track: () => () => {} }),
}));
vi.mock('../../maker-host/outbound-fetch.desktop', () => ({
  createOutboundHttpAgent: async () => undefined,
}));
vi.mock('../../localDb/client/current.js', () => ({ getCurrentDbClientSnapshot: () => state.db }));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => state.owner + ':' + state.generation, isAppSessionBoundaryPending: () => false,
  getActiveAppSession: () => ({ mode: 'cloud', dataOwnerId: state.owner, generation: state.generation }),
}));
vi.mock('../../authManager.js', () => ({
  getAuthState: () => ({ isAuthenticated: true }), getCurrentUserId: () => state.owner,
  getDeviceId: () => state.device, getActiveAuthRealm: () => 'global',
}));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
vi.mock('../sharedTaskApi.js', () => ({
  sharedTaskApi: { list: async () => [] }, forgetSharedTaskList: vi.fn(),
  runWithSharedTaskCallerGuard: (guard: () => void, work: () => Promise<unknown>) => { guard(); return work(); },
}));
vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: vi.fn() }));
vi.mock('../invoke-context.js', () => ({ getDeviceLinkInvokeContext: () => null }));
vi.mock('../settings-store.desktop.js', () => ({
  inspectDeviceLinkSettings: state.inspect,
  readDeviceLinkSettings: () => state.savedSettings,
  writeDeviceLinkSetting: state.write,
}));

const cleanup: Array<() => void> = [];
afterEach(async () => {
  await stopSharedTaskRuntime();
  while (cleanup.length) cleanup.pop()!();
  setHostClientMode(false);
  state.owner = 'alice';
  state.generation = 2;
  state.db.clientEpoch = 5;
  state.device = 'desktop';
  state.savedSettings = {};
  state.handlers.clear();
  state.retiring = false;
  state.retired.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.clearAllMocks();
});

function fixture(direct?: typeof import('../directLink'), linkOptions?: Partial<DeviceLinkClientOptions>) {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 's408a-')));
  const file = join(profile, 'device-link-ownership-alice.lock.db');
  const writer = createSqliteExclusiveFileLock(file, path => new Database(path, { timeout: 0 }));
  const sql = new Database(join(profile, 'account.db'));
  sql.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY, title TEXT, status TEXT, source TEXT)');
  sql.exec(readFileSync('drizzle/0114_shared_task_events.sql', 'utf8'));
  state.db.client.query.mockImplementation(async (q, args = []) => sql.prepare(q).all(...args));
  const daemon = { currentConnectionEpoch: 1, isConnected: true, currentEdgeState: { connected: false },
    revokeEdgeAndWait: vi.fn(async () => ({ status: 'confirmed' })) };
  const client = new RoutedDeviceLinkClient({
    directRuntime: direct?.desktopDirectRuntime,
    getToken: async () => null, getWsUrl: () => 'ws://127.0.0.1',
    getHello: () => ({ appVersion: 'test', platform: 'darwin', deviceName: 'test', busy: false, remoteControlEnabled: false }),
    createWebSocket: async () => { throw Error('unexpected socket'); },
    ...linkOptions,
  });
  const lock = vi.fn(() => writer);
  const arbiter = new DeviceLinkOwnershipArbiter({
    getLock: lock, onDemote: () => client.stop(),
    onAcquire() {
      startSharedTaskRuntime({ client: client as never, changed: vi.fn(), revoke: vi.fn(), ready: wiring.ready });
      client.start();
    },
  });
  const ready = vi.fn(async () => { expect(writer.isHeld()).toBe(true); });
  const teardown = vi.fn(() => client.stop());
  const stopped = vi.fn(() => teardown.mock.calls.length === 1);
  const available = () => false;
  const online = () => true;
  const wiring = createDesktopSharedTaskWiring(arbiter, {
    profile: () => profile, current: () => state.owner === 'alice', daemon: () => daemon,
    link: client, teardown, stopped, ready, online, available,
    retireDirect: direct?.retireDesktopDirectRuntime ?? (stop => stop()),
  });
  bindSharedTaskCommands(wiring.run, () => wiring.allowed() && arbiter.isStandby(), wiring.hasWriter);
  registerSharedTaskIpc(available, online, ready);
  wiring.start();
  cleanup.push(() => {
    if (arbiter.isOwner()) void arbiter.stop();
    client.stop();
    writer.release();
    sql.close();
    rmSync(profile, { recursive: true, force: true });
  });
  const preflight = vi.fn(async () => { expect(writer.isHeld()).toBe(true); });
  const guard = vi.fn(() => { expect(state.owner).toBe('alice'); });
  const retire = () => retireDeviceLinkForSharedTasks(guard, preflight);
  const contender = () => execFileSync(process.execPath, ['-e', `
    const db = new (require('better-sqlite3'))(process.argv[1], { timeout: 0 });
    try { db.exec('BEGIN EXCLUSIVE'); process.stdout.write('owned'); }
    catch (e) { process.stdout.write(e.code); } finally { db.close(); }
  `, file], { encoding: 'utf8' });
  return { profile, arbiter, wiring, writer, lock, ready, retire, preflight, guard, daemon, teardown, stopped, contender };
}

const invoke = (name: string, raw: unknown) => state.handlers.get(name)!({}, raw);
const setting = () => invoke(SHARED_TASK_ACCOUNT_CHANNEL, { action: 'settings', guestDelegation: true });
const command = { action: 'state', sessionId: 'task' } as const;

it('client startup never takes the lock, restarts the daemon or registers local commands', async () => {
  setHostClientMode(true);
  const f = fixture();
  expect(state.handlers.size).toBe(0);
  setHostClientMode(false);
  f.wiring.start();
  expect(f.wiring.allowed()).toBe(false);
  await expect(f.retire()).rejects.toThrow();
  await f.wiring.quit();
  expect(f.lock).not.toHaveBeenCalled();
  expect(f.daemon.revokeEdgeAndWait).not.toHaveBeenCalled();
});

it('ordinary quit first invalidates the exit entry', async () => {
  const f = fixture();
  await f.wiring.quit();
  await expect(f.retire()).rejects.toThrow();
  expect(f.preflight).not.toHaveBeenCalled();
  expect(f.writer.isHeld()).toBe(false);
});

it.each(['device', 'database', 'owner', 'replacement', 'daemon', 'unconfirmed', 'still connected', 'preflight'])(
  'retains the original writer on %s failure', async reason => {
    const f = fixture();
    f.preflight.mockImplementationOnce(async () => {
      if (reason === 'replacement') f.daemon.currentConnectionEpoch++;
      if (reason === 'device') state.device = 'new';
      if (reason === 'database') state.db.clientEpoch++;
      if (reason === 'owner') state.owner = 'other';
    });
    if (reason === 'preflight') f.preflight.mockRejectedValueOnce(Error('invalid vault'));
    if (reason === 'unconfirmed') f.daemon.revokeEdgeAndWait.mockResolvedValue({ status: 'pending_reconcile' });
    if (reason === 'daemon') f.daemon.revokeEdgeAndWait.mockImplementation(async () => {
      f.daemon.currentConnectionEpoch++;
      return { status: 'confirmed' };
    });
    if (reason === 'still connected') f.daemon.currentEdgeState.connected = true;
    await expect(f.retire()).rejects.toThrow();
    expect(f.writer.isHeld()).toBe(true);
    if (reason === 'replacement') expect(f.daemon.revokeEdgeAndWait).not.toHaveBeenCalled();
    if (reason !== 'still connected') expect(f.teardown).not.toHaveBeenCalled();
  });

it.each(['host IPC', 'account IPC', 'agent'])('waits for the admitted %s command under lock', async kind => {
  const f = fixture();
  const gate = Promise.withResolvers<void>();
  f.preflight.mockRejectedValueOnce(Error('vault'));
  await expect(f.retire()).rejects.toThrow('vault');
  const agent = captureDesktopSharedTaskCommand('task', f.guard);
  await expect(agent(command)).resolves.toEqual({ available: false, detail: null });
  if (kind === 'account IPC') state.write.mockReturnValueOnce(gate.promise);
  else f.ready.mockReturnValueOnce(gate.promise);
  const task = kind === 'agent' ? agent(command) : kind === 'host IPC' ? invoke(SHARED_TASK_HOST_CHANNEL, command) : setting();
  const done = Promise.allSettled([task]);
  await turn();
  if (kind === 'account IPC') expect(state.write).toHaveBeenCalledOnce();
  else expect(f.ready).toHaveBeenCalledTimes(2);
  const retiring = f.retire();
  const result = Promise.allSettled([retiring]);
  await turn();
  expect(f.daemon.revokeEdgeAndWait).not.toHaveBeenCalled();
  expect(f.writer.isHeld()).toBe(true);
  await expect(setting()).rejects.toThrow();
  gate.resolve();
  await done;
  expect((await result)[0].status).toBe(kind === 'agent' ? 'rejected' : 'fulfilled');
  if (kind === 'agent') expect(f.writer.isHeld()).toBe(true);
});

const events = () => ({ closed: vi.fn(), open: vi.fn(), drained: vi.fn(), message: vi.fn() });
class Peer {
  signalingState = 'stable';
  iceGatheringState = 'complete';
  localDescription?: unknown;
  createDataChannel() { return { label: 'device-link-v1', ordered: true, maxRetransmits: null, maxPacketLifeTime: null, close: vi.fn() }; }
  async createOffer() { return { type: 'offer', sdp: 'offer' }; }
  async setLocalDescription(value: unknown) { this.localDescription = value; }
  close() { this.signalingState = 'closed'; }
}

it.each(['missing promise', 'throw', 'reject', 'not closed'])('denies executor proof on %s', async reason => {
  vi.stubGlobal('RTCPeerConnection', Peer);
  const session = createDirectRtcRuntime(pc => () => {
    if (reason !== 'not closed') pc.close();
    if (reason === 'throw') throw Error('failed');
    if (reason === 'reject') return Promise.reject(Error('failed'));
    return reason === 'missing promise' ? undefined : Promise.resolve();
  }).create('original', events());
  session.close();
  await expect((session as unknown as TransportCloseReceipt).executorClosed).rejects.toThrow();
});

it('preserves the 800ms final statistics budget and closes the physical peer', async () => {
  vi.useFakeTimers();
  const close = vi.fn();
  const finish = createRtcTrafficObserver(vi.fn()).observe({ getStats: () => new Promise(vi.fn()), close } as never);
  const pending = finish();
  await vi.advanceTimersByTimeAsync(799);
  expect(close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await pending;
  expect(close).toHaveBeenCalledTimes(1);
});

it('hands off once only after physical close and an authenticated original executor receipt', async () => {
  const stats = Promise.withResolvers<Map<string, never>>();
  const physical = vi.fn();
  vi.stubGlobal('RTCPeerConnection', class extends Peer {
    getStats() { return stats.promise; }
    close() { super.close(); physical(); }
  });
  const { desktopDirectRuntime } = directLink;
  const f = fixture(directLink);
  const traffic = createRtcTrafficObserver(vi.fn());
  const sender = state.sender;
  const received = Promise.withResolvers<DirectRuntimeEvent>();
  const deliver = (payload: unknown, origin = sender, frame = sender.mainFrame) =>
    state.handlers.get(DIRECT_LINK_LOCAL.EVENT)!({ sender: origin, senderFrame: frame }, payload);
  const host = createDirectRuntimeHost(createDirectRtcRuntime(traffic.observe), event => {
    if (event.type === 'executor-close') received.resolve(event);
    else deliver(event);
  });
  sender.send.mockImplementation((_channel: string, request: DirectRuntimeCommand) => void host.command(request));
  state.finish.mockImplementation((_sender, destroy) => void traffic.finish(host.dispose).then(destroy));
  const session = desktopDirectRuntime.create('original', events());
  await session.offer();
  const closing = f.retire();
  const outcome = vi.fn();
  void closing.then(outcome, outcome);
  await turn();
  expect(f.preflight).toHaveBeenCalledTimes(2);
  expect(f.daemon.revokeEdgeAndWait).toHaveBeenCalledWith('disabled', { receipt: true });
  expect(f.contender()).toBe('SQLITE_BUSY');
  expect(physical).not.toHaveBeenCalled();
  expect(() => desktopDirectRuntime.create('late', events())).toThrow();
  const begin = performance.now();
  await delay(Number(process.env.CINDY_TEST_DISCONNECT_DELAY_MS) || 1);
  process.stdout.write('retirement delay ms=' + (performance.now() - begin).toFixed(3) + '\n');
  stats.resolve(new Map<string, never>());
  const proof = await received.promise;
  expect(physical).toHaveBeenCalledOnce();
  expect(proof).toMatchObject({ type: 'executor-close', confirmed: true });
  state.receive.mockClear();
  deliver({ type: 'open', connection: 'original' });
  expect(state.receive).not.toHaveBeenCalled();
  expect(() => deliver(proof, { ...sender })).toThrow();
  deliver(proof, sender, {});
  deliver({ ...proof, id: 'wrong' });
  deliver({ ...proof, connection: 'another' });
  await turn();
  expect(outcome).not.toHaveBeenCalled();
  expect(state.destroyed).not.toHaveBeenCalled();
  deliver(proof);
  const receipt = await closing;
  receipt.assertSurrendered();
  expect(state.destroyed).toHaveBeenCalledOnce();
  expect(f.contender()).toBe('owned');
  f.wiring.start();
  expect(f.arbiter.isOwner()).toBe(false);
  state.generation++;
  expect(receipt.assertSurrendered).toThrow();
});

it.each(['retiring', 'suspended', 'proof first', 'negative', 'missing', 'wrong generation'])(
  'checks executor receipts across window generations under the writer lock: %s',
  async scenario => {
    // reset-modules: 模拟重新启动，上一进程的直连桥已经不可逆退役。
    vi.resetModules();
    vi.useFakeTimers();
    const direct = await import('../directLink');
    const f = fixture(direct);
    const runtime = direct.desktopDirectRuntime;
    const deliver = (sender: typeof state.sender, payload: DirectRuntimeEvent, senderFrame = sender.mainFrame) =>
      state.handlers.get(DIRECT_LINK_LOCAL.EVENT)!({ sender, senderFrame }, payload);
    const open = async () => {
      state.retiring = false;
      const sender = state.sender = { mainFrame: {}, send: vi.fn(), isDestroyed: vi.fn(() => false) };
      let id = '';
      sender.send.mockImplementation((_channel: string, request: DirectRuntimeCommand) => {
        if (request.action !== 'offer') return;
        id = request.id;
        deliver(sender, { type: 'reply', id, ok: true, value: 'offer' });
      });
      await runtime.create('same-peer', events()).offer();
      return { sender, proof: { type: 'executor-close', id, connection: 'same-peer', confirmed: true } as const };
    };
    state.finish.mockImplementation((_sender, finish) => finish());
    const first = await open();
    if (scenario === 'proof first') {
      let finishTraffic!: () => void;
      state.finish.mockImplementationOnce((_sender, finish) => { finishTraffic = finish; });
      runtime.suspend?.();
      deliver(first.sender, first.proof);
      finishTraffic();
      const next = await open();
      const closing = expect(f.retire()).resolves.toHaveProperty('assertSurrendered');
      await vi.advanceTimersByTimeAsync(1);
      deliver(next.sender, next.proof);
      await vi.advanceTimersByTimeAsync(10_001);
      await closing;
      expect(f.contender()).toBe('owned');
      return;
    }
    if (scenario === 'retiring') {
      const rejected = expect(f.retire()).rejects.toThrow('DISCONNECT_TIMEOUT');
      await vi.advanceTimersByTimeAsync(10_001);
      await rejected;
      expect(state.destroyed).toHaveBeenCalledOnce();
      expect(f.writer.isHeld()).toBe(true);
      return;
    }
    runtime.suspend?.();
    runtime.suspend?.();
    const second = await open();
    const closing = f.retire();
    const outcome = vi.fn();
    void closing.then(outcome, outcome);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.destroyed).not.toHaveBeenCalled();
    deliver(first.sender, second.proof);
    deliver(second.sender, first.proof);
    deliver(first.sender, first.proof, {});
    deliver(first.sender, { ...first.proof, connection: 'other' });
    if (scenario !== 'wrong generation') deliver(second.sender, second.proof);
    if (scenario === 'wrong generation') deliver(first.sender, first.proof);
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).not.toHaveBeenCalled();
    expect(f.writer.isHeld()).toBe(true);
    if (scenario === 'suspended') {
      deliver(first.sender, first.proof);
      await vi.advanceTimersByTimeAsync(10_001);
      (await closing).assertSurrendered();
      expect(f.contender()).toBe('owned');
    } else {
      if (scenario === 'negative') deliver(first.sender, { ...first.proof, confirmed: false });
      if (scenario === 'missing') {
        await vi.advanceTimersByTimeAsync(998);
        expect(outcome).toHaveBeenCalledOnce();
        expect(() => deliver(first.sender, first.proof)).toThrow('untrusted');
      }
      await vi.advanceTimersByTimeAsync(10_001);
      await expect(closing).rejects.toThrow(scenario === 'wrong generation' ? 'DISCONNECT_TIMEOUT' : 'DISCONNECT_UNVERIFIED');
      expect(f.contender()).toBe('SQLITE_BUSY');
      expect(f.writer.isHeld()).toBe(true);
    }
    expect(state.destroyed).toHaveBeenCalledTimes(2);
  },
);

it('recovers from a transient dial failure via openLinkWebSocket executorClosed and publishes a verified #19744 receipt', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const target = realpathSync.native(mkdtempSync(join(tmpdir(), 's408a-target-')));
  const opened = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  let attempts = 0;
  try {
    const url = 'ws://127.0.0.1:' + (server.address() as AddressInfo).port;
    const f = fixture(undefined, {
      getToken: async () => 'token-alice',
      getWsUrl: () => url,
      timing: { reconnectBaseMs: 5, reconnectMaxMs: 5 },
      createWebSocket: async (targetUrl, headers) => {
        if (++attempts === 1) throw new Error('ECONNRESET');
        const ws = await openLinkWebSocket('device-link', targetUrl, { headers });
        ws.once('open', opened.resolve);
        ws.once('close', closed.resolve);
        return ws;
      },
    });
    await opened.promise;
    expect(attempts).toBe(2);
    expect(f.contender()).toBe('SQLITE_BUSY');
    const surrender = await f.retire();
    await closed.promise;
    expect(f.contender()).toBe('owned');
    const published = withSharedRetirement(f.profile, target, {
      id: 'nonce-1', boot: 'boot-1', owner: 'alice', generation: 2,
    }, surrender);
    expect(typeof published.shared).toBe('string');
    const binder = sharedRetirementBinder(f.profile, target, published, () => {}, owner => {
      const check = new Database(retiredWriterPath(f.profile, owner), { timeout: 0, fileMustExist: true });
      try { check.exec('BEGIN EXCLUSIVE'); } finally { check.close(); }
    });
    expect(binder).toBeTypeOf('function');
    const verified = binder!({ profile: target, assertCurrent() {}, release() {} }, () => ({
      profile: target, owner: 'alice', ownerGeneration: 9, dbEpoch: 11, deviceId: 'desktop', realm: 'global',
    }));
    verified.assertCurrent();
    state.generation++;
    expect(() => withSharedRetirement(f.profile, target, {
      id: 'nonce-2', boot: 'boot-1', owner: 'alice', generation: 2,
    }, surrender)).toThrow();
  } finally {
    for (const ws of server.clients) ws.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(target, { recursive: true, force: true });
  }
});

it('retains the writer lock when an in-flight createWebSocket rejects during retirement', async () => {
  const started = Promise.withResolvers<void>();
  const failDial = Promise.withResolvers<never>();
  const f = fixture(undefined, {
    getToken: async () => 'token-alice',
    getWsUrl: () => 'ws://127.0.0.1:1',
    createWebSocket: () => {
      started.resolve();
      return failDial.promise;
    },
  });
  await started.promise;
  const retiring = f.retire();
  const outcome = Promise.allSettled([retiring]);
  await turn();
  failDial.reject(new Error('ECONNREFUSED'));
  const [settled] = await outcome;
  expect(settled.status).toBe('rejected');
  expect((settled as PromiseRejectedResult).reason).toMatchObject({ message: 'DISCONNECT_UNVERIFIED' });
  expect(f.writer.isHeld()).toBe(true);
  expect(f.contender()).toBe('SQLITE_BUSY');
});

it('refuses retirement and retains the writer lock when a socket lacks executorClosed proof', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const opened = Promise.withResolvers<void>();
  try {
    const url = 'ws://127.0.0.1:' + (server.address() as AddressInfo).port;
    const f = fixture(undefined, {
      getToken: async () => 'token-alice',
      getWsUrl: () => url,
      createWebSocket: async (targetUrl, headers) => {
        const ws = new WebSocket(targetUrl, { headers });
        ws.once('open', opened.resolve);
        return ws;
      },
    });
    await opened.promise;
    await expect(f.retire()).rejects.toThrow('DISCONNECT_UNVERIFIED');
    expect(f.writer.isHeld()).toBe(true);
    expect(f.contender()).toBe('SQLITE_BUSY');
  } finally {
    for (const ws of server.clients) ws.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it.each(['host', 'account'])('reports local standby if the writer is lost while %s awaits the relay', async kind => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const f = fixture();
  const started = Promise.withResolvers<void>();
  const relay = Promise.withResolvers<void>();
  bindSharedTaskCommands(f.wiring.run, () => f.wiring.allowed() && f.arbiter.isStandby());
  registerSharedTaskIpc(() => false, () => f.arbiter.isOwner(), async () => {
    started.resolve();
    await relay.promise;
  });
  const result = kind === 'host'
    ? invoke(SHARED_TASK_HOST_CHANNEL, command)
    : invoke(SHARED_TASK_ACCOUNT_CHANNEL, { action: 'owned' });
  const receipt = Promise.allSettled([result]);
  try {
    await started.promise;
    expect(f.arbiter.isOwner()).toBe(true);
    expect(f.arbiter.isStandby()).toBe(false);
    f.writer.release();
    vi.advanceTimersByTime(DEFAULT_LOCK_RETRY_MS);
    expect(f.arbiter.isOwner()).toBe(false);
    expect(f.arbiter.isStandby()).toBe(true);
    relay.resolve();
    expect((await receipt)[0]).toMatchObject({ status: 'rejected', reason: { code: 'DEVICE_LINK_STANDBY' } });
  } finally {
    relay.resolve();
    await f.arbiter.stop();
    vi.useRealTimers();
  }
});

it('reads the saved guest delegation setting without a writer when neither owner nor standby', async () => {
  const f = fixture();
  state.savedSettings = { sharedTaskGuestDelegation: true };
  await f.arbiter.stop();
  expect(f.arbiter.isOwner()).toBe(false);
  expect(f.arbiter.isStandby()).toBe(false);
  await expect(invoke(SHARED_TASK_ACCOUNT_CHANNEL, { action: 'settings' })).resolves.toEqual({ guestDelegation: true });
  await expect(setting()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(state.write).not.toHaveBeenCalled();
  await expect(invoke(SHARED_TASK_ACCOUNT_CHANNEL, { action: 'owned' })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
});
