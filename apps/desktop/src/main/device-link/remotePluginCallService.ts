import { createHash } from 'node:crypto';
import {
  DL_MEDIA_FETCH_CHANNEL,
  REMOTE_PLUGIN_CALL_INVOKE_CHANNEL,
  REMOTE_PLUGIN_CALL_PROTOCOL_VERSION,
  REMOTE_PLUGIN_CATALOG_CHANNEL,
  REMOTE_PLUGIN_RECEIPT_CHANNEL,
  sanitizeRemotePluginText,
  type RemotePluginCard,
  type RemotePluginCatalogPushFrame,
  type RemotePluginInvokeRequest,
  type RemotePluginReceiptPushFrame,
} from '@cindy/device-link';
import type { CindyGhostInfo, CindyGhostManualResult } from 'cindy-tools';
import { ghostInstallApprovalToken, type InstalledGhost } from '../../shared/ghost.js';
import { installedGhostLogicalIdentity, installedGhostStoragePart } from '../../shared/pluginIdentity.js';
import type {
  RemoteGhostApprovalSnapshot,
  RemoteGhostEffectiveToolApproval,
} from '../cindy-brain/remoteGhostCallBase.js';
import type {
  RemoteGhostCallRequest,
  RemoteGhostCallResponse,
  RemoteGhostManualRequest,
} from '../mcp-integrations/ghost.js';
import type { createMediaTransfer } from './mediaTransfer.js';
import {
  RemotePluginCallClient,
  RemotePluginCallManager,
  RemotePluginCatalogStore,
  RemotePluginHandshake,
  RemotePluginInfoCache,
  formatRemotePluginTransportError,
  remotePluginNamespaceKey,
  type RemotePluginCatalogEntry,
  type RemotePluginInvokeOptions,
} from './remotePluginCallCore.js';
import { uiText } from '../uiText.js';

export type RemotePluginPeerStatus =
  | 'eligible'
  | 'offline'
  | 'control_disabled'
  | 'local_disabled'
  | 'revoked'
  | 'local_revoked'
  | 'unsupported_platform';

export interface RemotePluginCallServiceDeps {
  getSelfDeviceName?(): string | undefined;
  downloadMediaToFile?: ReturnType<typeof createMediaTransfer>['downloadToFile'];
  isPeerEligible(deviceId: string): boolean;
  canRecoverRevokedPeer?(deviceId: string): boolean;
  onPeerRemoteAccessRestored?(deviceId: string): void;
  getPeerStatus?(deviceId: string): RemotePluginPeerStatus;
  canAcceptInboundFrom(deviceId: string): boolean;
  listOnlinePeerIds(): string[];
  getPeerDisplayName?(deviceId: string): string | undefined;
  sendPush(deviceId: string, channel: string, payload: unknown): void;
  invokePeer(
    deviceId: string,
    channel: string,
    args: unknown[],
    options?: RemotePluginInvokeOptions,
  ): Promise<unknown>;
  listLocalReadyPlugins(): Promise<Array<{
    ghost: InstalledGhost;
    info: CindyGhostInfo;
    approvalSnapshot: RemoteGhostApprovalSnapshot;
    accountHint?: string;
  }>>;
  readRemoteGhostManual(request: RemoteGhostManualRequest): Promise<CindyGhostManualResult>;
  executeRemoteGhostCall(request: RemoteGhostCallRequest): Promise<RemoteGhostCallResponse>;
  callTimeoutMs?: number;
  pullTimeoutMs?: number;
  now?(): number;
}

const MAX_CONCURRENT_PULLS = 4;
const DEFAULT_PULL_TIMEOUT_MS = 3_000;
const APPROVAL_BINDING_TTL_MS = 5 * 60_000;
const APPROVAL_BINDING_MAX_ENTRIES = 512;
const PROMPTED_APPROVAL_MAX_ENTRIES = 512;
const EVICTED_APPROVAL_KEY_MAX_ENTRIES = 4096;
const EVICTED_APPROVAL_SESSION_MAX_ENTRIES = 1024;

function computeCatalogVersion(cards: readonly RemotePluginCard[]): string {
  const hash = createHash('sha256');
  for (const card of cards) {
    hash.update(card.ghostId);
    hash.update('\0');
    hash.update(remotePluginNamespaceKey(card.namespace));
    hash.update('\0');
    hash.update(card.approvalToken);
    hash.update('\0');
    hash.update(card.name);
    hash.update('\0');
    hash.update(card.whenToUse ?? card.description ?? '');
    hash.update('\n');
  }
  return hash.digest('hex').slice(0, 16);
}

interface ApprovalBindingRecord {
  sessionId: string;
  deviceId: string;
  ghostId: string;
  namespaceKey: string;
  resolvedNamespace?: string | null;
  tool: string;
  policy: RemoteGhostEffectiveToolApproval;
  approvalToken: string;
  catalogVersion: string;
  recordedAt: number;
  revoked?: boolean;
}

function approvalBindingCallKey(sessionId: string, toolUseId: string): string {
  return `sid:${sessionId.trim()}\0tu:${toolUseId.trim()}`;
}

