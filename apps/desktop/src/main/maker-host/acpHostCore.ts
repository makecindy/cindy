import {
  AcpAgent,
  AgentStartupStoppedError,
  NATIVE_SUBSCRIPTION_ACCOUNT,
  acpProviderIdForHarness,
  acpStartCapabilitiesOf,
  isTerminalTurnEvent,
  type AcpAgentDeps,
  type AgentDeps,
  type AgentSessionHandle,
  type AttachNativeSessionInput,
  type AuthAdapter,
  type ListNativeSessionsInput,
  type Logger,
  type StartSessionOptions,
} from '@cindy/maker-core';
import { isAntigravityProviderId } from '@cindy/maker-shared/branding';
import type { PluginUsageSource } from '@cindy/plugin-protocol';
import {
  observePluginEngineContextWindow,
  observePluginEngineModelDetails,
  observePluginHarnessCapabilities,
  rememberPluginHarnessResumeSupport,
} from './pluginEngineModelCache.js';
import { createPluginEngineContextWatermarkStore } from './pluginEngineBriefingState.js';
import {
  getPluginHarnessRegistry,
  notifyPluginEngineTurnActivity,
  recordPluginHarnessActivity,
  trackPluginEngineSession,
  trackRevokedByokEngineStop,
  type PluginHarness,
  type PluginHarnessSpawnOptions,
} from '../cindy-brain/pluginHarnesses.js';
import type { PluginHarnessModelProxyHandle } from './pluginHarnessModelProxy.js';
import {
  getDesktopMcpToolApprovalEvidence,
  getDesktopMcpToolApprovalPolicy,
} from './mcp-tool-approval-policy.js';
import type { NodeWorkerProcess } from '../cindy-brain/nodeRuntimeBroker.js';
import { createAcpProcessTransport } from './acp-transport.js';
import { registerAgentProcess } from '../process-monitor/codex-process-registry.js';
import { withPluginEngineAccounts } from '../plugin-engine-accounts/agent.js';
import { parsePluginEngineProviderId } from '../plugin-engine-accounts/ids.js';

const pluginEngineAuthAdapter: AuthAdapter = {
  getState: async () => ({ authenticated: true }),
  triggerLogin: async () => ({ authenticated: true }),
  logout: async () => {},
  getAuthEnv: async () => ({}),
};

export interface BuildAcpAgentCoreOpts {
  logger: Logger;
  appVersion: string;
  mcpProviders?: AgentDeps['mcpProviders'];
  makerMemory?: AgentDeps['makerMemory'];
  turnChangeCapture?: AgentDeps['turnChangeCapture'];
  reviewAutoPermissionAction?: AgentDeps['reviewAutoPermissionAction'];
  getMcpToolApprovalPolicy?: AgentDeps['getMcpToolApprovalPolicy'];
  getMcpToolApprovalEvidence?: AgentDeps['getMcpToolApprovalEvidence'];
  getGhostRosterPrompt?: AgentDeps['getGhostRosterPrompt'];
  listSessionSkills?: AcpAgentDeps['listSessionSkills'];
  preparePiExtraSpawnConfig: NonNullable<AgentDeps['preparePiExtraSpawnConfig']>;
  spawnHarness(key: string, options?: PluginHarnessSpawnOptions): Promise<NodeWorkerProcess>;
  openHostModelProxy?(
    key: string,
    route: NonNullable<import('@cindy/maker-core').AcpEndpointConnectOptions['hostModelRoute']>,
    sessionId?: string,
  ): Promise<PluginHarnessModelProxyHandle>;
  resolveHarnessDisplayName?(key: string): string | null;
  supportsByokModelRelay?: true;
  registerAcpProcess?(info: { pid: number; sessionId: string | null; label: string | null }): (() => void) | void;
  verificationForTask?: AcpAgentDeps['verificationForTask'];
  contextWatermarkStore?: AcpAgentDeps['contextWatermarkStore'];
  resolveStartFastMode?: AcpAgentDeps['resolveStartFastMode'];
  onActivity?(key: string, accountDir?: string): void;
  observeEngineTurn?(ghostId: string, sessionId?: string): ((source: PluginUsageSource) => void) | undefined;
}

