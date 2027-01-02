import { createHmac, randomBytes } from 'node:crypto';

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  isBotMcpServerAllowed,
  type McpProvider,
  type McpProviderContext,
  type PiExtraSpawnConfig,
  type PiExtraSpawnConfigContext,
} from '@cindy/maker-core';

import { getLiziMcpSessionContext, type LiziMcpSessionContext } from '@cindy/mcps';

import type { Logger as MakerLogger } from '@cindy/maker-core';
import type { CodexHttpBridge } from './codexHttpBridge.js';
import {
  CODEX_ALLOWED_BUILTIN_PLUGIN_IDS_KEY,
  CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY,
  readAllowedBuiltinPluginIds,
  readDisabledBuiltinPluginIds,
} from './codexBuiltinToolPolicy.js';
import {
  isOrcaWorkerVendorOptions,
  isSlackSessionEnabled,
  ORCA_WORKER_BRIDGE_MCP_SERVER_NAME,
  SLACK_MCP_SERVER_NAME,
} from './sessionMcpGating.js';
import {
  CINDY_MAKE_MCP_SERVER_NAME,
  isCindyMakeVendorOptions,
} from '../../shared/cindyMakeSession.js';
import { pluginIdForKnownProviderName } from '../maker-host/plugins/builtin-plugins.js';
import { createPluginRegistry } from '../maker-host/plugins/index.js';
import { isAllowedRemoteMcpUrl, isDesktopLoopbackMcpUrl } from './piMcpTransport.js';
import { RUNTIME_MCP_NAMES_KEY } from '../maker-host/agentCapabilityCatalog.js';
import { hasImChannelVendorOptions } from '../../shared/botImConnection.js';
import { REMOTE_COLLAB_SERVER_NAMES } from './codexHttpBridge.js';
import { CustomMcpProvider } from './custom-mcp-provider.js';
import { STDIO_MCP_STARTUP_TIMEOUT_MS } from '../../shared/stdioMcp.js';


interface StartedPiBridge {
  bridge: CodexHttpBridge | null;
  serverNames: string[];
  stdioServerNames: Set<string>;
  serverDisplayNames: Record<string, string>;
  remoteServers: NonNullable<PiExtraSpawnConfig['mcpBridge']>['servers'];
  mcpEnv: Record<string, string>;
  generation: number;
  refs: number;
  retired: boolean;
  shutdownPromise: Promise<void> | null;
}

