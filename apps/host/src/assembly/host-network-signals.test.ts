import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { eq } from 'drizzle-orm';
import { activeOwnerScopeKey, commitVolatileAppSession, getActiveAppSession } from '../../../desktop/src/main/appSessionState.ts';
import { AgentInputCoordinator } from '../../../desktop/src/main/maker-ipc/agent-input-coordinator.ts';
import { createHardOfflineMemory, HARD_OFFLINE_MEMORY_WINDOW_MS } from '../../../desktop/src/main/maker-ipc/hardOfflineMemoryCore.ts';
import { isHardOfflineFailure, type NetworkRecoveryErrorSignals } from '../../../desktop/src/main/maker-ipc/networkRecoveryAutoResume.ts';
import { createNetworkRecoveryStore } from '../../../desktop/src/main/maker-ipc/networkRecoveryStore.ts';
import type { AgentInputQueuedMessage } from '../../../desktop/src/shared/agentInputQueue.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import {
  getPersistedInputClientIds,
  loadAgentInputQueueSnapshotState,
  saveAgentInputQueueSnapshot,
} from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { getSessionRowSnapshotStrict } from '../../../desktop/src/main/localDb/sessionDispatchSnapshot.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostHardOfflineSignals, createHostRemoteDeviceOnline, type HostSameAccountPresence } from '../agent/hostNetworkSignalsCore.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostNetworkRecoveryAssembly, type HostNetworkRecoveryInputQueue } from './host-network-recovery.ts';
import { createHostNetworkSignalsAssembly } from './host-network-signals.ts';

const SESSION = 'signal-task';
const OTHER = 'signal-other';
const THIRD = 'signal-third';
const OFFLINE_ONLY: NetworkRecoveryErrorSignals = { message: 'upstream request failed', reason: 'acp-request-failed' };
const UNAVAILABLE: NetworkRecoveryErrorSignals = { message: 'Selected model is not available', code: 'MODEL_SELECTION_UNAVAILABLE' };
const UNREACHABLE: NetworkRecoveryErrorSignals = {
  message: '[REMOTE_AGENT_DEVICE_UNREACHABLE] the computer that would run the agent is not reachable',
  code: 'REMOTE_AGENT_DEVICE_UNREACHABLE',
};
const HARD_OFFLINE: NetworkRecoveryErrorSignals = { message: 'getaddrinfo ENOTFOUND api.invalid' };
const quietLog = { info() {}, warn() {} };
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
const item = (clientId: string) => ({
  clientId, text: 'hello', persistedContent: 'hello', chatMessage: { role: 'user', content: 'hello', clientId },
  workingDir: '/p', model: 'fixture', effort: 'medium', permissionMode: 'default', hostAcceptedAtMs: 1,
  createOpts: { agentKind: 'codex', workingDir: '/p', model: 'fixture' },
}) as AgentInputQueuedMessage;

function manualClock(start: number) {
  let now = start;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    random: () => 0,
    setTimer(fn: () => void, delayMs: number) { const id = ++seq; timers.set(id, { at: now + Math.max(0, delayMs), fn }); return id; },
    clearTimer(handle: unknown) { timers.delete(handle as number); },
    async advance(ms: number, settle: () => Promise<void>) {
      const target = now + ms;
      for (;;) {
        const next = [...timers].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!next) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].fn();
        await settle();
      }
      now = target;
      await settle();
    },
  };
}

function fakePresence() {
  const online = new Set<string>();
  const listeners = new Set<(deviceId: string) => void>();
  const everListened: Array<(deviceId: string) => void> = [];
  const presence: HostSameAccountPresence = {
    isOnline: deviceId => online.has(deviceId),
    onPeerOnline(listener) {
      listeners.add(listener);
      everListened.push(listener);
      return () => { listeners.delete(listener); };
    },
  };
  return {
    presence, online, listeners, everListened,
    comeOnline(deviceId: string) {
      online.add(deviceId);
      for (const listener of [...listeners]) listener(deviceId);
    },
  };
}

