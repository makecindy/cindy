import {
  CINDY_CLI_PROXY_BRIDGE_ENV_KEY,
  hasProxyEnvConfig,
  stripInheritedCliProxyBridgeEnv,
} from '@cindy/anthropic-compat-proxy';
import { utilityProcess } from 'electron';
import { ensureCliProxyBridge } from '../maker-host/cli-proxy-bridge.js';
import { resolveDesktopOutboundProxy } from '../maker-host/outbound-proxy-resolver.js';
import { toolchainThreadCapEnv } from '../maker-host/toolchain-thread-cap.js';
import {
  adaptPluginNodeProcess,
  applyHarnessModelEnv,
  mergeMissingEnv,
  pluginNodeEnvironment,
  resolvePluginProcessCwd,
} from './nodeRuntimeProcessAdapter.js';
import path from 'node:path';
import { GHOST_NODE_CHILD_MODE_FLAG } from '../../shared/ghost.js';
import {
  GhostNodeRuntimeBroker as SharedGhostNodeRuntimeBroker,
  resolvePluginChildCwd,
} from './nodeRuntimeBroker.js';
import type { GhostNodeRuntimeBrokerDeps as SharedBrokerDeps, NodeWorkerProcess,
  NodeWorkerStartupObservation, NodeWorkerStartupState, ResolvePluginChildExtraEnv } from './nodeRuntimeBroker.js';
export type { NodeWorkerProcess, NodeWorkerStartupObservation, NodeWorkerStartupState,
  NodeWorkerStartupStage, NodeRuntimeObservedMainWindowState, NodeRuntimeObservedScreenState,
  NodeRuntimeStartAttemptContext } from './nodeRuntimeBroker.js';
export type GhostNodeRuntimeBrokerDeps = Omit<SharedBrokerDeps, 'spawnProcess' | 'spawnChildProcess'> &
  Partial<Pick<SharedBrokerDeps, 'spawnProcess' | 'spawnChildProcess'>>;
type UtilityFork = typeof utilityProcess.fork;

function desktopPluginEnvironment(
  ghostId: string,
  inheritEnv: boolean,
  harnessProxy?: string,
): NodeJS.ProcessEnv {
  const hostEnv: NodeJS.ProcessEnv = { ...process.env };
  stripInheritedCliProxyBridgeEnv(hostEnv);
  const env = pluginNodeEnvironment(ghostId, hostEnv, inheritEnv);
  if (inheritEnv && (!harnessProxy || hasProxyEnvConfig(hostEnv))) return env;
  const endpoints: NodeJS.ProcessEnv = {};
  const exclusions: NodeJS.ProcessEnv = {};
  const loopback = ['localhost', '127.0.0.1', '::1'];
  for (const key of ['no_proxy', 'NO_PROXY']) {
    const value = hostEnv[key];
    if (!value) continue;
    const entries = value.split(/[,\t ]+/).filter(Boolean);
    if (!entries.every(entry => /^[a-z0-9_.*:[\]-]+(?:\/\d{1,3})?$/i.test(entry))) return env;
    exclusions[key] = [...new Set([...entries, ...loopback])].join(',');
  }
  for (const name of ['http_proxy', 'https_proxy']) {
    const keys = [name, name.toUpperCase()];
    if (keys.every(key => {
      const value = hostEnv[key];
      return !value || (/^https?:\/\/(?:[a-z0-9.-]+|\[[a-f0-9:.]+\])(?::\d+)?\/?$/i.test(value)
        && URL.canParse(value));
    })) {
      for (const key of keys) if (hostEnv[key]) endpoints[key] = hostEnv[key];
    }
  }
  if (harnessProxy && !hasProxyEnvConfig(hostEnv)) {
    endpoints.HTTPS_PROXY = harnessProxy;
    endpoints.https_proxy = harnessProxy;
    endpoints[CINDY_CLI_PROXY_BRIDGE_ENV_KEY] = harnessProxy;
  }
  if (!Object.keys(endpoints).length) return env;
  const fallback = exclusions.no_proxy ?? exclusions.NO_PROXY ?? loopback.join(',');
  return Object.assign(env, endpoints, {
    no_proxy: exclusions.no_proxy ?? fallback,
    NO_PROXY: exclusions.NO_PROXY ?? fallback,
  });
}

export function createUtilityNodeWorkerProcess(
  entryPath: string,
  cwd: string,
  ghostId: string,
  fork: UtilityFork = utilityProcess.fork,
  childArgs?: string[],
  inheritEnv = false,
  harnessProxy?: string,
  resolveExtraEnv?: ResolvePluginChildExtraEnv,
  overrideEnv?: Readonly<Record<string, string>>,
): NodeWorkerProcess {
  const isChild = childArgs !== undefined;
  const env = desktopPluginEnvironment(ghostId, inheritEnv, harnessProxy);
  mergeMissingEnv(env, resolveExtraEnv?.(env));
  if (isChild) applyHarnessModelEnv(env, overrideEnv);
  const workerEntry = path.join(__dirname, 'nodeRuntimeWorkerProcess.desktop.js');
  const forkArgs = isChild
    ? [entryPath, GHOST_NODE_CHILD_MODE_FLAG, ...childArgs]
    : [entryPath];
  const child = fork(workerEntry, forkArgs, {
    cwd: isChild ? resolvePluginChildCwd(cwd, path.dirname(entryPath)) : resolvePluginProcessCwd(),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    serviceName: `cindy-ghost-node:${ghostId}${isChild ? ':child' : ''}`,
    ...(process.platform === 'darwin' ? { disclaim: false } : {}),
  });
  return adaptPluginNodeProcess(child, isChild);
}

const defaultSpawnProcess = (entryPath: string, cwd: string, ghostId: string, inheritEnv = false): NodeWorkerProcess =>
  createUtilityNodeWorkerProcess(entryPath, cwd, ghostId, utilityProcess.fork, undefined, inheritEnv);

const defaultSpawnChildProcess = (
  entryPath: string,
  cwd: string,
  ghostId: string,
  args: string[],
  inheritEnv = false,
  harnessProxy?: string,
  resolveExtraEnv?: ResolvePluginChildExtraEnv,
  overrideEnv?: Readonly<Record<string, string>>,
): NodeWorkerProcess =>
  createUtilityNodeWorkerProcess(
    entryPath, cwd, ghostId, utilityProcess.fork, args, inheritEnv, harnessProxy, resolveExtraEnv, overrideEnv,
  );

function prepareLocalHarnessProxy(): Promise<string | undefined> | undefined {
  if (hasProxyEnvConfig()) return undefined;
  return ensureCliProxyBridge(resolveDesktopOutboundProxy).catch(() => undefined);
}

export class GhostNodeRuntimeBroker extends SharedGhostNodeRuntimeBroker {
  constructor(deps: GhostNodeRuntimeBrokerDeps) {
    super({
      ...deps,
      spawnProcess: deps.spawnProcess ?? defaultSpawnProcess,
      spawnChildProcess: deps.spawnChildProcess ?? defaultSpawnChildProcess,
      prepareLocalHarnessProxy: deps.prepareLocalHarnessProxy ?? (deps.spawnChildProcess ? undefined : prepareLocalHarnessProxy),
      resolveLocalHarnessExtraEnv: deps.resolveLocalHarnessExtraEnv ?? (deps.spawnChildProcess ? undefined : toolchainThreadCapEnv),
    });
  }
}
