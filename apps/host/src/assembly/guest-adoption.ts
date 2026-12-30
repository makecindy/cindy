import { realpathSync } from 'node:fs';
import { OwnerDatabaseError } from '../../../desktop/src/main/localDb/startupCore.js';
import { HostProfileInUseError } from '../agent/profile-coexistence.js';
import {
  createHostGuestAdoptionCoordinator,
  runHostEmptyCloudAdoptionBoundary,
  shouldReopenAfterHostEmptyCloudAdoption,
} from '../auth/hostGuestAdoptionCore.ts';

export interface HostGuestAdoptionAuthSnapshot {
  readonly user: unknown;
  readonly token: string | null;
  readonly deviceId: string | null;
  readonly realm: string | null;
}

export interface HostGuestAdoptionAssemblyPorts {
  readonly getUserDataDir: () => string;
  readonly isUnattended: () => boolean;
  readonly server: () => {
    hasNativeClient: () => boolean;
    freezeOwnerRequests: () => void;
    pauseOwnerRequests: () => Promise<unknown>;
    resumeOwnerRequests: () => void;
  };
  readonly waitForStartup: () => Promise<void>;
  readonly isShuttingDown: () => boolean;
  readonly isAuthClosed: () => boolean;
  readonly setAuthClosed: (closed: boolean) => void;
  readonly isBoundaryPending: () => boolean;
  readonly isAuthenticated: () => boolean;
  readonly getAccountUserId: () => string | null;
  readonly getActiveOwner: () => string | null;
  readonly runtime: { state: string; owner: string | null; storage: string };
  readonly isSessionStorageOpen: () => boolean;
  readonly isHeldForDesktop: () => boolean;
  readonly getProfileAdmission: () => { readonly profile: string; assertCurrent: () => void } | null;
  readonly getOwnerGeneration: () => number;
  readonly getHoldGeneration: () => number;
  readonly captureAuth: () => HostGuestAdoptionAuthSnapshot;
  readonly restoreAuth: (snapshot: HostGuestAdoptionAuthSnapshot) => void;
  readonly ensureRuntimeForAdoption: (ownerId: string) => Promise<void>;
  readonly startDeviceLink: () => void;
  readonly attachRemoteDaemon: () => void;
  readonly hasRemoteDaemon: () => boolean;
  readonly startRemoteWorkers: () => Promise<unknown>;
  readonly scheduleAuthRefresh: () => void;
  readonly startLinuxCloudGuestCommands: () => void;
  readonly stopCloudGuestCommands: () => void;
  readonly endAuthRefreshes: () => void;
  readonly retireRemoteDaemon: () => Promise<unknown>;
  readonly signOutSshAccess: () => Promise<unknown>;
  readonly cleanupPendingConfirmations: () => void;
  readonly waitAuthRefreshFlight: () => Promise<unknown>;
  readonly recoverSkills: () => void;
  readonly beginHandoff: () => Promise<() => void>;
  readonly runBoundary: <T>(steps: {
    beforeDispose: () => Promise<void>;
    dispose: () => Promise<void>;
    afterDispose: () => Promise<T>;
  }) => Promise<{ result: T | undefined; errors: unknown[] }>;
  readonly disposeRuntime: () => Promise<void>;
  readonly prepareDefaultBot: () => void;
  readonly log?: {
    info?: (message: string, fields?: Record<string, unknown>) => void;
    warn?: (message: string, fields?: Record<string, unknown>) => void;
  };
}