async function build(t: TestContext) {
  const shared = process.env.XDT_OFFICIAL_SHARED_PROFILE;
  delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
  const root = mkdtempSync(path.join(tmpdir(), 'host-network-signals-'));
  const profile = path.join(root, 'profile');
  mkdirSync(profile, { recursive: true });
  configureHostOwner({ userDataDir: profile, ownerId: 'owner-signals' });
  configureAppDataDir(path.join(root, 'app-data'));
  const previousSession = getActiveAppSession();
  commitVolatileAppSession('cloud', 'owner-signals', true);
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({
    userDataDir: profile, ownerId: 'owner-signals', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
  });
  const database = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => { opened.db.close(); } });
  setCurrentDbClient(database, 'owner-signals');
  for (const id of [SESSION, OTHER, THIRD]) {
    database.drizzle.insert(sessions).values({
      id, source: 'desktop', status: 'active', agentKind: 'codex',
      model: 'fixture', workingDir: root, createdAt: 1, updatedAt: 1,
    }).run();
  }
  const clock = manualClock(Date.now());
  const net = { online: false, probes: 0 };
  const continued: string[] = [];
  const invalidated = new Set<() => void>();
  const stable = new Set<() => void>();
  const holds = new Set<() => void>();
  const link = { current: fakePresence() };
  const running = new Set<string>();
  const nextFailure = new Map<string, NetworkRecoveryErrorSignals>();
  const state = { held: false, boundaryPending: false, seq: 0, ownerSeq: 0 };
  const networkFile = () => path.join(root, 'network', `${encodeURIComponent(activeOwnerScopeKey())}.json`);
  const networkStore = createNetworkRecoveryStore({ filePath: networkFile, scopeKey: activeOwnerScopeKey, log: quietLog });
  const signals = createHostNetworkSignalsAssembly({
    probeUrl: () => 'https://probe.invalid',
    fetch: async () => { net.probes++; if (!net.online) throw new Error('offline'); return { status: 204 }; },
    presence: () => link.current.presence,
    ownerScope: activeOwnerScopeKey,
    isBoundaryPending: () => state.boundaryPending,
    profileHeld: () => state.held,
    onProfileHold: listener => { holds.add(listener); return () => { holds.delete(listener); }; },
    onSessionInvalidated: listener => { invalidated.add(listener); return () => { invalidated.delete(listener); }; },
    onSessionStable: listener => { stable.add(listener); return () => { stable.delete(listener); }; },
    now: clock.now,
  });
  let live!: AgentInputCoordinator;
  const inputQueue: HostNetworkRecoveryInputQueue = {
    orcaCoordinator: () => live,
    isHeldForDesktop: () => state.held,
  };
  const recoveryAssembly = createHostNetworkRecoveryAssembly({
    store: () => networkStore,
    readRow: getSessionRowSnapshotStrict,
    isSharedTaskActive: () => false,
    goalOwnsProbe: async () => false,
    companionShadow: () => null,
    readCompanion: async () => null,
    inputQueue: () => inputQueue,
    userDataDir: () => profile,
    ownerScope: activeOwnerScopeKey,
    isBoundaryPending: () => state.boundaryPending,
    onSessionInvalidated: listener => { invalidated.add(listener); return () => { invalidated.delete(listener); }; },
    onSessionStable: listener => { stable.add(listener); return () => { stable.delete(listener); }; },
    ...signals.network,
    clock,
    log() {},
  });
  const makeCoordinator = (): AgentInputCoordinator => {
    const created: AgentInputCoordinator = new AgentInputCoordinator({
      closeSessionForRebuild: async () => {},
      emitProjection: projection => recoveryAssembly.recovery.noteProjection(projection.sessionId),
      isTurnRunning: id => running.has(id),
      hasPendingInteraction: () => false,
      getAgentKind: () => 'codex' as const,
      getSdkSessionId: async () => undefined,
      createUserMessage: async () => ({}) as never,
      touchUserSend: async (sessionId: string) => {
        database.drizzle.update(sessions).set({ userSendAt: clock.now() }).where(eq(sessions.id, sessionId)).run();
      },
      sendToAgent: async (sessionId, _wire, _create, sendOpts) => {
        database.drizzle.update(sessions).set({ activeTurnStartedAt: clock.now() }).where(eq(sessions.id, sessionId)).run();
        const failure = nextFailure.get(sessionId);
        if (failure) {
          nextFailure.delete(sessionId);
          const message = failure.code && !(failure.message ?? '').includes(`[${failure.code}]`)
            ? `[${failure.code}] ${failure.message ?? failure.code}`
            : (failure.message ?? 'turn failed');
          throw new Error(message);
        }
        const persist = sendOpts.persistUserMessage as { onPersisting?: () => void; onPersisted?: () => unknown } | undefined;
        persist?.onPersisting?.();
        await persist?.onPersisted?.();
        running.add(sessionId);
        continued.push(sessionId);
        return { kind: 'session-dispatch', source: 'test', dispatched: true };
      },
      steerToAgent: async () => {},
      abortSession: async () => {},
      onUserAction: id => recoveryAssembly.recovery.noteUserAction(id),
      hasAssistantProgressAfter: async () => false,
      onNetworkRecoverableError: (sessionId, errSignals, queuedItem, token, sleepHeld) => {
        if (isHardOfflineFailure(errSignals)) signals.network.noteHardOffline();
        recoveryAssembly.recovery.networkRecoverableErrorFor(created)(sessionId, errSignals, queuedItem, token, sleepHeld);
      },
      persistQueueSnapshot: saveAgentInputQueueSnapshot,
      loadQueueSnapshot: sessionId => loadAgentInputQueueSnapshotState(sessionId),
      getPersistedClientIds: getPersistedInputClientIds,
    });
    return created;
  };
  live = makeCoordinator();
  signals.attach(recoveryAssembly.recovery);
  const settle = async () => {
    for (let turn = 0; turn < 6; turn += 1) {
      for (let tick = 0; tick < 10; tick += 1) await flush();
      await networkStore.flush();
    }
  };
  t.after(async () => {
    signals.close();
    recoveryAssembly.close();
    await networkStore.flush();
    clearCurrentDbClient();
    await database.dispose();
    configureHostOwner({ userDataDir: profile, ownerId: null });
    commitVolatileAppSession(previousSession.mode, previousSession.dataOwnerId, true);
    rmSync(root, { recursive: true, force: true });
    if (shared !== undefined) process.env.XDT_OFFICIAL_SHARED_PROFILE = shared;
  });
  const current = () => live;
  const fire = (listeners: Set<() => void>) => { for (const listener of [...listeners]) listener(); };
  return {
    recoveryAssembly, signals, net, continued, link, settle, current,
    advance: (ms: number) => clock.advance(ms, settle),
    onDevice(sessionId: string, deviceId: string) {
      database.drizzle.update(sessions).set({ agentDeviceId: deviceId }).where(eq(sessions.id, sessionId)).run();
    },
    addSession(id: string) {
      database.drizzle.insert(sessions).values({
        id, source: 'desktop', status: 'active', agentKind: 'codex',
        model: 'fixture', workingDir: root, createdAt: 1, updatedAt: 1,
      }).run();
    },
    async failTurn(sessionId: string, failure: NetworkRecoveryErrorSignals) {
      const clientId = `input-${sessionId}-${++state.seq}`;
      const queued = item(clientId);
      const coordinator = current();
      if (failure.reason && !failure.code) {
        coordinator.enqueue(sessionId, queued, { manualUiSend: true });
        await settle();
        continued.pop();
        coordinator.onTurnEvent(sessionId, 'error', failure.message ?? 'turn failed', failure);
        running.delete(sessionId);
        coordinator.onTurnEvent(sessionId, 'done');
        coordinator.resumeModelGroupNetworkWait(sessionId, queued, failure);
        await settle();
        return coordinator.hasNetworkRecoveryWait(sessionId);
      }
      nextFailure.set(sessionId, failure);
      coordinator.enqueue(sessionId, queued, { manualUiSend: true });
      await settle();
      return coordinator.hasNetworkRecoveryWait(sessionId);
    },
    hold() {
      state.held = true;
      recoveryAssembly.onHeld();
      fire(holds);
    },
    async release() {
      running.clear();
      live = makeCoordinator();
      state.held = false;
      recoveryAssembly.onReleased();
      signals.sync();
      await settle();
    },
    async changeOwner() {
      state.boundaryPending = true;
      fire(invalidated);
      running.clear();
      live = makeCoordinator();
      commitVolatileAppSession('cloud', `signals-owner-${++state.ownerSeq}`, true);
      link.current = fakePresence();
      state.boundaryPending = false;
      fire(stable);
      await settle();
    },
  };
}

