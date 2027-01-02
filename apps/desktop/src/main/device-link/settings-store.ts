import { peekCommittedAppSession, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { advanceMemberEpochs, captureMemberPolicy, MemberPolicyUnavailable, MemberPolicyPending, MemberPolicyPublishedError } from './memberWriteFence.js';
import type { withAvailabilityPolicyMutation } from './providerShareAvailabilityPolicy.js';

import type { app } from 'electron';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { createLogger } from '../logger';
import { isPreservingUnreadableSettingsFilesByDefault } from '../maker-host/override-settings-file.js';

import { inspectSettingsFile, isSettingBoolean, isSettingStringList, isSettingsObject, validateOptionalSettingsFields } from '../maker-host/settings-inspection.js';
import { controlFileVersion, observeControlCommits } from './controlCommitCore.js';
import { DEVICE_LINK_SETTINGS_FILE } from './newProfileDefaults.js';

export class DeviceLinkSettingsWriteLockError extends Error {
  readonly code = 'SETTINGS_WRITE_LOCK_UNAVAILABLE';
  constructor(key: string) {
    super(`device-link settings write lock unavailable (key=${key})`);
    this.name = 'DeviceLinkSettingsWriteLockError';
  }
}

export interface DeviceLinkSettings {
  memberEpochs?: Record<string, number>;
  agentNetEnabled?: boolean;
  agentNetOnlyEncrypted?: boolean;
  agentNetChangedBy?: { deviceId: string; deviceName: string; at: number; enabled: boolean } | null;
  agentNetPendingSwitch?: { switchId: string; controllerId: string; previous: boolean; deadlineAt: number; pid: number; restoring?: boolean } | null;
  agentNetRemoved?: boolean;
  remoteDesktopEnabled: boolean;
  remoteTerminalEnabled?: boolean;
  remoteControlEnabled: boolean;
  remoteControlAccounts?: {
    legacyDefault: boolean;
    active?: string;
    choices: Record<string, boolean>;
  };
  keepAwake: boolean;
  keepAwakeOnBattery?: boolean;
  remotePowerControlEnabled?: boolean;
  wolTrustedProxyDeviceIdsByAccount?: Record<string, string[]>;
  revokedControllers: string[];
  disabledControlDeviceIds: string[];
  lastKnownDeviceNames: Record<string, string>;
  peerPathPreferences?: Record<string, 'direct' | 'relay'>;
  sshAccessEnabled?: boolean;
  sharedTaskGuestDelegation?: boolean;
  remoteControlRevocationVersion?: number;
  controllerRevocationSeq?: number;
  controllerRevocationFloor?: number;
  controllerRevocationVersions?: Record<string, number>;
}

const DEFAULT_MAX_CONTROLLER_REVOCATION_VERSIONS = 4096;

export function effectiveControllerRevocationVersion(
  settings: Pick<DeviceLinkSettings, 'controllerRevocationVersions' | 'controllerRevocationFloor'>,
  deviceId: string,
): number {
  if (!deviceId) return 0;
  return settings.controllerRevocationVersions?.[deviceId] ?? settings.controllerRevocationFloor ?? 0;
}

export function getRemoteControlAccountForSession(): string | null | false {
  if (isAppSessionBoundaryPending()) return false;
  const session = peekCommittedAppSession();
  return session?.mode === 'cloud' ? session.dataOwnerId ?? false : null;
}

const MAX_REMOTE_CONTROL_ACCOUNTS = 64;
const accountHashPattern = /^[a-f0-9]{24}$/;

function normalizeRemoteControlAccounts(raw: unknown): DeviceLinkSettings['remoteControlAccounts'] {
  if (!isSettingsObject(raw) || typeof raw.legacyDefault !== 'boolean' || !isSettingsObject(raw.choices)) return;
  if (raw.active !== undefined && (typeof raw.active !== 'string' || !accountHashPattern.test(raw.active))) return;
  const choices: Array<[string, boolean]> = [];
  for (const [key, value] of Object.entries(raw.choices)) {
    if (!accountHashPattern.test(key) || typeof value !== 'boolean') return;
    if (choices.length === MAX_REMOTE_CONTROL_ACCOUNTS) return;
    choices.push([key, value]);
  }
  return { legacyDefault: raw.legacyDefault, active: raw.active, choices: Object.fromEntries(choices) };
}

function hashRemoteControlAccount(scope: string | null | false) {
  return typeof scope === 'string' ? createHash('sha256').update(scope).digest('hex').slice(0, 24) : scope;
}

export function isPublishedRemoteControlEnabled(settings: Record<string, unknown>, scope: string | null | false): boolean {
  return settings.remoteControlEnabled === true &&
    allowsRemoteControlAccount(normalizeRemoteControlAccounts(settings.remoteControlAccounts), hashRemoteControlAccount(scope));
}

function allowsRemoteControlAccount(
  accounts: DeviceLinkSettings['remoteControlAccounts'],
  account: string | null | false,
): boolean {
  if (account === null) return true;
  return account !== false && accounts?.active === account && (accounts.choices[account] ?? accounts.legacyDefault);
}

export interface DeviceLinkSettingsStorePorts {
getUserDataDir: () => string;
getRemoteControlAccount?: () => string | null | false;
withAvailabilityPolicyMutation: typeof withAvailabilityPolicyMutation;
preserveUnreadable: boolean;
maxControllerRevocationVersions?: number;
}
const desktopStores = new WeakMap<ReturnType<typeof createDeviceLinkSettingsStore>, () => string>();

export function createDesktopDeviceLinkSettingsStore(ports: DeviceLinkSettingsStorePorts) {
  const store = createDeviceLinkSettingsStore(ports);
  desktopStores.set(store, ports.getUserDataDir);
  return store;
}

const observers = new WeakMap<() => unknown, ReturnType<typeof observeControlCommits>>();
const settingsLocks = new WeakMap<() => unknown, <T>(work: (file: string) => T) => Promise<T>>();

export function observeDesktopControlSettings(store: ReturnType<typeof createDeviceLinkSettingsStore>, profile: string) {
  const readProfile = desktopStores.get(store);
  if (!readProfile || readProfile() !== profile) throw new Error('No Desktop settings source for profile');
  const inspect = store.inspectDeviceLinkSettings;
  if (observers.has(inspect)) throw new Error('Settings observer already attached');
  const observer = observeControlCommits(profile);
  observers.set(inspect, observer);
  return Object.freeze({
    committed() {
      try {
        if (readProfile() === profile) {
          const evidence = observer.evidence();
          if (evidence) return { origin: 'desktop' as const, evidence };
          return;
        }
      } catch {}
      observer.retire();
    },
    latest() {
      try {
        if (readProfile() === profile) return observer.latest();
      } catch {}
      observer.retire();
    },
    subscribe: observer.subscribe,
    async attest() {
      const locked = settingsLocks.get(inspect);
      if (!locked) return;
      return locked(file => {
        if (readProfile() !== profile || observers.get(inspect) !== observer || file !== path.join(profile, DEVICE_LINK_SETTINGS_FILE)) return;
        const attested = observer.attest();
        if (!attested) return;
        const inspected = inspect();
        if (inspected.status !== 'ready' || Object.values(inspected.sources).every(source => source === 'default') ||
            controlFileVersion(file) !== attested.version || observers.get(inspect) !== observer) return;
        return attested;
      });
    },
    dispose() {
      observer.retire();
      if (observers.get(inspect) === observer) observers.delete(inspect);
    },
  });
}

export function createDeviceLinkSettingsStore(ports: DeviceLinkSettingsStorePorts) {
const { getUserDataDir, withAvailabilityPolicyMutation, preserveUnreadable } = ports;
const maxControllerRevocationVersions =
  typeof ports.maxControllerRevocationVersions === 'number' &&
  Number.isSafeInteger(ports.maxControllerRevocationVersions) &&
  ports.maxControllerRevocationVersions >= 1
    ? ports.maxControllerRevocationVersions
    : DEFAULT_MAX_CONTROLLER_REVOCATION_VERSIONS;


const log = createLogger('device-link-settings');

function inspectDeviceLinkSettings(accountScope?: string | null | false) {
  const account = accountScope === undefined ? remoteControlAccount() : hashRemoteControlAccount(accountScope);
  const inspected = inspectSettingsFile({
    filePath: settingsFilePath, defaults: { ...DEFAULTS, keepAwakeOnBattery: undefined },
    normalize, savedSource: 'unknown',
    validate: (raw) => validateOptionalSettingsFields(raw, {
      remoteDesktopEnabled: isSettingBoolean, remoteTerminalEnabled: isSettingBoolean, remoteControlEnabled: isSettingBoolean, keepAwake: isSettingBoolean,
      keepAwakeOnBattery: isSettingBoolean,
      remotePowerControlEnabled: isSettingBoolean,
      remoteControlAccounts: value => normalizeRemoteControlAccounts(value) !== undefined,
      wolTrustedProxyDeviceIdsByAccount: (value) =>
        isSettingsObject(value) && Object.values(value).every((list) => isSettingStringList(list)),
      sshAccessEnabled: isSettingBoolean,
      sharedTaskGuestDelegation: isSettingBoolean,
      revokedControllers: isSettingStringList, disabledControlDeviceIds: isSettingStringList,
      lastKnownDeviceNames: (value) => isSettingsObject(value) && Object.values(value).every((name) => typeof name === 'string'),
      remoteControlRevocationVersion: (value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0,
      controllerRevocationSeq: (value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0,
      controllerRevocationFloor: (value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0,
      controllerRevocationVersions: (value) =>
        isSettingsObject(value) &&
        Object.values(value).every((v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0),
    }),
  });
  if (inspected.status !== 'ready') return inspected;
  if (accountScope === undefined && remoteControlAccount() !== account) return { status: 'unavailable' as const };
  const value = projectRemoteControlAccount(inspected.value, account);
  if (value.keepAwakeOnBattery !== undefined) return { ...inspected, value };
  return {
    ...inspected,
    value: { ...value, keepAwakeOnBattery: value.keepAwake },
    sources: { ...inspected.sources, keepAwakeOnBattery: inspected.sources.keepAwake },
  };
}

const DEFAULTS: DeviceLinkSettings = {
  agentNetEnabled: true,
  agentNetOnlyEncrypted: false,
  remoteDesktopEnabled: false,
  remoteTerminalEnabled: false,
  remoteControlEnabled: false,
  keepAwake: false,
  revokedControllers: [],
  disabledControlDeviceIds: [],
  lastKnownDeviceNames: {},
};

function settingsFilePath(): string {
  return path.join(getUserDataDir(), DEVICE_LINK_SETTINGS_FILE);
}

function assertSettingsTarget(file: string): void {
  if (settingsFilePath() !== file) {
    throw new Error('device-link settings target path changed before publish');
  }
}

function normalize(raw: unknown): DeviceLinkSettings {
  if (!raw || typeof raw !== 'object') return { ...DEFAULTS };
  const r = raw as Record<string, unknown>;
  const {
    seq: controllerRevocationSeq,
    floor: controllerRevocationFloor,
    versions: controllerRevocationVersions,
  } = normalizeControllerRevocationState(
    r.controllerRevocationSeq,
    r.controllerRevocationFloor,
    r.controllerRevocationVersions,
  );
  return {
    ...(isSettingsObject(r.memberEpochs) ? { memberEpochs: Object.fromEntries(Object.entries(r.memberEpochs)
      .filter((entry): entry is [string, number] => Number.isSafeInteger(entry[1]) && Number(entry[1]) >= 0)) } : {}),
    agentNetEnabled: r.agentNetEnabled !== false,
    agentNetOnlyEncrypted: r.agentNetOnlyEncrypted === true,
    ...optional('agentNetChangedBy', normalizeAgentNetChange(r.agentNetChangedBy)),
    ...optional('agentNetPendingSwitch', normalizeAgentNetPendingSwitch(r.agentNetPendingSwitch)),
    ...(r.agentNetRemoved === true ? { agentNetRemoved: true } : {}),
    remoteDesktopEnabled: r.remoteDesktopEnabled === true,
    remoteTerminalEnabled: r.remoteTerminalEnabled === true,
    remoteControlEnabled: r.remoteControlEnabled === true,
    ...optional('remoteControlAccounts', normalizeRemoteControlAccounts(r.remoteControlAccounts)),
    keepAwake: r.keepAwake === true,
    ...(typeof r.keepAwakeOnBattery === 'boolean' ? { keepAwakeOnBattery: r.keepAwakeOnBattery } : {}),
    ...(r.remotePowerControlEnabled === true ? { remotePowerControlEnabled: true } : {}),
    ...optional('wolTrustedProxyDeviceIdsByAccount', normalizeAccountScopedDeviceIdLists(r.wolTrustedProxyDeviceIdsByAccount)),
    revokedControllers: Array.isArray(r.revokedControllers)
      ? r.revokedControllers.filter((x): x is string => typeof x === 'string')
      : [],
    disabledControlDeviceIds: normalizeStringList(r.disabledControlDeviceIds),
    lastKnownDeviceNames: normalizeDeviceNameMap(r.lastKnownDeviceNames),
    ...optional('peerPathPreferences', normalizePeerPathPreferences(r.peerPathPreferences)),
    ...(typeof r.sshAccessEnabled === 'boolean' ? { sshAccessEnabled: r.sshAccessEnabled } : {}),
    ...(r.sharedTaskGuestDelegation === true ? { sharedTaskGuestDelegation: true } : {}),
    ...optional('remoteControlRevocationVersion', normalizeRevocationVersion(r.remoteControlRevocationVersion)),
    ...optional('controllerRevocationSeq', controllerRevocationSeq),
    ...optional('controllerRevocationFloor', controllerRevocationFloor),
    ...optional('controllerRevocationVersions', controllerRevocationVersions),
  };
}

function optional<
  K extends
    | 'agentNetChangedBy'
    | 'agentNetPendingSwitch'
    | 'peerPathPreferences'
    | 'wolTrustedProxyDeviceIdsByAccount'
    | 'remoteControlAccounts'
    | 'remoteControlRevocationVersion'
    | 'controllerRevocationSeq'
    | 'controllerRevocationFloor'
    | 'controllerRevocationVersions',
>(key: K, value: DeviceLinkSettings[K]): Partial<Pick<DeviceLinkSettings, K>> {
  return value ? { [key]: value } as Partial<Pick<DeviceLinkSettings, K>> : {};
}

function remoteControlAccount() {
  return hashRemoteControlAccount(ports.getRemoteControlAccount?.() ?? null);
}

function normalizeAccountScopedDeviceIdLists(raw: unknown): Record<string, string[]> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string[]> = {};
  let count = 0;
  for (const [accountHash, list] of Object.entries(raw as Record<string, unknown>)) {
    const key = accountHash.trim();
    if (!key) continue;
    const normalized = normalizeStringList(list);
    if (normalized.length === 0) continue;
    out[key] = normalized;
    count += 1;
    if (count >= 64) break;
  }
  return count > 0 ? out : undefined;
}

function normalizeRevocationVersion(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw <= 0) return undefined;
  return raw;
}

function normalizeControllerRevocationState(
  rawSeq: unknown,
  rawFloor: unknown,
  rawVersions: unknown,
): {
  seq: number | undefined;
  floor: number | undefined;
  versions: Record<string, number> | undefined;
} {
  let floor = normalizeRevocationVersion(rawFloor) ?? 0;
  const entries: Array<[string, number]> = [];
  if (rawVersions && typeof rawVersions === 'object' && !Array.isArray(rawVersions)) {
    for (const [deviceId, version] of Object.entries(rawVersions as Record<string, unknown>)) {
      if (!deviceId || typeof version !== 'number' || !Number.isSafeInteger(version) || version <= 0) continue;
      entries.push([deviceId, version]);
    }
  }
  entries.sort((a, b) => a[1] - b[1]);
  while (entries.length > maxControllerRevocationVersions) {
    const [, evictedVersion] = entries.shift()!;
    if (evictedVersion > floor) floor = evictedVersion;
  }
  let maxVersion = floor;
  const out = new Map<string, number>();
  for (const [deviceId, version] of entries) {
    if (version > maxVersion) maxVersion = version;
    out.set(deviceId, version);
  }
  const seq = Math.max(normalizeRevocationVersion(rawSeq) ?? 0, maxVersion);
  return {
    seq: seq > 0 ? seq : undefined,
    floor: floor > 0 ? floor : undefined,
    versions: out.size > 0 ? Object.fromEntries(out) : undefined,
  };
}

function normalizePeerPathPreferences(raw: unknown): Record<string, 'direct' | 'relay'> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, 'direct' | 'relay'> = {};
  let count = 0;
  for (const [deviceId, pref] of Object.entries(raw as Record<string, unknown>)) {
    const trimmed = deviceId.trim();
    if (!trimmed || (pref !== 'direct' && pref !== 'relay')) continue;
    out[trimmed] = pref;
    count += 1;
  }
  return count > 0 ? out : undefined;
}

function normalizeAgentNetChange(raw: unknown): DeviceLinkSettings['agentNetChangedBy'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.deviceId !== 'string' || typeof r.deviceName !== 'string' || typeof r.at !== 'number' || typeof r.enabled !== 'boolean') return null;
  return { deviceId: r.deviceId, deviceName: r.deviceName.slice(0, 120), at: r.at, enabled: r.enabled };
}

function normalizeAgentNetPendingSwitch(raw: unknown): DeviceLinkSettings['agentNetPendingSwitch'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.switchId !== 'string' || typeof r.controllerId !== 'string' || typeof r.previous !== 'boolean'
    || typeof r.deadlineAt !== 'number' || typeof r.pid !== 'number') return null;
  return { switchId: r.switchId, controllerId: r.controllerId, previous: r.previous, deadlineAt: r.deadlineAt, pid: r.pid,
    ...(r.restoring === true ? { restoring: true } : {}) };
}

function normalizeStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function normalizeDeviceNameMap(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [deviceId, name] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof name !== 'string') continue;
    const normalizedName = normalizeCachedDeviceName(name);
    if (!deviceId.trim() || !normalizedName) continue;
    out[deviceId] = normalizedName;
  }
  return out;
}

