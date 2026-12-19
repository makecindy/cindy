export const WEB_SEARCH_SETTINGS_GET_CHANNEL = 'web-search-settings:get';
export const WEB_SEARCH_SETTINGS_SET_CHANNEL = 'web-search-settings:set';
export const WEB_SEARCH_SETTINGS_RESET_CHANNEL = 'web-search-settings:reset';

export const WEB_SEARCH_ENGINE_IDS = ['bing', 'google', 'duckduckgo', 'baidu', 'custom'] as const;
export type WebSearchEngineId = (typeof WEB_SEARCH_ENGINE_IDS)[number];
export type WebSearchPresetId = Exclude<WebSearchEngineId, 'custom'>;

export const WEB_SEARCH_QUERY_PLACEHOLDER = '%s';
export const WEB_SEARCH_CUSTOM_TEMPLATE_MAX_CHARS = 2048;
export const WEB_SEARCH_URL_MAX_CHARS = 32768;
export const DEFAULT_WEB_SEARCH_ENGINE: WebSearchPresetId = 'bing';

export const WEB_SEARCH_PRESET_TEMPLATES: Readonly<Record<WebSearchPresetId, string>> = {
  bing: 'https://www.bing.com/search?q=%s',
  google: 'https://www.google.com/search?q=%s',
  duckduckgo: 'https://duckduckgo.com/?q=%s',
  baidu: 'https://www.baidu.com/s?wd=%s',
};

export interface WebSearchSettings {
  engine: WebSearchEngineId;
  customUrlTemplate: string;
}

export interface WebSearchSettingsWire extends WebSearchSettings {
  isCustomized: boolean;
  defaultEngine: WebSearchPresetId;
}

export type WebSearchTemplateError =
  | 'empty'
  | 'too-long'
  | 'missing-placeholder'
  | 'invalid-url'
  | 'unsupported-protocol'
  | 'credentials'
  | 'placeholder-in-host';

export type WebSearchTemplateValidation =
  | { ok: true; template: string }
  | { ok: false; error: WebSearchTemplateError };

export function isWebSearchEngineId(value: unknown): value is WebSearchEngineId {
  return typeof value === 'string' && (WEB_SEARCH_ENGINE_IDS as readonly string[]).includes(value);
}

// eslint-disable-next-line no-control-regex
const FORBIDDEN_TEMPLATE_CHARS = /[\s\u0000-\u001f\u007f]/;

const PLACEHOLDER_PROBE = 'cindyqueryprobe';
const REDACTED_VALUE = 'REDACTED';

export function validateWebSearchUrlTemplate(raw: unknown): WebSearchTemplateValidation {
  if (typeof raw !== 'string') return { ok: false, error: 'empty' };
  const template = raw.trim();
  if (!template) return { ok: false, error: 'empty' };
  if (template.length > WEB_SEARCH_CUSTOM_TEMPLATE_MAX_CHARS) return { ok: false, error: 'too-long' };
  if (!template.includes(WEB_SEARCH_QUERY_PLACEHOLDER)) return { ok: false, error: 'missing-placeholder' };
  if (FORBIDDEN_TEMPLATE_CHARS.test(template)) return { ok: false, error: 'invalid-url' };
  let url: URL;
  try {
    url = new URL(template.replaceAll(WEB_SEARCH_QUERY_PLACEHOLDER, PLACEHOLDER_PROBE));
  } catch {
    return { ok: false, error: 'invalid-url' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, error: 'unsupported-protocol' };
  if (url.username || url.password) return { ok: false, error: 'credentials' };
  if (!url.hostname) return { ok: false, error: 'invalid-url' };
  if (url.host.includes(PLACEHOLDER_PROBE)) return { ok: false, error: 'placeholder-in-host' };
  return { ok: true, template };
}

export function resolveWebSearchUrlTemplate(settings: Partial<WebSearchSettings> | null | undefined): string {
  const engine = settings?.engine;
  if (engine === 'custom') {
    const custom = validateWebSearchUrlTemplate(settings?.customUrlTemplate);
    return custom.ok ? custom.template : WEB_SEARCH_PRESET_TEMPLATES[DEFAULT_WEB_SEARCH_ENGINE];
  }
  if (isWebSearchEngineId(engine)) return WEB_SEARCH_PRESET_TEMPLATES[engine];
  return WEB_SEARCH_PRESET_TEMPLATES[DEFAULT_WEB_SEARCH_ENGINE];
}

export function buildWebSearchUrl(template: string, query: string): string {
  const checked = validateWebSearchUrlTemplate(template);
  const safeTemplate = checked.ok ? checked.template : WEB_SEARCH_PRESET_TEMPLATES[DEFAULT_WEB_SEARCH_ENGINE];
  const expand = (text: string) => safeTemplate.replaceAll(WEB_SEARCH_QUERY_PLACEHOLDER, encodeURIComponent(text));
  const full = expand(query);
  if (full.length <= WEB_SEARCH_URL_MAX_CHARS) return full;
  const chars = Array.from(query);
  let low = 0;
  let high = chars.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (expand(chars.slice(0, mid).join('')).length <= WEB_SEARCH_URL_MAX_CHARS) low = mid;
    else high = mid - 1;
  }
  return expand(chars.slice(0, low).join(''));
}

export function redactWebSearchUrlTemplate(template: string): string {
  if (!template) return template;
  let url: URL;
  try {
    url = new URL(template.replaceAll(WEB_SEARCH_QUERY_PLACEHOLDER, PLACEHOLDER_PROBE));
  } catch {
    return '';
  }
  const params = [...url.searchParams].map(([key, value]) =>
    [key, value.includes(PLACEHOLDER_PROBE) ? value : REDACTED_VALUE] as const);
  url.search = '';
  for (const [key, value] of params) url.searchParams.append(key, value);
  if (!url.hash.includes(PLACEHOLDER_PROBE)) url.hash = '';
  return url.toString().replaceAll(PLACEHOLDER_PROBE, WEB_SEARCH_QUERY_PLACEHOLDER);
}
