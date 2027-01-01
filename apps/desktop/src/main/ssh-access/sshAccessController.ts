import {
  parseSshAccessAnnounce,
  parseSshAccessStatus,
  sshAccessErrorCode,
  type SshAccessAnnounce,
  type SshAccessParsedBlock,
  type SshAccessRequest,
  type SshAccessStatus,
} from '@cindy/device-link';
import type { OpenSshKeyPair } from '@cindy/maker-remote-ssh';
import type { SshDeviceHostView } from '../../shared/sshAccess.js';
import { createDedicatedKey, loadDedicatedKey, type DedicatedKey } from './dedicatedKey.js';
import { DEVICE_KNOWN_HOSTS_SETTING, chooseDeviceAlias, deviceHostKeyAlias } from './deviceHostNames.js';
import { KnownHostsFileError, updateCindyKnownHosts } from './knownHostsFile.js';
import { sshKeyFingerprint } from './sshAccessRecord.js';
import { isBenchmarkFakeIp } from './sshdProbe.js';
import {
  SSH_DEVICE_ACCESS_MAX_TARGETS,
  SSH_DEVICE_TUNNEL_HOSTNAME,
  emptySshDeviceTarget,
  readSshDeviceAccessRecord,
  updateSshDeviceAccessRecord,
  type SshDeviceAccessRecord,
  type SshDeviceEndpointRecord,
  type SshDeviceTargetRecord,
} from './sshDeviceAccessRecord.js';
import type { SshTunnelForwarders } from './sshTunnelForwarder.js';

const RETRY_DELAYS_MS = [30_000, 120_000, 600_000] as const;
const KEY_COMMENT = 'cindy-ssh-access';
const HOST_KEY_PREFERENCE = ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'ssh-rsa'];

export interface SshAccessControllerPeer {
  desktop: boolean;
  name?: string;
}

export interface DeviceHostSpec {
  alias: string;
  displayName: string;
  previousDisplayName: string | null;
  hostname: string;
  port: number;
  user: string;
  identityFile: string;
  hostKeyAlias: string;
  userKnownHostsFile: string;
  hostKeyFingerprint: string;
}

export type DeviceHostUpsertOutcome = 'created' | 'updated' | 'unchanged' | 'missing' | 'alias-taken';
export type DeviceHostRenameOutcome = 'renamed' | 'missing' | 'alias-taken' | 'in-use';

type InvokeResult = { ok: true; result: unknown } | { ok: false; error: { code: string; message: string } };

export interface SshAccessControllerPorts {
  ownerScope(phase?: 'capture'): string | null;
  recordPath(): string | null;
  keyDir(): string | null;
  selfDeviceId(): string | null;
  homeDir(): string;
  peer(deviceId: string): SshAccessControllerPeer | null;
  controlDisabled(deviceId: string): boolean;
  invoke(deviceId: string, request: SshAccessRequest): Promise<InvokeResult>;
  probeAddress(host: string, port: number, fingerprint?: string): Promise<boolean>;
  hostAliases(): Promise<ReadonlyMap<string, string | null>>;
  hostIdentityFile(alias: string): Promise<string | null>;
  keyFileExists(file: string): Promise<boolean>;
  upsertHost(spec: DeviceHostSpec, options: { expectPresent: boolean }): Promise<DeviceHostUpsertOutcome>;
  renameHost(fromAlias: string, spec: DeviceHostSpec): Promise<DeviceHostRenameOutcome>;
  generateKeyPair(comment: string): Promise<OpenSshKeyPair>;
  tunnels: SshTunnelForwarders;
  enqueueRetry?(retry: () => void): void;
  runForPeer?(id: string, task: () => Promise<void>): Promise<void>;
  afterHostPublished?(): Promise<void>;
  onChanged?(): void;
  now?(): number;
  random?(): number;
  log: { info(message: string): void; warn(message: string): void };
}

type Trigger = { kind: 'announce'; announce: SshAccessAnnounce } | { kind: 'refresh' } | { kind: 'rename' };
export type SshAccessCallFailure =
  | 'needs-update' | 'off' | 'revoked' | 'control-off' | 'offline' | 'transient' | 'write-failed' | 'refused';
type Failure = SshAccessCallFailure;
interface Captured { scope: string; generation: number }

class AccountChangedError extends Error {
  constructor() {
    super('account changed');
    this.name = 'AccountChangedError';
  }
}

