import { dictionaryTermKey } from '@cindy/voice-input-core';
import type { MobileVoiceCredentialSyncDictionaryEntry } from '@cindy/maker-shared/device-link-contract';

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
  const available = snapshots.filter((snapshot) => snapshot && snapshot.fetchedAt > 0);
  const freshest = available.reduce<MobileVoiceDictionarySnapshot | null>((best, snapshot) => {
    const vector = snapshot.stateVector;
    // Discard known stale copies before using receive time to break concurrent ties.
    // Pairwise selection alone can revive one after visiting an unrelated peer.
    if (vector && available.some(({ stateVector: other }) =>
      other && dominates(other, vector) && !dominates(vector, other),
    )) return best;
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
