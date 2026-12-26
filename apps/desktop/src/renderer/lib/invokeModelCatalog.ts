import { isScopedPeer } from '@cindy/device-link';
import { formatRemoteError } from '@cindy/maker-shared/device-link-contract';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { isRemoteDeviceMarkedDisconnected } from '@/features/device-link/remoteProjectsStore';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { extractIpcError } from '@/utils/ipcError';
import { CONTROLLED_MODEL_CATALOG_CHANNEL, parseModelCatalogKey } from '../../shared/controlledModelCatalog';
import { PLUGIN_ENGINES_INVOKE } from '../../shared/pluginEngines';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare';
import {
  captureRoutedCatalogReadTicket,
  noteRoutedCatalogRefusal,
  noteRoutedCatalogSuccess,
  routedCatalogResource,
} from './routedCatalogAvailability';

export const MODEL_CATALOG_TARGET_OFFLINE = '[DEVICE_LINK_DEVICE_OFFLINE] Remote device is offline';
export const MODEL_CATALOG_TARGET_NOT_CONNECTED = '[DEVICE_LINK_NOT_CONNECTED] Device link is not connected';
export const MODEL_CATALOG_TARGET_ACCESS_REVOKED = '[DEVICE_LINK_ACCESS_REVOKED] access revoked by target device';

export interface DeviceLinkReachabilityState {
  linkStatus?: 'stopped' | 'connecting' | 'online';
  directDataDeviceIds?: readonly string[];
  disabledControlDeviceIds?: readonly string[];
  revokedByRemoteDeviceIds?: readonly string[];
}

export interface ModelCatalogLinkShape {
  invoke(deviceId: string, channel: string, args: unknown[]): Promise<unknown>;
  getState?: () => Promise<DeviceLinkReachabilityState> | DeviceLinkReachabilityState;
}

export type ModelCatalogTransportProbeStatus =
  | 'ready'
  | 'disconnected'
  | 'not-connected'
  | 'control-disabled'
  | 'access-revoked'
  | 'permission-denied'
  | 'unavailable';

export type DeviceLinkStateProbeResult =
  | { ok: true; state: DeviceLinkReachabilityState | null }
  | { ok: false; permissionDenied: boolean };

const NOT_CONNECTED_CODES = new Set([
  'DEVICE_LINK_NOT_CONNECTED',
  'NOT_CONNECTED',
  'LINK_NOT_OPEN',
  'PEER_RESET',
]);

const OFFLINE_CODES = new Set([
  'DEVICE_LINK_DEVICE_OFFLINE',
  'DEVICE_OFFLINE',
]);

const ACCESS_REVOKED_CODES = new Set([
  'DEVICE_LINK_ACCESS_REVOKED',
  'ACCESS_REVOKED',
]);

function readErrorCode(error: unknown): string | undefined {
  const ipcCode = extractIpcError(error)?.code;
  if (ipcCode) return ipcCode;
  if (error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string') {
    return (error as { code: string }).code;
  }
  return undefined;
}

export function isModelCatalogNotConnectedError(error: unknown): boolean {
  const code = readErrorCode(error);
  if (code && NOT_CONNECTED_CODES.has(code)) return true;
  const text = formatRemoteError(error);
  return text.includes('NOT_CONNECTED') || text.includes('LINK_NOT_OPEN') || text.includes('PEER_RESET');
}

export function isModelCatalogOfflineError(error: unknown): boolean {
  const code = readErrorCode(error);
  if (code && OFFLINE_CODES.has(code)) return true;
  const text = formatRemoteError(error);
  return text.includes('DEVICE_OFFLINE');
}

export function isModelCatalogAccessRevokedError(error: unknown): boolean {
  const code = readErrorCode(error);
  if (code && ACCESS_REVOKED_CODES.has(code)) return true;
  const text = formatRemoteError(error);
  return text.includes('DEVICE_LINK_ACCESS_REVOKED') || text.includes('ACCESS_REVOKED');
}

