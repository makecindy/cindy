import type { PeerLinks } from '@cindy/agent-net/portable';
import { DeviceLinkError, isScopedPeer, type LinkAcceptPayload } from '@cindy/device-link';
import { isRemoteChannelRefusal } from './remotePrReadSupport';

export const GOAL_STATUS_CHANNEL = 'maker:goal:get-status';
const MAX_PEERS = 256;

interface GoalSupport {
  offer?: string;
  appVersion?: string;
  refused: boolean;
  successes: number;
}

const byClient = new WeakMap<PeerLinks, Map<string, GoalSupport>>();

function supportFor(client: PeerLinks, deviceId: string, offer?: string, appVersion?: string): GoalSupport {
  let peers = byClient.get(client);
  if (!peers) {
    peers = new Map();
    byClient.set(client, peers);
  }
  let support = peers.get(deviceId);
  if (!support || (offer !== undefined && offer !== support.offer)) {
    support = { offer, appVersion, refused: false, successes: 0 };
    peers.set(deviceId, support);
    if (peers.size > MAX_PEERS) {
      const oldest = peers.keys().next().value;
      if (oldest !== undefined) peers.delete(oldest);
    }
  }
  return support;
}

export function observeGoalStatusOffer(client: PeerLinks, deviceId: string, accepted: LinkAcceptPayload): void {
  if (isScopedPeer(deviceId)) return;
  const appVersion = typeof accepted.appVersion === 'string' && accepted.appVersion.length > 0
    ? accepted.appVersion
    : undefined;
  supportFor(client, deviceId, JSON.stringify([accepted.appVersion, accepted.allowlistHash]), appVersion);
}

export function observeGoalStatusPresence(client: PeerLinks, deviceId: string, appVersion?: string): void {
  if (isScopedPeer(deviceId) || typeof appVersion !== 'string' || appVersion.length === 0) return;
  const peers = byClient.get(client);
  const support = peers?.get(deviceId);
  if (support?.appVersion && support.appVersion !== appVersion) {
    peers?.set(deviceId, { appVersion, refused: false, successes: 0 });
  }
}

export async function readGoalStatus<T, F = never>(
  client: PeerLinks,
  deviceId: string,
  read: () => Promise<T>,
  unavailable?: () => F,
): Promise<T | F> {
  const support = isScopedPeer(deviceId) ? undefined : supportFor(client, deviceId);
  if (!support || support.refused) {
    if (unavailable) return unavailable();
    throw new DeviceLinkError('CHANNEL_NOT_ALLOWED', `channel '${GOAL_STATUS_CHANNEL}' not allowed remotely`);
  }
  const successes = support.successes;
  try {
    const value = await read();
    support.successes++;
    support.refused = false;
    return value;
  } catch (error) {
    if (isRemoteChannelRefusal(error, GOAL_STATUS_CHANNEL)) {
      if (support.successes === successes) support.refused = true;
      if (unavailable) return unavailable();
    }
    throw error;
  }
}
