import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import {
  HostStopDrainError,
  remoteEdgeHandoffAllowed,
  settleHostRemoteDaemonStop,
  type HostStopOwner,
} from '../agent/hostStopCore.ts';
import { createOwnerBoundaryStop } from '../agent/owner-boundary.ts';
import { finishHostShutdown, MAC_SHUTDOWN_CUT_REQUESTS_MS } from '../finish-host-shutdown.ts';
import { createHostServer } from '../server.mjs';
import { assembleHostStop, finishHostStop } from './host-stop.ts';
import {
  WINDOWS_SHUTDOWN_NATIVE_WATCHER_ENV,
  WINDOWS_SHUTDOWN_REQUEST_GRACE_MS,
  wireHostWindowsShutdown,
  type WindowsShutdownEventSource,
} from './windows-shutdown.ts';

const token = 'synthetic-stop-token';
const instanceId = 'synthetic-stop-instance';
const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
const openGates = { authClosed: false, authenticated: true, identityReady: true, boundaryPending: false, ownershipLost: false };

function signals() {
  const listeners = new Map<string, () => void>();
  return {
    once(event: 'SIGINT' | 'SIGTERM', listener: () => void) { listeners.set(event, listener); },
    emit(event: 'SIGINT' | 'SIGTERM') { listeners.get(event)?.(); },
  };
}

async function receiver(t: TestContext, deps: Record<string, unknown> = {}) {
  const owners: HostStopOwner[] = [];
  const started = Promise.withResolvers<HostStopOwner>();
  const target = signals();
  const ownership = new AbortController();
  const hostStop = assembleHostStop(owner => { owners.push(owner); started.resolve(owner); }, target, ownership.signal);
  const server = createHostServer({ token, instanceId, claimStop: hostStop.claimStop, ...deps });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const stop = async (body: Record<string, unknown>) => {
    const reply = await fetch(origin + '/control/stop', { method: 'POST', headers, body: JSON.stringify({ instanceId, ...body }) });
    return { status: reply.status, body: await reply.json() as unknown };
  };
  return { owners, started: started.promise, target, ownership, hostStop, server, origin, stop };
}

for (const [body, intent] of [[{}, 'user'], [{ reason: 'user' }, 'user'], [{ reason: 'uninstall' }, 'uninstall']] as const) {
  test(`a checked stop ${JSON.stringify(body)} reaches the stop owner as ${intent} and never qualifies for remote edge handoff`, async t => {
    const host = await receiver(t);
    assert.deepEqual(await host.stop(body), { status: 202, body: { stopping: true } });
    const owner = await host.started;
    assert.deepEqual(owner, { source: 'control', intent, handoff: false });
    assert.equal(remoteEdgeHandoffAllowed(owner, openGates), false);
    host.target.emit('SIGTERM');
    host.ownership.abort();
    assert.equal(host.owners.length, 1);
  });
}

for (const body of [{ upgrade: true }, { upgrade: true, reason: 'upgrade' }] as const) {
  test(`a checked upgrade stop ${JSON.stringify(body)} qualifies for remote edge handoff only while all security gates stay open`, async t => {
    const host = await receiver(t);
    assert.deepEqual(await host.stop(body), { status: 202, body: { stopping: true } });
    const owner = await host.started;
    assert.deepEqual(owner, { source: 'control', intent: 'upgrade', handoff: true });
    assert.equal(remoteEdgeHandoffAllowed(owner, openGates), true);
    for (const gate of ['authClosed', 'boundaryPending', 'ownershipLost', 'revocationInProgress'] as const) {
      assert.equal(remoteEdgeHandoffAllowed(owner, { ...openGates, [gate]: true }), false, gate);
    }
    for (const gate of ['authenticated', 'identityReady'] as const) {
      assert.equal(remoteEdgeHandoffAllowed(owner, { ...openGates, [gate]: false }), false, gate);
    }
    host.target.emit('SIGTERM');
    host.ownership.abort();
    assert.equal(host.owners.length, 1);
  });
}

test('contradictory or unclassifiable stop bodies are refused before any stop is claimed', async t => {
  const host = await receiver(t);
  for (const body of [{ upgrade: true, reason: 'uninstall' }, { upgrade: true, reason: 'user' }, { upgrade: false, reason: 'upgrade' },
    { upgrade: 'true' }, { reason: 'restart' }, { reason: null }]) {
    assert.deepEqual(await host.stop(body), { status: 400, body: { error: 'stop_intent_conflict' } }, JSON.stringify(body));
  }
  assert.equal(host.owners.length, 0);
  assert.deepEqual(await host.stop({ upgrade: false }), { status: 202, body: { stopping: true } });
  assert.deepEqual(await host.started, { source: 'control', intent: 'user', handoff: false });
});