export function modelCatalogTransportDeviceId(key: string): string {
  return parseModelCatalogKey(key)?.taskDeviceId ?? key;
}

export function requiresPrimaryDeviceLink(key: string): boolean {
  const target = modelCatalogTransportDeviceId(key);
  const scoped = typeof isScopedPeer === 'function'
    ? isScopedPeer(target)
    : target.startsWith('shared:') || target.startsWith('provider-share:');
  return !scoped && !isProviderShareAgentDeviceId(target);
}

export function isModelCatalogTargetDisconnected(key: string): boolean {
  return isRemoteDeviceMarkedDisconnected(modelCatalogTransportDeviceId(key));
}

export function isModelCatalogTargetRevoked(key: string): boolean {
  return requiresPrimaryDeviceLink(key) && revokedDevicesStore.has(modelCatalogTransportDeviceId(key));
}

export function classifyDeviceLinkStateForTarget(
  state: DeviceLinkReachabilityState | null | undefined,
  targetDeviceId: string,
): Exclude<ModelCatalogTransportProbeStatus, 'disconnected' | 'permission-denied' | 'unavailable'> {
  if (!state || typeof state !== 'object') return 'ready';
  if (Array.isArray(state.disabledControlDeviceIds) && state.disabledControlDeviceIds.includes(targetDeviceId)) {
    return 'control-disabled';
  }
  if (Array.isArray(state.revokedByRemoteDeviceIds) && state.revokedByRemoteDeviceIds.includes(targetDeviceId)) {
    return 'access-revoked';
  }
  if (typeof state.linkStatus !== 'string') return 'ready';
  if (
    state.linkStatus === 'online'
    || (Array.isArray(state.directDataDeviceIds) && state.directDataDeviceIds.includes(targetDeviceId))
  ) {
    return 'ready';
  }
  return 'not-connected';
}

export function canProbeModelCatalogTransport(
  link: Pick<ModelCatalogLinkShape, 'getState'> | null | undefined,
  key: string,
): boolean {
  return typeof link?.getState === 'function' && requiresPrimaryDeviceLink(key);
}

export async function probeDeviceLinkState(
  link: Pick<ModelCatalogLinkShape, 'getState'> | null | undefined,
): Promise<DeviceLinkStateProbeResult | null> {
  if (typeof link?.getState !== 'function') return null;
  try {
    const raw = await Promise.resolve(link.getState());
    return {
      ok: true,
      state: raw && typeof raw === 'object' ? (raw as DeviceLinkReachabilityState) : null,
    };
  } catch (error) {
    return {
      ok: false,
      permissionDenied: extractIpcError(error)?.code === 'PERMISSION_DENIED',
    };
  }
}

let transportProbeEpoch = 0;
let transportProbeGlobalEpoch = 0;
const transportProbePeerEpochs = new Map<string, number>();

export function invalidateModelCatalogTransportProbe(peerDeviceId?: string): void {
  transportProbeEpoch += 1;
  if (peerDeviceId === undefined) {
    transportProbeGlobalEpoch += 1;
    return;
  }
  transportProbePeerEpochs.set(peerDeviceId, (transportProbePeerEpochs.get(peerDeviceId) ?? 0) + 1);
}

export interface ModelCatalogTransportProbeStamp {
  globalEpoch: number;
  peerDeviceId: string;
  peerEpoch: number;
  peerRevoked: boolean;
}

export function captureModelCatalogTransportProbeStamp(key: string): ModelCatalogTransportProbeStamp {
  const peerDeviceId = modelCatalogTransportDeviceId(key);
  return {
    globalEpoch: transportProbeGlobalEpoch,
    peerDeviceId,
    peerEpoch: transportProbePeerEpochs.get(peerDeviceId) ?? 0,
    peerRevoked: revokedDevicesStore.has(peerDeviceId),
  };
}

