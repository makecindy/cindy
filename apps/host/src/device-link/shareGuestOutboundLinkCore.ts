import { addAbortListener } from 'node:events';
import {
  isScopedPeer,
  parseProviderSharePeer,
  type InvokeResultPayload,
} from '@cindy/device-link';
import type { RemoteControlAccessScope } from '../../../desktop/src/main/device-link/remoteControlAccessCore.js';
import { createIpcError, isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import type { HostShareExecutorLink, ShareLinkTarget, SharePeerClosedListener } from '../agent/wave4/providerShareExecutorLinkContract.ts';
import type { ShareRevocationCapture } from './receivedCatalogTransportCore.js';
import {
  resolveShareLinkTarget, resolveShareOwnerConversationTarget, shareLinkRequestOp, type ResolvedShareLinkTarget,
} from './shareLinkTargetCore.ts';

export const SHARE_GUEST_OUTBOUND_LINK_NOTES = {
  dormant: '同区分享来宾的对话发送口，暂无生产调用者，不注册通道，不放开同账号设备的拒绝点。',
  scope: '只接受当前同区已收分享的属主对端，只走远端对话通道，只放行运行生命周期需要的几种请求；错区不走同区发送；属主对话仅 open 与 upload 可在冷链路或恢复时建立并核验连接，call、poll、push、reply、close 不得触发建链。',
  checks: '每次写出前、链路每次复核和回包后都核对分享、区域范围、属主设备、hold、撤权、关闭代次和连接身份。',
  presend: '写出前每次复核都转调调用方的 preSend，任何一次被拒即不写出；beforeDispatch 每个请求只调一次；写出后再有写出前复核即拒绝，链路重连后不沿用旧连接。',
  executor: '同一套复核也用于申请名额的属主目标和实际执行电脑；执行电脑只凭执行器核心给的授权放行，戳不是授权。',
} as const;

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
  readRegionScope?(): string;
  profileHoldGeneration(): number | undefined;
  assertWritable(): void;
  receivedShareHost(shareId: string): string | null;
  isLinkReady(wirePeer: string): boolean;
  needsLinkRecovery(wirePeer: string): boolean;
  isOutboundExplicitlyClosed(wirePeer: string): boolean;
  connectionIdentity(wirePeer: string): ShareGuestOutboundConnectionIdentity;
  captureShareRevocation(shareId: string, hostDeviceId: string, wirePeer: string): ShareRevocationCapture;
  openLink(wirePeer: string, preSend: () => void, shareHostDeviceId: string): Promise<void>;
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

function toError(reason: unknown, fallback: string): Error {
  if (isIpcError(reason) || reason instanceof Error) return reason;
  return denied(fallback);
}

export interface ShareLinks {
  readonly ownerConversation: ShareGuestOutboundLink;
  readonly executor: HostShareExecutorLink;
}

export function createShareGuestOutboundLink(ports: ShareGuestOutboundLinkPorts): ShareGuestOutboundLink {
  return createShareLinks(ports).ownerConversation;
}

export function createShareLinks(ports: ShareGuestOutboundLinkPorts): ShareLinks {
  const connectionIds = new WeakMap<object, number>();
  let nextConnectionId = 0;
  const opening = new Map<string, Promise<void>>();

  const stampable = (wirePeer: string): boolean => {
    if (typeof wirePeer !== 'string' || !isScopedPeer(wirePeer)) return false;
    const peer = parseProviderSharePeer(wirePeer);
    return peer?.role === 'host' && ports.receivedShareHost(peer.shareId) !== null;
  };

  const linkUsable = (wirePeer: string) => ports.isLinkReady(wirePeer)
    && !ports.needsLinkRecovery(wirePeer) && !ports.isOutboundExplicitlyClosed(wirePeer);

  function connectionStamp(wirePeer: string): string | null {
    try {
      if (!ports.current() || !ports.canRegister() || !stampable(wirePeer) || !linkUsable(wirePeer)) return null;
      ports.assertWritable();
      const identity = ports.connectionIdentity(wirePeer);
      let id = connectionIds.get(identity.connection);
      if (id === undefined) {
        id = ++nextConnectionId;
        connectionIds.set(identity.connection, id);
      }
      return JSON.stringify([wirePeer, ports.ownerScopeKey(), ports.readRegionScope?.() ?? '', ports.profileHoldGeneration() ?? null, id,
        identity.connectionEpoch, identity.peerLinkGeneration, identity.closeEpoch]);
    } catch {
      return null;
    }
  }

  async function ensureLink(wirePeer: string, check: () => void, shareHostDeviceId: string): Promise<void> {
    if (linkUsable(wirePeer)) return;
    const shared = opening.get(wirePeer);
    if (shared) {
      await shared;
      check();
      return;
    }
    const work = ports.openLink(wirePeer, check, shareHostDeviceId);
    opening.set(wirePeer, work);
    try {
      await work;
    } finally {
      if (opening.get(wirePeer) === work) opening.delete(wirePeer);
    }
  }

  function guard(share: ResolvedShareLinkTarget, extra?: () => void) {
    if (!ports.current() || !ports.canRegister()) throw createIpcError('PRECONDITION_FAILED', 'Host device link is unavailable');
    ports.assertWritable();
    const wirePeer = share.wirePeer;
    const peerDevice = parseProviderSharePeer(wirePeer)?.deviceId;
    const owner = ports.ownerScopeKey();
    const regionScope = ports.readRegionScope?.() ?? '';
    const hold = ports.profileHoldGeneration();
    const revocation = ports.captureShareRevocation(share.shareId, share.hostDeviceId, share.ownerPeer);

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
        extra?.();
        if (!ports.current() || !ports.canRegister() || ports.ownerScopeKey() !== owner) failure = denied('Shared conversation owner scope changed');
        else if ((ports.readRegionScope?.() ?? '') !== regionScope) failure = denied('Shared conversation region scope changed');
        else if (ports.profileHoldGeneration() !== hold) failure = denied('Shared conversation hold changed');
        else if (ports.receivedShareHost(share.shareId) !== share.hostDeviceId) failure = denied('Approved received share owner changed');
        else {
          ports.assertWritable();
          revocation.assertCurrent();
          share.assertCurrent();
        }
      } catch (error) {
        failure = toError(error, 'Shared conversation authorization changed');
      }
      if (failure) {
        invalidate(failure);
        throw failure;
      }
    };

    try {
      cleanups.push(ports.onAccessChanged(scope => {
        if (scope === 'all' || scope.deviceId === share.hostDeviceId || scope.deviceId === peerDevice
          || scope.deviceId === wirePeer || scope.deviceId === share.ownerPeer) {
          invalidate(denied('Shared provider peer authorization revoked'));
        }
      }));
      cleanups.push(ports.onSharePeerClosed(closed => {
        if (closed === wirePeer || closed === share.ownerPeer) invalidate(denied('Shared provider peer connection closed'));
      }));
      cleanups.push(ports.onLinkLost(lost => {
        if (lost === null || lost === wirePeer) invalidate(denied('Shared provider peer link lost'));
      }));
      cleanups.push(ports.registerStop(() => invalidate(denied('Host device link stopped'))));
    } catch (error) {
      release();
      throw error;
    }
    return { check, callAbort, invalidate, cleanups, release };
  }

  async function send(wirePeer: string, args: unknown[], options: ShareGuestOutboundSendOptions): Promise<ShareGuestOutboundReply> {
    const share = resolveShareOwnerConversationTarget(wirePeer, ports.receivedShareHost);
    if (!share) throw denied('The current received share owner is required');
    const op = shareLinkRequestOp(args, share.ops);
    return guardedSend(share, args, options, op === 'open' || op === 'upload');
  }

  async function guardedSend(share: ResolvedShareLinkTarget, args: unknown[], options: ShareGuestOutboundSendOptions,
    mayOpenLink: boolean): Promise<ShareGuestOutboundReply> {
    const wirePeer = share.wirePeer;
    const { check, callAbort, invalidate, cleanups, release } = guard(share);
    const cancel = AbortSignal.any([options.cancelBeforeWrite, callAbort.signal]);

    try {
      cancel.throwIfAborted();
      check();
      if (!linkUsable(wirePeer)) {
        if (!mayOpenLink) throw denied('Shared provider peer link is not open');
        const openAborted = Promise.withResolvers<never>();
        const watchOpen = addAbortListener(cancel, () => {
          openAborted.reject(toError(cancel.reason, 'Shared conversation request was stopped'));
        });
        try {
          if (cancel.aborted) openAborted.reject(toError(cancel.reason, 'Shared conversation request was stopped'));
          const opened = ensureLink(wirePeer, check, share.hostDeviceId);
          void opened.catch(() => undefined);
          await Promise.race([opened, openAborted.promise]);
        } finally {
          watchOpen[Symbol.dispose]();
        }
      }
      cancel.throwIfAborted();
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

  async function connect(target: ShareLinkTarget, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    const share = resolveShareLinkTarget(target, ports.receivedShareHost);
    const { check, callAbort, cleanups, release } = guard(share, () => signal.throwIfAborted());
    try {
      check();
      if (!linkUsable(share.wirePeer)) {
        const aborted = Promise.withResolvers<never>();
        const stopped = AbortSignal.any([signal, callAbort.signal]);
        const watch = addAbortListener(stopped, () => aborted.reject(toError(stopped.reason, 'Shared computer connection was stopped')));
        cleanups.push(() => watch[Symbol.dispose]());
        if (stopped.aborted) aborted.reject(toError(stopped.reason, 'Shared computer connection was stopped'));
        const opened = ensureLink(share.wirePeer, check, share.hostDeviceId);
        void opened.catch(() => undefined);
        await Promise.race([opened, aborted.promise]);
      }
      check();
      const stamp = linkUsable(share.wirePeer) ? connectionStamp(share.wirePeer) : null;
      if (stamp === null) throw denied('Shared provider peer link is not open');
      return stamp;
    } finally {
      release();
    }
  }

  async function sendTo(target: ShareLinkTarget, args: unknown[], options: ShareGuestOutboundSendOptions): Promise<ShareGuestOutboundReply> {
    const share = resolveShareLinkTarget(target, ports.receivedShareHost);
    shareLinkRequestOp(args, share.ops);
    return guardedSend(share, args, options, false);
  }

  function onPeerClosed(listener: SharePeerClosedListener): () => void {
    const offs = [
      ports.onSharePeerClosed(peer => listener(peer)),
      ports.onLinkLost(peer => listener(peer)),
      ports.registerStop(() => listener(null)),
    ];
    return () => { for (const off of offs.splice(0)) off(); };
  }

  return {
    ownerConversation: { connectionStamp, send, changes },
    executor: { connectionStamp, connect, send: sendTo, onPeerClosed },
  };
}
