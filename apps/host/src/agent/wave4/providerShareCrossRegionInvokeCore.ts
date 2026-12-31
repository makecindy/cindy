import { addAbortListener } from 'node:events';
import {
  DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1,
  DeviceLinkError,
  PROVIDER_SHARE_RELAY_CAPABILITY,
  parseProviderSharePeer,
  type InvokeResultPayload,
} from '@cindy/device-link';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type {
  HostCrossRegionCapturePeerOptions,
  HostCrossRegionLiveCore,
  HostCrossRegionLivePeerRequest,
  HostCrossRegionPeerHandle,
} from './providerShareCrossRegionLiveCore.js';

export const HOST_CROSS_REGION_INVOKE_NOTES = {
  dormant: '休眠客户端调用端口：仅提供工厂，不接 send-preflight、device-link、分组成员或 insights。',
  deliverySafety: '严格区分「确认没发出」与「可能已送达」：仅当未提供 cancelBeforeWrite、requestWritten 为假且收到 LINK_NOT_OPEN 时才允许重新建链并重发一次；一旦 onRequestWritten 触发或进入已写出后的异常，绝不自动重发。',
  availability: '跨区待命可用性请求不自动重发，使用内存中的对端区凭据，不落盘、不进日志，发前与回包后双核会话与写权。',
} as const;

const SAFE_ACTION_PATTERN = /^[a-z0-9-]+$/i;

export interface HostCrossRegionInvokeOptions {
  preSend?: () => void;
  beforeDispatch?: () => void;
  onRequestWritten?: () => void;
  assertScheduledModelCurrent?: () => void;
  skipScheduledModelRetry?: true;
  cancelBeforeWrite?: AbortSignal;
  cancelWait?: AbortSignal;
  liveProviderMetadata?: true;
  expectedHostDeviceId?: string;
  requireCredential?: boolean;
}

export interface HostCrossRegionRenewOptions {
  preWait?: () => void;
  preSend?: () => void;
  signal?: AbortSignal;
  expectedHostDeviceId?: string;
  requireCredential?: boolean;
}

export interface HostCrossRegionAvailabilityOptions {
  preSend?: () => void;
  signal?: AbortSignal;
  expectedErrors?: readonly { status: number }[];
}

export type HostCrossRegionContinuityWrapper = (
  peerKey: string,
  channel: string,
  args: unknown[],
  invokeLive: () => Promise<InvokeResultPayload>,
  canUse: () => boolean,
  options?: HostCrossRegionInvokeOptions,
) => Promise<InvokeResultPayload>;

export interface HostCrossRegionInvokeSession {
  hasShare(shareId: string): boolean;
  hasReadyLink(peerKey: string): boolean;
  onStateChanged?(listener: () => void): () => void;
  capturePeerHandle(peerKey: string, options?: HostCrossRegionCapturePeerOptions): HostCrossRegionPeerHandle;
  captureAvailabilityContext(shareId: string): {
    signal: AbortSignal;
    assertSession(): void;
    send(requestPath: string, body: unknown, init: Omit<HostCrossRegionLivePeerRequest, 'credential'>): Promise<Record<string, unknown>>;
  } | null;
}

