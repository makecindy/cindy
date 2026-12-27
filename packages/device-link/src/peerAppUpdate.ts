export const PEER_APP_UPDATE_CHANNEL = 'device-link:peer-app-update:v1';
export const PEER_APP_UPDATE_VERSION = 1;
export const PEER_APP_UPDATE_TIMEOUT_MS = 20_000;
export const DEFAULT_AUTO_UPDATE_WINDOW_DURATION_HOURS = 2;

export interface AutoUpdateWindow {
  startHour: number;
  durationHours: number;
}

export type PeerAppUpdateRequest =
  | { action: 'status'; forceRefresh?: boolean }
  | { action: 'install'; expectedVersion: string; whenIdle?: true }
  | { action: 'cancel-idle-install' }
  | {
      action: 'set-policy';
      autoRelaunchOnIdle?: boolean;
      autoUpdateWindow?: AutoUpdateWindow | null;
    };

export type PeerAppUpdateState =
  | 'available'
  | 'downloading'
  | 'ready'
  | 'relaunching'
  | 'up-to-date'
  | 'unsupported'
  | 'failed';

export type PeerAppUpdateIdleWait = 'tasks' | 'remote' | 'person' | 'unknown';

export interface PeerAppUpdateIdleInstall {
  targetVersion: string;
  waitingFor: PeerAppUpdateIdleWait;
  requestedBy?: string;
}

export interface PeerAppUpdateStatus {
  version: number;
  state: PeerAppUpdateState;
  currentVersion: string;
  targetVersion?: string;
  busy?: boolean;
  activeTaskCount?: number;
  hasNonResumableBackgroundWork?: boolean;
  platform?: string;
  errorCode?: string;
  lastErrorCode?: string;
  channelChecked?: boolean;
  autoRelaunchOnIdle?: boolean;
  autoUpdateWindow?: AutoUpdateWindow | null;
  unattendedInstallSupported?: boolean;
  canManageAutoUpdate?: boolean;
  timeZone?: string;
  runtimeKind?: 'desktop' | 'host';
  installing?: true;
  idleInstallSupported?: boolean;
  idleBlockedBy?: PeerAppUpdateIdleWait | null;
  idleInstall?: PeerAppUpdateIdleInstall;
  idleInstallDeclined?: true;
}

export interface PeerAppUpdateInstallAccepted {
  version: number;
  accepted: true;
  state: 'downloading' | 'relaunching';
  targetVersion: string;
}

export type PeerAppUpdateErrorCode =
  | 'PEER_APP_UPDATE_INVALID'
  | 'PEER_APP_UPDATE_UNSUPPORTED'
  | 'PEER_APP_UPDATE_NO_UPDATE'
  | 'PEER_APP_UPDATE_VERSION_CHANGED'
  | 'PEER_APP_UPDATE_BUSY'
  | 'PEER_APP_UPDATE_UNAVAILABLE';

const VERSION_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const STATES: ReadonlySet<string> = new Set<PeerAppUpdateState>([
  'available',
  'downloading',
  'ready',
  'relaunching',
  'up-to-date',
  'unsupported',
  'failed',
]);

const IDLE_WAITS: ReadonlySet<string> = new Set<PeerAppUpdateIdleWait>(['tasks', 'remote', 'person', 'unknown']);
const MAX_REQUESTER_NAME_LENGTH = 128;

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

const cleanVersion = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64 || !VERSION_PATTERN.test(trimmed)) return null;
  return trimmed;
};

export function parseAutoUpdateWindow(value: unknown): AutoUpdateWindow | null {
  const root = record(value);
  if (!root) return null;
  const { startHour, durationHours } = root;
  if (typeof startHour !== 'number' || !Number.isInteger(startHour) || startHour < 0 || startHour > 23) {
    return null;
  }
  if (
    typeof durationHours !== 'number'
    || !Number.isInteger(durationHours)
    || durationHours < 1
    || durationHours > 24
  ) {
    return null;
  }
  return { startHour, durationHours };
}

