import { AsyncLocalStorage } from 'node:async_hooks';
import type { PeerLinks } from '@cindy/agent-net';
import { DL_HISTORY_QUERY_CHANNEL, isScopedPeer, parseInvokeTransferOptions, resolveRemoteInvokeTimeoutMs,
  type InvokePayload, type InvokeResultPayload } from '@cindy/device-link';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { getDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { createHistoryQueryHandler, historyReaders } from '../../../desktop/src/main/localDb/ipc/sessionHistoryExecutionCore.js';
import { requireObject, throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

export const DEVICE_HISTORY_AREAS = {
  [DL_HISTORY_QUERY_CHANNEL]: 'records',
  'maker:rewind:preview': 'sessionTools',
  'maker:rewind:commit': 'sessionHistory',
} as const;

export type DeviceHistoryChannel = keyof typeof DEVICE_HISTORY_AREAS;

export function isDeviceHistoryChannel(name: unknown): name is DeviceHistoryChannel {
  return typeof name === 'string' && Object.hasOwn(DEVICE_HISTORY_AREAS, name);
}

type Check = () => void;
type HistoryRequest = Required<Pick<HostIpcHandlerContext,
  'owner' | 'caller' | 'signal' | 'assertCallerAuthorized' | 'registerReplyCheck' | 'onReplyFinished'>>;
export type DispatchHistoryQuery = (request: HistoryRequest, input: unknown) => Promise<unknown>;
type Transport = Pick<PeerLinks, 'onFrame' | 'sendInvokeResult' | 'hasPendingInvokeResult' | 'onPeerSendProgress' | 'onInboundPeerReleased'>;

function denied(): never {
  throwIpcError('PERMISSION_DENIED', 'Device history access expired');
}

const unavailable: InvokeResultPayload = {
  ok: false, error: { code: 'IPC_ERROR', message: '[PERMISSION_DENIED] Device history unavailable' },
};

const retryLifetimeMs = 4 * (resolveRemoteInvokeTimeoutMs(DL_HISTORY_QUERY_CHANNEL) ?? 30_000);

function captureReply(peer: string, id: string, authorize: Check) {
  const owner = Object.freeze(getActiveDataOwnerPushStamp());
  const snapshot = getCurrentDbClientSnapshot();
  const controller = new AbortController();
  const checks: (() => boolean)[] = [];
  const releases: Check[] = [];
  const { signal } = controller;
  let finished = false;
  const assertCallerAuthorized = () => {
    if (signal.aborted || !owner.dataOwnerId || isAppSessionBoundaryPending() ||
        !matchesHostIpcOwnerStamp(owner, getActiveDataOwnerPushStamp()) ||
        !snapshot || snapshot.userId !== owner.dataOwnerId || snapshot !== getCurrentDbClientSnapshot()) denied();
    authorize();
  };
  const request: HistoryRequest = {
    caller: 'local', owner, signal, assertCallerAuthorized,
    registerReplyCheck(check) { if (finished) denied(); checks.push(check); },
    onReplyFinished(release) { if (finished) release(); else releases.push(release); },
  };
  return {
    peer, id, request, controller, claimed: false, completed: false, refused: false, sent: false,
    current() {
      try {
        assertCallerAuthorized();
        return checks.every(check => check());
      } catch { return false; }
    },
    finish() {
      if (finished) return;
      finished = true;
      controller.abort();
      for (const release of releases.splice(0)) {
        try { release(); } catch { continue; }
      }
      checks.length = 0;
    },
  };
}

type Reply = ReturnType<typeof captureReply>;
type Frame = { peer: string; id: string; channel: DeviceHistoryChannel; reply?: Reply };

export function createDeviceHistoryQuery<T extends Transport>(
  client: T, captureAccess: (peer: string) => Check, dispatch?: DispatchHistoryQuery,
) {
  const read = createHistoryQueryHandler(historyReaders());
  const execute: DispatchHistoryQuery = dispatch ?? (async (request, input) => {
    request.assertCallerAuthorized();
    const query = requireObject(input, 'request');
    const { remoteVisibleOnly: _visibility, ...args } = requireObject(query.args, 'args');
    return read({ tool: query.tool, args });
  });
  const incoming = new AsyncLocalStorage<Frame>();
  const pending = new Map<string, Reply>();
  const retries = new Map<string, { frame: Frame; until: number }>();
  const key = (peer: string, id: string) => JSON.stringify([peer, id]);
  function holdForRetry(k: string, frame: Frame) {
    const now = Date.now();
    for (const [stale, entry] of retries) {
      if (entry.until > now) break;
      retries.delete(stale);
    }
    if (retries.has(k)) return true;
    if (retries.size >= 256) return false;
    retries.set(k, { frame, until: now + retryLifetimeMs });
    return true;
  }
  const finish = (reply: Reply) => {
    const k = key(reply.peer, reply.id);
    if (pending.get(k) === reply) pending.delete(k);
    reply.finish();
  };

  function settle(reply: Reply) {
    if (!client.hasPendingInvokeResult?.(reply.peer, reply.id)) finish(reply);
  }
  const progress = client.onPeerSendProgress(peer => {
    for (const reply of pending.values()) if (reply.peer === peer && reply.sent) settle(reply);
  });

  function retire(peer: string) {
    for (const reply of pending.values()) {
      if (reply.peer === peer) {
        reply.controller.abort();
        settle(reply);
      }
    }
  }
  const offRelease = client.onInboundPeerReleased(retire);

  const onFrame: Transport['onFrame'] = receive => client.onFrame(env => {
    const peer = env.src;
    const id = env.id;
    if (peer && env.kind === 'link-close') retire(peer);
    if (env.kind !== 'invoke' || !peer || !id) return receive(env);
    const payload = env.payload as InvokePayload | undefined;
    if (payload?.transfer && !isScopedPeer(peer)) {
      for (const retired of parseInvokeTransferOptions(payload.transfer)?.retired ?? []) {
        const old = pending.get(key(peer, retired));
        if (old && retired !== id) {
          old.controller.abort();
          settle(old);
        }
      }
    }
    if (!isDeviceHistoryChannel(payload?.channel)) return receive(env);
    const frame: Frame = { peer, id, channel: payload.channel };
    if (!env.sharedTask && !env.providerShare && !isScopedPeer(peer) && !pending.has(key(peer, id)) && pending.size < 256) {
      try {
        const reply = captureReply(peer, id, captureAccess(peer));
        pending.set(key(peer, id), reply);
        frame.reply = reply;
        const expiry = setTimeout(() => {
          reply.controller.abort();
          settle(reply);
        }, 60_000);
        expiry.unref();
        reply.request.onReplyFinished(() => clearTimeout(expiry));
      } catch { frame.reply = undefined; }
    }
    return incoming.run(frame, () => receive(env));
  });

  const sendInvokeResult: Transport['sendInvokeResult'] = (peer, id, payload, guard, legacy) => {
    const k = key(peer, id);
    const store = incoming.getStore();
    const frame = store?.peer === peer && store.id === id ? store : retries.get(k)?.frame;
    if (!frame) return client.sendInvokeResult(peer, id, payload, guard, legacy);
    const reply = frame.reply;
    const isAuthorized = () => !!(payload.ok ? reply?.completed : reply?.refused) && !!reply?.current() && (!guard || guard.isAuthorized());
    try {
      if (!payload.ok && !reply?.claimed) {
        client.sendInvokeResult(peer, id, payload, guard, legacy);
      } else if (isAuthorized()) {
        client.sendInvokeResult(peer, id, payload, { isAuthorized, revokedPayload: unavailable }, legacy);
      } else {
        client.sendInvokeResult(peer, id, unavailable, undefined, legacy);
      }
    } catch (error) {
      if (holdForRetry(k, frame)) throw error;
      try { client.sendInvokeResult(peer, id, unavailable); } catch { reply?.controller.abort(); }
    }
    retries.delete(k);
    if (reply) {
      reply.sent = true;
      settle(reply);
    }
  };

  const transport = new Proxy(client, {
    get(target, prop) {
      if (prop === 'onFrame') return onFrame;
      if (prop === 'sendInvokeResult') return sendInvokeResult;
      const value = Reflect.get(target, prop);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  async function query(input: unknown) {
    const frame = incoming.getStore();
    const reply = frame?.reply;
    const source = getDeviceLinkInvokeContext();
    if (!reply || reply.claimed || !source || source.controllerDeviceId !== reply.peer ||
        source.sharedTask || source.channel !== frame.channel || !reply.current()) denied();
    reply.claimed = true;
    let result: unknown;
    try {
      result = await execute(reply.request, input);
    } catch (error) {
      reply.refused = frame.channel !== DL_HISTORY_QUERY_CHANNEL;
      throw error;
    }
    if (!reply.current() || getDeviceLinkInvokeContext() !== source) denied();
    reply.completed = true;
    return result;
  }

  return {
    transport, query,
    dispose() {
      offRelease();
      progress();
      for (const reply of pending.values()) finish(reply);
    },
  };
}
