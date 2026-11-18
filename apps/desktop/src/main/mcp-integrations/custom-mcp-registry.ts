import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { createLogger } from '../logger.js';
import type { McpProvider } from '@cindy/maker-core';

import {
  isUnsafeMcpServerId,
  validateCustomMcpConfig,
} from '../maker-host/custom-mcp-store.js';
import { CustomMcpProvider } from './custom-mcp-provider.js';

export function createCustomMcpRegistry(ports: {
  listCustomMcpServers: ReturnType<typeof import('../maker-host/custom-mcp-store.js').createCustomMcpStore>['listCustomMcpServers'];
  readCustomMcpServers: ReturnType<typeof import('../maker-host/custom-mcp-store.js').createCustomMcpStore>['readCustomMcpServers'];
  readCustomMcpToken(id: string): string | null;
  createAppServerProxy: ReturnType<typeof import('../mcp-apps/serverProxy.js').createAppServerProxyFactory>;
} & Pick<ReturnType<typeof import('../mcp-apps/runtimeCore.js').createMcpAppsRuntime>, 'registerAppServer' | 'resetAppServers' | 'clearAppServerConfigs' | 'reconcileStdioAppServers'>) {
const { listCustomMcpServers, readCustomMcpServers, readCustomMcpToken, createAppServerProxy, registerAppServer, resetAppServers, clearAppServerConfigs, reconcileStdioAppServers } = ports;
const log = createLogger('custom-mcp-registry');

const registeredArrays: McpProvider[][] = [];
let registryEpoch = 0;
let refreshRevision = 0;
let readyOwner: ReturnType<typeof getCurrentDbClientSnapshot> = null;
let pendingRefresh: Promise<void> | null = null;

function registerCustomMcpArrays(...arrays: McpProvider[][]): void {
  for (const arr of arrays) {
    if (!registeredArrays.includes(arr)) {
      registeredArrays.push(arr);
      readyOwner = null;
    }
  }
}

function resetCustomMcpRegistry(): Promise<void> {
  registryEpoch += 1;
  readyOwner = null;
  pendingRefresh = null;
  registeredArrays.length = 0;
  return resetAppServers();
}

function getBuiltinMcpServerNames(): string[] {
  const names = new Set<string>();
  for (const arr of registeredArrays) {
    for (const provider of arr) {
      if (provider instanceof CustomMcpProvider) continue;
      names.add(provider.name);
    }
  }
  return [...names];
}

async function listRegistrableCustomMcpServers() {
  const configs = await listCustomMcpServers();
  const reservedIds = getBuiltinMcpServerNames();
  return configs.filter(config => validateCustomMcpConfig(config, reservedIds).ok);
}

const __resetCustomMcpRegistryForTest = resetCustomMcpRegistry;

function refreshCustomMcpProviders(): Promise<void> {
  const pending = refreshProviders(++refreshRevision, registryEpoch).finally(() => {
    if (pendingRefresh === pending) pendingRefresh = null;
  });
  pendingRefresh = pending;
  return pending;
}

async function ensureCustomMcpProvidersReady(): Promise<void> {
  const owner = getCurrentDbClientSnapshot();
  const epoch = registryEpoch;
  if (!owner) throw new Error('Custom MCP database is not ready');
  if (pendingRefresh || readyOwner !== owner) {
    do {
      await (pendingRefresh ?? refreshCustomMcpProviders());
      if (getCurrentDbClientSnapshot() !== owner || registryEpoch !== epoch) {
        throw new Error('Custom MCP owner changed during startup');
      }
    } while (pendingRefresh);
  }
  if (readyOwner !== owner) throw new Error('Custom MCP configuration could not be loaded');
}

async function refreshProviders(revision: number, epoch: number): Promise<void> {
  const owner = getCurrentDbClientSnapshot();
  if (!owner) return;
  let providers: CustomMcpProvider[] = [];
  const skippedNames = new Set<string>();
  try {
    const { servers: configs, unreadableServers } = await readCustomMcpServers();
    if (getCurrentDbClientSnapshot() !== owner || registryEpoch !== epoch || refreshRevision !== revision) return;
    for (const { id } of unreadableServers) skippedNames.add(id);
    if (unreadableServers.length) log.warn('unreadable MCP configurations removed from runtime', { count: unreadableServers.length });
    const reservedIds = getBuiltinMcpServerNames();
    providers = configs.flatMap((config) => {
      const validation = validateCustomMcpConfig(config, reservedIds);
      if (!validation.ok) {
        const serverName = typeof config.id === 'string' ? config.id : '<invalid>';
        if (!skippedNames.has(serverName)) {
          log.warn('skipping invalid persisted custom MCP config; edit and save it again', {
            serverName,
            reason: validation.message,
          });
        }
        skippedNames.add(serverName);
        return [];
      }
      try {
        return [new CustomMcpProvider(config, readCustomMcpToken, createAppServerProxy)];
      } catch {
        skippedNames.add(config.id);
        log.warn('skipping custom MCP whose credential could not be read', { serverName: config.id });
        return [];
      }
    });
  } catch (err) {
    log.warn('list custom mcp servers failed; leaving providers unchanged', {
      error: err instanceof Error ? err.message : String(err),
    });
    return;
  }
  clearAppServerConfigs();
  for (const provider of providers) registerAppServer(provider.name, () => provider.appServerConfig());
  for (const arr of registeredArrays) {
    for (let i = arr.length - 1; i >= 0; i--) {
      if (arr[i] instanceof CustomMcpProvider) arr.splice(i, 1);
    }
    const builtinNames = new Set(arr.map((p) => p.name));
    for (const provider of providers) {
      if (isUnsafeMcpServerId(provider.name)) {
        if (!skippedNames.has(provider.name)) {
          log.warn('skipping custom MCP whose id is unsafe as an object key; delete and recreate it', {
            serverName: provider.name,
          });
        }
        skippedNames.add(provider.name);
        continue;
      }
      if (builtinNames.has(provider.name)) {
        if (!skippedNames.has(provider.name)) {
          log.warn('skipping custom MCP that collides with a builtin server name', {
            serverName: provider.name,
          });
        }
        skippedNames.add(provider.name);
        continue;
      }
      arr.push(provider);
    }
  }
  readyOwner = owner;
  await reconcileStdioAppServers();
  log.info('custom mcp providers refreshed', {
    count: providers.length,
    skipped: skippedNames.size,
    arrays: registeredArrays.length,
  });
}

return { registerCustomMcpArrays, resetCustomMcpRegistry, getBuiltinMcpServerNames, listRegistrableCustomMcpServers, refreshCustomMcpProviders, ensureCustomMcpProvidersReady, __resetCustomMcpRegistryForTest };
}