let cached: DeviceLinkSettings | null = null;
let cachedIdentity: string | null = null;
let cachedPath: string | null = null;
let lastCheckedAt = -Infinity;
let cachedUnreadable = false;
const READ_RETRY_DELAY_MS = 1_000;
let retryReadAt = 0;

function statFileIdentity(file: string): string | null {
  try {
    const stat = fs.statSync(file);
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

let publishedFloor: { file: string; epochs: Record<string, number> } | undefined;
function projectRemoteControlAccount(current: DeviceLinkSettings, account: string | null | false): DeviceLinkSettings {
  if (!current.remoteControlEnabled || allowsRemoteControlAccount(current.remoteControlAccounts, account)) return current;
  return { ...current, remoteControlEnabled: false };
}

let lastReadAccount: string | null | false | undefined;
let remoteDesktopStopGuard: (() => boolean) | null = null;
function setRemoteDesktopStopGuard(guard: (() => boolean) | null): void {
  remoteDesktopStopGuard = guard;
}
function readDeviceLinkSettings(forceRead: boolean | 'published' = false, maxAgeMs = 0): DeviceLinkSettings {
  const account = remoteControlAccount();
  const accountChanged = lastReadAccount !== account;
  lastReadAccount = account;
  const projected = projectRemoteControlAccount(readStoredSettings(forceRead || accountChanged, maxAgeMs), account);
  if (projected.remoteDesktopEnabled && remoteDesktopStopGuard?.()) {
    return { ...projected, remoteDesktopEnabled: false };
  }
  return projected;
}

function readStoredSettings(forceRead: boolean | 'published' = false, maxAgeMs = 0): DeviceLinkSettings {
  const file = settingsFilePath();
  if (cachedPath !== file) {
    cached = null;
    cachedIdentity = null;
    cachedUnreadable = false;
    retryReadAt = 0;
    cachedPath = file;
  }
  if (!forceRead && retryReadAt !== 0 && performance.now() < retryReadAt) return { ...DEFAULTS };
  const at = performance.now();
  if (!forceRead && cached && cachedPath === file && Number.isFinite(maxAgeMs)
    && at >= lastCheckedAt && at - lastCheckedAt < maxAgeMs) return cached;
  lastCheckedAt = at;
  let identity: string | null;
  let contents: string | undefined;
  try {
    identity = statFileIdentity(file);
    if (!forceRead && cached && identity === cachedIdentity) return cached;
    if (!identity && forceRead === 'published') throw new MemberPolicyUnavailable('Member policy missing');
    if (identity !== null) contents = fs.readFileSync(file, 'utf-8');
  } catch (error) {
    if (forceRead === 'published') throw new MemberPolicyUnavailable('Member policy read failed', { cause: error });
    const now = performance.now();
    if (now >= retryReadAt) {
      log.warn('device-link-settings.json read failed → falling back to defaults', {
        error: error instanceof Error ? error.message : String(error),
        path: file,
      });
      retryReadAt = now + READ_RETRY_DELAY_MS;
    }
    cached = null;
    cachedUnreadable = true;
    return { ...DEFAULTS };
  }
  retryReadAt = 0;
  try {
    if (contents !== undefined) {
      const raw: unknown = JSON.parse(contents);
      if (forceRead === 'published') {
        if (!isSettingsObject(raw)) throw new Error('Invalid member policy');
        validateOptionalSettingsFields(raw, { remoteControlEnabled: isSettingBoolean, revokedControllers: isSettingStringList });
        if ('memberEpochs' in raw && (!isSettingsObject(raw.memberEpochs) || !isSettingBoolean(raw.remoteControlEnabled)
          || !isSettingStringList(raw.revokedControllers) || !Object.values(raw.memberEpochs).every(n => Number.isSafeInteger(n) && Number(n) >= 0)))
          throw new Error('Invalid published member policy');
      }
      if (isSettingsObject(raw) && raw.remoteControlAccounts !== undefined && !normalizeRemoteControlAccounts(raw.remoteControlAccounts)) {
        cachedUnreadable = true;
        cached = { ...DEFAULTS };
        cachedIdentity = identity;
        if (forceRead === 'published') throw new Error('Invalid remote control account settings');
        return cached;
      }
      const value = normalize(raw);
      if (forceRead === 'published' && publishedFloor?.file === file && Object.entries(publishedFloor.epochs)
        .some(([scope, epoch]) => (value.memberEpochs?.[scope] ?? 0) < epoch)) throw new Error('Stale member policy');
      cached = value;
      cachedIdentity = identity;
      cachedUnreadable = false;
      return cached;
    }
  } catch (err) {
    if (forceRead === 'published') throw new MemberPolicyUnavailable('Member policy unverified', { cause: err });
    log.warn('device-link-settings.json read failed → falling back to defaults', {
      error: err instanceof Error ? err.message : String(err),
      path: file,
    });
    if (preserveUnreadable || isPreservingUnreadableSettingsFilesByDefault()) {
      cached = { ...DEFAULTS };
      cachedIdentity = identity;
      cachedUnreadable = true;
      return cached;
    }
    try { fs.unlinkSync(file); } catch { }
  }
  cached = { ...DEFAULTS };
  cachedIdentity = null;
  cachedUnreadable = false;
  return cached;
}

const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 12_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref?.());
}