test('an accepted uninstall owns the stop even when SIGTERM lands before its reply has finished', async t => {
  const host = await receiver(t);
  const claim = host.hostStop.claimStop('uninstall');
  assert.equal(claim.status, 'accepted');
  assert.deepEqual(await host.stop({ upgrade: true }), { status: 409, body: { error: 'stop_intent_conflict' } });
  assert.deepEqual(await host.stop({ reason: 'user' }), { status: 409, body: { error: 'stop_intent_conflict' } });
  assert.equal(host.owners.length, 0);
  host.target.emit('SIGTERM');
  const owner = await host.started;
  assert.deepEqual(owner, { source: 'control', intent: 'uninstall', handoff: false });
  assert.equal(remoteEdgeHandoffAllowed(owner, openGates), false);
  if (claim.status === 'accepted') claim.start();
  assert.deepEqual(await host.stop({ reason: 'uninstall' }), { status: 202, body: { stopping: true } });
  assert.deepEqual(await host.stop({ upgrade: true }), { status: 503, body: { error: 'host_stopping' } });
  assert.equal(host.owners.length, 1);
});

test('a duplicate request with the same intent joins the pending owner, and a withdrawn claim frees the slot', async t => {
  const host = await receiver(t);
  const abandoned = host.hostStop.claimStop('upgrade');
  assert.equal(abandoned.status, 'accepted');
  if (abandoned.status === 'accepted') abandoned.withdraw();
  const pending = host.hostStop.claimStop('uninstall');
  assert.equal(pending.status, 'accepted');
  assert.deepEqual(await host.stop({ reason: 'uninstall' }), { status: 202, body: { stopping: true } });
  assert.deepEqual(await host.started, { source: 'control', intent: 'uninstall', handoff: false });
  if (pending.status === 'accepted') { pending.withdraw(); pending.start(); }
  assert.equal(host.owners.length, 1);
});

async function deliverThroughHandler(server: ReturnType<typeof createHostServer>, body: Record<string, unknown>, closeWhileReading: boolean) {
  const response = Object.assign(new EventEmitter(), {
    destroyed: false, closed: false, status: 0,
    setHeader() {}, writeHead(status: number) { this.status = status; }, end() {},
  });
  const hangUp = () => { response.destroyed = response.closed = true; response.emit('close'); };
  const request = Object.assign(new EventEmitter(), {
    method: 'POST', url: '/control/stop',
    headers: { host: '127.0.0.1:43210', authorization: 'Bearer ' + token },
    socket: { localPort: 43210, remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify({ instanceId, ...body }));
      if (closeWhileReading) hangUp();
    },
  });
  await (server.listeners('request')[0] as (request: unknown, response: unknown) => Promise<void>)(request, response);
  return { response, hangUp };
}

test('a stop whose reply closed while its body was read claims nothing, so later stops and signals keep their own intent', async t => {
  const host = await receiver(t);
  const early = await deliverThroughHandler(host.server, { reason: 'user' }, true);
  assert.equal(early.response.status, 0);
  assert.equal(host.hostStop.claimStop('upgrade').status, 'accepted');
  assert.equal(host.owners.length, 0);

  const signalled = await receiver(t);
  await deliverThroughHandler(signalled.server, { reason: 'uninstall' }, true);
  signalled.target.emit('SIGTERM');
  assert.deepEqual(await signalled.started, { source: 'sigterm', intent: null, handoff: true });

  const held = await receiver(t);
  const pending = held.hostStop.claimStop('user');
  await deliverThroughHandler(held.server, { reason: 'user' }, true);
  await deliverThroughHandler(held.server, { upgrade: true }, true);
  assert.equal(held.hostStop.claimStop('upgrade').status, 'conflict');
  if (pending.status === 'accepted') pending.start();
  assert.deepEqual(await held.started, { source: 'control', intent: 'user', handoff: false });

  const delivered = await receiver(t);
  const late = await deliverThroughHandler(delivered.server, { reason: 'user' }, false);
  assert.equal(late.response.status, 202);
  late.hangUp();
  assert.equal(delivered.hostStop.claimStop('upgrade').status, 'accepted');
  assert.equal(delivered.owners.length, 0);
});

