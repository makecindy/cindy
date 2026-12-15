import { mobileDebugEnabled, mobileDebugLog, type MobileDebugLevel, type MobileDebugScope } from '@/debug/mobileDebugLog';
import { isCindyApp, isMobilePlatform, type DeviceAccessState } from '@cindy/maker-shared/device-list';

export const HOME_FLAP_DIAGNOSTIC_WINDOW_MS = 30_000;
export const HOME_FLAP_DIAGNOSTIC_MAX_PER_WINDOW = 6;
const MAX_TRACKED_KEYS = 256;

export function shortDeviceId(deviceId: string | null | undefined): string {
  return typeof deviceId === 'string' && deviceId.length > 0 ? deviceId.slice(0, 8) : '-';
}

export interface DiagnosticAdmission {
  emit: boolean;
  suppressed: number;
}

export interface DiagnosticLimiter {
  admit(key: string, signature: string): DiagnosticAdmission;
  reset(): void;
}

interface LimiterEntry {
  signature: string | null;
  lastEmitAt: number;
  windowStart: number;
  emitted: number;
  suppressed: number;
}

export function createDiagnosticLimiter(options: {
  windowMs?: number;
  maxPerWindow?: number;
  maxKeys?: number;
  now?: () => number;
} = {}): DiagnosticLimiter {
  const windowMs = options.windowMs ?? HOME_FLAP_DIAGNOSTIC_WINDOW_MS;
  const maxPerWindow = options.maxPerWindow ?? HOME_FLAP_DIAGNOSTIC_MAX_PER_WINDOW;
  const maxKeys = options.maxKeys ?? MAX_TRACKED_KEYS;
  const now = options.now ?? Date.now;
  const entries = new Map<string, LimiterEntry>();
  return {
    admit(key, signature) {
      const at = now();
      let entry = entries.get(key);
      if (!entry) {
        if (entries.size >= maxKeys) {
          const oldest = entries.keys().next().value;
          if (oldest !== undefined) entries.delete(oldest);
        }
        entry = { signature: null, lastEmitAt: Number.NEGATIVE_INFINITY, windowStart: at, emitted: 0, suppressed: 0 };
        entries.set(key, entry);
      }
      if (at - entry.windowStart >= windowMs) {
        entry.windowStart = at;
        entry.emitted = 0;
      }
      if ((entry.signature === signature && at - entry.lastEmitAt < windowMs) || entry.emitted >= maxPerWindow) {
        entry.suppressed += 1;
        return { emit: false, suppressed: entry.suppressed };
      }
      const suppressed = entry.suppressed;
      entry.signature = signature;
      entry.lastEmitAt = at;
      entry.emitted += 1;
      entry.suppressed = 0;
      return { emit: true, suppressed };
    },
    reset() {
      entries.clear();
    },
  };
}

export type AvailabilitySource =
  | 'relay-push'
  | 'device-directory'
  | 'direct-path-closed'
  | 'link-offline-reply'
  | 'link-disabled-reply'
  | 'inbound-frame'
  | 'response-evidence'
  | 'link-closed-timeout'
  | 'relay-reconnect-reset'
  | 'shared-task-reset';

export interface AvailabilityChange {
  device: string;
  source: AvailabilitySource;
  available: boolean | null;
  retainedPeerSynthetic: boolean;
  at: number;
}

export type DeviceOpenBlocker =
  | 'none'
  | 'self'
  | 'revoked'
  | 'online=false'
  | 'remoteControlEnabled=false'
  | 'app'
  | 'platform=mobile'
  | 'state';

export interface DeviceOpenabilityInput {
  device: {
    online: boolean;
    remoteControlEnabled: boolean;
    isSelf?: boolean;
    app?: string | null;
    platform?: string | null;
  };
  state: DeviceAccessState;
  canOpen: boolean;
}

export function deviceOpenBlocker(row: DeviceOpenabilityInput): DeviceOpenBlocker {
  if (row.canOpen) return 'none';
  if (row.state === 'self' || row.device.isSelf) return 'self';
  if (row.state === 'access_revoked') return 'revoked';
  if (!row.device.online) return 'online=false';
  if (!row.device.remoteControlEnabled) return 'remoteControlEnabled=false';
  if (!isCindyApp(row.device.app)) return 'app';
  if (isMobilePlatform(row.device.platform)) return 'platform=mobile';
  return 'state';
}