test('the hard-offline memory keeps its window and clears on outbound proof exactly like Desktop, and the observed probe books every outcome', async () => {
  let now = 1_000_000;
  const offline = createHostHardOfflineSignals(() => now);
  assert.equal(offline.isLocallyOffline(), false);
  offline.noteHardOffline();
  now += HARD_OFFLINE_MEMORY_WINDOW_MS - 1;
  assert.equal(offline.isLocallyOffline(), true, 'remembered until the window ends');
  now += 1;
  assert.equal(offline.isLocallyOffline(), false, 'forgotten when the window ends');
  offline.noteHardOffline();
  offline.noteOutboundOnline();
  assert.equal(offline.isLocallyOffline(), false, 'an outbound success in the same moment wins');
  now += 1;
  offline.noteHardOffline();
  assert.equal(offline.isLocallyOffline(), true, 'a later failure is remembered again');

  const replies: Array<number | Error> = [];
  let url: string | null = 'https://probe.invalid';
  const probe = offline.observeProbe({
    probeUrl: () => url,
    async fetch() {
      const next = replies.shift();
      if (next instanceof Error) throw next;
      return { status: next ?? 204 };
    },
  });
  const init = { method: 'HEAD', signal: new AbortController().signal, redirect: 'manual', cache: 'no-store' } as const;
  replies.push(204);
  assert.equal((await probe.fetch('https://probe.invalid', init)).status, 204);
  assert.equal(offline.isLocallyOffline(), false, 'a reply that gets through clears the memory');
  now += 1;
  replies.push(503);
  await probe.fetch('https://probe.invalid', init);
  assert.equal(offline.isLocallyOffline(), true, 'a gateway error counts as offline');
  now += 1;
  replies.push(404);
  await probe.fetch('https://probe.invalid', init);
  assert.equal(offline.isLocallyOffline(), false, 'any other status proves the way out works');
  now += 1;
  replies.push(new Error('ENETUNREACH'));
  await assert.rejects(probe.fetch('https://probe.invalid', init), /ENETUNREACH/);
  assert.equal(offline.isLocallyOffline(), true, 'a failed request is remembered and still reported');
  now += 1;
  url = null;
  assert.equal(probe.probeUrl(), null);
  assert.equal(offline.isLocallyOffline(), false, 'without a probe address the probe counts as online and clears the memory');
  now += 1;
  offline.noteHardOffline();
  url = '';
  probe.probeUrl();
  assert.equal(offline.isLocallyOffline(), false, 'an empty probe address is treated like no address, as the outbound probe does');

  const system = { online: false };
  const desktop = createHardOfflineMemory({ now: () => now, systemOnline: () => system.online });
  assert.equal(desktop.isLocallyOffline(), true, 'Desktop passes the system network state, and system offline wins');
  system.online = true;
  assert.equal(desktop.isLocallyOffline(), false, 'with the system online only the memory decides');
});