export function isHourInAutoUpdateWindow(
  localHour: number,
  window: AutoUpdateWindow | null | undefined,
): boolean {
  if (!window) return true;
  if (!Number.isFinite(localHour)) return false;
  if (window.durationHours >= 24) return true;
  const hour = ((Math.floor(localHour) % 24) + 24) % 24;
  const offset = (hour - window.startHour + 24) % 24;
  return offset < window.durationHours;
}

export function formatAutoUpdateWindow(window: AutoUpdateWindow): string {
  const pad = (hour: number) => String(((hour % 24) + 24) % 24).padStart(2, '0');
  const endHour = (window.startHour + window.durationHours) % 24;
  return `${pad(window.startHour)}:00–${pad(endHour)}:00`;
}

export function parsePeerAppUpdateRequest(value: unknown): PeerAppUpdateRequest | null {
  const root = record(value);
  if (!root) return null;
  if (root.action === 'status') {
    if (root.forceRefresh !== undefined && typeof root.forceRefresh !== 'boolean') return null;
    return {
      action: 'status',
      ...(root.forceRefresh === true ? { forceRefresh: true } : {}),
    };
  }
  if (root.action === 'install') {
    const expectedVersion = cleanVersion(root.expectedVersion);
    if (!expectedVersion) return null;
    if (root.whenIdle !== undefined && typeof root.whenIdle !== 'boolean') return null;
    return { action: 'install', expectedVersion, ...(root.whenIdle === true ? { whenIdle: true } : {}) };
  }
  if (root.action === 'cancel-idle-install') return { action: 'cancel-idle-install' };
  if (root.action === 'set-policy') {
    const hasAutoRelaunch = Object.prototype.hasOwnProperty.call(root, 'autoRelaunchOnIdle');
    const hasWindow = Object.prototype.hasOwnProperty.call(root, 'autoUpdateWindow');
    if (!hasAutoRelaunch && !hasWindow) return null;
    let autoRelaunchOnIdle: boolean | undefined;
    if (hasAutoRelaunch) {
      if (typeof root.autoRelaunchOnIdle !== 'boolean') return null;
      autoRelaunchOnIdle = root.autoRelaunchOnIdle;
    }
    let autoUpdateWindow: AutoUpdateWindow | null | undefined;
    if (hasWindow) {
      if (root.autoUpdateWindow === null) {
        autoUpdateWindow = null;
      } else {
        const parsed = parseAutoUpdateWindow(root.autoUpdateWindow);
        if (!parsed) return null;
        autoUpdateWindow = parsed;
      }
    }
    return {
      action: 'set-policy',
      ...(hasAutoRelaunch ? { autoRelaunchOnIdle } : {}),
      ...(hasWindow ? { autoUpdateWindow } : {}),
    };
  }
  return null;
}

const parseIdleWait = (value: unknown): PeerAppUpdateIdleWait =>
  typeof value === 'string' && IDLE_WAITS.has(value) ? (value as PeerAppUpdateIdleWait) : 'unknown';

function parseIdleInstall(value: unknown): PeerAppUpdateIdleInstall | null {
  const root = record(value);
  const targetVersion = cleanVersion(root?.targetVersion);
  if (!root || !targetVersion) return null;
  const waitingFor = parseIdleWait(root.waitingFor);
  const requestedBy = typeof root.requestedBy === 'string'
    ? root.requestedBy.trim().slice(0, MAX_REQUESTER_NAME_LENGTH)
    : '';
  return { targetVersion, waitingFor, ...(requestedBy ? { requestedBy } : {}) };
}

