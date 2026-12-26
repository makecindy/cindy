import {
  isHostProjectOrderChannelMissing,
  parseSyncedProjectOrderOwnerStamp,
  parseSyncedProjectOrderSnapshot,
  shouldAcceptHostProjectOrderPush,
  remapControllerOrderToHost,
  remapHostOrderToController,
  SIDEBAR_APPLY_PROJECT_ORDER_CHANNEL,
  SIDEBAR_GET_PROJECT_ORDER_CHANNEL,
  SIDEBAR_PROJECT_ORDER_CHANGED_CHANNEL,
  UNAVAILABLE_PROJECT_ORDER_SNAPSHOT,
  type SyncedProjectOrderOwnerStamp,
  type SyncedProjectOrderSnapshot,
} from '@cindy/maker-shared/project-order-sync';

export function isProjectOrderUnavailable(error: unknown): boolean {
  return isHostProjectOrderChannelMissing(error);
}

export type HostProjectOrderResult =
  | { kind: 'ok'; snapshot: SyncedProjectOrderSnapshot }
  | { kind: 'unavailable' }
  | { kind: 'transient' };

type ProjectOrderInvoke = (deviceId: string, channel: string, args: unknown[]) => Promise<unknown>;
export const HOST_PROJECT_ORDER_FRESH_MS = 30_000;
const pendingOrderReads = new Map<string, {
  invoke: ProjectOrderInvoke;
  accountGeneration: number;
  connectionEpoch: number;
  result: Promise<HostProjectOrderResult>;
}>();
const freshOrderReads = new Map<string, {
  invoke: ProjectOrderInvoke;
  accountGeneration: number;
  connectionEpoch: number;
  result: HostProjectOrderResult;
  expiresAt: number;
}>();

export function fetchHostProjectOrder(
  invoke: ProjectOrderInvoke,
  deviceId: string,
  accountGeneration: number,
  connectionEpoch: number,
  { force = false }: { force?: boolean } = {},
): Promise<HostProjectOrderResult> {
  const pending = pendingOrderReads.get(deviceId);
  if (pending?.invoke === invoke && pending.accountGeneration === accountGeneration
    && pending.connectionEpoch === connectionEpoch) return pending.result;
  const fresh = freshOrderReads.get(deviceId);
  if (!force && fresh?.invoke === invoke && fresh.accountGeneration === accountGeneration
    && fresh.connectionEpoch === connectionEpoch && fresh.expiresAt > Date.now()) {
    return Promise.resolve(fresh.result);
  }
  freshOrderReads.delete(deviceId);
  const result = readHostProjectOrder(invoke, deviceId).then((value) => {
    if (pendingOrderReads.get(deviceId)?.result === result && (value.kind === 'ok' || value.kind === 'unavailable')) {
      freshOrderReads.set(deviceId, {
        invoke,
        accountGeneration,
        connectionEpoch,
        result: value,
        expiresAt: Date.now() + HOST_PROJECT_ORDER_FRESH_MS,
      });
    }
    return value;
  }).finally(() => {
    if (pendingOrderReads.get(deviceId)?.result === result) pendingOrderReads.delete(deviceId);
  });
  pendingOrderReads.set(deviceId, { invoke, accountGeneration, connectionEpoch, result });
  return result;
}

async function readHostProjectOrder(invoke: ProjectOrderInvoke, deviceId: string): Promise<HostProjectOrderResult> {
  try {
    const raw = await invoke(deviceId, SIDEBAR_GET_PROJECT_ORDER_CHANNEL, []);
    return { kind: 'ok', snapshot: parseSyncedProjectOrderSnapshot(raw) };
  } catch (error) {
    if (isHostProjectOrderChannelMissing(error)) return { kind: 'unavailable' };
    return { kind: 'transient' };
  }
}

