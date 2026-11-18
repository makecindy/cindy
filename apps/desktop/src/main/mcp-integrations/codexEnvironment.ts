import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Logger, McpProvider, McpProviderContext } from '@cindy/maker-core';
import { getLiziMcpSessionContext, type LiziMcpSessionContext } from '@cindy/mcps';
import { CustomMcpProvider } from './custom-mcp-provider.js';
import { pluginIdForKnownProviderName } from '../maker-host/plugins/builtin-plugins.js';
import {
  CODEX_ALLOWED_BUILTIN_PLUGIN_IDS_KEY,
  CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY,
  isFrozenMcpServerAllowed,
} from './codexBuiltinToolPolicy.js';
import {
  CINDY_MAKE_MCP_SERVER_NAME,
  isCindyMakeVendorOptions,
} from '../../shared/cindyMakeSession.js';
import type { CodexHttpBridge } from './codexHttpBridge.js';
import { hasImChannelVendorOptions } from '../../shared/botImConnection.js';
import {
  isOrcaWorkerVendorOptions,
  isSlackSessionEnabled,
  ORCA_WORKER_BRIDGE_MCP_SERVER_NAME,
  SLACK_MCP_SERVER_NAME,
} from './sessionMcpGating.js';



export interface CodexExtraSpawnConfig {
  extraArgs: string[];
  extraEnv: Record<string, string>;
  bridge: CodexHttpBridge | null;
  bridgeServerNames: string[];
  buildSessionMcpConfig?: (
    sessionInstanceId: string,
    session?: { vendorOptions?: Record<string, unknown>; workingDir?: string },
  ) => Record<string, unknown>;
}

export interface GetCodexExtraSpawnConfigOptions {
  mcpProviders: McpProvider[];
  logger: Logger;
}