test('probe ordering drops stale failures behind newer confirmations while keeping newer failures and late successes', async () => {
  let now = 2_000_000;
  const offline = createHostHardOfflineSignals(() => now);
  const pending: Array<PromiseWithResolvers<{ status: number }>> = [];
  const probe = offline.observeProbe({
    probeUrl: () => 'https://probe.invalid',
    fetch: () => {
      const next = Promise.withResolvers<{ status: number }>();
      pending.push(next);
      return next.promise;
    },
  });
  const init = { method: 'HEAD', signal: new AbortController().signal, redirect: 'manual', cache: 'no-store' } as const;

  const olderSuccessThen503A = probe.fetch('https://probe.invalid', init);
  const newerFail503B = probe.fetch('https://probe.invalid', init);
  pending.at(-2)!.resolve({ status: 204 });
  assert.equal((await olderSuccessThen503A).status, 204);
  assert.equal(offline.isLocallyOffline(), false);
  now += 1;
  pending.at(-1)!.resolve({ status: 503 });
  assert.equal((await newerFail503B).status, 503);
  assert.equal(offline.isLocallyOffline(), true, 'a newer 503 failure after an older probe succeeds marks offline');

  now += 1;
  offline.noteOutboundOnline();
  assert.equal(offline.isLocallyOffline(), false);

  const olderSuccessThenThrowA = probe.fetch('https://probe.invalid', init);
  const newerFailThrowB = probe.fetch('https://probe.invalid', init);
  pending.at(-2)!.resolve({ status: 204 });
  assert.equal((await olderSuccessThenThrowA).status, 204);
  assert.equal(offline.isLocallyOffline(), false);
  now += 1;
  pending.at(-1)!.reject(new Error('ECONNRESET'));
  await assert.rejects(newerFailThrowB, /ECONNRESET/);
  assert.equal(offline.isLocallyOffline(), true, 'a newer thrown failure after an older probe succeeds marks offline');

  now += 1;
  offline.noteOutboundOnline();
  const lateSuccessA = probe.fetch('https://probe.invalid', init);
  const earlierFailB = probe.fetch('https://probe.invalid', init);
  now += 1;
  pending.at(-1)!.resolve({ status: 503 });
  assert.equal((await earlierFailB).status, 503);
  assert.equal(offline.isLocallyOffline(), true);
  now += 1;
  pending.at(-2)!.resolve({ status: 204 });
  assert.equal((await lateSuccessA).status, 204);
  assert.equal(offline.isLocallyOffline(), false, 'a late probe success after a newer failure still clears offline memory');

  now += 1;
  const monoA = probe.fetch('https://probe.invalid', init);
  const monoB = probe.fetch('https://probe.invalid', init);
  const monoC = probe.fetch('https://probe.invalid', init);
  pending.at(-1)!.resolve({ status: 204 });
  assert.equal((await monoC).status, 204);
  now += 1;
  pending.at(-3)!.resolve({ status: 204 });
  assert.equal((await monoA).status, 204);
  now += 1;
  pending.at(-2)!.resolve({ status: 503 });
  assert.equal((await monoB).status, 503);
  assert.equal(offline.isLocallyOffline(), false, 'an older success does not rewind the confirmed sequence behind a newer success');

  now += 1;
  const staleThrow = probe.fetch('https://probe.invalid', init);
  const newerSuccess1 = probe.fetch('https://probe.invalid', init);
  pending.at(-1)!.resolve({ status: 204 });
  assert.equal((await newerSuccess1).status, 204);
  now += 1;
  pending.at(-2)!.reject(new Error('ETIMEDOUT'));
  await assert.rejects(staleThrow, /ETIMEDOUT/);
  assert.equal(offline.isLocallyOffline(), false, 'a stale thrown probe behind a newer success does not mark offline');

  const stale503 = probe.fetch('https://probe.invalid', init);
  const newerSuccess2 = probe.fetch('https://probe.invalid', init);
  pending.at(-1)!.resolve({ status: 204 });
  assert.equal((await newerSuccess2).status, 204);
  now += 1;
  pending.at(-2)!.resolve({ status: 503 });
  assert.equal((await stale503).status, 503);
  assert.equal(offline.isLocallyOffline(), false, 'a stale 503 probe behind a newer success preserves status without marking offline');

  const staleBeforeConfirmed = probe.fetch('https://probe.invalid', init);
  offline.noteOutboundOnline();
  now += 1;
  pending.at(-1)!.reject(new Error('ENETUNREACH'));
  await assert.rejects(staleBeforeConfirmed, /ENETUNREACH/);
  assert.equal(offline.isLocallyOffline(), false, 'direct online confirmation supersedes an in-flight probe failure even when started in the same ms');

  let probeTarget: string | null = 'https://probe.invalid';
  const urlProbe = offline.observeProbe({
    probeUrl: () => probeTarget,
    fetch: () => {
      const next = Promise.withResolvers<{ status: number }>();
      pending.push(next);
      return next.promise;
    },
  });
  const staleBeforeNoUrl = urlProbe.fetch('https://probe.invalid', init);
  probeTarget = null;
  assert.equal(urlProbe.probeUrl(), null);
  now += 1;
  pending.at(-1)!.resolve({ status: 503 });
  assert.equal((await staleBeforeNoUrl).status, 503);
  assert.equal(offline.isLocallyOffline(), false, 'a missing probeUrl confirms online through all in-flight probes');

  const freshFail = probe.fetch('https://probe.invalid', init);
  now += 1;
  pending.at(-1)!.resolve({ status: 503 });
  assert.equal((await freshFail).status, 503);
  assert.equal(offline.isLocallyOffline(), true, 'a probe started after online confirmation still marks offline on failure');

  now += 1;
  offline.noteOutboundOnline();
  assert.equal(offline.isLocallyOffline(), false);
  now += 1;
  const bothFail1 = probe.fetch('https://probe.invalid', init);
  const bothFail2 = probe.fetch('https://probe.invalid', init);
  pending.at(-2)!.resolve({ status: 502 });
  pending.at(-1)!.reject(new Error('ECONNRESET'));
  assert.equal((await bothFail1).status, 502);
  await assert.rejects(bothFail2, /ECONNRESET/);
  assert.equal(offline.isLocallyOffline(), true, 'overlapping probes that all fail mark offline');

  const signals = createHostNetworkSignalsAssembly({
    probeUrl: () => 'https://probe.invalid',
    fetch: () => {
      const next = Promise.withResolvers<{ status: number }>();
      pending.push(next);
      return next.promise;
    },
    presence: () => null,
    ownerScope: () => 'owner-signals',
    isBoundaryPending: () => false,
    profileHeld: () => false,
    onProfileHold: () => () => {},
    onSessionInvalidated: () => () => {},
    onSessionStable: () => () => {},
    now: () => now,
  });
  const inFlight = signals.network.fetch('https://probe.invalid', init);
  signals.connectivityConfirmed();
  now += 1;
  pending.at(-1)!.resolve({ status: 504 });
  assert.equal((await inFlight).status, 504);
  assert.equal(signals.network.isLocallyOffline(), false, 'connectivityConfirmed supersedes an in-flight assembly probe failure');
  signals.close();
});

