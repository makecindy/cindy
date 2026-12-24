import { evictTaskTagCatalog } from '../task-tags/taskTagEvents';

import { useCallback, useEffect, useRef } from 'react';
import {
  CONTROLLED_PLUGIN_ENGINES_CHANGED_CHANNEL,
  PLUGIN_ENGINES_CHANGED_CHANNEL,
  RECENT_WORKDIRS_CHANGED_CHANNEL,
  isScopedPeer,
  isSharedTaskPeer,
  readProviderMetadataContinuity,
} from '@cindy/device-link';
import {
  isPatchableSkippedScheduleEvent,
  projectScheduleEvent,
} from '@cindy/maker-shared/schedule-events';
import { isCindyApp } from '@cindy/maker-shared/device-list';
import { historyTurnEnded } from '@cindy/maker-shared/message-window';
import { PROJECT_ALIASES_CHANGED_CHANNEL } from '@cindy/maker-shared/project-alias-sync';
import { useWindowShown } from '@/hooks/useWindowVisible';
import { useAuth } from '@/contexts/AuthContext';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { readDeviceLinkRecentWorkdirs } from './remoteRecentWorkdirs';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import { createLogger } from '@/lib/logger';
import { makerChatStore } from '@/lib/makerChatStore';
import {
  remoteProjectsStore,
  retryRemoteSessionStatus,
  setRemoteReseedImpl,
  setRemoteSessionBootstrapRetryImpl,
  type RemoteSessionStatus,
} from './remoteProjectsStore';
import {
  clearRemoteSessionActivity,
  removeRemoteSessionActivityForDevice,
} from './remoteSessionActivityStore';
import { revokedDevicesStore } from './revokedDevicesStore';
import { createRevokedPeerPresenceGate } from './revokedPeerPresenceGate';
import { unresponsiveDevicesStore } from './unresponsiveDevicesStore';
import { untrustedTransportDevicesStore } from './untrustedTransportDevicesStore';
import {
  subscribeDeviceLinkDeviceListChanges,
  subscribeDeviceLinkDeviceRemoval,
} from './useDeviceLinkDeviceList';
import {
  collectSessionListSnapshot,
  refreshRemoteDeviceSessions,
  remoteScheduleIndexLastRead,
  remoteScheduleIndexReadSeq,
} from './refreshRemoteSessions';
import {
  capturePeerUpstreamAttempt,
  clearAllPeerUpstreamDisconnected,
  clearPeerUpstreamDisconnected,
  isPeerUpstreamDisconnected,
  isPeerUpstreamDisconnectedError,
  isPeerUpgradingError,
  isPermanentRemoteRejection,
  isRemoteSessionSyncPaused,
  pauseRemoteSessionSync,
  recordPeerUpstreamDisconnected,
  remoteSessionSyncPauseRemainingMs,
  resumeRemoteSessionSync,
} from './remoteChannelBackoff';
import {
  cancelSessionListPersist,
  clearCachedDevice,
  clearMirrorCacheAccountState,
  readCachedSessionList,
  scheduleSessionListPersist,
  sessionListOwnerTokensReady,
} from './mirrorCacheClient';
import { localDeviceControl } from './localDeviceControl';
import { prefetchDeviceCapabilities, evictDeviceCapabilities } from '@/hooks/useAgentCapabilities';
import { prefetchDeviceProviders, evictDeviceProviders } from '@/hooks/useDeviceProviders';
import { invalidateModelCatalogTransportProbe, MODEL_CATALOG_TARGET_ACCESS_REVOKED } from '@/lib/invokeModelCatalog';
import { refreshRemoteCatalogSnapshot } from '@/lib/remoteCatalogSnapshot';
import {
  invalidateDetachedControlledModelLocations,
  registerControlledCatalogPushWatcher,
} from '@/hooks/useControlledModelLocations';
import {
  applyDeviceLinkStateSnapshot,
  retainDeviceLinkConnectionState,
} from '@/features/cc-agent/hooks/useRemoteSessionConnection';
import {
  CONTROLLED_MODEL_CATALOG_CHANGED,
  isModelCatalogSourceChange,
  parseModelCatalogKey,
  readReceivedCatalogChangeSequence,
} from '../../../shared/controlledModelCatalog';
import { PROVIDER_GROUP_IPC } from '../../../shared/providerGroup';
import {
  evictDeviceGitSafetySettings,
  prefetchDeviceGitSafetySettings,
} from '@/hooks/useGitSafetySettings';
import {
  evictRemotePluginEngines,
  hasRemotePluginEngineSubscribers,
  markRemotePluginEnginesStale,
  notifyControlledPluginEnginesChanged,
  notifyRemotePluginEnginesChanged,
  prefetchRemotePluginEngines,
} from '@/hooks/usePluginEngines';
import { isPluginEngineKind } from '../../../shared/pluginEngines';
import { extractIpcError } from '@/utils/ipcError';
import { remoteProjectAliases } from './remoteProjectAliases';
import {
  clearOfflineInboxIntentsForDevice,
  listAllOfflineInboxIntents,
  resetOfflineInboxIntents,
  startOfflineInboxIntentsSync,
  subscribeOfflineInboxIntents,
} from './offlineInboxIntentsStore';
import { replayOfflineInboxIntentsForDevice } from './offlineInboxReplay';
import { MACHINE_ALL, machineSelectionEquals, useSelectedMachineId } from './selectedMachineStore';
import { getEffectiveSelectedMachineId } from './useMachineSwitcher';
import {
  flushPendingRemoteReceiptsForDevice,
  hasPendingRemoteReceiptRetry,
  isDeviceSessionViewed,
} from '@/lib/sessionAttentionStore';
import { flushPendingRemoteScheduleRunReads } from '../scheduler/lib/scheduleRunReadSync';

const log = createLogger('device-link-remote-projects');

const SESSION_LIST_TOKEN_RETRY_BASE_MS = 2_000;
const SESSION_LIST_TOKEN_RETRY_MAX_MS = 30_000;
const ARCHIVED_SESSION_RETRY_BASE_MS = 2_000;
const ARCHIVED_SESSION_RETRY_MAX_MS = 30_000;

export function nextSessionListTokenRetryDelay(previousMs: number): number {
  if (!Number.isFinite(previousMs) || previousMs < SESSION_LIST_TOKEN_RETRY_BASE_MS) {
    return SESSION_LIST_TOKEN_RETRY_BASE_MS;
  }
  return Math.min(previousMs * 2, SESSION_LIST_TOKEN_RETRY_MAX_MS);
}

export function nextArchivedSessionRetryDelay(previousMs: number): number {
  if (!Number.isFinite(previousMs) || previousMs < ARCHIVED_SESSION_RETRY_BASE_MS) {
    return ARCHIVED_SESSION_RETRY_BASE_MS;
  }
  return Math.min(previousMs * 2, ARCHIVED_SESSION_RETRY_MAX_MS);
}

export function startSessionListTokenRefresh(
  refresh: () => Promise<unknown> = readCachedSessionList,
  isReady: () => boolean = sessionListOwnerTokensReady,
  initialRead?: Promise<unknown>,
): () => void {
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let retryDelayMs = 0;
  const refreshUntilReady = async (read?: Promise<unknown>): Promise<void> => {
    if (cancelled) return;
    await (read ?? refresh());
    if (cancelled) return;
    if (!isReady()) {
      retryDelayMs = nextSessionListTokenRetryDelay(retryDelayMs);
      timer = setTimeout(refreshUntilReady, retryDelayMs);
    }
  };
  void refreshUntilReady(initialRead);
  return () => {
    cancelled = true;
    if (timer) clearTimeout(timer);
  };
}

const RESEED_DEBOUNCE_MS = 300;
const UPGRADING_SUBSCRIBE_RETRY_MS = 250;
const INITIAL_DISCOVERY_WAIT_MS = 10_000;
const SCHEDULE_EVENT_QUIET_MS = 10_000;
const SCHEDULE_EVENT_MAX_WAIT_MS = 30_000;
const PERIODIC_SCHEDULE_INDEX_MS = 5 * 60_000;
const CONNECTING_GRACE_MS = 20_000;
let firstRemoteDeviceBootstrapLogged = false;

const RECONCILE_INTERVAL_MS = 60_000;

const RECONCILE_TICK_MS = 10_000;

const RECONCILE_BACKOFF_MAX_MS = 120_000;

export const REMOTE_RECONCILE_USER_IDLE_MS = 5 * 60_000;

const DIRECTORY_RECOVER_MIN_INTERVAL_MS = 30_000;

export function createRemoteReconcilePresence(opts?: {
  idleMs?: number;
  now?: () => number;
}): {
  isActive(additionalActivityAt?: number): boolean;
  setVisible(visible: boolean): boolean;
  noteActivity(): boolean;
} {
  const idleMs = opts?.idleMs ?? REMOTE_RECONCILE_USER_IDLE_MS;
  const now = opts?.now ?? Date.now;
  let visible = true;
  let lastActivityAt = now();
  const isActive = (additionalActivityAt = -Infinity) =>
    visible && now() - Math.max(lastActivityAt, additionalActivityAt) < idleMs;
  return {
    isActive,
    setVisible(next) {
      const wasActive = isActive();
      visible = next;
      if (next) lastActivityAt = now();
      return !wasActive && isActive();
    },
    noteActivity() {
      const wasActive = isActive();
      lastActivityAt = now();
      return !wasActive && isActive();
    },
  };
}

type RemoteSessionsRefresh = (deviceId: string, name?: string) => Promise<unknown>;

export function createReconcileBackoff(opts?: {
  baseMs?: number;
  maxMs?: number;
  jitter?: (delayMs: number) => number;
  now?: () => number;
}) {
  const baseMs = opts?.baseMs ?? RECONCILE_INTERVAL_MS;
  const maxMs = opts?.maxMs ?? RECONCILE_BACKOFF_MAX_MS;
  const jitter =
    opts?.jitter ?? ((delay: number) => Math.round(delay * (0.85 + Math.random() * 0.3)));
  const now = opts?.now ?? Date.now;
  const state = new Map<string, { failures: number; nextEligibleAt: number }>();
  return {
    shouldAttempt(deviceId: string): boolean {
      const entry = state.get(deviceId);
      return !entry || now() >= entry.nextEligibleAt;
    },
    report(deviceId: string, outcome: 'success' | 'failure' | 'neutral'): void {
      if (outcome === 'neutral') return;
      if (outcome === 'success') {
        state.delete(deviceId);
        return;
      }
      const failures = (state.get(deviceId)?.failures ?? 0) + 1;
      const delay = Math.min(baseMs * 2 ** (failures - 1), maxMs);
      const jittered = Math.min(Math.max(0, jitter(delay)), maxMs);
      state.set(deviceId, { failures, nextEligibleAt: now() + jittered });
    },
    retainOnly(deviceIds: ReadonlySet<string>): void {
      for (const deviceId of state.keys()) {
        if (!deviceIds.has(deviceId)) state.delete(deviceId);
      }
    },
  };
}

export type ReconcileBackoff = ReturnType<typeof createReconcileBackoff>;

type ReconcileScope = (deviceId: string) => boolean;
const reconcilerScopeSetters = new WeakMap<object, (readScope: () => ReconcileScope) => () => void>();

export function limitReconcilerScope(reconciler: object, readScope: () => ReconcileScope): () => void {
  const setScope = reconcilerScopeSetters.get(reconciler);
  if (!setScope) throw new Error('Unknown remote sessions reconciler');
  return setScope(readScope);
}