test('an idle SIGTERM keeps its own handoff eligibility while SIGINT, ownership loss and internal stops never gain it', async t => {
  const sigterm = await receiver(t);
  sigterm.target.emit('SIGTERM');
  const owner = await sigterm.started;
  assert.deepEqual(owner, { source: 'sigterm', intent: null, handoff: true });
  assert.equal(remoteEdgeHandoffAllowed(owner, openGates), true);
  for (const gate of ['authClosed', 'boundaryPending', 'ownershipLost'] as const)
    assert.equal(remoteEdgeHandoffAllowed(owner, { ...openGates, [gate]: true }), false, gate);
  for (const gate of ['authenticated', 'identityReady'] as const)
    assert.equal(remoteEdgeHandoffAllowed(owner, { ...openGates, [gate]: false }), false, gate);
  assert.deepEqual(await sigterm.stop({ upgrade: true }), { status: 503, body: { error: 'host_stopping' } });

  const sigint = await receiver(t);
  sigint.target.emit('SIGINT');
  sigint.target.emit('SIGTERM');
  assert.deepEqual(await sigint.started, { source: 'sigint', intent: null, handoff: false });
  assert.equal(sigint.owners.length, 1);

  const lost = await receiver(t);
  lost.ownership.abort();
  lost.target.emit('SIGTERM');
  assert.deepEqual(await lost.started, { source: 'ownership', intent: null, handoff: false });

  const internal = await receiver(t);
  internal.hostStop.stop();
  internal.target.emit('SIGTERM');
  assert.deepEqual(await internal.started, { source: 'internal', intent: null, handoff: false });
  assert.equal(internal.owners.length, 1);
});

function terminalPorts(t: TestContext, server: Parameters<typeof finishHostShutdown>[1], overrides: Partial<{
  finishClean(): Promise<void>; closeAfter(): Promise<void>; ownershipLost(): boolean; cutRequestsAfterMs: number;
}> = {}) {
  const calls = { clean: 0, closed: 0, errors: [] as string[], failed: 0, released: 0 };
  const ports = {
    shutdown: () => finishHostShutdown(createOwnerBoundaryStop({ beginStop() {} }), server, {
      async handoff() {}, async prepare() {}, async dispose() {}, async stopProxy() {}, closeResources() {},
      releaseService() { calls.released++; }, cutRequestsAfterMs: overrides.cutRequestsAfterMs,
    }),
    finishClean: overrides.finishClean ?? (async () => { calls.clean++; }),
    closeAfter: overrides.closeAfter ?? (async () => { calls.closed++; }),
    ownershipLost: overrides.ownershipLost ?? (() => false),
  };
  const report = { error(message: string) { calls.errors.push(message); }, fail() { calls.failed++; } };
  t.after(() => server.closeAllConnections());
  return { calls, ports, report };
}

async function businessInFlight(t: TestContext) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const host = await receiver(t, { async listSessions() { entered.resolve(); await release.promise; return []; } });
  const business = fetch(host.origin + '/sessions', { headers: { authorization: 'Bearer ' + token } });
  t.after(async () => { release.resolve(); await Promise.allSettled([business]); });
  await entered.promise;
  return { ...host, release: release.resolve, business };
}

test('a request still running at the drain deadline fails the stop, skips the clean record and cannot flip to success later', { timeout: 5000 }, async t => {
  const host = await businessInFlight(t);
  const { calls, ports, report } = terminalPorts(t, host.server);
  const owner: HostStopOwner = { source: 'control', intent: 'upgrade', handoff: false };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const settled = finishHostStop(owner, ports, report);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(4_999);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.closed, 0);
  t.mock.timers.tick(1);
  const outcome = await settled;
  t.mock.timers.reset();
  assert.equal(outcome.status, 'failed');
  assert.ok(outcome.errors[0] instanceof AggregateError);
  assert.ok((outcome.errors[0] as AggregateError).errors.some(error => error instanceof HostStopDrainError));
  assert.deepEqual({ clean: calls.clean, closed: calls.closed, failed: calls.failed, released: calls.released }, { clean: 0, closed: 1, failed: 1, released: 1 });
  assert.deepEqual(calls.errors, ['cindy-host shutdown failed: Host shutdown did not complete cleanly']);
  host.release();
  await Promise.allSettled([host.business]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(outcome.status, 'failed');
  assert.ok(Object.isFrozen(outcome));
  assert.equal(calls.clean, 0);
  assert.equal(calls.failed, 1);
});

test('a request that finishes one tick before the drain deadline completes the stop and records the clean exit once', { timeout: 5000 }, async t => {
  const host = await businessInFlight(t);
  const { calls, ports, report } = terminalPorts(t, host.server);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const settled = finishHostStop({ source: 'sigterm', intent: null, handoff: true }, ports, report);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(4_999);
  host.release();
  assert.equal((await host.business).status, 200);
  const outcome = await settled;
  t.mock.timers.tick(1);
  t.mock.timers.reset();
  assert.equal(outcome.status, 'completed');
  assert.deepEqual({ clean: calls.clean, closed: calls.closed, failed: calls.failed }, { clean: 1, closed: 1, failed: 0 });
  assert.deepEqual(calls.errors, []);
});