export function parsePeerAppUpdateStatus(value: unknown): PeerAppUpdateStatus | null {
  const root = record(value);
  if (!root || typeof root.state !== 'string' || !STATES.has(root.state)) return null;
  if (typeof root.currentVersion !== 'string' || !root.currentVersion.trim()) return null;
  const targetVersion = cleanVersion(root.targetVersion) ?? undefined;
  const hasAutoUpdateWindow = Object.prototype.hasOwnProperty.call(root, 'autoUpdateWindow');
  const parsedWindow =
    root.autoUpdateWindow === null
      ? null
      : parseAutoUpdateWindow(root.autoUpdateWindow) ?? undefined;
  const runtimeKind =
    root.runtimeKind === 'desktop' || root.runtimeKind === 'host' ? root.runtimeKind : undefined;
  const idleInstall = parseIdleInstall(root.idleInstall);
  return {
    version: typeof root.version === 'number' ? root.version : PEER_APP_UPDATE_VERSION,
    state: root.state as PeerAppUpdateState,
    currentVersion: root.currentVersion.trim(),
    ...(targetVersion ? { targetVersion } : {}),
    ...(typeof root.busy === 'boolean' ? { busy: root.busy } : {}),
    ...(typeof root.activeTaskCount === 'number'
      && Number.isInteger(root.activeTaskCount)
      && root.activeTaskCount >= 0
      ? { activeTaskCount: root.activeTaskCount }
      : {}),
    ...(typeof root.hasNonResumableBackgroundWork === 'boolean'
      ? { hasNonResumableBackgroundWork: root.hasNonResumableBackgroundWork }
      : {}),
    ...(typeof root.platform === 'string' && root.platform.trim() ? { platform: root.platform.trim() } : {}),
    ...(typeof root.errorCode === 'string' && root.errorCode.trim() ? { errorCode: root.errorCode.trim() } : {}),
    ...(root.channelChecked === true ? { channelChecked: true } : {}),
    ...(typeof root.lastErrorCode === 'string' && root.lastErrorCode.trim() ? { lastErrorCode: root.lastErrorCode.trim() } : {}),
    ...(typeof root.autoRelaunchOnIdle === 'boolean' ? { autoRelaunchOnIdle: root.autoRelaunchOnIdle } : {}),
    ...(hasAutoUpdateWindow && parsedWindow !== undefined ? { autoUpdateWindow: parsedWindow } : {}),
    ...(typeof root.unattendedInstallSupported === 'boolean'
      ? { unattendedInstallSupported: root.unattendedInstallSupported }
      : {}),
    ...(typeof root.canManageAutoUpdate === 'boolean' ? { canManageAutoUpdate: root.canManageAutoUpdate } : {}),
    ...(typeof root.timeZone === 'string' && root.timeZone.trim() && root.timeZone.trim().length <= 128
      ? { timeZone: root.timeZone.trim() }
      : {}),
    ...(runtimeKind ? { runtimeKind } : {}),
    ...(root.installing === true ? { installing: true as const } : {}),
    ...(typeof root.idleInstallSupported === 'boolean' ? { idleInstallSupported: root.idleInstallSupported } : {}),
    ...(root.idleBlockedBy !== undefined
      ? { idleBlockedBy: root.idleBlockedBy === null ? null : parseIdleWait(root.idleBlockedBy) }
      : {}),
    ...(idleInstall ? { idleInstall } : {}),
    ...(root.idleInstallDeclined === true ? { idleInstallDeclined: true as const } : {}),
  };
}

export function parsePeerAppUpdateInstallAccepted(value: unknown): PeerAppUpdateInstallAccepted | null {
  const root = record(value);
  if (!root || root.accepted !== true) return null;
  if (root.state !== 'downloading' && root.state !== 'relaunching') return null;
  const targetVersion = cleanVersion(root.targetVersion);
  if (!targetVersion) return null;
  return {
    version: typeof root.version === 'number' ? root.version : PEER_APP_UPDATE_VERSION,
    accepted: true,
    state: root.state,
    targetVersion,
  };
}

export function peerAppUpdateErrorCode(message: unknown): PeerAppUpdateErrorCode | null {
  const match = typeof message === 'string' ? /\[(PEER_APP_UPDATE_[A-Z_]+)\]/.exec(message) : null;
  return (match?.[1] as PeerAppUpdateErrorCode | undefined) ?? null;
}
