/**
 * web-search-settings-store —— 选中文字右键「在网页中搜索」的默认搜索引擎。
 *
 * File: <userData>/web-search-settings.json(只存与默认不同的字段)
 *   { "engine": "custom", "customUrlTemplate": "https://example.com/search?q=%s" }
 *
 * 默认 Bing,与引入本设置前的行为一致。这份文件是唯一事实来源:右键菜单在每次
 * 点击时读取,设置页(web-search-settings-ipc)和 Agent 设置入口(app-settings)
 * 都经这里校验后再落盘。本模块不依赖 electron,Node Host 也可以加载。
 */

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
  // A custom template can carry a private search host or a token in its query; keep it out of logs.
  logLoadedValue: false,
  logReadErrorDetails: false,
});

export class WebSearchSettingsError extends Error {
  constructor(readonly code: 'INVALID_ENGINE' | `INVALID_TEMPLATE:${WebSearchTemplateError}`) {
    super(code);
    this.name = 'WebSearchSettingsError';
  }
}

/**
 * Validate a patch against the current value. Choosing `custom` needs a valid template, either in
 * the patch or already saved; a template is only stored once it passes validation, so a rejected
 * patch leaves the previous choice untouched.
 */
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

/** The template the context menu opens; an invalid saved custom template falls back to the default. */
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
    // The template can contain a private search host; log only the engine choice.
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