for (const ends of [true, false]) {
  test(`a Mac shutdown disconnects an unfinished request after half a second and ${ends ? 'records the clean exit once it has ended' : 'still leaves no record when it never ends'}`, { timeout: 5000 }, async t => {
    const host = await businessInFlight(t);
    const { calls, ports, report } = terminalPorts(t, host.server, { cutRequestsAfterMs: MAC_SHUTDOWN_CUT_REQUESTS_MS });
    const cut = Promise.withResolvers<void>();
    host.business.catch(() => { if (ends) host.release(); cut.resolve(); });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const settled = finishHostStop({ source: 'sigterm', intent: null, handoff: true }, ports, report);
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(MAC_SHUTDOWN_CUT_REQUESTS_MS);
    await cut.promise;
    if (!ends) t.mock.timers.tick(5_000 - MAC_SHUTDOWN_CUT_REQUESTS_MS);
    assert.equal((await settled).status, ends ? 'completed' : 'failed');
    t.mock.timers.reset();
    assert.deepEqual({ clean: calls.clean, closed: calls.closed }, { clean: ends ? 1 : 0, closed: 1 });
  });
}

test('clean-record and release failures fail the stop with the first error kept and no unhandled rejection', async t => {
  const host = await receiver(t);
  const checkpoint = new Error('checkpoint failed');
  const release = new Error('release failed');
  const { calls, ports, report } = terminalPorts(t, host.server, {
    finishClean: async () => { throw checkpoint; },
    closeAfter: async () => { throw release; },
  });
  const outcome = await finishHostStop({ source: 'control', intent: 'user', handoff: false }, ports, report);
  assert.equal(outcome.status, 'failed');
  assert.deepEqual(outcome.errors, [checkpoint, release]);
  assert.deepEqual(calls.errors, ['cindy-host shutdown failed: checkpoint failed']);
  assert.equal(calls.failed, 1);
});

test('losing profile ownership during a requested stop is an aborted stop, not a completed one', async t => {
  for (const [source, failed] of [['control', 1], ['sigterm', 1], ['ownership', 0]] as const) {
    const host = await receiver(t);
    const { calls, ports, report } = terminalPorts(t, host.server, { ownershipLost: () => true });
    const outcome = await finishHostStop({ source, intent: source === 'control' ? 'upgrade' : null, handoff: false }, ports, report);
    assert.equal(outcome.status, 'aborted', source);
    assert.equal(calls.clean, 0, source);
    assert.equal(calls.closed, 1, source);
    assert.equal(calls.failed, failed, source);
  }
});

test('a stop that waits for idle starts only after the requests already running have finished', { timeout: 5000 }, async t => {
  const host = await businessInFlight(t);
  let answered = 0;
  const stops = [1, 2].map(() => host.stop({ upgrade: true, whenIdle: true }).finally(() => { answered++; }));
  assert.equal((await fetch(host.origin + '/me', { headers: { authorization: 'Bearer ' + token } })).status, 500);
  assert.deepEqual([host.owners.length, answered, host.server.listening], [0, 0, true]);
  host.release();
  assert.equal((await host.business).status, 200);
  for (const reply of await Promise.all(stops)) assert.equal(reply.status, 202);
  assert.deepEqual(await host.started, { source: 'control', intent: 'upgrade', handoff: true });
  assert.deepEqual(await host.server.stopAccepting(), { drained: true });
});