export function isModelCatalogTransportProbeStampCurrent(stamp: ModelCatalogTransportProbeStamp): boolean {
  return stamp.globalEpoch === transportProbeGlobalEpoch
    && stamp.peerEpoch === (transportProbePeerEpochs.get(stamp.peerDeviceId) ?? 0)
    && stamp.peerRevoked === revokedDevicesStore.has(stamp.peerDeviceId);
}

const catalogTransportProbes = new WeakMap<Pick<ModelCatalogLinkShape, 'getState'>, {
  owner: DataOwnerGeneration;
  revokedSnapshot: ReadonlySet<string>;
  epoch: number;
  result: ReturnType<typeof probeDeviceLinkState>;
}>();

export async function probeModelCatalogTransportReady(
  link: Pick<ModelCatalogLinkShape, 'getState'> | null | undefined,
  key: string,
): Promise<ModelCatalogTransportProbeStatus> {
  if (isModelCatalogTargetRevoked(key)) return 'access-revoked';
  if (isModelCatalogTargetDisconnected(key)) return 'disconnected';
  if (!link || !canProbeModelCatalogTransport(link, key)) return 'ready';
  const owner = getDataOwnerGeneration();
  const revokedSnapshot = revokedDevicesStore.getSnapshot();
  const epoch = transportProbeEpoch;
  let probe = catalogTransportProbes.get(link);
  if (probe?.owner !== owner || probe.revokedSnapshot !== revokedSnapshot || probe.epoch !== epoch) {
    const result = probeDeviceLinkState(link).finally(() => {
      if (catalogTransportProbes.get(link)?.result === result) catalogTransportProbes.delete(link);
    });
    probe = { owner, revokedSnapshot, epoch, result };
    catalogTransportProbes.set(link, probe);
  }
  const probed = await probe.result;
  if (!isDataOwnerGenerationCurrent(owner)) return 'not-connected';
  if (isModelCatalogTargetRevoked(key)) return 'access-revoked';
  if (isModelCatalogTargetDisconnected(key)) return 'disconnected';
  if (!probed) return 'ready';
  if (!probed.ok) return probed.permissionDenied ? 'permission-denied' : 'unavailable';
  return classifyDeviceLinkStateForTarget(probed.state, modelCatalogTransportDeviceId(key));
}

export function modelCatalogTransportErrorMessage(status: ModelCatalogTransportProbeStatus): string {
  if (status === 'access-revoked') return MODEL_CATALOG_TARGET_ACCESS_REVOKED;
  if (status === 'disconnected') return MODEL_CATALOG_TARGET_OFFLINE;
  if (status === 'control-disabled') return '[DEVICE_LINK_CONTROL_DISABLED] device control is disabled locally';
  return MODEL_CATALOG_TARGET_NOT_CONNECTED;
}

export async function invokeModelCatalog(
  link: { invoke(deviceId: string, channel: string, args: unknown[]): Promise<unknown> },
  key: string,
  channel: string,
  args: unknown[],
): Promise<unknown> {
  if (isModelCatalogTargetRevoked(key)) {
    throw new Error(MODEL_CATALOG_TARGET_ACCESS_REVOKED);
  }
  const route = parseModelCatalogKey(key);
  if (!route) return link.invoke(key, channel, args);
  const ticket = captureRoutedCatalogReadTicket(key, routedCatalogResource(channel, args));
  try {
    const result = await link.invoke(route.taskDeviceId, CONTROLLED_MODEL_CATALOG_CHANNEL, [{
      op: 'read', agentDeviceId: route.agentDeviceId, channel, args,
    }]);
    const answeredWithoutSource = channel === PLUGIN_ENGINES_INVOKE.LIST
      && isProviderShareAgentDeviceId(route.agentDeviceId) && Array.isArray(result) && result.length === 0;
    if (!answeredWithoutSource) noteRoutedCatalogSuccess(ticket);
    return result;
  } catch (error) {
    noteRoutedCatalogRefusal(ticket, error);
    throw error;
  }
}