export function startRemoteSessionsReconciler(
  getEligibleDevices: () => Iterable<readonly [string, string]>,
  refresh: RemoteSessionsRefresh = refreshRemoteDeviceSessions,
  intervalMs = RECONCILE_INTERVAL_MS,
  backoff: ReconcileBackoff = createReconcileBackoff({ baseMs: intervalMs }),
  isActive: () => boolean = () => true,
  cadence?: {
    tickMs: number;
    needsEveryTick?: (deviceId: string) => boolean;
    now?: () => number;
  },
): { stop: () => void; wake: () => void; wakeDevice: (deviceId: string) => void } {
  const tickMs = Math.min(cadence?.tickMs ?? intervalMs, intervalMs);
  const now = cadence?.now ?? Date.now;
  let readScope: (() => ReconcileScope) | undefined;
  const missedWakes = new Map<string, number | undefined>();
  const lastAttemptAt = new Map<string, number>();
  const isDue = (deviceId: string): boolean => {
    if (tickMs >= intervalMs || cadence?.needsEveryTick?.(deviceId)) return true;
    const last = lastAttemptAt.get(deviceId);
    if (last === undefined) {
      lastAttemptAt.set(deviceId, now());
      return false;
    }
    return now() - last >= intervalMs - tickMs / 2;
  };
  const inFlight = new Set<string>();
  const pendingDeviceWakes = new Set<string>();
  let stopped = false;
  const runPass = (opts?: { ignoreBackoff?: boolean; targetDeviceId?: string }) => {
    if (stopped || !isActive()) return;
    const inScope = readScope?.();
    const seen = new Set<string>();
    for (const [deviceId, name] of getEligibleDevices()) {
      seen.add(deviceId);
      if (opts?.targetDeviceId && deviceId !== opts.targetDeviceId) continue;
      if (inFlight.has(deviceId)) continue;
      if (inScope && !cadence?.needsEveryTick?.(deviceId) && !inScope(deviceId)) {
        if (!lastAttemptAt.has(deviceId)) lastAttemptAt.set(deviceId, now());
        if (opts?.ignoreBackoff) missedWakes.set(deviceId, lastAttemptAt.get(deviceId));
        continue;
      }
      const missedWake = missedWakes.has(deviceId) && missedWakes.get(deviceId) === lastAttemptAt.get(deviceId);
      missedWakes.delete(deviceId);
      if (!opts?.ignoreBackoff && !missedWake && (!isDue(deviceId) || !backoff.shouldAttempt(deviceId))) continue;
      lastAttemptAt.set(deviceId, now());
      inFlight.add(deviceId);
      void refresh(deviceId, name)
        .then((result) => {
          if (stopped) return;
          backoff.report(
            deviceId,
            result === 'gave-up' ? 'failure' : result === 'ok' ? 'success' : 'neutral',
          );
        })
        .catch((err) => {
          if (stopped) return;
          backoff.report(deviceId, 'failure');
          log.debug(`periodic sessions reconcile failed for ${deviceId.slice(0, 8)}`, err);
        })
        .finally(() => {
          inFlight.delete(deviceId);
          if (pendingDeviceWakes.delete(deviceId) && !stopped) {
            runPass({ ignoreBackoff: true, targetDeviceId: deviceId });
          }
        });
    }
    if (!opts?.targetDeviceId) {
      backoff.retainOnly(seen);
      for (const deviceId of lastAttemptAt.keys()) {
        if (!seen.has(deviceId)) lastAttemptAt.delete(deviceId);
      }
    }
  };
  const timer = setInterval(runPass, tickMs);
  const reconciler = {
    stop() {
      stopped = true;
      clearInterval(timer);
      inFlight.clear();
      pendingDeviceWakes.clear();
    },
    wake() {
      runPass({ ignoreBackoff: true });
    },
    wakeDevice(deviceId: string) {
      if (inFlight.has(deviceId)) {
        pendingDeviceWakes.add(deviceId);
        return;
      }
      runPass({ ignoreBackoff: true, targetDeviceId: deviceId });
    },
  };
  reconcilerScopeSetters.set(reconciler, (next) => {
    readScope = next;
    return () => runPass();
  });
  return reconciler;
}

type BootstrapMode = 'full' | 'resubscribe';

type IneligibleRemoteProjectAction = 'disconnect' | 'remove' | 'ignore';

export function resolveIneligibleRemoteProjectAction(input: {
  wasEligible: boolean;
  hasCachedShard: boolean;
  isSelf: boolean;
  online: boolean;
  remoteControlEnabled: boolean;
  disabledControl: boolean;
  app?: string;
}): IneligibleRemoteProjectAction {
  if (!input.wasEligible && !input.hasCachedShard) return 'ignore';
  if (input.isSelf || input.disabledControl || !isCindyApp(input.app)) return 'remove';
  if (!input.online) return 'disconnect';
  if (!input.remoteControlEnabled) return 'remove';
  return 'remove';
}