export function classifySshAccessThrown(error: unknown): Failure {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes('[DEVICE_LINK_CONTROL_DISABLED]')) return 'control-off';
  if (message.includes('[UNSUPPORTED_CAPABILITY]')) return 'needs-update';
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'CHANNEL_NOT_ALLOWED') return 'needs-update';
  if (code === 'ACCESS_REVOKED') return 'revoked';
  if (code === 'REMOTE_DISABLED') return 'off';
  if (code === 'DEVICE_OFFLINE') return 'offline';
  return 'transient';
}

export function classifySshAccessResult(error: { code: string; message: string }): Failure {
  if (error.code === 'CHANNEL_NOT_ALLOWED') return 'needs-update';
  if (error.code === 'ACCESS_REVOKED') return 'revoked';
  if (error.code === 'REMOTE_DISABLED') return 'off';
  switch (sshAccessErrorCode(error.message)) {
    case 'SSH_ACCESS_DISABLED': return 'off';
    case 'SSH_ACCESS_WRITE_FAILED': return 'write-failed';
    case 'SSH_ACCESS_KEY_IN_USE':
    case 'SSH_ACCESS_INVALID': return 'refused';
    default: return 'transient';
  }
}

function pinnedHostKey(hostKeys: readonly string[]): string | null {
  for (const type of HOST_KEY_PREFERENCE) {
    const key = hostKeys.find((line) => line.startsWith(`${type} `));
    if (key) return key;
  }
  return null;
}

export type SshAccessController = ReturnType<typeof createSshAccessController>;

