import { validateGhostRecommendations, type GhostRecommendation } from '@cindy/plugin-protocol';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { isArchiveInstanceKey, isGhostInstanceId } from '../../shared/pluginIdentity.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import { assertGhostPrefsWritable } from './ghostPreferenceRelocation.js';

interface Entry {
  id: string;
  items?: GhostRecommendation[];
  installedAt?: number;
  /** Durable successful first-install time; independent of consumed recommendation priority. */
  addedAt?: number;
}
interface Shape {
  entries: Entry[];
}

const DEFAULTS: Shape = { entries: [] };
const log = desktopMakerLogger.child('ghost-recommendations');

function normalizeEntries(raw: unknown): Entry[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry): Entry[] => {
    if (!entry || typeof entry.id !== 'string' ||
        (!isGhostInstanceId(entry.id) && !isArchiveInstanceKey(entry.id))) return [];
    const parsed =
      entry.items === undefined ? undefined : validateGhostRecommendations(entry.items);
    return [
      {
        id: entry.id,
        ...(parsed?.ok ? { items: parsed.items } : {}),
        ...(typeof entry.installedAt === 'number' && Number.isFinite(entry.installedAt)
          ? { installedAt: entry.installedAt }
          : {}),
        ...(typeof (entry.addedAt ?? entry.installedAt) === 'number' && Number.isFinite(entry.addedAt ?? entry.installedAt)
          ? { addedAt: entry.addedAt ?? entry.installedAt }
          : {}),
      },
    ];
  });
}

const store = createOverrideSettingsFile<Shape>({
  filePath: () => ownerScopedUserDataPath('ghost-recommendations.json'),
  defaults: DEFAULTS,
  normalize: (raw) => ({
    entries: normalizeEntries((raw as { entries?: unknown } | null)?.entries),
  }),
  log,
  label: 'ghost-recommendations',
  preserveUnreadableFile: true,
  // Recommendation prompts are user-visible content; keep only load metadata.
  logLoadedValue: false,
  logReadErrorDetails: false,
});

export function readGhostRecommendationEntries(): Entry[] {
  store.invalidateIfChanged();
  return normalizeEntries(store.read().entries);
}

function update(id: string, patch: Partial<Entry>): void {
  if (!isGhostInstanceId(id) && !isArchiveInstanceKey(id)) throw new Error('Invalid plugin identity');
  assertGhostPrefsWritable('ghost-recommendations.json');
  const entries = readGhostRecommendationEntries();
  const previous = entries.find((e) => e.id === id);
  const merged: Entry = { ...previous, ...patch, id };
  if (merged.installedAt === undefined) delete merged.installedAt;
  if (merged.addedAt === undefined) delete merged.addedAt;
  if (merged.items === undefined) delete merged.items;
  store.writePatch({ entries: [...entries.filter((e) => e.id !== id), merged] }, { preserveDefaults: true });
}

/** Caller derives identity from the live sandbox binding, never from author payload. */
export function replaceGhostRecommendations(
  id: string,
  value: unknown,
): { ok: boolean; errorCode?: string } {
  const parsed = validateGhostRecommendations(value);
  if (!parsed.ok) return { ok: false, errorCode: 'INVALID_PARAMS' };
  try {
    update(id, { items: parsed.items });
  } catch {
    return { ok: false, errorCode: 'INTERNAL' };
  }
  return { ok: true };
}

/** Explicit first installs only. Updates/default installs must not call this. */
export function markGhostRecommendationInstalled(id: string): void {
  const now = Date.now();
  const existing = readGhostRecommendationEntries().find(entry => entry.id === id);
  update(id, { installedAt: now, addedAt: existing?.addedAt ?? now });
}

/** New installation only. Updates never overwrite chronology or grant recommendation priority. */
export function recordGhostAdded(id: string): void {
  const existing = readGhostRecommendationEntries().find(entry => entry.id === id);
  if (existing?.addedAt === undefined) update(id, { addedAt: Date.now() });
}

export function consumeGhostRecommendationPriority(id: string): void {
  update(id, { installedAt: undefined });
}

export function forgetGhostRecommendations(id: string): void {
  assertGhostPrefsWritable('ghost-recommendations.json');
  store.writePatch({
    entries: readGhostRecommendationEntries().filter((e) => e.id !== id),
  }, { preserveDefaults: true });
}

function isStoredPluginIdentity(id: string): boolean {
  return isGhostInstanceId(id) || isArchiveInstanceKey(id);
}

/** Move publisher recommendations onto the archived instance key. */
export function relocateGhostRecommendations(fromId: string, toId: string): void {
  if (fromId === toId) return;
  if (!isStoredPluginIdentity(fromId) || !isStoredPluginIdentity(toId)) {
    throw new Error('Invalid plugin identity');
  }
  assertGhostPrefsWritable('ghost-recommendations.json');
  const entries = readGhostRecommendationEntries();
  if (!entries.some((entry) => entry.id === fromId)) return;
  if (entries.some((entry) => entry.id === toId)) {
    throw new Error('recommendation destination already exists');
  }
  store.writePatch({
    entries: entries.map((entry) => (entry.id === fromId ? { ...entry, id: toId } : entry)),
  }, { preserveDefaults: true });
}
