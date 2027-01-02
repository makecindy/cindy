import { randomUUID } from 'node:crypto';
import {
  DeviceLinkError,
  MAX_REMOTE_PLUGIN_CARDS_PER_DEVICE,
  REMOTE_PLUGIN_CALL_PROTOCOL_VERSION,
  isInFlightDeviceLinkError,
  normalizeRemotePluginCard,
  sanitizeRemotePluginText,
  type RemotePluginCard,
  type RemotePluginCatalogPushFrame,
  type RemotePluginInvokeRequest,
  type RemotePluginReceiptPushFrame,
} from '@cindy/device-link';
import type { CindyGhostInfo } from 'cindy-tools';
import type {
  RemoteGhostApprovalSnapshot,
  RemoteGhostEffectiveToolApproval,
} from '../cindy-brain/remoteGhostCallBase.js';
import { uiText } from '../uiText.js';

export function formatRemotePluginTransportError(err: unknown): { errorCode: string; message: string } {
  const rawMessage = err instanceof Error ? err.message : String(err ?? '');
  const rawCode = err instanceof DeviceLinkError
    ? err.code
    : (err !== null && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : undefined);
  const bracketed = /(?:^|:\s*(?:Error:\s*)?)\[([A-Z0-9_]+)]/.exec(rawMessage)?.[1];
  const code = rawCode && rawCode !== 'IPC_ERROR' ? rawCode : (bracketed ?? rawCode ?? '');

  if (rawMessage.includes('ACCOUNT_OWNER_REQUIRED')) {
    return {
      errorCode: 'PERMISSION_DENIED',
      message: /[^\x00-\x7f]/.test(rawMessage)
        ? rawMessage
        : uiText('remotePluginCall.sessionCallDenied', '当前会话不允许调用同账号其他电脑上的插件。'),
    };
  }

  switch (code) {
    case 'DEVICE_OFFLINE':
      return {
        errorCode: 'REMOTE_UNAVAILABLE',
        message: uiText('remotePluginCall.peerOffline', '目标电脑当前不在线，请确认该电脑已开机并登录同一账号后再试。'),
      };
    case 'ACCESS_REVOKED':
      return {
        errorCode: 'PERMISSION_DENIED',
        message: uiText('remotePluginCall.peerRevoked', '目标电脑已撤销当前设备的远程访问权限。'),
      };
    case 'DEVICE_LINK_CONTROL_DISABLED':
      return {
        errorCode: 'PERMISSION_DENIED',
        message: uiText('remotePluginCall.localControlDisabled', '本机已关闭对目标电脑的远程控制，请在当前设备的 Cindy 设置中重新开启。'),
      };
    case 'PERMISSION_DENIED':
    case 'REMOTE_DISABLED':
      return {
        errorCode: 'PERMISSION_DENIED',
        message: uiText('remotePluginCall.inboundDenied', '目标电脑未开启远程控制或已撤销当前设备访问权限。'),
      };
    case 'CHANNEL_NOT_ALLOWED':
    case 'VERSION_MISMATCH':
    case 'UNSUPPORTED_CAPABILITY':
      return {
        errorCode: 'REMOTE_UNSUPPORTED',
        message: uiText('remotePluginCall.peerVersionUnsupported', '目标电脑的 Cindy 版本暂不支持跨设备插件调用，请先更新目标电脑上的 Cindy。'),
      };
    case 'INVOKE_TIMEOUT':
    case 'TIMEOUT':
      return {
        errorCode: 'REMOTE_UNAVAILABLE',
        message: uiText('remotePluginCall.transportTimeout', '连接目标电脑超时，请求尚未确认送达，请检查网络后重试。'),
      };
    case 'BACKPRESSURE':
      return {
        errorCode: 'REMOTE_UNAVAILABLE',
        message: uiText('remotePluginCall.transportBackpressure', '发送队列繁忙，请求尚未发出，请稍后重试。'),
      };
    case 'LINK_NOT_OPEN':
    case 'NOT_CONNECTED':
    case 'DEVICE_LINK_NOT_CONNECTED':
    case 'DEVICE_LINK_STANDBY':
    case 'DEVICE_UNRESPONSIVE':
      return {
        errorCode: 'REMOTE_UNAVAILABLE',
        message: uiText('remotePluginCall.transportUnavailable', '暂时无法连接到目标电脑，请确认双方网络及 Cindy 连接正常后重试。'),
      };
    case 'INVALID_PARAMS':
      return {
        errorCode: 'INVALID_PARAMS',
        message: uiText('remotePluginCall.invalidParams', '目标电脑拒绝了本次远程插件请求参数。'),
      };
    default:
      break;
  }

  if (rawMessage.includes('PERMISSION_DENIED')) {
    return {
      errorCode: 'PERMISSION_DENIED',
      message: /[^\x00-\x7f]/.test(rawMessage)
        ? rawMessage
        : uiText('remotePluginCall.inboundDenied', '目标电脑未开启远程控制或已撤销当前设备访问权限。'),
    };
  }
  if (/device link unavailable|not connected|socket|econnreset|econnrefused|pipe/i.test(rawMessage)) {
    return {
      errorCode: 'REMOTE_UNAVAILABLE',
      message: uiText('remotePluginCall.transportUnavailable', '暂时无法连接到目标电脑，请确认双方网络及 Cindy 连接正常后重试。'),
    };
  }
  if (/timed? ?out/i.test(rawMessage)) {
    return {
      errorCode: 'REMOTE_UNAVAILABLE',
      message: uiText('remotePluginCall.transportTimeout', '连接目标电脑超时，请求尚未确认送达，请检查网络后重试。'),
    };
  }
  return {
    errorCode: 'REMOTE_UNAVAILABLE',
    message: /[^\x00-\x7f]/.test(rawMessage)
      ? rawMessage
      : uiText('remotePluginCall.transportFailed', '与目标电脑通信失败，请稍后重试。'),
  };
}