export function createSshAccessController(ports: SshAccessControllerPorts) {
  const now = () => ports.now?.() ?? Date.now();
  let active = false;
  let scope: string | null = null;
  let generation = 0;
  let record: SshDeviceAccessRecord | null = null;
  let recordUnreadable = false;
  let recordLoad: Promise<SshDeviceAccessRecord | null> | null = null;
  let keyReady: Promise<DedicatedKey> | null = null;
  const running = new Map<string, Promise<void>>();
  const pending = new Map<string, Trigger>();
  const retries = new Map<string, { attempts: number; timer: ReturnType<typeof setTimeout> | null }>();
  const tunnelCandidates = new Map<string, { hosts: string[]; port: number }>();
  const lastAnnounce = new Map<string, SshAccessAnnounce>();
  const controlOff = new Set<string>();
  const keyRepairs = new Set<string>();
  const versions = new Map<string, string>();
  const backgroundTasks = new Set<Promise<unknown>>();

  function changed(): void {
    try { ports.onChanged?.(); } catch { }
  }

  function clearRetries(): void {
    for (const entry of retries.values()) if (entry.timer) clearTimeout(entry.timer);
    retries.clear();
  }

  function adoptScope(): string | null {
    const next = ports.ownerScope('capture');
    if (next === scope) return scope;
    scope = next;
    generation += 1;
    ports.tunnels.retain(() => false);
    record = null;
    recordUnreadable = false;
    recordLoad = null;
    keyReady = null;
    pending.clear();
    clearRetries();
    lastAnnounce.clear();
    tunnelCandidates.clear();
    controlOff.clear();
    keyRepairs.clear();
    versions.clear();
    return scope;
  }

  function capture(): Captured | null {
    if (!active) return null;
    const current = adoptScope();
    return current === null ? null : { scope: current, generation };
  }

  function isCurrent(captured: Captured): boolean {
    return active && captured.generation === generation && ports.ownerScope() === captured.scope;
  }

  function assertCurrent(captured: Captured): void {
    if (!isCurrent(captured)) throw new AccountChangedError();
  }

  async function loadRecord(captured: Captured): Promise<SshDeviceAccessRecord | null> {
    if (record) return record;
    if (recordUnreadable) return null;
    recordLoad ??= (async () => {
      const file = ports.recordPath();
      if (!file) return null;
      const read = await readSshDeviceAccessRecord(file);
      if (!isCurrent(captured)) return null;
      if (read.status !== 'ready') {
        recordUnreadable = true;
        ports.log.warn('ssh-access controller record is unreadable; leaving device hosts as they are');
        return null;
      }
      record = read.record;
      return record;
    })().finally(() => { recordLoad = null; });
    const loaded = await recordLoad;
    assertCurrent(captured);
    return loaded;
  }

  async function mutate(
    captured: Captured,
    apply: (current: SshDeviceAccessRecord) => SshDeviceAccessRecord | null,
    check?: () => void,
    scopeCheck?: () => void,
  ): Promise<SshDeviceAccessRecord> {
    const file = ports.recordPath();
    if (!file) throw new AccountChangedError();
    const next = await updateSshDeviceAccessRecord(file, apply, () => {
      check?.();
      scopeCheck?.();
      assertCurrent(captured);
    });
    scopeCheck?.();
    assertCurrent(captured);
    record = next;
    changed();
    return next;
  }

  function patchTarget(
    captured: Captured,
    deviceId: string,
    patch: (current: SshDeviceTargetRecord) => Partial<SshDeviceTargetRecord> | null,
    create = false,
    check?: () => void,
    scopeCheck?: () => void,
  ): Promise<SshDeviceAccessRecord> {
    return mutate(captured, (current) => {
      const existing = current.targets[deviceId];
      if (!existing && (!create || Object.keys(current.targets).length >= SSH_DEVICE_ACCESS_MAX_TARGETS)) return null;
      const base = existing ?? emptySshDeviceTarget(now());
      const change = patch(base);
      if (!change && existing) return null;
      return { ...current, targets: { ...current.targets, [deviceId]: { ...base, ...change, updatedAt: now() } } };
    }, check, scopeCheck);
  }

  function ensureKey(captured: Captured, forDevice: string): Promise<DedicatedKey> {
    keyReady ??= (async () => {
      const dir = ports.keyDir();
      const self = ports.selfDeviceId();
      if (!dir || !self) throw new AccountChangedError();
      let key = await loadDedicatedKey(dir, () => assertCurrent(captured));
      assertCurrent(captured);
      const madeFor = record?.keyDeviceId ?? null;
      const replaced = !!key || Object.values(record?.targets ?? {}).some((target) => target.enrolledFingerprint);
      if (!key || (madeFor !== null && madeFor !== self)) {
        key = await createDedicatedKey(dir, (comment) => ports.generateKeyPair(comment), KEY_COMMENT, () => assertCurrent(captured));
        ports.log.info(`ssh-access controller created its dedicated key ${key.fingerprint}`);
        if (replaced) repairAfterNewKey(forDevice);
      }
      assertCurrent(captured);
      if (madeFor !== self) await mutate(captured, (current) => ({ ...current, keyDeviceId: self }));
      return key;
    })();
    const ready = keyReady;
    void ready.catch(() => { if (keyReady === ready) keyReady = null; });
    return ready;
  }

  function refreshInBackground(deviceId: string, epoch: number): void {
    const refresh = () => {
      if (active && generation === epoch) schedule(deviceId, { kind: 'refresh' });
    };
    try { refresh(); }
    catch {
      if (ports.enqueueRetry) ports.enqueueRetry(refresh);
      else scheduleRetry(deviceId);
    }
  }

  function repairAfterNewKey(except: string): void {
    const epoch = generation;
    for (const [deviceId, target] of Object.entries(record?.targets ?? {})) {
      if (deviceId !== except && target.hostAdded && !target.userDeleted) {
        queueMicrotask(() => refreshInBackground(deviceId, epoch));
      }
    }
  }

  function resetRetries(deviceId: string): void {
    const entry = retries.get(deviceId);
    if (entry?.timer) clearTimeout(entry.timer);
    retries.delete(deviceId);
  }

  function scheduleRetry(deviceId: string): void {
    const entry = retries.get(deviceId) ?? { attempts: 0, timer: null };
    if (entry.timer) return;
    if (entry.attempts >= RETRY_DELAYS_MS.length) {
      ports.log.info(`ssh-access controller waits for ${deviceId.slice(0, 8)} to announce again`);
      return;
    }
    const delay = RETRY_DELAYS_MS[entry.attempts]! * (0.9 + 0.2 * (ports.random?.() ?? Math.random()));
    entry.attempts += 1;
    entry.timer = setTimeout(() => {
      entry.timer = null;
      const retry = () => {
        if (retries.get(deviceId) === entry && !entry.timer) schedule(deviceId, { kind: 'refresh' });
      };
      if (ports.enqueueRetry) ports.enqueueRetry(retry);
      else retry();
    }, delay);
    (entry.timer as { unref?: () => void }).unref?.();
    retries.set(deviceId, entry);
  }

  async function handleFailure(captured: Captured, deviceId: string, failure: Failure): Promise<void> {
    switch (failure) {
      case 'needs-update':
        await patchTarget(captured, deviceId, () => ({ needsUpdateVersion: versions.get(deviceId) ?? 'unknown', revision: null }), true);
        return;
      case 'off':
      case 'revoked':
        await patchTarget(captured, deviceId, () => ({ status: failure, blocked: null, revision: null }));
        return;
      case 'control-off':
        controlOff.add(deviceId);
        changed();
        return;
      case 'write-failed':
        await patchTarget(captured, deviceId, () => ({ status: 'pending', revision: null }));
        return;
      case 'refused':
        ports.log.warn(`ssh-access controller: ${deviceId.slice(0, 8)} refused this computer's key or request`);
        await patchTarget(captured, deviceId, () => ({ status: 'error', revision: null }));
        return;
      case 'transient':
        scheduleRetry(deviceId);
        return;
      case 'offline':
        return;
    }
  }

  async function call(captured: Captured, deviceId: string, request: SshAccessRequest): Promise<SshAccessStatus<SshAccessParsedBlock> | null> {
    let result: InvokeResult;
    try {
      result = await ports.invoke(deviceId, request);
    } catch (error) {
      assertCurrent(captured);
      await handleFailure(captured, deviceId, classifySshAccessThrown(error));
      return null;
    }
    assertCurrent(captured);
    if (!result.ok) {
      await handleFailure(captured, deviceId, classifySshAccessResult(result.error));
      return null;
    }
    const status = parseSshAccessStatus(result.result);
    if (!status) {
      await handleFailure(captured, deviceId, 'refused');
      return null;
    }
    return status;
  }

  function enrollRequest(key: DedicatedKey): SshAccessRequest {
    const random = Math.floor((ports.random?.() ?? Math.random()) * 2 ** 48).toString(36);
    return { action: 'enroll', requestId: `enroll-${now().toString(36)}-${random}`.slice(0, 64), publicKey: key.publicKey };
  }

  function tunnelCurrent(deviceId: string, target: SshDeviceTargetRecord): boolean {
    return target.endpoint?.transport !== 'tunnel' || ports.tunnels.port(deviceId) === target.endpoint.port;
  }

  function hasFakeIpDirectEndpoint(target: SshDeviceTargetRecord): boolean {
    return target.endpoint?.transport === 'direct' && isBenchmarkFakeIp(target.endpoint.hostname);
  }

  function tunnelWanted(deviceId: string, port: number): boolean {
    const target = record?.targets[deviceId];
    return running.has(deviceId) || (active && !!target && target.status === 'ready' && target.hostAdded && !target.userDeleted
      && !target.needsUpdateVersion && !ports.controlDisabled(deviceId) && target.endpoint?.transport === 'tunnel' && target.endpoint.port === port);
  }

  function syncTunnels(): void {
    ports.tunnels.retain(tunnelWanted);
  }

  function restoreTunnels(startup?: Captured): void {
    for (const [deviceId, target] of Object.entries(record?.targets ?? {})) {
      if (target.userDeleted) continue;
      if (ports.peer(deviceId)?.desktop && ports.controlDisabled(deviceId)) {
        if (!controlOff.has(deviceId)) { controlOff.add(deviceId); changed(); }
        continue;
      }
      if (target.status === 'ready' && target.hostAdded && !running.has(deviceId)
        && !controlOff.has(deviceId) && (!tunnelCurrent(deviceId, target) || hasFakeIpDirectEndpoint(target))) {
        if (startup) refreshInBackground(deviceId, startup.generation);
        else schedule(deviceId, { kind: 'refresh' });
      }
    }
  }

  async function placeHost(captured: Captured, deviceId: string, status: SshAccessStatus<SshAccessParsedBlock>, key: DedicatedKey): Promise<void> {
    const endpoint = status.endpoint!;
    const hostKeyAlias = deviceHostKeyAlias(deviceId);
    const hostKey = pinnedHostKey(endpoint.hostKeys);
    const replacingTunnel = record?.targets[deviceId]?.endpoint?.transport === 'tunnel';
    const fingerprint = replacingTunnel && hostKey ? sshKeyFingerprint(hostKey) : undefined;
    const candidates = endpoint.addresses.filter((address) => !isBenchmarkFakeIp(address.host));
    const reachable = await Promise.all(candidates.map(async (address) =>
      (await ports.probeAddress(address.host, endpoint.port, fingerprint)) ? address.host : null));
    assertCurrent(captured);
    const hostname = reachable.find((host): host is string => host !== null);
    const tunnel = !hostname && !!status.transports?.includes('tunnel');
    if (!hostKey || (!hostname && !tunnel)) {
      await patchTarget(captured, deviceId, () => ({ status: 'blocked', blocked: 'UNKNOWN', revision: null, enrolledFingerprint: key.fingerprint }));
      if (hostKey && !hostname) scheduleRetry(deviceId);
      return;
    }
    const target = record?.targets[deviceId];
    const placing = !!target && !target.userDeleted;
    const previous = target?.endpoint?.transport === 'tunnel' ? target.endpoint.port : null;
    const facts: SshDeviceEndpointRecord | null = hostname
      ? { user: endpoint.user, port: endpoint.port, hostname, hostKeys: [...endpoint.hostKeys], transport: 'direct' }
      : placing
        ? { user: endpoint.user, port: await ports.tunnels.ensure(deviceId, previous), hostname: SSH_DEVICE_TUNNEL_HOSTNAME, hostKeys: [...endpoint.hostKeys], transport: 'tunnel' }
        : null;
    assertCurrent(captured);
    if (facts?.transport === 'tunnel') {
      tunnelCandidates.set(deviceId, { hosts: candidates.map(({ host }) => host), port: endpoint.port });
    } else {
      tunnelCandidates.delete(deviceId);
    }
    const ready = { status: 'ready' as const, blocked: null, revision: status.revision, enrolledFingerprint: key.fingerprint, endpoint: facts, needsUpdateVersion: null };
    if (!placing || !facts) {
      await patchTarget(captured, deviceId, () => ready, true);
      return;
    }
    try {
      await updateCindyKnownHosts(ports.homeDir(), [{ hostKeyAlias, hostKeys: facts.hostKeys }], () => assertCurrent(captured));
    } catch (error) {
      if (!(error instanceof KnownHostsFileError)) throw error;
      ports.log.warn(`ssh-access controller could not update cindy_known_hosts: ${error.message}`);
    }
    assertCurrent(captured);
    await writeHost(captured, deviceId, facts, hostKey, ready, key);
  }

  function peerName(deviceId: string): string | null {
    return ports.peer(deviceId)?.name?.trim() || null;
  }

  function nameStale(deviceId: string, target: SshDeviceTargetRecord): boolean {
    const name = peerName(deviceId);
    return target.hostAdded && !target.userDeleted && name !== null && name !== target.displayName;
  }

  async function followRename(captured: Captured, deviceId: string, target: SshDeviceTargetRecord, key: DedicatedKey): Promise<void> {
    const hostKey = target.endpoint ? pinnedHostKey(target.endpoint.hostKeys) : null;
    if (!target.endpoint || !hostKey || target.status !== 'ready' || target.enrolledFingerprint !== key.fingerprint
      || !tunnelCurrent(deviceId, target) || hasFakeIpDirectEndpoint(target)) return;
    await writeHost(captured, deviceId, target.endpoint, hostKey, {}, key);
  }

  async function writeHost(
    captured: Captured,
    deviceId: string,
    facts: SshDeviceEndpointRecord,
    hostKey: string,
    ready: Partial<SshDeviceTargetRecord>,
    key: DedicatedKey,
  ): Promise<void> {
    const hostKeyAlias = deviceHostKeyAlias(deviceId);
    let target = record?.targets[deviceId];
    if (!target || target.userDeleted) return;
    const name = peerName(deviceId);
    const others = () => new Set(Object.entries(record?.targets ?? {})
      .filter(([id, entry]) => id !== deviceId && entry.alias).map(([, entry]) => entry.alias!));
    const spec = (alias: string): DeviceHostSpec => ({
      alias,
      displayName: name ?? alias,
      previousDisplayName: target!.displayName,
      hostname: facts.hostname,
      port: facts.port,
      user: facts.user,
      identityFile: key.privateKeyPath,
      hostKeyAlias,
      userKnownHostsFile: DEVICE_KNOWN_HOSTS_SETTING,
      hostKeyFingerprint: sshKeyFingerprint(hostKey),
    });
    let alias = target.alias;
    if (!alias) {
      const known = await ports.hostAliases();
      alias = await reusableHost(known, hostKeyAlias, key)
        ?? chooseDeviceAlias(name, deviceId, new Set([...known.keys(), ...others()]));
    } else if (target.hostAdded && name) {
      const taken = new Set([...(await ports.hostAliases()).keys(), ...others()]);
      taken.delete(alias);
      assertCurrent(captured);
      const desired = chooseDeviceAlias(name, deviceId, taken);
      if (desired !== alias) {
        const moved = await ports.renameHost(alias, spec(desired));
        assertCurrent(captured);
        if (moved === 'renamed') {
          ports.log.info(`ssh-access controller: the host for ${deviceId.slice(0, 8)} follows the device's new name`);
          alias = desired;
          await patchTarget(captured, deviceId, () => ({ alias: desired }));
        } else if (moved === 'in-use') {
          ports.log.info(`ssh-access controller: remote sessions still use the host for ${deviceId.slice(0, 8)}; keeping its alias`);
        }
      }
    }
    assertCurrent(captured);
    target = record?.targets[deviceId] ?? target;
    let outcome = await ports.upsertHost(spec(alias), { expectPresent: target.hostAdded });
    if (outcome === 'alias-taken' && !target.hostAdded) {
      alias = chooseDeviceAlias(name, deviceId, new Set([...(await ports.hostAliases()).keys(), ...others(), alias]));
      outcome = await ports.upsertHost(spec(alias), { expectPresent: false });
    }
    assertCurrent(captured);
    if (outcome === 'missing' || outcome === 'alias-taken') {
      ports.log.info(`ssh-access controller: the host for ${deviceId.slice(0, 8)} was deleted by the person; not adding it back`);
      await patchTarget(captured, deviceId, () => ({ ...ready, userDeleted: true, hostAdded: false }));
      return;
    }
    await patchTarget(captured, deviceId, () => ({ ...ready, alias, hostAdded: true, displayName: name ?? alias }));
    assertCurrent(captured);
    await ports.afterHostPublished?.();
  }

  async function reusableHost(known: ReadonlyMap<string, string | null>, hostKeyAlias: string, key: DedicatedKey): Promise<string | null> {
    let orphaned: string | null = null;
    for (const [alias, pinned] of known) {
      if (pinned !== hostKeyAlias) continue;
      const file = await ports.hostIdentityFile(alias);
      if (file === key.privateKeyPath) return alias;
      if (!orphaned && (!file || !(await ports.keyFileExists(file)))) orphaned = alias;
    }
    return orphaned;
  }

  async function recheckHostKeys(captured: Captured): Promise<void> {
    const listed = Object.entries(record?.targets ?? {})
      .filter(([, target]) => target.status === 'ready' && target.hostAdded && !target.userDeleted && target.alias);
    const dir = ports.keyDir();
    if (!listed.length || !dir) return;
    const key = await loadDedicatedKey(dir, () => assertCurrent(captured));
    assertCurrent(captured);
    if (!key) return;
    for (const [deviceId, target] of listed) {
      const file = await ports.hostIdentityFile(target.alias!);
      assertCurrent(captured);
      if (file && file !== key.privateKeyPath && !(await ports.keyFileExists(file))) {
        ports.log.info(`ssh-access controller: the host for ${deviceId.slice(0, 8)} names a key that is gone; writing this computer's key`);
        keyRepairs.add(deviceId);
        refreshInBackground(deviceId, captured.generation);
      }
    }
  }

  async function processTarget(deviceId: string, trigger: Trigger, captured: Captured): Promise<void> {
    const loaded = await loadRecord(captured);
    if (!loaded || !ports.peer(deviceId)?.desktop) return;
    const repairing = keyRepairs.delete(deviceId);
    const announce = trigger.kind === 'announce' ? trigger.announce : null;
    let target: SshDeviceTargetRecord | undefined = loaded.targets[deviceId];
    if (trigger.kind === 'rename') {
      if (!target || !nameStale(deviceId, target) || target.needsUpdateVersion || ports.controlDisabled(deviceId)) return;
      if (target.status !== 'ready' || !hasFakeIpDirectEndpoint(target)) {
        await followRename(captured, deviceId, target, await ensureKey(captured, deviceId));
        return;
      }
    }
    if (announce) lastAnnounce.set(deviceId, announce);
    if (target?.needsUpdateVersion) {
      const version = versions.get(deviceId);
      if (!announce && (!version || version === target.needsUpdateVersion)) return;
      await patchTarget(captured, deviceId, () => ({ needsUpdateVersion: null }));
    }
    if (announce && !announce.enabled) {
      if (target && target.status !== 'off') await patchTarget(captured, deviceId, () => ({ status: 'off', blocked: null, revision: null }));
      return;
    }
    if (!target && !announce) return;
    if (target?.userDeleted && announce) {
      if (target.status !== 'pending' && target.status !== 'ready') await patchTarget(captured, deviceId, () => ({ status: 'pending' }));
      return;
    }
    if (ports.controlDisabled(deviceId)) {
      if (!controlOff.has(deviceId)) { controlOff.add(deviceId); changed(); }
      return;
    }
    if (controlOff.delete(deviceId)) changed();
    if (!target) target = (await patchTarget(captured, deviceId, () => ({}), true)).targets[deviceId];
    if (!target) return;
    const key = await ensureKey(captured, deviceId);
    const stale = target.enrolledFingerprint !== key.fingerprint;
    if (announce && announce.authorized && !stale && !repairing && announce.revision === target.revision
      && target.status === 'ready' && target.hostAdded && tunnelCurrent(deviceId, target) && !hasFakeIpDirectEndpoint(target)) {
      const endpoint = target.endpoint;
      const candidates = tunnelCandidates.get(deviceId);
      let reuse = false;
      if (endpoint?.transport === 'direct') {
        reuse = await ports.probeAddress(endpoint.hostname, endpoint.port);
      } else if (endpoint && candidates) {
        const hostKey = pinnedHostKey(endpoint.hostKeys);
        if (hostKey) {
          const fingerprint = sshKeyFingerprint(hostKey);
          const matches = await Promise.all(candidates.hosts.map((host) => ports.probeAddress(host, candidates.port, fingerprint)));
          reuse = !matches.some(Boolean);
        }
      }
      assertCurrent(captured);
      if (reuse) {
        if (nameStale(deviceId, target)) await followRename(captured, deviceId, target, key);
        return;
      }
    }
    let enrolled = !!announce && (!announce.authorized || stale);
    let status = await call(captured, deviceId, enrolled ? enrollRequest(key) : { action: 'status' });
    if (!status) return;
    if (!enrolled && status.enabled && !status.blocked && (!status.authorized || stale)) {
      enrolled = true;
      status = await call(captured, deviceId, enrollRequest(key));
      if (!status) return;
    }
    const confirmed = enrolled && status.authorized ? { enrolledFingerprint: key.fingerprint } : {};
    if (!status.enabled) {
      resetRetries(deviceId);
      await patchTarget(captured, deviceId, () => ({ status: 'off', blocked: null, revision: null }));
    } else if (status.blocked) {
      resetRetries(deviceId);
      await patchTarget(captured, deviceId, () => ({ status: 'blocked', blocked: status!.blocked, revision: null, ...confirmed }));
    } else if (!status.authorized) {
      resetRetries(deviceId);
      await patchTarget(captured, deviceId, () => ({ status: 'pending', revision: null }));
    } else if (!status.endpoint) {
      resetRetries(deviceId);
      await patchTarget(captured, deviceId, () => ({ status: 'blocked', blocked: 'UNKNOWN', revision: null, ...confirmed }));
    } else {
      await placeHost(captured, deviceId, status, key);
      if (record?.targets[deviceId]?.status === 'ready') resetRetries(deviceId);
    }
  }

  function schedule(deviceId: string, trigger: Trigger): void {
    if (running.has(deviceId)) {
      if (trigger.kind !== 'rename' || !pending.has(deviceId)) pending.set(deviceId, trigger);
      return;
    }
    const captured = capture();
    if (!captured) return;
    const process = () => processTarget(deviceId, trigger, captured);
    const run = (ports.runForPeer ? ports.runForPeer(deviceId, process) : process())
      .catch((error: unknown) => {
        if (error instanceof AccountChangedError) {
          if (ports.enqueueRetry && active && generation === captured.generation) scheduleRetry(deviceId);
          return;
        }
        ports.log.warn(`ssh-access controller (${deviceId.slice(0, 8)}) failed: ${error instanceof Error ? error.message : String(error)}`);
        if (isCurrent(captured)) scheduleRetry(deviceId);
      })
      .finally(() => {
        running.delete(deviceId);
        syncTunnels();
        const next = pending.get(deviceId);
        pending.delete(deviceId);
        if (next && isCurrent(captured)) schedule(deviceId, next);
      });
    running.set(deviceId, run);
  }

  function view(deviceId: string, target: SshDeviceTargetRecord): SshDeviceHostView {
    const unavailable = target.status === 'off' || target.status === 'blocked' || target.status === 'revoked' || target.status === 'removed';
    const state: SshDeviceHostView['state'] = target.needsUpdateVersion ? 'needs-update'
      : target.userDeleted ? 'user-deleted'
        : controlOff.has(deviceId) ? 'control-off'
          : unavailable ? 'unavailable'
            : target.status === 'ready' && target.hostAdded && tunnelCurrent(deviceId, target) ? 'ready'
              : target.status === 'error' ? 'error' : 'pending';
    return {
      deviceId,
      alias: target.alias,
      hostId: target.hostAdded ? target.alias : null,
      state,
      reason: state === 'unavailable' ? target.status as NonNullable<SshDeviceHostView['reason']> : null,
      blocked: state === 'unavailable' && target.status === 'blocked' ? target.blocked : null,
    };
  }

  async function readState(): Promise<SshDeviceHostView[]> {
    const captured = capture();
    if (!captured) return [];
    try {
      const loaded = await loadRecord(captured);
      return loaded ? Object.entries(loaded.targets).map(([deviceId, target]) => view(deviceId, target)) : [];
    } catch (error) {
      if (error instanceof AccountChangedError) return [];
      throw error;
    }
  }

  function background(task: (captured: Captured) => Promise<unknown>): void {
    const captured = capture();
    if (!captured) return;
    const run = (async () => {
      if (await loadRecord(captured)) await task(captured);
    })().catch((error: unknown) => {
      if (!(error instanceof AccountChangedError)) {
        ports.log.warn(`ssh-access controller record update failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }).finally(() => {
      backgroundTasks.delete(run);
      syncTunnels();
    });
    backgroundTasks.add(run);
  }

  return {
    activate(): void {
      active = true;
      background(async (captured) => {
        changed();
        await recheckHostKeys(captured);
        restoreTunnels(captured);
      });
    },
    deactivate(): void {
      active = false;
      generation += 1;
      ports.tunnels.retain(() => false);
      pending.clear();
      clearRetries();
      controlOff.clear();
      keyRepairs.clear();
      lastAnnounce.clear();
      tunnelCandidates.clear();
      keyReady = null;
    },
    receiveAnnounce(deviceId: string, payload: unknown): void {
      const announce = parseSshAccessAnnounce(payload);
      if (!active || !announce || !ports.peer(deviceId)?.desktop) return;
      resetRetries(deviceId);
      schedule(deviceId, { kind: 'announce', announce });
    },
    notePeerVersion(deviceId: string, version: string | undefined): void {
      if (active && keyRepairs.has(deviceId) && ports.peer(deviceId)?.desktop) schedule(deviceId, { kind: 'refresh' });
      if (!active || !version || versions.get(deviceId) === version) return;
      versions.set(deviceId, version);
      const marked = record?.targets[deviceId]?.needsUpdateVersion;
      if (marked && marked !== version) schedule(deviceId, { kind: 'refresh' });
    },
    peerRenamed(deviceId: string): void {
      const target = record?.targets[deviceId];
      if (active && target && nameStale(deviceId, target)) schedule(deviceId, { kind: 'rename' });
    },
    noteDeviceList(deviceIds: readonly string[]): void {
      const present = new Set(deviceIds);
      background(async (captured) => {
        for (const [deviceId, target] of Object.entries(record?.targets ?? {})) {
          const gone = !present.has(deviceId);
          if (gone && target.status !== 'removed') {
            await patchTarget(captured, deviceId, () => ({ status: 'removed', blocked: null, revision: null }));
          } else if (!gone && target.status === 'removed') {
            await patchTarget(captured, deviceId, () => ({ status: 'pending' }));
          }
        }
      });
    },
    revokedBy(deviceId: string): void {
      background(async (captured) => {
        if (record?.targets[deviceId] && record.targets[deviceId]!.status !== 'revoked') {
          await patchTarget(captured, deviceId, () => ({ status: 'revoked', blocked: null, revision: null }));
        }
      });
    },
    settingsChanged(): void {
      if (!active) return;
      for (const deviceId of [...controlOff]) {
        if (ports.controlDisabled(deviceId)) continue;
        const announce = lastAnnounce.get(deviceId);
        schedule(deviceId, announce ? { kind: 'announce', announce } : { kind: 'refresh' });
        controlOff.delete(deviceId);
        changed();
      }
      syncTunnels();
      restoreTunnels();
    },
    hostRemovedByUser(hostId: string): void {
      background(async (captured) => {
        const entry = Object.entries(record?.targets ?? {}).find(([, target]) => target.alias === hostId && target.hostAdded);
        if (entry) await patchTarget(captured, entry[0], () => ({ userDeleted: true, hostAdded: false }));
      });
    },
    async restoreHost(deviceId: string, check?: () => void, scopeCheck?: () => void): Promise<SshDeviceHostView[]> {
      check?.();
      scopeCheck?.();
      const captured = capture();
      if (!captured) return [];
      const scopeGuard = () => { scopeCheck?.(); assertCurrent(captured); };
      const current = () => { check?.(); scopeGuard(); };
      const loaded = await loadRecord(captured);
      current();
      if (loaded?.targets[deviceId]?.userDeleted) {
        await patchTarget(captured, deviceId, () => ({ userDeleted: false, hostAdded: false, revision: null }), false, current, scopeGuard);
        scopeGuard();
        resetRetries(deviceId);
        schedule(deviceId, { kind: 'refresh' });
      }
      current();
      const result = await readState();
      current();
      return result;
    },
    readState,
    deviceHostFor(hostId: string): { deviceId: string; available: boolean } | null {
      for (const [deviceId, target] of Object.entries(record?.targets ?? {})) {
        if (target.alias === hostId && target.hostAdded) {
          return {
            deviceId,
            available: target.status === 'ready' && !target.needsUpdateVersion && !controlOff.has(deviceId) && tunnelCurrent(deviceId, target),
          };
        }
      }
      return null;
    },
    async idle(): Promise<void> {
      while (running.size || backgroundTasks.size) await Promise.allSettled([...running.values(), ...backgroundTasks]);
    },
  };
}
