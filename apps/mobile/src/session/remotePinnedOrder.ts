import {
  isHostPinnedOrderChannelMissing,
  parseSyncedPinnedOrderOwnerStamp,
  parseSyncedPinnedOrderSnapshot,
  remapHostPinnedOrderToController,
  shouldAcceptHostPinnedOrderPush,
  SIDEBAR_APPLY_PINNED_ORDER_CHANNEL,
  SIDEBAR_GET_PINNED_ORDER_CHANNEL,
  SIDEBAR_PINNED_ORDER_CHANGED_CHANNEL,
  type SyncedPinnedOrderMutation,
  type SyncedPinnedOrderOwnerStamp,
  type SyncedPinnedOrderSnapshot,
} from '@cindy/maker-shared/pinned-order-sync';

export type HostPinnedOrderResult =
  | { kind: 'ok'; snapshot: SyncedPinnedOrderSnapshot }
  | { kind: 'unavailable' }
  | { kind: 'transient' };

type PinnedOrderInvoke = (deviceId: string, channel: string, args: unknown[]) => Promise<unknown>;
export const HOST_PINNED_ORDER_FRESH_MS = 30_000;

const pendingPinnedReads = new Map<string, {
  invoke: PinnedOrderInvoke;
  accountGeneration: number;
  connectionEpoch: number;
  result: Promise<HostPinnedOrderResult>;
}>();
const freshPinnedReads = new Map<string, {
  invoke: PinnedOrderInvoke;
  accountGeneration: number;
  connectionEpoch: number;
  result: HostPinnedOrderResult;
  expiresAt: number;
}>();

export function fetchHostPinnedOrder(
  invoke: PinnedOrderInvoke,
  deviceId: string,
  accountGeneration: number,
  connectionEpoch: number,
  { force = false }: { force?: boolean } = {},
): Promise<HostPinnedOrderResult> {
  const pending = pendingPinnedReads.get(deviceId);
  if (
    pending?.invoke === invoke
    && pending.accountGeneration === accountGeneration
    && pending.connectionEpoch === connectionEpoch
  ) {
    return pending.result;
  }
  const fresh = freshPinnedReads.get(deviceId);
  if (
    !force
    && fresh?.invoke === invoke
    && fresh.accountGeneration === accountGeneration
    && fresh.connectionEpoch === connectionEpoch
    && fresh.expiresAt > Date.now()
  ) {
    return Promise.resolve(fresh.result);
  }
  freshPinnedReads.delete(deviceId);
  const result = readHostPinnedOrder(invoke, deviceId).then((value) => {
    if (
      pendingPinnedReads.get(deviceId)?.result === result
      && (value.kind === 'ok' || value.kind === 'unavailable')
    ) {
      freshPinnedReads.set(deviceId, {
        invoke,
        accountGeneration,
        connectionEpoch,
        result: value,
        expiresAt: Date.now() + HOST_PINNED_ORDER_FRESH_MS,
      });
    }
    return value;
  }).finally(() => {
    if (pendingPinnedReads.get(deviceId)?.result === result) pendingPinnedReads.delete(deviceId);
  });
  pendingPinnedReads.set(deviceId, { invoke, accountGeneration, connectionEpoch, result });
  return result;
}

async function readHostPinnedOrder(
  invoke: PinnedOrderInvoke,
  deviceId: string,
): Promise<HostPinnedOrderResult> {
  try {
    const raw = await invoke(deviceId, SIDEBAR_GET_PINNED_ORDER_CHANNEL, []);
    return { kind: 'ok', snapshot: parseSyncedPinnedOrderSnapshot(raw) };
  } catch (error) {
    if (isHostPinnedOrderChannelMissing(error)) return { kind: 'unavailable' };
    return { kind: 'transient' };
  }
}

export function startHostPinnedOrderLoad(loadAttempt: () => Promise<boolean>): {
  completion: Promise<void>;
  cancel: () => void;
} {
  let cancelled = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let releaseBackoff: (() => void) | undefined;
  const completion = (async () => {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      if (cancelled) return;
      const retry = await loadAttempt();
      if (cancelled || !retry || attempt === 3) return;
      await new Promise<void>((resolve) => {
        releaseBackoff = resolve;
        retryTimer = setTimeout(resolve, 2000);
      });
      releaseBackoff = undefined;
    }
  })();
  return {
    completion,
    cancel: () => {
      cancelled = true;
      if (retryTimer !== undefined) clearTimeout(retryTimer);
      releaseBackoff?.();
    },
  };
}

