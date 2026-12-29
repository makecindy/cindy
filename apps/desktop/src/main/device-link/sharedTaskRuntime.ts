import type { DeviceLinkOwnershipArbiter } from './ownership.js';
import { captureSharedTaskAgentCommand } from './sharedTaskCommandsCore.js';
import { createSharedTaskRetirement } from './sharedTaskClientHandoff.js';
import { isHostClientMode } from '../host-client-mode.js';
import { createHash } from 'node:crypto';
import { SHARED_TASK_CAPABILITY } from '@cindy/device-link';
import type { PeerLinks } from '@cindy/agent-net';
import type { DelegationRequest } from '@cindy/agent-net-protocol';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import {
  closeSharedTasksInJournalForSession,
  createSharedTaskJournal,
  prepareSharedTasksForSession,
  rollbackPreparedSharedTasks,
  finalizePreparedSharedTasks,
  type PreparedSharedTaskClosure,
} from '../localDb/sharedTasks.js';
import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getAuthState, getCurrentUserId, getDeviceId, getActiveAuthRealm } from '../authManager.js';
import { createLogger } from '../logger.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { classifyAgentNetSharingError } from './agentNetSharingDiagnostics.js';
import { runWithSharedTaskCallerGuard, captureSharedTaskBoundaryClose, forgetSharedTaskList, sharedTaskApi } from './sharedTaskApi.js';
import { SharedTaskHost, type SharedTaskCreationState } from './sharedTaskHost.js';
import { setSharedTaskDispatchHost } from './sharedTaskDispatch.js';

const log = createLogger('shared-task');
const LOCAL_JOURNAL_REFRESH_MS = 5_000;
const SERVER_AUTHORITY_REFRESH_MS = 30_000;
const FAILURE_WARN_INTERVAL_MS = 5 * 60_000;
const MAX_DENY_WARN_ENTRIES = 128;
const resourceRef = (resourceId: string) => createHash('sha256').update('shared-task:' + resourceId).digest('hex').slice(0, 16);
interface Binding {
  host: SharedTaskHost;
  stop(handoff?: boolean): Promise<void>;
  dbEpoch: number;
  database: object;
  creationState: SharedTaskCreationState;
  ownerAccountId: string;
  region: ReturnType<typeof getActiveAuthRealm>;
  current(): boolean;
  rebindIfStable(): void;
  requestSync(): void;
}
let binding: Binding | null = null;
let generation = 0;
const retirements = new Set<Promise<void>>();
const authorizeDenyWarnAt = new Map<string, number>();

function warnAuthorizeDenied(resourceId: string, reason: string, memberVersion?: number): void {
  const resource = resourceRef(resourceId);
  const key = `${resource}:${reason}`;
  const now = Date.now();
  const previous = authorizeDenyWarnAt.get(key);
  if (previous !== undefined && now >= previous && now - previous < FAILURE_WARN_INTERVAL_MS) return;
  if (!authorizeDenyWarnAt.has(key) && authorizeDenyWarnAt.size >= MAX_DENY_WARN_ENTRIES) {
    authorizeDenyWarnAt.delete(authorizeDenyWarnAt.keys().next().value!);
  }
  authorizeDenyWarnAt.set(key, now);
  log.warn('sharedTask transport authorization denied', {
    resource,
    reason,
    ...(memberVersion !== undefined ? { memberVersion } : {}),
  });
}

