/**
 * Persists the most-recently-used Ghost ids for Plugin launcher ordering.
 *
 * The manifest remains publisher-owned; this host-owned interaction history lives in a
 * dedicated owner-scoped JSON file shared by Desktop and Node Host.
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import { isArchiveInstanceKey, isGhostInstanceId } from '../../shared/pluginIdentity.js';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import { assertGhostPrefsWritable } from './ghostPreferenceRelocation.js';

interface GhostRecentUsageShape {
  ids: string[];
}

const MAX_RECENT_GHOST_IDS = 100;
const DEFAULTS: GhostRecentUsageShape = { ids: [] };
const log = desktopMakerLogger.child('ghost-recent-usage');

function createStore() {
  return createOverrideSettingsFile<GhostRecentUsageShape>({
    filePath: () => ownerScopedUserDataPath('ghost-recent-usage.json'),
    defaults: DEFAULTS,
    normalize: (raw) => ({
      ids: normalizeGhostRecentIds((raw as { ids?: unknown } | null)?.ids),
    }),
    log,
    label: 'ghost-recent-usage',
    preserveUnreadableFile: true,
  });
}

const store = createStore();

/** Cleans persisted history while preserving its newest-first order. */
export function normalizeGhostRecentIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const candidate of value) {
    if (
      typeof candidate !== 'string' ||
      (!isGhostInstanceId(candidate) && !isArchiveInstanceKey(candidate)) ||
      seen.has(candidate)
    ) {
      continue;
    }
    seen.add(candidate);
    ids.push(candidate);
    if (ids.length >= MAX_RECENT_GHOST_IDS) break;
  }
  return ids;
}

export function loadGhostRecentIds(): string[] {
  store.invalidateIfChanged();
  return normalizeGhostRecentIds(store.read().ids);
}

/** Moves one installed Ghost to the front without accumulating duplicates. */
export function markGhostRecentlyUsed(id: string): string[] {
  assertGhostPrefsWritable('ghost-recent-usage.json');
  const next = [id, ...loadGhostRecentIds().filter((candidate) => candidate !== id)].slice(
    0,
    MAX_RECENT_GHOST_IDS,
  );
  store.writePatch({ ids: next }, { preserveDefaults: true });
  return next;
}

/** Removes stale history when a Plugin is explicitly uninstalled. */
export function forgetGhostRecentUsage(id: string): string[] {
  assertGhostPrefsWritable('ghost-recent-usage.json');
  const next = loadGhostRecentIds().filter((candidate) => candidate !== id);
  store.writePatch({ ids: next }, { preserveDefaults: true });
  return next;
}

/** Rename one history entry when its instance is archived. Order is preserved. */
export function relocateGhostRecentUsage(fromId: string, toId: string): void {
  if (fromId === toId) return;
  if (
    (!isGhostInstanceId(fromId) && !isArchiveInstanceKey(fromId)) ||
    (!isGhostInstanceId(toId) && !isArchiveInstanceKey(toId))
  ) {
    throw new Error('Invalid plugin identity');
  }
  assertGhostPrefsWritable('ghost-recent-usage.json');
  const ids = loadGhostRecentIds();
  if (!ids.includes(fromId)) return;
  const next: string[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    const renamed = id === fromId ? toId : id;
    if (seen.has(renamed)) continue;
    seen.add(renamed);
    next.push(renamed);
  }
  store.writePatch({ ids: next }, { preserveDefaults: true });
}
