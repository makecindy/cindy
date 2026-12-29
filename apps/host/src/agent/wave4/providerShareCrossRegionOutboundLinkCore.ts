import { addAbortListener } from 'node:events';
import {
  REMOTE_AGENT_CHANNEL,
  REMOTE_AGENT_MAX_UPLOAD_CHUNKS,
  REMOTE_AGENT_UPLOAD_CHUNK_BYTES,
  isScopedPeer,
  parseProviderSharePeer,
} from '@cindy/device-link';
import { createIpcError, isIpcError } from '../../../../desktop/src/shared/ipc-errors.js';
import type { HostCrossRegionInvokePorts } from './providerShareCrossRegionInvokeCore.js';
import type {
  HostCrossRegionLinkClient,
  HostCrossRegionLiveCore,
  HostCrossRegionPeerHandle,
} from './providerShareCrossRegionLiveCore.js';

export const CROSS_REGION_SHARE_GUEST_OUTBOUND_LINK_NOTES = {
  dormant: '跨区分享来宾的对话发送口，暂无生产调用者，不注册通道，不放开任何既有拒绝点，不接 wrapContinuity。',
  scope: '只接受当前收到的跨区分享属主对端，只走 REMOTE_AGENT_CHANNEL，只放行 open/upload/call/poll/push/reply/close 且形状合法；同区或跨区判定中途变化即拒绝。',
  checks: '先订阅 onStateChanged 再取授权与连接身份；客户端缺少任意连接代次/关闭/状态订阅方法时 connectionStamp 返回 null 并拒绝发送；换连接、换客户端、换凭据代次、换对端链路代次或权限 ABA 变化时 stamp 必变。',
  presend: '仅 open 与 upload 可在连接不可用时建链并按活跃等待方集合隔离核验；所有操作走 guarded 分支并同时传 cancelBeforeWrite 与 cancelWait，失效时同步中止两者并撤回排队帧；preSend 每次写出前复核均转调，beforeDispatch 每请求只转调一次。',
} as const;

export const CROSS_REGION_SHARE_GUEST_OUTBOUND_OPS: ReadonlySet<string> = new Set([
  'open', 'call', 'poll', 'push', 'reply', 'close', 'upload',
]);

export interface CrossRegionShareGuestOutboundSendOptions {
  beforeDispatch(): void;
  preSend(): void;
  readonly cancelBeforeWrite: AbortSignal;
  onRequestWritten(): void;
}

export interface CrossRegionShareGuestOutboundReply {
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: { code?: string; message?: string };
}

export interface CrossRegionShareGuestOutboundLink {
  connectionStamp(wirePeer: string): string | null;
  send(wirePeer: string, args: unknown[], options: CrossRegionShareGuestOutboundSendOptions): Promise<CrossRegionShareGuestOutboundReply>;
  readonly changes: readonly ((listener: () => void) => () => void)[];
}

export interface CrossRegionShareGuestOutboundLinkPorts {
  readonly session: Pick<HostCrossRegionLiveCore, 'hasShare' | 'hasReadyLink' | 'capturePeerHandle' | 'onStateChanged'>;
  readonly invokePorts: Pick<
    HostCrossRegionInvokePorts,
    'isCrossRegionProviderShareTarget' | 'canCancelCrossRegionInvokeBeforeWrite' | 'renewCrossRegionProviderShareLink' | 'crossRegionInvoke'
  >;
  current(): boolean;
  assertWritable(): void;
  ownerScopeKey(): string;
  holdGeneration(): number | undefined;
  isSameRegionShare?(shareId: string): boolean;
  timeoutMs?: number;
  readonly extraChanges?: readonly ((listener: () => void) => () => void)[];
}

interface VerifiedCrossRegionClient extends HostCrossRegionLinkClient {
  getConnectionEpoch(): number;
  getPeerLinkGeneration(dst: string): number;
  isOutboundExplicitlyClosed(dst: string): boolean;
  onStatusChange(cb: (status: string) => void): () => void;
}

