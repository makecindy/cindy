import type { ProviderShareReceived } from '@cindy/device-link';
import { PROVIDER_SHARE_AGENT_DEVICE_PREFIX, PROVIDER_SHARE_ID_PATTERN } from './providerShare.js';

export const CONTROLLED_MODEL_CATALOG_CHANNEL = 'maker:model-catalog:read';
export const CONTROLLED_MODEL_CATALOG_CHANGED = 'maker:model-catalog:changed';
export const CONTROLLED_MODEL_CATALOG_RETRY_SHARE = 'retry-share-directory';

export const LIVE_SHARE_CATALOG_REQUEST = { liveShareCatalog: true } as const;

export function isLiveShareCatalogRead(channel: string, args: unknown[]): boolean {
  if (channel !== 'maker:provider:list' || args.length !== 1) return false;
  const option = args[0];
  return !!option && typeof option === 'object' && !Array.isArray(option)
    && Object.keys(option).length === 1 && (option as { liveShareCatalog?: unknown }).liveShareCatalog === true;
}
export function readReceivedCatalogChangeSequence(payload: unknown): number | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const { receivedChangeSequence } = payload as { receivedChangeSequence?: unknown };
  return typeof receivedChangeSequence === 'number' && Number.isSafeInteger(receivedChangeSequence)
    && receivedChangeSequence > 0 ? receivedChangeSequence : undefined;
}

export function isModelCatalogSourceChange(channel: string): boolean {
  return channel === 'maker:provider:changed' || channel === 'maker:agents:changed';
}
export const MODEL_CATALOG_READ_CHANNELS = [
  'maker:provider:list',
  'maker:get-capabilities',
  'maker:list-available-agents',
  'maker:agent:status',
] as const;

export interface ControlledModelLocation {
  agentDeviceId: string;
  name: string;
  favoriteSource?: ControlledModelFavoriteSource;
}

export interface ControlledModelFavoriteSource {
  shareId: string;
  memberId: string;
  providerId: string;
  owner: { region: 'cn' | 'global' };
}

export function sharedModelLocation(
  share: Pick<ProviderShareReceived, 'shareId' | 'memberId' | 'providerId' | 'providerLabel' | 'owner'>,
): Required<ControlledModelLocation> | null {
  if (!PROVIDER_SHARE_ID_PATTERN.test(share.shareId)) return null;
  return {
    agentDeviceId: PROVIDER_SHARE_AGENT_DEVICE_PREFIX + share.shareId,
    name: `${share.providerLabel} · ${share.owner.displayName}`,
    favoriteSource: {
      shareId: share.shareId, memberId: share.memberId, providerId: share.providerId,
      owner: { region: share.owner.region },
    },
  };
}

export function readControlledFavoriteSource(value: unknown, deviceId: string): ControlledModelFavoriteSource | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const source = value as ControlledModelFavoriteSource;
  if (![source.shareId, source.memberId, source.providerId].every(part => typeof part === 'string' && part.length > 0)
    || deviceId !== `share:${source.shareId}` || !['cn', 'global'].includes(source.owner?.region)) return undefined;
  return { shareId: source.shareId, memberId: source.memberId, providerId: source.providerId, owner: { region: source.owner.region } };
}

const PREFIX = 'model-catalog:';
export function modelCatalogKey(deviceId: string | undefined, taskDeviceId?: string): string | undefined {
  if (!deviceId || !taskDeviceId || deviceId === taskDeviceId) return deviceId;
  return PREFIX + JSON.stringify([taskDeviceId, deviceId]);
}

export function parseModelCatalogKey(key: string): { taskDeviceId: string; agentDeviceId: string } | null {
  if (!key.startsWith(PREFIX)) return null;
  try {
    const value: unknown = JSON.parse(key.slice(PREFIX.length));
    if (Array.isArray(value) && value.length === 2 && value.every(v => typeof v === 'string' && v.length > 0)) {
      return { taskDeviceId: value[0], agentDeviceId: value[1] };
    }
  } catch { }
  return null;
}
