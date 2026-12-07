export const PLUGIN_ENGINE_AGENT_KIND = 'acp' as const;
export const PLUGIN_ENGINE_PROVIDER_PREFIX = 'acp-plugin:';

// eslint-disable-next-line no-control-regex
const HOST_PROVIDER_ID_RE = /^[^\s\u0000-\u001f\u007f@]{1,128}$/;

/** `(<ghostId>:<harnessId>, <hostProviderId>)` → `acp-plugin:<ghostId>:<harnessId>@<hostProviderId>`. */
export function pluginEngineHostRoutedProviderId(key: string, hostProviderId: string): string {
  return `${PLUGIN_ENGINE_PROVIDER_PREFIX}${key}@${hostProviderId}`;
}

/** `acp-plugin:<ghostId>:<harnessId>` (or `…@<hostProviderId>`) → `<ghostId>:<harnessId>`, else null. */
export function pluginEngineKeyFromProviderId(providerId: string | null | undefined): string | null {
  if (!providerId || !providerId.startsWith(PLUGIN_ENGINE_PROVIDER_PREFIX)) return null;
  const raw = providerId.slice(PLUGIN_ENGINE_PROVIDER_PREFIX.length);
  const at = raw.indexOf('@');
  if (at >= 0) {
    const base = raw.slice(0, at);
    const hostProvider = raw.slice(at + 1);
    if (!HOST_PROVIDER_ID_RE.test(hostProvider)) return null;
    const separator = base.lastIndexOf(':');
    if (separator <= 0 || separator >= base.length - 1) return null;
    const harness = base.slice(separator + 1);
    return harness.includes('~') ? null : base;
  }
  const separator = raw.lastIndexOf(':');
  if (separator <= 0 || separator >= raw.length - 1) return null;
  return raw;
}

/** `acp-plugin:<ghostId>:<harnessId>@<hostProviderId>` → `<hostProviderId>`, else null. */
export function pluginEngineHostProviderIdFromProviderId(providerId: string | null | undefined): string | null {
  if (!providerId || !providerId.startsWith(PLUGIN_ENGINE_PROVIDER_PREFIX)) return null;
  const raw = providerId.slice(PLUGIN_ENGINE_PROVIDER_PREFIX.length);
  const at = raw.indexOf('@');
  if (at <= 0) return null;
  const base = raw.slice(0, at);
  const hostProvider = raw.slice(at + 1);
  if (!HOST_PROVIDER_ID_RE.test(hostProvider)) return null;
  const separator = base.lastIndexOf(':');
  if (separator <= 0 || separator >= base.length - 1) return null;
  const harness = base.slice(separator + 1);
  return harness.includes('~') ? null : hostProvider;
}

/** `acp-plugin:<插件>:<引擎>` (含 `@<hostProviderId>`) 才是插件引擎标识。 */
export function isPluginEngineProviderId(providerId: unknown): providerId is string {
  return typeof providerId === 'string' && pluginEngineKeyFromProviderId(providerId) !== null;
}

/** sessions.agent_kind 是否为插件引擎任务(RemoteSession.agentKind 的类型只列内置值，运行时可能是 'acp')。 */
export function isPluginEngineSessionKind(agentKind: unknown): boolean {
  return agentKind === PLUGIN_ENGINE_AGENT_KIND;
}

export const MOBILE_SOURCE_ROUTE_PROVIDER_PREFIX = 'sroute:';

export function isMobileSourceRouteProviderId(providerId: string | null | undefined): boolean {
  return !!providerId && providerId.startsWith(MOBILE_SOURCE_ROUTE_PROVIDER_PREFIX);
}