function linkOpenPayload(handle: HostCrossRegionPeerHandle) {
  return {
    controllerName: handle.deviceName,
    protocolVersion: 1,
    appVersion: handle.appVersion,
    capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY, DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
  };
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  const aborted = Promise.withResolvers<never>();
  const off = addAbortListener(signal, () => {
    aborted.reject(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'));
  });
  void promise.catch(() => undefined);
  return Promise.race([promise, aborted.promise]).finally(() => { off[Symbol.dispose](); });
}

export function createHostCrossRegionInvokePorts(
  session: HostCrossRegionInvokeSession | HostCrossRegionLiveCore,
  wrapContinuity?: HostCrossRegionContinuityWrapper,
) {
  const isCrossRegionShare = (shareId: string): boolean => session.hasShare(shareId);

  const isCrossRegionProviderShareTarget = (peerKey: string): boolean => {
    const peer = parseProviderSharePeer(peerKey);
    return peer?.role === 'host' && isCrossRegionShare(peer.shareId);
  };

  const canCancelCrossRegionInvokeBeforeWrite = (peerKey: string): boolean =>
    session.hasReadyLink(peerKey);

  async function renewCrossRegionProviderShareLink(peerKey: string, options?: HostCrossRegionRenewOptions): Promise<void> {
    const signal = options?.signal;
    const captureOpts = options?.expectedHostDeviceId !== undefined || options?.requireCredential
      ? {
          ...(options.expectedHostDeviceId !== undefined ? { expectedHostDeviceId: options.expectedHostDeviceId } : {}),
          ...(options.requireCredential ? { requireCredential: true, allowPendingSocket: true } : {}),
        }
      : undefined;
    const handle = captureOpts ? session.capturePeerHandle(peerKey, captureOpts) : session.capturePeerHandle(peerKey);
    const waitGuard = options?.preWait ?? options?.preSend;
    const assertWaiting = () => {
      signal?.throwIfAborted();
      (handle.assertWaitable ?? handle.assertActive)();
      waitGuard?.();
    };
    const assertReady = () => {
      signal?.throwIfAborted();
      handle.assertActive();
      options?.preSend?.();
    };
    const waitAbort = new AbortController();
    const waitSignal = signal ? AbortSignal.any([signal, waitAbort.signal]) : waitAbort.signal;
    const offState = session.onStateChanged?.(() => {
      if (waitAbort.signal.aborted) return;
      try {
        assertWaiting();
      } catch (error) {
        waitAbort.abort(error);
      }
    });
    try {
      assertWaiting();
      await raceAbort(handle.client.waitUntilOnline(handle.onlineWaitMs, waitSignal), waitSignal);
    } finally {
      offState?.();
    }
    assertReady();
    await raceAbort(
      handle.client.openLink(peerKey, linkOpenPayload(handle), undefined, { preSend: assertReady }),
      signal,
    );
    assertReady();
  }

  async function invokeLive(
    handle: HostCrossRegionPeerHandle,
    peerKey: string,
    channel: string,
    args: unknown[],
    timeoutMs: number | undefined,
    preSend: () => void,
    options?: HostCrossRegionInvokeOptions,
  ): Promise<InvokeResultPayload> {
    const { client } = handle;
    let requestWritten = false;
    const onRequestWritten = () => {
      requestWritten = true;
      options?.onRequestWritten?.();
    };
    const wireOptions = {
      ...(options?.beforeDispatch ? { beforeDispatch: options.beforeDispatch } : {}),
      ...(options?.assertScheduledModelCurrent ? { assertScheduledModelCurrent: options.assertScheduledModelCurrent } : {}),
      ...(options?.skipScheduledModelRetry ? { skipScheduledModelRetry: options.skipScheduledModelRetry } : {}),
      ...(options?.cancelBeforeWrite ? { cancelBeforeWrite: options.cancelBeforeWrite } : {}),
      ...(options?.cancelWait ? { cancelWait: options.cancelWait } : {}),
      preSend,
      onRequestWritten,
    };

    try {
      preSend();
      if (options?.cancelBeforeWrite) {
        options.cancelBeforeWrite.throwIfAborted();
        if (!client.isLinkReady(peerKey) || client.needsLinkRecovery(peerKey)) {
          throw new DeviceLinkError('LINK_NOT_OPEN', 'guarded retry requires an existing ready share link');
        }
        const guardedResponse = await client.invoke(peerKey, { channel, args }, timeoutMs, wireOptions);
        if (guardedResponse.ok) handle.noteOnline(true);
        else if (guardedResponse.error.code === 'DEVICE_OFFLINE') handle.noteOnline(false);
        return guardedResponse;
      }

      if (!client.hasOfflineDirectPath(peerKey)) {
        await client.waitUntilOnline(handle.onlineWaitMs);
      }
      preSend();

      const open = async () => {
        preSend();
        await client.openLink(peerKey, linkOpenPayload(handle), undefined, { preSend });
        preSend();
      };

      if (!client.isLinkReady(peerKey)) await open();

      let response: InvokeResultPayload;
      try {
        response = await client.invoke(peerKey, { channel, args }, timeoutMs, wireOptions);
      } catch (error) {
        if (requestWritten || !(error instanceof DeviceLinkError) || error.code !== 'LINK_NOT_OPEN') {
          throw error;
        }
        await open();
        response = await client.invoke(peerKey, { channel, args }, timeoutMs, wireOptions);
      }

      if (response.ok) handle.noteOnline(true);
      else if (response.error.code === 'DEVICE_OFFLINE') handle.noteOnline(false);
      return response;
    } catch (error) {
      if (error instanceof DeviceLinkError && error.code === 'DEVICE_OFFLINE') {
        handle.noteOnline(false);
      }
      throw error;
    }
  }

  async function crossRegionInvoke(
    peerKey: string,
    channel: string,
    args: unknown[],
    timeoutMs?: number,
    options?: HostCrossRegionInvokeOptions,
  ): Promise<InvokeResultPayload> {
    const captureOpts = options?.expectedHostDeviceId !== undefined || options?.requireCredential
      ? {
          ...(options.expectedHostDeviceId !== undefined ? { expectedHostDeviceId: options.expectedHostDeviceId } : {}),
          ...(options.requireCredential ? { requireCredential: true } : {}),
        }
      : undefined;
    const handle = captureOpts ? session.capturePeerHandle(peerKey, captureOpts) : session.capturePeerHandle(peerKey);
    const preSend = () => {
      handle.assertActive();
      options?.preSend?.();
    };
    const runLive = () => invokeLive(handle, peerKey, channel, args, timeoutMs, preSend, options);
    if (options?.liveProviderMetadata || !wrapContinuity) return runLive();
    return wrapContinuity(
      peerKey,
      channel,
      args,
      runLive,
      () => {
        try { preSend(); return true; } catch { return false; }
      },
      options,
    );
  }

  async function crossRegionAvailabilityRequest(
    shareId: string,
    action: string,
    body: unknown,
    options?: HostCrossRegionAvailabilityOptions,
  ): Promise<unknown> {
    if (!shareId || !SAFE_ACTION_PATTERN.test(action)) {
      throwIpcError('INVALID_PARAMS', 'Invalid availability request');
    }
    options?.signal?.throwIfAborted();
    options?.preSend?.();
    const ctx = session.captureAvailabilityContext(shareId);
    if (!ctx) throw new Error('Provider share session unavailable');
    const assertSession = () => {
      options?.signal?.throwIfAborted();
      ctx.assertSession();
      options?.preSend?.();
    };
    const signal = options?.signal ? AbortSignal.any([ctx.signal, options.signal]) : ctx.signal;
    const value = await ctx.send(`/availability/${encodeURIComponent(shareId)}/${action}`, body, {
      beforeDispatch: assertSession,
      signal,
      ...(options?.expectedErrors ? { expectedErrors: options.expectedErrors } : {}),
    });
    assertSession();
    return value;
  }

  return {
    isCrossRegionShare,
    isCrossRegionProviderShareTarget,
    canCancelCrossRegionInvokeBeforeWrite,
    renewCrossRegionProviderShareLink,
    crossRegionInvoke,
    crossRegionAvailabilityRequest,
  };
}

export type HostCrossRegionInvokePorts = ReturnType<typeof createHostCrossRegionInvokePorts>;
