import {
  PEER_APP_UPDATE_VERSION,
  parsePeerAppUpdateRequest,
  type AutoUpdateWindow,
  type PeerAppUpdateErrorCode,
  type PeerAppUpdateIdleWait,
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

type IdleWait = PeerAppUpdateIdleWait | 'not-ready';

function publicIdleWait(wait: IdleWait): PeerAppUpdateIdleWait {
  return wait === 'not-ready' ? 'unknown' : wait;
}

export interface PeerAppUpdatePorts {
  platform: NodeJS.Platform;
  runtimeKind?: 'desktop' | 'host';
  appVersion(): string;
  check(options?: { refreshChannel?: boolean }): Promise<PeerAppUpdateCheckResult>;
  apply(options: {
    expectedVersion?: string;
    unattended?: boolean;
    isUnattended?: () => boolean;
    beforeRelaunch: () => Promise<boolean>;
    beforeSpawn?: () => boolean;
  }): Promise<PeerAppUpdateApplyResult>;
  isBusy(): Promise<boolean>;
  readActivity?(): Promise<PeerAppUpdateActivitySnapshot>;
  captureScope(): () => boolean;
  readIdleWait?(requesterDeviceId: string, targetVersion?: string): Promise<IdleWait | null>;
  allowsRequester?(requesterDeviceId: string): boolean;
  readPolicy?(): PeerAppUpdatePolicySnapshot;
  writePolicy?(patch: PeerAppUpdatePolicyPatch): void;
  now(): number;
  log: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}

export const SELF_REQUESTER_ID = 'self';
export const PEER_APP_UPDATE_APPLY_DELAY_MS = 400;
export const IDLE_INSTALL_CHECK_MS = 30_000;
export const IDLE_INSTALL_RECHECK_FAILED_MS = 5 * 60_000;
export const IDLE_INSTALL_MAX_WAIT_MS = 7 * 24 * 60 * 60_000;
const STATUS_CACHE_TTL_MS = 30_000;
const FAILURE_TTL_MS = 5 * 60_000;
const RELAUNCH_STALE_MS = 15_000;

export async function peerIdleWait(
  blockReason: string | null,
  probes: { tasksRunning(): Promise<boolean>; remotelyUsed(): boolean },
): Promise<IdleWait | null> {
  switch (blockReason) {
    case null:
      return null;
    case 'not-ready':
      return 'not-ready';
    case 'busy':
      return probes.remotelyUsed() && !(await probes.tasksRunning()) ? 'remote' : 'tasks';
    case 'recent-busy':
      return 'tasks';
    case 'user-active':
    case 'recent-resume':
      return 'person';
    default:
      return 'unknown';
  }
}

export class PeerAppUpdateError extends Error {
  constructor(readonly code: PeerAppUpdateErrorCode, detail: string) {
    super(`[${code}] ${detail}`);
  }
}

interface IdleRequester {
  deviceId: string;
  name: string;
  requestedAt: number;
  isOwnerCurrent: () => boolean;
}

interface IdleInstall {
  targetVersion: string;
  waitingFor: IdleWait;
  requesters: Map<string, IdleRequester>;
}

interface ActiveInstall {
  targetVersion: string;
  phase: 'downloading' | 'relaunching';
  idle: IdleInstall | null;
  isOwnerCurrent: () => boolean;
  isAllowed: () => boolean;
}

function leadRequester(idle: IdleInstall): IdleRequester | undefined {
  const self = idle.requesters.get(SELF_REQUESTER_ID);
  if (self?.isOwnerCurrent()) return self;
  for (const requester of idle.requesters.values()) {
    if (requester.isOwnerCurrent()) return requester;
  }
}

function assertOwnerCurrent(isOwnerCurrent: () => boolean): void {
  if (!isOwnerCurrent()) {
    throw new PeerAppUpdateError('PEER_APP_UPDATE_UNAVAILABLE', 'no active account scope');
  }
}

const INSTALLABLE_STATUSES: ReadonlySet<string> = new Set(['available', 'downloading', 'ready']);
const NOTHING_TO_INSTALL_STATUSES: ReadonlySet<string> = new Set([
  'no_installable_update',
  'unsupported',
  'manual_download',
]);
const INTERRUPTED_RELAUNCH_CODES: ReadonlySet<string> = new Set(['relaunch_cancelled', 'relaunch_not_started']);

export function createPeerAppUpdateHandler(ports: PeerAppUpdatePorts) {
  let activeInstall: ActiveInstall | null = null;
  let idleInstall: IdleInstall | null = null;
  const declinedRequesters = new Map<string, IdleRequester>();
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let lastFailure: { targetVersion: string; errorCode: string; at: number } | null = null;
  let statusCache: {
    checked: PeerAppUpdateCheckResult;
    currentVersion: string;
    at: number;
    isOwnerCurrent: () => boolean;
  } | null = null;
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
    if (idleTimer) clearTimeout(idleTimer);
    pendingTimer = null;
    relaunchStaleTimer = null;
    idleTimer = null;
  };

  const willRestart = (install: ActiveInstall) => install.idle === null || install.idle === idleInstall;

  const supportsIdleInstall = () =>
    Boolean(ports.readIdleWait) && ports.readPolicy?.().unattendedInstallSupported !== false;

  const isRequesterAllowed = (requester: IdleRequester) =>
    requester.isOwnerCurrent()
    && ports.allowsRequester?.(requester.deviceId) !== false
    && ports.now() - requester.requestedAt < IDLE_INSTALL_MAX_WAIT_MS;

  const keepAllowedRequesters = (idle: IdleInstall): boolean => {
    for (const requester of idle.requesters.values()) {
      if (!isRequesterAllowed(requester)) idle.requesters.delete(requester.deviceId);
    }
    return idle.requesters.size > 0;
  };

  const dropIdleInstall = () => {
    idleInstall = null;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
  };

  const scheduleIdleCheck = (idle: IdleInstall, ms = IDLE_INSTALL_CHECK_MS) => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = later(() => {
      idleTimer = null;
      void checkIdleInstall(idle);
    }, ms);
  };

  async function readIdleWaitFailClosed(
    requesterDeviceId: string | undefined,
    targetVersion?: string,
  ): Promise<IdleWait | null> {
    if (!ports.readIdleWait || requesterDeviceId === undefined) return 'unknown';
    try {
      return await ports.readIdleWait(requesterDeviceId, targetVersion);
    } catch {
      return 'unknown';
    }
  }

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

  async function runCheck(useCache: boolean, isOwnerCurrent: () => boolean): Promise<PeerAppUpdateCheckResult> {
    const currentVersion = ports.appVersion();
    if (
      useCache
      && statusCache
      && statusCache.isOwnerCurrent()
      && statusCache.currentVersion === currentVersion
      && ports.now() - statusCache.at < STATUS_CACHE_TTL_MS
    ) {
      return statusCache.checked;
    }
    const checked = await ports.check({ refreshChannel: !useCache });
    assertOwnerCurrent(isOwnerCurrent);
    if (checked.status === 'available' || checked.status === 'no_installable_update' || checked.status === 'unsupported') {
      statusCache = { checked, currentVersion, at: ports.now(), isOwnerCurrent };
    } else {
      statusCache = null;
    }
    return checked;
  }

  function idleFields(requesterDeviceId: string): Partial<PeerAppUpdateStatus> {
    if (activeInstall?.isOwnerCurrent() && willRestart(activeInstall)) return { installing: true };
    const idle = idleInstall;
    const lead = idle && leadRequester(idle);
    if (!idle || !lead) {
      const isDeclined = declinedRequesters.get(requesterDeviceId)?.isOwnerCurrent() === true;
      return isDeclined ? { idleInstallDeclined: true } : {};
    }
    return {
      idleInstall: {
        targetVersion: idle.targetVersion,
        waitingFor: publicIdleWait(idle.waitingFor),
        ...(lead.deviceId !== SELF_REQUESTER_ID ? { requestedBy: lead.name } : {}),
      },
    };
  }

  function policyFields(requesterDeviceId: string): Partial<PeerAppUpdateStatus> {
    const extra: Partial<PeerAppUpdateStatus> = {};
    if (ports.runtimeKind) extra.runtimeKind = ports.runtimeKind;
    if (ports.readIdleWait) extra.idleInstallSupported = supportsIdleInstall();
    Object.assign(extra, idleFields(requesterDeviceId));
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

  async function handleStatus(
    requesterDeviceId: string,
    isOwnerCurrent: () => boolean,
    forceRefresh = false,
  ): Promise<PeerAppUpdateStatus> {
    if (activeInstall) {
      return {
        version: PEER_APP_UPDATE_VERSION,
        state: activeInstall.phase === 'relaunching' && !willRestart(activeInstall) ? 'ready' : activeInstall.phase,
        currentVersion: ports.appVersion(),
        targetVersion: activeInstall.targetVersion,
        platform: ports.platform,
        ...policyFields(requesterDeviceId),
      };
    }

    const checked = await runCheck(!forceRefresh, isOwnerCurrent);
    assertOwnerCurrent(isOwnerCurrent);
    const lead = idleInstall && leadRequester(idleInstall);
    const waiting = lead ? idleInstall : null;
    if (waiting && lead && !currentActiveInstall()) {
      if (
        waiting.waitingFor === 'not-ready' && checked.channelChecked
        && checked.targetVersion && INSTALLABLE_STATUSES.has(checked.status)
      ) {
        waiting.targetVersion = checked.targetVersion;
      }
      const target = waiting.targetVersion;
      const waitingFor = await readIdleWaitFailClosed(lead.deviceId, target);
      assertOwnerCurrent(isOwnerCurrent);
      if (waitingFor && currentIdleInstall() === waiting && waiting.targetVersion === target) {
        waiting.waitingFor = waitingFor;
      }
    }
    const makeBase = () => ({
      version: PEER_APP_UPDATE_VERSION,
      currentVersion: checked.currentVersion || ports.appVersion(),
      ...(forceRefresh && checked.channelChecked === true ? { channelChecked: true } : {}),
      platform: ports.platform,
      ...policyFields(requesterDeviceId),
    });
    const lastErrorCode = recentFailureCode(checked.targetVersion);

    switch (checked.status) {
      case 'unsupported':
        return { ...makeBase(), state: 'unsupported' };
      case 'downloading':
      case 'ready':
      case 'available': {
        const activity = await readActivityFailClosed();
        assertOwnerCurrent(isOwnerCurrent);
        const idleBlockedBy = waiting
          ? waiting.waitingFor
          : await readIdleWaitFailClosed(requesterDeviceId, checked.targetVersion);
        assertOwnerCurrent(isOwnerCurrent);
        return {
          ...makeBase(),
          state: checked.status,
          ...(checked.targetVersion ? { targetVersion: checked.targetVersion } : {}),
          busy: activity.busy,
          ...(activity.activeTaskCount !== undefined ? { activeTaskCount: activity.activeTaskCount } : {}),
          ...(activity.hasNonResumableBackgroundWork !== undefined
            ? { hasNonResumableBackgroundWork: activity.hasNonResumableBackgroundWork }
            : {}),
          ...(supportsIdleInstall() ? { idleBlockedBy: idleBlockedBy && publicIdleWait(idleBlockedBy) } : {}),
          ...(lastErrorCode && checked.status !== 'downloading' ? { lastErrorCode } : {}),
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
    isOwnerCurrent: () => boolean,
  ): Promise<PeerAppUpdateStatus> {
    if (!ports.writePolicy) {
      throw new PeerAppUpdateError('PEER_APP_UPDATE_UNSUPPORTED', 'remote auto-update policy not supported');
    }
    ports.writePolicy(patch);
    ports.log.info('peer auto-update policy updated', {
      controllerDeviceId: controllerDeviceId.slice(0, 8),
      controllerName,
      ...patch,
    });
    return handleStatus(controllerDeviceId, isOwnerCurrent);
  }

  const currentActiveInstall = () => activeInstall;
  const currentIdleInstall = () => idleInstall;

  const takeOverActiveInstall = (install: ActiveInstall, isOwnerCurrent: () => boolean) => {
    if (pendingTimer === null && !install.isOwnerCurrent()) {
      throw new PeerAppUpdateError('PEER_APP_UPDATE_BUSY', 'another update is already in progress');
    }
    if (pendingTimer !== null || install.idle) {
      install.isOwnerCurrent = isOwnerCurrent;
      install.isAllowed = isOwnerCurrent;
    }
    install.idle = null;
    dropIdleInstall();
  };

  function assertInstallable(checked: PeerAppUpdateCheckResult): string {
    if (checked.status === 'unsupported') {
      throw new PeerAppUpdateError('PEER_APP_UPDATE_UNSUPPORTED', checked.reason ?? 'unsupported');
    }
    if (checked.status === 'no_installable_update') {
      throw new PeerAppUpdateError('PEER_APP_UPDATE_NO_UPDATE', checked.reason ?? 'no installable update');
    }
    if (!INSTALLABLE_STATUSES.has(checked.status) || !checked.targetVersion) {
      throw new PeerAppUpdateError('PEER_APP_UPDATE_UNAVAILABLE', checked.reason ?? 'manifest unavailable');
    }
    return checked.targetVersion;
  }

  function beginInstall(
    checked: PeerAppUpdateCheckResult,
    targetVersion: string,
    requester: { deviceId: string; name: string } | undefined,
    isOwnerCurrent: () => boolean,
    idle: IdleInstall | null,
  ): ActiveInstall {
    const install: ActiveInstall = {
      targetVersion,
      phase: checked.status === 'ready' ? 'relaunching' : 'downloading',
      idle,
      isOwnerCurrent,
      isAllowed: idle ? () => keepAllowedRequesters(idle) : isOwnerCurrent,
    };
    statusCache = null;
    lastFailure = null;
    activeInstall = install;
    ports.log.info('peer app update accepted', {
      controllerDeviceId: requester?.deviceId.slice(0, 8),
      controllerName: requester?.name,
      fromVersion: checked.currentVersion,
      targetVersion,
      initialPhase: install.phase,
      whenIdle: idle !== null,
    });
    pendingTimer = later(() => {
      pendingTimer = null;
      void runInstall(install);
    }, PEER_APP_UPDATE_APPLY_DELAY_MS);
    return install;
  }

  const beginIdleInstall = (checked: PeerAppUpdateCheckResult, idle: IdleInstall, isOwnerCurrent: () => boolean) =>
    beginInstall(checked, idle.targetVersion, leadRequester(idle), isOwnerCurrent, idle);

  function resumeIdleInstall(install: ActiveInstall): void {
    const idle: IdleInstall = { targetVersion: install.targetVersion, waitingFor: 'unknown', requesters: new Map() };
    idleInstall = idle;
    install.idle = idle;
    install.isAllowed = () => keepAllowedRequesters(idle);
  }

  async function handleInstallWhenIdle(
    expectedVersion: string,
    controllerDeviceId: string,
    controllerName: string,
    isOwnerCurrent: () => boolean,
  ): Promise<PeerAppUpdateStatus> {
    if (!supportsIdleInstall()) {
      throw new PeerAppUpdateError('PEER_APP_UPDATE_UNSUPPORTED', 'idle install is not supported');
    }
    const requester: IdleRequester = {
      deviceId: controllerDeviceId,
      name: controllerName,
      requestedAt: ports.now(),
      isOwnerCurrent,
    };
    const joinExisting = (): boolean => {
      const idle = currentIdleInstall();
      const install = currentActiveInstall();
      if (install && !install.isOwnerCurrent()) {
        throw new PeerAppUpdateError('PEER_APP_UPDATE_BUSY', 'another update is already in progress');
      }
      if (idle && !keepAllowedRequesters(idle)) dropIdleInstall();
      if (install && !willRestart(install)) resumeIdleInstall(install);
      if (!currentIdleInstall() && !install) return false;
      currentIdleInstall()?.requesters.set(controllerDeviceId, requester);
      return true;
    };
    declinedRequesters.delete(controllerDeviceId);
    if (joinExisting()) {
      const waiting = currentIdleInstall();
      return handleStatus(
        controllerDeviceId,
        isOwnerCurrent,
        waiting?.waitingFor === 'not-ready' && waiting.targetVersion !== expectedVersion,
      );
    }
    const checked = await runCheck(false, isOwnerCurrent);
    assertOwnerCurrent(isOwnerCurrent);
    if (joinExisting()) return handleStatus(controllerDeviceId, isOwnerCurrent);
    const idle: IdleInstall = {
      targetVersion: assertInstallable(checked),
      waitingFor: 'unknown',
      requesters: new Map([[controllerDeviceId, requester]]),
    };
    idleInstall = idle;
    lastFailure = null;
    const waitingFor = await readIdleWaitFailClosed(controllerDeviceId, idle.targetVersion);
    if (!isOwnerCurrent() && currentIdleInstall() === idle && !currentActiveInstall()) dropIdleInstall();
    assertOwnerCurrent(isOwnerCurrent);
    if (currentIdleInstall() !== idle || currentActiveInstall()) return handleStatus(controllerDeviceId, isOwnerCurrent);
    if (waitingFor) {
      idle.waitingFor = waitingFor;
      scheduleIdleCheck(idle);
      ports.log.info('peer app update waits for this computer to be idle', {
        controllerDeviceId: controllerDeviceId.slice(0, 8),
        controllerName,
        targetVersion: idle.targetVersion,
        waitingFor,
      });
    } else {
      beginIdleInstall(checked, idle, isOwnerCurrent);
    }
    return handleStatus(controllerDeviceId, isOwnerCurrent);
  }

  function cancelIdleInstall(requesterDeviceId: string): void {
    const idle = currentIdleInstall();
    if (!idle) return;
    if (requesterDeviceId === SELF_REQUESTER_ID) {
      for (const requester of idle.requesters.values()) {
        if (requester.deviceId !== SELF_REQUESTER_ID) declinedRequesters.set(requester.deviceId, requester);
      }
      dropIdleInstall();
      return;
    }
    idle.requesters.delete(requesterDeviceId);
    if (idle.requesters.size === 0) dropIdleInstall();
  }

  async function checkIdleInstall(idle: IdleInstall): Promise<void> {
    if (currentIdleInstall() !== idle || currentActiveInstall()) return;
    if (!keepAllowedRequesters(idle)) {
      dropIdleInstall();
      ports.log.info('peer app update no longer waits for idle', { targetVersion: idle.targetVersion });
      return;
    }
    const lead = leadRequester(idle);
    if (!lead) return;
    const canContinue = () => {
      if (currentIdleInstall() !== idle || currentActiveInstall()) return false;
      if (lead.isOwnerCurrent()) return true;
      dropIdleInstall();
      return false;
    };
    const waitingFor = await readIdleWaitFailClosed(lead.deviceId, idle.targetVersion);
    if (!canContinue()) return;
    if (waitingFor && waitingFor !== 'not-ready') {
      idle.waitingFor = waitingFor;
      scheduleIdleCheck(idle);
      return;
    }
    const checked = await runCheck(false, lead.isOwnerCurrent).catch(() => null);
    if (!canContinue()) return;
    if (checked && NOTHING_TO_INSTALL_STATUSES.has(checked.status)) {
      dropIdleInstall();
      return;
    }
    if (!checked?.targetVersion || !INSTALLABLE_STATUSES.has(checked.status)) {
      scheduleIdleCheck(idle, IDLE_INSTALL_RECHECK_FAILED_MS);
      return;
    }
    if (waitingFor || idle.targetVersion !== checked.targetVersion) {
      idle.targetVersion = checked.targetVersion;
      const blocked = await readIdleWaitFailClosed(leadRequester(idle)?.deviceId, idle.targetVersion);
      if (!canContinue()) return;
      if (idle.targetVersion !== checked.targetVersion || blocked) {
        if (blocked && idle.targetVersion === checked.targetVersion) idle.waitingFor = blocked;
        scheduleIdleCheck(idle);
        return;
      }
    }
    if (!keepAllowedRequesters(idle)) {
      dropIdleInstall();
      return;
    }
    beginIdleInstall(checked, idle, lead.isOwnerCurrent);
  }

  async function returnToIdleWait(
    install: ActiveInstall,
    idle: IdleInstall,
    interruptedBy: IdleWait | null,
    errorCode: string | undefined,
  ): Promise<boolean> {
    if (currentIdleInstall() !== idle) return true;
    if (!keepAllowedRequesters(idle)) {
      dropIdleInstall();
      return true;
    }
    const waitingFor = interruptedBy
      ?? (errorCode && INTERRUPTED_RELAUNCH_CODES.has(errorCode)
        ? await readIdleWaitFailClosed(leadRequester(idle)?.deviceId, idle.targetVersion)
        : null);
    if (currentIdleInstall() !== idle) return true;
    if (!keepAllowedRequesters(idle)) {
      dropIdleInstall();
      return true;
    }
    if (!waitingFor && errorCode !== 'version_changed') {
      dropIdleInstall();
      return false;
    }
    if (waitingFor) idle.waitingFor = waitingFor;
    if (activeInstall === install) activeInstall = null;
    scheduleIdleCheck(idle);
    return true;
  }

  async function handleInstall(
    expectedVersion: string,
    controllerDeviceId: string,
    controllerName: string,
    isOwnerCurrent: () => boolean,
  ): Promise<PeerAppUpdateInstallAccepted> {
    const existingBefore = currentActiveInstall();
    if (existingBefore) {
      if (existingBefore.targetVersion === expectedVersion) {
        takeOverActiveInstall(existingBefore, isOwnerCurrent);
        return {
          version: PEER_APP_UPDATE_VERSION,
          accepted: true,
          state: existingBefore.phase,
          targetVersion: existingBefore.targetVersion,
        };
      }
      throw new PeerAppUpdateError('PEER_APP_UPDATE_BUSY', 'another update is already in progress');
    }
    const checked = await runCheck(false, isOwnerCurrent);
    assertOwnerCurrent(isOwnerCurrent);

    const existingAfter = currentActiveInstall();
    if (existingAfter) {
      if (existingAfter.targetVersion === expectedVersion) {
        takeOverActiveInstall(existingAfter, isOwnerCurrent);
        return {
          version: PEER_APP_UPDATE_VERSION,
          accepted: true,
          state: existingAfter.phase,
          targetVersion: existingAfter.targetVersion,
        };
      }
      throw new PeerAppUpdateError('PEER_APP_UPDATE_BUSY', 'another update is already in progress');
    }
    if (assertInstallable(checked) !== expectedVersion) {
      throw new PeerAppUpdateError(
        'PEER_APP_UPDATE_VERSION_CHANGED',
        `expected ${expectedVersion}, got ${checked.targetVersion ?? 'none'}`,
      );
    }

    dropIdleInstall();
    declinedRequesters.clear();
    const install = beginInstall(
      checked,
      expectedVersion,
      { deviceId: controllerDeviceId, name: controllerName },
      isOwnerCurrent,
      null,
    );
    return {
      version: PEER_APP_UPDATE_VERSION,
      accepted: true,
      state: install.phase,
      targetVersion: expectedVersion,
    };
  }

  async function runInstall(install: ActiveInstall): Promise<void> {
    const expectedVersion = install.targetVersion;
    const unattended = install.idle !== null;
    if (!willRestart(install) || !install.isAllowed()) {
      if (activeInstall === install) activeInstall = null;
      if (currentIdleInstall() === install.idle) dropIdleInstall();
      if (!unattended) {
        lastFailure = { targetVersion: expectedVersion, errorCode: 'relaunch_cancelled', at: ports.now() };
      }
      return;
    }
    let interruptedBy: IdleWait | null = null;
    try {
      const outcome = await ports.apply({
        expectedVersion,
        ...(unattended ? { unattended: true, isUnattended: () => install.idle !== null } : {}),
        beforeRelaunch: async () => {
          for (let idle = install.idle; idle; idle = install.idle) {
            if (!install.isAllowed()) return false;
            interruptedBy = await readIdleWaitFailClosed(leadRequester(idle)?.deviceId, install.targetVersion);
            if (install.idle !== idle) continue;
            if (interruptedBy || currentIdleInstall() !== idle) return false;
            break;
          }
          if (!install.isAllowed() || !willRestart(install)) return false;
          if (activeInstall === install) {
            install.phase = 'relaunching';
          }
          return true;
        },
        beforeSpawn: () => install.isAllowed() && willRestart(install),
      });
      if (outcome.status === 'relaunching' || outcome.errorCode === 'relaunch_in_progress') {
        if (currentIdleInstall() === install.idle) dropIdleInstall();
        install.idle = null;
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
      if (install.idle && await returnToIdleWait(install, install.idle, interruptedBy, outcome.errorCode)) {
        if (activeInstall === install) activeInstall = null;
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
      if (currentIdleInstall() === install.idle) dropIdleInstall();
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
    const isOwnerCurrent = ports.captureScope();
    assertOwnerCurrent(isOwnerCurrent);
    if (request.action === 'status') return handleStatus(controllerDeviceId, isOwnerCurrent, request.forceRefresh === true);
    if (request.action === 'set-policy') {
      const patch: PeerAppUpdatePolicyPatch = {
        ...(request.autoRelaunchOnIdle !== undefined ? { autoRelaunchOnIdle: request.autoRelaunchOnIdle } : {}),
        ...(request.autoUpdateWindow !== undefined ? { autoUpdateWindow: request.autoUpdateWindow } : {}),
      };
      return handleSetPolicy(patch, controllerDeviceId, controllerName, isOwnerCurrent);
    }
    if (request.action === 'cancel-idle-install') {
      cancelIdleInstall(controllerDeviceId);
      return handleStatus(controllerDeviceId, isOwnerCurrent);
    }
    if (request.whenIdle) {
      return handleInstallWhenIdle(request.expectedVersion, controllerDeviceId, controllerName, isOwnerCurrent);
    }
    return handleInstall(request.expectedVersion, controllerDeviceId, controllerName, isOwnerCurrent);
  }

  return {
    handle,
    dispose: clearTimers,
  };
}

export type PeerAppUpdateHandler = ReturnType<typeof createPeerAppUpdateHandler>;