test('the device-online relay subscribes once per link and owner, drops a late event from an old binding and closes for good', async () => {
  const state = { scope: 'owner-a' as string | null, held: false, link: fakePresence() };
  const notified: string[] = [];
  const relay = createHostRemoteDeviceOnline({
    presence: () => state.link.presence, scope: () => state.scope, held: () => state.held, notify: id => notified.push(id),
  });
  relay.sync();
  relay.sync();
  assert.equal(state.link.listeners.size, 1, 'syncing twice keeps one subscription');
  const first = state.link;
  state.link = fakePresence();
  assert.equal(relay.isReachable('peer-a'), false, 'reachability reads the current link');
  assert.equal(first.listeners.size, 0, 'checking reachability moves the subscription to the new link');
  assert.equal(state.link.listeners.size, 1);
  first.everListened[0]!('peer-a');
  assert.deepEqual(notified, [], 'the old link cannot wake anything');
  state.link.online.add('peer-a');
  assert.equal(relay.isReachable('peer-a'), true);
  state.held = true;
  assert.equal(relay.isReachable('peer-a'), false, 'nothing is reachable while held');
  assert.equal(state.link.listeners.size, 0, 'a hold drops the subscription');
  state.held = false;
  relay.sync();
  state.scope = null;
  state.link.everListened.at(-1)!('peer-a');
  assert.deepEqual(notified, [], 'an event that arrives while the owner boundary is pending is dropped');
  assert.equal(state.link.listeners.size, 0, 'and that binding is gone');
  state.scope = 'owner-a';
  relay.sync();
  state.link.comeOnline('peer-b');
  assert.deepEqual(notified, ['peer-b']);
  relay.close();
  assert.equal(state.link.listeners.size, 0);
  relay.sync();
  assert.equal(state.link.listeners.size, 0, 'a closed relay never subscribes again');
  assert.equal(relay.isReachable('peer-a'), false);
});