export function useDeviceLinkRemoteProjects(
  periodicReconcileActive = true,
  windowRole: 'main' | 'sidebar' = 'main',
): void {
  const { isAuthenticated, deviceId: selfDeviceId } = useAuth();
  const periodicReconcileActiveRef = useRef(periodicReconcileActive);
  periodicReconcileActiveRef.current = periodicReconcileActive;
  const shown = useWindowShown();
  const shownRef = useRef(shown);
  shownRef.current = shown;
  const archiveShownAt = useRef(-Infinity);
  const wakeArchivedRetriesRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    if (!shown || !periodicReconcileActive) return;
    archiveShownAt.current = Date.now();
    wakeArchivedRetriesRef.current();
  }, [shown, periodicReconcileActive]);
  const mainPresenceRef = useRef(
    windowRole === 'main' ? createRemoteReconcilePresence() : null,
  );
  const wakeRemoteReconcileRef = useRef<() => void>(() => undefined);
  const refreshNewlyScopedRef = useRef<() => void>(() => undefined);
  const machineSelection = useSelectedMachineId();
  const appliedMachineSelectionRef = useRef(machineSelection);
  useEffect(() => {
    if (appliedMachineSelectionRef.current === machineSelection) return;
    appliedMachineSelectionRef.current = machineSelection;
    refreshNewlyScopedRef.current();
  }, [machineSelection]);
  const periodicReconcileWasActiveRef = useRef(periodicReconcileActive);
  useEffect(() => {
    const wasActive = periodicReconcileWasActiveRef.current;
    periodicReconcileWasActiveRef.current = periodicReconcileActive;
    if (periodicReconcileActive && !wasActive) wakeRemoteReconcileRef.current();
  }, [periodicReconcileActive]);
  useEffect(() => {
    const gate = mainPresenceRef.current;
    if (windowRole !== 'main' || !gate) return undefined;
    const syncVisible = () => {
      if (gate.setVisible(document.visibilityState === 'visible')) wakeRemoteReconcileRef.current();
    };
    const note = () => {
      if (gate.noteActivity()) {
        wakeRemoteReconcileRef.current();
        wakeArchivedRetriesRef.current();
      }
    };
    syncVisible();
    document.addEventListener('visibilitychange', syncVisible);
    window.addEventListener('pointerdown', note);
    window.addEventListener('keydown', note);
    return () => {
      document.removeEventListener('visibilitychange', syncVisible);
      window.removeEventListener('pointerdown', note);
      window.removeEventListener('keydown', note);
    };
  }, [windowRole]);

  const startRemoteProjects = useCallback(() => {
    if (!isAuthenticated || !selfDeviceId) {
      remoteProjectsStore.clear();
      remoteProjectAliases.clear();
      clearAllPeerUpstreamDisconnected();
      cancelSessionListPersist();
      return;
    }

    let disposed = false;
    const scheduleEventRefreshes = new Map<
      string,
      { timer: ReturnType<typeof setTimeout>; firstAt: number; onlyFiredRuns: Set<string> | null }
    >();
    const patchedSkippedRuns = new Map<string, Map<string, string>>();
    const scheduleEventsMissed = new Map<string, number>();
    const markScheduleEventMissed = (deviceId: string) =>
      scheduleEventsMissed.set(deviceId, (scheduleEventsMissed.get(deviceId) ?? 0) + 1);
    const finishInitialDiscovery = remoteProjectsStore.beginInitialDiscovery();
    const initialDiscoveryTimer = setTimeout(finishInitialDiscovery, INITIAL_DISCOVERY_WAIT_MS);
    const cacheHydrationBlocked = new Set<string>();
    let directoryGeneration = 0;
    const DIRECTORY_RETRY_BASE_MS = 5_000;
    const DIRECTORY_RETRY_MAX_MS = 60_000;
    const MAX_TIMER_DELAY_MS = 2_147_483_647;
    let directoryRetryTimer: ReturnType<typeof setTimeout> | null = null;
    let directoryRetryDelayMs = DIRECTORY_RETRY_BASE_MS;
    let directoryRetryDeadlineMs = 0;
    let directoryInvalidated = false;
    const TERMINAL_DIRECTORY_IPC_CODES: ReadonlySet<string> = new Set([
      'NOT_FOUND', 'ALREADY_EXISTS', 'INVALID_PARAMS', 'PERMISSION_DENIED',
    ]);
    const isTerminalDirectoryFailure = (err: unknown): boolean =>
      TERMINAL_DIRECTORY_IPC_CODES.has(extractIpcError(err)?.code ?? '');
    let linkOnline: boolean | null = null;
    let linkStopped = false;
    let initialStateSettled = false;
    let directDataDevices = new Set<string>();
    const peerReadable = (deviceId: string) => linkOnline !== false || directDataDevices.has(deviceId);
    let linkStatusPushSeen = false;
    let connectingGraceTimer: ReturnType<typeof setTimeout> | null = null;
    let linkExpectedToConnect: boolean | null = null;
    const clearConnectingGrace = (): void => {
      if (connectingGraceTimer) clearTimeout(connectingGraceTimer);
      connectingGraceTimer = null;
    };
    const markAllConnecting = (): void => {
      remoteProjectsStore.markAllConnecting((deviceId) => !isSharedTaskPeer(deviceId) && !directDataDevices.has(deviceId));
      clearConnectingGrace();
      connectingGraceTimer = setTimeout(() => {
        connectingGraceTimer = null;
        if (disposed || linkOnline) return;
        remoteProjectsStore.markAllDisconnected((deviceId) => !isSharedTaskPeer(deviceId) && !directDataDevices.has(deviceId));
      }, CONNECTING_GRACE_MS);
    };
    const eligible = new Map<string, string>();
    const control = localDeviceControl();
    const disabledControlDeviceIds = control.disabled;
    const activeReseedTimers = new Map<string, ReturnType<typeof setTimeout>>();
    type ArchivedRead = {
      epoch: number;
      delayMs: number;
      retryAt: number | null;
      pendingDemand: boolean;
      timer?: ReturnType<typeof setTimeout>;
    };
    const archivedReads = new Map<string, ArchivedRead>();
    const watching = (additionalActivityAt?: number) =>
      periodicReconcileActiveRef.current && (mainPresenceRef.current?.isActive(additionalActivityAt) ?? true);
    const observingArchive = (pendingDemand = false) =>
      shownRef.current && (pendingDemand ? periodicReconcileActiveRef.current : watching(archiveShownAt.current));
    const bootstrapTasks = new Map<
      string,
      {
        promise: Promise<void>;
        rerun: boolean;
        name: string;
        lifecycleEpoch: number;
        mode: BootstrapMode;
      }
    >();
    const sessionsSubscribeRetry = new Set<string>();
    let ensureRecoveryTimer: () => void = () => undefined;
    const directoryRecoverAt = new Map<string, number>();
    const unverifiedCatalogs = new Map<string, number | undefined>();

    const isDeviceConnected = (deviceId: string): boolean =>
      remoteProjectsStore.getDeviceIds().includes(deviceId);

    const isAccessRevoked = (err: unknown): boolean =>
      extractIpcError(err)?.code === 'DEVICE_LINK_ACCESS_REVOKED';

    const clearArchivedSessionRetry = (deviceId: string): void => {
      clearTimeout(archivedReads.get(deviceId)?.timer);
      archivedReads.delete(deviceId);
    };

    const cancelDeviceReseeds = (deviceId: string): void => {
      clearTimeout(activeReseedTimers.get(deviceId));
      activeReseedTimers.delete(deviceId);
      clearArchivedSessionRetry(deviceId);
    };

    const currentArchiveRead = (deviceId: string, read: ArchivedRead): boolean =>
      !disposed && archivedReads.get(deviceId) === read && eligible.has(deviceId)
      && read.epoch === remoteProjectsStore.getDeviceLifecycleEpoch(deviceId);

    const armArchivedRetry = (deviceId: string, read: ArchivedRead): void => {
      if (read.retryAt === null || read.timer || !observingArchive(read.pendingDemand)) return;
      if (!currentArchiveRead(deviceId, read) || !peerReadable(deviceId)) {
        if (archivedReads.get(deviceId) === read) clearArchivedSessionRetry(deviceId);
        return;
      }
      const wait = Math.max(0, read.retryAt - Date.now(), remoteSessionSyncPauseRemainingMs(deviceId));
      read.timer = setTimeout(() => {
        read.timer = undefined;
        if (!currentArchiveRead(deviceId, read) || !peerReadable(deviceId) || !observingArchive(read.pendingDemand)) return;
        if (isRemoteSessionSyncPaused(deviceId)) return armArchivedRetry(deviceId, read);
        retryRemoteSessionStatus(deviceId, 'archived');
      }, wait + RESEED_DEBOUNCE_MS);
    };

    wakeArchivedRetriesRef.current = () => {
      for (const [deviceId, read] of archivedReads) armArchivedRetry(deviceId, read);
    };

    const scheduleArchivedSessionRetry = (deviceId: string): void => {
      const read = archivedReads.get(deviceId);
      if (!read || !currentArchiveRead(deviceId, read)) return;
      read.pendingDemand = false;
      read.delayMs = nextArchivedSessionRetryDelay(read.delayMs);
      read.retryAt = Date.now() + read.delayMs;
      armArchivedRetry(deviceId, read);
    };

    const resumeDeviceSessionSync = (deviceId: string, keepUpstreamProbe = false): void => {
      const wasPaused = isRemoteSessionSyncPaused(deviceId);
      if (!keepUpstreamProbe) clearPeerUpstreamDisconnected(deviceId);
      resumeRemoteSessionSync(deviceId);
      const read = archivedReads.get(deviceId);
      if (!wasPaused || !read || read.retryAt === null) return;
      clearTimeout(read.timer);
      read.timer = undefined;
      armArchivedRetry(deviceId, read);
    };

    const revocationSettledDeviceIds = new Set<string>();
    const revokedAwaitingReseed = new Set<string>();
    const peerRevocationRevisions = new Map<string, number>();
    const revocationRecoveryProbes = new Map<string, { dirty: boolean }>();
    const revokedPresenceGate = createRevokedPeerPresenceGate();
    const revokedProbeTimers = new Map<string, ReturnType<typeof setTimeout>>();
    const clearRevokedProbeTimer = (deviceId: string): void => {
      const timer = revokedProbeTimers.get(deviceId);
      if (timer !== undefined) {
        clearTimeout(timer);
        revokedProbeTimers.delete(deviceId);
      }
    };
    const clearAllRevokedProbeTimers = (): void => {
      for (const timer of revokedProbeTimers.values()) clearTimeout(timer);
      revokedProbeTimers.clear();
    };
    let stoppedGeneration = 0;
    const getPeerRevocationRevision = (deviceId: string): number => peerRevocationRevisions.get(deviceId) ?? 0;
    const bumpPeerRevocationRevision = (deviceId: string): number => {
      const next = getPeerRevocationRevision(deviceId) + 1;
      peerRevocationRevisions.set(deviceId, next);
      return next;
    };

    const handleRevoked = (
      deviceId: string,
      options?: { verifyOnFirstOnlineDirectory?: boolean },
    ): void => {
      revocationSettledDeviceIds.add(deviceId);
      if (!isSharedTaskPeer(deviceId)) {
        const wasRevoked = revokedPresenceGate.isRevoked(deviceId);
        revokedAwaitingReseed.add(deviceId);
        revokedPresenceGate.markRevoked(deviceId, eligible.get(deviceId), options);
        if (!wasRevoked) clearRevokedProbeTimer(deviceId);
      }
      bumpPeerRevocationRevision(deviceId);
      revocationRecoveryProbes.delete(deviceId);
      cancelDeviceReseeds(deviceId);
      evictTaskTagCatalog(deviceId);
      eligible.delete(deviceId);
      sessionsSubscribeRetry.delete(deviceId);
      clearPeerUpstreamDisconnected(deviceId);
      revokedDevicesStore.markRevoked(deviceId);
      remoteProjectsStore.removeDevice(deviceId);
      remoteProjectAliases.remove(deviceId);
      removeRemoteSessionActivityForDevice(deviceId);
      cacheHydrationBlocked.add(deviceId);
      clearCachedDevice(deviceId);
      void clearOfflineInboxIntentsForDevice(deviceId);
      const revokedEvict = {
        keepIdle: true as const,
        error: MODEL_CATALOG_TARGET_ACCESS_REVOKED,
        routedScope: 'task' as const,
      };
      evictDeviceCapabilities(deviceId, revokedEvict);
      evictDeviceProviders(deviceId, revokedEvict);
      evictDeviceGitSafetySettings(deviceId);
      evictRemotePluginEngines(deviceId, { settle: true });
    };

    const canBootstrap = (deviceId: string, lifecycleEpoch: number): boolean =>
      !disposed && peerReadable(deviceId) && eligible.has(deviceId) && !unresponsiveDevicesStore.has(deviceId) &&
      !isRemoteSessionSyncPaused(deviceId) && remoteProjectsStore.getDeviceLifecycleEpoch(deviceId) === lifecycleEpoch;
    const isBootstrapHeld = (deviceId: string, lifecycleEpoch: number): boolean =>
      !disposed && eligible.has(deviceId)
      && (unresponsiveDevicesStore.has(deviceId) || isRemoteSessionSyncPaused(deviceId))
      && remoteProjectsStore.getDeviceLifecycleEpoch(deviceId) === lifecycleEpoch;
    const refreshAliases = (deviceId: string, invalidate = false): Promise<void> => {
      const lifecycleEpoch = remoteProjectsStore.getDeviceLifecycleEpoch(deviceId);
      return remoteProjectAliases.refresh(deviceId, () => canBootstrap(deviceId, lifecycleEpoch), invalidate);
    };
    const recentWorkdirReads = new Map<string, {
      epoch: number; owner: ReturnType<typeof getDataOwnerGeneration>; rerun: boolean; promise: Promise<void>;
    }>();
    const refreshRecentWorkdirs = (deviceId: string, invalidate = false): Promise<void> => {
      const epoch = remoteProjectsStore.getDeviceLifecycleEpoch(deviceId);
      const owner = getDataOwnerGeneration();
      const canRead = () => !!owner.dataOwnerId && isDataOwnerGenerationCurrent(owner)
        && !isScopedPeer(deviceId) && canBootstrap(deviceId, epoch) && isDeviceConnected(deviceId);
      if (!canRead()) return Promise.resolve();
      const pending = recentWorkdirReads.get(deviceId);
      if (pending?.epoch === epoch && pending.owner === owner) {
        pending.rerun ||= invalidate;
        return pending.promise;
      }
      const read = { epoch, owner, rerun: false, promise: Promise.resolve() };
      recentWorkdirReads.set(deviceId, read);
      read.promise = (async () => {
        try {
          do {
            read.rerun = false;
            try {
              const rows = await readDeviceLinkRecentWorkdirs(deviceId);
              if (canRead() && !read.rerun) remoteProjectsStore.setRecentWorkdirs(deviceId, rows);
            } catch (error) {
              if (canRead() && isAccessRevoked(error)) handleRevoked(deviceId);
            }
          } while (read.rerun && canRead());
        } finally {
          if (recentWorkdirReads.get(deviceId) === read) recentWorkdirReads.delete(deviceId);
        }
      })();
      return read.promise;
    };
    const runSubscribeAndBootstrap = async (
      deviceId: string,
      name: string,
      lifecycleEpoch: number,
      mode: BootstrapMode,
    ): Promise<void> => {
      if (!control.initialized() && !isSharedTaskPeer(deviceId)) await control.probe().catch(() => undefined);
      if (!canBootstrap(deviceId, lifecycleEpoch)) {
        if (mode === 'full' && peerReadable(deviceId) && isRemoteSessionSyncPaused(deviceId)
          && isBootstrapHeld(deviceId, lifecycleEpoch)) {
          remoteProjectsStore.markBootstrapFailed(deviceId);
        }
        return;
      }
      if (mode === 'full') {
        log.debug(`sessions refresh trigger=bootstrap window=${windowRole} peer=${deviceId.slice(0, 8)} visible=${periodicReconcileActiveRef.current}`);
        remoteProjectsStore.markBootstrapLoading(deviceId);
      }
      const canContinue = (): boolean => {
        if (canBootstrap(deviceId, lifecycleEpoch)) return true;
        if (isBootstrapHeld(deviceId, lifecycleEpoch)) {
          remoteProjectsStore.markBootstrapFailed(deviceId);
        }
        if (!disposed && mode === 'full') {
          const reason = !eligible.has(deviceId) ? 'ineligible'
            : !peerReadable(deviceId) ? 'link-offline'
              : unresponsiveDevicesStore.has(deviceId) ? 'unresponsive'
                : isRemoteSessionSyncPaused(deviceId) ? 'sync-paused' : 'lifecycle';
          log.debug(`sessions bootstrap cancelled peer=${deviceId.slice(0, 8)} reason=${reason}`);
        }
        return false;
      };
      const controlEpoch = control.epoch(deviceId);
      const maxSubscribeAttempts =
        mode === 'full' && !isPeerUpstreamDisconnected(deviceId) ? 2 : 1;
      for (let subscribeAttempt = 0; subscribeAttempt < maxSubscribeAttempts; subscribeAttempt++) {
        const upstreamFence = capturePeerUpstreamAttempt(deviceId);
        try {
          await window.electronAPI.deviceLink.subscribe(deviceId, ['sessions']);
          if (canBootstrap(deviceId, lifecycleEpoch)) {
            clearPeerUpstreamDisconnected(deviceId);
          }
          if (sessionsSubscribeRetry.delete(deviceId) && mode === 'resubscribe') {
            log.debug(`subscribe(sessions) recovered for ${deviceId.slice(0, 8)}`);
          }
          break;
        } catch (err) {
          if (!canContinue()) return;
          if (control.denied(deviceId, controlEpoch, err)) return;
          if (isAccessRevoked(err)) return void handleRevoked(deviceId);
          if (!disposed) log.debug(`subscribe(sessions) failed for ${deviceId.slice(0, 8)}`, err);
          if (isPeerUpgradingError(err)) {
            if (subscribeAttempt + 1 < maxSubscribeAttempts) {
              await new Promise((resolve) => setTimeout(resolve, UPGRADING_SUBSCRIBE_RETRY_MS));
              if (!canContinue()) return;
              continue;
            }
            if (recordPeerUpstreamDisconnected(deviceId, err, upstreamFence, { includeUpgrading: true })) {
              sessionsSubscribeRetry.add(deviceId);
              if (mode === 'full') remoteProjectsStore.markBootstrapFailed(deviceId);
            } else if (mode === 'full') {
              remoteProjectsStore.clearBootstrapLoading(deviceId);
            }
            return;
          }
          if (isPeerUpstreamDisconnectedError(err)) {
            if (recordPeerUpstreamDisconnected(deviceId, err, upstreamFence)) {
              sessionsSubscribeRetry.add(deviceId);
              if (mode === 'full') remoteProjectsStore.markBootstrapFailed(deviceId);
            } else if (mode === 'full') {
              remoteProjectsStore.clearBootstrapLoading(deviceId);
            }
            return;
          }
          if (isPermanentRemoteRejection(err)) {
            sessionsSubscribeRetry.delete(deviceId);
            clearPeerUpstreamDisconnected(deviceId);
          } else {
            sessionsSubscribeRetry.add(deviceId);
            if (isPeerUpstreamDisconnected(deviceId)) {
              if (mode === 'full') remoteProjectsStore.markBootstrapFailed(deviceId);
              return;
            }
          }
          break;
        }
      }
      if (mode === 'resubscribe') {
        if (!sessionsSubscribeRetry.has(deviceId) && !isPeerUpstreamDisconnected(deviceId)) {
          void refreshRecentWorkdirs(deviceId, true);
        }
        return;
      }
      if (!canContinue()) return;
      await refreshAliases(deviceId);
      if (!canContinue()) return;
      const finishInitialCatalog = isScopedPeer(deviceId)
        ? () => {}
        : remoteProjectsStore.beginInitialRecentWorkdirsLoad(deviceId);
      let result: Awaited<ReturnType<typeof refreshRemoteDeviceSessions>>;
      let catalogScheduled = false;
      try {
        result = await refreshRemoteDeviceSessions(deviceId, name, { scope: 'both' });
        if (!canContinue()) return;
        if (result === 'ok') {
          catalogScheduled = true;
          void refreshRecentWorkdirs(deviceId, true).finally(finishInitialCatalog);
        }
      } finally {
        if (!catalogScheduled) finishInitialCatalog();
      }
      if (result === 'revoked') return void handleRevoked(deviceId);
      if (result !== 'ok') log.debug(`sessions bootstrap ended peer=${deviceId.slice(0, 8)} result=${result}`);
      if (result === 'gave-up') {
        if (isPeerUpstreamDisconnected(deviceId)) sessionsSubscribeRetry.add(deviceId);
        remoteProjectsStore.markBootstrapFailed(deviceId);
      } else if (result === 'superseded') {
        remoteProjectsStore.clearBootstrapLoading(deviceId);
      }
      if (result === 'ok') {
        revocationSettledDeviceIds.add(deviceId);
        revokedAwaitingReseed.delete(deviceId);
        bumpPeerRevocationRevision(deviceId);
        revocationRecoveryProbes.delete(deviceId);
        clearRevokedProbeTimer(deviceId);
        revokedPresenceGate.clearRevoked(deviceId);
        revokedDevicesStore.clearRevoked(deviceId);
        if (!firstRemoteDeviceBootstrapLogged) {
          firstRemoteDeviceBootstrapLogged = true;
          log.info(`startup milestone first-remote-device-bootstrapped +${Math.round(performance.now())}ms since renderer start peer=${deviceId.slice(0, 8)}`);
        }
        const confirmedSince = unverifiedCatalogs.get(deviceId);
        if (unverifiedCatalogs.delete(deviceId)) {
          await refreshRemoteCatalogSnapshot(deviceId, undefined, { keepCached: true, confirmedSince });
        } else {
          await prefetchDeviceCapabilities(deviceId);
          if (!canBootstrap(deviceId, lifecycleEpoch)) return;
          await prefetchDeviceProviders(deviceId);
        }
        if (!canBootstrap(deviceId, lifecycleEpoch)) return;
        await prefetchDeviceGitSafetySettings(deviceId);
        if (!canBootstrap(deviceId, lifecycleEpoch)) return;
        const hasPluginEngineTasks = remoteProjectsStore
          .getDeviceSessions(deviceId)
          .some((session) => isPluginEngineKind(session.agentKind));
        if (hasPluginEngineTasks || hasRemotePluginEngineSubscribers(deviceId)) {
          await prefetchRemotePluginEngines(deviceId);
          if (!canBootstrap(deviceId, lifecycleEpoch)) return;
        }
        flushPendingRemoteReceiptsForDevice(deviceId);
        void flushPendingRemoteScheduleRunReads(deviceId);
        if (windowRole === 'main') {
          void makerChatStore.prefetchRemoteHistories(deviceId);
          void replayOfflineInboxIntentsForDevice(deviceId);
        }
      }
    };

    const subscribeAndBootstrap = (
      deviceId: string,
      name: string,
      refreshAfterCurrent = false,
      mode: BootstrapMode = 'full',
    ): Promise<void> => {
      const lifecycleEpoch = remoteProjectsStore.getDeviceLifecycleEpoch(deviceId);
      const existing = bootstrapTasks.get(deviceId);
      if (existing) {
        existing.name = name;
        existing.rerun ||= refreshAfterCurrent || existing.lifecycleEpoch !== lifecycleEpoch;
        existing.lifecycleEpoch = lifecycleEpoch;
        if (mode === 'full' && existing.mode === 'resubscribe') {
          existing.rerun = true;
          existing.mode = 'full';
        }
        return existing.promise;
      }

      const task = { promise: Promise.resolve(), rerun: false, name, lifecycleEpoch, mode };
      task.promise = (async () => {
        try {
          do {
            task.rerun = false;
            await runSubscribeAndBootstrap(deviceId, task.name, task.lifecycleEpoch, task.mode);
          } while (canBootstrap(deviceId, task.lifecycleEpoch) && task.rerun);
        } finally {
          if (bootstrapTasks.get(deviceId) === task) bootstrapTasks.delete(deviceId);
          if (!disposed && eligible.has(deviceId) && !isDeviceConnected(deviceId)) ensureRecoveryTimer();
        }
      })();
      bootstrapTasks.set(deviceId, task);
      return task.promise;
    };

    const scheduleDeferredRevokedProbe = (deviceId: string, delayMs: number): void => {
      if (disposed || linkStopped || isSharedTaskPeer(deviceId) || !revokedDevicesStore.has(deviceId)) return;
      if (disabledControlDeviceIds.has(deviceId)) return;
      clearRevokedProbeTimer(deviceId);
      const timer = setTimeout(() => {
        revokedProbeTimers.delete(deviceId);
        if (disposed || linkStopped || !revokedDevicesStore.has(deviceId) || disabledControlDeviceIds.has(deviceId)) return;
        if (!peerReadable(deviceId)) return;
        const pending = revokedPresenceGate.takeDeferredSignal(deviceId);
        if (!pending) return;
        void probeRevokedPeer(deviceId, pending.name);
      }, Math.max(0, delayMs));
      revokedProbeTimers.set(deviceId, timer);
    };

    const probeRevokedPeer = async (deviceId: string, name: string): Promise<void> => {
      if (disposed || linkStopped || isSharedTaskPeer(deviceId) || !revokedDevicesStore.has(deviceId)) return;
      if (disabledControlDeviceIds.has(deviceId) || !peerReadable(deviceId)) return;
      if (!control.initialized()) await control.probe().catch(() => undefined);
      if (
        disposed ||
        linkStopped ||
        !revokedDevicesStore.has(deviceId) ||
        disabledControlDeviceIds.has(deviceId) ||
        !peerReadable(deviceId)
      ) {
        return;
      }
      const token = revokedPresenceGate.beginProbe(deviceId);
      if (token === null) return;
      clearRevokedProbeTimer(deviceId);
      const stoppedGenAtStart = stoppedGeneration;
      const controlEpoch = control.epoch(deviceId);
      let outcome: 'granted' | 'denied' | 'transient' = 'transient';
      try {
        await window.electronAPI.deviceLink.subscribe(deviceId, ['sessions']);
        outcome = 'granted';
      } catch (err) {
        if (disposed || stoppedGeneration !== stoppedGenAtStart) return;
        if (control.denied(deviceId, controlEpoch, err)) {
          revokedPresenceGate.endProbe(deviceId, token, 'aborted');
          clearRevokedProbeTimer(deviceId);
          return;
        }
        if (isAccessRevoked(err) || isPermanentRemoteRejection(err)) {
          outcome = 'denied';
        } else {
          outcome = 'transient';
          log.debug(`revoked peer probe failed for ${deviceId.slice(0, 8)}`, err);
        }
      }
      if (disposed || stoppedGeneration !== stoppedGenAtStart) {
        if (outcome === 'granted' && !eligible.has(deviceId)) {
          window.electronAPI.deviceLink.unsubscribe(deviceId, ['sessions']).catch(() => {});
        }
        return;
      }
      const { accepted, scheduleDeferredMs } = revokedPresenceGate.endProbe(deviceId, token, outcome);
      if (outcome === 'granted') {
        const stillRevoked =
          revokedPresenceGate.isRevoked(deviceId) ||
          (!accepted && revokedDevicesStore.has(deviceId));
        if (stillRevoked || disabledControlDeviceIds.has(deviceId)) {
          if (!eligible.has(deviceId)) {
            window.electronAPI.deviceLink.unsubscribe(deviceId, ['sessions']).catch(() => {});
          }
          if (scheduleDeferredMs !== null) scheduleDeferredRevokedProbe(deviceId, scheduleDeferredMs);
          return;
        }
        revocationSettledDeviceIds.add(deviceId);
        revokedAwaitingReseed.delete(deviceId);
        bumpPeerRevocationRevision(deviceId);
        revocationRecoveryProbes.delete(deviceId);
        clearRevokedProbeTimer(deviceId);
        makerChatStore.clearRemoteHistoryPrefetchDeviceCapability?.(deviceId);
        revokedDevicesStore.clearRevoked(deviceId);
        if (!revokedPresenceGate.isPeerAvailable(deviceId)) {
          if (!eligible.has(deviceId)) {
            window.electronAPI.deviceLink.unsubscribe(deviceId, ['sessions']).catch(() => {});
          }
          return;
        }
        if (!eligible.has(deviceId)) {
          applyDevice(
            {
              deviceId,
              name,
              online: true,
              remoteControlEnabled: true,
              isSelf: false,
              app: 'cindy',
            },
            'probe',
          );
        }
        return;
      }
      if (scheduleDeferredMs !== null) {
        scheduleDeferredRevokedProbe(deviceId, scheduleDeferredMs);
      }
    };

    const applyDevice = (
      d: {
        deviceId: string;
        name: string;
        online: boolean;
        remoteControlEnabled: boolean;
        isSelf: boolean;
        app?: string;
        remoteDesktopEnabled?: boolean;
        busy?: boolean;
        appVersion?: string | null;
      },
      source: 'directory' | 'presence' | 'probe' = 'directory',
      authoritative = true,
    ): void => {
      const isNonSelfCindy = isCindyApp(d.app) && !d.isSelf;
      if (isNonSelfCindy && !isSharedTaskPeer(d.deviceId)) {
        if (source === 'directory') {
          revokedPresenceGate.observeDirectory({
            deviceId: d.deviceId,
            online: d.online,
            remoteControlEnabled: d.remoteControlEnabled,
          });
          if (!d.online || !d.remoteControlEnabled) {
            clearRevokedProbeTimer(d.deviceId);
          } else if (
            authoritative &&
            revokedDevicesStore.has(d.deviceId) &&
            !disabledControlDeviceIds.has(d.deviceId) &&
            peerReadable(d.deviceId)
          ) {
            const decision = revokedPresenceGate.consumeInitialDirectoryVerify(d.deviceId, d.name);
            if (decision.action === 'probe') {
              void probeRevokedPeer(d.deviceId, d.name);
            } else if (decision.action === 'defer') {
              scheduleDeferredRevokedProbe(d.deviceId, decision.delayMs);
            }
          }
        } else if (source === 'presence') {
          const decision = revokedPresenceGate.evaluatePresence({
            deviceId: d.deviceId,
            deviceName: d.name,
            online: d.online,
            remoteControlEnabled: d.remoteControlEnabled,
            remoteDesktopEnabled: d.remoteDesktopEnabled,
            busy: d.busy,
            appVersion: d.appVersion,
          });
          if (revokedDevicesStore.has(d.deviceId)) {
            if (!d.online || !d.remoteControlEnabled || disabledControlDeviceIds.has(d.deviceId)) {
              clearRevokedProbeTimer(d.deviceId);
              return;
            }
            if (decision.action === 'probe') {
              if (peerReadable(d.deviceId)) {
                void probeRevokedPeer(d.deviceId, d.name);
              } else {
                revokedPresenceGate.markDeferredSignal(d.deviceId, d.name);
              }
            } else if (decision.action === 'defer') {
              scheduleDeferredRevokedProbe(d.deviceId, decision.delayMs);
            }
            return;
          }
        }
      }
      const ok =
        isNonSelfCindy &&
        d.online &&
        d.remoteControlEnabled &&
        !disabledControlDeviceIds.has(d.deviceId);
      if (ok) {
        if (revokedDevicesStore.has(d.deviceId) && !isSharedTaskPeer(d.deviceId)) {
          return;
        }
        if (!revokedDevicesStore.has(d.deviceId)) revokedAwaitingReseed.delete(d.deviceId);
        if (!peerReadable(d.deviceId)) {
          eligible.set(d.deviceId, d.name);
          return;
        }
        const prevName = eligible.get(d.deviceId);
        const wasEligible = prevName !== undefined;
        eligible.set(d.deviceId, d.name);
        if (!wasEligible) {
          void subscribeAndBootstrap(d.deviceId, d.name);
        } else if (!isDeviceConnected(d.deviceId)) {
          if (prevName !== d.name) remoteProjectsStore.renameDevice(d.deviceId, d.name);
          void subscribeAndBootstrap(d.deviceId, d.name);
        } else if (prevName !== d.name) {
          remoteProjectsStore.renameDevice(d.deviceId, d.name);
        }
      } else {
        const wasEligible = eligible.delete(d.deviceId);
        sessionsSubscribeRetry.delete(d.deviceId);
        clearPeerUpstreamDisconnected(d.deviceId);
        const action = resolveIneligibleRemoteProjectAction({
          wasEligible,
          hasCachedShard: remoteProjectsStore.hasDevice(d.deviceId),
          isSelf: d.isSelf,
          online: d.online,
          remoteControlEnabled: d.remoteControlEnabled,
          disabledControl: disabledControlDeviceIds.has(d.deviceId),
          app: d.app,
        });
        if (action === 'ignore') return;
        cancelDeviceReseeds(d.deviceId);
        if (wasEligible) {
          window.electronAPI.deviceLink.unsubscribe(d.deviceId, ['sessions']).catch(() => {});
        }
        if (action === 'disconnect') {
          remoteProjectsStore.markDeviceDisconnected(d.deviceId);
          remoteProjectAliases.suspend(d.deviceId);
          markRemotePluginEnginesStale(d.deviceId);
          evictDeviceCapabilities(d.deviceId, { retainDisplaySnapshot: true, keepIdle: true });
          evictDeviceProviders(d.deviceId, { retainDisplaySnapshot: true, keepIdle: true });
        } else {
          remoteProjectsStore.removeDevice(d.deviceId);
          remoteProjectAliases.remove(d.deviceId);
          removeRemoteSessionActivityForDevice(d.deviceId);
          cacheHydrationBlocked.add(d.deviceId);
          clearCachedDevice(d.deviceId);
          void clearOfflineInboxIntentsForDevice(d.deviceId);
          evictRemotePluginEngines(d.deviceId);
          evictDeviceCapabilities(d.deviceId, { keepIdle: true });
          evictDeviceProviders(d.deviceId, { keepIdle: true });
        }
        evictDeviceGitSafetySettings(d.deviceId);
      }
    };

    let directoryReadInFlight: Promise<void> | null = null;

    const cancelDirectoryRetry = (): void => {
      if (directoryRetryTimer) clearTimeout(directoryRetryTimer);
      directoryRetryTimer = null;
    };
    const stopDirectoryRetry = (): void => {
      cancelDirectoryRetry();
      directoryRetryDelayMs = DIRECTORY_RETRY_BASE_MS;
    };
    const canRetryDirectory = (): boolean =>
      !disposed && !linkStopped && !directoryInvalidated && (!initialStateSettled || linkOnline === true);
    const scheduleDirectoryRetry = (): void => {
      if (directoryRetryTimer || !canRetryDirectory()) return;
      const delay = directoryRetryDelayMs;
      directoryRetryDelayMs = Math.min(DIRECTORY_RETRY_MAX_MS, directoryRetryDelayMs * 2);
      const deadline = Math.max(0, directoryRetryDeadlineMs - Date.now());
      const wait = Math.max(delay, deadline);
      const armDirectoryRetry = (remainingMs: number): void => {
        const chunk = Math.min(Math.max(0, remainingMs), MAX_TIMER_DELAY_MS);
        directoryRetryTimer = setTimeout(() => {
          directoryRetryTimer = null;
          if (!canRetryDirectory()) return;
          const left = Math.max(0, directoryRetryDeadlineMs - Date.now());
          if (left > 0 && chunk >= MAX_TIMER_DELAY_MS) {
            armDirectoryRetry(left);
            return;
          }
          if (directoryReadInFlight) return;
          if (initialStateSettled) void reseed();
          else void probeDirectoryState();
        }, chunk);
      };
      armDirectoryRetry(wait);
    };

    const reseed = (): Promise<void> => {
      if (disposed || !initialStateSettled || linkStopped || directoryInvalidated) return Promise.resolve();
      const request = readDirectory();
      directoryReadInFlight = request;
      void request.finally(() => {
        if (directoryReadInFlight === request) directoryReadInFlight = null;
      });
      return request;
    };
    const readDirectory = (): Promise<void> => {
      const generation = directoryGeneration;
      const ownerAtStart = getDataOwnerGeneration();
      const isCurrentRead = () =>
        !disposed &&
        generation === directoryGeneration &&
        isDataOwnerGenerationCurrent(ownerAtStart);
      return window.electronAPI.deviceLink
        .listDevices()
        .then(({ devices, stale, partial, retryAtMs }) => {
          if (!isCurrentRead() || linkStopped) return;
          if (typeof retryAtMs === 'number' && Number.isFinite(retryAtMs)) {
            directoryRetryDeadlineMs = Math.max(directoryRetryDeadlineMs, retryAtMs);
          }
          let staleDemotionsIgnored = 0;
          for (const d of devices) {
            if (stale && !d.online) {
              if (eligible.has(d.deviceId)) {
                staleDemotionsIgnored += 1;
                continue;
              }
              remoteProjectsStore.markDeviceDisconnected(d.deviceId);
              remoteProjectAliases.suspend(d.deviceId);
              continue;
            }
            applyDevice(
              {
                deviceId: d.deviceId,
                name: d.name,
                online: d.online,
                remoteControlEnabled: d.remoteControlEnabled,
                isSelf: d.isSelf,
                app: d.app,
              },
              'directory',
              !stale,
            );
          }
          if (staleDemotionsIgnored > 0) {
            log.debug(`stale device directory kept known devices count=${staleDemotionsIgnored}`);
          }
          if (!stale && !partial) {
            const authoritative = new Set(devices.map((d) => d.deviceId));
            for (const deviceId of remoteProjectsStore.getAllDeviceIds()) {
              if (isSharedTaskPeer(deviceId)) continue;
              if (authoritative.has(deviceId) || eligible.has(deviceId)) continue;
              log.debug(`removing cached shard absent from listDevices: ${deviceId.slice(0, 8)}`);
              cancelDeviceReseeds(deviceId);
              remoteProjectsStore.removeDevice(deviceId);
              remoteProjectAliases.remove(deviceId);
              removeRemoteSessionActivityForDevice(deviceId);
              cacheHydrationBlocked.add(deviceId);
              clearCachedDevice(deviceId);
              void clearOfflineInboxIntentsForDevice(deviceId);
              evictDeviceCapabilities(deviceId);
              evictDeviceProviders(deviceId);
            }
            stopDirectoryRetry();
            directoryRetryDeadlineMs = 0;
          }
          if (!stale) directoryInvalidated = false;
          if (stale || partial) {
            scheduleDirectoryRetry();
          }
        })
        .catch((err) => {
          log.debug(`listDevices reseed failed code=${extractIpcError(err)?.code ?? 'unknown'}`);
          if (!isCurrentRead() || directoryInvalidated || linkStopped) return;
          if (isTerminalDirectoryFailure(err)) {
            directoryInvalidated = true;
            stopDirectoryRetry();
            directoryRetryDeadlineMs = 0;
            return;
          }
          scheduleDirectoryRetry();
        });
    };

    const recoverDevice = (deviceId: string, trigger: string): void => {
      if (disposed || isSharedTaskPeer(deviceId) || isDeviceConnected(deviceId)) return;
      const name = eligible.get(deviceId);
      if (name !== undefined) {
        if (!peerReadable(deviceId) || unresponsiveDevicesStore.has(deviceId)) return;
        log.debug(`sessions refresh trigger=recover-${trigger} window=${windowRole} peer=${deviceId.slice(0, 8)}`);
        void subscribeAndBootstrap(deviceId, name, trigger === 'link-reopened');
        return;
      }
      if (
        !remoteProjectsStore.hasDevice(deviceId) ||
        linkStopped ||
        directoryInvalidated ||
        directoryRetryTimer ||
        directoryReadInFlight
      )
        return;
      const now = Date.now();
      const last = directoryRecoverAt.get(deviceId);
      if (last !== undefined && now >= last && now - last < DIRECTORY_RECOVER_MIN_INTERVAL_MS) return;
      directoryRecoverAt.set(deviceId, now);
      log.debug(`device directory refresh trigger=recover-${trigger} peer=${deviceId.slice(0, 8)}`);
      void reseed();
    };

    const onControlTarget = (deviceId?: string, enabled?: boolean) => {
      if (disposed || !deviceId) return;
      if (!enabled) {
        clearRevokedProbeTimer(deviceId);
        makerChatStore.clearRemoteHistoryPrefetchDevice?.(deviceId);
        cancelDeviceReseeds(deviceId);
        sessionsSubscribeRetry.delete(deviceId);
        clearPeerUpstreamDisconnected(deviceId);
        remoteProjectAliases.remove(deviceId);
        const wasEligible = eligible.delete(deviceId);
        if (wasEligible) {
          window.electronAPI.deviceLink.unsubscribe(deviceId, ['sessions']).catch(() => {});
        }
        if (wasEligible || remoteProjectsStore.hasDevice(deviceId)) {
          remoteProjectsStore.removeDevice(deviceId);
          removeRemoteSessionActivityForDevice(deviceId);
          evictDeviceCapabilities(deviceId);
          evictDeviceProviders(deviceId);
          evictDeviceGitSafetySettings(deviceId);
          evictRemotePluginEngines(deviceId);
        }
        cacheHydrationBlocked.add(deviceId);
        clearCachedDevice(deviceId);
        void clearOfflineInboxIntentsForDevice(deviceId);
        return;
      }
      if (enabled === true) {
        makerChatStore.clearRemoteHistoryPrefetchDeviceCapability?.(deviceId);
      }
      reseed();
    };
    const offControlTarget = control.subscribe(onControlTarget);
    for (const id of disabledControlDeviceIds) onControlTarget(id, false);
    const initialSettings = control.probe();
    const readSessionList = () => readCachedSessionList(() => !disposed);
    const cachedSessions = readSessionList();
    const stopTokenRefresh = getDataOwnerGeneration().dataOwnerId
      ? startSessionListTokenRefresh(readSessionList, sessionListOwnerTokensReady, cachedSessions)
      : undefined;
    const initialCacheRead = Promise.allSettled([cachedSessions, initialSettings]).then(([cache]) => {
      if (disposed || cache.status === 'rejected') return;
      const devices = cache.value;
      if (devices.length === 0) return;
      const usable = devices.filter((device) => !cacheHydrationBlocked.has(device.deviceId));
      if (usable.length === 0) return;
      for (const device of usable) {
        if (device.projectAliases) remoteProjectAliases.hydrate(device.deviceId, device.projectAliases);
      }
      remoteProjectsStore.hydrateFromCache(usable);
      if (linkOnline !== true) {
        if (linkExpectedToConnect === false) {
          remoteProjectsStore.markAllDisconnected((deviceId) => !isSharedTaskPeer(deviceId) && !directDataDevices.has(deviceId));
        } else {
          markAllConnecting();
        }
      }
      if (initialStateSettled && !directoryReadInFlight && !linkStopped && !directoryInvalidated) {
        return reseed();
      }
    }).catch((err) => log.debug('initial remote cache read failed', err));

    setRemoteSessionBootstrapRetryImpl((deviceId) => {
      const name = eligible.get(deviceId);
      if (!name || disposed) return;
      resumeDeviceSessionSync(deviceId);
      void subscribeAndBootstrap(deviceId, name, true);
    });

    const reseedArchived = (deviceId: string, name: string, automatic: boolean): void => {
      const status = 'archived';
      const epoch = remoteProjectsStore.getDeviceLifecycleEpoch(deviceId);
      const previous = archivedReads.get(deviceId);
      const read: ArchivedRead = {
        epoch,
        delayMs: previous?.epoch === epoch ? previous.delayMs : 0,
        retryAt: null,
        pendingDemand: !automatic || !!previous?.pendingDemand,
      };
      clearArchivedSessionRetry(deviceId);
      archivedReads.set(deviceId, read);
      const refresh = () => {
        read.timer = undefined;
        if (!currentArchiveRead(deviceId, read)) return;
        if (!peerReadable(deviceId)) {
          clearArchivedSessionRetry(deviceId);
          remoteProjectsStore.clearSessionStatusLoading(deviceId, status);
          return;
        }
        if (isRemoteSessionSyncPaused(deviceId)) {
          remoteProjectsStore.markSessionStatusFailed(deviceId, status);
          read.retryAt = Date.now();
          armArchivedRetry(deviceId, read);
          return;
        }
        void refreshRemoteDeviceSessions(deviceId, name, {
          snapshotMode: 'merge',
          status,
          archivedRead: {
            automatic,
            canAttempt: (attempt) => currentArchiveRead(deviceId, read) && peerReadable(deviceId)
              && !isRemoteSessionSyncPaused(deviceId)
              && (attempt === 0 && !automatic || observingArchive(attempt === 0 && read.pendingDemand)),
          },
        }).then((result) => {
          if (!currentArchiveRead(deviceId, read)) return;
          if (result === 'revoked') {
            handleRevoked(deviceId);
          } else if (result === 'gave-up') {
            remoteProjectsStore.markSessionStatusFailed(deviceId, status);
            scheduleArchivedSessionRetry(deviceId);
          } else if (result === 'deferred') {
            remoteProjectsStore.clearSessionStatusLoading(deviceId, status);
            read.pendingDemand = false;
            read.retryAt = Date.now();
            armArchivedRetry(deviceId, read);
          } else {
            clearArchivedSessionRetry(deviceId);
            if (result === 'superseded') remoteProjectsStore.clearSessionStatusLoading(deviceId, status);
          }
        });
      };
      if (automatic) refresh();
      else read.timer = setTimeout(refresh, RESEED_DEBOUNCE_MS);
    };

    const reseedSessions = (deviceId: string, status: RemoteSessionStatus, automatic = false): void => {
      const name = eligible.get(deviceId);
      if (!name || disposed) {
        if (status === 'archived') {
          clearArchivedSessionRetry(deviceId);
          remoteProjectsStore.clearSessionStatusLoading(deviceId, status);
        }
        return;
      }
      if (status === 'archived') return reseedArchived(deviceId, name, automatic);
      clearTimeout(activeReseedTimers.get(deviceId));
      activeReseedTimers.set(deviceId, setTimeout(() => {
        activeReseedTimers.delete(deviceId);
        if (!disposed && peerReadable(deviceId) && eligible.has(deviceId)) {
          if (isRemoteSessionSyncPaused(deviceId)) return;
          void refreshRemoteDeviceSessions(deviceId, name, { snapshotMode: 'merge', status }).then((result) => {
            if (result === 'revoked' && !disposed) handleRevoked(deviceId);
          });
        }
      }, RESEED_DEBOUNCE_MS));
    };
    setRemoteReseedImpl(reseedSessions, (deviceId, status) => reseedSessions(deviceId, status, true));
    const periodicReconcile = startRemoteSessionsReconciler(
      () => [...eligible].filter(([id]) => peerReadable(id) && !unresponsiveDevicesStore.has(id)
        && !isRemoteSessionSyncPaused(id) && isDeviceConnected(id)),
      async (deviceId, name) => {
        log.debug(`sessions refresh trigger=periodic window=${windowRole} peer=${deviceId.slice(0, 8)} visible=${periodicReconcileActiveRef.current}`);
        const probeOnly = isPeerUpstreamDisconnected(deviceId);
        if (sessionsSubscribeRetry.has(deviceId) || probeOnly) {
          await subscribeAndBootstrap(deviceId, name ?? eligible.get(deviceId) ?? deviceId, false, 'resubscribe');
          if (
            disposed ||
            !eligible.has(deviceId) ||
            !peerReadable(deviceId) ||
            !isDeviceConnected(deviceId) ||
            unresponsiveDevicesStore.has(deviceId) ||
            isRemoteSessionSyncPaused(deviceId)
          ) {
            return 'superseded';
          }
          if (isPeerUpstreamDisconnected(deviceId)) return 'gave-up';
        }
        void refreshAliases(deviceId, probeOnly);
        void refreshRecentWorkdirs(deviceId);
        const seqBefore = remoteScheduleIndexReadSeq();
        const missed = scheduleEventsMissed.get(deviceId) ?? 0;
        const indexAge = Date.now() - (remoteScheduleIndexLastRead(deviceId)?.startedAt ?? 0);
        const withSchedule = probeOnly || missed > 0 || indexAge < 0 || indexAge >= PERIODIC_SCHEDULE_INDEX_MS;
        const result = await refreshRemoteDeviceSessions(deviceId, name, {
          scope: withSchedule ? 'both' : 'sessions',
          snapshotMode: 'merge',
          ...(probeOnly ? {} : { coalescingMode: 'weak' }),
        });
        if (missed > 0 && (remoteScheduleIndexLastRead(deviceId)?.seq ?? 0) > seqBefore
          && scheduleEventsMissed.get(deviceId) === missed) {
          scheduleEventsMissed.delete(deviceId);
        }
        if (result === 'ok' && !disposed) {
          flushPendingRemoteReceiptsForDevice(deviceId);
          void flushPendingRemoteScheduleRunReads(deviceId);
        }
        if (result === 'revoked' && !disposed) handleRevoked(deviceId);
        if (result === 'gave-up' && !disposed && eligible.has(deviceId) && isPeerUpstreamDisconnected(deviceId)) {
          sessionsSubscribeRetry.add(deviceId);
        }
        return result;
      },
      RECONCILE_INTERVAL_MS,
      createReconcileBackoff({ baseMs: RECONCILE_TICK_MS }),
      watching,
      {
        tickMs: RECONCILE_TICK_MS,
        needsEveryTick: (deviceId) => sessionsSubscribeRetry.has(deviceId) || isPeerUpstreamDisconnected(deviceId),
      },
    );
    wakeRemoteReconcileRef.current = periodicReconcile.wake;
    const refreshDueSessions = limitReconcilerScope(periodicReconcile, () => {
      const selection = getEffectiveSelectedMachineId();
      return (id) => selection === MACHINE_ALL || selection.includes(id) || isDeviceSessionViewed(id)
        || hasPendingRemoteReceiptRetry(id) || remoteProjectsStore.getPendingScheduleRunReads(id).length > 0;
    });
    let scopedSelection = getEffectiveSelectedMachineId();
    let scopeCheckQueued = false;
    const refreshNewlyScoped = (): void => {
      if (scopeCheckQueued) return;
      scopeCheckQueued = true;
      queueMicrotask(() => {
        scopeCheckQueued = false;
        if (disposed) return;
        const next = getEffectiveSelectedMachineId();
        if (machineSelectionEquals(scopedSelection, next)) return;
        scopedSelection = next;
        refreshDueSessions();
      });
    };
    refreshNewlyScopedRef.current = refreshNewlyScoped;
    let syncedDevices = remoteProjectsStore.getDeviceList();
    const offScopeShards = remoteProjectsStore.subscribe(() => {
      const next = remoteProjectsStore.getDeviceList();
      if (next === syncedDevices) return;
      syncedDevices = next;
      refreshNewlyScoped();
    });
    const offScopeRevoked = revokedDevicesStore.subscribe(refreshNewlyScoped);
    const offScopeDirectory = subscribeDeviceLinkDeviceListChanges(refreshNewlyScoped);

    const recoveryBackoff = createReconcileBackoff({ baseMs: RECONCILE_TICK_MS });
    const recoveryInFlight = new Set<string>();
    let recoveryTimer: ReturnType<typeof setInterval> | null = null;
    const stopRecoveryTimer = (): void => {
      if (recoveryTimer) clearInterval(recoveryTimer);
      recoveryTimer = null;
    };
    const runRecoveryPass = (): void => {
      if (disposed || !periodicReconcileActiveRef.current) {
        stopRecoveryTimer();
        return;
      }
      const pending = new Set<string>();
      for (const [deviceId, name] of eligible) {
        if (isSharedTaskPeer(deviceId) || !peerReadable(deviceId) || unresponsiveDevicesStore.has(deviceId)) continue;
        if (isDeviceConnected(deviceId)) continue;
        pending.add(deviceId);
        if (isRemoteSessionSyncPaused(deviceId)) continue;
        if (recoveryInFlight.has(deviceId) || bootstrapTasks.has(deviceId)) continue;
        if (!recoveryBackoff.shouldAttempt(deviceId)) continue;
        recoveryInFlight.add(deviceId);
        log.debug(`sessions refresh trigger=recovery window=${windowRole} peer=${deviceId.slice(0, 8)}`);
        void subscribeAndBootstrap(deviceId, name).finally(() => {
          recoveryInFlight.delete(deviceId);
          if (disposed) return;
          recoveryBackoff.report(deviceId, isDeviceConnected(deviceId) ? 'success' : 'failure');
        });
      }
      recoveryBackoff.retainOnly(pending);
      if (pending.size === 0) stopRecoveryTimer();
    };
    ensureRecoveryTimer = (): void => {
      if (disposed || recoveryTimer || !periodicReconcileActiveRef.current) return;
      recoveryTimer = setInterval(runRecoveryPass, RECONCILE_TICK_MS);
    };
    const wakePeriodicReconcile = periodicReconcile.wake;
    wakeRemoteReconcileRef.current = () => {
      wakePeriodicReconcile();
      ensureRecoveryTimer();
    };

    const resumeAfterTransportRecovery = (deviceId: string): void => {
      makerChatStore.clearRemoteHistoryPrefetchDeviceCapability?.(deviceId);
      const name = eligible.get(deviceId);
      const upstreamProbe = !!name && isDeviceConnected(deviceId) && isPeerUpstreamDisconnected(deviceId);
      resumeDeviceSessionSync(deviceId, upstreamProbe);
      if (!name) return;
      if (upstreamProbe) periodicReconcile.wakeDevice(deviceId);
      else void subscribeAndBootstrap(deviceId, name, true);
    };

    const responsivenessPushedDeviceIds = new Set<string>();
    const offResponsiveness = window.electronAPI.deviceLink.onResponsivenessChanged((p) => {
      if (disposed) return;
      responsivenessPushedDeviceIds.add(p.deviceId);
      unresponsiveDevicesStore.apply(p.deviceId, p.unresponsive);
      if (p.unresponsive) return;
      if (p.recovered !== false) resumeAfterTransportRecovery(p.deviceId);
      if (eligible.has(p.deviceId) && !isDeviceConnected(p.deviceId)) ensureRecoveryTimer();
    });
    const untrustedTransportPushedDeviceIds = new Set<string>();
    const offUntrustedTransport = window.electronAPI.deviceLink.onUntrustedTransportChanged?.((p) => {
      if (disposed) return;
      untrustedTransportPushedDeviceIds.add(p.deviceId);
      untrustedTransportDevicesStore.apply(p.deviceId, p.untrusted);
      if (p.untrusted) {
        pauseRemoteSessionSync(p.deviceId);
        return;
      }
      resumeAfterTransportRecovery(p.deviceId);
    });

    const offConnectionState = retainDeviceLinkConnectionState({ hydrate: false });
    const initialOwner = getDataOwnerGeneration();
    const probeDirectoryState = (settings = control.probe()): Promise<void> => {
      const stoppedGenAtStart = stoppedGeneration;
      return settings.then(
      (state) => {
        if (disposed || !isDataOwnerGenerationCurrent(initialOwner)) return;
        initialStateSettled = true;
        applyDeviceLinkStateSnapshot(state);
        if (!linkStatusPushSeen) linkOnline = state.linkStatus === 'online';
        if (!linkStatusPushSeen) linkStopped = state.linkStatus === 'stopped';
        if (!linkStatusPushSeen) directDataDevices = new Set(state.directDataDeviceIds ?? []);
        if (!linkStatusPushSeen && !linkOnline) {
          linkExpectedToConnect = state.remoteControlEnabled && !state.standby;
          if (linkExpectedToConnect) markAllConnecting();
          else remoteProjectsStore.markAllDisconnected((deviceId) => !isSharedTaskPeer(deviceId) && !directDataDevices.has(deviceId));
          for (const deviceId of eligible.keys()) if (!directDataDevices.has(deviceId)) remoteProjectAliases.suspend(deviceId);
        }
        for (const deviceId of state.unresponsiveDeviceIds ?? []) {
          if (!responsivenessPushedDeviceIds.has(deviceId)) {
            unresponsiveDevicesStore.apply(deviceId, true);
          }
        }
        for (const deviceId of state.untrustedTransportDeviceIds ?? []) {
          if (!untrustedTransportPushedDeviceIds.has(deviceId)) {
            untrustedTransportDevicesStore.apply(deviceId, true);
            pauseRemoteSessionSync(deviceId);
          }
        }
        let hydratedInitialRevoked = false;
        if (!linkStopped && stoppedGeneration === stoppedGenAtStart) {
          for (const deviceId of state.revokedByRemoteDeviceIds ?? []) {
            if (!revocationSettledDeviceIds.has(deviceId)) {
              handleRevoked(deviceId, { verifyOnFirstOnlineDirectory: true });
              hydratedInitialRevoked = true;
            }
          }
        }
        if (linkStopped || directoryInvalidated) return;
        if (linkStatusPushSeen && linkOnline === true) {
          if (hydratedInitialRevoked && !directoryReadInFlight) return reseed();
          return;
        }
        return reseed();
      },
      (err) => {
        log.debug('getState before device-link reseed failed', err);
        if (disposed || initialStateSettled || directoryInvalidated || !isDataOwnerGenerationCurrent(initialOwner)) return;
        if (isTerminalDirectoryFailure(err)) {
          directoryInvalidated = true;
          stopDirectoryRetry();
          directoryRetryDeadlineMs = 0;
          return;
        }
        scheduleDirectoryRetry();
      },
    );
    };
    const initialDirectoryRead = probeDirectoryState(initialSettings);

    void Promise.allSettled([initialCacheRead, initialDirectoryRead]).then(() => {
      clearTimeout(initialDiscoveryTimer);
      finishInitialDiscovery();
    });

    const offPresence = window.electronAPI.deviceLink.onPresenceChanged((snap) => {
      applyDevice(
        {
          deviceId: snap.deviceId,
          name: snap.deviceName,
          online: snap.online,
          remoteControlEnabled: snap.remoteControlEnabled,
          isSelf: snap.deviceId === selfDeviceId,
          app: snap.app,
          remoteDesktopEnabled: snap.remoteDesktopEnabled,
          busy: snap.busy,
          appVersion: snap.appVersion,
        },
        'presence',
      );
    });

    const offControlledCatalogWatcher = registerControlledCatalogPushWatcher();
    const offRemotePush = window.electronAPI.deviceLink.onRemotePush((push, localOwnerStamp) => {
      if (disposed) return;
      const routed = parseModelCatalogKey(push.deviceId);
      if (routed) {
        if (!eligible.has(routed.taskDeviceId) || !isDeviceLinkRemotePushCurrent(push, localOwnerStamp)) return;
        if (readProviderMetadataContinuity(push.payload)?.remainingMs === 0) {
          evictDeviceProviders(push.deviceId, { keepIdle: true });
          evictDeviceCapabilities(push.deviceId, { keepIdle: true });
          evictRemotePluginEngines(push.deviceId);
        }
        return;
      }
      if (!eligible.has(push.deviceId)) return;
      if (push.channel === PROJECT_ALIASES_CHANGED_CHANNEL) {
        const lifecycleEpoch = remoteProjectsStore.getDeviceLifecycleEpoch(push.deviceId);
        if (remoteProjectAliases.acceptChanged(push.deviceId, push.ownerStamp, localOwnerStamp,
          () => canBootstrap(push.deviceId, lifecycleEpoch))) {
          clearPeerUpstreamDisconnected(push.deviceId);
          void refreshAliases(push.deviceId, true);
        }
        return;
      }
      if (!isDeviceLinkRemotePushCurrent(push, localOwnerStamp)) return;
      clearPeerUpstreamDisconnected(push.deviceId);
      if (push.channel === RECENT_WORKDIRS_CHANGED_CHANNEL) {
        if (push.ownerStamp) void refreshRecentWorkdirs(push.deviceId, true);
        return;
      }
      if (windowRole === 'main' && push.channel === 'local-db:sessions:patched') {
        const payload = push.payload as { sessionId?: string; patch?: { lastTurnEndedAt?: unknown } } | null;
        if (typeof payload?.sessionId === 'string' && payload.patch && historyTurnEnded({}, payload.patch)) {
          const sessionId = payload.sessionId;
          queueMicrotask(() => {
            if (!disposed && eligible.has(push.deviceId) && isDeviceLinkRemotePushCurrent(push, localOwnerStamp)) {
              void makerChatStore.prefetchRemoteHistories(push.deviceId, new Set([sessionId]));
            }
          });
        }
      }
      if (push.channel === 'maker:schedule:event') {
        const { event, refresh, runPatch } = projectScheduleEvent(push.payload);
        remoteProjectsStore.applyScheduleRunPatch(push.deviceId, runPatch);
        if (!watching()) {
          markScheduleEventMissed(push.deviceId);
          return;
        }
        const deviceId = push.deviceId;
        if (
          event.type === 'changed' &&
          event.skippedRunId &&
          patchedSkippedRuns.get(deviceId)?.get(event.scheduleId) === event.skippedRunId
        ) {
          return;
        }
        if (isPatchableSkippedScheduleEvent(event)) {
          if (remoteProjectsStore.patchDeviceScheduleTiming(deviceId, event)) {
            let perSchedule = patchedSkippedRuns.get(deviceId);
            if (!perSchedule) {
              perSchedule = new Map();
              patchedSkippedRuns.set(deviceId, perSchedule);
            }
            perSchedule.set(event.scheduleId, event.runId);
            const pending = scheduleEventRefreshes.get(deviceId);
            const runKey = `${event.scheduleId}:${event.runId}`;
            if (pending?.onlyFiredRuns?.delete(runKey) && pending.onlyFiredRuns.size === 0) {
              clearTimeout(pending.timer);
              scheduleEventRefreshes.delete(deviceId);
            }
            return;
          }
          patchedSkippedRuns.get(deviceId)?.delete(event.scheduleId);
          remoteProjectsStore.clearPendingDeviceScheduleTiming(deviceId, event.scheduleId);
        } else if (event.type === 'ready' || event.type === 'unknown') {
          patchedSkippedRuns.delete(deviceId);
          remoteProjectsStore.clearPendingDeviceScheduleTiming(deviceId);
        } else if ('scheduleId' in event) {
          patchedSkippedRuns.get(deviceId)?.delete(event.scheduleId);
          if (
            event.type === 'changed' || event.type === 'fired' || event.type === 'completed'
            || event.type === 'failed' || event.type === 'deferred' || event.type === 'skipped'
          ) {
            remoteProjectsStore.clearPendingDeviceScheduleTiming(deviceId, event.scheduleId);
          }
        }
        const forceUnseededOrFailureSkipRefresh = isPatchableSkippedScheduleEvent(event);
        if (!forceUnseededOrFailureSkipRefresh && !refresh.sessionIndex && !refresh.scheduleList && !refresh.unreadSummary) {
          return;
        }
        const pending = scheduleEventRefreshes.get(deviceId);
        if (pending) clearTimeout(pending.timer);
        const firstAt = pending?.firstAt ?? Date.now();
        let onlyFiredRuns: Set<string> | null = null;
        if (event.type === 'fired' && (pending === undefined || pending.onlyFiredRuns !== null)) {
          onlyFiredRuns = pending?.onlyFiredRuns ? new Set(pending.onlyFiredRuns) : new Set();
          onlyFiredRuns.add(`${event.scheduleId}:${event.runId}`);
        }
        const delay = Math.min(SCHEDULE_EVENT_QUIET_MS, Math.max(0, firstAt + SCHEDULE_EVENT_MAX_WAIT_MS - Date.now()));
        const timer = setTimeout(() => {
          scheduleEventRefreshes.delete(deviceId);
          if (disposed || !eligible.has(deviceId)) return;
          if (!watching() || isRemoteSessionSyncPaused(deviceId)) {
            markScheduleEventMissed(deviceId);
            return;
          }
          void refreshRemoteDeviceSessions(deviceId, eligible.get(deviceId), { scope: 'schedule' }).then((result) => {
            if (result === 'revoked' && !disposed) handleRevoked(deviceId);
          });
        }, delay);
        scheduleEventRefreshes.set(deviceId, { timer, firstAt, onlyFiredRuns });
        return;
      }
      if (push.channel === CONTROLLED_MODEL_CATALOG_CHANGED) {
        invalidateDetachedControlledModelLocations(push.deviceId, readReceivedCatalogChangeSequence(push.payload));
        return;
      }
      if (push.channel === PLUGIN_ENGINES_CHANGED_CHANNEL) {
        notifyRemotePluginEnginesChanged(push.deviceId);
        return;
      }
      if (push.channel === CONTROLLED_PLUGIN_ENGINES_CHANGED_CHANNEL) {
        const sourceDeviceId = push.payload && typeof push.payload === 'object'
          && typeof (push.payload as { sourceDeviceId?: unknown }).sourceDeviceId === 'string'
          ? (push.payload as { sourceDeviceId: string }).sourceDeviceId
          : undefined;
        notifyControlledPluginEnginesChanged(push.deviceId, sourceDeviceId);
        return;
      }
      if (!isModelCatalogSourceChange(push.channel) && push.channel !== PROVIDER_GROUP_IPC.CHANGED) return;
      if (readProviderMetadataContinuity(push.payload)?.remainingMs === 0) {
        void refreshRemoteCatalogSnapshot(push.deviceId, push.payload, { retireOnly: true });
        return;
      }
      void refreshRemoteCatalogSnapshot(push.deviceId, push.payload);
    });

    const offStatus = window.electronAPI.deviceLink.onStatusChanged((p) => {
      const wasOnline = linkOnline;
      if (!initialStateSettled) stopDirectoryRetry();
      initialStateSettled = true;
      linkStatusPushSeen = true;
      linkOnline = p.status === 'online';
      linkStopped = p.status === 'stopped';
      directDataDevices = new Set(p.directDataDeviceIds ?? []);
      if (p.dataPathChangedDeviceId) {
        const deviceId = p.dataPathChangedDeviceId;
        if (!linkOnline && !directDataDevices.has(deviceId)) {
          unverifiedCatalogs.set(deviceId, undefined);
          clearArchivedSessionRetry(deviceId);
          clearPeerUpstreamDisconnected(deviceId);
          remoteProjectsStore.markDeviceDisconnected(deviceId);
          remoteProjectAliases.suspend(deviceId);
        } else if (peerReadable(deviceId)) {
          if (!isSharedTaskPeer(deviceId) && revokedDevicesStore.has(deviceId)) {
            const delayMs = revokedPresenceGate.getDeferredDelayMs(deviceId);
            if (delayMs !== null) scheduleDeferredRevokedProbe(deviceId, delayMs);
          } else {
            recoverDevice(deviceId, 'data-path');
          }
        }
        if (!(linkOnline && !wasOnline)) return;
      }
      if (p.status !== 'online') {
        clearAllRevokedProbeTimers();
        directoryGeneration += 1;
        for (const deviceId of archivedReads.keys()) {
          if (!directDataDevices.has(deviceId) && !isSharedTaskPeer(deviceId)) clearArchivedSessionRetry(deviceId);
        }
        stopDirectoryRetry();
        for (const deviceId of eligible.keys()) {
          if (!directDataDevices.has(deviceId)) {
            if (wasOnline) unverifiedCatalogs.set(deviceId, undefined);
            if (!isSharedTaskPeer(deviceId)) clearPeerUpstreamDisconnected(deviceId);
            remoteProjectAliases.suspend(deviceId);
          }
        }
        if (p.status === 'connecting') {
          linkExpectedToConnect = true;
          markAllConnecting();
          return;
        }
        clearTimeout(initialDiscoveryTimer);
        remoteProjectsStore.clear((deviceId) => !isSharedTaskPeer(deviceId) && !directDataDevices.has(deviceId));
        for (const deviceId of new Set([...eligible.keys(), ...remoteProjectAliases.getSnapshot().keys()])) {
          if (!isSharedTaskPeer(deviceId) && !directDataDevices.has(deviceId)) remoteProjectAliases.remove(deviceId);
        }
        cancelSessionListPersist();
        clearRemoteSessionActivity((deviceId) => !isSharedTaskPeer(deviceId) && !directDataDevices.has(deviceId));
        if (p.status === 'stopped') {
          stoppedGeneration += 1;
          invalidateModelCatalogTransportProbe();
          linkExpectedToConnect = false;
          directoryRetryDeadlineMs = 0;
          directoryInvalidated = false;
          revokedAwaitingReseed.clear();
          clearAllRevokedProbeTimers();
          revokedPresenceGate.resetAll();
          const peersToReset = new Set([
            ...revokedDevicesStore.getSnapshot(),
            ...revocationRecoveryProbes.keys(),
          ]);
          for (const deviceId of peersToReset) {
            if (!isSharedTaskPeer(deviceId)) {
              revocationSettledDeviceIds.add(deviceId);
              bumpPeerRevocationRevision(deviceId);
              revocationRecoveryProbes.delete(deviceId);
              revokedDevicesStore.clearRevoked(deviceId);
            }
          }
          untrustedTransportDevicesStore.clearAll();
        }
        return;
      }
      if (wasOnline) {
        if (directoryInvalidated) {
          directoryGeneration += 1;
          directoryInvalidated = false;
          reseed();
        }
        for (const deviceId of eligible.keys()) recoverDevice(deviceId, 'online');
        return;
      }
      if (!p.dataPathChangedDeviceId) {
        for (const deviceId of unverifiedCatalogs.keys()) {
          if (!directDataDevices.has(deviceId)) unverifiedCatalogs.set(deviceId, performance.now());
        }
      }
      directoryGeneration += 1;
      clearConnectingGrace();
      directoryInvalidated = false;
      if (wasOnline === false) {
        const revokedPeers = [...revokedDevicesStore.getSnapshot()].filter((id) => !isSharedTaskPeer(id));
        revokedPresenceGate.onLinkReconnected(revokedPeers);
        for (const deviceId of revokedPeers) {
          const delayMs = revokedPresenceGate.getDeferredDelayMs(deviceId);
          if (delayMs !== null) scheduleDeferredRevokedProbe(deviceId, delayMs);
        }
      }
      for (const [deviceId, name] of eligible) {
        clearPeerUpstreamDisconnected(deviceId);
        void subscribeAndBootstrap(deviceId, name);
      }
      reseed();
    });

    const offDirectoryInvalidated = window.electronAPI.deviceLink.onDeviceDirectoryInvalidated?.(() => {
      directoryInvalidated = true;
      stopDirectoryRetry();
      directoryRetryDeadlineMs = 0;
    });

    const offAccessRevoked = window.electronAPI.deviceLink.onAccessRevoked((p) => {
      if (!disposed) handleRevoked(p.deviceId);
    });

    const offPeerReset = window.electronAPI.deviceLink.onPeerLinkReset?.(({ deviceId, offline }) => {
      if (offline) {
        directDataDevices.delete(deviceId);
        clearArchivedSessionRetry(deviceId);
        clearPeerUpstreamDisconnected(deviceId);
        remoteProjectsStore.markDeviceDisconnected(deviceId);
        evictDeviceCapabilities(deviceId, { retainDisplaySnapshot: true, keepIdle: true });
        evictDeviceProviders(deviceId, { retainDisplaySnapshot: true, keepIdle: true });
      }
      remoteProjectAliases.suspend(deviceId);
      if (!disposed && !offline) void refreshAliases(deviceId);
    });

    const reconcileRevokedPeerOnReopen = (deviceId: string): void => {
      const existing = revocationRecoveryProbes.get(deviceId);
      if (existing) {
        existing.dirty = true;
        return;
      }
      const getState = window.electronAPI.deviceLink.getState;
      const revAtStart = bumpPeerRevocationRevision(deviceId);
      if (typeof getState !== 'function') {
        const handledByStoreClear = revokedDevicesStore.has(deviceId) && revokedAwaitingReseed.has(deviceId);
        clearRevokedProbeTimer(deviceId);
        revokedPresenceGate.clearRevoked(deviceId);
        revokedDevicesStore.clearRevoked(deviceId);
        if (!handledByStoreClear) {
          if (eligible.has(deviceId)) recoverDevice(deviceId, 'link-reopened');
          else if (!linkStopped && !directoryInvalidated) void reseed();
        }
        return;
      }
      const flight = { dirty: false };
      revocationRecoveryProbes.set(deviceId, flight);
      void Promise.resolve(getState())
        .then((state) => {
          if (
            disposed
            || !isDataOwnerGenerationCurrent(initialOwner)
            || revocationRecoveryProbes.get(deviceId) !== flight
            || getPeerRevocationRevision(deviceId) !== revAtStart
          ) {
            return;
          }
          const stillRevoked = Array.isArray(state?.revokedByRemoteDeviceIds)
            && state.revokedByRemoteDeviceIds.includes(deviceId);
          if (stillRevoked) return;
          const handledByStoreClear = revokedDevicesStore.has(deviceId) && revokedAwaitingReseed.has(deviceId);
          bumpPeerRevocationRevision(deviceId);
          clearRevokedProbeTimer(deviceId);
          revokedPresenceGate.clearRevoked(deviceId);
          revokedDevicesStore.clearRevoked(deviceId);
          if (!handledByStoreClear) {
            if (eligible.has(deviceId)) {
              recoverDevice(deviceId, 'link-reopened');
            } else if (!linkStopped && !directoryInvalidated) {
              void reseed();
            }
          }
        })
        .catch(() => undefined)
        .finally(() => {
          if (revocationRecoveryProbes.get(deviceId) !== flight) return;
          revocationRecoveryProbes.delete(deviceId);
          if (!flight.dirty || disposed || !isDataOwnerGenerationCurrent(initialOwner)) return;
          if (revokedDevicesStore.has(deviceId)) {
            reconcileRevokedPeerOnReopen(deviceId);
          } else if (eligible.has(deviceId)) {
            recoverDevice(deviceId, 'link-reopened');
          } else if (!linkStopped && !directoryInvalidated) {
            void reseed();
          }
        });
    };

    const offPeerReopened = window.electronAPI.deviceLink.onPeerLinkReopened?.(({ deviceId }) => {
      makerChatStore.clearRemoteHistoryPrefetchDeviceCapability?.(deviceId);
      if (unverifiedCatalogs.has(deviceId)) unverifiedCatalogs.set(deviceId, performance.now());
      invalidateModelCatalogTransportProbe(deviceId);
      revocationSettledDeviceIds.add(deviceId);
      if (!isSharedTaskPeer(deviceId) && revokedDevicesStore.has(deviceId)) {
        clearPeerUpstreamDisconnected(deviceId);
        reconcileRevokedPeerOnReopen(deviceId);
        return;
      }
      if (!isSharedTaskPeer(deviceId) && revokedAwaitingReseed.has(deviceId)) {
        clearPeerUpstreamDisconnected(deviceId);
        revocationRecoveryProbes.delete(deviceId);
        bumpPeerRevocationRevision(deviceId);
        if (eligible.has(deviceId)) {
          recoverDevice(deviceId, 'link-reopened');
        } else if (!linkStopped && !directoryInvalidated) {
          void reseed();
        }
        return;
      }
      if (isDeviceConnected(deviceId)) {
        if (eligible.has(deviceId)) void refreshRemoteCatalogSnapshot(deviceId, undefined, { keepCached: true });
        if (isPeerUpstreamDisconnected(deviceId) && eligible.has(deviceId)) {
          periodicReconcile.wakeDevice(deviceId);
          return;
        }
        clearPeerUpstreamDisconnected(deviceId);
        void refreshRecentWorkdirs(deviceId, true);
      } else {
        clearPeerUpstreamDisconnected(deviceId);
        recoverDevice(deviceId, 'link-reopened');
      }
    });

    let prevRevokedSnapshot = revokedDevicesStore.getSnapshot();
    const offRevokedStore = revokedDevicesStore.subscribe(() => {
      const nextSnapshot = revokedDevicesStore.getSnapshot();
      const prevSnapshot = prevRevokedSnapshot;
      prevRevokedSnapshot = nextSnapshot;
      if (disposed || !isDataOwnerGenerationCurrent(initialOwner)) return;
      let needsReseed = false;
      for (const deviceId of prevSnapshot) {
        if (nextSnapshot.has(deviceId) || isSharedTaskPeer(deviceId)) continue;
        revocationSettledDeviceIds.add(deviceId);
        bumpPeerRevocationRevision(deviceId);
        revocationRecoveryProbes.delete(deviceId);
        clearRevokedProbeTimer(deviceId);
        revokedPresenceGate.clearRevoked(deviceId);
        if (!revokedAwaitingReseed.has(deviceId)) continue;
        if (eligible.has(deviceId)) {
          recoverDevice(deviceId, 'revocation-cleared');
        } else {
          needsReseed = true;
        }
      }
      if (needsReseed && !linkStopped && !directoryInvalidated) {
        void reseed();
      }
    });

    const offRename = remoteProjectsStore.subscribeRename((deviceId, name) => {
      if (eligible.has(deviceId)) eligible.set(deviceId, name);
    });

    const offRemoval = subscribeDeviceLinkDeviceRemoval((deviceId) => {
      makerChatStore.clearRemoteHistoryPrefetchDevice?.(deviceId);
      revocationSettledDeviceIds.add(deviceId);
      revokedAwaitingReseed.delete(deviceId);
      bumpPeerRevocationRevision(deviceId);
      revocationRecoveryProbes.delete(deviceId);
      clearRevokedProbeTimer(deviceId);
      revokedPresenceGate.forgetPeer(deviceId);
      revokedDevicesStore.clearRevoked(deviceId);
      directoryGeneration += 1;
      cacheHydrationBlocked.add(deviceId);
      clearCachedDevice(deviceId);
      void clearOfflineInboxIntentsForDevice(deviceId);
      cancelDeviceReseeds(deviceId);
      sessionsSubscribeRetry.delete(deviceId);
      clearPeerUpstreamDisconnected(deviceId);
      remoteProjectAliases.remove(deviceId);
      if (eligible.delete(deviceId)) {
        window.electronAPI.deviceLink.unsubscribe(deviceId, ['sessions']).catch(() => {});
      }
      removeRemoteSessionActivityForDevice(deviceId);
      evictTaskTagCatalog(deviceId);
      evictDeviceCapabilities(deviceId, { keepIdle: true });
      evictDeviceProviders(deviceId, { keepIdle: true });
      evictDeviceGitSafetySettings(deviceId);
      evictRemotePluginEngines(deviceId);
      refreshNewlyScoped();
    });

    const schedulePersist = () => {
      if (disposed) return;
      scheduleSessionListPersist(collectSessionListSnapshot);
    };
    const offShardChange = remoteProjectsStore.subscribe(schedulePersist);
    const offAliasesChange = remoteProjectAliases.subscribe(schedulePersist);

    const stopOfflineInboxSync = startOfflineInboxIntentsSync();
    const offOfflineInboxReplay =
      windowRole === 'main'
        ? subscribeOfflineInboxIntents(() => {
            if (disposed) return;
            const queuedDevices = new Set(listAllOfflineInboxIntents().map((intent) => intent.deviceId));
            for (const deviceId of queuedDevices) {
              if (isDeviceConnected(deviceId)) void replayOfflineInboxIntentsForDevice(deviceId);
            }
          })
        : null;

    return () => {
      disposed = true;
      stopTokenRefresh?.();
      stopOfflineInboxSync();
      offOfflineInboxReplay?.();
      resetOfflineInboxIntents();
      clearTimeout(initialDiscoveryTimer);
      stopDirectoryRetry();
      for (const { timer } of scheduleEventRefreshes.values()) clearTimeout(timer);
      scheduleEventRefreshes.clear();
      patchedSkippedRuns.clear();
      clearConnectingGrace();
      stopRecoveryTimer();
      recoveryInFlight.clear();
      clearAllRevokedProbeTimers();
      revokedPresenceGate.resetAll();
      revocationRecoveryProbes.clear();
      revokedAwaitingReseed.clear();
      refreshNewlyScopedRef.current = () => undefined;
      offScopeShards();
      offScopeRevoked();
      offScopeDirectory();
      setRemoteReseedImpl(null);
      setRemoteSessionBootstrapRetryImpl(null);
      wakeRemoteReconcileRef.current = () => undefined;
      wakeArchivedRetriesRef.current = () => undefined;
      periodicReconcile.stop();
      for (const t of activeReseedTimers.values()) clearTimeout(t);
      activeReseedTimers.clear();
      for (const deviceId of archivedReads.keys()) clearArchivedSessionRetry(deviceId);
      bootstrapTasks.clear();
      offPresence();
      offRemotePush();
      offControlledCatalogWatcher();
      offConnectionState();
      offStatus();
      offDirectoryInvalidated?.();
      offAccessRevoked();
      offPeerReset?.();
      offPeerReopened?.();
      offRevokedStore();
      offControlTarget();
      offRename();
      offRemoval();
      offShardChange();
      offAliasesChange();
      offResponsiveness();
      unresponsiveDevicesStore.clearAll();
      offUntrustedTransport?.();
      untrustedTransportDevicesStore.clearAll();
      for (const deviceId of eligible.keys()) {
        window.electronAPI.deviceLink.unsubscribe(deviceId, ['sessions']).catch(() => {});
        evictDeviceCapabilities(deviceId);
        evictDeviceProviders(deviceId);
        evictDeviceGitSafetySettings(deviceId);
        evictRemotePluginEngines(deviceId);
      }
      remoteProjectsStore.clear();
      remoteProjectAliases.clear();
      clearAllPeerUpstreamDisconnected();
      cancelSessionListPersist();
      clearRemoteSessionActivity();
      revokedDevicesStore.clearAll();
    };
  }, [isAuthenticated, selfDeviceId, windowRole]);

  useEffect(() => {
    let dispose: ReturnType<typeof startRemoteProjects>;
    const restart = (enabled: boolean) => {
      dispose?.();
      clearMirrorCacheAccountState();
      dispose = enabled ? startRemoteProjects() : undefined;
    };
    restart(true);
    const offOwner = subscribeDataOwnerGeneration(() => restart(getDataOwnerGeneration().dataOwnerId !== null));
    return () => {
      offOwner();
      dispose?.();
    };
  }, [startRemoteProjects]);
}
