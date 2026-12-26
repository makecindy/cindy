import {
  desktopPermissionReady,
  parseRemoteDesktopForceStopReply,
  parseRemoteDesktopRequest,
  parseRemoteDesktopSessionsReply,
  type RemoteDesktopActiveSession,
  type RemoteDesktopForceStopReply,
  type RemoteDesktopLease,
  type RemoteDesktopCapabilities,
  type RemoteDesktopSessionsReply,
} from '@cindy/device-link';

const TRACKED_LEASE_LIMIT = 64;
const PENDING_DAEMON_SESSION_TTL_MS = 2_000;
const STATUS_RECONCILE_TIMEOUT_MS = 2_000;
const ENDED_LEASE_ERRORS = new Set([
  'DESKTOP_LEASE_EXPIRED',
  'DESKTOP_STOPPED',
  'DESKTOP_IDLE_TIMEOUT',
]);

export type StandbyDesktopLockState = 'locked' | 'unlocked' | 'unavailable';

export interface StandbyRemoteDesktopService {
  readonly isDesktopStandby: boolean;
  readonly currentRemoteDesktop?: {
    lease: string;
    peer: string;
    leases?: string[];
    controlling?: boolean;
    displayId?: string;
  } | null;
  desktopPermissions(): Promise<{
    capture: boolean;
    control: boolean;
    lockState?: StandbyDesktopLockState;
    lockScreenServiceReady?: boolean;
  }>;
  requestDesktop(peer: string, request: unknown): Promise<unknown>;
  fetchStatus?(): Promise<{ activeRemoteDesktop?: { lease: string; peer: string; leases?: string[] } | null }>;
}

export interface StandbyRemoteDesktopRouterDeps {
  platform: () => NodeJS.Platform;
  readLockState?: () => Promise<StandbyDesktopLockState>;
  readDesktopLockState?: () => Promise<StandbyDesktopLockState>;
  isAuthorized: (peer: string) => boolean;
  getStandbyService: () => StandbyRemoteDesktopService | null;
  hasEmbeddedState: () => boolean;
  embeddedPeer: () => string | null;
  embeddedLeases?: () => readonly { lease: string; peer: string }[];
  hasEmbeddedLease: (lease: string) => boolean;
  requestEmbedded: (peer: string, value: unknown, source: 'relay' | 'media') => Promise<unknown>;
  stopEmbeddedForTakeover: () => Promise<void>;
  stopEmbeddedForCancel: (peer: string) => Promise<void>;
  preflightHandoff: (requestId: string) => Promise<void>;
  preflightScreen: (target: { plugin: string; id: string; pluginIdentity?: string }) => Promise<void>;
  onOverlaySync: () => void;
  now?: () => number;
}

type StartToken = {
  sequence: number;
  peer: string;
  cancelled: boolean;
  protectedDisplay?: string;
  lease?: string;
  endpoint?: 'embedded' | 'daemon';
  daemonService?: StandbyRemoteDesktopService;
  cleanupIssued?: boolean;
};

function rememberBounded(store: Set<string>, value: string): void {
  if (store.has(value)) store.delete(value);
  store.add(value);
  while (store.size > TRACKED_LEASE_LIMIT) {
    const oldest = store.values().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
}

function readLeaseId(result: unknown): string | null {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
  const lease = (result as { lease?: unknown }).lease;
  return typeof lease === 'string' && lease.length > 0 ? lease : null;
}

function isEndedLeaseError(error: unknown): boolean {
  return error instanceof Error && ENDED_LEASE_ERRORS.has(error.message);
}

function supportsProtectedStart(caps: Partial<RemoteDesktopCapabilities>, platform: NodeJS.Platform): boolean {
  return platform === 'win32' && caps.platform === 'win32' && caps.version === 1 &&
    caps.enabled === true && caps.canControl === true && caps.privacyScreen === true &&
    caps.privacyScreenOnStart === true && Array.isArray(caps.displays) && caps.displays.length > 0 &&
    (!caps.permissions || (desktopPermissionReady(caps.permissions.screenRecording) &&
      desktopPermissionReady(caps.permissions.accessibility)));
}

function missingConfirmation(token: StartToken, result: unknown): boolean {
  if (token.protectedDisplay === undefined) return false;
  const lease = result as Partial<RemoteDesktopLease> | null;
  return !readLeaseId(result) || lease?.controlling !== true || lease.privacyActive !== true ||
    lease.display?.id !== token.protectedDisplay || lease.screen !== undefined || lease.window !== undefined;
}

function isLegacyUnsupportedDaemonOpError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return (
    message === 'INVALID_REQUEST'
    || message === 'INVALID_LEASE'
    || /\bCHANNEL_NOT_ALLOWED\b/.test(message)
  );
}

function isDesktopLockUnavailable(error: unknown): boolean {
  return error instanceof Error && error.message === 'DESKTOP_LOCK_UNAVAILABLE';
}

export function mergeStandbyCapabilities(
  result: unknown,
  platform: NodeJS.Platform,
): unknown {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  const caps = { ...result } as Partial<RemoteDesktopCapabilities>;
  if (platform === 'win32') delete caps.handoffWindow;
  if (!supportsProtectedStart(caps, platform)) delete caps.privacyScreenOnStart;
  if (caps.version !== 1 || caps.enabled !== true) return caps;
  return {
    ...caps,
    ...(platform === 'darwin' ? { handoffWindow: true } : {}),
    liveScreens: true,
  };
}

function assertDaemonStartReady(capsResult: unknown, displayId: string): void {
  if (!capsResult || typeof capsResult !== 'object' || Array.isArray(capsResult))
    throw new Error('DESKTOP_UNAVAILABLE');
  const caps = capsResult as Partial<RemoteDesktopCapabilities>;
  if (caps.version !== 1) throw new Error('DESKTOP_UNAVAILABLE');
  if (!caps.enabled) throw new Error('DESKTOP_DISABLED');
  if (!Array.isArray(caps.displays) || !caps.displays.some((d) => d?.id === displayId))
    throw new Error('DESKTOP_DISPLAY_MISSING');
}