test('a stop that waits for idle gives up after its limit without stopping anything', { timeout: 5000 }, async t => {
  const host = await businessInFlight(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const waiting = Promise.withResolvers<void>();
  const schedule = globalThis.setTimeout;
  const watched = t.mock.method(globalThis, 'setTimeout', (run: () => void, delay?: number) => {
    if (delay === 30_000) waiting.resolve();
    return schedule(run, delay);
  });
  const refused = host.stop({ upgrade: true, whenIdle: true });
  await waiting.promise;
  t.mock.timers.tick(29_999);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(host.owners.length, 0);
  t.mock.timers.tick(1);
  assert.deepEqual(await refused, { status: 409, body: { error: 'host_requests_active' } });
  watched.mock.restore();
  t.mock.timers.reset();
  assert.equal(host.owners.length, 0);
  assert.equal(host.server.listening, true);
  host.release();
  assert.equal((await host.business).status, 200);
  assert.equal((await host.stop({ upgrade: true, whenIdle: true })).status, 202);
  assert.deepEqual(await host.started, { source: 'control', intent: 'upgrade', handoff: true });
});

test('a stop that must not interrupt tasks is refused while one runs or cannot be ruled out', async t => {
  let activity: { busy: boolean } | undefined = { busy: true };
  const host = await receiver(t, { relaunchActivity: { blockingActivity: async () => activity } });
  const request = { reason: 'uninstall', whenIdle: true, unlessBusy: true };
  assert.deepEqual(await host.stop(request), { status: 409, body: { error: 'host_tasks_running' } });
  activity = undefined;
  assert.deepEqual(await host.stop(request), { status: 409, body: { error: 'host_tasks_running' } });
  assert.equal(host.owners.length, 0);
  activity = { busy: false };
  assert.equal((await host.stop(request)).status, 202);
  assert.deepEqual(await host.started, { source: 'control', intent: 'uninstall', handoff: false });

  const signedOut = await receiver(t, { isCleanlySignedOutIdle: () => true });
  assert.equal((await signedOut.stop(request)).status, 202);
});

test('windows-shutdown uses tightened requestGraceMs (1500ms) while ordinary stops keep the default 5000ms grace', { timeout: 5000 }, async t => {
  const host = await businessInFlight(t);
  const calls = { clean: 0, closed: 0, errors: [] as string[], failed: 0 };
  const ports = {
    shutdown: () => finishHostShutdown(createOwnerBoundaryStop({ beginStop() {} }), host.server, {
      requestGraceMs: WINDOWS_SHUTDOWN_REQUEST_GRACE_MS,
      async handoff() {}, async prepare() {}, async dispose() {}, async stopProxy() {}, closeResources() {},
      releaseService() {},
    }),
    finishClean: async () => { calls.clean++; },
    closeAfter: async () => { calls.closed++; },
    ownershipLost: () => false,
  };
  const report = { error(message: string) { calls.errors.push(message); }, fail() { calls.failed++; } };
  t.after(() => host.server.closeAllConnections());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const settled = finishHostStop({ source: 'windows-shutdown', intent: null, handoff: false }, ports, report);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(WINDOWS_SHUTDOWN_REQUEST_GRACE_MS - 1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.closed, 0);
  t.mock.timers.tick(1);
  const outcome = await settled;
  t.mock.timers.reset();
  assert.equal(outcome.status, 'failed');
  assert.equal(calls.clean, 0);
  assert.equal(calls.closed, 1);
  assert.equal(calls.failed, 1);
  host.release();
  await Promise.allSettled([host.business]);
});

test('wireHostWindowsShutdown coordinates single-flight ownership, pending query clean-exit revocation, preemption, and default-off native watcher env gate', async t => {
  let listener: ((raw: unknown) => Promise<unknown>) | undefined;
  const source: WindowsShutdownEventSource = {
    subscribe(onEvent) {
      listener = onEvent as (raw: unknown) => Promise<unknown>;
      return () => { listener = undefined; };
    },
  };
  const ownership = new AbortController();
  const target = signals();
  const drainedOwners: HostStopOwner[] = [];
  const counts = { clean: 0, close: 0, afterClose: 0, errors: [] as string[], failed: 0 };
  const releaseDrain = Promise.withResolvers<void>();
  const drainEntered = Promise.withResolvers<void>();
  const wired = wireHostWindowsShutdown({
    target,
    ownership: ownership.signal,
    source,
    profileOccupancy: {
      signal: ownership.signal,
      async finishCleanShutdown(_remove, assertCanPublish, onIntentionalBarrierRelease) {
        assertCanPublish?.();
        onIntentionalBarrierRelease?.();
        counts.clean++;
      },
      async closeAfterShutdown() { counts.close++; },
    },
    removeEndpoint() {},
    releaseService() {},
    async runDrain(owner) {
      drainedOwners.push(owner);
      drainEntered.resolve();
      await releaseDrain.promise;
    },
    onAfterClose() { counts.afterClose++; },
    report: { error(m) { counts.errors.push(m); }, fail() { counts.failed++; } },
  });

  await listener!({ type: 'query', queryId: 'w-q1', endsSession: false });
  const confirmPromise = listener!({ type: 'confirm', queryId: 'w-q1' });
  await drainEntered.promise;
  assert.equal(wired.claimStop('upgrade').status, 'stopping');
  target.emit('SIGTERM');
  wired.stop();
  releaseDrain.resolve();
  const confirmRes = await confirmPromise as { cleanExitRecorded: boolean; phase: string };
  assert.equal(confirmRes.phase, 'drained');
  assert.equal(confirmRes.cleanExitRecorded, true);
  assert.deepEqual(drainedOwners, [{ source: 'windows-shutdown', intent: null, handoff: false }]);
  assert.deepEqual([counts.clean, counts.close, counts.afterClose, counts.failed], [1, 1, 1, 0]);

  let pendingListener: ((raw: unknown) => Promise<unknown>) | undefined;
  const pendingCounts = { clean: 0, close: 0, failed: 0, drained: 0 };
  const pendingWired = wireHostWindowsShutdown({
    target: signals(),
    source: {
      subscribe(onEvent) {
        pendingListener = onEvent as (raw: unknown) => Promise<unknown>;
        return () => { pendingListener = undefined; };
      },
    },
    profileOccupancy: {
      async finishCleanShutdown() { pendingCounts.clean++; },
      async closeAfterShutdown() { pendingCounts.close++; },
    },
    removeEndpoint() {},
    releaseService() {},
    async runDrain() { pendingCounts.drained++; },
    report: { error() {}, fail() { pendingCounts.failed++; } },
  });
  await pendingListener!({ type: 'query', queryId: 'w-q2', endsSession: false });
  pendingWired.stop();
  await pendingWired.ordinaryStopSettled();
  assert.deepEqual(pendingCounts, { clean: 0, close: 1, failed: 1, drained: 1 });

  let watcherStarted = 0;
  const defaultOff = wireHostWindowsShutdown({
    target: signals(),
    platform: 'win32',
    directoryPinBinary: 'C:\\Cindy\\directory_pin.node',
    env: {},
    loadAddon: () => ({ createShutdownWatcher() { watcherStarted++; return { close() {} }; } }),
    profileOccupancy: {
      async finishCleanShutdown() {},
      async closeAfterShutdown() {},
    },
    removeEndpoint() {},
    releaseService() {},
    async runDrain() {},
    report: { error() {}, fail() {} },
  });
  assert.equal(defaultOff.attachment.mode, 'disabled');
  assert.equal(watcherStarted, 0);

  const optedIn = wireHostWindowsShutdown({
    target: signals(),
    platform: 'win32',
    directoryPinBinary: 'C:\\Cindy\\directory_pin.node',
    env: { [WINDOWS_SHUTDOWN_NATIVE_WATCHER_ENV]: '1' },
    loadAddon: () => ({ createShutdownWatcher() { watcherStarted++; return { close() {} }; } }),
    profileOccupancy: {
      async finishCleanShutdown() {},
      async closeAfterShutdown() {},
    },
    removeEndpoint() {},
    releaseService() {},
    async runDrain() {},
    report: { error() {}, fail() {} },
  });
  t.after(() => optedIn.attachment.dispose());
  assert.equal(optedIn.attachment.mode, 'native-addon');
  assert.equal(watcherStarted, 1);
});

test('a control stop accepted but not yet started does not make a Windows shutdown confirm fail', async t => {
  let listener: ((raw: unknown) => Promise<unknown>) | undefined;
  const drainedOwners: HostStopOwner[] = [];
  const counts = { clean: 0, close: 0, failed: 0, errors: 0 };
  const wired = wireHostWindowsShutdown({
    target: signals(),
    source: {
      subscribe(onEvent) {
        listener = onEvent as (raw: unknown) => Promise<unknown>;
        return () => { listener = undefined; };
      },
    },
    profileOccupancy: {
      async finishCleanShutdown() { counts.clean++; },
      async closeAfterShutdown() { counts.close++; },
    },
    removeEndpoint() {},
    releaseService() {},
    async runDrain(owner) { drainedOwners.push(owner); },
    report: { error() { counts.errors++; }, fail() { counts.failed++; } },
  });
  const claim = wired.claimStop('user');
  assert.equal(claim.status, 'accepted');
  await listener!({ type: 'query', queryId: 'w-held', endsSession: false });
  const confirm = await listener!({ type: 'confirm', queryId: 'w-held' }) as { phase: string; cleanExitRecorded: boolean };
  assert.equal(confirm.phase, 'drained');
  assert.equal(confirm.cleanExitRecorded, true);
  assert.deepEqual(drainedOwners, [{ source: 'windows-shutdown', intent: null, handoff: false }]);
  if (claim.status === 'accepted') { claim.start(); claim.withdraw(); }
  assert.deepEqual(drainedOwners.length, 1);
  assert.deepEqual(counts, { clean: 1, close: 1, failed: 0, errors: 0 });
  assert.equal(wired.claimStop('user').status, 'stopping');
});

test('withdrawing an accepted control stop claim leaves later ordinary stops able to record clean exit', async () => {
  let listener: ((raw: unknown) => Promise<unknown>) | undefined;
  const drainedOwners: HostStopOwner[] = [];
  const counts = { clean: 0, close: 0, afterClose: 0, failed: 0 };
  const wired = wireHostWindowsShutdown({
    target: signals(),
    source: {
      subscribe(onEvent) {
        listener = onEvent as (raw: unknown) => Promise<unknown>;
        return () => { listener = undefined; };
      },
    },
    profileOccupancy: {
      async finishCleanShutdown() { counts.clean++; },
      async closeAfterShutdown() { counts.close++; },
    },
    removeEndpoint() {},
    releaseService() {},
    async runDrain(owner) { drainedOwners.push(owner); },
    onAfterClose() { counts.afterClose++; },
    report: { error() {}, fail() { counts.failed++; } },
  });

  const claim = wired.claimStop('user');
  assert.equal(claim.status, 'accepted');
  await listener!({ type: 'query', queryId: 'w-withdraw', endsSession: false });
  claim.withdraw();
  await listener!({ type: 'cancel', queryId: 'w-withdraw' });

  const nextClaim = wired.claimStop('upgrade');
  assert.equal(nextClaim.status, 'accepted');
  nextClaim.start();
  await wired.ordinaryStopSettled();
  assert.deepEqual(drainedOwners, [{ source: 'control', intent: 'upgrade', handoff: true }]);
  assert.deepEqual(counts, { clean: 1, close: 1, afterClose: 1, failed: 0 });
});

test('upgrade stop waits for in-flight requests to drain before remote edge handoff and revokes if revocation started or drain timed out', { timeout: 5000 }, async t => {
  const host = await businessInFlight(t);
  const events: string[] = [];
  let revocationStartedDuringDrain = false;
  const upgradeOwner: HostStopOwner = { source: 'control', intent: 'upgrade', handoff: true };
  const calls = { clean: 0, closed: 0, failed: 0 };
  const settled = finishHostStop(upgradeOwner, {
    shutdown: () => finishHostShutdown(createOwnerBoundaryStop({ beginStop() {} }), host.server, {
      async handoff() {},
      async prepare() { events.push('prepare'); },
      async afterDrain(errors, drained) {
        events.push(`afterDrain:${drained}`);
        const outcome = await settleHostRemoteDaemonStop({
          owner: upgradeOwner,
          drained,
          gates: () => ({ ...openGates, revocationInProgress: revocationStartedDuringDrain }),
          hasBridge: () => true,
          handoff: () => { events.push('handoff'); return true; },
          retire: async () => { events.push('retire'); return { status: 'confirmed' }; },
        });
        if (outcome === 'failed') errors.push(new Error('Remote daemon revocation failed'));
      },
      async dispose() { events.push('dispose'); },
      async stopProxy() {},
      closeResources() {},
      releaseService() {},
    }),
    finishClean: async () => { calls.clean++; },
    closeAfter: async () => { calls.closed++; },
    ownershipLost: () => false,
  }, { error() {}, fail() { calls.failed++; } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, ['prepare']);
  revocationStartedDuringDrain = true;
  host.release();
  assert.equal((await host.business).status, 200);
  const outcome = await settled;
  assert.equal(outcome.status, 'completed');
  assert.deepEqual(events, ['prepare', 'afterDrain:true', 'retire', 'dispose']);
  assert.deepEqual(calls, { clean: 1, closed: 1, failed: 0 });

  const undrainedOutcome = await settleHostRemoteDaemonStop({
    owner: upgradeOwner,
    drained: false,
    gates: () => openGates,
    hasBridge: () => true,
    handoff: () => assert.fail('undrained stop must not hand off remote edge'),
    retire: async () => ({ status: 'failed' }),
  });
  assert.equal(undrainedOutcome, 'failed');
});

test('non-handoff stops start remote edge revocation immediately in parallel with draining requests and stuck auth refresh', { timeout: 5000 }, async t => {
  for (const owner of [
    { source: 'control', intent: 'uninstall', handoff: false },
    { source: 'windows-shutdown', intent: null, handoff: false },
  ] as const) {
    const host = await businessInFlight(t);
    const stuckAuthRefresh = Promise.withResolvers<void>();
    const revoked = Promise.withResolvers<void>();
    let revokeStarted = false;
    let revokeFinished = false;
    const calls = { clean: 0, closed: 0, failed: 0 };
    const settled = finishHostStop(owner, {
      shutdown: () => finishHostShutdown(createOwnerBoundaryStop({ beginStop() {} }), host.server, {
        requestGraceMs: owner.source === 'windows-shutdown' ? WINDOWS_SHUTDOWN_REQUEST_GRACE_MS : undefined,
        async handoff() {},
        async prepare(errors) {
          const retireInPrepare = (async () => {
            revokeStarted = true;
            revokeFinished = true;
            revoked.resolve();
          })();
          const done = await Promise.allSettled([retireInPrepare, stuckAuthRefresh.promise]);
          errors.push(...done.filter(result => result.status === 'rejected').map(result => result.reason));
        },
        async dispose() {},
        async stopProxy() {},
        closeResources() {},
        releaseService() {},
      }),
      finishClean: async () => { calls.clean++; },
      closeAfter: async () => { calls.closed++; },
      ownershipLost: () => false,
    }, { error() {}, fail() { calls.failed++; } });

    await revoked.promise;
    assert.equal(revokeStarted, true, owner.source);
    assert.equal(revokeFinished, true, owner.source);
    assert.equal(calls.closed, 0, owner.source);

    host.release();
    assert.equal((await host.business).status, 200);
    stuckAuthRefresh.resolve();
    const outcome = await settled;
    assert.equal(outcome.status, 'completed', owner.source);
    assert.deepEqual(calls, { clean: 1, closed: 1, failed: 0 });
  }
});

for (const mode of ['handoff', 'gate-closed-revoke', 'undrained-revoke'] as const) {
  test(`Mac SIGTERM ${mode} settles remote daemon immediately after drain even while offline auth refresh stays stuck past 3s`, { timeout: 5000 }, async t => {
    const host = await businessInFlight(t);
    const stuckAuthRefresh = Promise.withResolvers<void>();
    const settledDaemon = Promise.withResolvers<string>();
    const cut = Promise.withResolvers<void>();
    const sigtermOwner: HostStopOwner = { source: 'sigterm', intent: null, handoff: true };
    let authRefreshDone = false;
    let revocationStartedDuringDrain = false;
    const calls = { clean: 0, closed: 0, failed: 0 };

    host.business.catch(() => {
      if (mode !== 'undrained-revoke') host.release();
      cut.resolve();
    });

    t.mock.timers.enable({ apis: ['setTimeout'] });
    const settled = finishHostStop(sigtermOwner, {
      shutdown: () => finishHostShutdown(createOwnerBoundaryStop({ beginStop() {} }), host.server, {
        cutRequestsAfterMs: MAC_SHUTDOWN_CUT_REQUESTS_MS,
        async handoff() {},
        async prepare(errors) {
          const done = await Promise.allSettled([
            stuckAuthRefresh.promise.then(() => { authRefreshDone = true; }),
          ]);
          errors.push(...done.filter(result => result.status === 'rejected').map(result => result.reason));
        },
        async afterDrain(errors, drained) {
          const result = await settleHostRemoteDaemonStop({
            owner: sigtermOwner,
            drained,
            gates: () => ({ ...openGates, revocationInProgress: revocationStartedDuringDrain }),
            hasBridge: () => true,
            handoff: () => {
              settledDaemon.resolve('handed-off');
              return true;
            },
            retire: async () => {
              settledDaemon.resolve('retired');
              return { status: 'confirmed' };
            },
          });
          if (result === 'failed') errors.push(new Error('Remote daemon revocation failed'));
        },
        async dispose() {},
        async stopProxy() {},
        closeResources() {},
        releaseService() {},
      }),
      finishClean: async () => { calls.clean++; },
      closeAfter: async () => { calls.closed++; },
      ownershipLost: () => false,
    }, { error() {}, fail() { calls.failed++; } });

    await new Promise(resolve => setImmediate(resolve));
    if (mode === 'gate-closed-revoke') revocationStartedDuringDrain = true;

    t.mock.timers.tick(MAC_SHUTDOWN_CUT_REQUESTS_MS);
    await cut.promise;
    if (mode === 'undrained-revoke') {
      t.mock.timers.tick(5_000 - MAC_SHUTDOWN_CUT_REQUESTS_MS);
    }

    const daemonAction = await settledDaemon.promise;
    assert.equal(daemonAction, mode === 'handoff' ? 'handed-off' : 'retired');
    assert.equal(authRefreshDone, false, 'remote daemon stop must not wait for stuck offline auth refresh');

    stuckAuthRefresh.resolve();
    const outcome = await settled;
    t.mock.timers.reset();
    assert.equal(outcome.status, mode === 'undrained-revoke' ? 'failed' : 'completed');
    assert.deepEqual(
      { clean: calls.clean, closed: calls.closed, failed: calls.failed },
      mode === 'undrained-revoke' ? { clean: 0, closed: 1, failed: 1 } : { clean: 1, closed: 1, failed: 0 },
    );
  });
}