export function startSharedTaskRuntime(options: {
  client: PeerLinks;
  ready?(): void;
  revoke(sharedTaskId: string, memberId?: string): void;
  changed(sharedTaskId: string): void;
}): void {
  const previous = binding;
  if (previous) {
    const retirement = previous.stop(true);
    retirements.add(retirement);
    void retirement.then(() => retirements.delete(retirement), error => {
      retirements.delete(retirement);
      log.warn('sharedTask runtime disposal failed', error);
    });
  }
  const db = getCurrentDbClientSnapshot();
  const ownerAccountId = getCurrentUserId();
  if (!db || !ownerAccountId) return;
  const epoch = ++generation;
  const scope = activeOwnerScopeKey();
  const region = getActiveAuthRealm();
  const creationState = previous?.database === db.client && previous.dbEpoch === db.clientEpoch &&
    previous.ownerAccountId === ownerAccountId && previous.region === region
    ? previous.creationState : { pending: new Map(), identities: new Map() };
  let stopped = false;
  let preservePeerLinks = false;
  const current = () => !stopped && generation === epoch && getAuthState().isAuthenticated &&
    getCurrentUserId() === ownerAccountId &&
    !isAppSessionBoundaryPending() && activeOwnerScopeKey() === scope && getActiveAuthRealm() === region &&
    getCurrentDbClientSnapshot()?.clientEpoch === db.clientEpoch;
  const host = new SharedTaskHost({
    api: sharedTaskApi, journal: createSharedTaskJournal(db.client),
    ownerAccountId, hostDeviceId: getDeviceId(), creationState, isCurrent: current,
    async readSession(sessionId) {
      const rows = await db.client.query<{ id: string; title: string; status: string; source: string | null }>(
        'SELECT id, title, status, source FROM sessions WHERE id = ? LIMIT 1', [sessionId]);
      return rows[0] ?? null;
    },
    revoke: (sharedTaskId, memberId) => {
      if (!preservePeerLinks) options.revoke(sharedTaskId, memberId);
    },
    changed: options.changed,
  });
  let refreshing = false;
  const rebindIfStable = () => {
    if (stopped || generation !== epoch || binding?.host !== host || current() ||
        isAppSessionBoundaryPending() || !getAuthState().isAuthenticated ||
        getCurrentUserId() !== ownerAccountId || getActiveAuthRealm() !== region) return;
    const active = getActiveAppSession();
    const latestDb = getCurrentDbClientSnapshot();
    if (active.mode !== 'cloud' || active.dataOwnerId !== ownerAccountId ||
        latestDb?.client !== db.client || latestDb.clientEpoch !== db.clientEpoch ||
        activeOwnerScopeKey() === scope) return;
    preservePeerLinks = true;
    startSharedTaskRuntime(options);
  };
  let syncRequested = true;
  let seenConnectionEpoch: number | undefined;
  let lastServerReadAt: number | undefined;
  let lastRestoreFailureKey: string | null = null;
  let lastRestoreFailureWarnAt = 0;
  const serverReadDue = () => {
    if (lastServerReadAt === undefined) return true;
    const elapsed = Date.now() - lastServerReadAt;
    return elapsed < 0 || elapsed >= SERVER_AUTHORITY_REFRESH_MS;
  };
  const refresh = async () => {
    if (!current()) { rebindIfStable(); return; }
    if (refreshing || !current()) return;
    refreshing = true;
    const connection = options.client.crossAccountConnection();
    const online = connection.hasServerCapability(SHARED_TASK_CAPABILITY) && connection.getStatus() === 'online';
    const connectionEpoch = connection.getConnectionEpoch();
    if (online && connectionEpoch !== seenConnectionEpoch) {
      seenConnectionEpoch = connectionEpoch;
      syncRequested = true;
      lastServerReadAt = undefined;
      forgetSharedTaskList();
    }
    const allowNetwork = online && serverReadDue() && (syncRequested || host.needsAuthorityRefresh());
    try {
      await host.restore(allowNetwork);
      if (allowNetwork) {
        syncRequested = false;
        lastRestoreFailureKey = null;
      }
    }
    catch (error) {
      if (current()) {
        const { code, status } = classifyAgentNetSharingError(error);
        const failureKey = `${code}:${status ?? ''}`;
        const now = Date.now();
        if (failureKey !== lastRestoreFailureKey || now < lastRestoreFailureWarnAt || now - lastRestoreFailureWarnAt >= FAILURE_WARN_INTERVAL_MS) {
          lastRestoreFailureKey = failureKey;
          lastRestoreFailureWarnAt = now;
          log.warn('sharedTask authority refresh failed', { code, ...(status !== undefined ? { status } : {}) });
        } else {
          log.debug('sharedTask authority refresh unavailable; retrying later', { code, ...(status !== undefined ? { status } : {}) });
        }
      }
    }
    finally {
      if (allowNetwork) lastServerReadAt = Date.now();
      refreshing = false;
    }
  };
  let flight: Promise<void> | undefined;
  const schedule = () => {
    if (!flight) flight = refresh().finally(() => { flight = undefined; });
  };
  const requestSync = () => {
    syncRequested = true;
    lastServerReadAt = undefined;
    forgetSharedTaskList();
    schedule();
  };
  const timer = setInterval(schedule, LOCAL_JOURNAL_REFRESH_MS);
  timer.unref?.();
  binding = { host, dbEpoch: db.clientEpoch, database: db.client, creationState, ownerAccountId, region, current, rebindIfStable, requestSync, stop(handoff = false) {
    stopped = true;
    clearInterval(timer);
    if (binding?.host === host) setSharedTaskDispatchHost(null);
    const disposal = host.dispose(handoff);
    if (!handoff) return disposal;
    return Promise.allSettled([disposal, flight]).then(([result]) => {
      if (result.status === 'rejected') throw result.reason;
    });
  } };
  authorizeDenyWarnAt.clear();
  setSharedTaskDispatchHost(host);
  if (current()) options.ready?.();
  schedule();
}