test('right after a hard-offline failure an offline-only failure waits for the network without probing, and a probe that gets through clears it', async (t) => {
  const h = await build(t);
  assert.equal(await h.failTurn(SESSION, HARD_OFFLINE), true);
  assert.equal(await h.failTurn(OTHER, UNAVAILABLE), true, 'the Host still knows it is offline');
  assert.equal(h.net.probes, 0, 'the hard-offline memory arms the wait without spending an outbound probe');
  assert.equal(h.current().hasNetworkRecoveryWait(OTHER), true);
  h.net.online = true;
  await h.advance(20_000);
  assert.deepEqual([...h.continued].sort(), [OTHER, SESSION], 'both waits continue once the probe gets through');
  assert.equal(await h.failTurn(THIRD, UNAVAILABLE), false, 'the successful probe cleared the memory, so this failure is not taken for offline');
  assert.equal(h.current().hasNetworkRecoveryCandidate(THIRD), false);
});

test('connectivityConfirmed clears hard-offline memory and wakes an active network wait immediately', async (t) => {
  const h = await build(t);
  assert.equal(await h.failTurn(SESSION, HARD_OFFLINE), true);
  assert.equal(h.signals.network.isLocallyOffline(), true);
  h.signals.connectivityConfirmed();
  assert.equal(h.signals.network.isLocallyOffline(), false, 'confirmed connectivity clears the hard-offline memory');
  await h.advance(1_000);
  assert.deepEqual(h.continued, [SESSION], 'confirmed connectivity resumes the waiting session');
  assert.equal(await h.failTurn(OTHER, OFFLINE_ONLY), false, 'after clearing, an offline-only failure no longer waits');
});

