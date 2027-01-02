import { desktopMcpOAuth } from './mcpOAuth.desktop.js';
import { listCustomMcpServers } from '../maker-host/custom-mcp-store.desktop.js';
import { readCustomMcpToken, readCustomMcpTokenCommitted, releaseCommittedCustomMcpTokenOverrides, resolvePendingCustomMcpTokens } from '../secrets/providerSecretStore.js';
import { createAppServerProxy } from '../mcp-apps/serverProxy.desktop.js';
import { registerAppServer, resetAppServers, clearAppServerConfigs } from '../mcp-apps/runtime.js';
import { createCustomMcpRegistry } from './custom-mcp-registry.js';
export const { registerCustomMcpArrays, resetCustomMcpRegistry, getBuiltinMcpServerNames, listRegistrableCustomMcpServers, refreshCustomMcpProviders, ensureCustomMcpProvidersReady, __resetCustomMcpRegistryForTest } = createCustomMcpRegistry({
  oauth: config => desktopMcpOAuth(config, readCustomMcpTokenCommitted),
  listCustomMcpServers: (...args) => listCustomMcpServers(...args),
  readCustomMcpToken: (...args) => readCustomMcpToken(...args),
  resolvePendingMcpTokens: configs => resolvePendingCustomMcpTokens(configs),
  onProvidersRefreshed: releaseCommittedCustomMcpTokenOverrides,
  createAppServerProxy: (...args) => createAppServerProxy(...args),
  registerAppServer: (...args) => registerAppServer(...args),
  resetAppServers: (...args) => resetAppServers(...args),
  clearAppServerConfigs: (...args) => clearAppServerConfigs(...args),
});