export function createPiEnvironment(ports: { startCodexHttpBridge: ReturnType<typeof import('./codexHttpBridge.js').createCodexHttpBridgeRuntime>['startCodexHttpBridge']; withMcpRouteIdentity: ReturnType<typeof import('./codexHttpBridge.js').createCodexHttpBridgeRuntime>['withMcpRouteIdentity']; ensureMcpProvidersReady?: () => Promise<void>; }) {
const { startCodexHttpBridge, withMcpRouteIdentity } = ports;


let startPromise: Promise<StartedPiBridge | null> | null = null;
let activeGeneration: StartedPiBridge | null = null;
let environmentEpoch = 0;
let shutdownEpoch = 0;
let nextGeneration = 0;
let providerSnapshot: McpProvider[] | null = null;

function providersChanged(providers: McpProvider[]): boolean {
  return providerSnapshot !== null && (providerSnapshot.length !== providers.length
    || providerSnapshot.some((provider, index) => provider.name !== providers[index]?.name
      || (provider instanceof CustomMcpProvider && provider !== providers[index])));
}
const generations = new Set<StartedPiBridge>();
const activeInstanceTokens = new WeakMap<CodexHttpBridge, Map<string, symbol[]>>();
let environmentShuttingDown = false;
const PI_BRIDGE_SESSION_KEY = randomBytes(32);
const REMOTE_MCP_STARTUP_TIMEOUT_MS = 10_000;
const REMOTE_MCP_REQUEST_TIMEOUT_MS = 600_000;

function cloneRemoteServers(
  servers: StartedPiBridge['remoteServers'],
): StartedPiBridge['remoteServers'] {
  return servers.map((server) => ({
    ...server,
    ...(server.remote
      ? { remote: { ...server.remote, headerEnvVars: { ...server.remote.headerEnvVars } } }
      : {}),
  }));
}

function selectMcpEnvForServers(
  servers: NonNullable<PiExtraSpawnConfig['mcpBridge']>['servers'],
  source: Readonly<Record<string, string>>,
): Record<string, string> {
  const referenced = new Set(
    servers.flatMap((server) => Object.values(server.remote?.headerEnvVars ?? {})),
  );
  return Object.fromEntries(
    Object.entries(source).filter(([name]) => referenced.has(name)),
  );
}

function shutdownGeneration(started: StartedPiBridge): Promise<void> {
  if (!started.shutdownPromise) {
    started.shutdownPromise = (started.bridge?.shutdown() ?? Promise.resolve())
      .then(() => {
        generations.delete(started);
      })
      .catch((err) => {
        started.shutdownPromise = null;
        console.error('[pi-env] bridge shutdown failed — generation retained for retry/diagnosis', {
          generation: started.generation,
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }
  return started.shutdownPromise;
}

function retireGeneration(started: StartedPiBridge): void {
  started.retired = true;
  if (started.refs === 0) void shutdownGeneration(started);
}

function releaseGeneration(started: StartedPiBridge): void {
  if (started.refs > 0) started.refs -= 1;
  if (started.retired && started.refs === 0) void shutdownGeneration(started);
}

async function getPiExtraSpawnConfig(
  providers: McpProvider[],
  logger: MakerLogger,
  sessionCtx?: PiExtraSpawnConfigContext,
): Promise<PiExtraSpawnConfig | null> {
  const observedShutdownEpoch = shutdownEpoch;
  let readinessFailed = false;
  try {
    await ports.ensureMcpProvidersReady?.();
  } catch {
    logger.warn('pi MCP custom provider readiness check failed; continuing with builtin providers only');
    readinessFailed = true;
  }
  if (environmentShuttingDown || observedShutdownEpoch !== shutdownEpoch) return null;
  let activeProviders = sessionCtx?.resolveMcpProviders?.() ?? providers;
  if (readinessFailed) activeProviders = activeProviders.filter(provider => !(provider instanceof CustomMcpProvider));
  const previewOnly = sessionCtx?.previewOnly === true;
  const vendorOptions = previewOnly
    ? { ...(sessionCtx?.vendorOptions ?? {}) }
    : sessionCtx
      ? (sessionCtx.vendorOptions ??= {})
      : {};
  vendorOptions[RUNTIME_MCP_NAMES_KEY] = [];
  const started = await ensureBridge(activeProviders, logger);
  if (!started) return null;
  if (started.retired) return getPiExtraSpawnConfig(activeProviders, logger, sessionCtx);
  started.refs += 1;

  const { bridge, serverNames, stdioServerNames, serverDisplayNames, remoteServers, mcpEnv } = started;
  const sessionId = sessionCtx?.sessionId?.trim();
  let disposed = false;
  const disposeLease = (): void => {
    if (disposed) return;
    disposed = true;
    releaseGeneration(started);
  };
  const localServer = (name: string, url: string) => ({
    name,
    ...(serverDisplayNames[name] ? { displayName: serverDisplayNames[name] } : {}),
    url,
    ...(stdioServerNames.has(name) ? { startupTimeoutMs: STDIO_MCP_STARTUP_TIMEOUT_MS } : {}),
  });

  const disabledPluginIds = sessionId
    ? (readDisabledBuiltinPluginIds(sessionCtx?.vendorOptions) ??
      createPluginRegistry().getDisabledRuntimePluginIds(sessionCtx?.workingDir ?? ''))
    : [];
  const allowedPluginIds = sessionId
    ? readAllowedBuiltinPluginIds(sessionCtx?.vendorOptions)
    : null;
  const orcaRole = (sessionCtx?.vendorOptions as Record<string, unknown> | undefined)?.orcaRole;
  const activeTeamMember = orcaRole === 'lead' || orcaRole === 'worker';
  const collabEnabled =
    (createPluginRegistry().isEnabled('collab') || activeTeamMember)
    && !disabledPluginIds.includes('collab');
  const capabilityGated = (servers: NonNullable<PiExtraSpawnConfig['mcpBridge']>['servers']) =>
    servers.filter((server) => {
      if (server.name === 'cindy_memory' && sessionCtx?.memoryEnabled !== true) return false;
      if (
        server.name === CINDY_MAKE_MCP_SERVER_NAME
        && !isCindyMakeVendorOptions(sessionCtx?.vendorOptions)
      ) return false;
      if (
        server.name === 'cindy_telegram_bot'
        && !hasImChannelVendorOptions(sessionCtx?.vendorOptions, 'telegram')
      ) return false;
      if (server.name === 'cindy_imessage' && !hasImChannelVendorOptions(sessionCtx?.vendorOptions, 'imessage')) return false;
      if (
        server.name === ORCA_WORKER_BRIDGE_MCP_SERVER_NAME
        && !isOrcaWorkerVendorOptions(sessionCtx?.vendorOptions)
      ) return false;
      if (
        server.name === SLACK_MCP_SERVER_NAME
        && !isSlackSessionEnabled(activeProviders, 'pi', {
          workingDir: sessionCtx?.workingDir,
          vendorOptions: sessionCtx?.vendorOptions,
        })
      ) return false;
      if (!isBotMcpServerAllowed(sessionCtx?.botMcpPolicy, server.name)) return false;
      if (!collabEnabled && REMOTE_COLLAB_SERVER_NAMES.has(server.name)) return false;
      if (sessionCtx?.remoteHostId && server.remote) {
        try {
          if (isDesktopLoopbackMcpUrl(new URL(server.url))) return false;
        } catch {
          return false;
        }
      }
      const pluginId = pluginIdForKnownProviderName(server.name);
      if (pluginId) {
        return !disabledPluginIds.includes(pluginId)
          && (!allowedPluginIds || allowedPluginIds.includes(pluginId));
      }
      if (server.name === 'cindy') return true;
      if (allowedPluginIds) {
        const policy = sessionCtx?.botMcpPolicy;
        const entry = policy?.catalog.find((item) => item.name === server.name);
        if (!entry || entry.available === false) return false;
        return policy?.configured.includes(server.name) === true;
      }
      return true;
    });

  const buildSessionBridge = (
    servers: NonNullable<PiExtraSpawnConfig['mcpBridge']>['servers'],
  ): NonNullable<PiExtraSpawnConfig['mcpBridge']> => {
    vendorOptions[RUNTIME_MCP_NAMES_KEY] = servers.map((server) => server.name);
    return {
      token: bridge?.token ?? '',
      servers,
      ...((sessionCtx?.botMcpPolicy || sessionCtx?.memoryScopeKey?.startsWith('bot:'))
        && servers.some((server) => server.name === 'cindy_memory' || server.name === 'cindy_helper')
        ? { botMemoryFacade: true }
        : {}),
    };
  };

  if (!sessionId) {
    const servers = capabilityGated([
      ...(bridge ? serverNames.map((name) => localServer(name, bridge.url(name))) : []),
      ...cloneRemoteServers(remoteServers),
    ]);
    return {
      mcpBridge: {
        ...buildSessionBridge(servers),
      },
      mcpEnv: selectMcpEnvForServers(servers, mcpEnv),
      disposeSessionCtx: disposeLease,
    };
  }

  if (!bridge) {
    const servers = capabilityGated(cloneRemoteServers(remoteServers));
    return {
      mcpBridge: {
        ...buildSessionBridge(servers),
        token: '',
      },
      mcpEnv: selectMcpEnvForServers(servers, mcpEnv),
      disposeSessionCtx: disposeLease,
    };
  }

  const sessionToken = createHmac('sha256', PI_BRIDGE_SESSION_KEY).update(sessionId).digest('hex');
  if (previewOnly) {
    const servers = capabilityGated([
      ...serverNames.map((name) => localServer(name, withMcpRouteIdentity(bridge.url(name), {
        sessionId,
        sessionInstanceId: sessionCtx?.sessionInstanceId,
      }))),
      ...cloneRemoteServers(remoteServers),
    ]);
    return {
      mcpBridge: {
        ...buildSessionBridge(servers),
        token: sessionToken,
      },
      mcpEnv: selectMcpEnvForServers(servers, mcpEnv),
      disposeSessionCtx: disposeLease,
    };
  }
  vendorOptions[CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY] = disabledPluginIds;
  if (allowedPluginIds) {
    vendorOptions[CODEX_ALLOWED_BUILTIN_PLUGIN_IDS_KEY] = allowedPluginIds;
  }
  const liziCtx: LiziMcpSessionContext = {
    agentKind: sessionCtx?.agentKind ?? 'pi',
    ...(sessionCtx?.providerId ? { providerId: sessionCtx.providerId } : {}),
    sessionId,
    ...(sessionCtx?.sessionInstanceId ? { sessionInstanceId: sessionCtx.sessionInstanceId } : {}),
    workingDir: sessionCtx?.workingDir ?? '',
    ...(sessionCtx?.remoteHostId ? { remoteHostId: sessionCtx.remoteHostId } : {}),
    ...(sessionCtx?.memoryScopeKey ? { memoryScopeKey: sessionCtx.memoryScopeKey } : {}),
    ...(sessionCtx?.memoryProjectOnly ? { memoryProjectOnly: true } : {}),
    ...(sessionCtx?.isMemoryAccessAllowed ? { isMemoryAccessAllowed: sessionCtx.isMemoryAccessAllowed } : {}),
    vendorOptions,
    mcpCallerKind: sessionCtx?.mcpCallerKind ?? 'unknown',
    mcpCallerAttested: sessionCtx?.mcpCallerAttested === true,
  };
  let instanceTokens = activeInstanceTokens.get(bridge);
  if (!instanceTokens) {
    instanceTokens = new Map<string, symbol[]>();
    activeInstanceTokens.set(bridge, instanceTokens);
  }
  const instanceRegistrationToken = sessionCtx?.sessionInstanceId ? Symbol('pi-instance') : undefined;
  if (sessionCtx?.sessionInstanceId && instanceRegistrationToken) {
    const existing = instanceTokens.get(sessionCtx.sessionInstanceId);
    if (existing) existing.push(instanceRegistrationToken);
    else instanceTokens.set(sessionCtx.sessionInstanceId, [instanceRegistrationToken]);
  }
  const releaseInstanceRegistrationToken = (closeIfLast: boolean): void => {
    if (!sessionCtx?.sessionInstanceId || !instanceRegistrationToken) return;
    const tokens = instanceTokens!.get(sessionCtx.sessionInstanceId);
    if (!tokens) return;
    const index = tokens.lastIndexOf(instanceRegistrationToken);
    if (index < 0) return;
    tokens.splice(index, 1);
    if (tokens.length > 0) return;
    instanceTokens!.delete(sessionCtx.sessionInstanceId);
    if (closeIfLast) bridge.closeSessionInstance(sessionCtx.sessionInstanceId, 'task');
  };
  const closeOwnedSessionInstance = (): void => {
    releaseInstanceRegistrationToken(true);
  };
  try {
    bridge.registerSessionCtx(sessionId, liziCtx);
  } catch (error) {
    releaseInstanceRegistrationToken(false);
    disposeLease();
    throw error;
  }
  let tokenGeneration: number | undefined;
  try {
    tokenGeneration = bridge.registerSessionToken(sessionId, sessionToken);
  } catch (error) {
    releaseInstanceRegistrationToken(false);
    bridge.unregisterSessionCtx(sessionId, liziCtx);
    disposeLease();
    throw error;
  }
  let receiptRecorder: {
    take: NonNullable<PiExtraSpawnConfig['takeMcpToolResult']>;
    readCatalogFootprint?: PiExtraSpawnConfig['readMcpCatalogFootprint'];
    clear: () => void;
    dispose: () => void;
  } | undefined;
  try {
    if (sessionCtx?.recordMcpToolResults === true && bridge.enableMcpToolResultRecording) {
      receiptRecorder = bridge.enableMcpToolResultRecording(sessionId, sessionCtx.sessionInstanceId);
    }
    const servers = capabilityGated([
      ...serverNames.map((name) => localServer(name, withMcpRouteIdentity(bridge.url(name), {
        sessionId,
        sessionInstanceId: sessionCtx?.sessionInstanceId,
      }))),
      ...cloneRemoteServers(remoteServers),
    ]);
    return {
      mcpBridge: {
        ...buildSessionBridge(servers),
        token: sessionToken,
      },
      mcpEnv: selectMcpEnvForServers(servers, mcpEnv),
      disposeSessionCtx: () => {
        try {
          receiptRecorder?.dispose();
        } finally {
          try {
            closeOwnedSessionInstance();
          } finally {
            try {
              bridge.unregisterSessionCtx(sessionId, liziCtx);
            } finally {
              try {
                bridge.unregisterSessionToken(sessionId, sessionToken, tokenGeneration);
              } finally {
                disposeLease();
              }
            }
          }
        }
      },
      ...(sessionCtx?.sessionInstanceId
        ? {
            closeSessionInstance: () => {
              receiptRecorder?.clear();
              closeOwnedSessionInstance();
            },
          }
        : {}),
      ...(receiptRecorder ? { takeMcpToolResult: receiptRecorder.take, readMcpCatalogFootprint: receiptRecorder.readCatalogFootprint } : {}),
    };
  } catch (err) {
    receiptRecorder?.dispose();
    releaseInstanceRegistrationToken(false);
    bridge.unregisterSessionCtx(sessionId, liziCtx);
    bridge.unregisterSessionToken(sessionId, sessionToken, tokenGeneration);
    disposeLease();
    throw err;
  }
}

function invalidatePiEnvironment(): void {
  environmentEpoch += 1;
  const current = activeGeneration;
  activeGeneration = null;
  startPromise = null;
  providerSnapshot = null;
  if (current) retireGeneration(current);
}

async function shutdownPiEnvironment(): Promise<void> {
  environmentShuttingDown = true;
  environmentEpoch += 1;
  shutdownEpoch += 1;
  const pending = startPromise;
  const current = activeGeneration;
  activeGeneration = null;
  startPromise = null;
  if (current) current.retired = true;
  await pending?.catch(() => null);
  await Promise.all(
    [...generations].map((generation) => {
      generation.retired = true;
      return shutdownGeneration(generation);
    }),
  );
  environmentShuttingDown = false;
}

function resetPiEnvironmentForTest(): void {
  startPromise = null;
  activeGeneration = null;
  providerSnapshot = null;
  nextGeneration = 0;
  generations.clear();
  environmentShuttingDown = false;
}

async function ensureBridge(
  providers: McpProvider[],
  logger: MakerLogger,
): Promise<StartedPiBridge | null> {
  if (environmentShuttingDown) return null;
  for (;;) {
    if (providersChanged(providers)) {
      invalidatePiEnvironment();
    }
    const observedEpoch = environmentEpoch;
    const observedShutdownEpoch = shutdownEpoch;
    if (!startPromise) {
      providerSnapshot = [...providers];
      const epoch = environmentEpoch;
      const pending = doStart(providerSnapshot, logger.child('pi-environment'))
        .then(async (raw) => {
          if (startPromise !== pending) {
            await raw?.bridge?.shutdown().catch(() => {});
            return null;
          }
          if (!raw) return null;
          const started: StartedPiBridge = {
            ...raw,
            generation: ++nextGeneration,
            refs: 0,
            retired: epoch !== environmentEpoch,
            shutdownPromise: null,
          };
          generations.add(started);
          if (started.retired) retireGeneration(started);
          else activeGeneration = started;
          return started;
        })
        .catch((err) => {
          logger.error('pi MCP bridge start failed; pi will run with builtin tools only', {
            message: err instanceof Error ? err.message : String(err),
          });
          if (startPromise === pending) startPromise = null;
          return null;
        });
      startPromise = pending;
    }
    const pending = startPromise;
    let timedOut = false;
    const started = await Promise.race([
      new Promise<null>((resolve) => {
        const timer = setTimeout(() => {
          timedOut = true;
          if (startPromise === pending) startPromise = null;
          resolve(null);
        }, 30_000);
        timer.unref?.();
        void pending.then(
          () => clearTimeout(timer),
          () => clearTimeout(timer),
        );
      }),
      pending,
    ]);
    if (timedOut || environmentShuttingDown || observedShutdownEpoch !== shutdownEpoch) {
      return null;
    }
    if (!started) {
      if (observedEpoch !== environmentEpoch) continue;
      return null;
    }
    if (providersChanged(providers)) {
      invalidatePiEnvironment();
      continue;
    }
    if (!started.retired) return started;
    if (startPromise === pending) startPromise = null;
  }
}

async function doStart(
  providers: McpProvider[],
  logger: MakerLogger,
): Promise<Pick<StartedPiBridge, 'bridge' | 'serverNames' | 'stdioServerNames' | 'serverDisplayNames' | 'remoteServers' | 'mcpEnv'> | null> {
  const ctx: McpProviderContext = {
    agentKind: 'pi',
    workingDir: '',
    vendorOptions: {},
    getSessionContext: () => {
      const active = getLiziMcpSessionContext();
      if (
        active?.agentKind !== 'pi' &&
        active?.agentKind !== 'codex' &&
        active?.agentKind !== 'claude-code'
      ) {
        return undefined;
      }
      return {
        agentKind: active.agentKind,
        ...(active.providerId ? { providerId: active.providerId } : {}),
        workingDir: active.workingDir,
        ...(active.memoryScopeKey ? { memoryScopeKey: active.memoryScopeKey } : {}),
        ...(active.memoryProjectOnly ? { memoryProjectOnly: true } : {}),
        ...(active.isMemoryAccessAllowed ? { isMemoryAccessAllowed: active.isMemoryAccessAllowed } : {}),
        ...(active.remoteHostId ? { remoteHostId: active.remoteHostId } : {}),
        vendorOptions: active.vendorOptions,
        sessionId: active.sessionId,
        mcpCallerKind: active.mcpCallerKind,
        mcpCallerAttested: active.mcpCallerAttested,
        ...(active.sessionInstanceId ? { sessionInstanceId: active.sessionInstanceId } : {}),
        getSessionContext: ctx.getSessionContext,
      };
    },
  };

  const serverFactories: Parameters<typeof startCodexHttpBridge>[0]['serverFactories'] = Object.create(null);
  const stdioServerNames = new Set<string>();
  const serverDisplayNames: Record<string, string> = Object.create(null);
  const pluginIdByServerName: Record<string, string> = Object.create(null);
  const remoteServers: NonNullable<PiExtraSpawnConfig['mcpBridge']>['servers'] = [];
  const mcpEnv: Record<string, string> = Object.create(null);
  let nextRemoteSecret = 0;
  for (const provider of providers) {
    if (provider.isEnabled && !provider.isEnabled(ctx)) continue;

    let codexConfig: ReturnType<NonNullable<McpProvider['toCodexMcpConfig']>> | undefined;
    try {
      codexConfig = provider.toCodexMcpConfig?.(ctx);
    } catch {
      logger.warn('pi bridge: skipping provider whose MCP config could not be built', {
        providerName: provider.name,
      });
      continue;
    }
    if (codexConfig?.type === 'http') {
      let providerEnv: Record<string, string> | null | undefined;
      try {
        providerEnv = await provider.getExtraEnv?.(ctx);
      } catch {
        logger.warn(
          'pi bridge: skipping remote HTTP MCP provider whose environment could not be built',
          {
            providerName: provider.name,
          },
        );
        continue;
      }

      let parsedUrl: URL;
      try {
        parsedUrl = new URL(codexConfig.url);
      } catch {
        logger.warn('pi bridge: skipping remote HTTP MCP provider with invalid URL', {
          providerName: provider.name,
        });
        continue;
      }
      if (!isAllowedRemoteMcpUrl(parsedUrl)) {
        logger.warn(
          'pi bridge: skipping remote HTTP MCP provider outside the URL security boundary',
          {
            providerName: provider.name,
          },
        );
        continue;
      }

      const resolvedHeaders = new Headers();
      let invalidReason: 'missing-bearer' | 'missing-header' | 'invalid-header' | null = null;
      if (codexConfig.bearerTokenEnvVar) {
        const token = providerEnv?.[codexConfig.bearerTokenEnvVar];
        if (!token) invalidReason = 'missing-bearer';
        else resolvedHeaders.set('authorization', `Bearer ${token}`);
      }
      if (!invalidReason) {
        for (const [headerName, envName] of Object.entries(codexConfig.envHttpHeaders ?? {})) {
          if (!providerEnv || !Object.prototype.hasOwnProperty.call(providerEnv, envName)) {
            invalidReason = 'missing-header';
            break;
          }
          try {
            resolvedHeaders.set(headerName, providerEnv[envName]!);
          } catch {
            invalidReason = 'invalid-header';
            break;
          }
        }
      }
      if (invalidReason) {
        logger.warn('pi bridge: skipping remote HTTP MCP provider with incomplete authentication', {
          providerName: provider.name,
          reason: invalidReason,
        });
        continue;
      }

      const headerEnvVars: Record<string, string> = Object.create(null);
      for (const [headerName, value] of resolvedHeaders.entries()) {
        const envName = `CINDY_PI_REMOTE_MCP_SECRET_${nextRemoteSecret++}`;
        headerEnvVars[headerName] = envName;
        mcpEnv[envName] = value;
      }
      remoteServers.push({
        name: provider.name,
        ...(provider.displayName ? { displayName: provider.displayName } : {}),
        url: parsedUrl.href,
        remote: {
          headerEnvVars,
          startupTimeoutMs: REMOTE_MCP_STARTUP_TIMEOUT_MS,
          requestTimeoutMs: REMOTE_MCP_REQUEST_TIMEOUT_MS,
        },
      });
      continue;
    }

    const toClaudeSdkConfig = provider.toClaudeSdkConfig;
    if (!toClaudeSdkConfig) continue;

    const createServer = (startup?: LiziMcpSessionContext): McpServer => {
      const cfg = toClaudeSdkConfig.call(provider, startup
        ? { ...ctx, ...startup, agentKind: ctx.agentKind, getSessionContext: ctx.getSessionContext }
        : ctx) as { type?: string; instance?: unknown } | null;
      if (cfg?.type !== 'sdk' || !cfg.instance) {
        throw new Error(`provider ${provider.name} did not return an SDK McpServer instance`);
      }
      return cfg.instance as McpServer;
    };

    let firstInstance: McpServer | null;
    try {
      firstInstance = createServer();
    } catch (err) {
      logger.warn('pi bridge: skipping provider (no SDK instance)', {
        providerName: provider.name,
        message: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    serverFactories[provider.name] = (startup) => {
      if (startup) return createServer(startup);
      if (firstInstance) {
        const instance = firstInstance;
        firstInstance = null;
        return instance;
      }
      return createServer();
    };
    if (provider instanceof CustomMcpProvider && !provider.remoteCustomMcp) stdioServerNames.add(provider.name);
    if (provider.displayName?.trim()) serverDisplayNames[provider.name] = provider.displayName.trim();
    const pluginId = pluginIdForKnownProviderName(provider.name);
    if (pluginId) pluginIdByServerName[provider.name] = pluginId;
  }

  const names = Object.keys(serverFactories);
  if (names.length === 0 && remoteServers.length === 0) {
    logger.warn('pi bridge: no MCP providers available; pi runs with builtin tools only');
    return null;
  }

  let bridge: CodexHttpBridge | null = null;
  if (names.length > 0) {
    try {
      bridge = await startCodexHttpBridge({ serverFactories, pluginIdByServerName, logger });
    } catch (err) {
      logger.error('pi bridge: local MCP bridge start failed', {
        providers: names.length,
        error: err instanceof Error ? err.message : String(err),
      });
      if (remoteServers.length === 0) return null;
    }
  }
  const serverNames = bridge ? names : [];
  logger.info('pi MCP environment ready', {
    localServers: serverNames.length,
    remoteServers: remoteServers.length,
    ...(bridge ? { port: bridge.port } : {}),
  });
  return { bridge, serverNames, stdioServerNames, serverDisplayNames, remoteServers, mcpEnv };
}
return { getPiExtraSpawnConfig, invalidatePiEnvironment, shutdownPiEnvironment, resetPiEnvironmentForTest };
}
