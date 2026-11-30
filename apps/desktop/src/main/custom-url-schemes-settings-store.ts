/**
 * custom-url-schemes-settings-store — user-managed allowlist of third-party
 * custom URL schemes (e.g. `eudic`, `obsidian`, `anki`, `pab`).
 *
 * File: <userData>/custom-url-schemes-settings.json
 *
 * Defaults:
 *  - allowedSchemes: []
 *
 * Dangerous and internal schemes are always rejected by
 * `@cindy/maker-shared/custom-url-scheme` on both read and write.
 */

import { app } from 'electron';
import path from 'node:path';
import {
  normalizeCustomUrlSchemeAllowlist,
  validateCustomUrlSchemeInput,
} from '@cindy/maker-shared/custom-url-scheme';

import { desktopMakerLogger } from './maker-host/logger-adapter.js';
import {
  createOverrideSettingsFile,
  portableOverrideSettings,
  type OverrideSettingsState,
} from './maker-host/override-settings-file.js';

const log = desktopMakerLogger.child('custom-url-schemes-settings-store');

export interface CustomUrlSchemesSettings {
  allowedSchemes: string[];
}

export interface AddCustomUrlSchemeResult {
  ok: boolean;
  scheme?: string;
  allowedSchemes: string[];
  reason?: 'invalid' | 'blocked';
}

const DEFAULTS: CustomUrlSchemesSettings = {
  allowedSchemes: [],
};

function settingsFilePath(): string {
  return path.join(app.getPath('userData'), 'custom-url-schemes-settings.json');
}

function normalize(raw: unknown): CustomUrlSchemesSettings {
  if (!raw || typeof raw !== 'object') return { allowedSchemes: [] };
  const r = raw as Record<string, unknown>;
  return {
    allowedSchemes: normalizeCustomUrlSchemeAllowlist(r.allowedSchemes),
  };
}

const store = createOverrideSettingsFile<CustomUrlSchemesSettings>({
  filePath: settingsFilePath,
  defaults: DEFAULTS,
  normalize,
  log,
  label: 'custom-url-schemes',
});

export function readCustomUrlSchemesSettings(): CustomUrlSchemesSettings {
  return store.read();
}

export function readCustomUrlSchemesSettingsState(): OverrideSettingsState<CustomUrlSchemesSettings> {
  return store.readState();
}

export function isCustomUrlSchemeAllowed(scheme: string): boolean {
  const validated = validateCustomUrlSchemeInput(scheme);
  if (!validated.ok) return false;
  return store.read().allowedSchemes.includes(validated.scheme);
}

export function addAllowedCustomUrlScheme(input: string): AddCustomUrlSchemeResult {
  const validated = validateCustomUrlSchemeInput(input);
  const current = store.read().allowedSchemes;
  if (!validated.ok) {
    return { ok: false, allowedSchemes: current, reason: validated.reason };
  }
  const next = normalizeCustomUrlSchemeAllowlist([...current, validated.scheme]);
  store.writePatch({ allowedSchemes: next });
  log.info('custom URL scheme allowlisted', { scheme: validated.scheme });
  return { ok: true, scheme: validated.scheme, allowedSchemes: next };
}

export function removeAllowedCustomUrlScheme(input: string): CustomUrlSchemesSettings {
  const normalizedTarget = input.trim().replace(/:\/\/$/, '').replace(/:$/, '').toLowerCase();
  const current = store.read().allowedSchemes;
  const next = current.filter((scheme) => scheme !== normalizedTarget);
  store.writePatch({ allowedSchemes: next });
  log.info('custom URL scheme removed', { scheme: normalizedTarget });
  return { allowedSchemes: next };
}

export function resetCustomUrlSchemesSettings(): CustomUrlSchemesSettings {
  return store.reset();
}

export const __testing = { normalize };

export const customUrlSchemesPortableSettings = portableOverrideSettings(store);