let desktop: ReturnType<typeof createDesktopSharedTaskWiring> | undefined;

export async function retireDeviceLinkForSharedTasks(guard: () => void, preflight: () => Promise<void>) {
  if (!desktop) throw new Error('SharedTask service unavailable');
  return desktop.retire(guard, preflight);
}

export function captureDesktopSharedTaskCommand(sessionId: string, assertCurrent: () => void) {
  if (!desktop) throw new Error('SharedTask service unavailable');
  return desktop.captureCommand(sessionId, assertCurrent);
}

export function createDesktopSharedTaskWiring(arbiter: DeviceLinkOwnershipArbiter, ports: {
  profile(): string;
  ready(): Promise<void>;
  online(): boolean;
  available(): boolean;
  current(): boolean;
  daemon(): { currentConnectionEpoch: number; isConnected: boolean; currentEdgeState: { connected: boolean } | null;
    revokeEdgeAndWait(reason: 'disabled', options: { receipt: true }): Promise<{ status: string }> } | null;
  teardown(): void;
  retireDirect(stop: () => Promise<void>): Promise<void>;
  link: Pick<import('@cindy/device-link').RoutedDeviceLinkClient, 'stopAndConfirmDisconnected' | 'getStatus'>;
  stopped(): boolean;
}) {
  const passive = isHostClientMode();
  let quitting = false, draining = false;
  let active: ReturnType<typeof createSharedTaskRetirement> | undefined;
  const allowed = () => !passive && !isHostClientMode() && !quitting && !draining;
  const unavailable = (): never => throwIpcError('PRECONDITION_FAILED', 'SharedTask writer unavailable');
  function ready() {
    active = undefined;
    const db = getCurrentDbClientSnapshot();
    const original = binding;
    if (!allowed() || !ports.current() || !arbiter.isOwner() || !original?.current() || !db ||
        db.client !== original.database || db.userId !== original.ownerAccountId || !getDeviceId()) return;
    let disconnected = false;
    const assertCurrent = () => {
      const live = getCurrentDbClientSnapshot();
      if (quitting || isHostClientMode() || !ports.current() || original !== binding ||
          live?.client !== db.client || live.clientEpoch !== db.clientEpoch || live.userId !== db.userId ||
          isAppSessionBoundaryPending() || !getAuthState().isAuthenticated || getCurrentUserId() !== db.userId)
        unavailable();
    };
    const identity = () => {
      assertCurrent();
      const session = getActiveAppSession();
      if (session.mode !== 'cloud' || session.dataOwnerId !== db.userId) return unavailable();
      return { owner: db.userId, ownerGeneration: session.generation, dbEpoch: db.clientEpoch,
        profile: ports.profile(), deviceId: getDeviceId(), realm: getActiveAuthRealm() };
    };
    let daemon: ReturnType<typeof ports.daemon>, epoch: number | undefined;
    active = createSharedTaskRetirement(arbiter, {
      identity, assertCurrent,
      captureRuntime() {
        const runtime = captureSharedTaskRuntimeHandoff();
        return { ...runtime, stopAndDrain() { draining = true; return runtime.stopAndDrain(); } };
      },
      async disconnect(check) {
        daemon = ports.daemon();
        epoch = daemon?.currentConnectionEpoch;
        if (daemon) {
          const receipt = await daemon.revokeEdgeAndWait('disabled', { receipt: true });
          check();
          if (receipt.status !== 'confirmed' || ports.daemon() !== daemon || daemon.currentConnectionEpoch !== epoch)
            unavailable();
        }
        await ports.retireDirect(async () => {
          ports.teardown();
          await ports.link.stopAndConfirmDisconnected();
        });
        check();
        disconnected = true;
      },
      disconnected: () => disconnected && ports.stopped() && ports.link.getStatus() === 'stopped' && ports.daemon() === daemon &&
        (!daemon || (daemon.isConnected && daemon.currentConnectionEpoch === epoch && !daemon.currentEdgeState?.connected)),
    });
  }
  const hasWriter = () => allowed() && arbiter.isOwner();
  const get = () => {
    if (!hasWriter()) return unavailable();
    binding?.rebindIfStable();
    if (!active) ready();
    if (!active || !binding?.current()) return unavailable();
    return active;
  };
  const run = async <T>(work: () => Promise<T>) => get().run(check => runWithSharedTaskCallerGuard(check, work));
  const wiring = {
    allowed, hasWriter, ready, run,
    start() { if (allowed()) arbiter.start(); },
    quit() { quitting = true; return passive ? Promise.resolve() : arbiter.stop(); },
    captureCommand(sessionId: string, assertCurrent: () => void) {
      const execute = captureSharedTaskAgentCommand(sessionId, assertCurrent, {
        ready: ports.ready, online: ports.online, available: ports.available,
        host: tryGetSharedTaskHost, runScoped: runWithSharedTaskCallerGuard,
      });
      return (command: Parameters<typeof execute>[0]) => run(() => execute(command));
    },
    async retire(guard: () => void, preflight: () => Promise<void>) {
      const target = get();
      const bridge = ports.daemon(), generation = bridge?.currentConnectionEpoch;
      return target.retire(() => {
        guard();
        if (ports.daemon() !== bridge || bridge?.currentConnectionEpoch !== generation) unavailable();
      }, preflight);
    },
  };
  desktop = wiring;
  return wiring;
}