export const REMOTE_PLUGIN_HANDSHAKE_TTL_MS = 10_000;
export const REMOTE_PLUGIN_HANDSHAKE_RETRY_MS = 5_000;
export const REMOTE_PLUGIN_CALL_DEFAULT_TIMEOUT_MS = 120_000;
export const REMOTE_PLUGIN_MAX_CONCURRENT_PER_CALLER = 8;
export const REMOTE_PLUGIN_MAX_CONCURRENT_GLOBAL = 24;
export const REMOTE_PLUGIN_RECEIPT_CACHE_MAX = 512;
export const REMOTE_PLUGIN_RECEIPT_CACHE_MAX_BYTES = 32 * 1024 * 1024;
export const REMOTE_PLUGIN_RECEIPT_TTL_MS = 10 * 60_000;
export const REMOTE_PLUGIN_RECEIPT_ENVELOPE_HEADROOM_BYTES = 16 * 1024;
export const REMOTE_PLUGIN_MAX_RECEIPT_FRAME_BYTES = 2 * 1024 * 1024 - REMOTE_PLUGIN_RECEIPT_ENVELOPE_HEADROOM_BYTES;

export function remotePluginNamespaceKey(namespace: string | null | undefined): string {
  if (namespace === null) return 'null';
  if (typeof namespace === 'string') return `s:${namespace}`;
  return '*';
}

export interface RemotePluginHandshakeDeps {
  eligible(peer: string): boolean;
  canRespondToAuthorize?(peer: string): boolean;
  canRecoverRevokedPeer?(peer: string): boolean;
  onPeerRemoteAccessRestored?(peer: string): void;
  send(peer: string, frame: RemotePluginCatalogPushFrame): void;
  onPeerReady?(peer: string): void;
  onPeerRequestedSnapshot?(peer: string): void;
  now?(): number;
}

interface PendingHandshake {
  nonce: string;
  sentAt: number;
  recovery?: boolean;
}

export class RemotePluginHandshake {
  private readonly pending = new Map<string, PendingHandshake>();
  private readonly supported = new Set<string>();
  private readonly inboundReady = new Set<string>();
  private readonly lastProbeAt = new Map<string, number>();
  private readonly firstProbeAt = new Map<string, number>();
  private readonly recoveryRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly deps: RemotePluginHandshakeDeps) {}

  private clearRecoveryRetryTimer(peer: string): void {
    const timer = this.recoveryRetryTimers.get(peer);
    if (!timer) return;
    clearTimeout(timer);
    this.recoveryRetryTimers.delete(peer);
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  isSupported(peer: string): boolean {
    return this.supported.has(peer);
  }

  isPending(peer: string): boolean {
    const entry = this.pending.get(peer);
    if (!entry) return false;
    return this.now() - entry.sentAt < REMOTE_PLUGIN_HANDSHAKE_TTL_MS;
  }

  isInitialHandshakePending(peer: string): boolean {
    if (this.supported.has(peer)) return false;
    const first = this.firstProbeAt.get(peer);
    if (first === undefined) return false;
    return this.now() - first < REMOTE_PLUGIN_HANDSHAKE_TTL_MS && this.isPending(peer);
  }

  supportedPeers(): string[] {
    return [...this.supported];
  }

  catalogPushPeers(): string[] {
    const merged = new Set<string>(this.supported);
    for (const peer of this.inboundReady) merged.add(peer);
    return [...merged];
  }

  trackedPeers(): string[] {
    const peers = new Set<string>();
    for (const peer of this.pending.keys()) peers.add(peer);
    for (const peer of this.supported) peers.add(peer);
    for (const peer of this.inboundReady) peers.add(peer);
    for (const peer of this.lastProbeAt.keys()) peers.add(peer);
    for (const peer of this.firstProbeAt.keys()) peers.add(peer);
    for (const peer of this.recoveryRetryTimers.keys()) peers.add(peer);
    return [...peers];
  }

  probe(peer: string): void {
    if (!this.deps.eligible(peer)) return;
    const now = this.now();
    const existing = this.pending.get(peer);
    if (existing && now - existing.sentAt < REMOTE_PLUGIN_HANDSHAKE_TTL_MS) return;
    const nonce = randomUUID();
    this.pending.set(peer, { nonce, sentAt: now });
    this.lastProbeAt.set(peer, now);
    if (!this.firstProbeAt.has(peer)) {
      this.firstProbeAt.set(peer, now);
    }
    try {
      this.deps.send(peer, {
        version: REMOTE_PLUGIN_CALL_PROTOCOL_VERSION,
        kind: 'authorize',
        nonce,
      });
    } catch {
      this.pending.delete(peer);
    }
  }

  ensureProbed(peer: string, minIntervalMs = REMOTE_PLUGIN_HANDSHAKE_RETRY_MS): void {
    if (this.supported.has(peer) || !this.deps.eligible(peer)) return;
    const now = this.now();
    const last = this.lastProbeAt.get(peer) ?? 0;
    if (now - last < minIntervalMs) return;
    this.pending.delete(peer);
    this.probe(peer);
  }

  private probeForRecovery(peer: string): void {
    if (!this.deps.canRecoverRevokedPeer?.(peer)) {
      this.clearRecoveryRetryTimer(peer);
      return;
    }
    const now = this.now();
    const last = this.lastProbeAt.get(peer) ?? 0;
    const elapsed = now - last;
    if (elapsed < REMOTE_PLUGIN_HANDSHAKE_RETRY_MS) {
      if (!this.recoveryRetryTimers.has(peer)) {
        const delayMs = Math.max(1, REMOTE_PLUGIN_HANDSHAKE_RETRY_MS - elapsed);
        const timer = setTimeout(() => {
          this.recoveryRetryTimers.delete(peer);
          this.probeForRecovery(peer);
        }, delayMs);
        timer.unref?.();
        this.recoveryRetryTimers.set(peer, timer);
      }
      return;
    }
    this.clearRecoveryRetryTimer(peer);
    const nonce = randomUUID();
    this.pending.set(peer, { nonce, sentAt: now, recovery: true });
    this.lastProbeAt.set(peer, now);
    try {
      this.deps.send(peer, {
        version: REMOTE_PLUGIN_CALL_PROTOCOL_VERSION,
        kind: 'authorize',
        nonce,
      });
    } catch {
      this.pending.delete(peer);
    }
  }

  notifyRestored(peer: string): void {
    if (this.deps.canRespondToAuthorize && !this.deps.canRespondToAuthorize(peer)) return;
    try {
      this.deps.send(peer, {
        version: REMOTE_PLUGIN_CALL_PROTOCOL_VERSION,
        kind: 'authorize',
        nonce: randomUUID(),
      });
    } catch {
    }
  }

  receive(peer: string, raw: unknown): boolean {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
    const frame = raw as Partial<RemotePluginCatalogPushFrame>;
    if (frame.version !== REMOTE_PLUGIN_CALL_PROTOCOL_VERSION) return false;

    if (frame.kind === 'authorize') {
      if (typeof frame.nonce !== 'string' || !frame.nonce || frame.nonce.length > 128) return true;
      const canTarget = this.deps.eligible(peer);
      const canInbound = this.deps.canRespondToAuthorize ? this.deps.canRespondToAuthorize(peer) : canTarget;
      const canRecover = !canTarget && Boolean(this.deps.canRecoverRevokedPeer?.(peer));
      if (!canTarget && !canInbound && !canRecover) return true;
      if (canTarget || canInbound) {
        try {
          this.deps.send(peer, {
            version: REMOTE_PLUGIN_CALL_PROTOCOL_VERSION,
            kind: 'authorized',
            nonce: frame.nonce,
          });
        } catch {
          return true;
        }
        let becameReady = false;
        if (canTarget && !this.supported.has(peer)) {
          this.supported.add(peer);
          becameReady = true;
        }
        if (canInbound && !this.inboundReady.has(peer)) {
          this.inboundReady.add(peer);
          becameReady = true;
        }
        if (becameReady) {
          this.deps.onPeerReady?.(peer);
        } else if (canInbound) {
          this.deps.onPeerRequestedSnapshot?.(peer);
        }
      }
      if (canRecover) {
        this.probeForRecovery(peer);
      }
      return true;
    }

    if (frame.kind === 'authorized') {
      if (typeof frame.nonce !== 'string' || !frame.nonce) return true;
      const pending = this.pending.get(peer);
      if (!pending || pending.nonce !== frame.nonce) return true;
      this.pending.delete(peer);
      if (this.now() - pending.sentAt > REMOTE_PLUGIN_HANDSHAKE_TTL_MS) return true;
      if (pending.recovery) {
        if (!this.deps.canRecoverRevokedPeer?.(peer)) return true;
        this.clearRecoveryRetryTimer(peer);
        this.deps.onPeerRemoteAccessRestored?.(peer);
      }
      if (!this.deps.eligible(peer)) return true;
      const becameReady = !this.supported.has(peer);
      this.supported.add(peer);
      if (becameReady) this.deps.onPeerReady?.(peer);
      return true;
    }

    return false;
  }

  invalidate(peer: string): void {
    this.clearRecoveryRetryTimer(peer);
    this.pending.delete(peer);
    this.supported.delete(peer);
    this.inboundReady.delete(peer);
    this.lastProbeAt.delete(peer);
    this.firstProbeAt.delete(peer);
  }

  invalidateTargetOnly(peer: string): void {
    this.clearRecoveryRetryTimer(peer);
    this.pending.delete(peer);
    this.supported.delete(peer);
    this.lastProbeAt.delete(peer);
    this.firstProbeAt.delete(peer);
  }

  reset(): void {
    for (const timer of this.recoveryRetryTimers.values()) clearTimeout(timer);
    this.recoveryRetryTimers.clear();
    this.pending.clear();
    this.supported.clear();
    this.inboundReady.clear();
    this.lastProbeAt.clear();
    this.firstProbeAt.clear();
  }
}