async function acquireWriteLock(file: string): Promise<(() => void) | null> {
  const lock = `${file}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    if (Date.now() >= deadline) return null;
    try {
      const fd = fs.openSync(lock, 'wx');
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return () => {
        try {
          fs.unlinkSync(lock);
        } catch {
        }
      };
    } catch {
    }
    try {
      const st = fs.statSync(lock);
      if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
        try {
          fs.unlinkSync(lock);
        } catch {
        }
        continue;
      }
    } catch {
    }
    await sleep(25);
  }
}

let writeChain: Promise<unknown> = Promise.resolve();
const settingsChangeListeners = new Set<(key: keyof DeviceLinkSettings) => void>();
function onDeviceLinkSettingChanged(listener: (key: keyof DeviceLinkSettings) => void): () => void {
  settingsChangeListeners.add(listener);
  return () => { settingsChangeListeners.delete(listener); };
}

function prepareSettingsWrite<K extends keyof DeviceLinkSettings>(
  file: string,
  key: K,
  updater: (current: DeviceLinkSettings[K]) => DeviceLinkSettings[K],
  peer?: string,
  publish?: (file: string, serialized: string) => void,
  preserveBattery?: boolean,
  account?: string | null,
  activating = false,
): () => DeviceLinkSettings[K] {
  assertSettingsTarget(file);
  const current = readStoredSettings(true);
  if (cachedUnreadable) throw new Error('device-link settings file is unreadable; refusing to overwrite it');
  if (activating && current.remoteControlAccounts?.active === account) return () => current[key];
  const observer = observers.get(inspectDeviceLinkSettings);
  if (publish) observer?.retire();
  const pending = observer?.prepare(file, current);
  const accounts = current.remoteControlAccounts;
  const legacyDefault = accounts?.legacyDefault ?? current.remoteControlEnabled;
  const accountValue = account ? accounts?.choices[account] ?? legacyDefault : current.remoteControlEnabled;
  const nextValue = activating ? accountValue as DeviceLinkSettings[K] : updater(
    key === 'remoteControlEnabled' ? accountValue as DeviceLinkSettings[K] : current[key],
  );
  const next: DeviceLinkSettings = { ...current, [key]: nextValue };
  if (key === 'keepAwake' && preserveBattery) next.keepAwakeOnBattery ??= current.keepAwake;
  if (key === 'remoteControlEnabled') {
    if (account) {
      const choices = new Map(Object.entries(accounts?.choices ?? {}));
      if (!activating) {
        choices.delete(account);
        if (nextValue !== legacyDefault) choices.set(account, nextValue === true);
        if (choices.size > MAX_REMOTE_CONTROL_ACCOUNTS) {
          throw new Error('Remote control account settings limit reached');
        }
      }
      next.remoteControlAccounts = { legacyDefault, active: account, choices: Object.fromEntries(choices) };
    } else if (accounts) {
      next.remoteControlAccounts = { ...accounts, active: undefined };
    }
    if (current.remoteControlEnabled && nextValue === false) {
      next.remoteControlRevocationVersion = (current.remoteControlRevocationVersion ?? 0) + 1;
    }
  } else if (key === 'revokedControllers') {
    const prevRevoked = new Set(current.revokedControllers);
    const nextRevoked = Array.isArray(nextValue)
      ? nextValue.filter((x): x is string => typeof x === 'string')
      : [];
    const added = [...new Set(nextRevoked)].filter((id) => id && !prevRevoked.has(id));
    if (added.length > 0) {
      const sortedExisting = Object.entries(current.controllerRevocationVersions ?? {}).sort(
        (a, b) => a[1] - b[1],
      );
      const versions = new Map<string, number>(sortedExisting);
      let floor = current.controllerRevocationFloor ?? 0;
      let seq = Math.max(current.controllerRevocationSeq ?? 0, floor);
      for (const v of versions.values()) {
        if (v > seq) seq = v;
      }
      for (const deviceId of added) {
        seq += 1;
        versions.delete(deviceId);
        while (versions.size >= maxControllerRevocationVersions) {
          const [evictedId, evictedVersion] = versions.entries().next().value!;
          versions.delete(evictedId);
          if (evictedVersion > floor) floor = evictedVersion;
        }
        versions.set(deviceId, seq);
      }
      next.controllerRevocationSeq = seq;
      if (floor > 0) next.controllerRevocationFloor = floor;
      if (versions.size > 0) {
        next.controllerRevocationVersions = Object.fromEntries(versions);
      }
    }
  }
  if (key === 'revokedControllers' || (key === 'remoteControlEnabled' && (!activating || current.remoteControlEnabled !== nextValue))) {
    advanceMemberEpochs(current, next, key, peer);
  }
  return () => {
    const serialized = JSON.stringify(next, null, 2);
    assertSettingsTarget(file);
    if (account !== undefined && remoteControlAccount() !== account) {
      throw new Error('Remote control settings account changed');
    }
    if (publish) publish(file, serialized);
    else {
      const tmp = `${file}.${process.pid}.locked.tmp`;
      try {
        fs.writeFileSync(tmp, serialized, 'utf-8');
        assertSettingsTarget(file);
        const committed = pending?.(tmp, next, serialized);
        fs.renameSync(tmp, file);
        committed?.();
      } catch (error) {
        try {
          fs.unlinkSync(tmp);
        } catch {
        }
        throw error;
      }
    }
    cached = null;
    cachedIdentity = null;
    if (next.memberEpochs) publishedFloor = { file, epochs: next.memberEpochs };
    return nextValue;
  };
}

function updateDeviceLinkSetting<K extends keyof DeviceLinkSettings>(
  key: K,
  updater: (current: DeviceLinkSettings[K]) => DeviceLinkSettings[K],
  peer?: string,
  publish?: (file: string, serialized: string) => void,
  preserveBattery?: boolean,
): Promise<DeviceLinkSettings[K]> {
  return queueSettingsWrite(key, updater, peer, publish, preserveBattery);
}

async function activateRemoteControlAccount(assertWritable = () => {}): Promise<void> {
  const account = remoteControlAccount();
  if (!account || readStoredSettings().remoteControlAccounts?.active === account) return;
  await queueSettingsWrite('remoteControlEnabled', current => current, undefined, undefined, undefined, assertWritable);
}

function queueSettingsWrite<K extends keyof DeviceLinkSettings>(
  key: K,
  updater: (current: DeviceLinkSettings[K]) => DeviceLinkSettings[K],
  peer?: string,
  publish?: (file: string, serialized: string) => void,
  preserveBattery?: boolean,
  activate?: () => void,
): Promise<DeviceLinkSettings[K]> {
  const account = key === 'remoteControlEnabled' ? remoteControlAccount() : undefined;
  const target = account !== undefined ? settingsFilePath() : undefined;
  const queuedObserver = observers.get(inspectDeviceLinkSettings);
  const policy = captureMemberPolicy(key, readDeviceLinkSettings);
  const owner = policy && getCurrentDbClientSnapshot();
  let publishedEpochs: Record<string, number> = {};
  const write = async () => {
    const file = settingsFilePath();
    const unlock = await acquireWriteLock(file);
    if (!unlock) {
      log.error('device-link settings write lock unavailable, refusing unlocked write', { key });
      throw new DeviceLinkSettingsWriteLockError(String(key));
    }
    let written: DeviceLinkSettings[K];
    try {
      if (policy && owner !== getCurrentDbClientSnapshot()) throw new Error('Member settings account changed');
      if (account !== undefined && (account === false || account !== remoteControlAccount() || target !== file)) {
        throw new Error('Remote control settings account changed');
      }
      activate?.();
      const observer = observers.get(inspectDeviceLinkSettings);
      if (queuedObserver !== observer) observer?.retire();
      written = prepareSettingsWrite(file, key, updater, peer, publish, preserveBattery, account, !!activate)();
      if (policy) publishedEpochs = publishedFloor?.file === file ? publishedFloor.epochs : {};
    } finally {
      unlock();
    }
    log.info('device-link setting written', { key, value: written });
    for (const listener of settingsChangeListeners) {
      try { listener(key); }
      catch (error) { log.warn('device-link setting listener failed', { error: String(error) }); }
    }
    return written;
  };
  const task = writeChain.then(() => !activate &&
    ['remoteControlEnabled', 'disabledControlDeviceIds', 'revokedControllers', 'wolTrustedProxyDeviceIdsByAccount'].includes(key)
      ? withAvailabilityPolicyMutation(undefined, write) : write());
  writeChain = task.catch(() => undefined);
  return policy ? task.then(async value => {
    try { await policy(publishedEpochs); } catch (cause) {
      if (cause instanceof MemberPolicyPending) throw cause;
      throw new MemberPolicyPublishedError('[MEMBER_POLICY_PUBLISHED] Device settings saved; database alignment failed', { cause });
    }
    return value;
  }) : task;
}

function withSettingsWriteLock<T>(work: (file: string) => T): Promise<T> {
  const task = writeChain.then(async () => {
    const file = settingsFilePath();
    const unlock = await acquireWriteLock(file);
    if (!unlock) throw new Error('device-link settings write lock unavailable');
    try { return work(file); } finally { unlock(); }
  });
  writeChain = task.catch(() => undefined);
  return task;
}
settingsLocks.set(inspectDeviceLinkSettings, withSettingsWriteLock);

function writeDeviceLinkSetting<K extends keyof DeviceLinkSettings>(
  key: K,
  value: DeviceLinkSettings[K],
  { preserveBattery = false }: { preserveBattery?: boolean } = {},
): Promise<void> {
  return updateDeviceLinkSetting(key, () => value, undefined, undefined, preserveBattery).then(() => undefined);
}

function readLastKnownDeviceNames(): Record<string, string> {
  const names = { ...readDeviceLinkSettings().lastKnownDeviceNames };
  for (const [deviceId, pending] of pendingLastKnownDeviceNameByDevice) {
    if (pending.name === null) delete names[deviceId];
    else names[deviceId] = pending.name;
  }
  return names;
}

function writeLastKnownDeviceNames(names: Record<string, string>): Promise<void> {
  return writeDeviceLinkSetting('lastKnownDeviceNames', { ...names });
}

const lastKnownDeviceNameMutationByDevice = new Map<string, Promise<unknown>>();
const pendingLastKnownDeviceNameByDevice = new Map<
  string,
  { name: string | null }
>();

function enqueueLastKnownDeviceNameMutation<T>(
  deviceId: string,
  pendingName: string | null,
  mutation: () => Promise<T>,
): Promise<T> {
  const pending = { name: pendingName };
  pendingLastKnownDeviceNameByDevice.set(deviceId, pending);
  const previous = lastKnownDeviceNameMutationByDevice.get(deviceId) ?? Promise.resolve();
  const task = previous.catch(() => undefined).then(mutation);
  lastKnownDeviceNameMutationByDevice.set(deviceId, task);
  const cleanup = (): void => {
    if (lastKnownDeviceNameMutationByDevice.get(deviceId) === task) {
      lastKnownDeviceNameMutationByDevice.delete(deviceId);
    }
    if (pendingLastKnownDeviceNameByDevice.get(deviceId) === pending) {
      pendingLastKnownDeviceNameByDevice.delete(deviceId);
    }
  };
  void task.then(cleanup, cleanup);
  return task;
}

let pendingDeviceControlWrites = 0;

async function setDeviceControlEnabled(
  deviceId: string,
  enabled: boolean,
): Promise<string[]> {
  const normalizedDeviceId = deviceId.trim();
  const current = readDeviceLinkSettings().disabledControlDeviceIds;
  if (!normalizedDeviceId) return current;
  const wouldChange = enabled
    ? current.includes(normalizedDeviceId)
    : !current.includes(normalizedDeviceId);
  if (!wouldChange && pendingDeviceControlWrites === 0) return current;
  pendingDeviceControlWrites += 1;
  try {
    return await updateDeviceLinkSetting('disabledControlDeviceIds', (latest) => {
      const exists = latest.includes(normalizedDeviceId);
      if (enabled && exists) return latest.filter((id) => id !== normalizedDeviceId);
      if (!enabled && !exists) return [...latest, normalizedDeviceId];
      return latest;
    });
  } finally {
    pendingDeviceControlWrites -= 1;
  }
}

async function rememberLastKnownDeviceName(deviceId: string, name: string): Promise<boolean> {
  const normalizedName = normalizeCachedDeviceName(name);
  if (!deviceId.trim() || !normalizedName) return false;
  return enqueueLastKnownDeviceNameMutation(deviceId, normalizedName, async () => {
    const settings = readDeviceLinkSettings();
    if (settings.lastKnownDeviceNames[deviceId] === normalizedName) return false;
    try {
      await updateDeviceLinkSetting('lastKnownDeviceNames', (latest) =>
        latest[deviceId] === normalizedName ? latest : { ...latest, [deviceId]: normalizedName },
      );
    } catch (err) {
      log.warn('remember last-known device name failed, continuing without cache update', {
        deviceId,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
    return true;
  });
}

async function forgetLastKnownDeviceName(deviceId: string): Promise<boolean> {
  const normalizedDeviceId = deviceId.trim();
  if (!normalizedDeviceId) return false;
  return enqueueLastKnownDeviceNameMutation(normalizedDeviceId, null, async () => {
    let removed = false;
    try {
      await updateDeviceLinkSetting('lastKnownDeviceNames', (latest) => {
        if (!(normalizedDeviceId in latest)) return latest;
        const next = { ...latest };
        delete next[normalizedDeviceId];
        removed = true;
        return next;
      });
    } catch (err) {
      log.warn('forget last-known device name failed, continuing with in-memory fallback', {
        deviceId: normalizedDeviceId,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
    return removed;
  });
}

function normalizeCachedDeviceName(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed || isPlaceholderDeviceName(trimmed)) return null;
  return trimmed;
}

function isPlaceholderDeviceName(name: string): boolean {
  const normalized = name.trim().toLowerCase();
  return normalized === 'unknown' || normalized === 'no';
}

async function setPeerPathPreference(
  deviceId: string,
  preference: 'auto' | 'direct' | 'relay',
): Promise<Record<string, 'direct' | 'relay'>> {
  const trimmed = deviceId.trim();
  if (!trimmed) return readDeviceLinkSettings().peerPathPreferences ?? {};
  const next = await updateDeviceLinkSetting('peerPathPreferences', (latest) => {
    const copy: Record<string, 'direct' | 'relay'> = { ...(latest ?? {}) };
    if (preference === 'auto') delete copy[trimmed];
    else copy[trimmed] = preference;
    return Object.keys(copy).length > 0 ? copy : undefined;
  });
  return next ?? {};
}

const __testing = { normalize };
return { activateRemoteControlAccount, inspectDeviceLinkSettings, readDeviceLinkSettings, setRemoteDesktopStopGuard, onDeviceLinkSettingChanged, updateDeviceLinkSetting, writeDeviceLinkSetting, readLastKnownDeviceNames, writeLastKnownDeviceNames, setDeviceControlEnabled, setPeerPathPreference, rememberLastKnownDeviceName, forgetLastKnownDeviceName, normalizeCachedDeviceName, isPlaceholderDeviceName, __testing };
}
