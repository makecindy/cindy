/**
 * Remote peer app-update check & trigger (owner-approved 2026-11-26):
 * a computer on the same account asks another Cindy Desktop whether a newer
 * release is available on that device's own channel/platform, and—after the
 * user confirms in a secondary confirmation dialog—asks it to run its built-in
 * updater (`updateService.ts` check -> download -> relaunch).
 *
 * - `status` is read-only. Older Desktops do not list the channel ->
 *   CHANNEL_NOT_ALLOWED, so the requester simply hides the update icon instead
 *   of guessing from version numbers across potentially different channels.
 * - `install` validates `expectedVersion`, replies immediately before
 *   relaunching (so macOS exit does not swallow the RPC reply), and runs the
 *   target's existing built-in updater state machine.
 * - Raw `update-*` IPC channels remain permanently forbidden in allowlist.ts.
 * - Same-account Desktop only: shared-task guests and provider-share guests are
 *   refused by the target's dispatch. No new relay frame or capability bit is
 *   needed; official and self-hosted relays forward it as a normal invoke.
 */
export const PEER_APP_UPDATE_CHANNEL = 'device-link:peer-app-update:v1';
export const PEER_APP_UPDATE_VERSION = 1;
/** Reading manifest or validating/acknowledging an install request. */
export const PEER_APP_UPDATE_TIMEOUT_MS = 20_000;
export const DEFAULT_AUTO_UPDATE_WINDOW_DURATION_HOURS = 2;

export interface AutoUpdateWindow {
  /** Local start hour in 24-hour clock (`0..23`). */
  startHour: number;
  /** Window length in hours (`1..24`). Defaults to 2 hours (e.g. 03:00–05:00). */
  durationHours: number;
}

export type PeerAppUpdateRequest =
  | { action: 'status'; forceRefresh?: boolean }
  | { action: 'install'; expectedVersion: string }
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

export interface PeerAppUpdateStatus {
  version: number;
  state: PeerAppUpdateState;
  currentVersion: string;
  targetVersion?: string;
  /** True when restarting would interrupt running tasks or background work. */
  busy?: boolean;
  /** Number of currently running agent tasks (turns) on the target device. */
  activeTaskCount?: number;
  /** True when non-resumable background work (background Bash, generation, scheduler, subagents) is active. */
  hasNonResumableBackgroundWork?: boolean;
  /** Target OS platform (`darwin` / `win32` / `linux`) for confirmation hints. */
  platform?: string;
  /** Present when state === 'failed' or a recent remote install failed. */
  errorCode?: string;
  /** Failure code from a recent background remote install attempt on this version. */
  lastErrorCode?: string;
  /** Whether idle auto-relaunch is enabled on the target device. */
  autoRelaunchOnIdle?: boolean;
  /** Optional target-local update window; `null` means anytime while idle. */
  autoUpdateWindow?: AutoUpdateWindow | null;
  /** False when the target cannot install unattended (e.g. Linux system `.deb` or headless Host). */
  unattendedInstallSupported?: boolean;
  /** True when the target accepts remote `set-policy` updates. */
  canManageAutoUpdate?: boolean;
  /** Target IANA timezone name (e.g. `Asia/Shanghai`) for displaying the local window. */
  timeZone?: string;
  /** Target runtime kind (`desktop` vs headless `host`). */
  runtimeKind?: 'desktop' | 'host';
}

export interface PeerAppUpdateInstallAccepted {
  version: number;
  accepted: true;
  state: 'downloading' | 'relaunching';
  targetVersion: string;
}

/** Error codes carried in `[CODE]` of an IPC_ERROR message. */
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

/**
 * Returns whether `localHour` (0..23) falls inside `window`, including windows
 * that wrap past midnight (e.g. `23:00–01:00`). `null`/`undefined` means no restriction.
 */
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

/** Formats an update window as `HH:00–HH:00` in 24-hour clock. */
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
    return { action: 'install', expectedVersion };
  }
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

/** Reads `[PEER_APP_UPDATE_*]` out of an IPC error message; null for anything else. */
export function peerAppUpdateErrorCode(message: unknown): PeerAppUpdateErrorCode | null {
  const match = typeof message === 'string' ? /\[(PEER_APP_UPDATE_[A-Z_]+)\]/.exec(message) : null;
  return (match?.[1] as PeerAppUpdateErrorCode | undefined) ?? null;
}
