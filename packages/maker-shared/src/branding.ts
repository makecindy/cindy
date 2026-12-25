export const BRAND_NAME = 'Cindy';

export const ANTIGRAVITY_MARK_PATH = 'M12 3.2c2.8 0 4 3.1 5 6.1 1.4 4.2 2.5 7.6 5.4 10.4h-1.5c-2.9 0-4.6-3.1-6.2-5.8-.9-1.4-1.7-2.1-2.7-2.1s-1.8.7-2.7 2.1c-1.6 2.7-3.3 5.8-6.2 5.8H1.6C4.5 16.9 5.6 13.5 7 9.3c1-3 2.2-6.1 5-6.1Z';

export const ANTIGRAVITY_MCP_CLIENT_NAME = 'antigravity-client';

export function isAntigravityPluginId(id: string | null | undefined): boolean {
  return /^(?:_root__|_ns__[a-z0-9-]+__)?(?:agy|agy-acp|agy-plugin|cindy-antigravity-acp|cindy-antigravity-plugin|antigravity)$/i.test(id ?? '');
}

export const GOOGLE_GEMINI_PROVIDER_NAME = 'Google Gemini';

export const ANTIGRAVITY_HARNESS_NAME = 'Antigravity';

export const GOOGLE_GEMINI_MARK_PATH =
  'M11.04 19.32Q12 21.51 12 24q0-2.49.93-4.68.96-2.19 2.58-3.81t3.81-2.55Q21.51 12 24 12q-2.49 0-4.68-.93a12.3 12.3 0 01-3.81-2.58 12.3 12.3 0 01-2.58-3.81Q12 2.49 12 0q0 2.49-.96 4.68-.93 2.19-2.55 3.81a12.3 12.3 0 01-3.81 2.58Q2.49 12 0 12q2.49 0 4.68.96 2.19.93 3.81 2.55t2.55 3.81';

export function isAntigravityPluginName(name: string | null | undefined): boolean {
  return /^antigravity$/i.test(name?.trim() ?? '');
}

export function isAntigravityProviderId(id: string | null | undefined, legacyName?: string): boolean {
  const match = /(?:^|:)acp-plugin:([^:]+):([^:~]+)(?:~[^:]+)?(?::account:[^:]+)?$/i.exec(id ?? '');
  return !!match && (isAntigravityPluginName(legacyName) ||
    (isAntigravityPluginId(match[1]) && /^(?:agy|antigravity)$/i.test(match[2] ?? '')));
}

interface PluginEngineBrandIdentity {
  ghostId?: string | null;
  providerId: string;
  name: string;
  harnessBrand?: unknown;
}

export function isAntigravityEngine({ ghostId, providerId, name, harnessBrand }: PluginEngineBrandIdentity): boolean {
  return harnessBrand === 'antigravity' || isAntigravityPluginId(ghostId) || isAntigravityProviderId(providerId, name);
}

export function normalizeAntigravityProviderName(name: string): string {
  const trimmed = name.trim();
  if (/^antigravity$/i.test(trimmed)) return GOOGLE_GEMINI_PROVIDER_NAME;
  const suffixMatch = /^antigravity(\s*(?:·.*|\d+))$/i.exec(trimmed);
  if (suffixMatch) return `${GOOGLE_GEMINI_PROVIDER_NAME}${suffixMatch[1]}`;
  return name;
}

export function pluginEngineDefaultProviderName(engine: PluginEngineBrandIdentity): string {
  return isAntigravityEngine(engine) ? GOOGLE_GEMINI_PROVIDER_NAME : engine.name;
}

export function pluginEngineHarnessName(engine: PluginEngineBrandIdentity): string {
  return isAntigravityEngine(engine) ? ANTIGRAVITY_HARNESS_NAME : engine.name;
}

export const ANTIGRAVITY_MARK_DATA_URL = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="${ANTIGRAVITY_MARK_PATH}"/></svg>`,
);

export const GOOGLE_GEMINI_MARK_DATA_URL = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="${GOOGLE_GEMINI_MARK_PATH}"/></svg>`,
);

export function pluginEngineProviderIconDataUrl(engine: PluginEngineBrandIdentity & { iconDataUrl?: string }): string | undefined {
  return isAntigravityEngine(engine) ? GOOGLE_GEMINI_MARK_DATA_URL : engine.iconDataUrl;
}

export function pluginEngineHarnessIconDataUrl(engine: PluginEngineBrandIdentity & { iconDataUrl?: string }): string | undefined {
  return isAntigravityEngine(engine) ? ANTIGRAVITY_MARK_DATA_URL : engine.iconDataUrl;
}
