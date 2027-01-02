import { createHash } from 'node:crypto';
import { AgentNetMembership } from '@cindy/agent-net';
import {
  SSH_ACCESS_MAX_ADDRESSES,
  SSH_ACCESS_MAX_HOST_KEYS,
  SSH_ACCESS_VERSION,
  parseSshAccessRequest,
  parseSshEd25519PublicKey,
  type SshAccessAddress,
  type SshAccessAnnounce,
  type SshAccessBlock,
  type SshAccessEndpoint,
  type SshAccessErrorCode,
  type SshAccessStatus,
} from '@cindy/device-link';
import type { SshAccessLocalState, SshAccessSessionCleanup } from '../../shared/sshAccess.js';
import {
  AuthorizedKeysError,
  authorizedKeysTarget,
  readAuthorizedKeys,
  removeHeldCloudGuestFile,
  renderAuthorizedKeys,
  writeAuthorizedKeys,
  type AuthorizedKeyLine,
} from './authorizedKeysFile.js';
import type { SessionTerminator } from './sessionTerminator.js';
import { isBenchmarkFakeIp } from './sshdProbe.js';
import {
  SSH_ACCESS_MAX_DEVICES,
  SSH_ACCESS_MAX_MANUAL_KEYS,
  SshAccessRecordError,
  isSshAccessDeviceId,
  normalizeSshKeyLabel,
  readSshAccessRecord,
  sshKeyFingerprint,
  updateSshAccessRecord,
  type SshAccessRecord,
} from './sshAccessRecord.js';

const STATUS_TTL_MS = 30_000;
const SSHD_REPROBE_MS = 30_000;
const ENDPOINT_TTL_MS = 5 * 60_000;
const ANNOUNCE_DEBOUNCE_MS = 1_000;
const START_MEMBERSHIP_WAIT_MS = 10_000;
const RETRY_DELAYS_MS = [30_000, 120_000, 600_000] as const;
const WRITE_ATTEMPTS = 3;
const ED25519_IN_TEXT = /ssh-ed25519[ \t]+(AAAAC3NzaC1lZDI1NTE5AAAAI[A-P][A-Za-z0-9+/]{42})(?![A-Za-z0-9+/=])/g;

export interface SshAccessSettings {
  remoteControlEnabled: boolean;
  revokedControllers: readonly string[];
  sshAccessEnabled?: boolean;
}

export interface SshEndpointFacts {
  user: string;
  port: number;
  lanAddresses: SshAccessAddress[];
  mdnsName: string | null;
  hostKeys: string[];
}

export interface SshAccessTargetPorts {
  platform: NodeJS.Platform | string;
  homeDir(): string;
  profileKey: string;
  retiredProfileKeys?(): readonly string[];
  ownerScope(): string | null;
  recordPath(): string | null;
  managedCloudInstance(): boolean;
  detectCloudGuest(): Promise<boolean>;
  readSettings(): SshAccessSettings;
  writeEnabledOverride(value: boolean | undefined, check?: () => void): Promise<void>;
  onlineDesktopPeers(): readonly string[];
  sendAnnounce(deviceId: string, payload: SshAccessAnnounce): void;
  revokeDevice(deviceId: string, check?: () => void): Promise<void | string>;
  deviceName?(deviceId: string): string | undefined;
  readDeviceDirectory(): Promise<readonly string[] | null>;
  canWrite?(): boolean;
  probeSshd(port: number): Promise<boolean>;
  readEndpointFacts(): Promise<SshEndpointFacts>;
  readPublicIpv4(): Promise<string | null>;
  terminator: SessionTerminator;
  onChanged?(): void;
  now?(): number;
  random?(): number;
  log: { info(message: string): void; warn(message: string): void };
}

export class SshAccessTargetError extends Error {
  constructor(readonly code: SshAccessErrorCode, message: string) {
    super(`[${code}] ${message}`);
    this.name = 'SshAccessTargetError';
  }
}

export class SshAccessKeyLimitError extends SshAccessTargetError {
  constructor() {
    super('SSH_ACCESS_UNAVAILABLE', `too many keys: at most ${SSH_ACCESS_MAX_MANUAL_KEYS} added public keys`);
    this.name = 'SshAccessKeyLimitError';
  }
}

interface PublicState {
  enabled: boolean;
  blocked: SshAccessBlock | null;
  endpoint: SshAccessEndpoint | null;
  revision: number;
  at: number;
}

interface WriteOutcome {
  lost: string[];
}

export type SshAccessTarget = ReturnType<typeof createSshAccessTarget>;

