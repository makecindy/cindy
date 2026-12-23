import { PLUGIN_SYNC_MAX_BYTES } from '@cindy/device-link';
export { PLUGIN_SYNC_CHANNEL } from '@cindy/device-link';
import { randomUUID } from 'node:crypto';
import type { InstalledGhost } from '../../shared/ghost.js';
import { ghostInstallApprovalToken } from '../../shared/ghost.js';
import { installedGhostStoragePart, pluginAutomationHostKey } from '../../shared/pluginIdentity.js';
import {
  encryptDeviceSyncBytes,
  decryptDeviceSyncBytes,
  isValidDeviceSyncPublicKey,
} from '../device-sync-keys/crypto.js';
import type { DeviceSyncKeyStore } from '../device-sync-keys/keyStoreCore.js';

const MAX_BYTES = PLUGIN_SYNC_MAX_BYTES;
const TIMEOUT_MS = 30_000;
const TIMEOUT_BACKOFF_THRESHOLD = 2;
const TIMEOUT_BACKOFF_BASE_MS = 30_000;
const TIMEOUT_BACKOFF_MAX_MS = 10 * 60_000;
const MAX_GLOBAL_IN_FLIGHT = 32;
const MAX_PER_PLUGIN_DATA_IN_FLIGHT = 4;
const MAX_PER_PLUGIN_HOST_IN_FLIGHT = 2;
const peerTag = (peer: string) => peer.slice(0, 8);
const timeoutKey = (instance: string, peer: string) => `${instance}\0${peer}`;
type Identity = { namespace: string | null; id: string };
type Packet = {
  version: 1;
  id: string;
  plugin: Identity;
} & ({ kind: 'request' | 'response'; data: unknown } | { kind: 'busy' });
export interface PluginSyncTransport {
  self(): string | null;
  peers(): Array<{ deviceId: string; deviceName: string }>;
  allowed(peer: string): boolean;
  send(peer: string, frame: unknown): void;
}
export interface AutomationHostSelectionChoice {
  revision: number;
  useThisDevice: boolean;
  targetDeviceId?: string;
  targetDeviceName?: string | null;
  clearAnyDevice?: boolean;
}
export function supportsPluginAutomationHost(ghost: InstalledGhost | null): boolean {
  return Boolean(
    ghost && (
      ghost.manifest.agent?.schedule === true ||
      ghost.manifest.launch === 'resident' ||
      ghost.manifest.node?.lifecycle === 'resident' ||
      ghost.manifest.agent?.tasks === true ||
      ghost.manifest.agent?.targets === true
    ),
  );
}
interface Deps {
  scope(): string;
  automationHost?(ghost: InstalledGhost, key: string, choice: AutomationHostSelectionChoice | null, current: () => boolean): Promise<unknown>;
  keys: Pick<
    DeviceSyncKeyStore,
    'prepare' | 'getIdentity' | 'getPeerPublicKey' | 'pinPeerPublicKey'
  >;
  getGhost(id: string): InstalledGhost | null;
  listGhosts(): InstalledGhost[];
  deliver(ghost: InstalledGhost, message: unknown, isCurrent: () => boolean): Promise<boolean>;
  log?: {
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}
type HostRequest = {
  instance: string;
  selecting: boolean;
  current(): boolean;
  promise: Promise<unknown>;
};
type Pending = {
  peer: string;
  plugin: Identity;
  instance: string;
  current(): boolean;
  finish(value: unknown): void;
  timer: ReturnType<typeof setTimeout>;
};
type Incoming = {
  peer: string;
  packet: Packet;
  instance: string;
  current(): boolean;
  timer: ReturnType<typeof setTimeout>;
};
const error = (code: string) => ({ ok: false, errorCode: code });
const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const same = (a: Identity, b: Identity) => a.id === b.id && a.namespace === b.namespace;
function identity(ghost: InstalledGhost | null): Identity | null {
  if (
    !ghost?.enabled ||
    ghost.approval.state !== 'approved' ||
    ghost.manifest.deviceSync !== true ||
    ghost.namespaceState !== 'confirmed' ||
    ghost.namespace === undefined
  )
    return null;
  return { id: ghost.manifest.id, namespace: ghost.namespace };
}

export class PluginDeviceSync {
  private transport: PluginSyncTransport | null = null;
  private active = false;
  private generation = 0;
  private scope = '';
  private readonly pending = new Map<string, Pending>();
  private readonly incoming = new Map<string, Incoming>();
  private readonly hostRequests = new Set<HostRequest>();
  private readonly keyReplies = new Map<string, number>();
  private readonly keyMismatches = new Set<string>();
  private readonly receiving = new Map<string, Promise<void>>();
  private receivingCount = 0;
  private readonly epochs = new Map<string, number>();
  private readonly peerEpochs = new Map<string, number>();
  private readonly mutations = new Map<string, number>();
  private readonly peerTimeouts = new Map<string, { count: number; until: number }>();
  constructor(private readonly deps: Deps) {}
  private clearTimeoutsForInstance(instance: string): void {
    const prefix = `${instance}\0`;
    for (const key of this.peerTimeouts.keys()) {
      if (key.startsWith(prefix)) this.peerTimeouts.delete(key);
    }
  }
  private clearTimeoutsForPeer(peer: string): void {
    const suffix = `\0${peer}`;
    for (const key of this.peerTimeouts.keys()) {
      if (key.endsWith(suffix)) this.peerTimeouts.delete(key);
    }
  }
  private recordTimeout(instance: string, peer: string): { count: number; backoffMs: number } {
    const key = timeoutKey(instance, peer);
    const count = (this.peerTimeouts.get(key)?.count ?? 0) + 1;
    const backoffMs = count >= TIMEOUT_BACKOFF_THRESHOLD
      ? Math.min(TIMEOUT_BACKOFF_MAX_MS, TIMEOUT_BACKOFF_BASE_MS * 2 ** (count - TIMEOUT_BACKOFF_THRESHOLD))
      : 0;
    this.peerTimeouts.set(key, { count, until: backoffMs > 0 ? Date.now() + backoffMs : 0 });
    return { count, backoffMs };
  }
  private isBackedOff(instance: string, peer: string): boolean {
    const state = this.peerTimeouts.get(timeoutKey(instance, peer));
    return state !== undefined && state.until > Date.now();
  }
  connect(transport: PluginSyncTransport): void {
    this.reset();
    this.transport = transport;
  }
  setActive(active: boolean): void {
    if (!active || this.scope !== this.deps.scope()) this.reset();
    this.active = active;
  }
  reset(): void {
    this.generation++;
    this.active = false;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.finish(error('SYNC_RESULT_UNKNOWN'));
    }
    for (const p of this.incoming.values()) clearTimeout(p.timer);
    this.pending.clear();
    this.incoming.clear();
    this.keyReplies.clear();
    this.keyMismatches.clear();
    this.peerEpochs.clear();
    this.peerTimeouts.clear();
    this.receiving.clear();
    this.receivingCount = 0;
    this.scope = this.deps.scope();
  }
  invalidate(instance: string): void {
    this.epochs.set(instance, (this.epochs.get(instance) ?? 0) + 1);
    this.clearTimeoutsForInstance(instance);
    for (const [id, p] of this.pending)
      if (p.instance === instance) {
        clearTimeout(p.timer);
        this.pending.delete(id);
        p.finish(error('SYNC_RESULT_UNKNOWN'));
      }
    for (const [id, p] of this.incoming)
      if (p.instance === instance) {
        clearTimeout(p.timer);
        this.incoming.delete(id);
      }
  }
  beginMutation(instance: string): () => void {
    this.mutations.set(instance, (this.mutations.get(instance) ?? 0) + 1);
    this.invalidate(instance);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (this.mutations.get(instance) ?? 1) - 1;
      if (remaining) this.mutations.set(instance, remaining);
      else this.mutations.delete(instance);
      this.invalidate(instance);
    };
  }
  invalidatePeer(peer: string): void {
    this.peerEpochs.set(peer, (this.peerEpochs.get(peer) ?? 0) + 1);
    this.keyReplies.delete(peer);
    this.keyMismatches.delete(peer);
    this.clearTimeoutsForPeer(peer);
    for (const [id, p] of this.pending) if (p.peer === peer) {
      clearTimeout(p.timer); this.pending.delete(id); p.finish(error('SYNC_RESULT_UNKNOWN'));
    }
    for (const [id, p] of this.incoming) if (p.peer === peer) {
      clearTimeout(p.timer); this.incoming.delete(id);
    }
  }
  private capturePeer(peer: string): () => boolean {
    const epoch = this.peerEpochs.get(peer) ?? 0;
    return () => epoch === (this.peerEpochs.get(peer) ?? 0) && this.transport?.allowed(peer) === true;
  }
  private capture(instance: string): (() => boolean) | null {
    const ghost = this.deps.getGhost(instance);
    if (this.mutations.has(instance) || !identity(ghost)) return null;
    const epoch = this.epochs.get(instance) ?? 0;
    const plugin = identity(ghost)!;
    const approval = ghostInstallApprovalToken(ghost!.approval);
    const scope = this.deps.scope(),
      generation = this.generation;
    return () => {
      const current = this.deps.getGhost(instance);
      return (
        this.active &&
        !this.mutations.has(instance) &&
        generation === this.generation &&
        epoch === (this.epochs.get(instance) ?? 0) &&
        scope === this.deps.scope() &&
        !!identity(current) &&
        same(identity(current)!, plugin) &&
        ghostInstallApprovalToken(current!.approval) === approval
      );
    };
  }
  private atDataCapacity(instance: string): boolean {
    return this.pending.size + this.incoming.size + this.hostRequests.size >= MAX_GLOBAL_IN_FLIGHT ||
      [...this.pending.values(), ...this.incoming.values()].filter(p => p.instance === instance).length >= MAX_PER_PLUGIN_DATA_IN_FLIGHT;
  }
  private atHostCapacity(instance: string): boolean {
    return this.pending.size + this.incoming.size + this.hostRequests.size >= MAX_GLOBAL_IN_FLIGHT ||
      [...this.hostRequests].filter(p => p.instance === instance).length >= MAX_PER_PLUGIN_HOST_IN_FLIGHT;
  }
  private handleHostRequest(ghost: InstalledGhost, instance: string, key: string,
    choice: AutomationHostSelectionChoice | null, current: () => boolean): Promise<unknown> {
    const active = [...this.hostRequests].find(r => r.instance === instance && r.current());
    if (active?.selecting) return Promise.resolve(error('SYNC_BUSY'));
    if (active && !choice) return active.promise;
    if (this.atHostCapacity(instance)) return Promise.resolve(error('SYNC_BUSY'));
    if (active) active.current = () => false;
    const request: HostRequest = { instance, selecting: !!choice, current, promise: Promise.resolve() };
    this.hostRequests.add(request);
    request.promise = (async () => {
      try {
        const result = await this.deps.automationHost!(ghost, key, choice, () => request.current());
        return request.current() ? result : error('SYNC_RESULT_UNKNOWN');
      } catch {
        return error('AUTOMATION_HOST_UNAVAILABLE');
      } finally {
        this.hostRequests.delete(request);
      }
    })();
    return request.promise;
  }
  async handle(instance: string, raw: unknown): Promise<unknown> {
    if (this.scope !== this.deps.scope()) this.reset();
    const plugin = identity(this.deps.getGhost(instance));
    if (!plugin || this.mutations.has(instance)) return error('SYNC_NOT_ALLOWED');
    if (!record(raw)) return error('INVALID_PARAMS');
    if (raw.op === 'status')
      return {
        ok: true,
        version: 1,
        online: this.active,
        peers: this.active ? (this.transport?.peers() ?? []) : [],
        maxBytes: MAX_BYTES,
      };
    if (raw.op === 'automationHost' || raw.op === 'selectAutomationHost') {
      const ghost = this.deps.getGhost(instance);
      if (!supportsPluginAutomationHost(ghost) || !this.deps.automationHost) return error('UNSUPPORTED_CAPABILITY');
      const current = this.capture(instance);
      if (!current?.()) return error('SYNC_OFFLINE');
      const key = pluginAutomationHostKey(plugin.namespace, plugin.id);
      let choice: AutomationHostSelectionChoice | null = null;
      if (raw.op === 'selectAutomationHost') {
        if (typeof raw.revision !== 'number' || !Number.isSafeInteger(raw.revision) || raw.revision < 0 || typeof raw.useThisDevice !== 'boolean') {
          return error('INVALID_PARAMS');
        }
        const targetDeviceId = raw.targetDeviceId;
        if (targetDeviceId !== undefined && (raw.useThisDevice || typeof targetDeviceId !== 'string' ||
          targetDeviceId.length < 1 || targetDeviceId.length > 128 || targetDeviceId.includes('\0') || /[\uD800-\uDFFF]/u.test(targetDeviceId))) {
          return error('INVALID_PARAMS');
        }
        const clearAnyDevice = raw.clearAnyDevice;
        if (clearAnyDevice !== undefined && (typeof clearAnyDevice !== 'boolean' || (clearAnyDevice && (raw.useThisDevice || targetDeviceId !== undefined)))) {
          return error('INVALID_PARAMS');
        }
        const targetDeviceName = typeof targetDeviceId === 'string'
          ? (this.transport?.peers().find(p => p.deviceId === targetDeviceId)?.deviceName ?? null)
          : undefined;
        choice = {
          revision: raw.revision,
          useThisDevice: raw.useThisDevice,
          ...(typeof targetDeviceId === 'string' ? { targetDeviceId, targetDeviceName } : {}),
          ...(clearAnyDevice ? { clearAnyDevice: true } : {}),
        };
      }
      return this.handleHostRequest(ghost!, instance, key, choice, current);
    }
    if (raw.op === 'reply') {
      const p = typeof raw.requestId === 'string' ? this.incoming.get(raw.requestId) : null;
      if (!p || p.instance !== instance) {
        this.deps.log?.warn('plugin-sync reply expired', { instance, reason: 'missing_request' });
        return error('SYNC_REQUEST_EXPIRED');
      }
      this.incoming.delete(raw.requestId as string);
      clearTimeout(p.timer);
      if (!p.current() || !this.transport?.allowed(p.peer)) {
        this.deps.log?.warn('plugin-sync reply expired', { instance, peer: peerTag(p.peer), reason: 'stale_or_disallowed' });
        return error('SYNC_REQUEST_EXPIRED');
      }
      try {
        this.send(p.peer, { ...p.packet, kind: 'response', data: raw.data });
        return { ok: true };
      } catch {
        this.deps.log?.warn('plugin-sync reply send failed', {
          instance,
          peer: peerTag(p.peer),
        });
        return error('SYNC_RESULT_UNKNOWN');
      }
    }
    if (raw.op !== 'request' || typeof raw.peer !== 'string') return error('INVALID_PARAMS');
    const pluginCurrent = this.capture(instance),
      peer = raw.peer,
      peerCurrent = this.capturePeer(peer);
    const current = () => pluginCurrent?.() === true && peerCurrent();
    if (!current()) return error('SYNC_OFFLINE');
    if (this.keyMismatches.has(peer)) return error('SYNC_KEY_MISMATCH');
    if (this.atDataCapacity(instance)) return error('SYNC_BUSY');
    if (this.isBackedOff(instance, peer)) return error('SYNC_RESULT_UNKNOWN');
    try {
      await this.deps.keys.prepare();
      if (!current() || !this.transport?.allowed(peer)) return error('SYNC_OFFLINE');
      if (this.keyMismatches.has(peer)) return error('SYNC_KEY_MISMATCH');
      if (this.atDataCapacity(instance)) return error('SYNC_BUSY');
      if (this.isBackedOff(instance, peer)) return error('SYNC_RESULT_UNKNOWN');
      if (!this.deps.keys.getPeerPublicKey(peer)) {
        this.transport.send(peer, {
          version: 1,
          kind: 'key',
          publicKey: this.deps.keys.getIdentity().publicKey,
        });
        return error('SYNC_CONNECTING');
      }
      const id = randomUUID();
      return await new Promise((resolve) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          const { count, backoffMs } = this.recordTimeout(instance, peer);
          this.deps.log?.warn('plugin-sync request timed out', {
            instance,
            pluginId: plugin.id,
            peer: peerTag(peer),
            timeoutMs: TIMEOUT_MS,
            consecutiveTimeouts: count,
            ...(backoffMs > 0 ? { backoffMs } : {}),
          });
          resolve(error('SYNC_RESULT_UNKNOWN'));
        }, TIMEOUT_MS);
        timer.unref?.();
        this.pending.set(id, { peer, plugin, instance, current, finish: resolve, timer });
        try {
          this.send(peer, { version: 1, kind: 'request', id, plugin, data: raw.data });
        } catch {
          clearTimeout(timer);
          this.pending.delete(id);
          this.deps.log?.warn('plugin-sync request send failed', {
            instance,
            pluginId: plugin.id,
            peer: peerTag(peer),
          });
          resolve(error('SYNC_RESULT_UNKNOWN'));
        }
      });
    } catch {
      this.deps.log?.warn('plugin-sync secure storage prepare failed', {
        instance,
        peer: peerTag(peer),
      });
      return error('SYNC_SECURE_STORAGE_UNAVAILABLE');
    }
  }
  private send(peer: string, packet: Packet): void {
    const self = this.transport?.self(),
      key = this.deps.keys.getPeerPublicKey(peer);
    if (!self || !key || !this.active || !this.transport?.allowed(peer))
      throw new Error('unavailable');
    const bytes = Buffer.from(JSON.stringify(packet));
    if (bytes.length > MAX_BYTES) throw new Error('packet too large');
    const transferId = `plugin-sync:${randomUUID()}`;
    const enc = encryptDeviceSyncBytes(bytes, this.deps.keys.getIdentity().privateKey, key, {
      srcDeviceId: self,
      dstDeviceId: peer,
      transferId,
      totalChunks: 1,
    });
    this.transport.send(peer, {
      version: 1,
      kind: 'data',
      transferId,
      iv: enc.iv,
      tag: enc.tag,
      data: enc.ciphertext.toString('base64'),
    });
  }
  async receive(peer: string, raw: unknown): Promise<void> {
    if (
      !this.active ||
      !this.transport?.allowed(peer) ||
      this.scope !== this.deps.scope() ||
      !record(raw) ||
      raw.version !== 1
    )
      return;
    if (this.receivingCount >= 64 ||
      (raw.kind !== 'key' && raw.kind !== 'data') ||
      (raw.kind === 'data' && (typeof raw.data !== 'string' || raw.data.length > Math.ceil(MAX_BYTES / 3) * 4)) ||
      (raw.kind === 'key' && !isValidDeviceSyncPublicKey(raw.publicKey))) return;
    const generation = this.generation,
      scope = this.deps.scope(),
      receivedAt = Date.now(),
      peerCurrent = this.capturePeer(peer);
    let expired = false;
    const current = () =>
      !expired && this.active &&
      generation === this.generation &&
      scope === this.deps.scope() &&
      Date.now() - receivedAt < TIMEOUT_MS &&
      peerCurrent();
    const previous = this.receiving.get(peer);
    let release!: () => void;
    const turn = new Promise<void>((resolve) => { release = resolve; });
    this.receiving.set(peer, turn);
    this.receivingCount++;
    let deadlineTimer!: ReturnType<typeof setTimeout>;
    let incomingId: string | undefined;
    const deadline = new Promise<never>((_, reject) => {
      deadlineTimer = setTimeout(() => {
        expired = true;
        reject(new Error('sync frame expired'));
      }, Math.max(0, receivedAt + TIMEOUT_MS - Date.now()));
      deadlineTimer.unref?.();
    });
    const wait = <T>(work: Promise<T>): Promise<T> => Promise.race([work, deadline]);
    let stage: 'admission' | 'key_prepare' | 'key_reply' | 'decrypt' | 'decode' | 'dispatch' = 'admission';
    try {
      const targets = raw.kind === 'data' ? this.deps.listGhosts().flatMap(ghost => {
        const plugin = identity(ghost), instance = installedGhostStoragePart(ghost);
        const valid = this.capture(instance);
        return plugin && valid ? [{ ghost, plugin, instance, valid }] : [];
      }) : [];
      await wait(Promise.resolve(previous));
      if (!current()) return;
      stage = 'key_prepare';
      await wait(this.deps.keys.prepare());
      if (!current()) return;
      if (raw.kind === 'key') {
        if (!isValidDeviceSyncPublicKey(raw.publicKey)) return;
        stage = 'key_reply';
        try {
          await wait(this.deps.keys.pinPeerPublicKey(peer, raw.publicKey));
        } catch {
          if (!current()) return;
          const existingPin = this.deps.keys.getPeerPublicKey(peer);
          if (existingPin && existingPin !== raw.publicKey) {
            this.keyMismatches.add(peer);
            this.deps.log?.warn('plugin-sync peer key mismatch (TOFU pin rejected)', {
              peer: peerTag(peer),
            });
          } else {
            this.deps.log?.warn('plugin-sync peer key pin failed', {
              peer: peerTag(peer),
            });
          }
          return;
        }
        if (!current()) return;
        this.keyMismatches.delete(peer);
        if (Date.now() - (this.keyReplies.get(peer) ?? 0) > 5000) {
          this.keyReplies.set(peer, Date.now());
          this.transport!.send(peer, {
            version: 1,
            kind: 'key',
            publicKey: this.deps.keys.getIdentity().publicKey,
          });
        }
        return;
      }
      const self = this.transport?.self(),
        key = this.deps.keys.getPeerPublicKey(peer);
      if (
        raw.kind !== 'data' ||
        !self ||
        !key ||
        typeof raw.transferId !== 'string' ||
        !/^plugin-sync:[a-f0-9-]{36}$/.test(raw.transferId) ||
        typeof raw.data !== 'string' ||
        raw.data.length > Math.ceil(MAX_BYTES / 3) * 4 ||
        typeof raw.iv !== 'string' ||
        typeof raw.tag !== 'string'
      )
        return;
      stage = 'decrypt';
      const bytes = decryptDeviceSyncBytes(
        { ciphertext: Buffer.from(raw.data, 'base64'), iv: raw.iv, tag: raw.tag },
        this.deps.keys.getIdentity().privateKey,
        key,
        { srcDeviceId: peer, dstDeviceId: self, transferId: raw.transferId, totalChunks: 1 },
      );
      stage = 'decode';
      const p: unknown = JSON.parse(bytes.toString('utf8'));
      if (
        !record(p) ||
        p.version !== 1 ||
        typeof p.id !== 'string' ||
        !/^[a-f0-9-]{36}$/.test(p.id) ||
        !record(p.plugin) ||
        typeof p.plugin.id !== 'string' ||
        !(p.plugin.namespace === null || typeof p.plugin.namespace === 'string')
      )
        return;
      stage = 'dispatch';
      const packet = p as unknown as Packet;
      if (p.kind === 'response' || p.kind === 'busy') {
        const pending = this.pending.get(p.id);
        if (
          !pending ||
          pending.peer !== peer ||
          !same(pending.plugin, packet.plugin) ||
          !pending.current()
        )
          return;
        this.pending.delete(p.id);
        clearTimeout(pending.timer);
        this.peerTimeouts.delete(timeoutKey(pending.instance, peer));
        pending.finish(p.kind === 'busy' ? error('SYNC_BUSY') : { ok: true, data: p.data });
      } else if (p.kind === 'request') {
        const target = targets.find(t => same(t.plugin, packet.plugin));
        if (!target) return;
        const { ghost, instance, valid: pluginCurrent } = target;
        if (!pluginCurrent()) return;
        this.peerTimeouts.delete(timeoutKey(instance, peer));
        if (this.atDataCapacity(instance)) {
          this.deps.log?.warn('plugin-sync incoming request rejected: busy', {
            instance,
            pluginId: packet.plugin.id,
            peer: peerTag(peer),
          });
          try {
            this.send(peer, { version: 1, kind: 'busy', id: packet.id, plugin: packet.plugin });
          } catch {
          }
          return;
        }
        const requestId = randomUUID();
        incomingId = requestId;
        const valid = () => current() && pluginCurrent();
        const timer = setTimeout(() => {
          this.incoming.delete(requestId);
          this.deps.log?.warn('plugin-sync incoming request timed out before plugin replied', {
            instance,
            pluginId: packet.plugin.id,
            peer: peerTag(peer),
            timeoutMs: TIMEOUT_MS,
          });
        }, Math.max(0, receivedAt + TIMEOUT_MS - Date.now()));
        timer.unref?.();
        this.incoming.set(requestId, { peer, packet, instance, current: valid, timer });
        if (
          !(await wait(this.deps.deliver(
            ghost,
            {
              type: 'device-sync-request',
              requestId,
              peer,
              data: p.data,
            },
            () => valid() && this.incoming.has(requestId),
          ))) ||
          !valid()
        ) {
          clearTimeout(timer);
          this.incoming.delete(requestId);
        }
      }
    } catch {
      this.deps.log?.warn('plugin-sync incoming frame dropped', {
        peer: peerTag(peer),
        kind: raw.kind,
        stage,
        reason: expired ? 'deadline' : 'failed',
      });
    } finally {
      clearTimeout(deadlineTimer);
      if (incomingId && !current()) {
        const incoming = this.incoming.get(incomingId);
        if (incoming) clearTimeout(incoming.timer);
        this.incoming.delete(incomingId);
      }
      release();
      if (generation === this.generation) {
        this.receivingCount--;
        if (this.receiving.get(peer) === turn) this.receiving.delete(peer);
      }
    }
  }
}