interface PinnedIdentity {
  readonly handle: HostCrossRegionPeerHandle;
  readonly client: VerifiedCrossRegionClient;
  readonly clientId: number;
  readonly credentialGeneration: number;
  readonly connectionEpoch: number;
  readonly peerLinkGeneration: number;
  readonly permissionEpoch: number;
  readonly owner: string;
  readonly hold: number | null;
}

interface OutboundOpeningWaiter {
  readonly preWait: () => void;
  readonly preSend: () => void;
}

interface OutboundOpeningEntry {
  readonly hostDeviceId: string;
  readonly client: VerifiedCrossRegionClient;
  readonly credentialGeneration: number;
  readonly permissionEpoch: number;
  readonly owner: string;
  readonly hold: number | null;
  readonly waiters: Set<OutboundOpeningWaiter>;
  readonly entryAbort: AbortController;
  work: Promise<void>;
  settled: boolean;
  failedByGuard: boolean;
}

function denied(message: string): Error {
  return createIpcError('PERMISSION_DENIED', message);
}

function replayRefused(): Error {
  return createIpcError('PERMISSION_DENIED', 'The shared conversation request was already written');
}

function toError(reason: unknown, fallback: string): Error {
  if (isIpcError(reason) || reason instanceof Error) return reason;
  return denied(fallback);
}

function verifiedClient(client: HostCrossRegionLinkClient): VerifiedCrossRegionClient | null {
  if (typeof client.getConnectionEpoch !== 'function'
    || typeof client.getPeerLinkGeneration !== 'function'
    || typeof client.isOutboundExplicitlyClosed !== 'function'
    || typeof client.onStatusChange !== 'function') {
    return null;
  }
  return client as VerifiedCrossRegionClient;
}

const MAX_UPLOAD_BASE64_CHARS = Math.ceil(REMOTE_AGENT_UPLOAD_CHUNK_BYTES / 3) * 4;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export function validUploadRequest(request: { uploadId?: unknown; index?: unknown; data?: unknown }): boolean {
  if (typeof request.uploadId !== 'string' || !request.uploadId || request.uploadId.length > 128) return false;
  if (typeof request.index !== 'number' || !Number.isInteger(request.index)
    || request.index < 0 || request.index >= REMOTE_AGENT_MAX_UPLOAD_CHUNKS) return false;
  if (typeof request.data !== 'string' || request.data.length > MAX_UPLOAD_BASE64_CHARS
    || !BASE64_PATTERN.test(request.data)) return false;
  const decodedBytes = Buffer.byteLength(request.data, 'base64');
  return decodedBytes <= REMOTE_AGENT_UPLOAD_CHUNK_BYTES;
}

function validRequest(args: unknown[]): { op: string } {
  if (!Array.isArray(args) || args.length !== 1) throw denied('A single shared conversation request is required');
  const request = args[0] as { op?: unknown; runId?: unknown; runs?: unknown; uploadId?: unknown; index?: unknown; data?: unknown } | null;
  if (!request || typeof request !== 'object' || Array.isArray(request)) throw denied('A single shared conversation request is required');
  if (typeof request.op !== 'string' || !CROSS_REGION_SHARE_GUEST_OUTBOUND_OPS.has(request.op)) {
    throw denied('Only shared conversation run requests are permitted');
  }
  if (request.op === 'poll') {
    if (!Array.isArray(request.runs)) throw denied('The shared conversation request is malformed');
  } else if (request.op === 'upload') {
    if (!validUploadRequest(request)) throw denied('The shared conversation upload chunk is malformed');
  } else if (typeof request.runId !== 'string' || !request.runId) {
    throw denied('The shared conversation request is malformed');
  }
  return { op: request.op };
}

function raceSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(toError(signal.reason, 'Shared conversation request was stopped'));
  const aborted = Promise.withResolvers<never>();
  const off = addAbortListener(signal, () => {
    aborted.reject(toError(signal.reason, 'Shared conversation request was stopped'));
  });
  void promise.catch(() => undefined);
  return Promise.race([promise, aborted.promise]).finally(() => { off[Symbol.dispose](); });
}

export function createCrossRegionShareGuestOutboundLink(
  ports: CrossRegionShareGuestOutboundLinkPorts,
): CrossRegionShareGuestOutboundLink {
  const clientIds = new WeakMap<object, number>();
  let nextClientId = 0;
  const opening = new Map<string, OutboundOpeningEntry>();

  function clientIdOf(client: object): number {
    let id = clientIds.get(client);
    if (id === undefined) {
      id = ++nextClientId;
      clientIds.set(client, id);
    }
    return id;
  }

  function parseTarget(wirePeer: string): { shareId: string; hostDeviceId: string } | null {
    if (typeof wirePeer !== 'string' || !isScopedPeer(wirePeer)) return null;
    const peer = parseProviderSharePeer(wirePeer);
    if (peer?.role !== 'host') return null;
    if (ports.isSameRegionShare?.(peer.shareId)) return null;
    if (!ports.invokePorts.isCrossRegionProviderShareTarget(wirePeer)) return null;
    return { shareId: peer.shareId, hostDeviceId: peer.deviceId };
  }

  function linkUsable(wirePeer: string, client: VerifiedCrossRegionClient): boolean {
    return client.getStatus() === 'online'
      && ports.invokePorts.canCancelCrossRegionInvokeBeforeWrite(wirePeer)
      && client.isLinkReady(wirePeer)
      && !client.needsLinkRecovery(wirePeer)
      && !client.isOutboundExplicitlyClosed(wirePeer);
  }

  function captureUsableIdentity(wirePeer: string): PinnedIdentity | null {
    try {
      if (!ports.current()) return null;
      ports.assertWritable();
      const target = parseTarget(wirePeer);
      if (!target) return null;
      const handle = ports.session.capturePeerHandle(wirePeer, {
        expectedHostDeviceId: target.hostDeviceId,
        requireCredential: true,
      });
      handle.assertActive();
      if (handle.shareId !== target.shareId || handle.hostDeviceId !== target.hostDeviceId) return null;
      const client = verifiedClient(handle.client);
      if (!client || !linkUsable(wirePeer, client)) return null;
      const connectionEpoch = client.getConnectionEpoch();
      const peerLinkGeneration = client.getPeerLinkGeneration(wirePeer);
      if (!Number.isSafeInteger(connectionEpoch) || !Number.isSafeInteger(peerLinkGeneration)) return null;
      return {
        handle,
        client,
        clientId: clientIdOf(client),
        credentialGeneration: handle.credentialGeneration,
        connectionEpoch,
        peerLinkGeneration,
        permissionEpoch: handle.permissionEpoch,
        owner: ports.ownerScopeKey(),
        hold: ports.holdGeneration() ?? null,
      };
    } catch {
      return null;
    }
  }

  function connectionStamp(wirePeer: string): string | null {
    const identity = captureUsableIdentity(wirePeer);
    if (!identity) return null;
    return JSON.stringify([
      'cross-region',
      identity.owner,
      identity.hold,
      identity.clientId,
      identity.credentialGeneration,
      identity.connectionEpoch,
      identity.peerLinkGeneration,
      identity.permissionEpoch,
    ]);
  }

  async function awaitOpeningEntry(
    entry: OutboundOpeningEntry,
    wirePeer: string,
    waiter: OutboundOpeningWaiter | null,
    cancel: AbortSignal,
  ): Promise<void> {
    if (waiter) entry.waiters.add(waiter);
    const aborted = Promise.withResolvers<never>();
    void aborted.promise.catch(() => undefined);
    const watch = addAbortListener(cancel, () => {
      aborted.reject(toError(cancel.reason, 'Shared conversation request was stopped'));
    });
    try {
      if (cancel.aborted) throw toError(cancel.reason, 'Shared conversation request was stopped');
      await Promise.race([entry.work, aborted.promise]);
    } finally {
      watch[Symbol.dispose]();
      if (waiter) {
        entry.waiters.delete(waiter);
        if (entry.waiters.size === 0 && !entry.settled && cancel.aborted) {
          if (opening.get(wirePeer) === entry) opening.delete(wirePeer);
          if (!entry.entryAbort.signal.aborted) entry.entryAbort.abort(denied('Shared provider peer link open was cancelled'));
        }
      }
    }
  }

  async function ensureLink(
    wirePeer: string,
    hostDeviceId: string,
    client: VerifiedCrossRegionClient,
    credentialGeneration: number,
    permissionEpoch: number,
    owner: string,
    hold: number | null,
    checkWait: () => void,
    checkReady: () => void,
    signal: AbortSignal,
  ): Promise<void> {
    const waiter: OutboundOpeningWaiter = {
      preWait() {
        if (signal.aborted) throw toError(signal.reason, 'Shared conversation request was stopped');
        checkWait();
      },
      preSend() {
        if (signal.aborted) throw toError(signal.reason, 'Shared conversation request was stopped');
        checkReady();
      },
    };
    const matches = (entry: OutboundOpeningEntry) => entry.hostDeviceId === hostDeviceId
      && entry.client === client
      && entry.credentialGeneration === credentialGeneration
      && entry.permissionEpoch === permissionEpoch
      && entry.owner === owner
      && entry.hold === hold;

    while (!linkUsable(wirePeer, client)) {
      waiter.preWait();
      const existing = opening.get(wirePeer);
      if (existing) {
        if (matches(existing) && !existing.failedByGuard) {
          try {
            await awaitOpeningEntry(existing, wirePeer, waiter, signal);
          } catch (error) {
            waiter.preWait();
            if (existing.failedByGuard && opening.get(wirePeer) !== existing) continue;
            throw error;
          }
          waiter.preSend();
          return;
        }
        try {
          await awaitOpeningEntry(existing, wirePeer, null, signal);
        } catch {
          if (signal.aborted) throw toError(signal.reason, 'Shared conversation request was stopped');
        }
        if (opening.get(wirePeer) === existing) opening.delete(wirePeer);
        waiter.preWait();
        continue;
      }

      const entry: OutboundOpeningEntry = {
        hostDeviceId,
        client,
        credentialGeneration,
        permissionEpoch,
        owner,
        hold,
        waiters: new Set([waiter]),
        entryAbort: new AbortController(),
        work: Promise.resolve(),
        settled: false,
        failedByGuard: false,
      };
      const runSharedCheck = (mode: 'wait' | 'send') => {
        let lastError: unknown = null;
        for (const guardWaiter of [...entry.waiters]) {
          try {
            if (mode === 'wait') guardWaiter.preWait();
            else guardWaiter.preSend();
            return;
          } catch (error) {
            entry.waiters.delete(guardWaiter);
            lastError = error;
          }
        }
        entry.failedByGuard = true;
        if (opening.get(wirePeer) === entry) opening.delete(wirePeer);
        const failure = toError(lastError, 'Shared provider peer link open was cancelled');
        if (!entry.entryAbort.signal.aborted) entry.entryAbort.abort(failure);
        throw failure;
      };

      let work: Promise<void>;
      try {
        work = ports.invokePorts.renewCrossRegionProviderShareLink(wirePeer, {
          preWait: () => runSharedCheck('wait'),
          preSend: () => runSharedCheck('send'),
          signal: entry.entryAbort.signal,
          expectedHostDeviceId: hostDeviceId,
          requireCredential: true,
        });
      } catch (error) {
        entry.waiters.delete(waiter);
        throw error;
      }
      entry.work = work;
      void work.finally(() => {
        entry.settled = true;
        if (opening.get(wirePeer) === entry) opening.delete(wirePeer);
      }).catch(() => undefined);
      if (!entry.settled && !entry.failedByGuard) opening.set(wirePeer, entry);

      try {
        await awaitOpeningEntry(entry, wirePeer, waiter, signal);
      } catch (error) {
        waiter.preWait();
        if (entry.failedByGuard && opening.get(wirePeer) !== entry) continue;
        throw error;
      }
      waiter.preSend();
      return;
    }
  }

  async function send(
    wirePeer: string,
    args: unknown[],
    options: CrossRegionShareGuestOutboundSendOptions,
  ): Promise<CrossRegionShareGuestOutboundReply> {
    const request = validRequest(args);
    const callAbort = new AbortController();
    const invalidate = (reason: Error) => {
      if (!callAbort.signal.aborted) callAbort.abort(reason);
    };
    const cleanups: Array<() => void> = [];
    const release = () => {
      for (const cleanup of cleanups.splice(0)) {
        try { cleanup(); } catch { }
      }
    };

    let activeCheck: (() => void) | null = null;
    const probe = () => {
      if (!activeCheck) return;
      try { activeCheck(); } catch (error) { invalidate(toError(error, 'Shared provider connection changed')); }
    };

    try {
      cleanups.push(ports.session.onStateChanged(probe));
      for (const subscribe of ports.extraChanges ?? []) cleanups.push(subscribe(probe));

      if (!ports.current()) throw createIpcError('PRECONDITION_FAILED', 'Cross-region share link is unavailable');
      ports.assertWritable();
      const target = parseTarget(wirePeer);
      if (!target) throw denied('The current received cross-region share owner is required');
      const mayOpenLink = request.op === 'open' || request.op === 'upload';
      const initialHandle = ports.session.capturePeerHandle(wirePeer, {
        expectedHostDeviceId: target.hostDeviceId,
        requireCredential: true,
        ...(mayOpenLink ? { allowPendingSocket: true } : {}),
      });
      if (mayOpenLink) (initialHandle.assertWaitable ?? initialHandle.assertActive)();
      else initialHandle.assertActive();
      if (initialHandle.shareId !== target.shareId || initialHandle.hostDeviceId !== target.hostDeviceId) {
        throw denied('The current received cross-region share owner is required');
      }
      const baseClient = verifiedClient(initialHandle.client);
      if (!baseClient) throw denied('Cross-region share link client lacks required identity controls');
      const owner = ports.ownerScopeKey();
      const hold = ports.holdGeneration() ?? null;
      const initialPermissionEpoch = initialHandle.permissionEpoch;
      const initialCredentialGeneration = initialHandle.credentialGeneration;
      const cancel = AbortSignal.any([options.cancelBeforeWrite, callAbort.signal]);

      const checkAccess = (allowPendingSocket: boolean) => {
        if (callAbort.signal.aborted) throw toError(callAbort.signal.reason, 'Shared conversation request was stopped');
        let failure: Error | null = null;
        try {
          if (!ports.current()) failure = denied('Cross-region share link is unavailable');
          else ports.assertWritable();
          if (!failure && ports.ownerScopeKey() !== owner) failure = denied('Active account changed');
          if (!failure && (ports.holdGeneration() ?? null) !== hold) failure = denied('Profile hold generation changed');
          if (!failure) {
            const latestTarget = parseTarget(wirePeer);
            if (!latestTarget || latestTarget.shareId !== target.shareId || latestTarget.hostDeviceId !== target.hostDeviceId) {
              failure = denied('Cross-region share route changed');
            }
          }
          if (!failure) {
            if (allowPendingSocket) (initialHandle.assertWaitable ?? initialHandle.assertActive)();
            else initialHandle.assertActive();
            const latestHandle = ports.session.capturePeerHandle(wirePeer, {
              expectedHostDeviceId: target.hostDeviceId,
              requireCredential: true,
              ...(allowPendingSocket ? { allowPendingSocket: true } : {}),
            });
            if (latestHandle.client !== baseClient
              || latestHandle.permissionEpoch !== initialPermissionEpoch
              || latestHandle.credentialGeneration !== initialCredentialGeneration) {
              failure = denied('Cross-region share access changed');
            }
          }
        } catch (error) {
          failure = toError(error, 'Cross-region share access changed');
        }
        if (failure) {
          invalidate(failure);
          throw failure;
        }
      };

      const checkWait = () => checkAccess(true);
      const checkReady = () => {
        activeCheck = checkReady;
        checkAccess(false);
      };

      activeCheck = mayOpenLink ? checkWait : checkReady;
      if (mayOpenLink) checkWait();
      else checkReady();

      if (!linkUsable(wirePeer, baseClient)) {
        if (!mayOpenLink) {
          cancel.throwIfAborted();
          options.preSend();
          throw denied('Shared provider peer link is not open');
        }
        await ensureLink(
          wirePeer,
          target.hostDeviceId,
          baseClient,
          initialCredentialGeneration,
          initialPermissionEpoch,
          owner,
          hold,
          checkWait,
          checkReady,
          cancel,
        );
      }

      checkReady();
      const pinned = captureUsableIdentity(wirePeer);
      if (!pinned || pinned.client !== baseClient || pinned.credentialGeneration !== initialCredentialGeneration
        || pinned.permissionEpoch !== initialPermissionEpoch || pinned.owner !== owner || pinned.hold !== hold) {
        throw denied('Shared provider peer link is not open');
      }

      const requireLink = () => {
        checkReady();
        const latest = captureUsableIdentity(wirePeer);
        if (!latest || latest.client !== pinned.client || latest.credentialGeneration !== pinned.credentialGeneration
          || latest.connectionEpoch !== pinned.connectionEpoch || latest.peerLinkGeneration !== pinned.peerLinkGeneration
          || latest.permissionEpoch !== pinned.permissionEpoch || latest.owner !== pinned.owner || latest.hold !== pinned.hold) {
          const reason = denied('Shared provider peer connection changed');
          invalidate(reason);
          throw reason;
        }
      };

      activeCheck = requireLink;
      requireLink();

      let dispatched = false;
      let refused: unknown = null;
      let written = false;
      const preSend = () => {
        if (written) throw replayRefused();
        if (refused) throw refused;
        try {
          cancel.throwIfAborted();
          requireLink();
          if (!dispatched) {
            dispatched = true;
            options.beforeDispatch();
          }
          options.preSend();
          requireLink();
        } catch (error) {
          refused = error;
          throw error;
        }
      };

      const reply = ports.invokePorts.crossRegionInvoke(
        wirePeer,
        REMOTE_AGENT_CHANNEL,
        args,
        ports.timeoutMs,
        {
          preSend,
          beforeDispatch: requireLink,
          cancelBeforeWrite: cancel,
          cancelWait: callAbort.signal,
          liveProviderMetadata: true,
          expectedHostDeviceId: target.hostDeviceId,
          requireCredential: true,
          onRequestWritten() {
            const duplicate = written;
            written = true;
            try {
              options.onRequestWritten();
            } finally {
              if (duplicate) invalidate(replayRefused());
            }
          },
        },
      );
      void reply.catch(() => undefined);

      const result = await raceSignal(reply, callAbort.signal);
      requireLink();
      if (!result || typeof result !== 'object' || typeof result.ok !== 'boolean') {
        throw denied('Unexpected shared conversation reply');
      }
      return result.ok
        ? { ok: true, result: result.result }
        : { ok: false, error: { code: result.error?.code, message: result.error?.message } };
    } finally {
      activeCheck = null;
      release();
    }
  }

  const changes: CrossRegionShareGuestOutboundLink['changes'] = [
    listener => ports.session.onStateChanged(() => { try { listener(); } catch { } }),
    ...(ports.extraChanges ?? []).map(subscribe => (listener: () => void) => subscribe(() => { try { listener(); } catch { } })),
  ];

  return { connectionStamp, send, changes };
}