export function captureSharedTaskRuntimeHandoff() {
  const original = binding;
  if (!original?.current()) throw new Error('SharedTask runtime unavailable');
  const assertStopped = () => {
    if (binding !== original || original.current()) throw new Error('SharedTask runtime replaced');
  };
  return {
    assertStopped,
    async stopAndDrain() {
      if (binding !== original || !original.current()) throw new Error('SharedTask runtime replaced');
      const results = await Promise.allSettled([original.stop(true), ...retirements]);
      for (const result of results) if (result.status === 'rejected') throw result.reason;
      assertStopped();
    },
  };
}

export function requestSharedTaskAuthoritySync(): void {
  binding?.rebindIfStable();
  if (binding?.current()) binding.requestSync();
}

export function stopSharedTaskRuntime(): Promise<void> {
  authorizeDenyWarnAt.clear();
  return binding?.stop() ?? Promise.resolve();
}

export function tryGetSharedTaskHost(): SharedTaskHost | null {
  binding?.rebindIfStable();
  return binding?.current() ? binding.host : null;
}

export async function authorizeSharedTaskTransportRequest(request: DelegationRequest): Promise<boolean> {
  if (request.kind !== 'shared-task') return false;
  const host = tryGetSharedTaskHost();
  if (!host) {
    warnAuthorizeDenied(request.resourceId, 'host-unavailable', request.scope.memberVersion);
    return false;
  }
  if (!host.detail(request.resourceId)) {
    warnAuthorizeDenied(request.resourceId, 'not-admitted', request.scope.memberVersion);
    return false;
  }
  await host.refresh(request.resourceId);
  if (tryGetSharedTaskHost() !== host) {
    warnAuthorizeDenied(request.resourceId, 'host-changed', request.scope.memberVersion);
    return false;
  }
  const detail = host.detail(request.resourceId);
  if (!detail) {
    warnAuthorizeDenied(request.resourceId, 'not-admitted', request.scope.memberVersion);
    return false;
  }
  if (detail.hostDeviceId !== request.hostDeviceId) {
    warnAuthorizeDenied(request.resourceId, 'host-device-mismatch', request.scope.memberVersion);
    return false;
  }
  const member = detail.guests.find(g => g.memberId === request.scope.memberId);
  if (!member) {
    warnAuthorizeDenied(request.resourceId, 'member-missing', request.scope.memberVersion);
    return false;
  }
  if (member.accountId !== request.scope.guestSubject) {
    warnAuthorizeDenied(request.resourceId, 'member-account-mismatch', request.scope.memberVersion);
    return false;
  }
  if (member.version !== request.scope.memberVersion) {
    warnAuthorizeDenied(request.resourceId, 'member-version-mismatch', request.scope.memberVersion);
    return false;
  }
  if (!member.deviceIds.includes(request.guestDeviceId)) {
    warnAuthorizeDenied(request.resourceId, 'guest-device-mismatch', request.scope.memberVersion);
    return false;
  }
  const decision = host.authorize(request.resourceId, { accountId: member.accountId, deviceId: request.guestDeviceId }, detail.sessionId, 'history.read');
  if (!decision.allowed) {
    warnAuthorizeDenied(request.resourceId, 'access-denied', request.scope.memberVersion);
    return false;
  }
  return true;
}

