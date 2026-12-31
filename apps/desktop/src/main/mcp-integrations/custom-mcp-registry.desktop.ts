import { desktopMcpOAuth } from './mcpOAuth.desktop.js';
import { listCustomMcpServers } from '../maker-host/custom-mcp-store.desktop.js';
import { readCustomMcpToken, releaseCommittedCustomMcpTokenOverrides } from '../secrets/providerSecretStore.js';
import { createAppServerProxy } from '../mcp-apps/serverProxy.desktop.js';
import { registerAppServer, resetAppServers, clearAppServerConfigs } from '../mcp-apps/runtime.js';
import { createCustomMcpRegistry } from './custom-mcp-registry.js';
export const { registerCustomMcpArrays, resetCustomMcpRegistry, getBuiltinMcpServerNames, listRegistrableCustomMcpServers, refreshCustomMcpProviders, ensureCustomMcpProvidersReady, __resetCustomMcpRegistryForTest } = createCustomMcpRegistry({
  oauth: desktopMcpOAuth,
  listCustomMcpServers: (...args) => listCustomMcpServers(...args),
  readCustomMcpToken: (...args) => readCustomMcpToken(...args),
  onProvidersRefreshed: releaseCommittedCustomMcpTokenOverrides,
  createAppServerProxy: (...args) => createAppServerProxy(...args),
  registerAppServer: (...args) => registerAppServer(...args),
  resetAppServers: (...args) => resetAppServers(...args),
  clearAppServerConfigs: (...args) => clearAppServerConfigs(...args),
});