export interface RemotePluginDeviceSnapshot {
  deviceId: string;
  deviceName?: string;
  catalogVersion: string;
  revocationEpoch: number;
  plugins: RemotePluginCard[];
}

export interface RemotePluginCatalogEntry extends RemotePluginCard {
  deviceId: string;
  deviceName?: string;
}

export class RemotePluginCatalogStore {
  private readonly devices = new Map<string, RemotePluginDeviceSnapshot>();
  private readonly epochFloor = new Map<string, number>();

  applySnapshot(
    deviceId: string,
    frame: Extract<RemotePluginCatalogPushFrame, { kind: 'snapshot' }>,
  ): boolean {
    if (
      frame.version !== REMOTE_PLUGIN_CALL_PROTOCOL_VERSION
      || typeof frame.revocationEpoch !== 'number'
      || !Number.isFinite(frame.revocationEpoch)
      || frame.revocationEpoch < 0
    ) {
      return false;
    }
    const floor = this.epochFloor.get(deviceId) ?? -1;
    if (frame.revocationEpoch < floor) return false;
    const existing = this.devices.get(deviceId);
    if (existing && frame.revocationEpoch < existing.revocationEpoch) return false;

    const plugins: RemotePluginCard[] = [];
    const seenKeys = new Set<string>();
    for (const raw of Array.isArray(frame.plugins) ? frame.plugins : []) {
      if (plugins.length >= MAX_REMOTE_PLUGIN_CARDS_PER_DEVICE) break;
      const card = normalizeRemotePluginCard(raw);
      if (!card) continue;
      const key = `${card.ghostId}\0${remotePluginNamespaceKey(card.namespace)}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      plugins.push(card);
    }

    const deviceName = sanitizeRemotePluginText(frame.deviceName, 96);
    const catalogVersion = sanitizeRemotePluginText(frame.catalogVersion, 128) ?? '0';
    this.epochFloor.set(deviceId, frame.revocationEpoch);
    this.devices.set(deviceId, {
      deviceId,
      ...(deviceName ? { deviceName } : {}),
      catalogVersion,
      revocationEpoch: frame.revocationEpoch,
      plugins,
    });
    return true;
  }

  revokeDevice(deviceId: string, revocationEpoch?: number): boolean {
    const prevFloor = this.epochFloor.get(deviceId) ?? -1;
    const prevEpoch = this.devices.get(deviceId)?.revocationEpoch ?? -1;
    const currentHighWater = Math.max(prevFloor, prevEpoch);
    if (
      typeof revocationEpoch === 'number'
      && Number.isFinite(revocationEpoch)
      && revocationEpoch < currentHighWater
    ) {
      return false;
    }
    const nextFloor = Math.max(
      currentHighWater,
      typeof revocationEpoch === 'number' && Number.isFinite(revocationEpoch) ? revocationEpoch : prevEpoch + 1,
    );
    this.epochFloor.set(deviceId, nextFloor);
    this.devices.delete(deviceId);
    return true;
  }

  removeDevice(deviceId: string): void {
    this.devices.delete(deviceId);
  }

  resetPeerSession(deviceId: string): void {
    this.devices.delete(deviceId);
    this.epochFloor.delete(deviceId);
  }

  clear(): void {
    this.devices.clear();
    this.epochFloor.clear();
  }

  trackedDevices(): string[] {
    const ids = new Set<string>();
    for (const id of this.devices.keys()) ids.add(id);
    for (const id of this.epochFloor.keys()) ids.add(id);
    return [...ids];
  }

  hasDevice(deviceId: string): boolean {
    return this.devices.has(deviceId);
  }

  getDevice(deviceId: string): RemotePluginDeviceSnapshot | null {
    return this.devices.get(deviceId) ?? null;
  }

  listAll(filterDeviceId?: string): RemotePluginCatalogEntry[] {
    const out: RemotePluginCatalogEntry[] = [];
    for (const snap of this.devices.values()) {
      if (filterDeviceId && snap.deviceId !== filterDeviceId) continue;
      for (const plugin of snap.plugins) {
        out.push({
          ...plugin,
          deviceId: snap.deviceId,
          ...(snap.deviceName ? { deviceName: snap.deviceName } : {}),
        });
      }
    }
    return out;
  }

  findCards(deviceId: string, ghostId: string, namespace?: string | null): RemotePluginCatalogEntry[] {
    const snap = this.devices.get(deviceId);
    if (!snap) return [];
    const matches = snap.plugins.filter((item) =>
      item.ghostId === ghostId
      && (namespace === undefined || item.namespace === namespace));
    return matches.map((match) => ({
      ...match,
      deviceId: snap.deviceId,
      ...(snap.deviceName ? { deviceName: snap.deviceName } : {}),
    }));
  }

  findCard(deviceId: string, ghostId: string, namespace?: string | null): RemotePluginCatalogEntry | null {
    const matches = this.findCards(deviceId, ghostId, namespace);
    return matches.length === 1 ? matches[0]! : null;
  }

  findMatching(ghostId: string, namespace?: string | null): RemotePluginCatalogEntry[] {
    const normalized = ghostId.trim().toLowerCase();
    if (!normalized) return [];
    return this.listAll().filter((entry) =>
      entry.ghostId.toLowerCase() === normalized
      && (namespace === undefined || entry.namespace === namespace));
  }

  search(query: string): RemotePluginCatalogEntry[] {
    const terms = query
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length > 0);
    const all = this.listAll();
    if (terms.length === 0) return all;
    return all.filter((entry) => {
      const haystack = [
        entry.ghostId,
        entry.name,
        entry.whenToUse ?? '',
        entry.description ?? '',
        entry.accountHint ?? '',
        entry.deviceName ?? '',
      ]
        .join(' ')
        .toLowerCase();
      return terms.every((term) => haystack.includes(term));
    });
  }
}

export interface CachedRemotePluginDetail {
  deviceId: string;
  ghostId: string;
  namespace?: string | null;
  catalogVersion: string;
  approvalToken: string;
  ghost: CindyGhostInfo;
  approvalSnapshot: RemoteGhostApprovalSnapshot;
}

function detailCacheKey(deviceId: string, ghostId: string, namespace: string | null | undefined): string {
  return `${deviceId}\0${ghostId}\0${remotePluginNamespaceKey(namespace)}`;
}

export class RemotePluginInfoCache {
  private readonly entries = new Map<string, CachedRemotePluginDetail>();

  constructor(private readonly maxEntries = 128) {}

  set(entry: CachedRemotePluginDetail): void {
    const exactKey = detailCacheKey(entry.deviceId, entry.ghostId, entry.namespace ?? null);
    this.entries.delete(exactKey);
    this.entries.set(exactKey, entry);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  get(
    deviceId: string,
    ghostId: string,
    namespace: string | null | undefined,
    expectedCatalogVersion?: string,
  ): CachedRemotePluginDetail | null {
    if (namespace !== undefined) {
      const key = detailCacheKey(deviceId, ghostId, namespace);
      const entry = this.entries.get(key);
      if (!entry) return null;
      if (expectedCatalogVersion !== undefined && entry.catalogVersion !== expectedCatalogVersion) {
        this.entries.delete(key);
        return null;
      }
      this.entries.delete(key);
      this.entries.set(key, entry);
      return entry;
    }

    const matches: Array<[string, CachedRemotePluginDetail]> = [];
    for (const [key, entry] of this.entries) {
      if (entry.deviceId !== deviceId || entry.ghostId !== ghostId) continue;
      if (expectedCatalogVersion !== undefined && entry.catalogVersion !== expectedCatalogVersion) {
        this.entries.delete(key);
        continue;
      }
      matches.push([key, entry]);
    }
    if (matches.length !== 1) return null;
    const [key, entry] = matches[0]!;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  resolveEffectiveToolApproval(
    deviceId: string,
    ghostId: string,
    namespace: string | null | undefined,
    tool: string,
    expectedCatalogVersion?: string,
  ): { policy: RemoteGhostEffectiveToolApproval; approvalToken: string; catalogVersion: string; namespace: string | null } | null {
    const cached = this.get(deviceId, ghostId, namespace, expectedCatalogVersion);
    if (!cached) return null;
    const policy = cached.approvalSnapshot.tools[tool];
    if (!policy) return null;
    return {
      policy,
      approvalToken: cached.approvalToken,
      catalogVersion: cached.catalogVersion,
      namespace: cached.namespace ?? null,
    };
  }

  invalidateDevice(deviceId: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.deviceId === deviceId) this.entries.delete(key);
    }
  }

  clear(): void {
    this.entries.clear();
  }

  trackedDevices(): string[] {
    const ids = new Set<string>();
    for (const entry of this.entries.values()) ids.add(entry.deviceId);
    return [...ids];
  }
}

export interface RemotePluginCallManagerDeps {
  execute(
    callerDeviceId: string,
    request: Extract<RemotePluginInvokeRequest, { op: 'call-submit' }>,
    signal: AbortSignal,
    isGenerationCurrent: () => boolean,
  ): Promise<RemotePluginReceiptPushFrame['response']>;
  sendReceipt(callerDeviceId: string, frame: RemotePluginReceiptPushFrame): void;
  now?(): number;
  maxConcurrentPerCaller?: number;
  maxConcurrentGlobal?: number;
  maxReceiptBytes?: number;
  maxReceiptCacheBytes?: number;
}

interface InFlightCall {
  callerDeviceId: string;
  callId: string;
  generation: number;
  controller: AbortController;
  startedAt: number;
  cancelled: boolean;
}

interface StoredReceipt {
  callerDeviceId: string;
  callId: string;
  generation: number;
  response: RemotePluginReceiptPushFrame['response'] | null;
  completedAt: number;
  bytes: number;
}

function callKey(callerDeviceId: string, callId: string): string {
  return `${callerDeviceId}\0${callId}`;
}

function measureJsonBytes(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value), 'utf8');
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

export class RemotePluginCallManager {
  private readonly inFlight = new Map<string, InFlightCall>();
  private readonly receipts = new Map<string, StoredReceipt>();
  private receiptBytesTotal = 0;
  private globalGeneration = 1;
  private readonly callerGenerations = new Map<string, number>();

  constructor(private readonly deps: RemotePluginCallManagerDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private generationFor(callerDeviceId: string): number {
    return this.globalGeneration * 1_000_000 + (this.callerGenerations.get(callerDeviceId) ?? 0);
  }

  private deleteReceipt(key: string): void {
    const existing = this.receipts.get(key);
    if (!existing) return;
    this.receipts.delete(key);
    this.receiptBytesTotal = Math.max(0, this.receiptBytesTotal - existing.bytes);
  }

  private pruneReceipts(): void {
    const cutoff = this.now() - REMOTE_PLUGIN_RECEIPT_TTL_MS;
    for (const [key, entry] of this.receipts) {
      if (entry.completedAt < cutoff) this.deleteReceipt(key);
    }
    const maxCacheBytes = this.deps.maxReceiptCacheBytes ?? REMOTE_PLUGIN_RECEIPT_CACHE_MAX_BYTES;
    while (this.receipts.size > REMOTE_PLUGIN_RECEIPT_CACHE_MAX) {
      const oldest = this.receipts.keys().next().value;
      if (oldest === undefined) break;
      this.deleteReceipt(oldest);
    }
    if (this.receiptBytesTotal <= maxCacheBytes) return;
    let bodies = 0;
    for (const entry of this.receipts.values()) if (entry.response !== null) bodies += 1;
    for (const entry of this.receipts.values()) {
      if (bodies <= 1 || this.receiptBytesTotal <= maxCacheBytes) break;
      if (entry.response === null) continue;
      this.receiptBytesTotal = Math.max(0, this.receiptBytesTotal - entry.bytes);
      entry.response = null;
      entry.bytes = 0;
      bodies -= 1;
    }
  }

  private buildReceiptEvictedResponse(): RemotePluginReceiptPushFrame['response'] {
    return {
      ok: false,
      errorCode: 'RECEIPT_EVICTED',
      message: uiText('remotePluginCall.receiptEvicted', '该调用已执行完成，但结果已超出缓存被清理，不会重复执行。该结果不代表调用失败：请先在插件所在电脑确认操作是否已生效，再决定是否重新发起，避免重复写入。'),
    };
  }

  private responseOf(receipt: StoredReceipt): RemotePluginReceiptPushFrame['response'] {
    return receipt.response ?? this.buildReceiptEvictedResponse();
  }

  private storeReceipt(
    callerDeviceId: string,
    callId: string,
    generation: number,
    response: RemotePluginReceiptPushFrame['response'],
  ): void {
    if (this.generationFor(callerDeviceId) !== generation) return;
    const key = callKey(callerDeviceId, callId);
    this.deleteReceipt(key);
    const measured = measureJsonBytes(response);
    const bytes = Number.isFinite(measured) ? measured : 0;
    this.receipts.set(key, {
      callerDeviceId,
      callId,
      generation,
      response,
      completedAt: this.now(),
      bytes,
    });
    this.receiptBytesTotal += bytes;
    this.pruneReceipts();
  }

  private buildPayloadTooLargeFrame(callId: string): RemotePluginReceiptPushFrame {
    return {
      version: REMOTE_PLUGIN_CALL_PROTOCOL_VERSION,
      callId,
      response: {
        ok: false,
        errorCode: 'PAYLOAD_TOO_LARGE',
        message: uiText('remotePluginCall.payloadTooLarge', '远程插件返回的数据超过跨设备传输上限（2 MiB），请缩小查询范围或在插件所在电脑本地处理。'),
      },
    };
  }

  private guardFrameSize(
    callId: string,
    response: RemotePluginReceiptPushFrame['response'],
  ): RemotePluginReceiptPushFrame {
    const maxBytes = this.deps.maxReceiptBytes ?? REMOTE_PLUGIN_MAX_RECEIPT_FRAME_BYTES;
    const candidate: RemotePluginReceiptPushFrame = {
      version: REMOTE_PLUGIN_CALL_PROTOCOL_VERSION,
      callId,
      response,
    };
    if (measureJsonBytes(candidate) <= maxBytes) return candidate;
    return this.buildPayloadTooLargeFrame(callId);
  }

  private deliverReceipt(
    callerDeviceId: string,
    callId: string,
    generation: number,
    frame: RemotePluginReceiptPushFrame,
  ): void {
    try {
      this.deps.sendReceipt(callerDeviceId, frame);
    } catch (err) {
      const errCode = err instanceof DeviceLinkError
        ? err.code
        : (err !== null && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
          ? (err as { code: string }).code
          : undefined);
      const isTooLarge = errCode === 'PAYLOAD_TOO_LARGE';
      const alreadyTooLarge = !frame.response.ok && frame.response.errorCode === 'PAYLOAD_TOO_LARGE';
      if (!isTooLarge || alreadyTooLarge) return;
      const fallback = this.buildPayloadTooLargeFrame(callId);
      if (this.generationFor(callerDeviceId) === generation) {
        this.storeReceipt(callerDeviceId, callId, generation, fallback.response);
      }
      try {
        this.deps.sendReceipt(callerDeviceId, fallback);
      } catch {
      }
    }
  }

  submit(
    callerDeviceId: string,
    request: Extract<RemotePluginInvokeRequest, { op: 'call-submit' }>,
  ): { ok: true; accepted: true; callId: string; deduped?: true } | { ok: false; errorCode: string; message: string } {
    this.pruneReceipts();
    const callId = typeof request.callId === 'string' ? request.callId.trim() : '';
    if (!callId || callId.length > 128) {
      return { ok: false, errorCode: 'INVALID_PARAMS', message: 'callId is required' };
    }
    const key = callKey(callerDeviceId, callId);
    const currentGen = this.generationFor(callerDeviceId);

    const done = this.receipts.get(key);
    if (done && done.generation === currentGen) {
      const frame = this.guardFrameSize(callId, this.responseOf(done));
      this.deliverReceipt(callerDeviceId, callId, currentGen, frame);
      return { ok: true, accepted: true, callId, deduped: true };
    }
    if (done && done.generation !== currentGen) {
      this.deleteReceipt(key);
    }

    if (this.inFlight.has(key)) {
      return { ok: true, accepted: true, callId, deduped: true };
    }

    const maxGlobal = this.deps.maxConcurrentGlobal ?? REMOTE_PLUGIN_MAX_CONCURRENT_GLOBAL;
    const maxPerCaller = this.deps.maxConcurrentPerCaller ?? REMOTE_PLUGIN_MAX_CONCURRENT_PER_CALLER;
    if (this.inFlight.size >= maxGlobal) {
      return {
        ok: false,
        errorCode: 'BUSY',
        message: uiText('remotePluginCall.busyGlobal', '目标电脑当前远程插件并发调用已满，请稍后再试。'),
      };
    }
    let callerCount = 0;
    for (const active of this.inFlight.values()) {
      if (active.callerDeviceId === callerDeviceId) callerCount += 1;
    }
    if (callerCount >= maxPerCaller) {
      return {
        ok: false,
        errorCode: 'BUSY',
        message: uiText('remotePluginCall.busyPerCaller', '当前设备对目标电脑的并发远程插件调用已达上限，请等待前序调用完成。'),
      };
    }

    const controller = new AbortController();
    const entry: InFlightCall = {
      callerDeviceId,
      callId,
      generation: currentGen,
      controller,
      startedAt: this.now(),
      cancelled: false,
    };
    this.inFlight.set(key, entry);

    const isGenerationCurrent = () => this.generationFor(callerDeviceId) === currentGen;

    void Promise.resolve()
      .then(() => this.deps.execute(callerDeviceId, request, controller.signal, isGenerationCurrent))
      .catch((err): RemotePluginReceiptPushFrame['response'] => ({
        ok: false,
        errorCode: controller.signal.aborted ? 'CANCELLED' : 'INTERNAL',
        message: err instanceof Error ? err.message : String(err),
      }))
      .then((response) => {
        if (!isGenerationCurrent()) return;
        const frame = this.guardFrameSize(callId, response);
        this.storeReceipt(callerDeviceId, callId, currentGen, frame.response);
        this.deliverReceipt(callerDeviceId, callId, currentGen, frame);
      })
      .finally(() => {
        if (this.inFlight.get(key) === entry) {
          this.inFlight.delete(key);
        }
      });

    return { ok: true, accepted: true, callId };
  }

  getStatus(
    callerDeviceId: string,
    callId: string,
  ):
    | { ok: true; state: 'running' }
    | { ok: true; state: 'done'; response: RemotePluginReceiptPushFrame['response'] }
    | { ok: true; state: 'not_found' } {
    this.pruneReceipts();
    const key = callKey(callerDeviceId, callId);
    const currentGen = this.generationFor(callerDeviceId);
    const done = this.receipts.get(key);
    if (done) {
      if (done.generation !== currentGen) {
        this.deleteReceipt(key);
      } else {
        return { ok: true, state: 'done', response: this.guardFrameSize(callId, this.responseOf(done)).response };
      }
    }
    const active = this.inFlight.get(key);
    if (active && active.generation === currentGen) return { ok: true, state: 'running' };
    return { ok: true, state: 'not_found' };
  }

  cancel(callerDeviceId: string, callId: string): { ok: true; cancelled: boolean } {
    const key = callKey(callerDeviceId, callId);
    const active = this.inFlight.get(key);
    if (!active) return { ok: true, cancelled: false };
    active.cancelled = true;
    active.controller.abort();
    return { ok: true, cancelled: true };
  }

  cancelForCaller(callerDeviceId: string, opts?: { clearReceipts?: boolean }): void {
    if (opts?.clearReceipts) {
      this.callerGenerations.set(callerDeviceId, (this.callerGenerations.get(callerDeviceId) ?? 0) + 1);
      for (const [key, receipt] of this.receipts) {
        if (receipt.callerDeviceId === callerDeviceId) this.deleteReceipt(key);
      }
    }
    for (const active of this.inFlight.values()) {
      if (active.callerDeviceId !== callerDeviceId) continue;
      active.cancelled = true;
      active.controller.abort();
    }
  }

  cancelAll(opts?: { clearReceipts?: boolean }): void {
    if (opts?.clearReceipts) {
      this.globalGeneration += 1;
      this.callerGenerations.clear();
      this.receipts.clear();
      this.receiptBytesTotal = 0;
    }
    for (const active of this.inFlight.values()) {
      active.cancelled = true;
      active.controller.abort();
    }
  }

  activeCount(): number {
    return this.inFlight.size;
  }

  activeCallers(): string[] {
    const callers = new Set<string>();
    for (const active of this.inFlight.values()) callers.add(active.callerDeviceId);
    return [...callers];
  }
}

export interface RemotePluginInvokeOptions {
  preSend?: () => void;
  onRequestWritten?: () => void;
}

export interface RemotePluginCallClientDeps {
  invoke(
    deviceId: string,
    request: RemotePluginInvokeRequest,
    options?: RemotePluginInvokeOptions,
  ): Promise<unknown>;
  timeoutMs?: number;
}

interface PendingClientCall {
  deviceId: string;
  generation: number;
  peerGeneration: number;
  resolve: (response: RemotePluginReceiptPushFrame['response']) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class RemotePluginCallClient {
  private readonly pending = new Map<string, PendingClientCall>();
  private readonly peerGenerations = new Map<string, number>();
  private generation = 1;

  constructor(private readonly deps: RemotePluginCallClientDeps) {}

  private peerGen(deviceId: string): number {
    return this.peerGenerations.get(deviceId) ?? 1;
  }

  private bumpPeerGen(deviceId: string): number {
    const next = this.peerGen(deviceId) + 1;
    this.peerGenerations.set(deviceId, next);
    return next;
  }

  async call(
    deviceId: string,
    request: Omit<Extract<RemotePluginInvokeRequest, { op: 'call-submit' }>, 'version' | 'op' | 'callId'> & {
      callId?: string;
    },
    signal?: AbortSignal,
    options?: { preSend?: () => void },
  ): Promise<RemotePluginReceiptPushFrame['response']> {
    const callId = request.callId ?? randomUUID();
    const timeoutMs = this.deps.timeoutMs ?? REMOTE_PLUGIN_CALL_DEFAULT_TIMEOUT_MS;
    const callGen = this.generation;
    const callPeerGen = this.peerGen(deviceId);

    if (signal?.aborted) {
      return { ok: false, errorCode: 'CANCELLED', message: uiText('remotePluginCall.cancelled', '远程插件调用已取消。') };
    }

    let submitWritten = false;
    let writeAuthorized = false;
    let submitTimedOut = false;

    return new Promise<RemotePluginReceiptPushFrame['response']>((resolve) => {
      let settled = false;
      let entryRef: PendingClientCall | null = null;
      const isCallAlive = () =>
        !settled
        && entryRef !== null
        && this.pending.get(callId) === entryRef
        && this.generation === callGen
        && this.peerGen(deviceId) === callPeerGen;

      const finish = (response: RemotePluginReceiptPushFrame['response']) => {
        if (settled) return;
        settled = true;
        if (entryRef && this.pending.get(callId) === entryRef) {
          clearTimeout(entryRef.timer);
          this.pending.delete(callId);
        }
        signal?.removeEventListener('abort', onAbort);
        resolve(response);
      };

      const onAbort = () => {
        if (!submitWritten && !writeAuthorized) {
          finish({
            ok: false,
            errorCode: 'CANCELLED',
            message: uiText('remotePluginCall.cancelledBeforeSend', '远程插件调用在发送前已取消。'),
          });
          return;
        }
        void this.deps
          .invoke(deviceId, {
            version: REMOTE_PLUGIN_CALL_PROTOCOL_VERSION,
            op: 'call-cancel',
            callId,
          })
          .catch(() => {});
        finish({
          ok: false,
          errorCode: 'REMOTE_RESULT_UNKNOWN',
          message: uiText(
            'remotePluginCall.cancelledAfterSend',
            '请求已获准发送或已发出后取消，无法确认是否已执行完成；如涉及写入请先核对实际状态。',
          ),
        });
      };

      const timer = setTimeout(() => {
        submitTimedOut = true;
        if (!submitWritten && !writeAuthorized) {
          finish({
            ok: false,
            errorCode: 'REMOTE_UNAVAILABLE',
            message: uiText('remotePluginCall.sendTimeoutUnwritten', '发送远程插件调用超时，请求尚未发出。'),
          });
          return;
        }
        void this.pollStatusOrUnknown(deviceId, callId, callGen, callPeerGen).then(finish);
      }, timeoutMs);
      timer.unref?.();

      entryRef = { deviceId, generation: callGen, peerGeneration: callPeerGen, resolve: finish, timer };
      this.pending.set(callId, entryRef);
      signal?.addEventListener('abort', onAbort, { once: true });

      const submitReq: Extract<RemotePluginInvokeRequest, { op: 'call-submit' }> = {
        ...request,
        version: REMOTE_PLUGIN_CALL_PROTOCOL_VERSION,
        op: 'call-submit',
        callId,
      };

      void this.deps
        .invoke(deviceId, submitReq, {
          preSend: () => {
            if (!isCallAlive() || submitTimedOut) {
              throw new Error('REMOTE_CALL_SETTLED_BEFORE_SEND');
            }
            if (signal?.aborted) {
              throw new Error('REMOTE_CALL_ABORTED_BEFORE_SEND');
            }
            options?.preSend?.();
            writeAuthorized = true;
          },
          onRequestWritten: () => {
            submitWritten = true;
          },
        })
        .then((reply) => {
          if (!isCallAlive()) return;
          const rec = reply && typeof reply === 'object' ? (reply as Record<string, unknown>) : null;
          if (!rec || rec.ok !== true || rec.accepted !== true) {
            finish({
              ok: false,
              errorCode: typeof rec?.errorCode === 'string' ? rec.errorCode : 'REMOTE_SUBMIT_FAILED',
              message: typeof rec?.message === 'string'
                ? rec.message
                : uiText('remotePluginCall.submitRejected', '目标电脑拒绝受理本次远程插件调用。'),
            });
          }
        })
        .catch((err) => {
          if (!isCallAlive()) return;
          const errInFlight =
            isInFlightDeviceLinkError(err)
            || (err !== null && typeof err === 'object' && (err as { inFlight?: unknown }).inFlight === true);
          if (!submitWritten && !errInFlight) {
            const msg = err instanceof Error ? err.message : String(err);
            if (signal?.aborted || msg === 'REMOTE_CALL_ABORTED_BEFORE_SEND') {
              finish({
                ok: false,
                errorCode: 'CANCELLED',
                message: uiText('remotePluginCall.cancelledBeforeSend', '远程插件调用在发送前已取消。'),
              });
              return;
            }
            if (msg === 'REMOTE_CALL_SETTLED_BEFORE_SEND') {
              finish({
                ok: false,
                errorCode: 'REMOTE_RESULT_UNKNOWN',
                message: uiText('remotePluginCall.settledBeforeSend', '调用等待已失效，已阻止旧请求继续发送。'),
              });
              return;
            }
            const formatted = formatRemotePluginTransportError(err);
            finish({
              ok: false,
              errorCode: formatted.errorCode,
              message: formatted.message,
            });
            return;
          }
          void this.pollStatusAfterWrittenAckLoss(deviceId, callId, callGen, callPeerGen).then((recovered) => {
            if (recovered && isCallAlive()) finish(recovered);
          });
        });
    });
  }

  handleReceipt(deviceId: string, raw: unknown): boolean {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
    const frame = raw as Partial<RemotePluginReceiptPushFrame>;
    if (
      frame.version !== REMOTE_PLUGIN_CALL_PROTOCOL_VERSION
      || typeof frame.callId !== 'string'
      || !frame.response
      || typeof frame.response !== 'object'
    ) {
      return false;
    }
    const waiter = this.pending.get(frame.callId);
    if (
      !waiter
      || waiter.deviceId !== deviceId
      || waiter.generation !== this.generation
      || waiter.peerGeneration !== this.peerGen(deviceId)
    ) {
      return true;
    }
    waiter.resolve(frame.response);
    return true;
  }

  failDevice(
    deviceId: string,
    message = uiText(
      'remotePluginCall.resultUnknownPeerDisconnected',
      '目标电脑已断开连接或关闭远程控制，无法确认本次远程插件调用结果；如涉及写入请先核对实际状态。',
    ),
  ): void {
    this.bumpPeerGen(deviceId);
    for (const [callId, waiter] of [...this.pending]) {
      if (waiter.deviceId !== deviceId) continue;
      waiter.resolve({
        ok: false,
        errorCode: 'REMOTE_RESULT_UNKNOWN',
        message,
      });
      this.pending.delete(callId);
    }
  }

  failAll(
    message = uiText(
      'remotePluginCall.resultUnknownBoundaryChanged',
      '当前账号或会话边界已变更，无法确认本次远程插件调用结果；如涉及写入请先核对实际状态。',
    ),
  ): void {
    this.generation += 1;
    this.peerGenerations.clear();
    for (const [callId, waiter] of [...this.pending]) {
      waiter.resolve({
        ok: false,
        errorCode: 'REMOTE_RESULT_UNKNOWN',
        message,
      });
      this.pending.delete(callId);
    }
  }

  pendingDevices(): string[] {
    const ids = new Set<string>();
    for (const waiter of this.pending.values()) ids.add(waiter.deviceId);
    return [...ids];
  }

  private async pollStatusAfterWrittenAckLoss(
    deviceId: string,
    callId: string,
    callGen: number,
    callPeerGen: number,
  ): Promise<RemotePluginReceiptPushFrame['response'] | null> {
    if (this.generation !== callGen || this.peerGen(deviceId) !== callPeerGen) return null;
    try {
      const reply = await this.deps.invoke(deviceId, {
        version: REMOTE_PLUGIN_CALL_PROTOCOL_VERSION,
        op: 'call-status',
        callId,
      });
      if (this.generation !== callGen || this.peerGen(deviceId) !== callPeerGen) return null;
      const rec = reply && typeof reply === 'object' ? (reply as Record<string, unknown>) : null;
      if (rec?.ok === true && rec.state === 'done' && rec.response && typeof rec.response === 'object') {
        return rec.response as RemotePluginReceiptPushFrame['response'];
      }
      if (rec?.ok === true && rec.state === 'running') {
        return null;
      }
    } catch {
    }
    return {
      ok: false,
      errorCode: 'REMOTE_RESULT_UNKNOWN',
      message: uiText(
        'remotePluginCall.resultUnknownAckLost',
        '请求已发出但未收到目标电脑受理回执，无法确认本次远程插件调用结果；如涉及写入请先核对实际状态，勿自动重试。',
      ),
    };
  }

  private async pollStatusOrUnknown(
    deviceId: string,
    callId: string,
    callGen: number,
    callPeerGen: number,
  ): Promise<RemotePluginReceiptPushFrame['response']> {
    const boundaryChangedMsg = uiText(
      'remotePluginCall.resultUnknownBoundaryChanged',
      '当前账号或会话边界已变更，无法确认本次远程插件调用结果；如涉及写入请先核对实际状态。',
    );
    if (this.generation !== callGen || this.peerGen(deviceId) !== callPeerGen) {
      return {
        ok: false,
        errorCode: 'REMOTE_RESULT_UNKNOWN',
        message: boundaryChangedMsg,
      };
    }
    try {
      const reply = await this.deps.invoke(deviceId, {
        version: REMOTE_PLUGIN_CALL_PROTOCOL_VERSION,
        op: 'call-status',
        callId,
      });
      if (this.generation !== callGen || this.peerGen(deviceId) !== callPeerGen) {
        return {
          ok: false,
          errorCode: 'REMOTE_RESULT_UNKNOWN',
          message: boundaryChangedMsg,
        };
      }
      const rec = reply && typeof reply === 'object' ? (reply as Record<string, unknown>) : null;
      if (rec?.ok === true && rec.state === 'done' && rec.response && typeof rec.response === 'object') {
        return rec.response as RemotePluginReceiptPushFrame['response'];
      }
    } catch {
    }
    return {
      ok: false,
      errorCode: 'REMOTE_RESULT_UNKNOWN',
      message: uiText(
        'remotePluginCall.resultUnknownTimeout',
        '等待目标电脑回执超时，无法确认本次远程插件调用结果；如涉及写入操作请勿自动重试，先核对实际状态。',
      ),
    };
  }
}