test('a hard-offline failure is forgotten after two minutes in which nothing failed, and a remote computer wait never spends the outbound probe', async (t) => {
  const h = await build(t);
  h.onDevice(SESSION, 'peer-a');
  assert.equal(await h.failTurn(SESSION, UNREACHABLE), true, 'an unreachable remote computer is a hard-offline failure that waits');
  await h.advance(HARD_OFFLINE_MEMORY_WINDOW_MS - 1_000);
  assert.equal(h.signals.network.isLocallyOffline(), true, 'still inside the window');
  assert.equal(h.net.probes, 0, 'the remote computer wait asks the device link, not the outbound probe');
  await h.advance(1_000);
  assert.equal(h.signals.network.isLocallyOffline(), false, 'after the window the Host no longer counts itself offline');
  assert.equal(await h.failTurn(OTHER, OFFLINE_ONLY), false, 'after the window an offline-only failure does not arm a wait');
  assert.equal(h.net.probes, 0);
  assert.deepEqual(h.continued, [], 'the remote computer stayed offline, so nothing continued');
});

test('a wait for a remote computer continues within a second of that computer coming online, only once, and another computer coming online does not wake it', async (t) => {
  const h = await build(t);
  h.onDevice(SESSION, 'peer-a');
  h.net.online = true;
  assert.equal(await h.failTurn(SESSION, UNREACHABLE), true);
  await h.advance(180_000);
  assert.deepEqual(h.continued, [], 'the outbound network is up, but the remote computer is not, so the attempt is kept');
  assert.equal(h.net.probes, 0, 'a remote computer wait does not spend outbound probes while the peer is offline');
  h.link.current.comeOnline('peer-b');
  await h.advance(5_000);
  assert.deepEqual(h.continued, [], 'another computer coming online does not wake this wait');
  h.link.current.comeOnline('peer-a');
  await h.advance(1_000);
  assert.deepEqual(h.continued, [SESSION], 'its own computer coming online wakes it at once');
  h.link.current.comeOnline('peer-a');
  h.link.current.comeOnline('peer-a');
  await h.advance(10 * 60_000);
  assert.deepEqual(h.continued, [SESSION], 'repeated online events never continue twice');
});

