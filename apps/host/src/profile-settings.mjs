import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { dataOwnerStorageKey } from '../../desktop/src/main/dataOwnerPath.ts';
import {
  appearanceSnapshot,
  applyAppearancePatch,
  resetAppearanceFields,
  updateAppearanceOverrides,
} from './appearanceSettingsCore.ts';
import { coerceLayout } from '../../desktop/src/shared/layoutTree.ts';
import { appShortcutOverridesOf, normalizeAppShortcutOverrides } from '../../desktop/src/shared/appShortcuts.ts';
import { normalizeVoiceInputDataSnapshot } from '../../desktop/src/shared/voiceInputData.ts';

const FILE_NAMES = {
  appearance: 'appearance-settings.json',
  analytics: 'analytics-settings.json',
  layout: 'layout.v1.json',
  shortcuts: 'app-shortcuts.v1.json',
  sidebar: 'sidebar-settings.json',
  voiceInputData: 'voice-input-data.v1.json',
};

const ANALYTICS_DEFAULTS = {
  privacyConsentAccepted: false,
  analyticsEnabled: true,
  legacyConsentMigrationClosed: false,
};

/**
 * @typedef {{ status: 'ok' | 'missing' | 'invalid', file: string }} SettingSource
 */

function readJsonFile(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf-8');
  } catch (error) {
    const missing = error && typeof error === 'object' && error.code === 'ENOENT';
    return { status: missing ? 'missing' : 'invalid', value: null };
  }
  try {
    return { status: 'ok', value: JSON.parse(raw) };
  } catch {
    return { status: 'invalid', value: null };
  }
}

export function profileSettingPaths(dataDir, ownerId) {
  const ownerRoot = ownerId
    ? path.join(dataDir, 'owners', dataOwnerStorageKey(ownerId))
    : null;
  return {
    appearance: path.join(dataDir, FILE_NAMES.appearance),
    analytics: path.join(dataDir, FILE_NAMES.analytics),
    layout: path.join(dataDir, FILE_NAMES.layout),
    shortcuts: path.join(dataDir, FILE_NAMES.shortcuts),
    sidebar: ownerRoot ? path.join(ownerRoot, FILE_NAMES.sidebar) : null,
    voiceInputData: ownerRoot
      ? path.join(ownerRoot, FILE_NAMES.voiceInputData)
      : path.join(dataDir, FILE_NAMES.voiceInputData),
  };
}

function normalizeAnalytics(raw) {
  const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    privacyConsentAccepted:
      typeof value.privacyConsentAccepted === 'boolean'
        ? value.privacyConsentAccepted
        : ANALYTICS_DEFAULTS.privacyConsentAccepted,
    analyticsEnabled:
      typeof value.analyticsEnabled === 'boolean'
        ? value.analyticsEnabled
        : ANALYTICS_DEFAULTS.analyticsEnabled,
    legacyConsentMigrationClosed: Boolean(value.legacyConsentMigrationClosed),
  };
}

function normalizeSidebar(raw) {
  const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const strings = (input, limit) => {
    if (!Array.isArray(input)) return [];
    const seen = new Set();
    const out = [];
    for (const entry of input) {
      if (typeof entry !== 'string' || entry.length === 0 || seen.has(entry)) continue;
      seen.add(entry);
      out.push(entry);
      if (out.length >= limit) break;
    }
    return out;
  };
  return {
    pinnedOrder: strings(value.pinnedOrder, 10_000),
    hiddenProjectKeys: strings(value.hiddenProjectKeys, 10_000),
    hiddenMainViewGhostIds: strings(value.hiddenMainViewGhostIds, 10_000),
  };
}

/**
 * Read every settings surface the browser client renders, from the Desktop's own
 * files.
 *
 * @param {{dataDir: string, ownerId: string | null, platform?: string}} input
 */
export function readProfileSettings(input) {
  const platform = input.platform ?? process.platform;
  const paths = profileSettingPaths(input.dataDir, input.ownerId);
  const sources = {};

  const appearanceFile = readJsonFile(paths.appearance);
  const layoutFile = readJsonFile(paths.layout);
  const analyticsFile = readJsonFile(paths.analytics);
  const shortcutsFile = readJsonFile(paths.shortcuts);
  const sidebarFile = paths.sidebar ? readJsonFile(paths.sidebar) : { status: 'missing' };
  const voiceFile = readJsonFile(paths.voiceInputData);

  sources.appearance = { status: appearanceFile.status, file: paths.appearance };
  sources.layout = { status: layoutFile.status, file: paths.layout };
  sources.analytics = { status: analyticsFile.status, file: paths.analytics };
  sources.shortcuts = { status: shortcutsFile.status, file: paths.shortcuts };
  sources.sidebar = { status: sidebarFile.status, file: paths.sidebar };
  sources.voiceInput = { status: voiceFile.status, file: paths.voiceInputData };

  const layout = coerceLayout(layoutFile.value).layout;
  const appearance = appearanceSnapshot(input.dataDir, appearanceFile.value);

  return {
    appearance,
    layout,
    analytics: normalizeAnalytics(analyticsFile.value),
    appShortcuts: {
      overrides: normalizeAppShortcutOverrides(appShortcutOverridesOf(shortcutsFile.value), platform),
      platform,
    },
    sidebar: normalizeSidebar(sidebarFile.value),
    voiceInput: normalizeVoiceInputDataSnapshot(voiceFile.value, platform),
    sources,
  };
}

function writeJsonAtomic(file, value) {
  const temporary = `${file}.host-${process.pid}-${randomUUID()}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(value)}\n`, { encoding: 'utf-8', mode: 0o600 });
    fs.renameSync(temporary, file);
  } catch (error) {
    try { fs.rmSync(temporary, { force: true }); } catch {}
    throw error;
  }
}

export async function writeAppearanceSettingsPatch(input, patch, assertWritable = () => {}) {
  const file = profileSettingPaths(input.dataDir, input.ownerId).appearance;
  return applyAppearancePatch(input.dataDir, file, patch, assertWritable, writeJsonAtomic);
}

export async function resetAppearanceSettingsFields(input, rawFields, assertWritable = () => {}) {
  const file = profileSettingPaths(input.dataDir, input.ownerId).appearance;
  return resetAppearanceFields(input.dataDir, file, rawFields, assertWritable, writeJsonAtomic);
}

export async function updateAppearanceSettingsAtomic(input, updater, assertWritable = () => {}, publishLocked) {
  const file = profileSettingPaths(input.dataDir, input.ownerId).appearance;
  return updateAppearanceOverrides(input.dataDir, file, assertWritable, writeJsonAtomic, updater, publishLocked);
}

export function writeLayout(input, layout) {
  const paths = profileSettingPaths(input.dataDir, input.ownerId);
  const coerced = coerceLayout(layout);
  if (coerced.fallback) throw new Error(`invalid layout: ${coerced.reason ?? 'unknown reason'}`);
  writeJsonAtomic(paths.layout, coerced.layout);
  return coerced.layout;
}
