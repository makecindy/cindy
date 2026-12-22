import { inspectSettingsJson, isSettingsRecord } from '../maker-host/inspect-settings-json.js';
import { validateOptionalSettingsFields } from '../maker-host/settings-inspection.js';
import path from 'node:path';

import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { createOverrideSettingsFile, portableOverrideSettings } from '../maker-host/override-settings-file.js';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { assertGhostPrefsWritable, relocateGhostPreferenceMaps } from './ghostPreferenceRelocation.js';

const log = desktopMakerLogger.child('cindy-prefs-store');

export const GHOST_CINDY_PREFS_FILE = 'ghost-cindy-prefs.json';

export async function relocateGhostCindyPrefs(from: string, to: string): Promise<void> {
  await relocateGhostPreferenceMaps(GHOST_CINDY_PREFS_FILE, ['overrides', 'inflightLimits'], from, to, () => {
    store = createStore();
  });
}

interface GhostCindyPrefs {
  inflightLimits: Record<string, number>;
  overrides?: Record<string, { 'text.oneshot'?: string }>;
}

const DEFAULTS: GhostCindyPrefs = { inflightLimits: {} };

function normalize(raw: unknown): GhostCindyPrefs {
  if (!raw || typeof raw !== 'object') return { inflightLimits: {} };
  const limitsRaw = (raw as { inflightLimits?: unknown }).inflightLimits;
  const inflightLimits: GhostCindyPrefs['inflightLimits'] = {};
  if (limitsRaw && typeof limitsRaw === 'object') {
    for (const [ghostId, v] of Object.entries(limitsRaw as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isInteger(v) && v >= 1) inflightLimits[ghostId] = v;
    }
  }
  const overridesRaw = (raw as { overrides?: unknown }).overrides;
  if (!overridesRaw || typeof overridesRaw !== 'object') return { inflightLimits };
  const overrides: NonNullable<GhostCindyPrefs['overrides']> = {};
  for (const [ghostId, capsRaw] of Object.entries(overridesRaw as Record<string, unknown>)) {
    if (!capsRaw || typeof capsRaw !== 'object') continue;
    const pin = (capsRaw as Record<string, unknown>)['text.oneshot'];
    overrides[ghostId] = typeof pin === 'string' && pin.length > 0 ? { 'text.oneshot': pin } : {};
  }
  return { inflightLimits, overrides };
}

function createStore() {
  return createOverrideSettingsFile<GhostCindyPrefs>({
    filePath: () => ownerScopedUserDataPath(GHOST_CINDY_PREFS_FILE),
    defaults: DEFAULTS,
    normalize,
    log,
    label: 'ghost-cindy-prefs',
    preserveUnreadableFile: true,
  });
}

let store = createStore();

export function inspectGhostCindyPrefs(root: string) {
  return inspectSettingsJson(path.join(root, 'ghost-cindy-prefs.json'), raw => {
    validateOptionalSettingsFields(raw, { overrides: isSettingsRecord, inflightLimits: isSettingsRecord });
    if (isSettingsRecord(raw.overrides)) for (const caps of Object.values(raw.overrides)) {
      if (!isSettingsRecord(caps)) throw new Error('invalid capability preferences');
      validateOptionalSettingsFields(caps, { 'text.oneshot': (value: unknown) => typeof value === 'string' && value.length > 0 });
    }
    if (isSettingsRecord(raw.inflightLimits) && Object.values(raw.inflightLimits).some(value => typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)) throw new Error('invalid concurrency preference');
    return normalize(raw);
  });
}

export function readGhostCindyInflightLimit(ghostId: string): number | null {
  store.invalidateIfChanged();
  return store.read().inflightLimits[ghostId] ?? null;
}

export function writeGhostCindyInflightLimit(ghostId: string, limit: number | null): void {
  assertGhostPrefsWritable(GHOST_CINDY_PREFS_FILE);
  if (limit !== null && (!Number.isInteger(limit) || limit < 1)) {
    throw new Error(`inflight limit 必须是正整数或 null,收到:${String(limit)}`);
  }
  store.invalidateIfChanged();
  const inflightLimits = { ...store.read().inflightLimits };
  if (limit === null) delete inflightLimits[ghostId];
  else inflightLimits[ghostId] = limit;
  store.writePatch({ inflightLimits });
  log.info('ghost cindy inflight limit written', { ghostId, limit });
}

export function readLegacyOneshotPins(): Record<string, string | null> | null {
  store.invalidateIfChanged();
  const overrides = store.read().overrides;
  if (!overrides) return null;
  return Object.fromEntries(
    Object.entries(overrides).map(([ghostId, caps]) => [ghostId, caps['text.oneshot'] ?? null]),
  );
}

export function readLegacyOneshotPinsStrict(): Record<string, string | null> | null {
  store.invalidateIfChanged();
  const overrides = store.readStrict().overrides;
  if (!overrides) return null;
  return Object.fromEntries(
    Object.entries(overrides).map(([ghostId, caps]) => [ghostId, caps['text.oneshot'] ?? null]),
  );
}

export function clearLegacyOverrides(): void {
  assertGhostPrefsWritable(GHOST_CINDY_PREFS_FILE);
  store.invalidateIfChanged();
  if (!store.read().overrides) return;
  store.writePatch({ overrides: undefined });
  log.info('legacy ghost cindy overrides removed after migration');
}

export const __testing = {
  normalize,
  resetStore: () => {
    store = createStore();
  },
};
export const getHostPluginCindyStore = () => store;

export const pluginConcurrencyPortableSettings = portableOverrideSettings(() => store, {
  omitKeys: ['overrides'],
});
