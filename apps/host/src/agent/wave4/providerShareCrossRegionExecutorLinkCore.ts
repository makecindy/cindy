import { addAbortListener } from 'node:events';
import {
  REMOTE_AGENT_CHANNEL,
  isScopedPeer,
  parseProviderSharePeer,
  providerShareHostPeer,
} from '@cindy/device-link';
import { createIpcError, isIpcError } from '../../../../desktop/src/shared/ipc-errors.js';
import {
  resolveShareLinkTarget,
  shareLinkRequestOp,
} from '../../device-link/shareLinkTargetCore.js';
import type { HostCrossRegionInvokePorts } from './providerShareCrossRegionInvokeCore.js';
import type {
  HostCrossRegionLinkClient,
  HostCrossRegionLiveCore,
} from './providerShareCrossRegionLiveCore.js';
import type {
  HostShareExecutorLink,
  ShareLinkTarget,
  SharePeerClosedListener,
} from './providerShareExecutorLinkContract.js';

export const CROSS_REGION_SHARE_EXECUTOR_LINK_NOTES = {
  dormant: '跨区执行电脑发送口（HostShareExecutorLink）：休眠，无生产调用者，不注册通道，不改 D6/D8/桌面/main.ts。',
  contract: '对齐 D6 v2.1 契约并直接复用 D8 shareLinkTargetCore 纯函数做目标与请求形状核对；按对端分别给跨区独立连接戳；续租时链路仍在则原地返回同戳，真正重建则换新戳并丢弃在途请求、不补发。',
  credential: '4401 凭据续期与主动轮换期间拒绝在旧凭据连接上建链或发送，同步触发 onPeerClosed(null) 并中止 cancelBeforeWrite 与 cancelWait，续期后不补发。',
} as const;

