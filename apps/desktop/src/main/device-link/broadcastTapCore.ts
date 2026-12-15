import {
  CONTROLLED_PLUGIN_ENGINES_CHANGED_CHANNEL,
  PLUGIN_ENGINES_CHANGED_CHANNEL,
  PROVIDER_GROUP_CHANGED_CHANNEL,
  PUSH_FORWARD_ALLOWLIST,
  isSharedTaskPeer,
  isProviderSharePeer,
} from '@cindy/device-link';
import { CONTROLLED_MODEL_CATALOG_CHANGED, isModelCatalogSourceChange } from '../../shared/controlledModelCatalog.js';
import type {
  activeOwnerScopeKey,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
} from '../appSessionState.js';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';


export interface DataOwnerBroadcastScope {
  readonly ownerScopeKey?: string;
  readonly ownerStamp?: DataOwnerPushStamp;
}

export type BroadcastTapListener = (
  channel: string,
  payload: unknown,
  ownerStamp?: DataOwnerPushStamp,
) => void | boolean;
export interface BroadcastTapPorts {
activeOwnerScopeKey: typeof activeOwnerScopeKey;
getActiveDataOwnerPushStamp: typeof getActiveDataOwnerPushStamp;
isAppSessionBoundaryPending: typeof isAppSessionBoundaryPending;
}
export function createBroadcastTap(ports: BroadcastTapPorts) {
const { activeOwnerScopeKey, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } = ports;


let listener: BroadcastTapListener | null = null;

function getSafeDataOwnerPushStamp(): DataOwnerPushStamp | undefined {
  try {
    const stamp = getActiveDataOwnerPushStamp();
    if (stamp.dataOwnerId === null && stamp.ownerGeneration === 0) return undefined;
    return stamp;
  } catch {
    return undefined;
  }
}

function captureDataOwnerBroadcastScope(): DataOwnerBroadcastScope {
  let ownerScopeKey: string | undefined;
  try {
    ownerScopeKey = activeOwnerScopeKey();
  } catch {
  }
  return {
    ...(ownerScopeKey !== undefined ? { ownerScopeKey } : {}),
    ownerStamp: getSafeDataOwnerPushStamp(),
  };
}

function isDataOwnerBroadcastScopeCurrent(scope: DataOwnerBroadcastScope): boolean {
  if (scope.ownerScopeKey !== undefined) {
    try {
      return !isAppSessionBoundaryPending() && activeOwnerScopeKey() === scope.ownerScopeKey;
    } catch {
      return false;
    }
  }
  const current = getSafeDataOwnerPushStamp();
  return (
    current?.dataOwnerId === scope.ownerStamp?.dataOwnerId &&
    current?.ownerGeneration === scope.ownerStamp?.ownerGeneration
  );
}

function tapWindowBroadcast(
  channel: string,
  payload: unknown,
  ownerStamp?: DataOwnerPushStamp,
): boolean {
  if (listener === null) return false;
  if (!PUSH_FORWARD_ALLOWLIST.has(channel)) return false;
  const hasCapturedStamp = arguments.length >= 3;
  let stamp = ownerStamp;
  if (!hasCapturedStamp) {
    stamp = getSafeDataOwnerPushStamp();
  }
  return (stamp === undefined ? listener(channel, payload) : listener(channel, payload, stamp)) === true;
}

function setBroadcastTapListener(next: BroadcastTapListener | null): void {
  listener = next;
}

function hasBroadcastTapListener(): boolean {
  return listener !== null;
}

function tapRemoteModelCatalogChange(
  deviceId: string,
  channel: string,
  revoked: boolean,
  activeShareHost = false,
): void {
  if (revoked || isSharedTaskPeer(deviceId) || (isProviderSharePeer(deviceId) && !activeShareHost)) return;
  if (channel === PLUGIN_ENGINES_CHANGED_CHANNEL) {
    tapWindowBroadcast(CONTROLLED_PLUGIN_ENGINES_CHANGED_CHANNEL, { sourcePeer: deviceId });
    return;
  }
  if (!isModelCatalogSourceChange(channel) && channel !== PROVIDER_GROUP_CHANGED_CHANNEL) return;
  tapWindowBroadcast(CONTROLLED_MODEL_CATALOG_CHANGED, { sourcePeer: deviceId });
}
return { getSafeDataOwnerPushStamp, captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent, tapWindowBroadcast, setBroadcastTapListener, hasBroadcastTapListener, tapRemoteModelCatalogChange };
}