test('a hold drops the device subscription, a late online event during it wakes nothing, and after the release the saved wait continues once when the computer comes online', async (t) => {
  const h = await build(t);
  h.onDevice(SESSION, 'peer-a');
  assert.equal(await h.failTurn(SESSION, UNREACHABLE), true);
  const before = h.link.current.everListened.at(-1)!;
  h.hold();
  assert.equal(h.link.current.listeners.size, 0, 'the hold unsubscribes');
  h.link.current.online.add('peer-a');
  before('peer-a');
  await h.advance(60_000);
  assert.deepEqual(h.continued, [], 'a late event from before the hold does not wake anything while held');
  h.link.current.online.delete('peer-a');
  await h.release();
  assert.equal(h.link.current.listeners.size, 1, 'the release subscribes again');
  assert.equal(h.current().hasNetworkRecoveryWait(SESSION), true, 'the saved wait came back on the rebuilt coordinator');
  h.link.current.comeOnline('peer-a');
  await h.advance(2_000);
  assert.deepEqual(h.continued, [SESSION]);
});

test('after an owner change a late online event from the old link does not wake the new owner wait for the same computer, and the new link does', async (t) => {
  const h = await build(t);
  h.onDevice(SESSION, 'peer-a');
  assert.equal(await h.failTurn(SESSION, UNREACHABLE), true);
  const old = h.link.current;
  const late = old.everListened.at(-1)!;
  await h.changeOwner();
  assert.equal(old.listeners.size, 0, 'the old link is unsubscribed');
  assert.equal(h.link.current.listeners.size, 1, 'the new link is subscribed');
  h.addSession('signal-new-owner');
  h.onDevice('signal-new-owner', 'peer-a');
  assert.equal(await h.failTurn('signal-new-owner', UNREACHABLE), true);
  h.link.current.online.add('peer-a');
  old.online.add('peer-a');
  late('peer-a');
  await h.advance(5_000);
  assert.deepEqual(h.continued, [], 'the old link cannot wake the new owner wait');
  h.link.current.comeOnline('peer-a');
  await h.advance(2_000);
  assert.deepEqual(h.continued, ['signal-new-owner'], 'the new owner wait continues once on its own link, and the old owner wait stays put');
});

test('after close the device subscription is gone and a late online event or reachability check wakes nothing', async (t) => {
  const h = await build(t);
  h.onDevice(SESSION, 'peer-a');
  assert.equal(await h.failTurn(SESSION, UNREACHABLE), true);
  const late = h.link.current.everListened.at(-1)!;
  h.signals.close();
  assert.equal(h.link.current.listeners.size, 0);
  h.link.current.online.add('peer-a');
  late('peer-a');
  assert.equal(h.signals.network.isRemoteDeviceReachable('peer-a'), false);
  await h.advance(10 * 60_000);
  assert.deepEqual(h.continued, [], 'a closed signal source never wakes or clears a wait');
});