type RemotePinnedOrderListener = (deviceId: string, snapshot: SyncedPinnedOrderSnapshot) => void;
const remotePinnedOrderListeners = new Set<RemotePinnedOrderListener>();
const remotePinnedOrderStamps = new Map<string, SyncedPinnedOrderOwnerStamp>();
const stampedRemotePinnedOrderDevices = new Set<string>();

export function resetRemotePinnedOrderPushFence(deviceId?: string): void {
  if (deviceId) {
    pendingPinnedReads.delete(deviceId);
    freshPinnedReads.delete(deviceId);
    remotePinnedOrderStamps.delete(deviceId);
    stampedRemotePinnedOrderDevices.delete(deviceId);
    return;
  }
  pendingPinnedReads.clear();
  freshPinnedReads.clear();
  remotePinnedOrderStamps.clear();
  stampedRemotePinnedOrderDevices.clear();
}

export function rememberRemotePinnedOrderStamp(
  deviceId: string,
  stamp: SyncedPinnedOrderOwnerStamp | undefined,
): void {
  if (!stamp) return;
  stampedRemotePinnedOrderDevices.add(deviceId);
  remotePinnedOrderStamps.set(deviceId, stamp);
}

export function subscribeRemotePinnedOrderChanged(
  listener: RemotePinnedOrderListener,
): () => void {
  remotePinnedOrderListeners.add(listener);
  return () => {
    remotePinnedOrderListeners.delete(listener);
  };
}

export function applyRemotePinnedOrderPush(
  deviceId: string,
  payload: unknown,
  envelope: {
    controllerDataOwnerId?: string | null;
    ownerStamp?: unknown;
    ownerStampPresent?: boolean;
  } = {},
): boolean {
  const incomingPresent = envelope.ownerStampPresent
    ?? Object.prototype.hasOwnProperty.call(envelope, 'ownerStamp');
  const incoming = parseSyncedPinnedOrderOwnerStamp(envelope.ownerStamp);
  if (!shouldAcceptHostPinnedOrderPush({
    controllerDataOwnerId: envelope.controllerDataOwnerId ?? null,
    incoming,
    incomingPresent,
    previous: remotePinnedOrderStamps.get(deviceId),
    seenStampFromDevice: stampedRemotePinnedOrderDevices.has(deviceId),
  })) {
    return false;
  }
  if (incomingPresent && incoming) {
    stampedRemotePinnedOrderDevices.add(deviceId);
    remotePinnedOrderStamps.set(deviceId, incoming);
  }
  pendingPinnedReads.delete(deviceId);
  freshPinnedReads.delete(deviceId);
  const snapshot = parseSyncedPinnedOrderSnapshot(payload);
  for (const listener of remotePinnedOrderListeners) listener(deviceId, snapshot);
  return true;
}

export { SIDEBAR_PINNED_ORDER_CHANGED_CHANNEL };

export async function applyHostPinnedOrder(
  invoke: <T>(deviceId: string, channel: string, args: unknown[]) => Promise<T>,
  deviceId: string,
  request: {
    mutation: SyncedPinnedOrderMutation;
    ownerStamp?: SyncedPinnedOrderOwnerStamp;
  },
): Promise<HostPinnedOrderResult> {
  if (!request.ownerStamp) return { kind: 'transient' };
  pendingPinnedReads.delete(deviceId);
  freshPinnedReads.delete(deviceId);
  try {
    const raw = await invoke<unknown>(deviceId, SIDEBAR_APPLY_PINNED_ORDER_CHANNEL, [{
      ...request.ownerStamp,
      mutation: request.mutation,
    }]);
    pendingPinnedReads.delete(deviceId);
    freshPinnedReads.delete(deviceId);
    return { kind: 'ok', snapshot: parseSyncedPinnedOrderSnapshot(raw) };
  } catch (error) {
    if (isHostPinnedOrderChannelMissing(error)) return { kind: 'unavailable' };
    return { kind: 'transient' };
  }
}

export function controllerPinnedEntriesFromHost(
  deviceId: string,
  snapshot: SyncedPinnedOrderSnapshot | undefined,
): string[] {
  if (!snapshot || !snapshot.available) return [];
  return remapHostPinnedOrderToController(deviceId, snapshot.pinnedOrder);
}
