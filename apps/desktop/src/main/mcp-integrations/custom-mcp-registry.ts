import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { createLogger } from '../logger.js';
import type { McpProvider } from '@cindy/maker-core';
import type { CustomMcpConfig } from '../../shared/customMcp.js';
import type { McpOAuth } from '../mcp-apps/oauth.js';

import {
  isUnsafeMcpServerId,
  validateCustomMcpConfig,
} from '../maker-host/custom-mcp-store.js';
import { CustomMcpProvider } from './custom-mcp-provider.js';

function providerConfigKey(config: CustomMcpConfig): string {
  const sortedHeaders = Object.entries(config.headers ?? {}).sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify([config.id, config.name, config.transport, config.url, sortedHeaders]);
}

export function createCustomMcpRegistry(ports: {
  listCustomMcpServers: ReturnType<typeof import('../maker-host/custom-mcp-store.js').createCustomMcpStore>['listCustomMcpServers'];
  oauth?(config: CustomMcpConfig): McpOAuth | undefined;
  readCustomMcpToken(id: string): string | null;
  createAppServerProxy: ReturnType<typeof import('../mcp-apps/serverProxy.js').createAppServerProxyFactory>;
} & Pick<ReturnType<typeof import('../mcp-apps/runtimeCore.js').createMcpAppsRuntime>, 'registerAppServer' | 'resetAppServers' | 'clearAppServerConfigs'>) {
const { listCustomMcpServers, readCustomMcpToken, createAppServerProxy, registerAppServer, resetAppServers, clearAppServerConfigs } = ports;
const log = createLogger('custom-mcp-registry');

const registeredArrays: McpProvider[][] = [];
let registryEpoch = 0;
let refreshRevision = 0;
let readyOwner: ReturnType<typeof getCurrentDbClientSnapshot> = null;
let hasUnreadableHeaders = false;
let pendingRefresh: Promise<void> | null = null;
let activeProvidersById = new Map<string, { key: string; oauth: McpOAuth | undefined; generation: number | undefined; provider: CustomMcpProvider }>();
let activeProviderOrder: string[] = [];
const serverGenerations = new Map<string, number>();
const removedServerIds = new Set<string>();
const liveConfigs = new Map<string, CustomMcpConfig>();
let lastPresentServerIds = new Set<string>();

function noteCustomMcpRemoval(id: string, callEpoch?: number): void {
  if (callEpoch !== undefined && callEpoch !== registryEpoch) return;
  if (removedServerIds.has(id)) return;
  removedServerIds.add(id);
  liveConfigs.delete(id);
  serverGenerations.set(id, (serverGenerations.get(id) ?? 1) + 1);
  for (const arr of registeredArrays) {
    for (let i = arr.length - 1; i >= 0; i--) {
      const provider = arr[i];
      if (provider instanceof CustomMcpProvider && provider.name === id) arr.splice(i, 1);
    }
  }
}

function customMcpRegistryEpoch(): number {
  return registryEpoch;
}

function registerCustomMcpArrays(...arrays: McpProvider[][]): void {
  for (const arr of arrays) {
    if (!registeredArrays.includes(arr)) {
      registeredArrays.push(arr);
      readyOwner = null;
    }
  }
}

function resetCustomMcpRegistry(): void {
  registryEpoch += 1;
  readyOwner = null;
  hasUnreadableHeaders = false;
  pendingRefresh = null;
  activeProvidersById = new Map();
  activeProviderOrder = [];
  registeredArrays.length = 0;
  lastPresentServerIds = new Set();
  serverGenerations.clear();
  removedServerIds.clear();
  liveConfigs.clear();
  resetAppServers();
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
  return configs.filter(config => !config.headersUnreadable && validateCustomMcpConfig(config, reservedIds).ok);
}

const __resetCustomMcpRegistryForTest = resetCustomMcpRegistry;

function enqueueRefresh(preserveUnchanged: boolean): Promise<void> {
  const pending = refreshProviders(++refreshRevision, registryEpoch, preserveUnchanged).finally(() => {
    if (pendingRefresh === pending) pendingRefresh = null;
  });
  pendingRefresh = pending;
  return pending;
}

function refreshCustomMcpProviders(): Promise<void> {
  return enqueueRefresh(false);
}

async function ensureCustomMcpProvidersReady(): Promise<void> {
  const owner = getCurrentDbClientSnapshot();
  const epoch = registryEpoch;
  if (!owner) throw new Error('Custom MCP database is not ready');
  if (pendingRefresh || readyOwner !== owner || hasUnreadableHeaders) {
    do {
      const preserveUnchanged = readyOwner === owner && hasUnreadableHeaders;
      await (pendingRefresh ?? enqueueRefresh(preserveUnchanged));
      if (getCurrentDbClientSnapshot() !== owner || registryEpoch !== epoch) {
        throw new Error('Custom MCP owner changed during startup');
      }
    } while (pendingRefresh);
  }
  if (readyOwner !== owner) throw new Error('Custom MCP configuration could not be loaded');
}

async function refreshProviders(
  revision: number,
  epoch: number,
  preserveUnchanged: boolean,
): Promise<void> {
  const owner = getCurrentDbClientSnapshot();
  if (!owner) return;
  const reuseExisting = preserveUnchanged && readyOwner === owner;
  let providers: CustomMcpProvider[] = [];
  const nextActive = new Map<string, { key: string; oauth: McpOAuth | undefined; generation: number | undefined; provider: CustomMcpProvider }>();
  let unreadableCount = 0;
  const skippedNames = new Set<string>();
  try {
    const configs = await listCustomMcpServers();
    if (getCurrentDbClientSnapshot() !== owner || registryEpoch !== epoch || refreshRevision !== revision) return;
    const presentIds = new Set(configs.map((config) => config.id));
    for (const id of lastPresentServerIds) {
      if (!presentIds.has(id)) noteCustomMcpRemoval(id);
    }
    for (const id of presentIds) {
      removedServerIds.delete(id);
      if (!serverGenerations.has(id)) serverGenerations.set(id, 1);
    }
    lastPresentServerIds = presentIds;
    liveConfigs.clear();
    for (const config of configs) liveConfigs.set(config.id, config);
    const reservedIds = getBuiltinMcpServerNames();
    providers = configs.flatMap((config) => {
      if (config.headersUnreadable) {
        unreadableCount += 1;
        const serverName = typeof config.id === 'string' ? config.id : '<invalid>';
        skippedNames.add(serverName);
        return [];
      }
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
      const generation = serverGenerations.get(config.id);
      const oauth = ports.oauth?.(config);
      const key = providerConfigKey(config);
      const cached = reuseExisting ? activeProvidersById.get(config.id) : undefined;
      const provider =
        cached && cached.key === key && cached.oauth === oauth && cached.generation === generation
          ? cached.provider
          : new CustomMcpProvider(
              config,
              readCustomMcpToken,
              createAppServerProxy,
              generation,
              (id) => liveConfigs.get(id) ?? null,
              () => serverGenerations.get(config.id),
              (current) => ports.oauth?.(current),
            );
      nextActive.set(config.id, { key, oauth, generation, provider });
      return [provider];
    });
  } catch (err) {
    log.warn('list custom mcp servers failed; leaving providers unchanged', {
      error: err instanceof Error ? err.message : String(err),
    });
    return;
  }
  const providersChanged =
    !reuseExisting ||
    providers.length !== activeProviderOrder.length ||
    providers.some((provider, index) => provider !== activeProvidersById.get(activeProviderOrder[index])?.provider);
  if (providersChanged) {
    clearAppServerConfigs();
    for (const provider of providers) registerAppServer(provider.name, () => provider.appServerConfig());
  }
  activeProvidersById = nextActive;
  activeProviderOrder = providers.map((provider) => provider.name);
  for (const arr of registeredArrays) {
    const builtinNames = new Set(arr.filter((p) => !(p instanceof CustomMcpProvider)).map((p) => p.name));
    const desiredCustom: CustomMcpProvider[] = [];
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
      desiredCustom.push(provider);
    }
    const currentCustom = arr.filter((p) => p instanceof CustomMcpProvider);
    const arrayChanged =
      currentCustom.length !== desiredCustom.length ||
      currentCustom.some((provider, index) => provider !== desiredCustom[index]);
    if (arrayChanged) {
      for (let i = arr.length - 1; i >= 0; i--) {
        if (arr[i] instanceof CustomMcpProvider) arr.splice(i, 1);
      }
      for (const provider of desiredCustom) arr.push(provider);
    }
  }
  readyOwner = owner;
  hasUnreadableHeaders = unreadableCount > 0;
  log.info('custom mcp providers refreshed', {
    count: providers.length,
    skipped: skippedNames.size,
    arrays: registeredArrays.length,
  });
}

return { registerCustomMcpArrays, resetCustomMcpRegistry, getBuiltinMcpServerNames, listRegistrableCustomMcpServers, refreshCustomMcpProviders, ensureCustomMcpProvidersReady, noteCustomMcpRemoval, customMcpRegistryEpoch, __resetCustomMcpRegistryForTest };
}
