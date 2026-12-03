/**
 * branding — 产品品牌展示名的单一事实源（single source of truth）。
 *
 * 目标：把散落在 UI 文案、窗口标题、LLM 可见描述里的品牌名收敛到一处，
 * 未来改名只改这里（i18n 文案经 defaultVariables 注入 {{appName}} 同步生效）。
 *
 * 边界（改名时也【不要】跟随本常量变化的标识符，改了会造成数据迁移事故）：
 * 磁盘 / 协议 / 系统注册层标识符统一由 brandIdentity.ts 管理（2026-07 身份翻转时
 * 一次性切换并各自钉死），包括深链协议、userData 目录名、productName、deviceId
 * 前缀、AppUserModelId、bundle id，以及浏览器自动化的受管 profile 目录名
 * （mcp-integrations/browser.ts 的 MANAGED_PROFILE，翻转时定格 'Cindy'）。
 * 这些标识符之后同样不跟随本常量变化——与展示名解耦正是本模块存在的意义。
 *
 * 稳定标识符边界由本模块常量和相关测试维护，不随展示名迁移。
 */

/** 产品对用户 / LLM 展示的品牌名（唯一规范写法，不要再派生其它变体）。 */
export const BRAND_NAME = 'Cindy';

/** Monochrome silhouette of the Antigravity plugin icon (source blob 99877890). */
export const ANTIGRAVITY_MARK_PATH = 'M12 3.2c2.8 0 4 3.1 5 6.1 1.4 4.2 2.5 7.6 5.4 10.4h-1.5c-2.9 0-4.6-3.1-6.2-5.8-.9-1.4-1.7-2.1-2.7-2.1s-1.8.7-2.7 2.1c-1.6 2.7-3.3 5.8-6.2 5.8H1.6C4.5 16.9 5.6 13.5 7 9.3c1-3 2.2-6.1 5-6.1Z';

/** The MCP clientInfo name agy reports; Cindy's MCP servers shorten their catalogs for it. */
export const ANTIGRAVITY_MCP_CLIENT_NAME = 'antigravity-client';

export function isAntigravityPluginId(id: string | null | undefined): boolean {
  return /^(?:_root__|_ns__[a-z0-9-]+__)?(?:agy|agy-acp|agy-plugin|cindy-antigravity-acp|cindy-antigravity-plugin|antigravity)$/i.test(id ?? '');
}

/** Default model-provider display name for the official Antigravity plugin engine. */
export const GOOGLE_GEMINI_PROVIDER_NAME = 'Google Gemini';

/** Execution-harness display name for the official Antigravity plugin engine. */
export const ANTIGRAVITY_HARNESS_NAME = 'Antigravity';

/** Monochrome Google Gemini four-point star (matches PROVIDER_LOGO_PATHS.google) — used for Provider surfaces. */
export const GOOGLE_GEMINI_MARK_PATH =
  'M11.04 19.32Q12 21.51 12 24q0-2.49.93-4.68.96-2.19 2.58-3.81t3.81-2.55Q21.51 12 24 12q-2.49 0-4.68-.93a12.3 12.3 0 01-3.81-2.58 12.3 12.3 0 01-2.58-3.81Q12 2.49 12 0q0 2.49-.96 4.68-.93 2.19-2.55 3.81a12.3 12.3 0 01-3.81 2.58Q2.49 12 0 12q2.49 0 4.68.96 2.19.93 3.81 2.55t2.55 3.81';

export function isAntigravityPluginName(name: string | null | undefined): boolean {
  return /^antigravity$/i.test(name?.trim() ?? '');
}

/** Accept local and remote quota source IDs, scoped plugin instances, extracted providers and pooled accounts. */
export function isAntigravityProviderId(id: string | null | undefined, legacyName?: string): boolean {
  const match = /(?:^|:)acp-plugin:([^:]+):([^:~]+)(?:~[^:]+)?(?::account:[^:]+)?$/i.exec(id ?? '');
  return !!match && (isAntigravityPluginName(legacyName) ||
    (isAntigravityPluginId(match[1]) && /^(?:agy|antigravity)$/i.test(match[2] ?? '')));
}

export function isAntigravityEngine({ ghostId, providerId, name }: {
  ghostId?: string | null;
  providerId: string;
  name: string;
}): boolean {
  return isAntigravityPluginId(ghostId) || isAntigravityProviderId(providerId, name);
}

/**
 * Normalize legacy Antigravity default provider names (including extracted providers like
 * "Antigravity · user@gmail.com" or "Antigravity 2") to "Google Gemini", preserving any custom name.
 */
export function normalizeAntigravityProviderName(name: string): string {
  const trimmed = name.trim();
  if (/^antigravity$/i.test(trimmed)) return GOOGLE_GEMINI_PROVIDER_NAME;
  const suffixMatch = /^antigravity(\s*(?:·.*|\d+))$/i.exec(trimmed);
  if (suffixMatch) return `${GOOGLE_GEMINI_PROVIDER_NAME}${suffixMatch[1]}`;
  return name;
}

/** Default provider display name for a plugin engine (separates provider brand from execution harness). */
export function pluginEngineDefaultProviderName(engine: {
  ghostId?: string | null;
  providerId: string;
  name: string;
}): string {
  return isAntigravityEngine(engine) ? GOOGLE_GEMINI_PROVIDER_NAME : engine.name;
}

/** Execution-harness display name for a plugin engine (always "Antigravity" for the Antigravity harness). */
export function pluginEngineHarnessName(engine: {
  ghostId?: string | null;
  providerId: string;
  name: string;
}): string {
  return isAntigravityEngine(engine) ? ANTIGRAVITY_HARNESS_NAME : engine.name;
}

export const ANTIGRAVITY_MARK_DATA_URL = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="${ANTIGRAVITY_MARK_PATH}"/></svg>`,
);

export const GOOGLE_GEMINI_MARK_DATA_URL = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="${GOOGLE_GEMINI_MARK_PATH}"/></svg>`,
);

/** Icon data URL for Provider / Model-source surfaces (Google Gemini star for Antigravity). */
export function pluginEngineProviderIconDataUrl(engine: {
  ghostId?: string | null;
  providerId: string;
  name: string;
  iconDataUrl?: string;
}): string | undefined {
  return isAntigravityEngine(engine) ? GOOGLE_GEMINI_MARK_DATA_URL : engine.iconDataUrl;
}

/** Icon data URL for Harness / Task-engine surfaces (Antigravity mark for Antigravity). */
export function pluginEngineHarnessIconDataUrl(engine: {
  ghostId?: string | null;
  providerId: string;
  name: string;
  iconDataUrl?: string;
}): string | undefined {
  return isAntigravityEngine(engine) ? ANTIGRAVITY_MARK_DATA_URL : engine.iconDataUrl;
}