export function createRemotePluginCallService(deps: RemotePluginCallServiceDeps) {
  let localRevocationEpoch = 1;
  let accountGen = 1;
  let localCatalogBuildSeq = 0;
  let publishChangeTimer: ReturnType<typeof setTimeout> | null = null;

  const catalogStore = new RemotePluginCatalogStore();
  const infoCache = new RemotePluginInfoCache();
  const approvalBindings = new Map<string, ApprovalBindingRecord>();
  const promptedApprovals = new Set<string>();
  const evictedApprovalKeys = new Map<string, string>();
  const evictedApprovalSessions = new Set<string>();
  let evictedApprovalSessionsOverflow = false;
  const peerGens = new Map<string, number>();
  const catalogSeqs = new Map<string, number>();
  const localCatalogSessionGens = new Map<string, number>();
  const lastSentLocalCatalogSeqByPeer = new Map<string, number>();

  const now = () => deps.now?.() ?? Date.now();
  const peerGen = (deviceId: string): number => peerGens.get(deviceId) ?? 1;
  const bumpPeerGen = (deviceId: string): number => {
    const next = peerGen(deviceId) + 1;
    peerGens.set(deviceId, next);
    return next;
  };
  const catalogSeq = (deviceId: string): number => catalogSeqs.get(deviceId) ?? 0;
  const bumpCatalogSeq = (deviceId: string): number => {
    const next = catalogSeq(deviceId) + 1;
    catalogSeqs.set(deviceId, next);
    return next;
  };
  const localCatalogSessionGen = (deviceId: string): number => localCatalogSessionGens.get(deviceId) ?? 1;
  const bumpLocalCatalogSessionGen = (deviceId: string): number => {
    const next = localCatalogSessionGen(deviceId) + 1;
    localCatalogSessionGens.set(deviceId, next);
    return next;
  };

  function noteEvictedApprovalSession(sessionId: string): void {
    const trimmed = sessionId.trim();
    if (!trimmed || evictedApprovalSessions.has(trimmed)) return;
    if (evictedApprovalSessions.size >= EVICTED_APPROVAL_SESSION_MAX_ENTRIES) {
      evictedApprovalSessionsOverflow = true;
      return;
    }
    evictedApprovalSessions.add(trimmed);
  }

  function noteEvictedApprovalKey(key: string, sessionId: string): void {
    evictedApprovalKeys.delete(key);
    while (evictedApprovalKeys.size >= EVICTED_APPROVAL_KEY_MAX_ENTRIES) {
      const oldest = evictedApprovalKeys.entries().next().value;
      if (oldest === undefined) break;
      evictedApprovalKeys.delete(oldest[0]);
      noteEvictedApprovalSession(oldest[1]);
    }
    evictedApprovalKeys.set(key, sessionId.trim());
  }

  function isApprovalBindingExpired(rec: ApprovalBindingRecord, currentMs: number): boolean {
    return currentMs - rec.recordedAt > APPROVAL_BINDING_TTL_MS;
  }

  function pruneExpiredApprovalBindings(currentMs: number): void {
    for (const [key, rec] of approvalBindings) {
      if (isApprovalBindingExpired(rec, currentMs)) {
        approvalBindings.delete(key);
        noteEvictedApprovalKey(key, rec.sessionId);
      }
    }
  }

  function invalidateApprovalBindingsForDevice(deviceId?: string): void {
    for (const rec of approvalBindings.values()) {
      if (!deviceId || rec.deviceId === deviceId) {
        rec.revoked = true;
      }
    }
  }

  function recordPromptedApproval(sessionId: string | undefined, toolUseId: string | undefined): void {
    if (!sessionId?.trim() || !toolUseId?.trim()) return;
    const key = approvalBindingCallKey(sessionId, toolUseId);
    approvalBindings.delete(key);
    evictedApprovalKeys.delete(key);
    promptedApprovals.delete(key);
    while (promptedApprovals.size >= PROMPTED_APPROVAL_MAX_ENTRIES) {
      const oldest = promptedApprovals.values().next().value;
      if (oldest === undefined) break;
      promptedApprovals.delete(oldest);
    }
    promptedApprovals.add(key);
  }

  function consumePromptedApproval(
    sessionId: string | undefined,
    toolUseId: string | undefined,
  ): boolean {
    if (!sessionId?.trim() || !toolUseId?.trim()) return false;
    const key = approvalBindingCallKey(sessionId, toolUseId);
    return promptedApprovals.delete(key);
  }

  function consumeEvictedApprovalKey(
    sessionId: string | undefined,
    toolUseId: string | undefined,
  ): boolean {
    if (!sessionId?.trim() || !toolUseId?.trim()) return false;
    const key = approvalBindingCallKey(sessionId, toolUseId);
    return evictedApprovalKeys.delete(key);
  }

  function recordApprovalBinding(sessionId: string, toolUseId: string, rec: ApprovalBindingRecord): boolean {
    const key = approvalBindingCallKey(sessionId, toolUseId);
    if (!approvalBindings.has(key) && approvalBindings.size >= APPROVAL_BINDING_MAX_ENTRIES) {
      pruneExpiredApprovalBindings(rec.recordedAt);
      if (approvalBindings.size >= APPROVAL_BINDING_MAX_ENTRIES) {
        return false;
      }
    }
    promptedApprovals.delete(key);
    evictedApprovalKeys.delete(key);
    approvalBindings.delete(key);
    approvalBindings.set(key, rec);
    return true;
  }

  function consumeApprovalBinding(
    sessionId: string | undefined,
    toolUseId: string | undefined,
  ): ApprovalBindingRecord | undefined {
    if (!sessionId?.trim() || !toolUseId?.trim()) return undefined;
    const key = approvalBindingCallKey(sessionId, toolUseId);
    const rec = approvalBindings.get(key);
    if (rec) approvalBindings.delete(key);
    return rec;
  }

  const handshake = new RemotePluginHandshake({
    eligible: (peer) => deps.isPeerEligible(peer),
    canRespondToAuthorize: (peer) => deps.canAcceptInboundFrom(peer),
    canRecoverRevokedPeer: (peer) => Boolean(deps.canRecoverRevokedPeer?.(peer)),
    onPeerRemoteAccessRestored: (peer) => {
      deps.onPeerRemoteAccessRestored?.(peer);
    },
    send: (peer, frame) => {
      deps.sendPush(peer, REMOTE_PLUGIN_CATALOG_CHANNEL, frame);
    },
    onPeerReady: (peer) => {
      bumpPeerGen(peer);
      bumpLocalCatalogSessionGen(peer);
      lastSentLocalCatalogSeqByPeer.delete(peer);
      catalogStore.resetPeerSession(peer);
      infoCache.invalidateDevice(peer);
      invalidateApprovalBindingsForDevice(peer);
      void pushLocalSnapshotToPeer(peer);
    },
    onPeerRequestedSnapshot: (peer) => {
      void pushLocalSnapshotToPeer(peer);
    },
    now: deps.now,
  });

  const callManager = new RemotePluginCallManager({
    execute: (callerDeviceId, req, signal, isGenerationCurrent) =>
      deps.executeRemoteGhostCall({
        externalCallId: req.callId,
        callerDeviceId,
        ghostId: req.ghostId,
        namespace: req.namespace,
        tool: req.tool,
        args: req.args,
        attachments: req.attachments,
        dir: req.dir,
        saveDir: req.saveDir,
        grantOnly: req.grantOnly,
        setupPlan: req.setupPlan,
        hop: req.hop,
        expectedApprovalToken: req.expectedApprovalToken,
        signal,
        isCurrent: () =>
          !signal.aborted
          && isGenerationCurrent()
          && deps.canAcceptInboundFrom(callerDeviceId),
      }),
    sendReceipt: (callerDeviceId, frame) => {
      if (!deps.canAcceptInboundFrom(callerDeviceId)) return;
      deps.sendPush(callerDeviceId, REMOTE_PLUGIN_RECEIPT_CHANNEL, frame);
    },
    now: deps.now,
  });

  const callClient = new RemotePluginCallClient({
    invoke: (deviceId, request, options) =>
      deps.invokePeer(deviceId, REMOTE_PLUGIN_CALL_INVOKE_CHANNEL, [request], options),
    timeoutMs: deps.callTimeoutMs,
  });

  type ReadyPluginEntry = Awaited<ReturnType<RemotePluginCallServiceDeps['listLocalReadyPlugins']>>[number];

  function buildLocalSnapshotFromReady(
    ready: readonly ReadyPluginEntry[],
  ): Extract<RemotePluginCatalogPushFrame, { kind: 'snapshot' }> {
    const prelim: RemotePluginCard[] = ready.map(({ ghost, accountHint }) => {
      const logical = installedGhostLogicalIdentity(ghost);
      const approvalToken = ghostInstallApprovalToken(ghost.approval);
      const whenToUse = sanitizeRemotePluginText(ghost.manifest.whenToUse);
      const description = sanitizeRemotePluginText(ghost.manifest.description);
      const cleanHint = sanitizeRemotePluginText(accountHint, 80);
      return {
        ghostId: logical.ghostId,
        ...(logical.namespace !== undefined ? { namespace: logical.namespace } : {}),
        name: sanitizeRemotePluginText(ghost.manifest.name, 80) ?? logical.ghostId,
        ...(whenToUse ? { whenToUse } : {}),
        ...(description ? { description } : {}),
        ...(cleanHint ? { accountHint: cleanHint } : {}),
        catalogVersion: '',
        approvalToken,
      };
    });
    const catalogVersion = computeCatalogVersion(prelim);
    const plugins = prelim.map((card) => ({ ...card, catalogVersion }));
    const selfName = sanitizeRemotePluginText(deps.getSelfDeviceName?.(), 96);
    return {
      version: REMOTE_PLUGIN_CALL_PROTOCOL_VERSION,
      kind: 'snapshot',
      ...(selfName ? { deviceName: selfName } : {}),
      catalogVersion,
      revocationEpoch: localRevocationEpoch,
      plugins,
    };
  }

  async function buildLocalSnapshot(): Promise<Extract<RemotePluginCatalogPushFrame, { kind: 'snapshot' }>> {
    const ready = await deps.listLocalReadyPlugins();
    return buildLocalSnapshotFromReady(ready);
  }

  function sendOrderedLocalSnapshot(
    peerId: string,
    buildSeq: number,
    startAccGen: number,
    snapshot: Extract<RemotePluginCatalogPushFrame, { kind: 'snapshot' }>,
    startSessionGen?: number,
  ): void {
    if (accountGen !== startAccGen) return;
    if (startSessionGen !== undefined && localCatalogSessionGen(peerId) !== startSessionGen) return;
    if (!deps.canAcceptInboundFrom(peerId) || !handshake.catalogPushPeers().includes(peerId)) return;
    const prevSent = lastSentLocalCatalogSeqByPeer.get(peerId) ?? 0;
    if (buildSeq < prevSent) return;
    lastSentLocalCatalogSeqByPeer.set(peerId, buildSeq);
    deps.sendPush(peerId, REMOTE_PLUGIN_CATALOG_CHANNEL, snapshot);
  }

  async function pushLocalSnapshotToPeer(peerId: string): Promise<void> {
    if (!deps.canAcceptInboundFrom(peerId) || !handshake.catalogPushPeers().includes(peerId)) return;
    const buildSeq = ++localCatalogBuildSeq;
    const startAccGen = accountGen;
    const startSessionGen = localCatalogSessionGen(peerId);
    try {
      const snapshot = await buildLocalSnapshot();
      sendOrderedLocalSnapshot(peerId, buildSeq, startAccGen, snapshot, startSessionGen);
    } catch {
    }
  }

  async function publishLocalCatalogChange(): Promise<void> {
    const peers = handshake.catalogPushPeers().filter((peer) => deps.canAcceptInboundFrom(peer));
    if (peers.length === 0) return;
    const buildSeq = ++localCatalogBuildSeq;
    const startAccGen = accountGen;
    const startSessionGens = new Map(peers.map((peer) => [peer, localCatalogSessionGen(peer)]));
    try {
      const snapshot = await buildLocalSnapshot();
      if (accountGen !== startAccGen) return;
      const latestPeers = handshake.catalogPushPeers().filter((peer) => deps.canAcceptInboundFrom(peer));
      for (const peer of latestPeers) {
        const startSessionGen = startSessionGens.get(peer);
        if (startSessionGen === undefined) continue;
        try {
          sendOrderedLocalSnapshot(peer, buildSeq, startAccGen, snapshot, startSessionGen);
        } catch {
        }
      }
    } catch {
    }
  }

  function scheduleLocalCatalogChange(delayMs = 120): void {
    if (publishChangeTimer) return;
    publishChangeTimer = setTimeout(() => {
      publishChangeTimer = null;
      void publishLocalCatalogChange();
    }, delayMs);
    publishChangeTimer.unref?.();
  }

  function broadcastLocalRevocation(peerIds?: readonly string[]): void {
    localRevocationEpoch += 1;
    const frame: RemotePluginCatalogPushFrame = {
      version: REMOTE_PLUGIN_CALL_PROTOCOL_VERSION,
      kind: 'revoke',
      revocationEpoch: localRevocationEpoch,
    };
    const targets = peerIds ? [...peerIds] : handshake.catalogPushPeers();
    for (const peer of targets) {
      try {
        deps.sendPush(peer, REMOTE_PLUGIN_CATALOG_CHANNEL, frame);
      } catch {
      }
    }
  }

  function handleCatalogPush(peerId: string, raw: unknown): boolean {
    if (handshake.receive(peerId, raw)) return true;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
    const frame = raw as Partial<RemotePluginCatalogPushFrame>;
    if (frame.version !== REMOTE_PLUGIN_CALL_PROTOCOL_VERSION) return false;
    if (frame.kind === 'revoke') {
      const epoch = typeof frame.revocationEpoch === 'number' ? frame.revocationEpoch : undefined;
      if (catalogStore.revokeDevice(peerId, epoch)) {
        bumpPeerGen(peerId);
        bumpCatalogSeq(peerId);
        infoCache.invalidateDevice(peerId);
        invalidateApprovalBindingsForDevice(peerId);
        callClient.failDevice(peerId);
      }
      return true;
    }
    if (frame.kind === 'snapshot') {
      if (!handshake.isSupported(peerId)) return true;
      const prevVersion = catalogStore.getDevice(peerId)?.catalogVersion;
      const applied = catalogStore.applySnapshot(
        peerId,
        frame as Extract<RemotePluginCatalogPushFrame, { kind: 'snapshot' }>,
      );
      if (applied) {
        bumpCatalogSeq(peerId);
        if (prevVersion !== catalogStore.getDevice(peerId)?.catalogVersion) {
          infoCache.invalidateDevice(peerId);
        }
      }
      return true;
    }
    return false;
  }

  function handleReceiptPush(peerId: string, raw: unknown): boolean {
    return callClient.handleReceipt(peerId, raw);
  }

  async function handleInvoke(callerDeviceId: string, raw: unknown): Promise<unknown> {
    if (!deps.canAcceptInboundFrom(callerDeviceId)) {
      return {
        ok: false,
        errorCode: 'PERMISSION_DENIED',
        message: uiText('remotePluginCall.inboundDenied', '目标电脑未开启远程控制或已撤销当前设备访问权限。'),
      };
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, errorCode: 'INVALID_PARAMS', message: 'Invalid remote plugin request' };
    }
    const req = raw as Partial<RemotePluginInvokeRequest>;
    if (req.version !== REMOTE_PLUGIN_CALL_PROTOCOL_VERSION || typeof req.op !== 'string') {
      return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'Unsupported remote plugin protocol version' };
    }

    if (req.op === 'catalog-pull') {
      const snapshot = await buildLocalSnapshot();
      return { ok: true, snapshot };
    }

    if (req.op === 'info') {
      if (typeof req.ghostId !== 'string' || !req.ghostId.trim()) {
        return { ok: false, errorCode: 'INVALID_PARAMS', message: 'ghostId is required' };
      }
      const ready = await deps.listLocalReadyPlugins();
      const snapshot = buildLocalSnapshotFromReady(ready);
      const matches = ready.filter(({ ghost }) => {
        const logical = installedGhostLogicalIdentity(ghost);
        if (logical.ghostId !== req.ghostId) return false;
        if (req.namespace !== undefined) return logical.namespace === req.namespace;
        return true;
      });
      if (matches.length === 0) {
        return {
          ok: false,
          errorCode: 'GHOST_NOT_FOUND',
          message: uiText('remotePluginCall.pluginNotFound', '目标电脑上未找到该已就绪插件。'),
        };
      }
      if (matches.length > 1) {
        return {
          ok: false,
          errorCode: 'AMBIGUOUS_GHOST_ID',
          message: uiText('remotePluginCall.ambiguousPlugin', '目标电脑上存在多个同名插件，请传 namespace 消歧。'),
          candidates: matches.map(({ ghost }) => installedGhostLogicalIdentity(ghost)),
        };
      }
      const matched = matches[0]!;
      return {
        ok: true,
        deviceName: snapshot.deviceName,
        catalogVersion: snapshot.catalogVersion,
        ghost: matched.info,
        approvalSnapshot: {
          ...matched.approvalSnapshot,
          catalogVersion: snapshot.catalogVersion,
        },
      };
    }

    if (req.op === 'manual') {
      if (typeof req.ghostId !== 'string' || !req.ghostId.trim()) {
        return { ok: false, errorCode: 'INVALID_PARAMS', message: 'ghostId is required' };
      }
      return deps.readRemoteGhostManual({
        ghostId: req.ghostId,
        namespace: req.namespace,
        path: req.path,
        section: req.section,
        query: req.query,
        toc: req.toc,
        offset: req.offset,
        limit: req.limit,
      });
    }

    if (req.op === 'call-submit') {
      if (typeof req.ghostId !== 'string' || !req.ghostId.trim() || typeof req.tool !== 'string' || !req.tool.trim()) {
        return { ok: false, errorCode: 'INVALID_PARAMS', message: 'ghostId and tool are required' };
      }
      return callManager.submit(callerDeviceId, req as Extract<RemotePluginInvokeRequest, { op: 'call-submit' }>);
    }

    if (req.op === 'call-status') {
      if (typeof req.callId !== 'string' || !req.callId.trim()) {
        return { ok: false, errorCode: 'INVALID_PARAMS', message: 'callId is required' };
      }
      return callManager.getStatus(callerDeviceId, req.callId);
    }

    if (req.op === 'call-cancel') {
      if (typeof req.callId !== 'string' || !req.callId.trim()) {
        return { ok: false, errorCode: 'INVALID_PARAMS', message: 'callId is required' };
      }
      return callManager.cancel(callerDeviceId, req.callId);
    }

    return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'Unknown remote plugin operation' };
  }

  async function pullPeerCatalog(peerId: string, pullTimeoutMs = deps.pullTimeoutMs ?? DEFAULT_PULL_TIMEOUT_MS): Promise<boolean> {
    const startAccGen = accountGen;
    const startPeerGen = peerGen(peerId);
    const startCatalogSeq = catalogSeq(peerId);
    try {
      const reply = await Promise.race([
        deps.invokePeer(peerId, REMOTE_PLUGIN_CALL_INVOKE_CHANNEL, [{
          version: REMOTE_PLUGIN_CALL_PROTOCOL_VERSION,
          op: 'catalog-pull',
        }]),
        new Promise<never>((_, reject) => {
          const t = setTimeout(() => reject(new Error('PULL_TIMEOUT')), pullTimeoutMs);
          t.unref?.();
        }),
      ]);
      if (
        accountGen !== startAccGen
        || peerGen(peerId) !== startPeerGen
        || catalogSeq(peerId) !== startCatalogSeq
        || !handshake.isSupported(peerId)
      ) {
        return false;
      }
      const rec = reply && typeof reply === 'object' ? (reply as Record<string, unknown>) : null;
      if (rec?.ok === true && rec.snapshot && typeof rec.snapshot === 'object') {
        const prevVersion = catalogStore.getDevice(peerId)?.catalogVersion;
        const applied = catalogStore.applySnapshot(
          peerId,
          rec.snapshot as Extract<RemotePluginCatalogPushFrame, { kind: 'snapshot' }>,
        );
        if (applied) {
          bumpCatalogSeq(peerId);
          if (prevVersion !== catalogStore.getDevice(peerId)?.catalogVersion) {
            infoCache.invalidateDevice(peerId);
          }
        }
        return applied;
      }
      return false;
    } catch {
      return false;
    }
  }

  function peerNotSupportedFailure(deviceId: string): { errorCode: string; message: string } {
    if (deps.getPeerStatus) {
      const status = deps.getPeerStatus(deviceId);
      if (status === 'offline') {
        return {
          errorCode: 'REMOTE_UNAVAILABLE',
          message: uiText('remotePluginCall.peerOffline', '目标电脑当前不在线，请确认该电脑已开机并登录同一账号后再试。'),
        };
      }
      if (status === 'control_disabled') {
        return {
          errorCode: 'PERMISSION_DENIED',
          message: uiText('remotePluginCall.peerControlDisabled', '目标电脑未开启远程控制，请先在该电脑的 Cindy 设置中开启「允许远程控制」。'),
        };
      }
      if (status === 'local_disabled') {
        return {
          errorCode: 'PERMISSION_DENIED',
          message: uiText('remotePluginCall.localControlDisabled', '本机已关闭对目标电脑的远程控制，请在当前设备的 Cindy 设置中重新开启。'),
        };
      }
      if (status === 'revoked') {
        return {
          errorCode: 'PERMISSION_DENIED',
          message: uiText('remotePluginCall.peerRevoked', '目标电脑已撤销当前设备的远程访问权限。'),
        };
      }
      if (status === 'local_revoked') {
        return {
          errorCode: 'PERMISSION_DENIED',
          message: uiText('remotePluginCall.localRevoked', '本机已撤销与目标电脑的远程访问授权，请在当前设备的 Cindy 设置中重新授权。'),
        };
      }
      if (status === 'unsupported_platform') {
        return {
          errorCode: 'REMOTE_UNSUPPORTED',
          message: uiText('remotePluginCall.peerUnsupportedPlatform', '目标设备暂不支持作为跨设备插件运行端（仅支持桌面端）。'),
        };
      }
      handshake.ensureProbed(deviceId);
      if (handshake.isInitialHandshakePending(deviceId)) {
        return {
          errorCode: 'REMOTE_UNAVAILABLE',
          message: uiText('remotePluginCall.peerSyncing', '正在与目标电脑建立跨设备插件连接，请稍后重试。'),
        };
      }
      return {
        errorCode: 'REMOTE_UNSUPPORTED',
        message: uiText('remotePluginCall.peerVersionUnsupported', '目标电脑的 Cindy 版本暂不支持跨设备插件调用，请先更新目标电脑上的 Cindy。'),
      };
    }

    if (deps.isPeerEligible(deviceId)) {
      handshake.ensureProbed(deviceId);
      if (handshake.isInitialHandshakePending(deviceId)) {
        return {
          errorCode: 'REMOTE_UNAVAILABLE',
          message: uiText('remotePluginCall.peerSyncing', '正在与目标电脑建立跨设备插件连接，请稍后重试。'),
        };
      }
      return {
        errorCode: 'REMOTE_UNSUPPORTED',
        message: uiText('remotePluginCall.peerVersionUnsupported', '目标电脑的 Cindy 版本暂不支持跨设备插件调用，请先更新目标电脑上的 Cindy。'),
      };
    }
    return {
      errorCode: 'REMOTE_UNSUPPORTED',
      message: uiText('remotePluginCall.peerUnsupportedOrOffline', '目标电脑离线、未开启远程控制，或版本暂不支持跨设备插件调用。'),
    };
  }

  async function ensureCatalogHydrated(filterDeviceId?: string): Promise<{ partial: boolean }> {
    const peerList = filterDeviceId ? [filterDeviceId] : deps.listOnlinePeerIds();
    let pendingHandshake = false;
    for (const peer of peerList) {
      if (!handshake.isSupported(peer) && deps.isPeerEligible(peer)) {
        handshake.ensureProbed(peer);
        if (handshake.isInitialHandshakePending(peer)) pendingHandshake = true;
      }
    }
    const candidates = peerList.filter((peer) => handshake.isSupported(peer) && !catalogStore.hasDevice(peer));
    if (candidates.length === 0) return { partial: pendingHandshake };

    let partial = pendingHandshake;
    const pullTimeoutMs = deps.pullTimeoutMs ?? DEFAULT_PULL_TIMEOUT_MS;
    const queue = [...candidates];
    const workers = Array.from({ length: Math.min(MAX_CONCURRENT_PULLS, queue.length) }, async () => {
      while (queue.length > 0) {
        const peerId = queue.shift()!;
        const ok = await pullPeerCatalog(peerId, pullTimeoutMs);
        if (!ok) partial = true;
      }
    });
    await Promise.all(workers);
    return { partial };
  }

  async function listRemotePlugins(filterDeviceId?: string): Promise<{
    entries: RemotePluginCatalogEntry[];
    partial: boolean;
  }> {
    if (filterDeviceId && !handshake.isSupported(filterDeviceId)) {
      if (deps.isPeerEligible(filterDeviceId)) {
        handshake.ensureProbed(filterDeviceId);
        return { entries: [], partial: handshake.isInitialHandshakePending(filterDeviceId) };
      }
      return { entries: [], partial: false };
    }
    const { partial } = await ensureCatalogHydrated(filterDeviceId);
    const entries = catalogStore
      .listAll(filterDeviceId)
      .filter((entry) => handshake.isSupported(entry.deviceId));
    return { entries, partial };
  }

  async function searchRemotePlugins(query: string): Promise<{
    entries: RemotePluginCatalogEntry[];
    partial: boolean;
  }> {
    const { partial } = await ensureCatalogHydrated();
    const entries = catalogStore
      .search(query)
      .filter((entry) => handshake.isSupported(entry.deviceId));
    return { entries, partial };
  }

  function findMatchingRemotePlugins(ghostId: string, namespace?: string | null): RemotePluginCatalogEntry[] {
    return catalogStore
      .findMatching(ghostId, namespace)
      .filter((entry) => handshake.isSupported(entry.deviceId));
  }

  async function getRemotePluginInfo(
    deviceId: string,
    ghostId: string,
    namespace?: string | null,
    options?: { preSend?: () => void },
  ): Promise<
    | { ok: true; ghost: CindyGhostInfo; deviceId: string; deviceName?: string }
    | { ok: false; errorCode: string; message: string; candidates?: Array<{ ghostId: string; namespace?: string | null }> }
  > {
    if (!handshake.isSupported(deviceId)) {
      const failure = peerNotSupportedFailure(deviceId);
      return { ok: false, errorCode: failure.errorCode, message: failure.message };
    }
    const matchingCards = catalogStore.findCards(deviceId, ghostId, namespace);
    if (namespace === undefined && matchingCards.length > 1) {
      return {
        ok: false,
        errorCode: 'AMBIGUOUS_GHOST_ID',
        message: uiText('remotePluginCall.ambiguousPlugin', '目标电脑上存在多个同名插件，请传 namespace 消歧。'),
        candidates: matchingCards.map((card) => ({
          ghostId: card.ghostId,
          ...(card.namespace !== undefined ? { namespace: card.namespace } : {}),
        })),
      };
    }
    const catalogCard = matchingCards.length === 1 ? matchingCards[0]! : null;
    if (catalogCard) {
      const cached = infoCache.get(deviceId, ghostId, catalogCard.namespace ?? namespace, catalogCard.catalogVersion);
      if (cached) {
        return {
          ok: true,
          ghost: cached.ghost,
          deviceId,
          ...(catalogCard.deviceName ? { deviceName: catalogCard.deviceName } : {}),
        };
      }
    }
    const startAccGen = accountGen;
    const startPeerGen = peerGen(deviceId);
    const startCatalogSeq = catalogSeq(deviceId);
    try {
      const reply = await deps.invokePeer(
        deviceId,
        REMOTE_PLUGIN_CALL_INVOKE_CHANNEL,
        [{
          version: REMOTE_PLUGIN_CALL_PROTOCOL_VERSION,
          op: 'info',
          ghostId,
          ...(namespace !== undefined ? { namespace } : {}),
        }],
        options?.preSend ? { preSend: options.preSend } : undefined,
      );
      const rec = reply && typeof reply === 'object' ? (reply as Record<string, unknown>) : null;
      if (rec?.ok !== true || !rec.ghost || !rec.approvalSnapshot) {
        return {
          ok: false,
          errorCode: typeof rec?.errorCode === 'string' ? rec.errorCode : 'GHOST_NOT_FOUND',
          message: typeof rec?.message === 'string'
            ? rec.message
            : uiText('remotePluginCall.infoUnavailable', '无法获取目标电脑上的插件详情。'),
          ...(Array.isArray(rec?.candidates)
            ? { candidates: rec.candidates as Array<{ ghostId: string; namespace?: string | null }> }
            : {}),
        };
      }
      if (accountGen !== startAccGen || peerGen(deviceId) !== startPeerGen || !handshake.isSupported(deviceId)) {
        return {
          ok: false,
          errorCode: 'REMOTE_UNAVAILABLE',
          message: uiText('remotePluginCall.stateChanged', '目标电脑连接或账号状态已变化，请重试。'),
        };
      }
      const approvalSnapshot = rec.approvalSnapshot as RemoteGhostApprovalSnapshot;
      const ghost = rec.ghost as CindyGhostInfo;
      const catalogVersion = typeof rec.catalogVersion === 'string' ? rec.catalogVersion : approvalSnapshot.catalogVersion;
      const deviceName = typeof rec.deviceName === 'string'
        ? rec.deviceName
        : (catalogCard?.deviceName ?? deps.getPeerDisplayName?.(deviceId));
      const liveCatalogVersion = catalogStore.getDevice(deviceId)?.catalogVersion;
      if (catalogSeq(deviceId) !== startCatalogSeq && liveCatalogVersion && liveCatalogVersion !== catalogVersion) {
        return {
          ok: false,
          errorCode: 'REMOTE_STATE_CHANGED',
          message: uiText('remotePluginCall.approvalChanged', '目标电脑上的插件版本、实例或审批策略已变化，请重新查询插件信息并确认后再试。'),
        };
      }
      const canCache = catalogSeq(deviceId) === startCatalogSeq || !liveCatalogVersion || liveCatalogVersion === catalogVersion;
      if (canCache) {
        infoCache.set({
          deviceId,
          ghostId: approvalSnapshot.ghostId,
          namespace: approvalSnapshot.namespace ?? null,
          catalogVersion,
          approvalToken: approvalSnapshot.approvalToken,
          ghost,
          approvalSnapshot,
        });
      }
      return {
        ok: true,
        ghost,
        deviceId,
        ...(deviceName ? { deviceName } : {}),
      };
    } catch (err) {
      const formatted = formatRemotePluginTransportError(err);
      return {
        ok: false,
        errorCode: formatted.errorCode,
        message: formatted.message,
      };
    }
  }

  function toManualErrorCode(code: string): CindyGhostManualResult['errorCode'] {
    switch (code) {
      case 'PERMISSION_DENIED':
      case 'REMOTE_UNSUPPORTED':
      case 'REMOTE_UNAVAILABLE':
      case 'REMOTE_SETUP_REQUIRED':
      case 'GHOST_NOT_FOUND':
      case 'MANUAL_PATH_NOT_FOUND':
      case 'MANUAL_INVALID_ARGUMENT':
      case 'MANUAL_UNAVAILABLE':
      case 'INTERNAL':
        return code;
      case 'INVALID_PARAMS':
        return 'MANUAL_INVALID_ARGUMENT';
      default:
        return 'REMOTE_UNAVAILABLE';
    }
  }

  async function readRemotePluginManual(
    deviceId: string,
    request: RemoteGhostManualRequest,
    options?: { preSend?: () => void },
  ): Promise<CindyGhostManualResult> {
    if (!handshake.isSupported(deviceId)) {
      const failure = peerNotSupportedFailure(deviceId);
      return {
        ok: false,
        manual: [],
        content: '',
        errorCode: toManualErrorCode(failure.errorCode),
        message: failure.message,
      };
    }
    try {
      const reply = await deps.invokePeer(
        deviceId,
        REMOTE_PLUGIN_CALL_INVOKE_CHANNEL,
        [{
          version: REMOTE_PLUGIN_CALL_PROTOCOL_VERSION,
          op: 'manual',
          ...request,
        }],
        options?.preSend ? { preSend: options.preSend } : undefined,
      );
      if (reply && typeof reply === 'object' && 'ok' in reply) {
        return reply as CindyGhostManualResult;
      }
      return {
        ok: false,
        manual: [],
        content: '',
        errorCode: 'REMOTE_UNAVAILABLE',
        message: uiText('remotePluginCall.manualInvalidResponse', '目标电脑未返回有效的插件手册结果。'),
      };
    } catch (err) {
      const formatted = formatRemotePluginTransportError(err);
      return {
        ok: false,
        manual: [],
        content: '',
        errorCode: toManualErrorCode(formatted.errorCode),
        message: formatted.message,
      };
    }
  }

  async function callRemotePluginTool(
    deviceId: string,
    request: Omit<Extract<RemotePluginInvokeRequest, { op: 'call-submit' }>, 'version' | 'op' | 'callId'> & {
      callId?: string;
    },
    signal?: AbortSignal,
    options?: { preSend?: () => void; sessionId?: string; toolUseId?: string; bypassPermissions?: boolean },
  ): Promise<RemotePluginReceiptPushFrame['response']> {
    if (!handshake.isSupported(deviceId)) {
      const failure = peerNotSupportedFailure(deviceId);
      return { ok: false, errorCode: failure.errorCode, message: failure.message };
    }

    const matchingCards = catalogStore.findCards(deviceId, request.ghostId, request.namespace);
    if (request.namespace === undefined && matchingCards.length > 1) {
      return {
        ok: false,
        errorCode: 'AMBIGUOUS_GHOST_ID',
        message: uiText('remotePluginCall.ambiguousPlugin', '目标电脑上存在多个同名插件，请传 namespace 消歧。'),
      };
    }
    const card = matchingCards.length === 1 ? matchingCards[0]! : null;
    const liveNamespace = card?.namespace ?? request.namespace;
    const cached = infoCache.get(deviceId, request.ghostId, liveNamespace, card?.catalogVersion);

    const binding = consumeApprovalBinding(options?.sessionId, options?.toolUseId);
    const evictedKey = consumeEvictedApprovalKey(options?.sessionId, options?.toolUseId);
    const prompted = consumePromptedApproval(options?.sessionId, options?.toolUseId);
    const approvalChangedResponse = () => ({
      ok: false as const,
      errorCode: 'APPROVAL_CHANGED',
      message: uiText(
        'remotePluginCall.approvalChanged',
        '目标电脑上的插件版本、实例或审批策略已变化，请重新查询插件信息并确认后再调用。',
      ),
    });

    let expectedApprovalToken = request.expectedApprovalToken ?? cached?.approvalToken ?? card?.approvalToken;
    if (binding) {
      const expired = isApprovalBindingExpired(binding, now());
      const liveToken = cached?.approvalToken ?? card?.approvalToken;
      const targetMismatch =
        binding.deviceId !== deviceId
        || binding.ghostId !== request.ghostId
        || binding.tool !== request.tool
        || (binding.resolvedNamespace !== undefined && liveNamespace !== binding.resolvedNamespace);
      if (binding.revoked || expired || !liveToken || liveToken !== binding.approvalToken || targetMismatch) {
        return approvalChangedResponse();
      }
      expectedApprovalToken = binding.approvalToken;
    } else if (evictedKey) {
      return approvalChangedResponse();
    } else {
      const trimmedSessionId = options?.sessionId?.trim();
      const trimmedToolUseId = options?.toolUseId?.trim();
      const sessionHadEviction = Boolean(
        trimmedSessionId
        && (evictedApprovalSessionsOverflow || evictedApprovalSessions.has(trimmedSessionId)),
      );
      if (trimmedSessionId && trimmedToolUseId && sessionHadEviction && !prompted && !options?.bypassPermissions) {
        return approvalChangedResponse();
      }
    }

    const response = await callClient.call(
      deviceId,
      {
        ...request,
        ...(expectedApprovalToken ? { expectedApprovalToken } : {}),
      },
      signal,
      options?.preSend ? { preSend: options.preSend } : undefined,
    );

    if (!response.ok && (response.errorCode === 'PERMISSION_DENIED' || response.errorCode === 'GHOST_NOT_FOUND')) {
      infoCache.invalidateDevice(deviceId);
      invalidateApprovalBindingsForDevice(deviceId);
      void pullPeerCatalog(deviceId);
    }

    return response;
  }

  function resolveRemoteToolApproval(target: {
    device: string;
    ghostId: string;
    namespace?: string | null;
    tool: string;
    sessionId?: string;
    toolUseId?: string;
  }): RemoteGhostEffectiveToolApproval | null {
    const returnPromptPolicy = (
      policy: Exclude<RemoteGhostEffectiveToolApproval, 'auto-approve'>,
    ): RemoteGhostEffectiveToolApproval => {
      recordPromptedApproval(target.sessionId, target.toolUseId);
      return policy;
    };
    const nsKey = remotePluginNamespaceKey(target.namespace);
    if (!handshake.isSupported(target.device)) {
      return returnPromptPolicy('prompt-each-time');
    }
    const matchingCards = catalogStore.findCards(target.device, target.ghostId, target.namespace);
    if (target.namespace === undefined && matchingCards.length > 1) {
      return returnPromptPolicy('prompt-each-time');
    }
    const card = matchingCards.length === 1 ? matchingCards[0]! : null;
    const resolvedNamespace = card?.namespace ?? target.namespace;
    const resolved = infoCache.resolveEffectiveToolApproval(
      target.device,
      target.ghostId,
      resolvedNamespace,
      target.tool,
      card?.catalogVersion,
    );
    const policy = resolved?.policy ?? 'prompt-each-time';
    if (policy === 'auto-approve' && resolved) {
      const trimmedSessionId = target.sessionId?.trim();
      const trimmedToolUseId = target.toolUseId?.trim();
      if (!trimmedSessionId || !trimmedToolUseId) {
        return returnPromptPolicy('prompt-each-time');
      }
      const recorded = recordApprovalBinding(trimmedSessionId, trimmedToolUseId, {
        sessionId: trimmedSessionId,
        deviceId: target.device,
        ghostId: target.ghostId,
        namespaceKey: nsKey,
        ...(resolvedNamespace !== undefined ? { resolvedNamespace } : {}),
        tool: target.tool,
        policy,
        approvalToken: resolved.approvalToken,
        catalogVersion: resolved.catalogVersion,
        recordedAt: now(),
      });
      if (!recorded) return returnPromptPolicy('prompt-each-time');
      return policy;
    }
    return returnPromptPolicy(policy === 'prompt' ? 'prompt' : 'prompt-each-time');
  }

  function onPeerOnline(peerId: string): void {
    handshake.probe(peerId);
  }

  function onPeerControlDisabled(peerId: string): void {
    bumpPeerGen(peerId);
    bumpCatalogSeq(peerId);
    handshake.invalidateTargetOnly(peerId);
    catalogStore.resetPeerSession(peerId);
    infoCache.invalidateDevice(peerId);
    invalidateApprovalBindingsForDevice(peerId);
    callClient.failDevice(peerId);
  }

  function disconnectPeer(peerId: string, clientMessage?: string): void {
    bumpPeerGen(peerId);
    bumpCatalogSeq(peerId);
    bumpLocalCatalogSessionGen(peerId);
    lastSentLocalCatalogSeqByPeer.delete(peerId);
    handshake.invalidate(peerId);
    catalogStore.resetPeerSession(peerId);
    infoCache.invalidateDevice(peerId);
    invalidateApprovalBindingsForDevice(peerId);
    callClient.failDevice(peerId, clientMessage);
    callManager.cancelForCaller(peerId);
  }

  function onPeerOffline(peerId: string): void {
    disconnectPeer(peerId);
  }

  function onPeerRevoked(peerId: string): void {
    bumpPeerGen(peerId);
    bumpCatalogSeq(peerId);
    bumpLocalCatalogSessionGen(peerId);
    lastSentLocalCatalogSeqByPeer.delete(peerId);
    broadcastLocalRevocation([peerId]);
    handshake.invalidate(peerId);
    catalogStore.revokeDevice(peerId);
    infoCache.invalidateDevice(peerId);
    invalidateApprovalBindingsForDevice(peerId);
    callClient.failDevice(peerId);
    callManager.cancelForCaller(peerId, { clearReceipts: true });
  }

  function onPeerRestored(peerId: string): void {
    bumpPeerGen(peerId);
    bumpCatalogSeq(peerId);
    bumpLocalCatalogSessionGen(peerId);
    lastSentLocalCatalogSeqByPeer.delete(peerId);
    handshake.invalidate(peerId);
    catalogStore.resetPeerSession(peerId);
    infoCache.invalidateDevice(peerId);
    invalidateApprovalBindingsForDevice(peerId);
    if (deps.isPeerEligible(peerId)) {
      handshake.probe(peerId);
    } else if (deps.canAcceptInboundFrom(peerId) && deps.listOnlinePeerIds().includes(peerId)) {
      handshake.notifyRestored(peerId);
    }
  }

  function onRemoteControlChanged(enabled: boolean): void {
    if (!enabled) {
      broadcastLocalRevocation();
      callManager.cancelAll({ clearReceipts: true });
    } else {
      localRevocationEpoch += 1;
      void publishLocalCatalogChange();
    }
  }

  function onAccountChanged(): void {
    accountGen += 1;
    peerGens.clear();
    catalogSeqs.clear();
    localCatalogSessionGens.clear();
    lastSentLocalCatalogSeqByPeer.clear();
    if (publishChangeTimer) {
      clearTimeout(publishChangeTimer);
      publishChangeTimer = null;
    }
    broadcastLocalRevocation();
    handshake.reset();
    catalogStore.clear();
    infoCache.clear();
    approvalBindings.clear();
    promptedApprovals.clear();
    evictedApprovalKeys.clear();
    evictedApprovalSessions.clear();
    evictedApprovalSessionsOverflow = false;
    callClient.failAll();
    callManager.cancelAll({ clearReceipts: true });
  }

  function onTransportDisconnected(keepPeer?: (peerId: string) => boolean): void {
    const message = uiText(
      'remotePluginCall.resultUnknownTransportDisconnected',
      '本机与设备互联中转已断开，无法确认在途远程插件调用结果；如涉及写入请先核对实际状态。',
    );
    if (!keepPeer) {
      accountGen += 1;
      peerGens.clear();
      catalogSeqs.clear();
      localCatalogSessionGens.clear();
      lastSentLocalCatalogSeqByPeer.clear();
      handshake.reset();
      catalogStore.clear();
      infoCache.clear();
      invalidateApprovalBindingsForDevice();
      callClient.failAll(message);
      callManager.cancelAll();
      return;
    }
    const trackedPeers = new Set<string>();
    for (const peerId of peerGens.keys()) trackedPeers.add(peerId);
    for (const peerId of catalogSeqs.keys()) trackedPeers.add(peerId);
    for (const peerId of localCatalogSessionGens.keys()) trackedPeers.add(peerId);
    for (const peerId of lastSentLocalCatalogSeqByPeer.keys()) trackedPeers.add(peerId);
    for (const peerId of handshake.trackedPeers()) trackedPeers.add(peerId);
    for (const peerId of catalogStore.trackedDevices()) trackedPeers.add(peerId);
    for (const peerId of infoCache.trackedDevices()) trackedPeers.add(peerId);
    for (const peerId of callClient.pendingDevices()) trackedPeers.add(peerId);
    for (const peerId of callManager.activeCallers()) trackedPeers.add(peerId);
    for (const rec of approvalBindings.values()) trackedPeers.add(rec.deviceId);
    for (const peerId of trackedPeers) {
      if (!keepPeer(peerId)) {
        disconnectPeer(peerId, message);
      }
    }
  }

  return {
    handshake,
    catalogStore,
    infoCache,
    callManager,
    callClient,
    handleCatalogPush,
    handleReceiptPush,
    handleInvoke,
    publishLocalCatalogChange,
    scheduleLocalCatalogChange,
    listRemotePlugins,
    searchRemotePlugins,
    findMatchingRemotePlugins,
    getRemotePluginInfo,
    readRemotePluginManual,
    callRemotePluginTool,
    captureMediaTransfer() {
      const downloadToFile = deps.downloadMediaToFile;
      return downloadToFile ? { downloadToFile, isCurrent: () => true } : null;
    },
    captureMediaSource(deviceId: string, url: string) {
      const gen = accountGen;
      const peer = peerGen(deviceId);
      const assertCurrent = () => {
        if (!/^cindy-media:\/\/blobs\/[a-f0-9]{64}\.[a-z0-9]{2,5}$/.test(url) ||
            gen !== accountGen || peer !== peerGen(deviceId) || !deps.isPeerEligible(deviceId) ||
            !handshake.isSupported(deviceId)) throw new Error('REMOTE_MEDIA_UNAVAILABLE');
      };
      return {
        assertCurrent,
        async fetch(metadataOnly: boolean, check: () => void, signal?: AbortSignal) {
          const preSend = () => { assertCurrent(); check(); };
          preSend();
          const response = await deps.invokePeer(deviceId, DL_MEDIA_FETCH_CHANNEL, [
            { url, prepareOnly: metadataOnly, metadataOnly, skipCache: !metadataOnly },
          ], { preSend, ...(signal ? { cancelWait: signal } : {}) });
          preSend();
          return response;
        },
      };
    },
    resolveRemoteToolApproval,
    onPeerOnline,
    onPeerControlDisabled,
    onPeerOffline,
    onPeerRevoked,
    onPeerRestored,
    onRemoteControlChanged,
    onAccountChanged,
    onTransportDisconnected,
    isPeerSupported: (peerId: string) => handshake.isSupported(peerId),
    getPeerDisplayName: (peerId: string) =>
      catalogStore.getDevice(peerId)?.deviceName ?? deps.getPeerDisplayName?.(peerId),
  };
}

