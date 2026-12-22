import type { MakerVendor } from '@/lib/ccAgent.types';
import type { AgentKind } from '@/hooks/useAgentCapabilities';

interface FollowEntry {
  ownerId: string | null;
  deviceId: string;
  localVendor: MakerVendor;
  vendorAtEntry: MakerVendor;
  followedVendor: MakerVendor | null;
  pendingFollowedVendor: MakerVendor | null;
  manuallySelected: boolean;
  settled: boolean;
}

let entry: FollowEntry | null = null;

function vendorForAgentKind(kind: AgentKind): MakerVendor {
  return kind === 'claude-code' ? 'cc' : kind;
}

function sameEngine(vendor: MakerVendor, kind: AgentKind): boolean {
  return vendorForAgentKind(kind) === (vendor === 'orca' ? 'cc' : vendor);
}

export function nextRemoteDraftEngine(args: {
  ownerId: string | null;
  deviceId: string | null;
  currentVendor: MakerVendor;
  defaultsReady: boolean;
  selectedAgentKind: AgentKind | undefined;
  cachedSelectedAgentKind?: AgentKind;
}): MakerVendor | null {
  const { ownerId, deviceId, currentVendor } = args;
  if (entry && entry.ownerId !== ownerId) entry = null;

  if (!deviceId) {
    const leaving = entry;
    entry = null;
    return leaving && leaving.localVendor !== currentVendor ? leaving.localVendor : null;
  }

  if (!entry || entry.deviceId !== deviceId) {
    const previous = entry;
    const previousFollowed = previous?.followedVendor ?? previous?.pendingFollowedVendor ?? null;
    const stillFollowed = previousFollowed != null && previousFollowed === currentVendor;
    entry = {
      ownerId,
      deviceId,
      localVendor: previous ? previous.localVendor : currentVendor,
      vendorAtEntry: currentVendor,
      followedVendor: stillFollowed ? previousFollowed : null,
      pendingFollowedVendor: null,
      manuallySelected: false,
      settled: false,
    };
  }

  if (entry.manuallySelected) return null;

  if (entry.pendingFollowedVendor !== null && currentVendor === entry.pendingFollowedVendor) {
    entry.followedVendor = entry.pendingFollowedVendor;
    entry.pendingFollowedVendor = null;
  }

  if (entry.settled) return entry.pendingFollowedVendor;

  const expectedVendor = entry.followedVendor ?? entry.vendorAtEntry;
  if (currentVendor !== expectedVendor) {
    entry.pendingFollowedVendor = null;
    entry.manuallySelected = true;
    entry.settled = true;
    return null;
  }

  if (!args.defaultsReady) {
    if (entry.pendingFollowedVendor !== null) {
      return entry.pendingFollowedVendor;
    }
    if (args.cachedSelectedAgentKind && !sameEngine(currentVendor, args.cachedSelectedAgentKind)) {
      const next = vendorForAgentKind(args.cachedSelectedAgentKind);
      entry.pendingFollowedVendor = next;
      return next;
    }
    return null;
  }

  entry.settled = true;
  const target = args.selectedAgentKind;
  const next = target
    ? (sameEngine(currentVendor, target) ? currentVendor : vendorForAgentKind(target))
    : entry.vendorAtEntry;
  if (next === currentVendor && entry.pendingFollowedVendor === null) return null;
  entry.pendingFollowedVendor = next;
  return next;
}

export function isRemoteDraftEngineManuallySelected(
  ownerId: string | null,
  deviceId: string | null | undefined,
): boolean {
  return Boolean(deviceId && entry && entry.ownerId === ownerId && entry.deviceId === deviceId && entry.manuallySelected);
}

export function isRemoteDraftEngineFollowSettled(
  ownerId: string | null,
  deviceId: string | null | undefined,
): boolean {
  return Boolean(
    deviceId &&
    entry &&
    entry.ownerId === ownerId &&
    entry.deviceId === deviceId &&
    (entry.settled || entry.manuallySelected),
  );
}

export function markRemoteDraftEngineManuallySelected(): void {
  if (entry) entry.manuallySelected = true;
}

export function persistedDraftVendor(ownerId: string | null, current: MakerVendor): MakerVendor {
  return entry?.ownerId === ownerId ? entry.localVendor : current;
}

export function vendorAfterRemotePreferenceWrite(
  ownerId: string | null,
  selected: MakerVendor,
  current: MakerVendor,
): MakerVendor {
  if (entry?.ownerId === ownerId) {
    entry.localVendor = selected;
    return current;
  }
  return selected;
}

export function resetRemoteDraftEngineFollow(): void {
  entry = null;
}
