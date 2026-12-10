import path from 'node:path';

import { getUserDataDir } from './userDataPath.js';
import { desktopMakerLogger } from './maker-host/logger-adapter.js';
import {
  createOverrideSettingsFile,
  type OverrideSettingsState,
} from './maker-host/override-settings-file.js';
import {
  DEFAULT_WEB_SEARCH_ENGINE,
  isWebSearchEngineId,
  resolveWebSearchUrlTemplate,
  validateWebSearchUrlTemplate,
  WEB_SEARCH_CUSTOM_TEMPLATE_MAX_CHARS,
  type WebSearchSettings,
  type WebSearchSettingsWire,
  type WebSearchTemplateError,
} from '../shared/webSearchEngine.js';

const log = desktopMakerLogger.child('web-search-settings');

const DEFAULTS: WebSearchSettings = {
  engine: DEFAULT_WEB_SEARCH_ENGINE,
  customUrlTemplate: '',
};

function settingsFilePath(): string {
  return path.join(getUserDataDir(), 'web-search-settings.json');
}

function normalize(raw: unknown): WebSearchSettings {
  if (!raw || typeof raw !== 'object') return { ...DEFAULTS };
  const r = raw as Record<string, unknown>;
  return {
    engine: isWebSearchEngineId(r.engine) ? r.engine : DEFAULTS.engine,
    customUrlTemplate:
      typeof r.customUrlTemplate === 'string' && r.customUrlTemplate.length <= WEB_SEARCH_CUSTOM_TEMPLATE_MAX_CHARS
        ? r.customUrlTemplate
        : DEFAULTS.customUrlTemplate,
  };
}

const store = createOverrideSettingsFile<WebSearchSettings>({
  filePath: settingsFilePath,
  defaults: DEFAULTS,
  normalize,
  log,
  label: 'web search',
  logLoadedValue: false,
  logReadErrorDetails: false,
});

export class WebSearchSettingsError extends Error {
  constructor(readonly code: 'INVALID_ENGINE' | `INVALID_TEMPLATE:${WebSearchTemplateError}`) {
    super(code);
    this.name = 'WebSearchSettingsError';
  }
}

export function planWebSearchSettingsPatch(
  current: WebSearchSettings,
  patch: { engine?: unknown; customUrlTemplate?: unknown },
): Partial<WebSearchSettings> {
  const next: Partial<WebSearchSettings> = {};
  if (patch.engine !== undefined) {
    if (!isWebSearchEngineId(patch.engine)) throw new WebSearchSettingsError('INVALID_ENGINE');
    next.engine = patch.engine;
  }
  if (patch.customUrlTemplate !== undefined) {
    const checked = validateWebSearchUrlTemplate(patch.customUrlTemplate);
    if (!checked.ok) throw new WebSearchSettingsError(`INVALID_TEMPLATE:${checked.error}`);
    next.customUrlTemplate = checked.template;
  }
  if (next.engine === 'custom') {
    const checked = validateWebSearchUrlTemplate(next.customUrlTemplate ?? current.customUrlTemplate);
    if (!checked.ok) throw new WebSearchSettingsError(`INVALID_TEMPLATE:${checked.error}`);
  }
  return next;
}

export function readWebSearchSettingsState(): OverrideSettingsState<WebSearchSettings> {
  store.invalidateIfChanged();
  return store.readState();
}

export function readWebSearchUrlTemplate(): string {
  store.invalidateIfChanged();
  return resolveWebSearchUrlTemplate(store.read());
}

export function writeWebSearchSettings(
  patch: { engine?: unknown; customUrlTemplate?: unknown },
): OverrideSettingsState<WebSearchSettings> {
  store.invalidateIfChanged();
  const next = planWebSearchSettingsPatch(store.read(), patch);
  if (Object.keys(next).length > 0) {
    store.writePatch(next);
    log.info('web search setting written', { engine: next.engine ?? store.read().engine });
  }
  return readWebSearchSettingsState();
}

export function resetWebSearchSettings(): OverrideSettingsState<WebSearchSettings> {
  store.reset();
  return readWebSearchSettingsState();
}

export function toWebSearchSettingsWire(state: OverrideSettingsState<WebSearchSettings>): WebSearchSettingsWire {
  return {
    engine: state.value.engine,
    customUrlTemplate: state.value.customUrlTemplate,
    isCustomized: state.isCustomized,
    defaultEngine: DEFAULT_WEB_SEARCH_ENGINE,
  };
}

export const __testing = { normalize };