export type RemotePluginCallService = ReturnType<typeof createRemotePluginCallService>;

export type RemotePluginCallerGuard = (context: {
  sessionId?: string;
  sessionInstanceId?: string;
} | undefined) => {
  allowed: boolean;
  assertCurrent: () => void;
};

let activeRemotePluginCallService: RemotePluginCallService | null = null;
let remotePluginCallerGuard: RemotePluginCallerGuard | null = null;

export function setActiveRemotePluginCallService(service: RemotePluginCallService | null): void {
  activeRemotePluginCallService = service;
}

export function getActiveRemotePluginCallService(): RemotePluginCallService | null {
  return activeRemotePluginCallService;
}

export function setRemotePluginCallerGuard(guard: RemotePluginCallerGuard | null): void {
  remotePluginCallerGuard = guard;
}

export function captureRemotePluginCallerGuard(context: {
  sessionId?: string;
  sessionInstanceId?: string;
} | undefined): { allowed: boolean; assertCurrent: () => void } {
  if (!remotePluginCallerGuard) {
    return {
      allowed: false,
      assertCurrent: () => {
        throw new Error('[PERMISSION_DENIED] Remote plugin caller authorization is unavailable');
      },
    };
  }
  return remotePluginCallerGuard(context);
}

export function installedGhostStorageKey(ghost: InstalledGhost): string {
  return installedGhostStoragePart(ghost);
}
