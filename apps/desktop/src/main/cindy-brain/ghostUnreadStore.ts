import { assertGhostPrefsWritable, relocateGhostPreferenceMaps } from './ghostPreferenceRelocation.js';

import { GHOST_BADGE_SUMMARY_MAX_CHARS, type GhostUnreadEntry } from '../../shared/ghost.js';
import { isGhostInstanceId } from '../../shared/pluginIdentity.js';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';

export type { GhostUnreadEntry };

interface GhostUnreadShape {
  entries: Record<string, Omit<GhostUnreadEntry, 'ghostId'>>;
}

const MAX_UNREAD_ENTRIES = 200;
const DEFAULTS: GhostUnreadShape = { entries: {} };
const log = desktopMakerLogger.child('ghost-unread');

function toShape(entries: GhostUnreadEntry[]): GhostUnreadShape['entries'] {
  const shape: GhostUnreadShape['entries'] = {};
  for (const { ghostId, ...entry } of entries) {
    shape[ghostId] = entry;
  }
  return shape;
}

function createStore() {
  return createOverrideSettingsFile<GhostUnreadShape>({
    filePath: () => ownerScopedUserDataPath('ghost-unread.json'),
    defaults: DEFAULTS,
    normalize: (raw) => ({
      entries: toShape(normalizeGhostUnreadEntries((raw as { entries?: unknown } | null)?.entries)),
    }),
    log,
    label: 'ghost-unread',
    preserveUnreadableFile: true,
    logLoadedValue: false,
    logReadErrorDetails: false,
  });
}

let store = createStore();

export async function relocateGhostUnread(from: string, to: string): Promise<void> {
  await relocateGhostPreferenceMaps('ghost-unread.json', ['entries'], from, to, () => {
    store = createStore();
  });
}

export function normalizeGhostUnreadEntries(value: unknown): GhostUnreadEntry[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return [];
  const entries: GhostUnreadEntry[] = [];
  for (const [ghostId, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!isGhostInstanceId(ghostId)) continue;
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue;
    const { at, summary, needsAction } = raw as Record<string, unknown>;
    if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) continue;
    const keepSummary =
      typeof summary === 'string' &&
      summary.length > 0 &&
      summary.length <= GHOST_BADGE_SUMMARY_MAX_CHARS;
    entries.push({
      ghostId,
      ...(keepSummary ? { summary } : {}),
      ...(needsAction === true ? { needsAction: true } : {}),
      at,
    });
  }
  entries.sort((a, b) => b.at - a.at);
  return entries.slice(0, MAX_UNREAD_ENTRIES);
}

function persist(entries: GhostUnreadEntry[]): void {
  store.writePatch({ entries: toShape(entries) }, { preserveDefaults: true });
}

export function isStaleGhostUnreadClear(entryAt: number, seenAt?: number): boolean {
  return seenAt !== undefined && entryAt > seenAt;
}

export function loadGhostUnread(): GhostUnreadEntry[] {
  store.invalidateIfChanged();
  return normalizeGhostUnreadEntries(store.read().entries);
}

export function readGhostUnread(ghostId: string): GhostUnreadEntry | null {
  return loadGhostUnread().find((entry) => entry.ghostId === ghostId) ?? null;
}

export function markGhostUnread(
  ghostId: string,
  summary: string | undefined,
  at: number,
  needsAction?: boolean,
): { entries: GhostUnreadEntry[]; evicted: string[] } {
  assertGhostPrefsWritable('ghost-unread.json');
  const result = applyGhostUnreadMark(loadGhostUnread(), {
    ghostId,
    ...(summary ? { summary } : {}),
    ...(needsAction ? { needsAction: true } : {}),
    at,
  });
  persist(result.entries);
  return result;
}

export function applyGhostUnreadMark(
  current: GhostUnreadEntry[],
  entry: GhostUnreadEntry,
  max = MAX_UNREAD_ENTRIES,
): { entries: GhostUnreadEntry[]; evicted: string[] } {
  const sorted = [entry, ...current.filter((candidate) => candidate.ghostId !== entry.ghostId)].sort(
    (a, b) => b.at - a.at,
  );
  return {
    entries: sorted.slice(0, max),
    evicted: sorted.slice(max).map((candidate) => candidate.ghostId),
  };
}

export function clearGhostUnread(ghostId: string, seenAt?: number): GhostUnreadEntry[] | null {
  assertGhostPrefsWritable('ghost-unread.json');
  const current = loadGhostUnread();
  const entry = current.find((candidate) => candidate.ghostId === ghostId);
  if (!entry) return null;
  if (isStaleGhostUnreadClear(entry.at, seenAt)) return null;
  const next = current.filter((candidate) => candidate.ghostId !== ghostId);
  persist(next);
  return next;
}