export interface CrossRegionShareExecutorLinkPorts {
  readonly session: Pick<
    HostCrossRegionLiveCore,
    'hasShare' | 'hasReadyLink' | 'capturePeerHandle' | 'inspectExecutorPeer' | 'onStateChanged' | 'onPeerClosed'
  >;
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

interface PinnedPeerIdentity {
  readonly shareId: string;
  readonly hostDeviceId: string;
  readonly client: VerifiedCrossRegionClient;
  readonly clientId: number;
  readonly credentialGeneration: number;
  readonly connectionEpoch: number;
  readonly peerLinkGeneration: number;
  readonly permissionEpoch: number;
  readonly owner: string;
  readonly hold: number | null;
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

function raceSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(toError(signal.reason, 'Shared provider request was stopped'));
  const aborted = Promise.withResolvers<never>();
  const off = addAbortListener(signal, () => {
    aborted.reject(toError(signal.reason, 'Shared provider request was stopped'));
  });
  void promise.catch(() => undefined);
  return Promise.race([promise, aborted.promise]).finally(() => { off[Symbol.dispose](); });
}

interface ExecutorOpeningWaiter {
  readonly preWait: () => void;
  readonly preSend: () => void;
}

interface ExecutorOpeningEntry {
  readonly hostDeviceId: string;
  readonly client: VerifiedCrossRegionClient;
  readonly credentialGeneration: number;
  readonly permissionEpoch: number;
  readonly owner: string;
  readonly hold: number | null;
  readonly waiters: Set<ExecutorOpeningWaiter>;
  readonly entryAbort: AbortController;
  work: Promise<void>;
  settled: boolean;
  failedByGuard: boolean;
}

export function createCrossRegionShareExecutorLink(
  ports: CrossRegionShareExecutorLinkPorts,
): HostShareExecutorLink {
  const clientIds = new WeakMap<object, number>();
  let nextClientId = 0;
  const opening = new Map<string, ExecutorOpeningEntry>();

  function clientIdOf(client: object): number {
    let id = clientIds.get(client);
    if (id === undefined) {
      id = ++nextClientId;
      clientIds.set(client, id);
    }
    return id;
  }

  function linkUsable(wirePeer: string, client: VerifiedCrossRegionClient): boolean {
    return client.getStatus() === 'online'
      && ports.invokePorts.canCancelCrossRegionInvokeBeforeWrite(wirePeer)
      && client.isLinkReady(wirePeer)
      && !client.needsLinkRecovery(wirePeer)
      && !client.isOutboundExplicitlyClosed(wirePeer);
  }

  function receivedShareHost(shareId: string): string | null {
    if (ports.isSameRegionShare?.(shareId)) return null;
    const probe = providerShareHostPeer(shareId, 'probe');
    return ports.session.inspectExecutorPeer(probe)?.hostDeviceId ?? null;
  }

  function captureUsableIdentity(wirePeer: string): PinnedPeerIdentity | null {
    try {
      if (!ports.current()) return null;
      ports.assertWritable();
      if (typeof wirePeer !== 'string' || !isScopedPeer(wirePeer)) return null;
      const peer = parseProviderSharePeer(wirePeer);
      if (peer?.role !== 'host') return null;
      if (ports.isSameRegionShare?.(peer.shareId)) return null;
      if (!ports.invokePorts.isCrossRegionProviderShareTarget(wirePeer)) return null;
      const inspected = ports.session.inspectExecutorPeer(wirePeer);
      if (!inspected || !inspected.credentialUsable) return null;
      const client = verifiedClient(inspected.client);
      if (!client || !linkUsable(wirePeer, client)) return null;
      const connectionEpoch = client.getConnectionEpoch();
      const peerLinkGeneration = client.getPeerLinkGeneration(wirePeer);
      if (!Number.isSafeInteger(connectionEpoch) || !Number.isSafeInteger(peerLinkGeneration)) return null;
      return {
        shareId: inspected.shareId,
        hostDeviceId: inspected.hostDeviceId,
        client,
        clientId: clientIdOf(client),
        credentialGeneration: inspected.credentialGeneration,
        connectionEpoch,
        peerLinkGeneration,
        permissionEpoch: inspected.permissionEpoch,
        owner: ports.ownerScopeKey(),
        hold: ports.holdGeneration() ?? null,
      };
    } catch {
      return null;
    }
  }

  function formatStamp(wirePeer: string, identity: PinnedPeerIdentity): string {
    return JSON.stringify([
      'cross-region-executor',
      wirePeer,
      identity.owner,
      identity.hold,
      identity.clientId,
      identity.credentialGeneration,
      identity.connectionEpoch,
      identity.peerLinkGeneration,
      identity.permissionEpoch,
    ]);
  }

  function connectionStamp(wirePeer: string): string | null {
    const identity = captureUsableIdentity(wirePeer);
    return identity ? formatStamp(wirePeer, identity) : null;
  }

  async function awaitOpeningEntry(
    entry: ExecutorOpeningEntry,
    wirePeer: string,
    waiter: ExecutorOpeningWaiter | null,
    cancel: AbortSignal,
  ): Promise<void> {
    if (waiter) entry.waiters.add(waiter);
    const aborted = Promise.withResolvers<never>();
    void aborted.promise.catch(() => undefined);
    const watch = addAbortListener(cancel, () => {
      aborted.reject(toError(cancel.reason, 'Cross-region share connect was stopped'));
    });
    try {
      if (cancel.aborted) throw toError(cancel.reason, 'Cross-region share connect was stopped');
      await Promise.race([entry.work, aborted.promise]);
    } finally {
      watch[Symbol.dispose]();
      if (waiter) {
        entry.waiters.delete(waiter);
        if (entry.waiters.size === 0 && !entry.settled && cancel.aborted) {
          if (opening.get(wirePeer) === entry) opening.delete(wirePeer);
          if (!entry.entryAbort.signal.aborted) entry.entryAbort.abort(denied('Cross-region share connect was cancelled'));
        }
      }
    }
  }

  async function ensureExecutorLink(
    wirePeer: string,
    hostDeviceId: string,
    client: VerifiedCrossRegionClient,
    credentialGeneration: number,
    permissionEpoch: number,
    owner: string,
    hold: number | null,
    checkWait: () => void,
    checkReady: () => void,
    combined: AbortSignal,
  ): Promise<void> {
    const waiter: ExecutorOpeningWaiter = {
      preWait() {
        if (combined.aborted) throw toError(combined.reason, 'Cross-region share connect was stopped');
        checkWait();
      },
      preSend() {
        if (combined.aborted) throw toError(combined.reason, 'Cross-region share connect was stopped');
        checkReady();
      },
    };
    const matches = (entry: ExecutorOpeningEntry) => entry.hostDeviceId === hostDeviceId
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
            await awaitOpeningEntry(existing, wirePeer, waiter, combined);
          } catch (error) {
            waiter.preWait();
            if (existing.failedByGuard && opening.get(wirePeer) !== existing) continue;
            throw error;
          }
          waiter.preSend();
          return;
        }
        try {
          await awaitOpeningEntry(existing, wirePeer, null, combined);
        } catch {
          if (combined.aborted) throw toError(combined.reason, 'Cross-region share connect was stopped');
        }
        if (opening.get(wirePeer) === existing) opening.delete(wirePeer);
        waiter.preWait();
        continue;
      }

      const entry: ExecutorOpeningEntry = {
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
        const failure = toError(lastError, 'Cross-region share connect was cancelled');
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
        await awaitOpeningEntry(entry, wirePeer, waiter, combined);
      } catch (error) {
        waiter.preWait();
        if (entry.failedByGuard && opening.get(wirePeer) !== entry) continue;
        throw error;
      }
      waiter.preSend();
      return;
    }
  }

  async function connect(target: ShareLinkTarget, signal: AbortSignal): Promise<string> {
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
      try { activeCheck(); } catch (error) { invalidate(toError(error, 'Cross-region share connection changed')); }
    };

    try {
      cleanups.push(ports.session.onStateChanged(probe));
      cleanups.push(ports.session.onPeerClosed(closed => {
        if (closed === null || closed === target?.wirePeer) probe();
      }));
      for (const subscribe of ports.extraChanges ?? []) cleanups.push(subscribe(probe));

      signal.throwIfAborted();
      if (!ports.current()) throw createIpcError('PRECONDITION_FAILED', 'Cross-region share link is unavailable');
      ports.assertWritable();
      const resolved = resolveShareLinkTarget(target, receivedShareHost);
      if (ports.isSameRegionShare?.(resolved.shareId)) throw denied('Cross-region share route changed');
      if (!ports.invokePorts.isCrossRegionProviderShareTarget(resolved.wirePeer)) {
        throw denied('Cross-region share target is unavailable');
      }
      const handle = ports.session.capturePeerHandle(resolved.wirePeer, {
        expectedHostDeviceId: resolved.hostDeviceId,
        requireCredential: true,
        allowPendingSocket: true,
      });
      (handle.assertWaitable ?? handle.assertActive)();
      const baseClient = verifiedClient(handle.client);
      if (!baseClient) throw denied('Cross-region share link client lacks required identity controls');
      const owner = ports.ownerScopeKey();
      const hold = ports.holdGeneration() ?? null;
      const initialPermissionEpoch = handle.permissionEpoch;
      const initialCredentialGeneration = handle.credentialGeneration;
      const combined = AbortSignal.any([signal, callAbort.signal]);

      const checkAccess = (allowPendingSocket: boolean) => {
        if (callAbort.signal.aborted) throw toError(callAbort.signal.reason, 'Cross-region share connect was stopped');
        signal.throwIfAborted();
        let failure: Error | null = null;
        try {
          if (!ports.current()) failure = denied('Cross-region share link is unavailable');
          else ports.assertWritable();
          if (!failure && ports.ownerScopeKey() !== owner) failure = denied('Active account changed');
          if (!failure && (ports.holdGeneration() ?? null) !== hold) failure = denied('Profile hold generation changed');
          if (!failure && ports.isSameRegionShare?.(resolved.shareId)) failure = denied('Cross-region share route changed');
          if (!failure) resolved.assertCurrent();
          if (!failure) {
            if (allowPendingSocket) (handle.assertWaitable ?? handle.assertActive)();
            else handle.assertActive();
            const latestHandle = ports.session.capturePeerHandle(resolved.wirePeer, {
              expectedHostDeviceId: resolved.hostDeviceId,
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

      activeCheck = checkWait;
      checkWait();

      if (linkUsable(resolved.wirePeer, baseClient)) {
        const existing = captureUsableIdentity(resolved.wirePeer);
        if (existing && existing.client === baseClient && existing.credentialGeneration === initialCredentialGeneration
          && existing.permissionEpoch === initialPermissionEpoch && existing.owner === owner && existing.hold === hold) {
          checkReady();
          return formatStamp(resolved.wirePeer, existing);
        }
      }

      await ensureExecutorLink(
        resolved.wirePeer,
        resolved.hostDeviceId,
        baseClient,
        initialCredentialGeneration,
        initialPermissionEpoch,
        owner,
        hold,
        checkWait,
        checkReady,
        combined,
      );

      checkReady();
      const connected = captureUsableIdentity(resolved.wirePeer);
      if (!connected || connected.client !== baseClient || connected.credentialGeneration !== initialCredentialGeneration
        || connected.permissionEpoch !== initialPermissionEpoch || connected.owner !== owner || connected.hold !== hold) {
        throw denied('Cross-region share link is not ready after connect');
      }
      return formatStamp(resolved.wirePeer, connected);
    } finally {
      activeCheck = null;
      release();
    }
  }

  async function send(
    target: ShareLinkTarget,
    args: unknown[],
    options: Parameters<HostShareExecutorLink['send']>[2],
  ): ReturnType<HostShareExecutorLink['send']> {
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
      try { activeCheck(); } catch (error) { invalidate(toError(error, 'Cross-region share connection changed')); }
    };

    try {
      cleanups.push(ports.session.onStateChanged(probe));
      cleanups.push(ports.session.onPeerClosed(closed => {
        if (closed === null || closed === target?.wirePeer) probe();
      }));
      for (const subscribe of ports.extraChanges ?? []) cleanups.push(subscribe(probe));

      if (!ports.current()) throw createIpcError('PRECONDITION_FAILED', 'Cross-region share link is unavailable');
      ports.assertWritable();
      const resolved = resolveShareLinkTarget(target, receivedShareHost);
      shareLinkRequestOp(args, resolved.ops);
      if (ports.isSameRegionShare?.(resolved.shareId)) throw denied('Cross-region share route changed');
      if (!ports.invokePorts.isCrossRegionProviderShareTarget(resolved.wirePeer)) {
        throw denied('Cross-region share target is unavailable');
      }
      const handle = ports.session.capturePeerHandle(resolved.wirePeer, {
        expectedHostDeviceId: resolved.hostDeviceId,
        requireCredential: true,
      });
      handle.assertActive();
      const baseClient = verifiedClient(handle.client);
      if (!baseClient) throw denied('Cross-region share link client lacks required identity controls');
      const owner = ports.ownerScopeKey();
      const hold = ports.holdGeneration() ?? null;
      const initialPermissionEpoch = handle.permissionEpoch;
      const initialCredentialGeneration = handle.credentialGeneration;
      const cancel = AbortSignal.any([options.cancelBeforeWrite, callAbort.signal]);

      const checkAccess = () => {
        if (callAbort.signal.aborted) throw toError(callAbort.signal.reason, 'Shared provider request was stopped');
        let failure: Error | null = null;
        try {
          if (!ports.current()) failure = denied('Cross-region share link is unavailable');
          else ports.assertWritable();
          if (!failure && ports.ownerScopeKey() !== owner) failure = denied('Active account changed');
          if (!failure && (ports.holdGeneration() ?? null) !== hold) failure = denied('Profile hold generation changed');
          if (!failure && ports.isSameRegionShare?.(resolved.shareId)) failure = denied('Cross-region share route changed');
          if (!failure) resolved.assertCurrent();
          if (!failure) {
            handle.assertActive();
            const latestHandle = ports.session.capturePeerHandle(resolved.wirePeer, {
              expectedHostDeviceId: resolved.hostDeviceId,
              requireCredential: true,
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

      activeCheck = checkAccess;
      checkAccess();

      if (!linkUsable(resolved.wirePeer, baseClient)) {
        cancel.throwIfAborted();
        options.preSend();
        throw denied('Shared provider peer link is not open');
      }

      const pinned = captureUsableIdentity(resolved.wirePeer);
      if (!pinned || pinned.client !== baseClient || pinned.credentialGeneration !== initialCredentialGeneration
        || pinned.permissionEpoch !== initialPermissionEpoch || pinned.owner !== owner || pinned.hold !== hold) {
        cancel.throwIfAborted();
        options.preSend();
        throw denied('Shared provider peer link is not open');
      }

      const requireLink = () => {
        checkAccess();
        const latest = captureUsableIdentity(resolved.wirePeer);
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
        resolved.wirePeer,
        REMOTE_AGENT_CHANNEL,
        args,
        ports.timeoutMs,
        {
          preSend,
          beforeDispatch: requireLink,
          cancelBeforeWrite: cancel,
          cancelWait: callAbort.signal,
          liveProviderMetadata: true,
          expectedHostDeviceId: resolved.hostDeviceId,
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
        throw denied('Unexpected shared provider reply');
      }
      return result.ok
        ? { ok: true, result: result.result }
        : { ok: false, error: { code: result.error?.code, message: result.error?.message } };
    } finally {
      activeCheck = null;
      release();
    }
  }

  function onPeerClosed(listener: SharePeerClosedListener): () => void {
    const safe = (wirePeer: string | null) => {
      try { listener(wirePeer); } catch { }
    };
    const offs: Array<() => void> = [
      ports.session.onPeerClosed(safe),
      ...(ports.extraChanges ?? []).map(subscribe => subscribe(() => safe(null))),
    ];
    return () => {
      for (const off of offs.splice(0)) {
        try { off(); } catch { }
      }
    };
  }

  return { connectionStamp, connect, send, onPeerClosed };
}