export function assembleHostGuestAdoption(ports: HostGuestAdoptionAssemblyPorts) {
  const assertWritable = (ownerId: string, allowBoundary = false) => {
    if (
      ports.isShuttingDown()
      || ports.isAuthClosed()
      || (!allowBoundary && ports.isBoundaryPending())
      || !ports.isAuthenticated()
      || ports.getAccountUserId() !== ownerId
    ) {
      throw new OwnerDatabaseError('DB_INIT_FAILED', 'host owner session changed during local profile adoption');
    }
    if (ports.isHeldForDesktop()) {
      throw new HostProfileInUseError('profile held by desktop during local profile adoption');
    }
    const admission = ports.getProfileAdmission();
    if (admission) {
      admission.assertCurrent();
      if (realpathSync.native(ports.getUserDataDir()) !== admission.profile) {
        throw new HostProfileInUseError('profile admission mismatch during local profile adoption');
      }
    }
  };

  const captureWritableGuard = (ownerId: string, allowBoundary: boolean) => {
    const holdGeneration = ports.getHoldGeneration();
    return () => {
      assertWritable(ownerId, allowBoundary);
      if (ports.getHoldGeneration() !== holdGeneration) {
        throw new HostProfileInUseError('profile hold changed during local profile adoption');
      }
    };
  };

  const markAwaitingOwner = (ownerId: string) => {
    ports.runtime.state = 'awaiting-guest-adoption';
    ports.runtime.owner = ownerId;
    ports.runtime.storage = 'unopened';
  };

  const startCloudRuntimeServices = (options?: { readonly linuxCommands?: boolean; readonly recoverSkills?: boolean }) => {
    if (ports.runtime.state !== 'ready') return;
    ports.startDeviceLink();
    ports.attachRemoteDaemon();
    void ports.startRemoteWorkers().catch(error =>
      console.warn('[host] Orca remote Worker restore deferred:', error instanceof Error ? error.message : String(error)));
    if (ports.isAuthenticated()) ports.scheduleAuthRefresh();
    if (options?.linuxCommands && process.platform === 'linux') ports.startLinuxCloudGuestCommands();
    if (options?.recoverSkills && !ports.isBoundaryPending()) ports.recoverSkills();
  };

  const reopenOrRestoreAwaiting = async (
    ownerId: string,
    serviceOptions: { readonly linuxCommands?: boolean; readonly recoverSkills?: boolean },
  ): Promise<void> => {
    const saved = ports.captureAuth();
    const generation = ports.getOwnerGeneration();
    try {
      await ports.ensureRuntimeForAdoption(ownerId);
      startCloudRuntimeServices(serviceOptions);
    } catch (error) {
      if (ports.runtime.state !== 'blocked' && ports.runtime.state !== 'ready') {
        const stillCurrent =
          !ports.isShuttingDown()
          && !ports.isAuthClosed()
          && !ports.isBoundaryPending()
          && ports.getOwnerGeneration() === generation
          && ports.getAccountUserId() === ownerId;
        await ports.disposeRuntime().catch(() => undefined);
        if (stillCurrent && !ports.isShuttingDown() && !ports.isBoundaryPending()) {
          ports.restoreAuth(saved);
          markAwaitingOwner(ownerId);
        }
      }
      throw error;
    }
  };

  return createHostGuestAdoptionCoordinator({
    getUserDataDir: ports.getUserDataDir,
    isUnattended: ports.isUnattended,
    hasNativeClient: () => ports.server().hasNativeClient(),
    waitForStartup: ports.waitForStartup,
    isOwnerRuntimeReady: (ownerId) => ports.runtime.state === 'ready' && ports.getActiveOwner() === ownerId,
    isAwaitingOwner: (ownerId) =>
      ports.runtime.state === 'awaiting-guest-adoption'
      && ports.runtime.owner === ownerId
      && ports.isAuthenticated()
      && ports.getAccountUserId() === ownerId
      && !ports.isAuthClosed()
      && !ports.isShuttingDown()
      && !ports.isBoundaryPending(),
    isOwnerDbOpen: (ownerId) => ports.getActiveOwner() === ownerId && ports.isSessionStorageOpen(),
    assertWritableForClient: (ownerId) => assertWritable(ownerId, false),
    captureWritableGuard: (ownerId) => captureWritableGuard(ownerId, false),
    activateDeferredCloudRuntime: (ownerId) =>
      reopenOrRestoreAwaiting(ownerId, { linuxCommands: true, recoverSkills: true }),
    adoptIntoEmptyOpenCloudRuntime: (ownerId, runAdoption, afterBoundaryReleased) => {
      const saved = ports.captureAuth();
      const boundaryGuard = captureWritableGuard(ownerId, true);
      return runHostEmptyCloudAdoptionBoundary({
        ownerId,
        beginHandoff: ports.beginHandoff,
        freezeOwnerRequests: () => ports.server().freezeOwnerRequests(),
        resumeOwnerRequests: () => ports.server().resumeOwnerRequests(),
        runBoundary: ports.runBoundary,
        beforeDispose: async () => {
          ports.setAuthClosed(true);
          ports.stopCloudGuestCommands();
          ports.endAuthRefreshes();
          await ports.retireRemoteDaemon();
          await ports.signOutSshAccess().catch(() => undefined);
          const drained = ports.server().pauseOwnerRequests();
          ports.cleanupPendingConfirmations();
          await drained;
          await ports.waitAuthRefreshFlight();
        },
        disposeRuntime: ports.disposeRuntime,
        restoreAuth: () => ports.restoreAuth(saved),
        markAwaitingOnError: () => markAwaitingOwner(ownerId),
        runAdoption: () => runAdoption(boundaryGuard),
        afterRelease: afterBoundaryReleased,
        shouldReopen: shouldReopenAfterHostEmptyCloudAdoption,
        reopenRuntime: () => reopenOrRestoreAwaiting(ownerId, { linuxCommands: true }),
        onReopened: () => {
          if (!ports.isBoundaryPending() && ports.runtime.state === 'ready') {
            if (!ports.hasRemoteDaemon() && ports.isAuthenticated()) ports.attachRemoteDaemon();
            ports.recoverSkills();
          }
        },
        log: ports.log,
      });
    },
    onDecisionSettled: (ownerId) => {
      if (ports.runtime.state === 'ready' && ports.getActiveOwner() === ownerId) {
        ports.prepareDefaultBot();
      }
    },
    log: ports.log,
  });
}
