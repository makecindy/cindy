import fs from 'node:fs';
import path from 'node:path';

import {
  activeOwnerScopeKey,
  getActiveAppSession,
  isAppSessionBoundaryPending,
  onAppSessionInvalidated,
  onAppSessionStable,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import {
  createGuestHomeRetentionSweeper,
  type ActiveGuestScopesSnapshot,
  type GuestHomeLockRunner,
  type GuestHomeRetentionLog,
  type GuestHomeRetentionSweeper,
  type PruneExpiredGuestHomesResult,
} from '../../../desktop/src/main/remote-agent/host/guestHomeRetention.js';
import {
  onRemoteAgentLimitsChanged,
  readRemoteAgentLimitsState,
} from '../../../desktop/src/main/remote-agent/host/limitsStore.js';
import { effectiveGuestHomeRetentionDays, type RemoteAgentLimits } from '../../../desktop/src/shared/remoteAgentLimits.js';

const LIMITS_FILE_NAME = 'remote-agent-limits.json';
const LIMITS_WATCH_POLL_INTERVAL_MS = 30_000;

export interface HostGuestHomeRetentionPorts {
  profileDir: string;
  isHeld(): boolean;
  onProfileHold(listener: () => void): () => void;
  addHoldReleaseGate(gate: () => Promise<boolean> | boolean): () => void;
  onProfileWritable(listener: () => void): () => void;
  onAuthChanged(listener: () => void): () => void;
  onSessionInvalidated?(listener: () => void): () => void;
  onSessionStable?(listener: () => void): () => void;
  activeGuestScopes(): ActiveGuestScopesSnapshot | null;
  withGuestHomeLock: GuestHomeLockRunner;
  inspectLstat?: (targetPath: string) => Promise<fs.Stats>;
  removeFile?: (filePath: string) => Promise<void>;
  readLimits?: () => RemoteAgentLimits;
  onLimitsChanged?: (listener: () => void) => () => void;
  readOwnerScope?: () => string;
  readOwnerDir?: () => string;
  isSignedIn?: () => boolean;
  isBoundaryPending?: () => boolean;
  now?: () => number;
  initialDelayMs?: number;
  intervalMs?: number;
  watchPollIntervalMs?: number;
  log?: GuestHomeRetentionLog;
}

export interface HostGuestHomeRetentionHandle {
  sync(): void;
  pause(): void;
  trigger(): Promise<PruneExpiredGuestHomesResult | null>;
  whenIdle(): Promise<void>;
  retire(): Promise<void>;
  close(): Promise<void>;
}

export function createHostGuestHomeRetention(
  ports: HostGuestHomeRetentionPorts,
): HostGuestHomeRetentionHandle {
  const runsRoot = path.join(ports.profileDir, 'remote-agent');
  const readLimits = ports.readLimits ?? (() => readRemoteAgentLimitsState().value);
  const subscribeLimits = ports.onLimitsChanged ?? onRemoteAgentLimitsChanged;
  const subscribeInvalidated = ports.onSessionInvalidated ?? onAppSessionInvalidated;
  const subscribeStable = ports.onSessionStable ?? onAppSessionStable;
  const readOwnerScope = ports.readOwnerScope ?? activeOwnerScopeKey;
  const readOwnerDir = ports.readOwnerDir ?? (() => ownerScopedUserDataPath());
  const isSignedIn = ports.isSignedIn ?? (() => getActiveAppSession().mode !== 'signed-out');
  const isBoundaryPending = ports.isBoundaryPending ?? isAppSessionBoundaryPending;
  const watchPollIntervalMs = ports.watchPollIntervalMs ?? LIMITS_WATCH_POLL_INTERVAL_MS;

  let closed = false;
  let activeScope: string | null = null;
  let activeDir: string | null = null;
  let sweeper: GuestHomeRetentionSweeper | null = null;
  let watcher: fs.FSWatcher | null = null;
  let watchedLimitsFile: string | null = null;
  let watchFileListener: ((current: fs.Stats, previous: fs.Stats) => void) | null = null;
  let draining: Promise<void> = Promise.resolve();

  const canRunForScope = (expectedScope: string): boolean => (
    !closed
    && activeScope === expectedScope
    && !ports.isHeld()
    && !isBoundaryPending()
    && isSignedIn()
    && readOwnerScope() === expectedScope
    && ports.activeGuestScopes() !== null
  );

  const trackDrain = (pending: Promise<void>): void => {
    draining = draining.then(() => pending, () => pending);
  };

  const closeDirWatcher = (): void => {
    if (!watcher) return;
    const currentWatcher = watcher;
    watcher = null;
    try { currentWatcher.close(); } catch { }
  };

  const closeWatcher = (): void => {
    closeDirWatcher();
    if (!watchedLimitsFile || !watchFileListener) return;
    const file = watchedLimitsFile;
    const listener = watchFileListener;
    watchedLimitsFile = null;
    watchFileListener = null;
    try { fs.unwatchFile(file, listener); } catch { }
  };

  const pause = (): void => {
    activeScope = null;
    activeDir = null;
    closeWatcher();
    if (!sweeper) return;
    const retiring = sweeper;
    sweeper = null;
    retiring.dispose();
    trackDrain(retiring.whenIdle());
  };

  const triggerIfEnabled = (): Promise<PruneExpiredGuestHomesResult | null> => {
    const scope = activeScope;
    const currentSweeper = sweeper;
    if (!scope || !currentSweeper || !canRunForScope(scope)) return Promise.resolve(null);
    let limits: RemoteAgentLimits;
    try {
      limits = readLimits();
    } catch {
      return Promise.resolve(null);
    }
    if (effectiveGuestHomeRetentionDays(limits) === null) return Promise.resolve(null);
    return currentSweeper.trigger();
  };

  const attachWatcher = (ownerDir: string, expectedScope: string): void => {
    closeWatcher();
    const limitsFile = path.join(ownerDir, LIMITS_FILE_NAME);
    const listener = (current: fs.Stats, previous: fs.Stats): void => {
      if (watchFileListener !== listener || !canRunForScope(expectedScope)) return;
      if (
        current.mtimeMs !== previous.mtimeMs
        || current.ctimeMs !== previous.ctimeMs
        || current.size !== previous.size
        || current.ino !== previous.ino
        || current.nlink !== previous.nlink
      ) {
        void triggerIfEnabled();
      }
    };
    watchedLimitsFile = limitsFile;
    watchFileListener = listener;
    try {
      fs.watchFile(limitsFile, { interval: watchPollIntervalMs, persistent: false }, listener);
    } catch {
      watchedLimitsFile = null;
      watchFileListener = null;
    }
    try {
      if (!fs.existsSync(ownerDir)) return;
      const nextWatcher = fs.watch(ownerDir, { persistent: false }, (_eventType, filename) => {
        if (watcher !== nextWatcher || !canRunForScope(expectedScope)) return;
        const name = typeof filename === 'string' ? filename : filename ? String(filename) : null;
        if (name !== null && name !== LIMITS_FILE_NAME) return;
        void triggerIfEnabled();
      });
      nextWatcher.unref?.();
      nextWatcher.on('error', () => {
        if (watcher === nextWatcher) closeDirWatcher();
      });
      watcher = nextWatcher;
    } catch {
      closeDirWatcher();
    }
  };

  const sync = (): void => {
    if (closed || ports.isHeld() || isBoundaryPending() || !isSignedIn()) {
      pause();
      return;
    }
    let scope: string;
    let ownerDir: string;
    try {
      scope = readOwnerScope();
      ownerDir = readOwnerDir();
    } catch {
      pause();
      return;
    }
    if (sweeper && activeScope === scope && activeDir === ownerDir) {
      if (!watcher && !watchFileListener) attachWatcher(ownerDir, scope);
      return;
    }
    pause();
    activeScope = scope;
    activeDir = ownerDir;
    sweeper = createGuestHomeRetentionSweeper({
      runsRoot,
      readLimits: () => {
        if (!canRunForScope(scope)) throw new Error('Host guest-home retention scope is not active');
        return readLimits();
      },
      activeGuestScopes: () => (canRunForScope(scope) ? ports.activeGuestScopes() : null),
      withGuestHomeLock: (guestDirName, fn) => ports.withGuestHomeLock(guestDirName, fn),
      canContinue: () => canRunForScope(scope),
      inspectLstat: ports.inspectLstat,
      removeFile: ports.removeFile,
      now: ports.now,
      initialDelayMs: ports.initialDelayMs,
      intervalMs: ports.intervalMs,
      log: ports.log,
    });
    attachWatcher(ownerDir, scope);
  };

  const whenIdle = async (): Promise<void> => {
    while (true) {
      const pendingDrain = draining;
      const currentSweeper = sweeper;
      await pendingDrain;
      if (currentSweeper) await currentSweeper.whenIdle();
      if (draining === pendingDrain && sweeper === currentSweeper) break;
    }
  };

  const offHold = ports.onProfileHold(() => { pause(); });
  const offReleaseGate = ports.addHoldReleaseGate(async () => {
    await whenIdle();
    return true;
  });
  const offWritable = ports.onProfileWritable(() => { sync(); });
  const offAuth = ports.onAuthChanged(() => { sync(); });
  const offInvalidated = subscribeInvalidated(() => { pause(); });
  const offStable = subscribeStable(() => { sync(); });
  const offLimits = subscribeLimits(() => { void triggerIfEnabled(); });

  sync();

  return {
    sync,
    pause,
    trigger: () => triggerIfEnabled(),
    whenIdle,
    async retire(): Promise<void> {
      pause();
      await whenIdle();
    },
    async close(): Promise<void> {
      if (closed) {
        await whenIdle();
        return;
      }
      closed = true;
      offHold();
      offReleaseGate();
      offWritable();
      offAuth();
      offInvalidated();
      offStable();
      offLimits();
      pause();
      await whenIdle();
    },
  };
}

export function wireHostGuestHomeRetention(
  services: {
    profileDir: string;
    hostWriteRefusal(): unknown;
    profileHolds: {
      subscribe(listener: () => void): () => void;
      addReleaseGate(gate: () => Promise<boolean> | boolean): () => void;
    };
    profileWritableListeners: Set<() => void>;
    eventHub: { subscribe(listener: (event: { type?: string }) => void): () => void };
    deviceLink?: () => {
      remoteAgentGuestHomes: {
        activeGuestScopes(): ActiveGuestScopesSnapshot | null;
        withGuestHomeLock: GuestHomeLockRunner;
      };
    } | null;
    hostLog: GuestHomeRetentionLog;
  },
  options: { isHeldForDesktop(): boolean },
): HostGuestHomeRetentionHandle {
  return createHostGuestHomeRetention({
    profileDir: services.profileDir,
    isHeld: () => options.isHeldForDesktop() || Boolean(services.hostWriteRefusal()),
    onProfileHold: listener => services.profileHolds.subscribe(listener),
    addHoldReleaseGate: gate => services.profileHolds.addReleaseGate(gate),
    onProfileWritable: listener => {
      services.profileWritableListeners.add(listener);
      return () => { services.profileWritableListeners.delete(listener); };
    },
    onAuthChanged: listener => services.eventHub.subscribe(event => {
      if (event.type === 'auth_changed') listener();
    }),
    activeGuestScopes: () => services.deviceLink?.()?.remoteAgentGuestHomes.activeGuestScopes() ?? null,
    withGuestHomeLock: (guestDirName, fn) => {
      const link = services.deviceLink?.();
      return link ? link.remoteAgentGuestHomes.withGuestHomeLock(guestDirName, fn) : Promise.resolve(undefined);
    },
    log: services.hostLog,
  });
}
