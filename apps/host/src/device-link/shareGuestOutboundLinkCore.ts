import { addAbortListener } from 'node:events';
import {
  REMOTE_AGENT_CHANNEL,
  isScopedPeer,
  parseProviderSharePeer,
  type InvokeResultPayload,
} from '@cindy/device-link';
import type { RemoteControlAccessScope } from '../../../desktop/src/main/device-link/remoteControlAccessCore.js';
import { createIpcError, isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import type { ShareRevocationCapture } from './receivedCatalogTransportCore.js';

export const SHARE_GUEST_OUTBOUND_LINK_NOTES = {
  dormant: '同区分享来宾的对话发送口，暂无生产调用者，不注册通道，不放开同账号设备的拒绝点。',
  scope: '只接受当前已收分享的属主对端，只走远端对话通道，只放行运行生命周期需要的几种请求。',
  checks: '每次写出前、链路每次复核和回包后都核对分享、属主设备、hold、撤权、关闭代次和连接身份。',
  presend: '写出前每次复核都转调调用方的 preSend，任何一次被拒即不写出；beforeDispatch 每个请求只调一次；写出后再有写出前复核即拒绝，链路重连后不沿用旧连接。',
} as const;

export const SHARE_GUEST_OUTBOUND_OPS: ReadonlySet<string> = new Set(['open', 'call', 'poll', 'push', 'reply', 'close']);

export interface ShareGuestOutboundSendOptions {
  beforeDispatch(): void;
  preSend(): void;
  readonly cancelBeforeWrite: AbortSignal;
  onRequestWritten(): void;
}

export interface ShareGuestOutboundReply {
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: { code?: string; message?: string };
}

export interface ShareGuestOutboundConnectionIdentity {
  readonly connection: object;
  readonly connectionEpoch: number;
  readonly peerLinkGeneration: number;
  readonly closeEpoch: number;
}

export interface ShareGuestOutboundInvokeOptions {
  preSend(): void;
  beforeDispatch(): void;
  readonly cancelBeforeWrite: AbortSignal;
  readonly cancelWait: AbortSignal;
  onRequestWritten(): void;
}

export interface ShareGuestOutboundLinkPorts {
  current(): boolean;
  canRegister(): boolean;
  ownerScopeKey(): string;
  profileHoldGeneration(): number | undefined;
  assertWritable(): void;
  receivedShareHost(shareId: string): string | null;
  isLinkReady(wirePeer: string): boolean;
  needsLinkRecovery(wirePeer: string): boolean;
  isOutboundExplicitlyClosed(wirePeer: string): boolean;
  connectionIdentity(wirePeer: string): ShareGuestOutboundConnectionIdentity;
  captureShareRevocation(shareId: string, hostDeviceId: string, wirePeer: string): ShareRevocationCapture;
  openLink(wirePeer: string, preSend: () => void): Promise<void>;
  invoke(wirePeer: string, args: unknown[], options: ShareGuestOutboundInvokeOptions): Promise<InvokeResultPayload>;
  onAccessChanged(listener: (scope: RemoteControlAccessScope) => void): () => void;
  onSharePeerClosed(listener: (wirePeer: string) => void): () => void;
  onLinkLost(listener: (wirePeer: string | null) => void): () => void;
  registerStop(listener: () => void): () => void;
}

export interface ShareGuestOutboundLink {
  connectionStamp(wirePeer: string): string | null;
  send(wirePeer: string, args: unknown[], options: ShareGuestOutboundSendOptions): Promise<ShareGuestOutboundReply>;
  readonly changes: readonly ((listener: () => void) => () => void)[];
}

type Target = { readonly shareId: string; readonly hostDeviceId: string };

function denied(message: string): Error {
  return createIpcError('PERMISSION_DENIED', message);
}

function replayRefused(): Error {
  return createIpcError('PERMISSION_DENIED', 'The shared conversation request was already written');
}

function sameIdentity(a: ShareGuestOutboundConnectionIdentity, b: ShareGuestOutboundConnectionIdentity): boolean {
  return a.connection === b.connection
    && a.connectionEpoch === b.connectionEpoch
    && a.peerLinkGeneration === b.peerLinkGeneration
    && a.closeEpoch === b.closeEpoch;
}

function validRequest(args: unknown[]): { op: string } {
  if (!Array.isArray(args) || args.length !== 1) throw denied('A single shared conversation request is required');
  const request = args[0] as { op?: unknown; runId?: unknown; runs?: unknown } | null;
  if (!request || typeof request !== 'object' || Array.isArray(request)) throw denied('A shared conversation request is required');
  if (typeof request.op !== 'string' || !SHARE_GUEST_OUTBOUND_OPS.has(request.op)) {
    throw denied('Only shared conversation run requests are permitted');
  }
  if (request.op === 'poll' ? !Array.isArray(request.runs) : typeof request.runId !== 'string' || !request.runId) {
    throw denied('The shared conversation request is malformed');
  }
  return { op: request.op };
}

function toError(reason: unknown, fallback: string): Error {
  if (isIpcError(reason) || reason instanceof Error) return reason;
  return denied(fallback);
}

export function createShareGuestOutboundLink(ports: ShareGuestOutboundLinkPorts): ShareGuestOutboundLink {
  const connectionIds = new WeakMap<object, number>();
  let nextConnectionId = 0;
  const opening = new Map<string, Promise<void>>();

  const target = (wirePeer: string): Target | null => {
    if (typeof wirePeer !== 'string' || !isScopedPeer(wirePeer)) return null;
    const peer = parseProviderSharePeer(wirePeer);
    if (peer?.role !== 'host') return null;
    if (ports.receivedShareHost(peer.shareId) !== peer.deviceId) return null;
    return { shareId: peer.shareId, hostDeviceId: peer.deviceId };
  };

  const linkUsable = (wirePeer: string) => ports.isLinkReady(wirePeer)
    && !ports.needsLinkRecovery(wirePeer) && !ports.isOutboundExplicitlyClosed(wirePeer);

  function connectionStamp(wirePeer: string): string | null {
    try {
      if (!ports.current() || !ports.canRegister() || !target(wirePeer) || !linkUsable(wirePeer)) return null;
      ports.assertWritable();
      const identity = ports.connectionIdentity(wirePeer);
      let id = connectionIds.get(identity.connection);
      if (id === undefined) {
        id = ++nextConnectionId;
        connectionIds.set(identity.connection, id);
      }
      return JSON.stringify([ports.ownerScopeKey(), ports.profileHoldGeneration() ?? null, id,
        identity.connectionEpoch, identity.peerLinkGeneration, identity.closeEpoch]);
    } catch {
      return null;
    }
  }

  async function ensureLink(wirePeer: string, check: () => void): Promise<void> {
    if (linkUsable(wirePeer)) return;
    const shared = opening.get(wirePeer);
    if (shared) {
      await shared;
      check();
      return;
    }
    const work = ports.openLink(wirePeer, check);
    opening.set(wirePeer, work);
    try {
      await work;
    } finally {
      if (opening.get(wirePeer) === work) opening.delete(wirePeer);
    }
  }

  async function send(wirePeer: string, args: unknown[], options: ShareGuestOutboundSendOptions): Promise<ShareGuestOutboundReply> {
    const request = validRequest(args);
    const share = target(wirePeer);
    if (!share) throw denied('The current received share owner is required');
    if (!ports.current() || !ports.canRegister()) throw createIpcError('PRECONDITION_FAILED', 'Host device link is unavailable');
    ports.assertWritable();
    const owner = ports.ownerScopeKey();
    const hold = ports.profileHoldGeneration();
    const revocation = ports.captureShareRevocation(share.shareId, share.hostDeviceId, wirePeer);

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
    const check = () => {
      if (callAbort.signal.aborted) throw toError(callAbort.signal.reason, 'Shared conversation request was stopped');
      let failure: Error | null = null;
      try {
        if (!ports.current() || !ports.canRegister() || ports.ownerScopeKey() !== owner) failure = denied('Shared conversation owner scope changed');
        else if (ports.profileHoldGeneration() !== hold) failure = denied('Shared conversation hold changed');
        else if (ports.receivedShareHost(share.shareId) !== share.hostDeviceId) failure = denied('Approved received share owner changed');
        else {
          ports.assertWritable();
          revocation.assertCurrent();
        }
      } catch (error) {
        failure = toError(error, 'Shared conversation authorization changed');
      }
      if (failure) {
        invalidate(failure);
        throw failure;
      }
    };

    cleanups.push(ports.onAccessChanged(scope => {
      if (scope === 'all' || scope.deviceId === share.hostDeviceId || scope.deviceId === wirePeer) {
        invalidate(denied('Shared provider peer authorization revoked'));
      }
    }));
    cleanups.push(ports.onSharePeerClosed(closed => {
      if (closed === wirePeer) invalidate(denied('Shared provider peer connection closed'));
    }));
    cleanups.push(ports.onLinkLost(lost => {
      if (lost === null || lost === wirePeer) invalidate(denied('Shared provider peer link lost'));
    }));
    cleanups.push(ports.registerStop(() => invalidate(denied('Host device link stopped'))));

    try {
      check();
      if (!linkUsable(wirePeer)) {
        if (request.op !== 'open') throw denied('Shared provider peer link is not open');
        await ensureLink(wirePeer, check);
      }
      check();
      if (!linkUsable(wirePeer)) throw denied('Shared provider peer link is not open');
      const pinned = ports.connectionIdentity(wirePeer);
      const requireLink = () => {
        check();
        if (!linkUsable(wirePeer) || !sameIdentity(pinned, ports.connectionIdentity(wirePeer))) {
          const reason = denied('Shared provider peer connection changed');
          invalidate(reason);
          throw reason;
        }
      };
      let dispatched = false;
      let refused: unknown = null;
      let written = false;
      const cancel = AbortSignal.any([options.cancelBeforeWrite, callAbort.signal]);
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
      const reply = ports.invoke(wirePeer, args, {
        preSend,
        beforeDispatch: requireLink,
        cancelBeforeWrite: cancel,
        cancelWait: callAbort.signal,
        onRequestWritten() {
          if (written) return;
          written = true;
          options.onRequestWritten();
        },
      });
      void reply.catch(() => undefined);
      const aborted = Promise.withResolvers<never>();
      const watch = addAbortListener(callAbort.signal, () => {
        aborted.reject(toError(callAbort.signal.reason, 'Shared conversation request was stopped'));
      });
      cleanups.push(() => watch[Symbol.dispose]());
      if (callAbort.signal.aborted) aborted.reject(toError(callAbort.signal.reason, 'Shared conversation request was stopped'));
      const result = await Promise.race([reply, aborted.promise]);
      requireLink();
      if (!result || typeof result !== 'object' || typeof result.ok !== 'boolean') throw denied('Unexpected shared conversation reply');
      return result.ok
        ? { ok: true, result: result.result }
        : { ok: false, error: { code: result.error?.code, message: result.error?.message } };
    } finally {
      release();
    }
  }

  const changes: ShareGuestOutboundLink['changes'] = [
    listener => ports.onSharePeerClosed(() => listener()),
    listener => ports.onAccessChanged(() => listener()),
    listener => ports.onLinkLost(() => listener()),
    listener => ports.registerStop(() => listener()),
  ];

  return { connectionStamp, send, changes };
}