export function describeDeviceOpenability(row: DeviceOpenabilityInput & { device: { deviceId: string } }): string {
  const blocker = deviceOpenBlocker(row);
  const app = blocker === 'app' ? `(${String(row.device.app).slice(0, 16)})` : '';
  return `${shortDeviceId(row.device.deviceId)} ${row.state} ${row.canOpen ? 'open' : 'closed'}`
    + (blocker === 'none' ? '' : ` by ${blocker}${app}`);
}

export type DirectoryMergeBranch = 'directory' | 'fresh-presence' | 'stale-link' | 'retained-direct';

export interface DirectoryMergeRow {
  deviceId: string;
  branch: DirectoryMergeBranch;
  directoryOnline: boolean;
  directoryRemoteControl: boolean;
  online: boolean;
  remoteControlEnabled: boolean;
}

function flag(value: boolean): string {
  return value ? '1' : '0';
}

export function describeDirectoryMergeRow(row: DirectoryMergeRow): string {
  const directory = `dir=${flag(row.directoryOnline)}${flag(row.directoryRemoteControl)}`;
  const merged = `${flag(row.online)}${flag(row.remoteControlEnabled)}`;
  return `${shortDeviceId(row.deviceId)} ${directory} ${row.branch}=${merged}`;
}

export interface HomeFlapDiagnostics {
  log(
    key: string,
    signature: string,
    level: MobileDebugLevel,
    scope: MobileDebugScope,
    message: string,
    build: () => Record<string, unknown>,
  ): void;
  noteAvailability(deviceId: string, source: AvailabilitySource, available: boolean | null, retainedPeerSynthetic?: boolean): void;
  lastAvailability(deviceId: string): AvailabilityChange | null;
  latestAvailability(): AvailabilityChange | null;
  now(): number;
  reset(): void;
}

export function createHomeFlapDiagnostics(options: {
  enabled?: () => boolean;
  write?: (level: MobileDebugLevel, scope: MobileDebugScope, message: string, payload: Record<string, unknown>) => void;
  now?: () => number;
  limiter?: DiagnosticLimiter;
} = {}): HomeFlapDiagnostics {
  const enabled = options.enabled ?? (() => mobileDebugEnabled());
  const write = options.write ?? ((level, scope, message, payload) => mobileDebugLog(level, scope, message, payload));
  const now = options.now ?? Date.now;
  const limiter = options.limiter ?? createDiagnosticLimiter({ now });
  const byDevice = new Map<string, AvailabilityChange>();
  let latest: AvailabilityChange | null = null;
  return {
    log(key, signature, level, scope, message, build) {
      if (!enabled()) return;
      const admission = limiter.admit(key, signature);
      if (!admission.emit) return;
      const payload = build();
      write(level, scope, message, admission.suppressed > 0 ? { ...payload, suppressed: admission.suppressed } : payload);
    },
    noteAvailability(deviceId, source, available, retainedPeerSynthetic = false) {
      if (!enabled()) return;
      const device = shortDeviceId(deviceId);
      const change: AvailabilityChange = { device, source, available, retainedPeerSynthetic, at: now() };
      byDevice.delete(device);
      if (byDevice.size >= MAX_TRACKED_KEYS) {
        const oldest = byDevice.keys().next().value;
        if (oldest !== undefined) byDevice.delete(oldest);
      }
      byDevice.set(device, change);
      latest = change;
    },
    lastAvailability(deviceId) {
      return byDevice.get(shortDeviceId(deviceId)) ?? null;
    },
    latestAvailability() {
      return latest;
    },
    now,
    reset() {
      limiter.reset();
      byDevice.clear();
      latest = null;
    },
  };
}

export function describeAvailabilityChange(change: AvailabilityChange | null, now: number): Record<string, unknown> | null {
  if (!change) return null;
  return {
    d: change.device,
    source: change.source,
    available: change.available,
    ...(change.retainedPeerSynthetic ? { retainedPeerSynthetic: true } : {}),
    agoMs: Math.max(0, now - change.at),
  };
}

export const homeFlapDiagnostics = createHomeFlapDiagnostics();