function withPluginHarnessActivityTracking(
  agent: AcpAgent,
  onActivity: (key: string, accountDir?: string) => void,
): AcpAgent {
  const wrapHandle = (handle: AgentSessionHandle, key: string, accountDir?: string): AgentSessionHandle =>
    new Proxy(handle, {
      get(target, property) {
        if (property === 'send') {
          return async (...args: Parameters<AgentSessionHandle['send']>) => {
            onActivity(key, accountDir);
            return target.send(...args);
          };
        }
        if (property === 'steer' && target.steer) {
          return async (...args: Parameters<NonNullable<AgentSessionHandle['steer']>>) => {
            onActivity(key, accountDir);
            return target.steer!(...args);
          };
        }
        if (property === 'events') {
          return async function* () {
            for await (const event of target.events()) {
              if (isTerminalTurnEvent(event)) onActivity(key, accountDir);
              yield event;
            }
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  return new Proxy(agent, {
    get(target, property) {
      if (property === 'startSession') {
        return async (options: StartSessionOptions) => {
          const ref = parsePluginEngineProviderId(options.providerId);
          const managed = options[NATIVE_SUBSCRIPTION_ACCOUNT];
          const accountDir = managed && !managed.defaultProfile && managed.configDir
            ? managed.configDir
            : undefined;
          const handle = await target.startSession(options);
          if (!ref || ref.hostProviderId) return handle;
          onActivity(ref.engineKey, accountDir);
          return wrapHandle(handle, ref.engineKey, accountDir);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

export function buildAcpAgentCore(opts: BuildAcpAgentCoreOpts): AcpAgent {
  const logger = opts.logger.child('acp');
  const agent = new AcpAgent({
    auth: pluginEngineAuthAdapter,
    runtimeConfig: {},
    binaryPath: '',
    logger,
    ...(opts.mcpProviders ? { mcpProviders: opts.mcpProviders } : {}),
    ...(opts.makerMemory ? { makerMemory: opts.makerMemory } : {}),
    ...(opts.turnChangeCapture ? { turnChangeCapture: opts.turnChangeCapture } : {}),
    ...(opts.reviewAutoPermissionAction ? { reviewAutoPermissionAction: opts.reviewAutoPermissionAction } : {}),
    ...(opts.getMcpToolApprovalPolicy ? { getMcpToolApprovalPolicy: opts.getMcpToolApprovalPolicy } : {}),
    ...(opts.getMcpToolApprovalEvidence ? { getMcpToolApprovalEvidence: opts.getMcpToolApprovalEvidence } : {}),
    ...(opts.getGhostRosterPrompt ? { getGhostRosterPrompt: opts.getGhostRosterPrompt } : {}),
    ...(opts.listSessionSkills ? { listSessionSkills: opts.listSessionSkills } : {}),
    preparePiExtraSpawnConfig: opts.preparePiExtraSpawnConfig,
    clientInfo: { name: 'cindy', title: 'Cindy', version: opts.appVersion },
    endpoints: {
      imagePromptByteLimit: key => isAntigravityProviderId(acpProviderIdForHarness(key))
        ? 16 * 1024 * 1024 : undefined,
      connect: async (key, options) => {
        let modelProxy: PluginHarnessModelProxyHandle | undefined;
        if (options?.hostModelRoute) {
          if (options.remoteWorkspace || options.guestWorkspace) {
            throw new AgentStartupStoppedError(
              new Error('Host-routed plugin harnesses are only supported for local tasks'),
            );
          }
          if (!opts.openHostModelProxy) {
            throw new AgentStartupStoppedError(new Error('Host model routing for plugin harnesses is not available in this host'));
          }
          if (options.hostModelRoute.providerId.startsWith('byok-') && !opts.supportsByokModelRelay) {
            throw new AgentStartupStoppedError(new Error('Enterprise BYOK model relay is not supported on this host'));
          }
          try {
            modelProxy = options.sessionId
              ? await opts.openHostModelProxy(key, options.hostModelRoute, options.sessionId)
              : await opts.openHostModelProxy(key, options.hostModelRoute);
          } catch (error) {
            throw error instanceof AgentStartupStoppedError ? error : new AgentStartupStoppedError(error);
          }
        }
        let proc: NodeWorkerProcess;
        let transport: ReturnType<typeof createAcpProcessTransport>;
        try {
          const spawnOptions: PluginHarnessSpawnOptions = {
            ...(options?.remoteWorkspace ? { remoteWorkspace: true } : {}),
            ...(options?.guestWorkspace ? { guestWorkspace: true } : {}),
            ...(options?.hostToolsOnly ? { hostToolsOnly: true } : {}),
            ...(options?.accountDir ? { accountDir: options.accountDir } : {}),
            ...(!options?.remoteWorkspace && !options?.guestWorkspace && !options?.hostToolsOnly && options?.workingDir
              ? { workingDir: options.workingDir } : {}),
            ...(modelProxy ? {
              hostModelProxy: {
                url: modelProxy.url,
                token: modelProxy.token,
                protocol: modelProxy.protocol,
                modelId: modelProxy.modelId,
                ...(modelProxy.profileDir ? { profileDir: modelProxy.profileDir } : {}),
                ...(modelProxy.contextWindow !== undefined ? { contextWindow: modelProxy.contextWindow } : {}),
                ...(modelProxy.maxOutputTokens !== undefined ? { maxOutputTokens: modelProxy.maxOutputTokens } : {}),
                ...(modelProxy.byokRelay ? { byokRelay: modelProxy.byokRelay } : {}),
              },
            } : {}),
          };
          proc = Object.keys(spawnOptions).length
            ? await opts.spawnHarness(key, spawnOptions)
            : await opts.spawnHarness(key);
          const pid = proc.pid;
          if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0 && !proc.killed) {
            const info = {
              pid,
              sessionId: options?.sessionId ?? null,
              label: opts.resolveHarnessDisplayName?.(key) ?? null,
            };
            const dispose = opts.registerAcpProcess
              ? opts.registerAcpProcess(info)
              : registerAgentProcess(info.pid, 'acp', 'task-host', info.sessionId, undefined, info.label);
            if (dispose) proc.once('exit', dispose);
          }
          transport = createAcpProcessTransport(proc, logger, key);
        } catch (error) {
          if (modelProxy) await modelProxy.close().catch(() => {});
          throw error;
        }
        if (!modelProxy) return transport;
        const activeProxy = modelProxy;
        let proxyClosePromise: Promise<void> | null = null;
        const closeProxyOnce = () => {
          proxyClosePromise ??= activeProxy.close().catch(() => {});
          return proxyClosePromise;
        };
        const detachRevoked = activeProxy.onRevoked?.(() => {
          if (activeProxy.byokRelay) {
            proc.hostStopReason = 'byok-model-relay-revoked';
            if (activeProxy.byokRelay.bindingRemoved?.()) proc.byokBindingRemoved = true;
            const ref = parsePluginEngineProviderId(`acp-plugin:${key}`);
            const exited = new Promise<void>(resolve => { transport.onClose(() => resolve()); });
            const stop = transport.close();
            if (ref) trackRevokedByokEngineStop(ref.ghostId, stop, exited);
            void stop.catch(() => {});
          } else void transport.close().catch(() => {});
        });
        transport.onClose(() => {
          detachRevoked?.();
          void closeProxyOnce();
        });
        return {
          ...transport,
          ...(activeProxy.byokModelEffort ? { byokModelEffort: activeProxy.byokModelEffort } : {}),
          async close() {
            detachRevoked?.();
            try {
              await transport.close();
            } finally {
              await closeProxyOnce();
            }
          },
        };
      },
    },
    ...(opts.verificationForTask ? { verificationForTask: opts.verificationForTask } : {}),
    ...(opts.resolveStartFastMode ? { resolveStartFastMode: opts.resolveStartFastMode } : {}),
    contextWatermarkStore: opts.contextWatermarkStore ?? createPluginEngineContextWatermarkStore(),
    observeResumeSupport: rememberPluginHarnessResumeSupport,
    observeModelDetails: observePluginEngineModelDetails,
    observeContextWindow: observePluginEngineContextWindow,
    observeTurnStart: opts.observeEngineTurn && ((key, sessionId) => {
      const ref = parsePluginEngineProviderId(`acp-plugin:${key}`);
      const record = ref && opts.observeEngineTurn?.(ref.ghostId, sessionId);
      if (!record) return undefined;
      return (origin, channel, delegated) => {
        if (delegated || origin === 'scheduler' || origin === 'goal' || channel === 'scheduler' || channel === 'hook') {
          record('automatic');
        } else {
          record(origin === 'user' || channel === 'desktop' || channel === 'im' ? 'user' : 'unspecified');
        }
      };
    }),
  });
  const tracked = withPluginEngineTurnTracking(agent);
  return opts.onActivity ? withPluginHarnessActivityTracking(tracked, opts.onActivity) : tracked;
}

async function whileEngineBusy<T>(providerId: string, work: () => Promise<T>): Promise<T> {
  const ref = parsePluginEngineProviderId(providerId);
  if (!ref) return work();
  const untrack = trackPluginEngineSession(ref.ghostId, { isTurnRunning: () => true });
  notifyPluginEngineTurnActivity(ref.ghostId);
  try {
    return await work();
  } finally {
    untrack();
    notifyPluginEngineTurnActivity(ref.ghostId);
  }
}

function withPluginEngineTurnTracking(agent: AcpAgent): AcpAgent {
  return new Proxy(agent, {
    get(target, property) {
      if (property === 'listNativeSessions') {
        return (input: ListNativeSessionsInput) => whileEngineBusy(input.providerId, () => target.listNativeSessions(input));
      }
      if (property === 'attachNativeSession') {
        return (input: AttachNativeSessionInput) => whileEngineBusy(input.providerId, () => target.attachNativeSession(input));
      }
      if (property === 'startSession') {
        return async (options: StartSessionOptions) => {
          const ref = parsePluginEngineProviderId(options.providerId);
          if (!ref) return target.startSession(options);
          const observeModels = !ref.hostProviderId && !options[NATIVE_SUBSCRIPTION_ACCOUNT]
            ? observePluginHarnessCapabilities(ref.engineKey)
            : undefined;
          let handle: AgentSessionHandle | null = null;
          let opening = true;
          let preparingSends = 0;
          const untrack = trackPluginEngineSession(ref.ghostId, {
            isTurnRunning: () =>
              opening
              || preparingSends > 0
              || handle?.isTurnRunning?.() === true
              || handle?.hasActiveBackgroundWork?.() === true,
          });
          let tracking = true;
          let closing = false;
          const stopTracking = () => {
            if (!tracking) return;
            tracking = false;
            untrack();
            if (!closing) notifyPluginEngineTurnActivity(ref.ghostId);
          };
          try {
            handle = await target.startSession(options);
          } catch (error) {
            untrack();
            const capabilities = acpStartCapabilitiesOf(error);
            if (capabilities) observeModels?.(capabilities);
            throw error;
          } finally {
            opening = false;
            notifyPluginEngineTurnActivity(ref.ghostId, { checkIdle: true });
          }
          const sessionHandle = handle;
          if (observeModels) {
            if (handle.negotiatedCapabilities) observeModels(handle.negotiatedCapabilities);
            handle.onCapabilitiesChange?.(observeModels);
          }
          return new Proxy(handle, {
            get(session, sessionProperty) {
              if (sessionProperty === 'send') {
                return async (...args: Parameters<AgentSessionHandle['send']>) => {
                  preparingSends++;
                  notifyPluginEngineTurnActivity(ref.ghostId);
                  try {
                    return await sessionHandle.send(...args);
                  } finally {
                    preparingSends--;
                    notifyPluginEngineTurnActivity(ref.ghostId, { checkIdle: true });
                  }
                };
              }
              if (sessionProperty === 'events') {
                return async function* () {
                  try {
                    for await (const event of session.events()) {
                      yield event;
                      if (isTerminalTurnEvent(event)) {
                        notifyPluginEngineTurnActivity(ref.ghostId, { checkIdle: true });
                      }
                    }
                  } catch (error) {
                    stopTracking();
                    throw error;
                  }
                  stopTracking();
                };
              }
              if (sessionProperty === 'close') {
                return async () => {
                  closing = true;
                  try {
                    return await session.close();
                  } finally {
                    stopTracking();
                  }
                };
              }
              const value = Reflect.get(session, sessionProperty, session);
              return typeof value === 'function' ? value.bind(session) : value;
            },
          });
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

export interface InstallPluginEnginesCoreOpts {
  maker: { registerAgent(kind: 'acp', agent: AcpAgent): boolean };
  logger: Logger;
  appVersion: string;
  mcpProviders?: AgentDeps['mcpProviders'];
  makerMemory?: AgentDeps['makerMemory'];
  turnChangeCapture?: AgentDeps['turnChangeCapture'];
  getGhostRosterPrompt?: AgentDeps['getGhostRosterPrompt'];
  listSessionSkills?: AcpAgentDeps['listSessionSkills'];
  reviewAutoPermissionAction?: AgentDeps['reviewAutoPermissionAction'];
  getMcpToolApprovalPolicy?: AgentDeps['getMcpToolApprovalPolicy'];
  getMcpToolApprovalEvidence?: AgentDeps['getMcpToolApprovalEvidence'];
  preparePiExtraSpawnConfig: NonNullable<AgentDeps['preparePiExtraSpawnConfig']>;
  openHostModelProxy?: BuildAcpAgentCoreOpts['openHostModelProxy'];
  supportsByokModelRelay?: true;
  verificationForTask?: AcpAgentDeps['verificationForTask'];
  resolveStartFastMode?: AcpAgentDeps['resolveStartFastMode'];
  wrapAgent?: (agent: AcpAgent) => AcpAgent;
  onActivity?: (key: string, accountDir?: string) => void;
  observeEngineTurn?: BuildAcpAgentCoreOpts['observeEngineTurn'];
}

export function installPluginEnginesCore(opts: InstallPluginEnginesCoreOpts): () => void {
  const registry = getPluginHarnessRegistry();
  let registered = false;
  const sync = (list: readonly PluginHarness[]): void => {
    if (registered || list.length === 0) return;
    const agent = buildAcpAgentCore({
      logger: opts.logger,
      appVersion: opts.appVersion,
      ...(opts.mcpProviders ? { mcpProviders: opts.mcpProviders } : {}),
      ...(opts.makerMemory ? { makerMemory: opts.makerMemory } : {}),
      ...(opts.turnChangeCapture ? { turnChangeCapture: opts.turnChangeCapture } : {}),
      ...(opts.getGhostRosterPrompt ? { getGhostRosterPrompt: opts.getGhostRosterPrompt } : {}),
      ...(opts.listSessionSkills ? { listSessionSkills: opts.listSessionSkills } : {}),
      ...(opts.reviewAutoPermissionAction ? { reviewAutoPermissionAction: opts.reviewAutoPermissionAction } : {}),
      getMcpToolApprovalPolicy: opts.getMcpToolApprovalPolicy ?? getDesktopMcpToolApprovalPolicy,
      getMcpToolApprovalEvidence: 'getMcpToolApprovalEvidence' in opts
        ? opts.getMcpToolApprovalEvidence
        : getDesktopMcpToolApprovalEvidence,
      preparePiExtraSpawnConfig: opts.preparePiExtraSpawnConfig,
      ...(opts.openHostModelProxy ? { openHostModelProxy: opts.openHostModelProxy } : {}),
      ...(opts.supportsByokModelRelay ? { supportsByokModelRelay: true } : {}),
      ...(opts.verificationForTask ? { verificationForTask: opts.verificationForTask } : {}),
      ...(opts.resolveStartFastMode ? { resolveStartFastMode: opts.resolveStartFastMode } : {}),
      spawnHarness: (key, options) => (options ? registry.spawn(key, options) : registry.spawn(key)),
      resolveHarnessDisplayName: (key) => registry.list().find((item) => item.key === key)?.name ?? null,
      onActivity: opts.onActivity ?? ((key, accountDir) => recordPluginHarnessActivity(key, accountDir)),
      observeEngineTurn: opts.observeEngineTurn,
    });
    const wrapped = opts.wrapAgent ? opts.wrapAgent(agent) : withPluginEngineAccounts(agent);
    registered = opts.maker.registerAgent('acp', wrapped);
    if (registered) opts.logger.info('plugin engine registered', { harnesses: list.length });
  };
  sync(registry.list());
  return registry.onChange(sync);
}