export function createCodexEnvironment(ports: { startCodexHttpBridge: ReturnType<typeof import('./codexHttpBridge.js').createCodexHttpBridgeRuntime>['startCodexHttpBridge']; withMcpRouteIdentity: ReturnType<typeof import('./codexHttpBridge.js').createCodexHttpBridgeRuntime>['withMcpRouteIdentity']; getRemoteMcpBridgeToken: () => string | null; appServerIds: () => string[]; }) {
const { startCodexHttpBridge, withMcpRouteIdentity, getRemoteMcpBridgeToken, appServerIds } = ports;


const TOKEN_ENV = 'LIZI_MCP_TOKEN';
const MCP_TIMEOUT_SEC = 10 * 60;

function tomlDottedKeySegment(key: string): string {
  if (/^[A-Za-z0-9_-]+$/.test(key)) return key;
  return `"${key.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

let cached: Promise<CodexExtraSpawnConfig> | null = null;
let activeBridge: CodexHttpBridge | null = null;
let activeBridgeServerNames: string[] | null = null;
const descendantMcpProbes = new Map<string, { sessionInstanceId: string; workingDir: string; probe: () => Promise<boolean> }>();
const disabledPluginPolicyByThread = new Map<
  string,
  { sessionInstanceId?: string; disabledPolicy: unknown; allowedPolicy: unknown }
>();
const callerProvenanceByThread = new Map<
  string,
  {
    sessionInstanceId: string;
    mcpCallerKind?: LiziMcpSessionContext['mcpCallerKind'];
    mcpCallerAttested?: boolean;
  }
>();

function getCodexExtraSpawnConfig(
  opts: GetCodexExtraSpawnConfigOptions,
): Promise<CodexExtraSpawnConfig> {
  if (cached) return cached;
  cached = doStart(opts).catch((err) => {
    cached = null;
    throw err;
  });
  return cached;
}

let shutdownHook: (() => void) | null = null;

function setCodexEnvironmentShutdownHook(fn: (() => void) | null): void {
  shutdownHook = fn;
}

function getActiveCodexBridgeInstanceId(): string | null {
  return activeBridge?.instanceId ?? null;
}

function getActiveCodexBridgeServerNames(): string[] | null {
  return activeBridgeServerNames ? [...activeBridgeServerNames] : null;
}

function hasAttestedCodexDescendantMcpContext(threadId: string, rootThreadId: string, sessionId: string): boolean {
  return activeBridgeServerNames?.includes('cindy') === true &&
    activeBridge?.hasAttestedDescendantContext(threadId, rootThreadId, sessionId) === true;
}

function registerCodexDescendantMcpProbe(input: { threadId: string; sessionInstanceId: string; workingDir: string; probe: () => Promise<boolean> }): void {
  const provenance = callerProvenanceByThread.get(input.threadId);
  if (provenance?.sessionInstanceId !== input.sessionInstanceId || provenance.mcpCallerKind !== 'descendant' || provenance.mcpCallerAttested !== true) return;
  descendantMcpProbes.set(input.threadId, { sessionInstanceId: input.sessionInstanceId, workingDir: input.workingDir, probe: input.probe });
}

function getAttestedCodexDescendantWorkingDir(threadId: string, rootThreadId: string, sessionId: string): string | undefined {
  if (!hasAttestedCodexDescendantMcpContext(threadId, rootThreadId, sessionId)) return undefined;
  return descendantMcpProbes.get(threadId)?.workingDir;
}

async function canCodexDescendantCallGhost(threadId: string, rootThreadId: string, sessionId: string): Promise<boolean> {
  const entry = descendantMcpProbes.get(threadId);
  const bridge = activeBridge;
  if (!entry || !bridge || !hasAttestedCodexDescendantMcpContext(threadId, rootThreadId, sessionId)) return false;
  try {
    const available = await entry.probe();
    return available && activeBridge === bridge && descendantMcpProbes.get(threadId) === entry &&
      hasAttestedCodexDescendantMcpContext(threadId, rootThreadId, sessionId);
  } catch {
    return false;
  }
}

async function shutdownCodexEnvironment(): Promise<void> {
  const cur = cached;
  if (!cur) return;
  cached = null;
  let bridge: CodexHttpBridge | null = null;
  try {
    const cfg = await cur;
    bridge = cfg.bridge;
    await bridge?.shutdown();
  } catch {
  } finally {
    if (!bridge || activeBridge === bridge) {
      activeBridge = null;
      activeBridgeServerNames = null;
      descendantMcpProbes.clear();
    }
    disabledPluginPolicyByThread.clear();
    callerProvenanceByThread.clear();
  }
  try {
    shutdownHook?.();
  } catch {
  }
}

function registerCodexMcpThreadContext(
  threadId: string,
  ctx: LiziMcpSessionContext,
  opts?: { refreshDisabledPolicy?: boolean },
): void {
  descendantMcpProbes.delete(threadId);
  if (ctx.mcpCallerKind === 'root' && ctx.sessionInstanceId) {
    for (const [childId, entry] of descendantMcpProbes) {
      if (entry.sessionInstanceId === ctx.sessionInstanceId) descendantMcpProbes.delete(childId);
    }
  }
  const requestedPolicy = ctx.vendorOptions?.[CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY];
  const requestedAllowedPolicy = ctx.vendorOptions?.[CODEX_ALLOWED_BUILTIN_PLUGIN_IDS_KEY];
  const frozen = disabledPluginPolicyByThread.get(threadId);
  if (
    !frozen
    || frozen.sessionInstanceId !== ctx.sessionInstanceId
    || (opts?.refreshDisabledPolicy === true && frozen.allowedPolicy === undefined && requestedAllowedPolicy === undefined)
  ) {
    disabledPluginPolicyByThread.set(threadId, {
      ...(ctx.sessionInstanceId ? { sessionInstanceId: ctx.sessionInstanceId } : {}),
      disabledPolicy: requestedPolicy,
      allowedPolicy: requestedAllowedPolicy,
    });
  }
  const effectivePolicy = disabledPluginPolicyByThread.get(threadId)?.disabledPolicy;
  const effectiveAllowedPolicy = disabledPluginPolicyByThread.get(threadId)?.allowedPolicy;
  const previousProvenance = callerProvenanceByThread.get(threadId);
  const sameSessionInstance =
    ctx.sessionInstanceId !== undefined &&
    previousProvenance?.sessionInstanceId === ctx.sessionInstanceId;
  if (ctx.sessionInstanceId !== undefined) {
    callerProvenanceByThread.set(threadId, {
      sessionInstanceId: ctx.sessionInstanceId,
      ...(sameSessionInstance && ctx.mcpCallerKind === undefined
        ? previousProvenance?.mcpCallerKind !== undefined
          ? { mcpCallerKind: previousProvenance.mcpCallerKind }
          : {}
        : ctx.mcpCallerKind !== undefined
          ? { mcpCallerKind: ctx.mcpCallerKind }
          : {}),
      ...(sameSessionInstance && ctx.mcpCallerAttested === undefined
        ? previousProvenance?.mcpCallerAttested !== undefined
          ? { mcpCallerAttested: previousProvenance.mcpCallerAttested }
          : {}
        : ctx.mcpCallerAttested !== undefined
          ? { mcpCallerAttested: ctx.mcpCallerAttested }
          : {}),
    });
  } else {
    callerProvenanceByThread.delete(threadId);
  }
  const effectiveProvenance = callerProvenanceByThread.get(threadId);
  activeBridge?.registerThreadContext(threadId, {
    ...ctx,
    ...(effectiveProvenance?.mcpCallerKind !== undefined
      ? { mcpCallerKind: effectiveProvenance.mcpCallerKind }
      : { mcpCallerKind: undefined }),
    ...(effectiveProvenance?.mcpCallerAttested !== undefined
      ? { mcpCallerAttested: effectiveProvenance.mcpCallerAttested }
      : { mcpCallerAttested: undefined }),
    vendorOptions: {
      ...ctx.vendorOptions,
      [CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY]: effectivePolicy,
      [CODEX_ALLOWED_BUILTIN_PLUGIN_IDS_KEY]: effectiveAllowedPolicy,
    },
  });
}

function prepareCodexMcpToolCancellation(identity: {
  sessionId: string; sessionInstanceId: string; threadId: string;
}): () => void {
  const bridge = activeBridge;
  const cancel = bridge?.prepareToolCancellation(identity);
  return () => { if (activeBridge === bridge) cancel?.(); };
}

function unregisterCodexMcpThreadContext(
  threadId: string,
  expectedSessionInstanceId?: string,
): void {
  const frozen = disabledPluginPolicyByThread.get(threadId);
  const provenance = callerProvenanceByThread.get(threadId);
  if (
    expectedSessionInstanceId !== undefined &&
    ((frozen !== undefined && frozen.sessionInstanceId !== expectedSessionInstanceId) ||
      (provenance !== undefined && provenance.sessionInstanceId !== expectedSessionInstanceId))
  ) {
    return;
  }
  descendantMcpProbes.delete(threadId);
  disabledPluginPolicyByThread.delete(threadId);
  callerProvenanceByThread.delete(threadId);
  activeBridge?.unregisterThreadContext(threadId, expectedSessionInstanceId);
}

function closeCodexMcpSessionInstance(sessionInstanceId: string): void {
  for (const [threadId, entry] of descendantMcpProbes) {
    if (entry.sessionInstanceId === sessionInstanceId) descendantMcpProbes.delete(threadId);
  }
  activeBridge?.closeSessionInstance(sessionInstanceId);
}

const TELEGRAM_BOT_MCP_SERVER_NAME = 'cindy_telegram_bot';

function createSdkServer(provider: McpProvider, context: McpProviderContext): McpServer {
  const config = provider.toClaudeSdkConfig?.(context) as
    | { type?: string; instance?: McpServer }
    | undefined;
  if (config?.type !== 'sdk' || !config.instance)
    throw new Error(`provider ${provider.name} did not return an SDK McpServer instance`);
  return config.instance;
}

async function doStart(
  opts: GetCodexExtraSpawnConfigOptions,
): Promise<CodexExtraSpawnConfig> {
  const log = opts.logger.child('codex-environment');

  const ctx: McpProviderContext = {
    agentKind: 'codex',
    workingDir: '',
    vendorOptions: {},
    getSessionContext: () => {
      const active = getLiziMcpSessionContext();
      if (active?.agentKind !== 'codex' && active?.agentKind !== 'claude-code') return undefined;
      return {
        agentKind: active.agentKind,
        workingDir: active.workingDir,
        ...(active.memoryScopeKey ? { memoryScopeKey: active.memoryScopeKey } : {}),
        ...(active.remoteHostId ? { remoteHostId: active.remoteHostId } : {}),
        vendorOptions: active.vendorOptions,
        sessionId: active.sessionId,
        ...(active.mcpCallerKind ? { mcpCallerKind: active.mcpCallerKind } : {}),
        ...(active.mcpCallerAttested ? { mcpCallerAttested: true } : {}),
        ...(active.sessionInstanceId
          ? { sessionInstanceId: active.sessionInstanceId }
          : {}),
        getSessionContext: ctx.getSessionContext,
      };
    },
  };
  const serverFactories: Parameters<typeof startCodexHttpBridge>[0]['serverFactories'] = Object.create(null);
  const pluginIdByServerName: Record<string, string> = Object.create(null);
  const remoteHttpServers: Record<
    string,
    { url: string; bearerTokenEnvVar?: string; envHttpHeaders?: Record<string, string> }
  > = Object.create(null);
  const extraEnv: Record<string, string> = {};
  function customAppFactory(name: string): () => McpServer {
    return () => {
      const current = opts.mcpProviders.find(provider => provider.name === name);
      if (!(current instanceof CustomMcpProvider) || !current.supportsApps)
        throw new Error('MCP_APP_SERVER_CHANGED');
      return createSdkServer(current, ctx);
    };
  }
  const initialRegistered = new Set(appServerIds());
  for (const provider of [...opts.mcpProviders]) {
    if (provider.isEnabled && !provider.isEnabled(ctx)) continue;
    if (provider instanceof CustomMcpProvider && provider.supportsApps) {
      if (initialRegistered.has(provider.name)) serverFactories[provider.name] = customAppFactory(provider.name);
      continue;
    }

    const providerEnv = await provider.getExtraEnv?.(ctx);
    if (providerEnv) Object.assign(extraEnv, providerEnv);

    const codexConfig = provider.toCodexMcpConfig?.(ctx);
    if (codexConfig?.type === 'http') {
      if (codexConfig.bearerTokenEnvVar && !extraEnv[codexConfig.bearerTokenEnvVar]) {
        log.warn('skipping remote HTTP MCP provider - missing bearer token env', {
          providerName: provider.name,
          envVar: codexConfig.bearerTokenEnvVar,
        });
      } else {
        remoteHttpServers[provider.name] = {
          url: codexConfig.url,
          ...(codexConfig.bearerTokenEnvVar ? { bearerTokenEnvVar: codexConfig.bearerTokenEnvVar } : {}),
          ...(codexConfig.envHttpHeaders && Object.keys(codexConfig.envHttpHeaders).length > 0
            ? { envHttpHeaders: codexConfig.envHttpHeaders }
            : {}),
        };
      }
      continue;
    }

    if (!provider.toClaudeSdkConfig) continue;
    const createServer = (startup?: LiziMcpSessionContext) => createSdkServer(provider, startup
      ? { ...ctx, ...startup, agentKind: ctx.agentKind, getSessionContext: ctx.getSessionContext }
      : ctx);

    let firstInstance: McpServer | null;
    try {
      firstInstance = createServer();
    } catch (err) {
      log.warn('skipping provider - toClaudeSdkConfig did not return SDK instance', {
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
  }
  for (const name of Object.keys(serverFactories)) {
    const pluginId = pluginIdForKnownProviderName(name);
    if (pluginId) pluginIdByServerName[name] = pluginId;
  }

  if (Object.keys(serverFactories).length === 0 && Object.keys(remoteHttpServers).length === 0) {
    throw new Error('codexEnvironment: no MCP server instances available from providers');
  }

  const initialAppNames = Object.keys(serverFactories).filter(name => initialRegistered.has(name));
  const bridge = Object.keys(serverFactories).length > 0
    ? await startCodexHttpBridge({
        serverFactories,
        appServerNames: initialAppNames,
        pluginIdByServerName,
        additionalBearerTokens: () => {
          const t = getRemoteMcpBridgeToken();
          return t ? [t] : [];
        },
        logger: opts.logger,
      })
    : null;
  const bridgeServerNames = Object.keys(serverFactories);
  activeBridge = bridge;
  activeBridgeServerNames = bridge ? bridgeServerNames : null;

  const fixedNames = bridgeServerNames.filter(name => !initialAppNames.includes(name));
  function buildLocalRoutes(instanceId: string, vendorOptions?: Record<string, unknown>) {
    const registered = new Set(appServerIds());
    const factories: Record<string, () => McpServer> = Object.create(null);
    const config: Record<string, unknown> = {};
    for (const name of fixedNames) {
      config[`mcp_servers.${name}.url`] = withMcpRouteIdentity(bridge!.url(name), { sessionInstanceId: instanceId });
    }
    for (const provider of opts.mcpProviders) {
      if (!(provider instanceof CustomMcpProvider) || !provider.supportsApps || !registered.has(provider.name)) continue;
      const name = provider.name;
      factories[name] = customAppFactory(name);
      const key = `mcp_servers.${name}`;
      config[`${key}.url`] = withMcpRouteIdentity(bridge!.url(name), { sessionInstanceId: instanceId });
      config[`${key}.bearer_token_env_var`] = TOKEN_ENV;
      config[`${key}.startup_timeout_sec`] = MCP_TIMEOUT_SEC;
      config[`${key}.tool_timeout_sec`] = MCP_TIMEOUT_SEC;
      config[`${key}.enabled`] = isFrozenMcpServerAllowed(vendorOptions, name);
    }
    bridge!.replaceAppServerFactories(factories);
    return config;
  }

  const extraArgs: string[] = [];
  for (const [name, cfg] of Object.entries(remoteHttpServers)) {
    extraArgs.push('-c', `mcp_servers.${name}.url="${cfg.url}"`);
    if (cfg.bearerTokenEnvVar) {
      extraArgs.push('-c', `mcp_servers.${name}.bearer_token_env_var="${cfg.bearerTokenEnvVar}"`);
    }
    for (const [headerName, envVar] of Object.entries(cfg.envHttpHeaders ?? {})) {
      extraArgs.push(
        '-c',
        `mcp_servers.${name}.env_http_headers.${tomlDottedKeySegment(headerName)}="${envVar}"`,
      );
    }
    extraArgs.push('-c', `mcp_servers.${name}.startup_timeout_sec=${MCP_TIMEOUT_SEC}`);
    extraArgs.push('-c', `mcp_servers.${name}.tool_timeout_sec=${MCP_TIMEOUT_SEC}`);
  }
  for (const name of bridgeServerNames) {
    const url = bridge!.url(name);
    extraArgs.push('-c', `mcp_servers.${name}.url="${url}"`);
    extraArgs.push('-c', `mcp_servers.${name}.bearer_token_env_var="${TOKEN_ENV}"`);
    if (initialRegistered.has(name)) extraArgs.push('-c', `mcp_servers.${name}.enabled=false`);
    extraArgs.push('-c', `mcp_servers.${name}.startup_timeout_sec=${MCP_TIMEOUT_SEC}`);
    const toolTimeoutSec = name === 'cindy_helper' ? 62 * 60 : MCP_TIMEOUT_SEC;
    extraArgs.push('-c', `mcp_servers.${name}.tool_timeout_sec=${toolTimeoutSec}`);
  }

  log.info('codex MCP bridge wired', {
    port: bridge?.port ?? null,
    servers: [...bridgeServerNames, ...Object.keys(remoteHttpServers)],
    remoteHttpServers: Object.keys(remoteHttpServers),
    extraArgsCount: extraArgs.length,
  });

  return {
    extraArgs,
    extraEnv: {
      ...extraEnv,
      ...(bridge ? { [TOKEN_ENV]: bridge.token } : {}),
    },
    bridge,
    bridgeServerNames,
    ...(bridge
      ? {
          buildSessionMcpConfig: (
            sessionInstanceId: string,
            session?: { vendorOptions?: Record<string, unknown>; workingDir?: string },
          ) => ({
            ...buildLocalRoutes(sessionInstanceId, session?.vendorOptions),
            ...(bridgeServerNames.includes(CINDY_MAKE_MCP_SERVER_NAME)
              && !isCindyMakeVendorOptions(session?.vendorOptions)
              ? { [`mcp_servers.${CINDY_MAKE_MCP_SERVER_NAME}.enabled`]: false }
              : {}),
            ...(bridgeServerNames.includes('cindy_imessage')
              && !hasImChannelVendorOptions(session?.vendorOptions, 'imessage')
              ? { 'mcp_servers.cindy_imessage.enabled': false } : {}),
            ...(bridgeServerNames.includes(TELEGRAM_BOT_MCP_SERVER_NAME)
              && !hasImChannelVendorOptions(session?.vendorOptions, 'telegram')
              ? { [`mcp_servers.${TELEGRAM_BOT_MCP_SERVER_NAME}.enabled`]: false }
              : {}),
            ...(bridgeServerNames.includes(ORCA_WORKER_BRIDGE_MCP_SERVER_NAME)
              && !isOrcaWorkerVendorOptions(session?.vendorOptions)
              ? { [`mcp_servers.${ORCA_WORKER_BRIDGE_MCP_SERVER_NAME}.enabled`]: false }
              : {}),
            ...(bridgeServerNames.includes(SLACK_MCP_SERVER_NAME)
              && !isSlackSessionEnabled(opts.mcpProviders, 'codex', session)
              ? { [`mcp_servers.${SLACK_MCP_SERVER_NAME}.enabled`]: false }
              : {}),
          }),
        }
      : {}),
  };
}

function withCodexMcpDiscoveryContext<T>(
  ctx: LiziMcpSessionContext,
  run: () => Promise<T>,
): Promise<T> {
  return activeBridge ? activeBridge.withDiscoveryContext(ctx, run) : run();
}
return { getCodexExtraSpawnConfig, setCodexEnvironmentShutdownHook, getActiveCodexBridgeInstanceId, getActiveCodexBridgeServerNames, hasAttestedCodexDescendantMcpContext, registerCodexDescendantMcpProbe, getAttestedCodexDescendantWorkingDir, canCodexDescendantCallGhost, shutdownCodexEnvironment, registerCodexMcpThreadContext, prepareCodexMcpToolCancellation, unregisterCodexMcpThreadContext, closeCodexMcpSessionInstance, withCodexMcpDiscoveryContext };
}
