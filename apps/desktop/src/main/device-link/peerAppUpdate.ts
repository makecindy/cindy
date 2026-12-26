import {
  PEER_APP_UPDATE_VERSION,
  parsePeerAppUpdateRequest,
  type AutoUpdateWindow,
  type PeerAppUpdateErrorCode,
  type PeerAppUpdateInstallAccepted,
  type PeerAppUpdateStatus,
} from '@cindy/device-link';

export interface PeerAppUpdatePolicySnapshot {
  autoRelaunchOnIdle: boolean;
  autoUpdateWindow: AutoUpdateWindow | null;
  unattendedInstallSupported: boolean;
  timeZone?: string;
}

export interface PeerAppUpdatePolicyPatch {
  autoRelaunchOnIdle?: boolean;
  autoUpdateWindow?: AutoUpdateWindow | null;
}

export interface PeerAppUpdateCheckResult {
  status: string;
  currentVersion: string;
  targetVersion?: string;
  reason?: string;
  channelChecked?: boolean;
}

export type PeerAppUpdateApplyResult =
  | { status: 'relaunching'; targetVersion?: string }
  | { status: 'failed'; reason: string; errorCode?: string; stagedVersion?: string };

export interface PeerAppUpdateActivitySnapshot {
  busy: boolean;
  activeTaskCount?: number;
  hasNonResumableBackgroundWork?: boolean;
}

export interface PeerAppUpdatePorts {
  platform: NodeJS.Platform;
  runtimeKind?: 'desktop' | 'host';
  appVersion(): string;
  check(options?: { refreshChannel?: boolean }): Promise<PeerAppUpdateCheckResult>;
  apply(options: {
    expectedVersion?: string;
    beforeRelaunch: () => Promise<boolean>;
    beforeSpawn?: () => boolean;
  }): Promise<PeerAppUpdateApplyResult>;
  isBusy(): Promise<boolean>;
  readActivity?(): Promise<PeerAppUpdateActivitySnapshot>;
  captureScope(): () => boolean;
  readPolicy?(): PeerAppUpdatePolicySnapshot;
  writePolicy?(patch: PeerAppUpdatePolicyPatch): void;
  now(): number;
  log: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}

export const PEER_APP_UPDATE_APPLY_DELAY_MS = 400;
const STATUS_CACHE_TTL_MS = 30_000;
const FAILURE_TTL_MS = 5 * 60_000;
const RELAUNCH_STALE_MS = 15_000;

export class PeerAppUpdateError extends Error {
  constructor(readonly code: PeerAppUpdateErrorCode, detail: string) {
    super(`[${code}] ${detail}`);
  }
}

