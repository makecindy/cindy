import { deviceDisplayName } from '@/device-link/deviceName';

import type { DeviceView, PresenceSnapshot } from '@cindy/device-link';
import { dictionaryTermKey } from '@cindy/voice-input-core';
import type { MobileVoiceCredentialSyncDictionaryEntry } from '@cindy/maker-shared/device-link-contract';

const DESKTOP_PLATFORMS = new Set(['darwin', 'win32', 'linux']);

export interface MobileVoiceDictionaryHost {
  deviceId: string;
  name: string;
  online: boolean;
}

export function collectMobileVoiceDictionaryHosts(
  devices: readonly DeviceView[],
): MobileVoiceDictionaryHost[] {
  const mapped = devices
    .filter((device) => !device.isSelf && isDesktopDevice(device.platform))
    .map((device) => ({
      deviceId: device.deviceId,
      name: deviceDisplayName(device.deviceId, device.name),
      online: Boolean(device.online),
    }))
  ;
  return sortHosts(mapped);
}

function sortHosts(hosts: MobileVoiceDictionaryHost[]): MobileVoiceDictionaryHost[] {
  return [...hosts].sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    return a.name.localeCompare(b.name) || (a.deviceId < b.deviceId ? -1 : 1);
  });
}

export function patchMobileVoiceDictionaryHosts(
  hosts: readonly MobileVoiceDictionaryHost[],
  snapshot: PresenceSnapshot,
): readonly MobileVoiceDictionaryHost[] {
  if (!snapshot?.deviceId || !isDesktopDevice(snapshot.platform)) return hosts;
  const name = deviceDisplayName(snapshot.deviceId, snapshot.deviceName || hosts.find((host) => host.deviceId === snapshot.deviceId)?.name);
  const index = hosts.findIndex((host) => host.deviceId === snapshot.deviceId);
  if (index < 0) {
    return sortHosts([...hosts, { deviceId: snapshot.deviceId, name, online: Boolean(snapshot.online) }]);
  }
  const previous = hosts[index];
  if (previous.online === Boolean(snapshot.online) && previous.name === name) return hosts;
  const next = [...hosts];
  next[index] = { ...previous, name, online: Boolean(snapshot.online) };
  return sortHosts(next);
}

export function isDesktopDevice(platform: string | null | undefined): boolean {
  return typeof platform === 'string' && DESKTOP_PLATFORMS.has(platform);
}

export interface MobileVoiceDictionaryEntryView {
  key: string;
  text: string;
  aliases: string[];
}

export interface MobileVoiceDictionarySnapshot {
  entries: readonly MobileVoiceCredentialSyncDictionaryEntry[];
  fetchedAt: number;
  stateVector?: Record<string, string>;
  emittedAt?: number;
}

export function isFresherMobileVoiceDictionarySnapshot(
  candidate: MobileVoiceDictionarySnapshot,
  best: MobileVoiceDictionarySnapshot,
): boolean {
  return compareSnapshotFreshness(candidate, best, (left, right) => left.fetchedAt > right.fetchedAt);
}

export function isFresherSameHostMobileVoiceDictionarySnapshot(
  candidate: MobileVoiceDictionarySnapshot,
  best: MobileVoiceDictionarySnapshot,
): boolean {
  return compareSnapshotFreshness(candidate, best, isLaterByEmittedAt);
}

function compareSnapshotFreshness(
  candidate: MobileVoiceDictionarySnapshot,
  best: MobileVoiceDictionarySnapshot,
  isLater: (
    candidate: MobileVoiceDictionarySnapshot,
    best: MobileVoiceDictionarySnapshot,
  ) => boolean,
): boolean {
  if (candidate.stateVector && best.stateVector) {
    const candidateDominates = dominates(candidate.stateVector, best.stateVector);
    const bestDominates = dominates(best.stateVector, candidate.stateVector);
    if (candidateDominates !== bestDominates) return candidateDominates;
    return isLater(candidate, best);
  }
  if (candidate.stateVector) return true;
  if (best.stateVector) return false;
  return isLater(candidate, best);
}

function isLaterByEmittedAt(
  candidate: MobileVoiceDictionarySnapshot,
  best: MobileVoiceDictionarySnapshot,
): boolean {
  if (candidate.emittedAt !== undefined && best.emittedAt !== undefined) {
    return candidate.emittedAt > best.emittedAt;
  }
  if (candidate.emittedAt !== undefined) return true;
  if (best.emittedAt !== undefined) return false;
  return candidate.fetchedAt > best.fetchedAt;
}

function dominates(a: Record<string, string>, b: Record<string, string>): boolean {
  for (const [nodeId, stamp] of Object.entries(b)) {
    const mine = a[nodeId];
    if (mine === undefined || mine < stamp) return false;
  }
  return true;
}

export function buildMobileVoiceDictionaryEntryViews(
  snapshots: ReadonlyArray<MobileVoiceDictionarySnapshot>,
  options?: { maxAliases?: number },
): MobileVoiceDictionaryEntryView[] {
  const maxAliases = options?.maxAliases ?? 3;
  const freshest = snapshots.reduce<MobileVoiceDictionarySnapshot | null>((best, snapshot) => {
    if (!snapshot || snapshot.fetchedAt <= 0) return best;
    return !best || isFresherMobileVoiceDictionarySnapshot(snapshot, best) ? snapshot : best;
  }, null);
  if (!freshest) return [];

  const seen = new Set<string>();
  const views: Array<MobileVoiceDictionaryEntryView & { frequency: number }> = [];
  for (const entry of freshest.entries ?? []) {
    const text = entry?.text?.trim();
    if (!text) continue;
    const key = dictionaryTermKey(text);
    if (!key) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    views.push({
      key,
      text,
      frequency: readPositive(entry.frequency),
      aliases: [...(entry.aliases ?? [])]
        .filter((alias) => alias?.text?.trim())
        .sort((a, b) => readPositive(b.count) - readPositive(a.count) || a.text.localeCompare(b.text))
        .slice(0, maxAliases)
        .map((alias) => alias.text.trim()),
    });
  }

  return views
    .sort((a, b) => b.frequency - a.frequency || a.text.localeCompare(b.text))
    .map(({ key, text, aliases }) => ({ key, text, aliases }));
}

function readPositive(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 1;
}
