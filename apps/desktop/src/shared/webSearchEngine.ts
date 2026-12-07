/**
 * webSearchEngine — 选中文字右键「在网页中搜索」使用的搜索引擎。
 *
 * main 持久化选择(<userData>/web-search-settings.json)并在点击菜单时拼 URL;
 * renderer 设置页复用同一份预设与校验,保存前就能提示无效模板。
 *
 * 自定义模板用 `%s` 代表查询词,例如 `https://www.google.com/search?q=%s`。
 * 只接受 http/https 且不带账号密码的地址:`javascript:`、`file:`、自定义协议等
 * 会被 shell.openExternal 交给系统处理,不能由一条设置值打开。
 */

export const WEB_SEARCH_SETTINGS_GET_CHANNEL = 'web-search-settings:get';
export const WEB_SEARCH_SETTINGS_SET_CHANNEL = 'web-search-settings:set';
export const WEB_SEARCH_SETTINGS_RESET_CHANNEL = 'web-search-settings:reset';

export const WEB_SEARCH_ENGINE_IDS = ['bing', 'google', 'duckduckgo', 'baidu', 'custom'] as const;
export type WebSearchEngineId = (typeof WEB_SEARCH_ENGINE_IDS)[number];
export type WebSearchPresetId = Exclude<WebSearchEngineId, 'custom'>;

export const WEB_SEARCH_QUERY_PLACEHOLDER = '%s';
export const WEB_SEARCH_CUSTOM_TEMPLATE_MAX_CHARS = 2048;
export const DEFAULT_WEB_SEARCH_ENGINE: WebSearchPresetId = 'bing';

export const WEB_SEARCH_PRESET_TEMPLATES: Readonly<Record<WebSearchPresetId, string>> = {
  bing: 'https://www.bing.com/search?q=%s',
  google: 'https://www.google.com/search?q=%s',
  duckduckgo: 'https://duckduckgo.com/?q=%s',
  baidu: 'https://www.baidu.com/s?wd=%s',
};

export interface WebSearchSettings {
  engine: WebSearchEngineId;
  /** 只在 engine 为 custom 时生效;切回预设时保留,方便再次切回。 */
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
  | 'credentials';

export type WebSearchTemplateValidation =
  | { ok: true; template: string }
  | { ok: false; error: WebSearchTemplateError };

export function isWebSearchEngineId(value: unknown): value is WebSearchEngineId {
  return typeof value === 'string' && (WEB_SEARCH_ENGINE_IDS as readonly string[]).includes(value);
}

// 控制字符与空白会让同一串在不同解析器里落到不同地址,一律拒绝。
// eslint-disable-next-line no-control-regex
const FORBIDDEN_TEMPLATE_CHARS = /[\s\u0000-\u001f\u007f]/;

/** 校验自定义模板;通过时返回去掉首尾空白后的模板。 */
export function validateWebSearchUrlTemplate(raw: unknown): WebSearchTemplateValidation {
  if (typeof raw !== 'string') return { ok: false, error: 'empty' };
  const template = raw.trim();
  if (!template) return { ok: false, error: 'empty' };
  if (template.length > WEB_SEARCH_CUSTOM_TEMPLATE_MAX_CHARS) return { ok: false, error: 'too-long' };
  if (!template.includes(WEB_SEARCH_QUERY_PLACEHOLDER)) return { ok: false, error: 'missing-placeholder' };
  if (FORBIDDEN_TEMPLATE_CHARS.test(template)) return { ok: false, error: 'invalid-url' };
  let url: URL;
  try {
    url = new URL(template.replaceAll(WEB_SEARCH_QUERY_PLACEHOLDER, 'cindy'));
  } catch {
    return { ok: false, error: 'invalid-url' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, error: 'unsupported-protocol' };
  if (url.username || url.password) return { ok: false, error: 'credentials' };
  if (!url.hostname) return { ok: false, error: 'invalid-url' };
  return { ok: true, template };
}

/** 设置里实际生效的模板;自定义模板失效(手改文件等)时回到默认引擎。 */
export function resolveWebSearchUrlTemplate(settings: Partial<WebSearchSettings> | null | undefined): string {
  const engine = settings?.engine;
  if (engine === 'custom') {
    const custom = validateWebSearchUrlTemplate(settings?.customUrlTemplate);
    return custom.ok ? custom.template : WEB_SEARCH_PRESET_TEMPLATES[DEFAULT_WEB_SEARCH_ENGINE];
  }
  if (isWebSearchEngineId(engine)) return WEB_SEARCH_PRESET_TEMPLATES[engine];
  return WEB_SEARCH_PRESET_TEMPLATES[DEFAULT_WEB_SEARCH_ENGINE];
}

/**
 * 把查询词编码后填入模板。模板在这里再校验一次,打开前的最后一道:
 * 任何不合格的模板都退回默认引擎,不会把非 http(s) 地址交给系统。
 */
export function buildWebSearchUrl(template: string, query: string): string {
  const checked = validateWebSearchUrlTemplate(template);
  const safeTemplate = checked.ok ? checked.template : WEB_SEARCH_PRESET_TEMPLATES[DEFAULT_WEB_SEARCH_ENGINE];
  return safeTemplate.replaceAll(WEB_SEARCH_QUERY_PLACEHOLDER, encodeURIComponent(query));
}