export function startHostProjectOrderLoad(loadAttempt: () => Promise<boolean>): {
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

type RemoteProjectOrderListener = (deviceId: string, snapshot: SyncedProjectOrderSnapshot) => void;
const remoteProjectOrderListeners = new Set<RemoteProjectOrderListener>();
const remoteProjectOrderStamps = new Map<string, SyncedProjectOrderOwnerStamp>();
const stampedRemoteProjectOrderDevices = new Set<string>();

export function resetRemoteProjectOrderPushFence(deviceId?: string): void {
  if (deviceId) {
    pendingOrderReads.delete(deviceId);
    freshOrderReads.delete(deviceId);
    remoteProjectOrderStamps.delete(deviceId);
    stampedRemoteProjectOrderDevices.delete(deviceId);
    return;
  }
  pendingOrderReads.clear();
  freshOrderReads.clear();
  remoteProjectOrderStamps.clear();
  stampedRemoteProjectOrderDevices.clear();
}

export function rememberRemoteProjectOrderStamp(
  deviceId: string,
  stamp: SyncedProjectOrderOwnerStamp | undefined,
): void {
  if (!stamp) return;
  stampedRemoteProjectOrderDevices.add(deviceId);
  remoteProjectOrderStamps.set(deviceId, stamp);
}

export function subscribeRemoteProjectOrderChanged(listener: RemoteProjectOrderListener): () => void {
  remoteProjectOrderListeners.add(listener);
  return () => {
    remoteProjectOrderListeners.delete(listener);
  };
}

export function applyRemoteProjectOrderPush(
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
  const incoming = parseSyncedProjectOrderOwnerStamp(envelope.ownerStamp);
  if (!shouldAcceptHostProjectOrderPush({
    controllerDataOwnerId: envelope.controllerDataOwnerId ?? null,
    incoming,
    incomingPresent,
    previous: remoteProjectOrderStamps.get(deviceId),
    seenStampFromDevice: stampedRemoteProjectOrderDevices.has(deviceId),
  })) {
    return false;
  }
  if (incomingPresent && incoming) {
    stampedRemoteProjectOrderDevices.add(deviceId);
    remoteProjectOrderStamps.set(deviceId, incoming);
  }
  pendingOrderReads.delete(deviceId);
  freshOrderReads.delete(deviceId);
  const snapshot = parseSyncedProjectOrderSnapshot(payload);
  for (const listener of remoteProjectOrderListeners) listener(deviceId, snapshot);
  return true;
}

export { SIDEBAR_PROJECT_ORDER_CHANGED_CHANNEL };

export type HostProjectOrderApplyInput =
  | {
      ownerStamp?: SyncedProjectOrderOwnerStamp;
      knownHostKeys?: readonly string[];
      projectOrder: 'activity';
    }
  | {
      initialManualProjectOrder: readonly string[];
      ownerStamp?: SyncedProjectOrderOwnerStamp;
      knownHostKeys?: readonly string[];
      projectOrder: 'custom';
    }
  | {
      manualProjectOrder: readonly string[];
      ownerStamp?: SyncedProjectOrderOwnerStamp;
      knownHostKeys?: readonly string[];
      projectOrder: 'custom';
    };

export async function applyHostProjectOrder(
  invoke: <T>(deviceId: string, channel: string, args: unknown[]) => Promise<T>,
  deviceId: string,
  snapshot: HostProjectOrderApplyInput,
): Promise<HostProjectOrderResult> {
  if (!snapshot.ownerStamp) return { kind: 'transient' };
  pendingOrderReads.delete(deviceId);
  freshOrderReads.delete(deviceId);
  const existingHostKeys = snapshot.knownHostKeys ?? [];
  let manualProjectOrder: readonly string[] = existingHostKeys;
  if ('manualProjectOrder' in snapshot) {
    manualProjectOrder = remapControllerOrderToHost(
      deviceId,
      snapshot.manualProjectOrder,
      existingHostKeys,
    );
  } else if (snapshot.projectOrder === 'custom' && existingHostKeys.length === 0) {
    manualProjectOrder = remapControllerOrderToHost(deviceId, snapshot.initialManualProjectOrder);
  }
  try {
    const raw = await invoke<unknown>(deviceId, SIDEBAR_APPLY_PROJECT_ORDER_CHANNEL, [{
      ...snapshot.ownerStamp,
      manualProjectOrder,
      projectOrder: snapshot.projectOrder,
    }]);
    pendingOrderReads.delete(deviceId);
    freshOrderReads.delete(deviceId);
    return { kind: 'ok', snapshot: parseSyncedProjectOrderSnapshot(raw) };
  } catch (error) {
    if (isHostProjectOrderChannelMissing(error)) return { kind: 'unavailable' };
    return { kind: 'transient' };
  }
}

export function controllerKeysFromHost(
  deviceId: string,
  snapshot: SyncedProjectOrderSnapshot,
): string[] {
  if (!snapshot.authoritative || snapshot.projectOrder !== 'custom') return [];
  return remapHostOrderToController(deviceId, snapshot.manualProjectOrder);
}
