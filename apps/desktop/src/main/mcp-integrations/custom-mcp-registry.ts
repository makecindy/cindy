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
  readCustomMcpToken(id: string): string | null;
  createAppServerProxy: ReturnType<typeof import('../mcp-apps/serverProxy.js').createAppServerProxyFactory>;
} & Pick<ReturnType<typeof import('../mcp-apps/runtimeCore.js').createMcpAppsRuntime>, 'registerAppServer' | 'resetAppServers' | 'clearAppServerConfigs'>) {
const { listCustomMcpServers, readCustomMcpToken, createAppServerProxy, registerAppServer, resetAppServers, clearAppServerConfigs } = ports;
const log = createLogger('custom-mcp-registry');

const registeredArrays: McpProvider[][] = [];
let registryEpoch = 0;
let refreshRevision = 0;
let readyOwner: ReturnType<typeof getCurrentDbClientSnapshot> = null;
let pendingRefresh: Promise<void> | null = null;
/**
 * 每条自定义 MCP 的注册代次：先删掉、再用同名新建时 +1。旧会话的 facade 用代次区分
 * 「改端点」与「删除后重建」，后者必须吊销（设置页按名字复用已空出的 id）。
 * 进程重启后旧 facade 已不存在，故不持久化。
 */
const serverGenerations = new Map<string, number>();
/** 已经因为「消失」而 +1 的 id；重新出现时清掉，避免同一次删除被刷两次。 */
const removedServerIds = new Set<string>();
let lastPresentServerIds = new Set<string>();

/**
 * 删除提交时立即给该 id 的代次 +1（幂等）。
 *
 * 只靠 refresh 比对「上次出现 / 本次出现」不够：删除与同名重建可能各自触发一次 refresh，
 * 后者会顶掉前者的 revision，删除那次在比对前就返回了，重建看起来像端点编辑。
 * 所以删库成功后由 CRUD 入口调用这里落墓碑。
 */
function noteCustomMcpRemoval(id: string, callEpoch?: number): void {
  // 删除回调可能在切账号之后才落地：那一脚属于上一个 owner，不能把墓碑留给新 owner
  // 的同名 id（否则新账号刚建好的卡片会被当成「删后重建」吊销）。
  if (callEpoch !== undefined && callEpoch !== registryEpoch) return;
  if (removedServerIds.has(id)) return;
  removedServerIds.add(id);
  serverGenerations.set(id, (serverGenerations.get(id) ?? 1) + 1);
}

/** 供 CRUD 入口在删除开始时取一次，回调落地时用来判断期间是否切过账号。 */
function customMcpRegistryEpoch(): number {
  return registryEpoch;
}

/**
 * 注册一个 agent 的 mcpProviders 数组,后续 refresh 会原地更新它。
 * 传入的必须是 agent 实例实际持有的那个数组引用(不能是 spread 拷贝)。
 */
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
  pendingRefresh = null;
  registeredArrays.length = 0;
  lastPresentServerIds = new Set();
  // 代次与墓碑是「同一个 owner 内」的进程内状态：切账号后新 owner 的同名 id 从 1 开始，
  // 不能继承上一个账号 +1 过的结果。
  serverGenerations.clear();
  removedServerIds.clear();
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
    const configs = await listCustomMcpServers();
    if (getCurrentDbClientSnapshot() !== owner || registryEpoch !== epoch || refreshRevision !== revision) return;
    // 只有已提交的读才推进代次：消失的 id 当场 +1，重建时继承该值。
    const presentIds = new Set(configs.map((config) => config.id));
    for (const id of lastPresentServerIds) {
      if (!presentIds.has(id)) noteCustomMcpRemoval(id);
    }
    for (const id of presentIds) {
      removedServerIds.delete(id);
      if (!serverGenerations.has(id)) serverGenerations.set(id, 1);
    }
    lastPresentServerIds = presentIds;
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
      const provider = new CustomMcpProvider(config, readCustomMcpToken, createAppServerProxy, serverGenerations.get(config.id));
      return [provider];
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
  log.info('custom mcp providers refreshed', {
    count: providers.length,
    skipped: skippedNames.size,
    arrays: registeredArrays.length,
  });
}

return { registerCustomMcpArrays, resetCustomMcpRegistry, getBuiltinMcpServerNames, listRegistrableCustomMcpServers, refreshCustomMcpProviders, ensureCustomMcpProvidersReady, noteCustomMcpRemoval, customMcpRegistryEpoch, __resetCustomMcpRegistryForTest };
}