export function createStandbyRemoteDesktopRouter(deps: StandbyRemoteDesktopRouterDeps) {
  const now = deps.now ?? (() => Date.now());
  const embeddedLeases = new Set<string>();
  const displacedDaemonLeases = new Set<string>();
  const inactiveDaemonLeases = new Set<string>();
  const protectedPeers = new Set<string>();
  const displacedPeers = new Set<string>();
  const activeStarts = new Set<StartToken>();
  const startedLeases = new Map<string, { sequence: number; peer: string; endpoint: 'embedded' | 'daemon' }>();
  let startSequence = 0;
  let embeddedSessionKind: 'desktop' | 'handoff' | 'screen' | null = null;
  let pendingDaemonSession: {
    service: StandbyRemoteDesktopService;
    peer: string;
    leases: string[];
    startedAt: number;
  } | null = null;
  let startInFlight = false;
  let startQueuePeer: string | null = null;
  let startQueuePending = 0;
  let startQueue: Promise<void> = Promise.resolve();

  function syncEmbeddedKind(): void {
    if (!deps.hasEmbeddedState()) embeddedSessionKind = null;
  }

  async function withStartGuard<T>(
    peer: string,
    allowQueue: boolean,
    task: () => Promise<T>,
  ): Promise<T> {
    if (startQueuePending > 0 && (!allowQueue || startQueuePeer !== peer)) {
      throw new Error('DESKTOP_BUSY');
    }
    const run = async (): Promise<T> => {
      try {
        if (startInFlight) throw new Error('DESKTOP_BUSY');
        startInFlight = true;
        try {
          return await task();
        } finally {
          startInFlight = false;
        }
      } finally {
        startQueuePending -= 1;
        if (startQueuePending === 0) startQueuePeer = null;
      }
    };
    if (startQueuePending > 0) {
      startQueuePending += 1;
      const queued = startQueue.then(run, run);
      startQueue = queued.then(
        () => {},
        () => {},
      );
      return queued;
    }
    startQueuePeer = peer;
    startQueuePending = 1;
    const pending = run();
    startQueue = pending.then(
      () => {},
      () => {},
    );
    return pending;
  }

  function assertStartCurrent(token: StartToken): void {
    if (token.cancelled || !deps.isAuthorized(token.peer)) {
      throw new Error('DESKTOP_LEASE_EXPIRED');
    }
  }

  function markDaemonLeaseInactive(lease: string | null | undefined): void {
    if (lease) rememberBounded(inactiveDaemonLeases, lease);
  }

  function rememberStartedLease(token: StartToken): void {
    if (!token.lease || !token.endpoint) return;
    startedLeases.set(token.lease, {
      sequence: token.sequence,
      peer: token.peer,
      endpoint: token.endpoint,
    });
    while (startedLeases.size > TRACKED_LEASE_LIMIT) {
      const oldest = startedLeases.keys().next().value;
      if (oldest === undefined) break;
      startedLeases.delete(oldest);
    }
  }

  function forgetStartedLease(lease: string | null | undefined): void {
    if (lease) startedLeases.delete(lease);
  }

  function isStartedAfter(lease: string, sequence: number): boolean {
    return (startedLeases.get(lease)?.sequence ?? 0) > sequence;
  }

  function filterDaemonSnapshot(
    active: { lease: string; peer: string; leases?: string[] } | null,
    sequence: number,
    onPostStart: () => void,
  ): { lease: string; peer: string; leases: string[] } | null {
    if (!active) return null;
    const leases = active.leases?.length ? active.leases : [active.lease];
    const before = leases.filter((lease) => {
      const postStart = isStartedAfter(lease, sequence);
      if (postStart) onPostStart();
      return !postStart;
    });
    if (before.length === 0) return null;
    return { lease: before[0], peer: active.peer, leases: before };
  }

  function activeLeasesOf(
    summary: { lease: string; peer: string; leases?: string[] } | null | undefined,
  ): { lease: string; peer: string; leases: string[] } | null {
    if (!summary) return null;
    const all = summary.leases?.length ? summary.leases : [summary.lease];
    const remaining = all.filter((id) => !inactiveDaemonLeases.has(id));
    if (remaining.length === 0) return null;
    return { lease: remaining[0], peer: summary.peer, leases: remaining };
  }

  function filteredBridgeSession(
    service: StandbyRemoteDesktopService,
  ): { lease: string; peer: string; leases: string[] } | null {
    return activeLeasesOf(service.currentRemoteDesktop);
  }

  function recordPendingDaemonLease(
    service: StandbyRemoteDesktopService,
    peer: string,
    lease: string,
    priorLeases: ReadonlyArray<string | null | undefined>,
    preserveSamePeer: boolean,
  ): void {
    const excluded = new Set(priorLeases.filter((id): id is string => Boolean(id)));
    const retained =
      preserveSamePeer &&
      pendingDaemonSession?.service === service &&
      pendingDaemonSession.peer === peer
        ? pendingDaemonSession.leases.filter(
            (id) => id !== lease && !excluded.has(id) && !inactiveDaemonLeases.has(id),
          )
        : [];
    const leases = [...retained, lease].slice(-TRACKED_LEASE_LIMIT);
    pendingDaemonSession = { service, peer, leases, startedAt: now() };
  }

  function removePendingDaemonLeases(
    service: StandbyRemoteDesktopService,
    leases: ReadonlyArray<string | null | undefined>,
  ): void {
    if (!pendingDaemonSession || pendingDaemonSession.service !== service) return;
    const removed = new Set(leases.filter((id): id is string => Boolean(id)));
    if (removed.size === 0) return;
    const remaining = pendingDaemonSession.leases.filter((id) => !removed.has(id));
    pendingDaemonSession =
      remaining.length > 0 ? { ...pendingDaemonSession, leases: remaining } : null;
  }

  function activeDaemonSession(
    service: StandbyRemoteDesktopService | null,
  ): { lease: string; peer: string; leases?: string[] } | null {
    if (!service?.isDesktopStandby) {
      pendingDaemonSession = null;
      return null;
    }
    const current = filteredBridgeSession(service);
    if (pendingDaemonSession) {
      if (pendingDaemonSession.service !== service) {
        pendingDaemonSession = null;
      } else if (
        current &&
        current.peer === pendingDaemonSession.peer &&
        pendingDaemonSession.leases.every((id) => current.leases.includes(id))
      ) {
        pendingDaemonSession = null;
        return current;
      } else if (!current) {
        if (now() - pendingDaemonSession.startedAt < PENDING_DAEMON_SESSION_TTL_MS) {
          return {
            lease: pendingDaemonSession.leases[0],
            peer: pendingDaemonSession.peer,
            leases: [...pendingDaemonSession.leases],
          };
        }
        return null;
      } else {
        return null;
      }
    }
    return current;
  }

  function fetchStatusBounded(
    service: StandbyRemoteDesktopService,
  ): Promise<{ activeRemoteDesktop?: { lease: string; peer: string; leases?: string[] } | null } | null> {
    if (typeof service.fetchStatus !== 'function') return Promise.resolve(null);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), STATUS_RECONCILE_TIMEOUT_MS);
      timer.unref?.();
      service.fetchStatus!()
        .then(
          (status) => {
            clearTimeout(timer);
            resolve(status);
          },
          () => {
            clearTimeout(timer);
            resolve(null);
          },
        );
    });
  }

  async function resolveActiveDaemonSession(
    service: StandbyRemoteDesktopService | null,
  ): Promise<{ lease: string; peer: string; leases?: string[] } | null> {
    const immediate = activeDaemonSession(service);
    if (immediate) return immediate;
    if (!service?.isDesktopStandby || !pendingDaemonSession || pendingDaemonSession.service !== service) {
      return null;
    }
    const pending = pendingDaemonSession;
    const fallback = filteredBridgeSession(service);
    if (typeof service.fetchStatus !== 'function') {
      if (fallback) {
        if (fallback.peer === pending.peer) {
          const leases = [...new Set([...fallback.leases, ...pending.leases])];
          if (pendingDaemonSession === pending) {
            pendingDaemonSession = {
              service,
              peer: fallback.peer,
              leases,
              startedAt: pending.startedAt,
            };
          }
          return { lease: leases[0], peer: fallback.peer, leases };
        }
        if (pendingDaemonSession === pending) pendingDaemonSession = null;
        return fallback;
      }
      if (pendingDaemonSession === pending) pendingDaemonSession = null;
      return null;
    }
    const status = await fetchStatusBounded(service);
    if (!status) {
      if (fallback && fallback.peer === pending.peer) {
        const leases = [...new Set([...fallback.leases, ...pending.leases])];
        return { lease: leases[0], peer: pending.peer, leases };
      }
      return { lease: pending.leases[0], peer: pending.peer, leases: [...pending.leases] };
    }
    const live = activeLeasesOf(status.activeRemoteDesktop);
    if (!live) {
      if (pendingDaemonSession === pending) pendingDaemonSession = null;
      return null;
    }
    if (pendingDaemonSession === pending) {
      pendingDaemonSession = {
        service,
        peer: live.peer,
        leases: [...live.leases],
        startedAt: now(),
      };
    }
    return live;
  }

  async function windowsDesktopLocked(
    access?: { lockState?: StandbyDesktopLockState } | null,
  ): Promise<boolean> {
    if (deps.platform() !== 'win32') return false;
    const readLockState = deps.readLockState ?? deps.readDesktopLockState;
    if (readLockState) {
      const state = await readLockState().catch(() => 'unavailable' as const);
      if (state === 'locked') return true;
      if (state === 'unlocked') return false;
    }
    return access?.lockState === 'locked';
  }

  async function standbyPermissionsReady(service: StandbyRemoteDesktopService): Promise<boolean> {
    if (activeDaemonSession(service) !== null) return true;
    const access = await service.desktopPermissions().catch(() => null);
    if (!access?.capture || !access.control) return false;
    return !(await windowsDesktopLocked(access));
  }

  async function stopDaemonForTakeover(
    service: StandbyRemoteDesktopService,
    active: { lease: string; peer: string; leases?: string[] },
  ): Promise<void> {
    const targets = active.leases?.length ? active.leases : [active.lease];
    let endedLeaseError = false;
    for (const leaseId of targets) {
      try {
        await service.requestDesktop(active.peer, { op: 'stop', lease: leaseId });
      } catch (error) {
        if (!isEndedLeaseError(error)) throw error;
        endedLeaseError = true;
      }
      rememberBounded(displacedDaemonLeases, leaseId);
      markDaemonLeaseInactive(leaseId);
      removePendingDaemonLeases(service, [leaseId]);
    }
    rememberBounded(displacedPeers, active.peer);
    if (endedLeaseError && typeof service.fetchStatus === 'function') {
      const status = await fetchStatusBounded(service);
      if (!status) throw new Error('DESKTOP_BUSY');
      const live = activeLeasesOf(status.activeRemoteDesktop);
      if (live) {
        pendingDaemonSession = {
          service,
          peer: live.peer,
          leases: [...live.leases],
          startedAt: now(),
        };
        throw new Error('DESKTOP_BUSY');
      }
    }
    deps.onOverlaySync();
  }

  async function startEmbedded(
    token: StartToken,
    peer: string,
    value: unknown,
    source: 'relay' | 'media',
    kind: 'desktop' | 'handoff' | 'screen',
    isResume: boolean,
  ): Promise<unknown> {
    const result = await deps.requestEmbedded(peer, value, source);
    const lease = readLeaseId(result);
    if (lease) {
      rememberBounded(embeddedLeases, lease);
      token.lease = lease;
      token.endpoint = 'embedded';
      rememberStartedLease(token);
    }
    const invalid = missingConfirmation(token, result);
    if (invalid || token.cancelled || !deps.isAuthorized(peer)) {
      if (lease && deps.hasEmbeddedLease(lease) && !token.cleanupIssued) {
        await deps.stopEmbeddedForCancel(peer).catch(() => {});
      }
      if (invalid) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
      throw new Error('DESKTOP_LEASE_EXPIRED');
    }
    if (!isResume) displacedPeers.delete(peer);
    if (lease && kind === 'desktop' && token.protectedDisplay === undefined) protectedPeers.delete(peer);
    embeddedSessionKind = kind;
    return result;
  }

  async function startOnDaemon(
    token: StartToken,
    service: StandbyRemoteDesktopService,
    peer: string,
    value: unknown,
    priorLeases: ReadonlyArray<string | null | undefined>,
    isResume: boolean,
    preserveSamePeer = false,
  ): Promise<unknown> {
    token.endpoint = 'daemon';
    token.daemonService = service;
    const result = await service.requestDesktop(peer, value);
    const lease = readLeaseId(result);
    if (lease) {
      token.lease = lease;
      rememberStartedLease(token);
    }
    const invalid = missingConfirmation(token, result);
    if (invalid || token.cancelled || !deps.isAuthorized(peer)) {
      if (lease) {
        for (const prior of priorLeases) {
          if (prior && prior !== lease) markDaemonLeaseInactive(prior);
        }
        let stopped = false;
        if (token.cleanupIssued) {
          stopped = true;
        } else {
          try {
            await service.requestDesktop(peer, { op: 'stop', lease });
            stopped = true;
          } catch (error) {
            stopped = isEndedLeaseError(error);
          }
        }
        if (stopped) {
          rememberBounded(displacedDaemonLeases, lease);
          markDaemonLeaseInactive(lease);
          removePendingDaemonLeases(service, [lease, ...priorLeases]);
          forgetStartedLease(lease);
        } else {
          displacedDaemonLeases.delete(lease);
          inactiveDaemonLeases.delete(lease);
          recordPendingDaemonLease(service, peer, lease, priorLeases, preserveSamePeer);
        }
      }
      if (invalid) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
      throw new Error('DESKTOP_LEASE_EXPIRED');
    }
    if (lease) {
      displacedDaemonLeases.delete(lease);
      inactiveDaemonLeases.delete(lease);
      for (const prior of priorLeases) {
        if (prior && prior !== lease) markDaemonLeaseInactive(prior);
      }
      recordPendingDaemonLease(service, peer, lease, priorLeases, preserveSamePeer);
    }
    if (!isResume) displacedPeers.delete(peer);
    if (lease && token.protectedDisplay === undefined) protectedPeers.delete(peer);
    return result;
  }

  function checkProtectedDaemon(token: StartToken, caps: unknown): void {
    if (token.protectedDisplay === undefined) return;
    if (!caps || typeof caps !== 'object' || !supportsProtectedStart(caps, deps.platform()))
      throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
    assertDaemonStartReady(caps, token.protectedDisplay);
  }

  function cancel(peer?: string): void {
    for (const token of activeStarts) {
      if (!peer || token.peer === peer) token.cancelled = true;
    }
  }

  function cancelTokens(tokens: ReadonlySet<StartToken>): void {
    for (const token of tokens) token.cancelled = true;
  }

  async function stopTrackedStart(token: StartToken): Promise<boolean> {
    const lease = token.lease;
    if (!lease || token.cleanupIssued) return false;
    token.cleanupIssued = true;
    if (token.endpoint === 'embedded') {
      if (!deps.hasEmbeddedLease(lease)) {
        forgetStartedLease(lease);
        return false;
      }
      try {
        await deps.requestEmbedded(token.peer, { op: 'stop', lease }, 'relay');
      } catch (error) {
        if (isEndedLeaseError(error)) {
          forgetStartedLease(lease);
          return false;
        }
        throw error;
      }
      forgetStartedLease(lease);
      rememberBounded(displacedPeers, token.peer);
      return true;
    }
    const service = token.daemonService;
    if (token.endpoint !== 'daemon' || !service?.isDesktopStandby) return false;
    try {
      await service.requestDesktop(token.peer, { op: 'stop', lease });
    } catch (error) {
      if (isEndedLeaseError(error)) {
        forgetStartedLease(lease);
        return false;
      }
      throw error;
    }
    forgetStartedLease(lease);
    rememberBounded(displacedDaemonLeases, lease);
    markDaemonLeaseInactive(lease);
    removePendingDaemonLeases(service, [lease]);
    rememberBounded(displacedPeers, token.peer);
    return true;
  }

  async function route(
    peer: string,
    value: unknown,
    source: 'relay' | 'media' = 'relay',
  ): Promise<unknown> {
    const parsed = parseRemoteDesktopRequest(value);
    if (parsed.op === 'start' && parsed.handoff !== undefined && deps.platform() === 'win32') {
      if (!deps.isAuthorized(peer))
        throw new Error(source === 'relay' ? 'DESKTOP_LEASE_EXPIRED' : 'DESKTOP_DISABLED');
      throw new Error('DESKTOP_HANDOFF_UNAVAILABLE');
    }
    if (source !== 'relay') return deps.requestEmbedded(peer, value, source);
    if (parsed.op === 'screens' || parsed.op === 'permissions') {
      return deps.requestEmbedded(peer, value, source);
    }
    if (parsed.op === 'sessions') {
      if (!deps.isAuthorized(peer)) throw new Error('DESKTOP_DISABLED');
      syncEmbeddedKind();
      const merged = new Map<string, RemoteDesktopActiveSession>();
      const addSessions = (items: readonly RemoteDesktopActiveSession[]) => {
        for (const item of items) {
          const key = `${item.peerDeviceId}\0${item.kind}`;
          const existing = merged.get(key);
          if (existing) {
            for (const id of item.displayIds) {
              if (!existing.displayIds.includes(id)) existing.displayIds.push(id);
            }
            if (item.controlling) existing.controlling = true;
            if (item.privacyActive) existing.privacyActive = true;
          } else {
            merged.set(key, { ...item, displayIds: [...item.displayIds] });
          }
        }
      };
      const embeddedReply = parseRemoteDesktopSessionsReply(
        await deps.requestEmbedded(peer, value, source).catch((error) => {
          if (isLegacyUnsupportedDaemonOpError(error)) return null;
          throw error;
        }),
      );
      if (embeddedReply) addSessions(embeddedReply.sessions);
      const service = deps.getStandbyService();
      if (service?.isDesktopStandby) {
        let daemonSessions: RemoteDesktopActiveSession[] | null = null;
        try {
          const reply = parseRemoteDesktopSessionsReply(await service.requestDesktop(peer, value));
          daemonSessions = reply ? reply.sessions : [];
        } catch (error) {
          if (!isLegacyUnsupportedDaemonOpError(error)) throw error;
          const fallback = await resolveActiveDaemonSession(service).catch(() => null);
          if (fallback) {
            const raw =
              service.currentRemoteDesktop?.peer === fallback.peer
                ? service.currentRemoteDesktop
                : null;
            daemonSessions = [
              {
                peerDeviceId: fallback.peer,
                displayIds: raw?.displayId ? [raw.displayId] : [],
                controlling: raw?.controlling === true,
                kind: 'desktop',
              },
            ];
          }
        }
        if (daemonSessions) addSessions(daemonSessions);
      }
      return { sessions: [...merged.values()] } satisfies RemoteDesktopSessionsReply;
    }
    if (parsed.op === 'forceStop') {
      if (!deps.isAuthorized(peer)) throw new Error('DESKTOP_DISABLED');
      syncEmbeddedKind();
      const targetPeer = parsed.peerDeviceId;
      const wantLock = parsed.lockScreen === true;
      const stopPayload = {
        op: 'forceStop' as const,
        ...(targetPeer ? { peerDeviceId: targetPeer } : {}),
      };
      const lockPayload = { ...stopPayload, lockScreen: true as const };
      let totalStopped = 0;
      let locked = false;
      const embeddedBeforePeer = deps.embeddedPeer();
      const embeddedBeforeLeases = deps.embeddedLeases?.() ?? [];
      const service = deps.getStandbyService();
      const forceStopSequence = startSequence;
      const forceStopStarts = new Set(
        [...activeStarts].filter((token) => token.sequence <= forceStopSequence &&
          (!targetPeer || token.peer === targetPeer)),
      );
      if (!wantLock) cancelTokens(forceStopStarts);
      let daemonSnapshotKnown = false;
      let daemonHasPostStart = false;
      const snapshotBeforeForceStop = (
        active: { lease: string; peer: string; leases?: string[] } | null,
      ) => filterDaemonSnapshot(active, forceStopSequence, () => {
        daemonHasPostStart = true;
      });
      const detectPostDaemonStart = (): boolean => {
        const detected = [...activeStarts].some((token) =>
          token.endpoint === 'daemon' && token.sequence > forceStopSequence &&
          (!targetPeer || token.peer === targetPeer),
        ) || [...startedLeases.values()].some((item) =>
          item.endpoint === 'daemon' && item.sequence > forceStopSequence &&
          (!targetPeer || item.peer === targetPeer),
        );
        if (detected) daemonHasPostStart = true;
        return detected;
      };
      let daemonBefore = service?.isDesktopStandby
        ? snapshotBeforeForceStop(activeDaemonSession(service))
        : null;
      if (daemonBefore) daemonSnapshotKnown = true;
      if (!daemonBefore && service?.isDesktopStandby) {
        daemonBefore = snapshotBeforeForceStop(await resolveActiveDaemonSession(service).catch(() => null));
        if (daemonBefore) daemonSnapshotKnown = true;
      }
      if (service?.isDesktopStandby && (targetPeer ? daemonBefore?.peer !== targetPeer : !daemonBefore)) {
        const status = await fetchStatusBounded(service);
        if (status) {
          daemonSnapshotKnown = true;
          daemonBefore = snapshotBeforeForceStop(activeLeasesOf(status.activeRemoteDesktop));
        } else if (typeof service.fetchStatus === 'function') {
          daemonBefore = null;
          daemonSnapshotKnown = false;
        }
      }
      const embeddedTargetLeases = embeddedBeforeLeases.filter(
        (item) => !targetPeer || item.peer === targetPeer,
      );
      const daemonSnapshotConfirmedIdle = daemonSnapshotKnown && !daemonBefore;
      const embeddedTargeted = embeddedBeforeLeases.length > 0
        ? embeddedTargetLeases.length > 0
        : Boolean(embeddedBeforePeer && (!targetPeer || embeddedBeforePeer === targetPeer));
      const daemonTargeted = Boolean(
        daemonBefore && (!targetPeer || daemonBefore.peer === targetPeer),
      );

      const daemonCandidate = Boolean(
        service?.isDesktopStandby &&
        (!targetPeer || (daemonBefore ? daemonTargeted : !daemonSnapshotKnown)),
      );
      const embeddedLockFailure = { error: null as unknown };
      const daemonLockFailure = { error: null as unknown };
      let daemonLegacyLockFailure = false;
      let embeddedLockedByForce = false;
      let daemonLockedByForce = false;
      const recordEmbedded = (reply: RemoteDesktopForceStopReply | null) => {
        if (!reply) return;
        totalStopped += reply.stopped;
        if (reply.stopped > 0 && embeddedBeforePeer) rememberBounded(displacedPeers, embeddedBeforePeer);
      };
      const stopEmbedded = async (payload: unknown): Promise<void> => {
        recordEmbedded(parseRemoteDesktopForceStopReply(
          await deps.requestEmbedded(peer, payload, source),
        ));
      };
      const stopEmbeddedSnapshot = async (): Promise<void> => {
        if (!deps.embeddedLeases || embeddedTargetLeases.length === 0) {
          await stopEmbedded(stopPayload);
          return;
        }
        const current = deps.embeddedLeases();
        const targetLeases = new Set(embeddedTargetLeases.map((item) => item.lease));
        const currentMatchesSnapshot = current.length === targetLeases.size
          && current.every((item) => targetLeases.has(item.lease));
        if (currentMatchesSnapshot) {
          await stopEmbedded(stopPayload);
          return;
        }
        for (const item of embeddedTargetLeases) {
          if (!deps.hasEmbeddedLease(item.lease)) continue;
          await deps.requestEmbedded(item.peer, { op: 'stop', lease: item.lease }, source);
          forgetStartedLease(item.lease);
          totalStopped += 1;
          if (embeddedBeforePeer) rememberBounded(displacedPeers, embeddedBeforePeer);
        }
      };
      const recordDaemonDisplaced = (
        active: { lease: string; peer: string; leases?: string[] } | null,
      ) => {
        if (!active || (targetPeer && active.peer !== targetPeer)) return;
        const leases = active.leases?.length ? active.leases : [active.lease];
        for (const leaseId of leases) {
          rememberBounded(displacedDaemonLeases, leaseId);
          markDaemonLeaseInactive(leaseId);
          forgetStartedLease(leaseId);
        }
        if (service) removePendingDaemonLeases(service, leases);
        rememberBounded(displacedPeers, active.peer);
      };
      const stopDaemon = async (
        payload: unknown,
        activeBefore: { lease: string; peer: string; leases?: string[] } | null,
      ): Promise<RemoteDesktopForceStopReply | null> => {
        if (!service?.isDesktopStandby) return null;
        const reply = parseRemoteDesktopForceStopReply(
          await service.requestDesktop(peer, payload),
        );
        if (reply) totalStopped += reply.stopped;
        recordDaemonDisplaced(activeBefore ?? (daemonHasPostStart ? null : activeDaemonSession(service)));
        return reply;
      };
      const stopDaemonExactly = async (
        active: { lease: string; peer: string; leases?: string[] },
      ): Promise<void> => {
        if (!service?.isDesktopStandby) return;
        await stopDaemonForTakeover(service, active);
        for (const leaseId of active.leases?.length ? active.leases : [active.lease]) {
          forgetStartedLease(leaseId);
        }
        totalStopped += active.leases?.length ?? 1;
      };
      const stopDaemonSnapshot = async (
        activeBefore: { lease: string; peer: string; leases?: string[] } | null,
      ): Promise<void> => {
        if (!service?.isDesktopStandby || !activeBefore) return;
        const beforeLeases = activeBefore.leases?.length ? activeBefore.leases : [activeBefore.lease];
        let stopped = 0;
        for (const leaseId of beforeLeases) {
          try {
            await service.requestDesktop(activeBefore.peer, { op: 'stop', lease: leaseId });
            stopped += 1;
            totalStopped += 1;
            rememberBounded(displacedDaemonLeases, leaseId);
            markDaemonLeaseInactive(leaseId);
            forgetStartedLease(leaseId);
            removePendingDaemonLeases(service, [leaseId]);
          } catch (error) {
            if (!isEndedLeaseError(error)) throw error;
          }
        }
        if (stopped > 0) rememberBounded(displacedPeers, activeBefore.peer);
      };
      const daemonSnapshotMatches = async (
        activeBefore: { lease: string; peer: string; leases?: string[] } | null,
      ): Promise<'match' | 'mismatch' | 'unknown'> => {
        if (!service?.isDesktopStandby) return 'match';
        detectPostDaemonStart();
        if (!activeBefore) {
          return daemonSnapshotConfirmedIdle || daemonHasPostStart ? 'mismatch' : 'match';
        }
        const current = snapshotBeforeForceStop(activeDaemonSession(service));
        if (daemonHasPostStart) return 'mismatch';
        const beforeLeases = activeBefore.leases?.length ? activeBefore.leases : [activeBefore.lease];
        const matches = (candidate: { lease: string; peer: string; leases?: string[] } | null) => {
          if (!candidate || candidate.peer !== activeBefore.peer) return false;
          const currentLeases = candidate.leases?.length ? candidate.leases : [candidate.lease];
          return currentLeases.length === beforeLeases.length &&
            beforeLeases.every((lease) => currentLeases.includes(lease));
        };
        if (matches(current)) return 'match';
        if (typeof service.fetchStatus !== 'function') return 'mismatch';
        const status = await fetchStatusBounded(service);
        if (!status) return 'unknown';
        const live = snapshotBeforeForceStop(activeLeasesOf(status.activeRemoteDesktop));
        return matches(live) && !daemonHasPostStart ? 'match' : 'mismatch';
      };
      const embeddedSnapshotMatches = (): boolean => {
        if (!deps.embeddedLeases) return true;
        const targetLeases = new Set(embeddedTargetLeases.map((item) => item.lease));
        const current = deps.embeddedLeases();
        const currentTarget = targetPeer
          ? current.filter((item) => item.peer === targetPeer)
          : current;
        if ([...activeStarts].some((token) => token.sequence > forceStopSequence &&
          (!targetPeer || token.peer === targetPeer))) return false;
        if (currentTarget.some((item) => isStartedAfter(item.lease, forceStopSequence))) return false;
        return currentTarget.length === targetLeases.size &&
          currentTarget.every((item) => targetLeases.has(item.lease));
      };
      const embeddedFirst = embeddedTargeted || !daemonCandidate;

      if (wantLock && embeddedFirst) {
        try {
          if (embeddedSnapshotMatches()) {
            await stopEmbedded(lockPayload);
            embeddedLockedByForce = true;
          } else {
            await deps.requestEmbedded(peer, { op: 'lockScreen' }, source);
          }
          locked = true;
        } catch (error) {
          if (isDesktopLockUnavailable(error)) embeddedLockFailure.error = error;
          else throw error;
        }
      }
      if (wantLock && !locked && daemonCandidate) {
        try {
          const snapshotMatch = await daemonSnapshotMatches(daemonBefore);
          if (snapshotMatch !== 'match') {
            const reply = await service!.requestDesktop(peer, { op: 'lockScreen' });
            if (!reply || typeof reply !== 'object' ||
              (reply as { locked?: unknown }).locked !== true) {
              throw new Error('DESKTOP_LOCK_UNAVAILABLE');
            }
            locked = true;
          } else {
            const reply = await stopDaemon(lockPayload, daemonBefore);
            if (reply?.locked === true) {
              locked = true;
              daemonLockedByForce = true;
            }
            else daemonLockFailure.error = new Error('DESKTOP_LOCK_UNAVAILABLE');
          }
        } catch (error) {
          if (isDesktopLockUnavailable(error)) daemonLockFailure.error = error;
          else if (isLegacyUnsupportedDaemonOpError(error)) daemonLegacyLockFailure = true;
          else throw error;
        }
      }
      if (wantLock && !locked && daemonCandidate && !embeddedFirst) {
        try {
          if (embeddedTargeted && embeddedSnapshotMatches()) {
            await stopEmbedded(lockPayload);
            embeddedLockedByForce = true;
          } else {
            await deps.requestEmbedded(peer, { op: 'lockScreen' }, source);
          }
          locked = true;
        } catch (error) {
          if (!isDesktopLockUnavailable(error)) throw error;
          throw daemonLockFailure.error ?? error;
        }
      }
      if (wantLock && !locked && embeddedLockFailure.error &&
        service?.isDesktopStandby && !daemonCandidate) {
        try {
          const reply = await service.requestDesktop(peer, { op: 'lockScreen' });
          if (!reply || typeof reply !== 'object' ||
            (reply as { locked?: unknown }).locked !== true) {
            throw new Error('DESKTOP_LOCK_UNAVAILABLE');
          }
          locked = true;
        } catch (error) {
          if (isDesktopLockUnavailable(error) || isLegacyUnsupportedDaemonOpError(error)) {
            daemonLockFailure.error = new Error('DESKTOP_LOCK_UNAVAILABLE');
          } else {
            throw error;
          }
        }
      }
      if (wantLock && !locked) {
        throw embeddedLockFailure.error ?? daemonLockFailure.error ?? new Error('DESKTOP_LOCK_UNAVAILABLE');
      }
      if (wantLock) {
        cancelTokens(forceStopStarts);
        for (const token of forceStopStarts) {
          if (await stopTrackedStart(token)) totalStopped += 1;
        }
      } else {
        for (const token of forceStopStarts) {
          if (await stopTrackedStart(token)) totalStopped += 1;
        }
      }

      if (!embeddedLockedByForce && embeddedTargeted) {
        await stopEmbeddedSnapshot();
      }
      if (service?.isDesktopStandby && daemonCandidate && !daemonLockedByForce) {
        if (daemonLegacyLockFailure) {
          const active = daemonBefore ?? (
            daemonSnapshotConfirmedIdle
              ? null
              : snapshotBeforeForceStop(await resolveActiveDaemonSession(service).catch(() => null))
          );
          const snapshotMatch = active ? await daemonSnapshotMatches(active) : 'mismatch';
          if (active && (!targetPeer || active.peer === targetPeer)) {
            if (snapshotMatch === 'match') await stopDaemonExactly(active);
            else await stopDaemonSnapshot(active);
          }
        } else {
          try {
            const snapshotMatch = await daemonSnapshotMatches(daemonBefore);
            if (snapshotMatch === 'match') await stopDaemon(stopPayload, daemonBefore);
            else if (daemonBefore) await stopDaemonSnapshot(daemonBefore);
          } catch (error) {
            if (!isLegacyUnsupportedDaemonOpError(error)) throw error;
            const active = daemonBefore ?? (
              daemonSnapshotConfirmedIdle
                ? null
                : snapshotBeforeForceStop(await resolveActiveDaemonSession(service).catch(() => null))
            );
            const snapshotMatch = active ? await daemonSnapshotMatches(active) : 'mismatch';
            if (active && (!targetPeer || active.peer === targetPeer)) {
              if (snapshotMatch === 'match') await stopDaemonExactly(active);
              else await stopDaemonSnapshot(active);
            }
          }
        }
      }
      deps.onOverlaySync();
      return {
        stopped: totalStopped,
        ...(wantLock ? { locked } : {}),
      } satisfies RemoteDesktopForceStopReply;
    }
    if (parsed.op === 'lockScreen') {
      if (!deps.isAuthorized(peer)) throw new Error('DESKTOP_DISABLED');
      const service = deps.getStandbyService();
      if (service?.isDesktopStandby) {
        try {
          return await service.requestDesktop(peer, value);
        } catch (error) {
          const message = error instanceof Error ? error.message : '';
          if (!isLegacyUnsupportedDaemonOpError(error) && message !== 'DESKTOP_LOCK_UNAVAILABLE') {
            throw error;
          }
        }
      }
      return deps.requestEmbedded(peer, value, source);
    }
    if (parsed.op === 'capabilities') {
      syncEmbeddedKind();
      const service = deps.getStandbyService();
      const embeddedBlocksDaemon =
        deps.hasEmbeddedState() &&
        embeddedSessionKind !== 'handoff' &&
        embeddedSessionKind !== 'screen';
      if (service?.isDesktopStandby && !embeddedBlocksDaemon && (await standbyPermissionsReady(service))) {
        const caps = await service.requestDesktop(peer, value);
        const merged = mergeStandbyCapabilities(caps, deps.platform());
        if (merged && typeof merged === 'object') {
          const mergedCaps = merged as Partial<RemoteDesktopCapabilities>;
          if (!deps.isAuthorized(peer)) {
            delete mergedCaps.privacyScreenOnStart;
          } else if (mergedCaps.version === 1 && mergedCaps.enabled === true) {
            mergedCaps.sessionControl = true;
          }
        }
        return merged;
      }
      return deps.requestEmbedded(peer, value, source);
    }
    if (parsed.op === 'start') {
      const token: StartToken = { sequence: ++startSequence, peer, cancelled: false };
      activeStarts.add(token);
      try {
        return await withStartGuard(peer, parsed.multiDisplay === true, async () => {
          assertStartCurrent(token);
          if (parsed.resume === true && displacedPeers.has(peer)) {
            throw new Error('DESKTOP_STOPPED');
          }
          syncEmbeddedKind();
          const service = deps.getStandbyService();
          const embeddedOnly = parsed.handoff !== undefined || parsed.screen !== undefined;
          const isResume = parsed.resume === true;
          if (!embeddedOnly) {
            if (parsed.privacyScreenOnStart) {
              token.protectedDisplay = parsed.displayId;
              rememberBounded(protectedPeers, peer);
            } else if (isResume && protectedPeers.has(peer)) {
              throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
            }
          }
          if (embeddedOnly) {
            if (!deps.hasEmbeddedState()) {
              const daemonActive = await resolveActiveDaemonSession(service);
              assertStartCurrent(token);
              if (daemonActive) {
                if (!parsed.takeover) throw new Error('DESKTOP_BUSY');
                if (parsed.handoff !== undefined) await deps.preflightHandoff(parsed.handoff);
                if (parsed.screen !== undefined) await deps.preflightScreen(parsed.screen);
                assertStartCurrent(token);
                await stopDaemonForTakeover(service!, daemonActive);
                assertStartCurrent(token);
              }
            }
            return await startEmbedded(
              token,
              peer,
              value,
              source,
              parsed.handoff !== undefined ? 'handoff' : 'screen',
              isResume,
            );
          }
          if (service?.isDesktopStandby) {
            if (deps.hasEmbeddedState()) {
              const embeddedIsSpecial =
                embeddedSessionKind === 'handoff' || embeddedSessionKind === 'screen';
              if (!parsed.takeover || !embeddedIsSpecial) {
                return await startEmbedded(token, peer, value, source, 'desktop', isResume);
              }
              if (await standbyPermissionsReady(service)) {
                assertStartCurrent(token);
                token.endpoint = 'daemon';
                token.daemonService = service;
                const daemonCaps = await service.requestDesktop(peer, { op: 'capabilities' });
                assertStartCurrent(token);
                checkProtectedDaemon(token, daemonCaps);
                assertDaemonStartReady(daemonCaps, parsed.displayId);
                const evictedPeer = deps.embeddedPeer();
                await deps.stopEmbeddedForTakeover();
                if (evictedPeer) rememberBounded(displacedPeers, evictedPeer);
                embeddedSessionKind = null;
                deps.onOverlaySync();
                assertStartCurrent(token);
                return await startOnDaemon(
                  token,
                  service,
                  peer,
                  value,
                  [
                    ...(pendingDaemonSession?.leases ?? []),
                    ...(service.currentRemoteDesktop?.leases?.length
                      ? service.currentRemoteDesktop.leases
                      : [service.currentRemoteDesktop?.lease]),
                  ],
                  isResume,
                  false,
                );
              }
              assertStartCurrent(token);
              return await startEmbedded(token, peer, value, source, 'desktop', isResume);
            }
            const activeBefore = await resolveActiveDaemonSession(service);
            assertStartCurrent(token);
            if (activeBefore || (await standbyPermissionsReady(service))) {
              assertStartCurrent(token);
              if (token.protectedDisplay !== undefined) {
                token.endpoint = 'daemon';
                token.daemonService = service;
                const caps = await service.requestDesktop(peer, { op: 'capabilities' });
                assertStartCurrent(token);
                checkProtectedDaemon(token, caps);
              }
              const preserveSamePeer = parsed.multiDisplay === true;
              const priorLeases: Array<string | null | undefined> = [];
              if (activeBefore && (!preserveSamePeer || activeBefore.peer !== peer)) {
                priorLeases.push(...(activeBefore.leases?.length ? activeBefore.leases : [activeBefore.lease]));
              }
              if (pendingDaemonSession && (!preserveSamePeer || pendingDaemonSession.peer !== peer)) {
                priorLeases.push(...pendingDaemonSession.leases);
              }
              if (service.currentRemoteDesktop && (!preserveSamePeer || service.currentRemoteDesktop.peer !== peer)) {
                priorLeases.push(...(service.currentRemoteDesktop.leases?.length
                  ? service.currentRemoteDesktop.leases
                  : [service.currentRemoteDesktop.lease]));
              }
              return await startOnDaemon(
                token,
                service,
                peer,
                value,
                priorLeases,
                isResume,
                preserveSamePeer,
              );
            }
            assertStartCurrent(token);
          }
          return await startEmbedded(token, peer, value, source, 'desktop', isResume);
        });
      } finally {
        activeStarts.delete(token);
      }
    }
    syncEmbeddedKind();
    if (deps.hasEmbeddedLease(parsed.lease) || embeddedLeases.has(parsed.lease)) {
      return deps.requestEmbedded(peer, value, source);
    }
    if (displacedDaemonLeases.has(parsed.lease)) {
      throw new Error('DESKTOP_STOPPED');
    }
    if (deps.hasEmbeddedState()) {
      return deps.requestEmbedded(peer, value, source);
    }
    const service = deps.getStandbyService();
    if (service?.isDesktopStandby && (await standbyPermissionsReady(service))) {
      const result = await service.requestDesktop(peer, value);
      if (parsed.op === 'stop') {
        markDaemonLeaseInactive(parsed.lease);
        removePendingDaemonLeases(service, [parsed.lease]);
      }
      return result;
    }
    return deps.requestEmbedded(peer, value, source);
  }

  return { route, cancel };
}