export function requireSharedTaskHost(): SharedTaskHost {
  const host = tryGetSharedTaskHost();
  if (!host) throwIpcError('PRECONDITION_FAILED', 'SharedTask host is unavailable');
  return host;
}

export async function closeSharedTasksBeforeLogout(): Promise<void> {
  const outgoing = binding;
  if (!outgoing || outgoing.dbEpoch !== getCurrentDbClientSnapshot()?.clientEpoch) return;
  const close = captureSharedTaskBoundaryClose(outgoing.ownerAccountId, outgoing.region);
  const ids = await outgoing.host.closeLocallyForBoundary();
  await outgoing.stop();
  if (close) {
    const results = await Promise.allSettled(ids.map((id) => close(id)));
    if (results.some((result) => result.status === 'rejected')) {
      log.debug('sharedTask boundary closure pending; retained journal for retry');
    }
  }
}

export async function closeSharedTaskForTask(sessionId: string, database: unknown): Promise<void> {
  const db = getCurrentDbClientSnapshot();
  if (!db || db.client !== database) return;
  const outgoing = binding?.database === db.client && binding.dbEpoch === db.clientEpoch ? binding : null;
  const ownerAccountId = getCurrentUserId();
  const close = ownerAccountId ? captureSharedTaskBoundaryClose(ownerAccountId, getActiveAuthRealm()) : null;
  const localIds = outgoing ? await outgoing.host.closeLocallyForBoundary(sessionId) : [];
  const ids = new Set([...localIds, ...await closeSharedTasksInJournalForSession(db.client, sessionId)]);
  if (close) await Promise.allSettled([...ids].map((id) => close(id)));
}

export async function prepareSharedTaskClosureForTask(
  sessionId: string,
  database: unknown,
): Promise<PreparedSharedTaskClosure | null> {
  const db = getCurrentDbClientSnapshot();
  if (!db || db.client !== database) return null;
  return prepareSharedTasksForSession(db.client, sessionId);
}

export async function rollbackPreparedSharedTaskClosure(
  database: unknown,
  prepared: PreparedSharedTaskClosure | null,
): Promise<void> {
  if (!prepared) return;
  if (!database || typeof (database as { exec?: unknown }).exec !== 'function') return;
  await rollbackPreparedSharedTasks(database as Parameters<typeof rollbackPreparedSharedTasks>[0], prepared);
}

export async function finalizePreparedSharedTaskClosure(
  database: unknown,
  prepared: PreparedSharedTaskClosure | null,
): Promise<void> {
  if (!prepared || !database || typeof (database as { exec?: unknown }).exec !== 'function') return;
  await finalizePreparedSharedTasks(database as Parameters<typeof finalizePreparedSharedTasks>[0], prepared);
}