export function createSshAccessTarget(ports: SshAccessTargetPorts) {
  const now = () => ports.now?.() ?? Date.now();
  const writable = () => ports.canWrite?.() ?? true;
  const supported = () => (ports.platform === 'darwin' || ports.platform === 'linux') && !ports.managedCloudInstance();

  let active = false;
  let scope: string | null = null;
  let record: SshAccessRecord | null = null;
  let recordUnreadable = false;
  let derived = new Set<string>();
  let fileBlocked = false;
  let cloudGuest: boolean | null = null;
  let cloudGuestDetection: Promise<boolean> | null = null;
  let publicState: PublicState | null = null;
  let endpointCache: { facts: SshEndpointFacts; publicIpv4: string | null; at: number } | null = null;
  const sent = new Map<string, string>();
  const toldEnabled = new Set<string>();
  let announceTargets: Set<string> | 'all' | null = null;
  let announceTimer: ReturnType<typeof setTimeout> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let sshdProbeTimer: ReturnType<typeof setTimeout> | null = null;
  let retryCheck: RequestCheck | undefined;
  let retryIndex = 0;
  let membershipPrimed = false;
  let cloudBootGatePending = false;
  let settingsKey: string | null = null;
  let lastCleanup: SshAccessSessionCleanup | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  const listeners = new Set<() => void>();

  const membership = new AgentNetMembership({
    readDeviceLinkDeviceIds: () => ports.readDeviceDirectory(),
    apply: () => { if (active && scope !== null) void reconcile('membership').catch(() => undefined); },
    active: () => active && membershipNeeded(),
    now: ports.now,
    random: ports.random,
    log: { info: (message) => ports.log.info(message.replace('agent-net membership', 'ssh-access membership')) },
  });

  function serial<T>(task: () => Promise<T>): Promise<T> {
    const run = queue.then(task, task);
    queue = run.catch(() => undefined);
    return run;
  }

  function fail(code: SshAccessErrorCode, message: string): never {
    throw new SshAccessTargetError(code, message);
  }

  function assertScope(captured: string | null): asserts captured is string {
    if (!active || captured === null || ports.ownerScope() !== captured) fail('SSH_ACCESS_UNAVAILABLE', 'account changed');
  }

  function defaultSetting(): boolean {
    return cloudGuest === true;
  }

  function enabledFor(settings: SshAccessSettings): boolean {
    return supported() && scope !== null && settings.remoteControlEnabled && (settings.sshAccessEnabled ?? defaultSetting());
  }

  function membershipNeeded(): boolean {
    return enabledFor(ports.readSettings()) && !!record && Object.keys(record.devices).length > 0;
  }

  function deviceAllowed(deviceId: string, settings: SshAccessSettings): boolean {
    if (settings.revokedControllers.includes(deviceId)) return false;
    if (cloudGuest && !membership.hasDeviceList()) return false;
    const rule = membership.rule();
    return !rule.refused.includes(deviceId) && (rule.allowed === null || rule.allowed.includes(deviceId));
  }

  function manualComment(label: string): string {
    const slug = label.replace(/[^A-Za-z0-9._@-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
    return `cindy-manual:${slug || 'key'}`;
  }

  function linesFor(settings: SshAccessSettings): AuthorizedKeyLine[] {
    if (!record || !enabledFor(settings)) return [];
    const devices = Object.entries(record.devices)
      .filter(([deviceId]) => deviceAllowed(deviceId, settings))
      .sort(([a, left], [b, right]) => left.enrolledAt - right.enrolledAt || a.localeCompare(b))
      .map(([deviceId, key]) => ({ publicKey: key.publicKey, comment: `cindy-device:${deviceId}` }));
    return [...devices, ...record.manualKeys.map((key) => ({ publicKey: key.publicKey, comment: manualComment(key.label) }))];
  }

  function keysIn(content: string | null): Set<string> {
    return new Set([...(content ?? '').matchAll(ED25519_IN_TEXT)].map((match) => `ssh-ed25519 ${match[1]}`));
  }

  function changed(): void {
    try { ports.onChanged?.(); } catch { }
    for (const listener of [...listeners]) {
      try { listener(); } catch { }
    }
  }

  function scheduleRetry(check?: RequestCheck): void {
    if (!active) return;
    if (check || !retryTimer) retryCheck = check;
    if (retryTimer) return;
    const delay = RETRY_DELAYS_MS[Math.min(retryIndex, RETRY_DELAYS_MS.length - 1)]!;
    retryIndex += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      const check = retryCheck;
      retryCheck = undefined;
      void reconcile('retry', { check }).catch(() => undefined);
    }, delay);
    (retryTimer as { unref?: () => void }).unref?.();
  }

  async function detectCloudGuest(): Promise<boolean> {
    if (cloudGuest !== null) return cloudGuest;
    cloudGuestDetection ??= (supported() ? ports.detectCloudGuest() : Promise.resolve(false)).catch(() => false);
    cloudGuest = await cloudGuestDetection;
    return cloudGuest;
  }

  type RequestCheck = () => void;

  function publicationGuard(captured: string, scopeCheck?: RequestCheck): RequestCheck {
    return () => {
      scopeCheck?.();
      assertScope(captured);
      if (!writable()) fail('SSH_ACCESS_UNAVAILABLE', 'this profile is in use by another Cindy process');
    };
  }

  async function importHandMaintainedKeys(file: string, keys: ReadonlyArray<{ publicKey: string }>, captured: string, check?: RequestCheck): Promise<void> {
    record = await updateSshAccessRecord(file, (current) => {
      const known = new Set([...Object.values(current.devices), ...current.manualKeys].map((key) => key.fingerprint));
      const added = keys.map((key) => ({ publicKey: key.publicKey, fingerprint: sshKeyFingerprint(key.publicKey) }))
        .filter((key, index, all) => !known.has(key.fingerprint) && all.findIndex((other) => other.fingerprint === key.fingerprint) === index);
      if (!added.length) return null;
      if (current.manualKeys.length + added.length > SSH_ACCESS_MAX_MANUAL_KEYS) throw new AuthorizedKeysError('UNSUPPORTED', 'too many keys to import');
      return { ...current, manualKeys: [...current.manualKeys, ...added.map((key) => ({ ...key, label: 'imported', addedAt: now() }))] };
    }, () => { check?.(); assertScope(captured); });
    ports.log.info(`ssh-access imported ${keys.length} key(s) from the hand-maintained cloud authorized keys file`);
  }

  async function writeDerived(captured: string, exempt: ReadonlySet<string> = new Set(), check?: RequestCheck): Promise<WriteOutcome> {
    const current = () => { check?.(); assertScope(captured); };
    current();
    const file = ports.recordPath() ?? fail('SSH_ACCESS_UNAVAILABLE', 'no account record');
    const target = authorizedKeysTarget(ports.homeDir(), cloudGuest ? 'cloud-guest' : 'user');
    for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt += 1) {
      const settings = ports.readSettings();
      const enabled = enabledFor(settings);
      let snapshot;
      try {
        snapshot = await readAuthorizedKeys(target, ports.profileKey, ports.retiredProfileKeys?.());
        current();
        let takeOver = false;
        if (snapshot.unmanaged) {
          if (!enabled) { fileBlocked = false; derived = new Set(); return { lost: [] }; }
          if (snapshot.unimportable > 0) throw new AuthorizedKeysError('UNSUPPORTED', 'hand-maintained keys Cindy cannot import');
          await importHandMaintainedKeys(file, snapshot.importable, captured, current);
          takeOver = true;
        }
        const lines = linesFor(settings);
        const next = renderAuthorizedKeys(snapshot, lines, { takeOver });
        if (next !== null) await writeAuthorizedKeys(snapshot, next, current);
        current();
        const previous = derived;
        derived = new Set(lines.map((line) => line.publicKey));
        fileBlocked = false;
        retryIndex = 0;
        if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; retryCheck = undefined; }
        noteAuthorizationChanges(previous, derived);
        const remaining = keysIn(next ?? snapshot.content);
        return { lost: snapshot.current.filter((key) => !remaining.has(key) && !exempt.has(key)) };
      } catch (error) {
        current();
        if (error instanceof AuthorizedKeysError && error.code === 'CONFLICT' && attempt < WRITE_ATTEMPTS - 1) continue;
        if (error instanceof AuthorizedKeysError && error.code === 'UNSUPPORTED') {
          if (!fileBlocked) ports.log.warn(`ssh-access cannot manage ${target.kind} authorized keys: ${error.message}`);
          fileBlocked = true;
          derived = new Set();
          return { lost: [] };
        }
        if (error instanceof SshAccessTargetError) throw error;
        ports.log.warn(`ssh-access authorized keys write failed: ${error instanceof Error ? error.message : String(error)}`);
        scheduleRetry(check ?? publicationGuard(captured));
        fail('SSH_ACCESS_WRITE_FAILED', 'authorized keys could not be written');
      }
    }
    scheduleRetry(check ?? publicationGuard(captured));
    return fail('SSH_ACCESS_WRITE_FAILED', 'authorized keys kept changing');
  }

  async function endSessions(keys: readonly string[], check?: RequestCheck): Promise<SshAccessSessionCleanup | null> {
    if (!keys.length) return null;
    const fingerprints = new Set(keys.map(sshKeyFingerprint));
    try {
      const report = await ports.terminator.terminateFingerprints(fingerprints, check);
      check?.();
      lastCleanup = { at: now(), ...report };
      if (report.terminated || report.unmapped) {
        ports.log.info(`ssh-access ended ${report.terminated} session(s) of ${keys.length} removed key(s); ${report.unmapped} unmapped`);
      }
    } catch (error) {
      check?.();
      ports.log.warn(`ssh-access session cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
      lastCleanup = { at: now(), supported: true, terminated: 0, unmapped: 0 };
    }
    changed();
    return lastCleanup;
  }

  async function endpointFacts(): Promise<{ facts: SshEndpointFacts; publicIpv4: string | null }> {
    if (endpointCache && now() - endpointCache.at < ENDPOINT_TTL_MS) return endpointCache;
    const [facts, publicIpv4] = await Promise.all([ports.readEndpointFacts(), cloudGuest ? ports.readPublicIpv4() : null]);
    endpointCache = { facts, publicIpv4, at: now() };
    return endpointCache;
  }

  function endpointOf(facts: SshEndpointFacts, publicIpv4: string | null): SshAccessEndpoint {
    const addresses: SshAccessAddress[] = [];
    const add = (address: SshAccessAddress) => {
      if (isBenchmarkFakeIp(address.host)) return;
      if (addresses.length < SSH_ACCESS_MAX_ADDRESSES && !addresses.some((known) => known.host === address.host)) addresses.push(address);
    };
    if (publicIpv4) add({ kind: 'public', host: publicIpv4 });
    const lan = facts.lanAddresses.filter((address) => address.kind === 'lan');
    for (const address of lan.filter((row) => !row.host.includes(':'))) add(address);
    if (facts.mdnsName) add({ kind: 'mdns', host: facts.mdnsName });
    for (const address of lan.filter((row) => row.host.includes(':'))) add(address);
    return { user: facts.user, port: facts.port, addresses, hostKeys: facts.hostKeys.slice(0, SSH_ACCESS_MAX_HOST_KEYS) };
  }

  function revisionOf(state: Omit<PublicState, 'revision' | 'at'>): number {
    const digest = createHash('sha256').update(JSON.stringify([state.enabled, state.blocked, state.endpoint])).digest('hex');
    return Number.parseInt(digest.slice(0, 12), 16);
  }

  async function refreshPublic(force = false): Promise<PublicState> {
    if (!force && publicState && now() - publicState.at < STATUS_TTL_MS) return publicState;
    const enabled = enabledFor(ports.readSettings());
    let blocked: SshAccessBlock | null = null;
    let endpoint: SshAccessEndpoint | null = null;
    if (!supported()) blocked = 'PLATFORM_UNSUPPORTED';
    else if (enabled && fileBlocked) blocked = 'AUTHORIZED_KEYS_UNSUPPORTED';
    else if (enabled) {
      const unreachable: SshAccessBlock = ports.platform === 'darwin' ? 'REMOTE_LOGIN_OFF' : 'SSHD_UNREACHABLE';
      try {
        const { facts, publicIpv4 } = await endpointFacts();
        if (!(await ports.probeSshd(facts.port))) blocked = unreachable;
        else endpoint = endpointOf(facts, publicIpv4);
      } catch (error) {
        ports.log.warn(`ssh-access could not read this machine's SSH endpoint: ${error instanceof Error ? error.message : String(error)}`);
        blocked = unreachable;
      }
    }
    const previous = publicState?.revision;
    publicState = { enabled, blocked, endpoint, revision: revisionOf({ enabled, blocked, endpoint }), at: now() };
    if (blocked === 'SSHD_UNREACHABLE' || blocked === 'REMOTE_LOGIN_OFF') {
      if (!sshdProbeTimer && active) {
        const captured = scope;
        sshdProbeTimer = setTimeout(() => {
          sshdProbeTimer = null;
          if (active && captured !== null && scope === captured && ports.ownerScope() === captured) {
            void serial(() => refreshPublic(true)).catch(() => undefined);
          }
        }, SSHD_REPROBE_MS);
        (sshdProbeTimer as { unref?: () => void }).unref?.();
      }
    } else if (sshdProbeTimer) {
      clearTimeout(sshdProbeTimer);
      sshdProbeTimer = null;
    }
    if (previous !== publicState.revision) {
      scheduleAnnounce('all');
      changed();
    }
    return publicState;
  }

  function authorizedFor(deviceId: string): boolean {
    const key = record?.devices[deviceId]?.publicKey;
    return !!key && !!publicState?.enabled && derived.has(key);
  }

  function noteAuthorizationChanges(previous: ReadonlySet<string>, next: ReadonlySet<string>): void {
    for (const [deviceId, key] of Object.entries(record?.devices ?? {})) {
      if (previous.has(key.publicKey) !== next.has(key.publicKey)) scheduleAnnounce([deviceId]);
    }
  }

  function scheduleAnnounce(targets: readonly string[] | 'all'): void {
    if (!active) return;
    if (targets === 'all' || announceTargets === 'all') announceTargets = 'all';
    else announceTargets = new Set([...(announceTargets ?? []), ...targets]);
    if (announceTimer) return;
    announceTimer = setTimeout(() => {
      announceTimer = null;
      const pending = announceTargets;
      announceTargets = null;
      const peers = new Set(ports.onlineDesktopPeers());
      for (const deviceId of pending === 'all' ? peers : pending ?? []) if (peers.has(deviceId)) announceTo(deviceId);
    }, ANNOUNCE_DEBOUNCE_MS);
    (announceTimer as { unref?: () => void }).unref?.();
  }

  function announceTo(deviceId: string): void {
    const state = publicState;
    if (!active || !state || scope === null || ports.readSettings().revokedControllers.includes(deviceId)) return;
    if (!state.enabled && !toldEnabled.has(deviceId) && !record?.devices[deviceId]) return;
    const payload: SshAccessAnnounce = { version: SSH_ACCESS_VERSION, enabled: state.enabled, revision: state.revision, authorized: authorizedFor(deviceId) };
    const key = JSON.stringify(payload);
    if (sent.get(deviceId) === key) return;
    try {
      ports.sendAnnounce(deviceId, payload);
      sent.set(deviceId, key);
      if (state.enabled) toldEnabled.add(deviceId);
      else toldEnabled.delete(deviceId);
    } catch (error) {
      ports.log.warn(`ssh-access announce to ${deviceId.slice(0, 8)} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  function ensureMembership(): void {
    if (!membershipNeeded()) { membershipPrimed = false; return; }
    if (membershipPrimed) return;
    membershipPrimed = true;
    void membership.prime();
  }

  function adoptScope(): string | null {
    const next = ports.ownerScope();
    if (next === scope) return scope;
    scope = next;
    record = null;
    recordUnreadable = false;
    publicState = null;
    sent.clear();
    toldEnabled.clear();
    membership.reset();
    membershipPrimed = false;
    return scope;
  }

  async function reconcileNow(options: { check?: RequestCheck; startup?: boolean; exempt?: ReadonlySet<string> } = {}): Promise<WriteOutcome> {
    options.check?.();
    if (!active) return { lost: [] };
    const captured = adoptScope();
    const current = () => { options.check?.(); assertScope(captured); };
    const file = ports.recordPath();
    if (captured === null || !file) return { lost: [] };
    if (!supported()) {
      await refreshPublic(true);
      return { lost: [] };
    }
    const read = await readSshAccessRecord(file);
    current();
    if (read.status !== 'ready') {
      if (!recordUnreadable) ports.log.warn('ssh-access record is unreadable; leaving the authorized keys file unchanged');
      recordUnreadable = true;
      record = null;
      changed();
      return { lost: [] };
    }
    recordUnreadable = false;
    record = read.record;
    const settings = ports.readSettings();
    settingsKey = settingsKeyOf(settings);
    if (options.startup && membershipNeeded() && !membership.hasDeviceList()) {
      membershipPrimed = true;
      await Promise.race([membership.prime(), new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, START_MEMBERSHIP_WAIT_MS);
        (timer as { unref?: () => void }).unref?.();
      })]);
      current();
    }
    if (!writable()) {
      await refreshPublic(true);
      return { lost: [] };
    }
    const stale = Object.keys(record.devices).filter((deviceId) =>
      ports.readSettings().revokedControllers.includes(deviceId)
      || (membership.hasDeviceList() && !deviceAllowed(deviceId, ports.readSettings())));
    if (stale.length) {
      record = await updateSshAccessRecord(file, (current) => {
        const devices = { ...current.devices };
        for (const deviceId of stale) delete devices[deviceId];
        return { ...current, devices };
      }, current);
      ports.log.info(`ssh-access dropped ${stale.length} key(s) of revoked or removed devices`);
    }
    const outcome = await writeDerived(captured, options.exempt, options.check);
    current();
    if (cloudBootGatePending && (!membershipNeeded() || membership.hasDeviceList()) && !fileBlocked) {
      await removeHeldCloudGuestFile(ports.homeDir(), current)
        .then((removed) => { if (removed) ports.log.info('ssh-access released the cloud boot gate'); cloudBootGatePending = false; })
        .catch((error: unknown) => ports.log.warn(`ssh-access could not remove the held authorized keys file: ${String(error)}`));
    }
    current();
    ensureMembership();
    await refreshPublic(true);
    current();
    changed();
    return outcome;
  }

  async function runReconcile(reason: string, options: { check?: RequestCheck; startup?: boolean; exempt?: ReadonlySet<string>; awaitSessions?: boolean } = {}): Promise<SshAccessSessionCleanup | null> {
    try {
      const outcome = await reconcileNow(options);
      options.check?.();
      const cleanup = endSessions(outcome.lost, options.check);
      return options.awaitSessions || options.check ? await cleanup : null;
    } catch (error) {
      options.check?.();
      if (!(error instanceof SshAccessTargetError)) {
        ports.log.warn(`ssh-access reconcile (${reason}) failed: ${error instanceof Error ? error.message : String(error)}`);
        scheduleRetry(options.check);
      }
      throw error;
    }
  }

  function reconcile(reason: string, options: { check?: RequestCheck; startup?: boolean; exempt?: ReadonlySet<string>; awaitSessions?: boolean } = {}): Promise<SshAccessSessionCleanup | null> {
    return serial(() => runReconcile(reason, options));
  }

  function settingsKeyOf(settings: SshAccessSettings): string {
    return JSON.stringify([settings.remoteControlEnabled, settings.sshAccessEnabled ?? null, [...settings.revokedControllers].sort()]);
  }

  async function statusFor(controller: string): Promise<SshAccessStatus> {
    const state = await refreshPublic();
    return {
      version: SSH_ACCESS_VERSION,
      enabled: state.enabled,
      blocked: state.blocked,
      authorized: authorizedFor(controller),
      revision: state.revision,
      endpoint: state.endpoint,
      ...(state.endpoint ? { transports: ['tunnel' as const] } : {}),
    };
  }

  function tunnelAllowed(controller: string): boolean {
    const settings = ports.readSettings();
    return active && scope !== null && ports.ownerScope() === scope && isSshAccessDeviceId(controller) && enabledFor(settings)
      && deviceAllowed(controller, settings) && authorizedFor(controller) && !!publicState?.endpoint;
  }

  function noteReplied(controller: string, status: SshAccessStatus): void {
    sent.set(controller, JSON.stringify({ version: SSH_ACCESS_VERSION, enabled: status.enabled, revision: status.revision, authorized: status.authorized }));
    if (status.enabled) toldEnabled.add(controller);
  }

  async function mutateRecord(captured: string, mutate: (current: SshAccessRecord) => SshAccessRecord | null, check?: RequestCheck): Promise<void> {
    if (!supported()) fail('SSH_ACCESS_UNAVAILABLE', 'SSH access is not supported on this computer');
    if (!writable()) fail('SSH_ACCESS_UNAVAILABLE', 'this profile is in use by another Cindy process');
    if (recordUnreadable) fail('SSH_ACCESS_UNAVAILABLE', 'the SSH access record is unreadable');
    const file = ports.recordPath() ?? fail('SSH_ACCESS_UNAVAILABLE', 'no account record');
    try {
      record = await updateSshAccessRecord(file, mutate, () => { check?.(); assertScope(captured); });
    } catch (error) {
      if (error instanceof SshAccessTargetError) throw error;
      if (error instanceof SshAccessRecordError) fail('SSH_ACCESS_UNAVAILABLE', error.message);
      fail('SSH_ACCESS_WRITE_FAILED', 'the SSH access record could not be written');
    }
  }

  function fingerprintOwner(current: SshAccessRecord, fingerprint: string): string | null {
    for (const [deviceId, key] of Object.entries(current.devices)) if (key.fingerprint === fingerprint) return `device:${deviceId}`;
    return current.manualKeys.some((key) => key.fingerprint === fingerprint) ? 'manual' : null;
  }

  async function ensureReady(check?: RequestCheck): Promise<string> {
    check?.();
    if (!active) fail('SSH_ACCESS_UNAVAILABLE', 'not running');
    const captured = ports.ownerScope() ?? fail('SSH_ACCESS_UNAVAILABLE', 'not signed in');
    if (captured !== scope || (!record && !recordUnreadable)) {
      await runReconcile('first-use', { check }).catch((error: unknown) => {
        if (!(error instanceof SshAccessTargetError) || error.code !== 'SSH_ACCESS_WRITE_FAILED') throw error;
      });
    }
    check?.();
    assertScope(captured);
    return captured;
  }

  async function localState(): Promise<SshAccessLocalState> {
    const settings = ports.readSettings();
    const state = await refreshPublic();
    return {
      supported: supported(),
      remoteControlEnabled: settings.remoteControlEnabled,
      setting: settings.sshAccessEnabled ?? defaultSetting(),
      defaultSetting: defaultSetting(),
      customized: settings.sshAccessEnabled !== undefined,
      cloudGuest: cloudGuest === true,
      enabled: state.enabled,
      blocked: state.blocked,
      endpoint: state.endpoint,
      devices: Object.entries(record?.devices ?? {})
        .sort(([a, left], [b, right]) => left.enrolledAt - right.enrolledAt || a.localeCompare(b))
        .map(([deviceId, key]) => ({
          deviceId,
          ...(ports.deviceName?.(deviceId) ? { deviceName: ports.deviceName(deviceId)! } : {}),
          fingerprint: key.fingerprint,
          enrolledAt: key.enrolledAt,
          active: state.enabled && derived.has(key.publicKey),
        })),
      manualKeys: (record?.manualKeys ?? []).map((key) => ({
        fingerprint: key.fingerprint, label: key.label, addedAt: key.addedAt, active: state.enabled && derived.has(key.publicKey),
      })),
      recordUnreadable,
      lastSessionCleanup: lastCleanup,
      endsDeviceSessions: ports.terminator.endsKeySessions,
    };
  }

  async function handleRemoteRequest(controller: string, raw: unknown): Promise<SshAccessStatus> {
    const request = parseSshAccessRequest(raw) ?? fail('SSH_ACCESS_INVALID', 'invalid request');
    const captured = await ensureReady();
    if (request.action !== 'status' && !isSshAccessDeviceId(controller)) fail('SSH_ACCESS_INVALID', 'invalid device');
    if (request.action === 'withdraw') {
      let withdrawn: string | undefined;
      await mutateRecord(captured, (current) => {
        withdrawn = current.devices[controller]?.publicKey;
        if (!withdrawn) return null;
        const devices = { ...current.devices };
        delete devices[controller];
        return { ...current, devices };
      });
      await writeDerived(captured, new Set(withdrawn ? [withdrawn] : []));
    } else if (request.action === 'enroll') {
      if (!enabledFor(ports.readSettings())) fail('SSH_ACCESS_DISABLED', 'SSH access is off on this computer');
      const publicKey = request.publicKey;
      const fingerprint = sshKeyFingerprint(publicKey);
      let replaced: string | undefined;
      await mutateRecord(captured, (current) => {
        const owner = fingerprintOwner(current, fingerprint);
        if (owner && owner !== `device:${controller}`) fail('SSH_ACCESS_KEY_IN_USE', 'this key belongs to another device or a manual key');
        if (current.devices[controller]?.publicKey === publicKey) return null;
        if (!current.devices[controller] && Object.keys(current.devices).length >= SSH_ACCESS_MAX_DEVICES) {
          fail('SSH_ACCESS_UNAVAILABLE', 'too many devices');
        }
        replaced = current.devices[controller]?.publicKey;
        return { ...current, devices: { ...current.devices, [controller]: { publicKey, fingerprint, enrolledAt: now() } } };
      });
      ensureMembership();
      const listed = membership.lists(controller);
      if (listed === false || (cloudGuest && listed === null)) await membership.prime();
      await writeDerived(captured, new Set(replaced ? [replaced] : []));
    }
    const status = await statusFor(controller);
    noteReplied(controller, status);
    if (request.action !== 'status') changed();
    return status;
  }

  return {
    async activate(): Promise<void> {
      active = true;
      await detectCloudGuest();
      cloudBootGatePending = cloudGuest === true;
      await reconcile('activate', { startup: true }).catch(() => undefined);
      scheduleAnnounce('all');
    },
    deactivate(): void {
      active = false;
      if (announceTimer) { clearTimeout(announceTimer); announceTimer = null; }
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; retryCheck = undefined; }
      if (sshdProbeTimer) { clearTimeout(sshdProbeTimer); sshdProbeTimer = null; }
      announceTargets = null;
      sent.clear();
      membership.reset();
      membershipPrimed = false;
    },
    signedOut(): Promise<void> {
      return serial(async () => {
        if (!supported() || !writable() || scope === null) return;
        const target = authorizedKeysTarget(ports.homeDir(), cloudGuest ? 'cloud-guest' : 'user');
        try {
          const snapshot = await readAuthorizedKeys(target, ports.profileKey, ports.retiredProfileKeys?.());
          const next = renderAuthorizedKeys(snapshot, []);
          if (next !== null) await writeAuthorizedKeys(snapshot, next);
          const remaining = keysIn(next ?? snapshot.content);
          derived = new Set();
          scope = null;
          record = null;
          await endSessions(snapshot.current.filter((key) => !remaining.has(key)));
        } catch (error) {
          ports.log.warn(`ssh-access sign-out cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      });
    },
    settingsChanged(): void {
      if (!active || settingsKey === settingsKeyOf(ports.readSettings())) return;
      void reconcile('settings').catch(() => undefined);
    },
    peerOnline(deviceId: string): void {
      if (!active) return;
      sent.delete(deviceId);
      scheduleAnnounce([deviceId]);
    },
    networkChanged(): void {
      if (!active) return;
      endpointCache = null;
      void serial(() => refreshPublic(true)).catch(() => undefined);
    },
    noteDeviceList(deviceIds: readonly string[], startedAt: number): void {
      if (active && scope !== null) membership.noteDeviceList(deviceIds, startedAt);
    },
    handleRemote(controller: string, raw: unknown): Promise<SshAccessStatus> {
      return serial(() => handleRemoteRequest(controller, raw));
    },
    tunnelPort(controller: string): Promise<number | null> {
      return serial(async () => {
        if (!isSshAccessDeviceId(controller)) return null;
        await ensureReady();
        const state = await refreshPublic();
        return tunnelAllowed(controller) && state.endpoint ? state.endpoint.port : null;
      }).catch(() => null);
    },
    tunnelAllowed,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    readLocal(check?: RequestCheck): Promise<SshAccessLocalState> {
      return serial(async () => {
        await ensureReady(check);
        check?.();
        return localState();
      });
    },
    async setEnabled(enabled: boolean | null, check?: RequestCheck, scopeCheck?: RequestCheck): Promise<SshAccessLocalState> {
      return serial(async () => {
        const captured = await ensureReady(check);
        check?.();
        if (!writable()) fail('SSH_ACCESS_UNAVAILABLE', 'this profile is in use by another Cindy process');
        await ports.writeEnabledOverride(enabled === null ? undefined : enabled, check && publicationGuard(captured, check));
        await runReconcile('setting', { check: publicationGuard(captured, scopeCheck) });
        check?.();
        return localState();
      });
    },
    addManualKey(text: string, label?: string, check?: RequestCheck, scopeCheck?: RequestCheck): Promise<{ state: SshAccessLocalState; fingerprint: string }> {
      return serial(async () => {
        const captured = await ensureReady(check);
        check?.();
        const key = parseSshEd25519PublicKey(text)
          ?? fail('SSH_ACCESS_INVALID', 'only a single ssh-ed25519 public key line without options is accepted');
        const fingerprint = sshKeyFingerprint(key.publicKey);
        await mutateRecord(captured, (current) => {
          if (fingerprintOwner(current, fingerprint)) fail('SSH_ACCESS_KEY_IN_USE', 'this key is already allowed');
          if (current.manualKeys.length >= SSH_ACCESS_MAX_MANUAL_KEYS) throw new SshAccessKeyLimitError();
          return { ...current, manualKeys: [...current.manualKeys, {
            publicKey: key.publicKey, fingerprint, label: normalizeSshKeyLabel(label) || normalizeSshKeyLabel(key.comment), addedAt: now(),
          }] };
        }, check);
        await writeDerived(captured, undefined, publicationGuard(captured, scopeCheck));
        return { state: await localState(), fingerprint };
      });
    },
    removeManualKey(fingerprint: string, check?: RequestCheck, scopeCheck?: RequestCheck): Promise<SshAccessLocalState> {
      return serial(async () => {
        const captured = await ensureReady(check);
        check?.();
        await mutateRecord(captured, (current) => (current.manualKeys.some((key) => key.fingerprint === fingerprint)
          ? { ...current, manualKeys: current.manualKeys.filter((key) => key.fingerprint !== fingerprint) } : null), check);
        const publish = publicationGuard(captured, scopeCheck);
        const outcome = await writeDerived(captured, undefined, publish);
        await endSessions(outcome.lost, publish);
        return localState();
      });
    },
    removeDevice(deviceId: string, check?: RequestCheck, scopeCheck?: RequestCheck) {
      return serial(async () => {
        if (!isSshAccessDeviceId(deviceId)) fail('SSH_ACCESS_INVALID', 'invalid device');
        const captured = await ensureReady(check);
        check?.();
        const wasRevoked = ports.readSettings().revokedControllers.includes(deviceId);
        const confirmation = wasRevoked ? undefined : await ports.revokeDevice(deviceId, check && publicationGuard(captured, check));
        const sessions = await runReconcile('remove-device', { awaitSessions: true, check: publicationGuard(captured, scopeCheck) });
        return { state: await localState(), revoked: !wasRevoked, sessions, ...(confirmation && { pending: true as const }) };
      });
    },
    endAllSessions(check?: RequestCheck): Promise<{ state: SshAccessLocalState; sessions: SshAccessSessionCleanup }> {
      return serial(async () => {
        await ensureReady(check);
        check?.();
        const report = await ports.terminator.terminateAll(check);
        check?.();
        lastCleanup = { at: now(), ...report };
        changed();
        return { state: await localState(), sessions: lastCleanup };
      });
    },
  };
}