export function createPeerAppUpdateHandler(ports: PeerAppUpdatePorts) {
  let activeInstall: { targetVersion: string; phase: 'downloading' | 'relaunching' } | null = null;
  let lastFailure: { targetVersion: string; errorCode: string; at: number } | null = null;
  let statusCache: { checked: PeerAppUpdateCheckResult; currentVersion: string; at: number } | null = null;
  let pendingTimer: ReturnType<typeof setTimeout> | null = null;
  let relaunchStaleTimer: ReturnType<typeof setTimeout> | null = null;

  const later = (fn: () => void, ms: number): ReturnType<typeof setTimeout> => {
    const timer = setTimeout(fn, ms);
    (timer as { unref?: () => void }).unref?.();
    return timer;
  };

  const clearTimers = () => {
    if (pendingTimer) clearTimeout(pendingTimer);
    if (relaunchStaleTimer) clearTimeout(relaunchStaleTimer);
    pendingTimer = null;
    relaunchStaleTimer = null;
  };

  async function readActivityFailClosed(): Promise<PeerAppUpdateActivitySnapshot> {
    try {
      if (ports.readActivity) {
        return await ports.readActivity();
      }
      return { busy: await ports.isBusy() };
    } catch {
      return { busy: true };
    }
  }

  function recentFailureCode(targetVersion: string | undefined): string | undefined {
    if (!lastFailure) return undefined;
    if (ports.now() - lastFailure.at > FAILURE_TTL_MS) {
      lastFailure = null;
      return undefined;
    }
    if (targetVersion && lastFailure.targetVersion !== targetVersion) return undefined;
    return lastFailure.errorCode;
  }

  async function runCheck(useCache: boolean): Promise<PeerAppUpdateCheckResult> {
    const currentVersion = ports.appVersion();
    if (
      useCache
      && statusCache
      && statusCache.currentVersion === currentVersion
      && ports.now() - statusCache.at < STATUS_CACHE_TTL_MS
    ) {
      return statusCache.checked;
    }
    const checked = await ports.check({ refreshChannel: !useCache });
    if (checked.status === 'available' || checked.status === 'no_installable_update' || checked.status === 'unsupported') {
      statusCache = { checked, currentVersion, at: ports.now() };
    } else {
      statusCache = null;
    }
    return checked;
  }

  function policyFields(): Partial<PeerAppUpdateStatus> {
    const extra: Partial<PeerAppUpdateStatus> = {};
    if (ports.runtimeKind) extra.runtimeKind = ports.runtimeKind;
    if (ports.readPolicy) {
      const policy = ports.readPolicy();
      extra.autoRelaunchOnIdle = policy.autoRelaunchOnIdle;
      extra.autoUpdateWindow = policy.autoUpdateWindow;
      extra.unattendedInstallSupported = policy.unattendedInstallSupported;
      extra.canManageAutoUpdate = Boolean(ports.writePolicy);
      if (policy.timeZone) extra.timeZone = policy.timeZone;
    }
    return extra;
  }

  async function handleStatus(forceRefresh = false): Promise<PeerAppUpdateStatus> {
    if (activeInstall) {
      return {
        version: PEER_APP_UPDATE_VERSION,
        state: activeInstall.phase,
        currentVersion: ports.appVersion(),
        targetVersion: activeInstall.targetVersion,
        platform: ports.platform,
        ...policyFields(),
      };
    }

    const checked = await runCheck(!forceRefresh);
    const makeBase = () => ({
      version: PEER_APP_UPDATE_VERSION,
      currentVersion: checked.currentVersion || ports.appVersion(),
      ...(forceRefresh && checked.channelChecked === true ? { channelChecked: true } : {}),
      platform: ports.platform,
      ...policyFields(),
    });
    const lastErrorCode = recentFailureCode(checked.targetVersion);

    switch (checked.status) {
      case 'unsupported':
        return { ...makeBase(), state: 'unsupported' };
      case 'downloading':
        return {
          ...makeBase(),
          state: 'downloading',
          ...(checked.targetVersion ? { targetVersion: checked.targetVersion } : {}),
        };
      case 'ready':
      case 'available': {
        const activity = await readActivityFailClosed();
        return {
          ...makeBase(),
          state: checked.status,
          ...(checked.targetVersion ? { targetVersion: checked.targetVersion } : {}),
          busy: activity.busy,
          ...(activity.activeTaskCount !== undefined ? { activeTaskCount: activity.activeTaskCount } : {}),
          ...(activity.hasNonResumableBackgroundWork !== undefined
            ? { hasNonResumableBackgroundWork: activity.hasNonResumableBackgroundWork }
            : {}),
          ...(lastErrorCode ? { lastErrorCode } : {}),
        };
      }
      case 'no_installable_update':
        return {
          ...makeBase(),
          state: 'up-to-date',
          ...(lastErrorCode ? { lastErrorCode } : {}),
        };
      default:
        return {
          ...makeBase(),
          state: 'failed',
          errorCode: checked.status === 'manual_download' ? 'manual_download' : 'manifest_failed',
          ...(lastErrorCode ? { lastErrorCode } : {}),
        };
    }
  }

  async function handleSetPolicy(
    patch: PeerAppUpdatePolicyPatch,
    controllerDeviceId: string,
    controllerName: string,
  ): Promise<PeerAppUpdateStatus> {
    if (!ports.writePolicy) {
      throw new PeerAppUpdateError('PEER_APP_UPDATE_UNSUPPORTED', 'remote auto-update policy not supported');
    }
    const isOwnerCurrent = ports.captureScope();
    if (!isOwnerCurrent()) {
      throw new PeerAppUpdateError('PEER_APP_UPDATE_UNAVAILABLE', 'no active account scope');
    }
    ports.writePolicy(patch);
    ports.log.info('peer auto-update policy updated', {
      controllerDeviceId: controllerDeviceId.slice(0, 8),
      controllerName,
      ...patch,
    });
    return handleStatus(false);
  }

  const currentActiveInstall = () => activeInstall;

  async function handleInstall(
    expectedVersion: string,
    controllerDeviceId: string,
    controllerName: string,
  ): Promise<PeerAppUpdateInstallAccepted> {
    const existingBefore = currentActiveInstall();
    if (existingBefore) {
      if (existingBefore.targetVersion === expectedVersion) {
        return {
          version: PEER_APP_UPDATE_VERSION,
          accepted: true,
          state: existingBefore.phase,
          targetVersion: existingBefore.targetVersion,
        };
      }
      throw new PeerAppUpdateError('PEER_APP_UPDATE_BUSY', 'another update is already in progress');
    }

    const isOwnerCurrent = ports.captureScope();
    if (!isOwnerCurrent()) {
      throw new PeerAppUpdateError('PEER_APP_UPDATE_UNAVAILABLE', 'no active account scope');
    }

    const checked = await runCheck(false);
    const existingAfter = currentActiveInstall();
    if (existingAfter) {
      if (existingAfter.targetVersion === expectedVersion) {
        return {
          version: PEER_APP_UPDATE_VERSION,
          accepted: true,
          state: existingAfter.phase,
          targetVersion: existingAfter.targetVersion,
        };
      }
      throw new PeerAppUpdateError('PEER_APP_UPDATE_BUSY', 'another update is already in progress');
    }
    if (checked.status === 'unsupported') {
      throw new PeerAppUpdateError('PEER_APP_UPDATE_UNSUPPORTED', checked.reason ?? 'unsupported');
    }
    if (checked.status === 'no_installable_update') {
      throw new PeerAppUpdateError('PEER_APP_UPDATE_NO_UPDATE', checked.reason ?? 'no installable update');
    }
    if (checked.status !== 'available' && checked.status !== 'downloading' && checked.status !== 'ready') {
      throw new PeerAppUpdateError('PEER_APP_UPDATE_UNAVAILABLE', checked.reason ?? 'manifest unavailable');
    }
    if (!checked.targetVersion || checked.targetVersion !== expectedVersion) {
      throw new PeerAppUpdateError(
        'PEER_APP_UPDATE_VERSION_CHANGED',
        `expected ${expectedVersion}, got ${checked.targetVersion ?? 'none'}`,
      );
    }

    const initialPhase: 'downloading' | 'relaunching' = checked.status === 'ready' ? 'relaunching' : 'downloading';
    statusCache = null;
    lastFailure = null;
    const currentInstall = { targetVersion: expectedVersion, phase: initialPhase };
    activeInstall = currentInstall;
    ports.log.info('peer app update accepted', {
      controllerDeviceId: controllerDeviceId.slice(0, 8),
      controllerName,
      fromVersion: checked.currentVersion,
      targetVersion: expectedVersion,
      initialPhase,
    });

    pendingTimer = later(() => {
      pendingTimer = null;
      void runInstall(currentInstall, isOwnerCurrent);
    }, PEER_APP_UPDATE_APPLY_DELAY_MS);

    return {
      version: PEER_APP_UPDATE_VERSION,
      accepted: true,
      state: initialPhase,
      targetVersion: expectedVersion,
    };
  }

  async function runInstall(
    install: { targetVersion: string; phase: 'downloading' | 'relaunching' },
    isOwnerCurrent: () => boolean,
  ): Promise<void> {
    const expectedVersion = install.targetVersion;
    if (!isOwnerCurrent()) {
      if (activeInstall === install) activeInstall = null;
      lastFailure = { targetVersion: expectedVersion, errorCode: 'relaunch_cancelled', at: ports.now() };
      return;
    }
    try {
      const outcome = await ports.apply({
        expectedVersion,
        beforeRelaunch: async () => {
          if (!isOwnerCurrent()) return false;
          if (activeInstall === install) {
            install.phase = 'relaunching';
          }
          return true;
        },
        beforeSpawn: () => isOwnerCurrent(),
      });
      if (outcome.status === 'relaunching' || outcome.errorCode === 'relaunch_in_progress') {
        if (activeInstall === install) {
          install.phase = 'relaunching';
        }
        relaunchStaleTimer = later(() => {
          relaunchStaleTimer = null;
          if (activeInstall === install) {
            activeInstall = null;
          }
        }, RELAUNCH_STALE_MS);
        return;
      }
      if (activeInstall === install) activeInstall = null;
      lastFailure = {
        targetVersion: expectedVersion,
        errorCode: outcome.errorCode ?? 'relaunch_not_started',
        at: ports.now(),
      };
      ports.log.warn('peer app update failed', { targetVersion: expectedVersion, errorCode: lastFailure.errorCode });
    } catch (error) {
      if (activeInstall === install) activeInstall = null;
      lastFailure = {
        targetVersion: expectedVersion,
        errorCode: 'relaunch_not_started',
        at: ports.now(),
      };
      ports.log.warn('peer app update threw', { targetVersion: expectedVersion, error: String(error) });
    }
  }

  async function handle(raw: unknown, controllerDeviceId: string, controllerName: string): Promise<unknown> {
    const request = parsePeerAppUpdateRequest(raw);
    if (!request) {
      throw new PeerAppUpdateError('PEER_APP_UPDATE_INVALID', 'invalid peer app update request');
    }
    if (request.action === 'status') return handleStatus(request.forceRefresh === true);
    if (request.action === 'set-policy') {
      const patch: PeerAppUpdatePolicyPatch = {
        ...(request.autoRelaunchOnIdle !== undefined ? { autoRelaunchOnIdle: request.autoRelaunchOnIdle } : {}),
        ...(request.autoUpdateWindow !== undefined ? { autoUpdateWindow: request.autoUpdateWindow } : {}),
      };
      return handleSetPolicy(patch, controllerDeviceId, controllerName);
    }
    return handleInstall(request.expectedVersion, controllerDeviceId, controllerName);
  }

  return {
    handle,
    dispose: clearTimers,
  };
}

export type PeerAppUpdateHandler = ReturnType<typeof createPeerAppUpdateHandler>;
