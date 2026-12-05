export const PLUGIN_ENGINE_AGENT_KIND = 'acp' as const;
export const PLUGIN_ENGINE_PROVIDER_PREFIX = 'acp-plugin:';

/** `acp-plugin:<插件>:<引擎>` 才是插件引擎标识。 */
export function isPluginEngineProviderId(providerId: unknown): providerId is string {
  if (typeof providerId !== 'string' || !providerId.startsWith(PLUGIN_ENGINE_PROVIDER_PREFIX)) return false;
  const key = providerId.slice(PLUGIN_ENGINE_PROVIDER_PREFIX.length);
  const separator = key.lastIndexOf(':');
  return separator > 0 && separator < key.length - 1;
}

/** sessions.agent_kind 是否为插件引擎任务(RemoteSession.agentKind 的类型只列内置值，运行时可能是 'acp')。 */
export function isPluginEngineSessionKind(agentKind: unknown): boolean {
  return agentKind === PLUGIN_ENGINE_AGENT_KIND;
}
