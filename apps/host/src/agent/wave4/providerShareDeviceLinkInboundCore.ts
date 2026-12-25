import type { Maker, StartSessionOptions } from '@cindy/maker-core';
import type {
  InboundDispatchPorts,
  ProviderShareAccessPort,
  RemoteAgentHandler,
} from '../../../../desktop/src/main/device-link/dispatch.js';
import type {
  RemoteAgentHost,
  RemoteAgentHostDeps,
} from '../../../../desktop/src/main/remote-agent/host/runHost.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { HostBuiltinRemoteHosting } from '../remote-agent-builtin-hosting.js';

export const PROVIDER_SHARE_DEVICE_LINK_INBOUND_CORE_NOTES = {
  role: '把 createHostDeviceLink 内部生命周期端口（current/assertCurrent/refuseWhileHeld/businessWriteHold/isNormalControllerAuthorized/pluginEngines/builtin）与属主激活侧（owner.compose/deviceLink/attachRunHost）桥接起来，使设备链路只建一份唯一 RemoteAgentHost。',
  failClosed: '桥接在绑定设备链路前、设备链路销毁后或桥接关闭后一律 fail-closed：current 返回 false、businessWriteHold 返回 true、授权返回 false、写前断言与处理器直接拒绝、委托端口返回空值。',
  singleHost: '同一时刻只允许一个未销毁的设备链路绑定与一份唯一 RemoteAgentHost；重复绑定或重复挂载不同运行主机立刻拒绝；销毁后自动解绑 runHost 并允许新设备链路重建绑定。',
} as const;

export const DELEGATION_DISPATCH_PORT_NAMES = Object.freeze([
  'delegatedProviderShareGuestAccess',
  'locallyProvenProviderShareDelegation',
  'delegatedProviderShareLeases',
  'invalidateProviderShareDelegation',
] as const);

export type DelegationDispatchPortName = (typeof DELEGATION_DISPATCH_PORT_NAMES)[number];
export type DeviceLinkShareDelegationPorts = Required<Pick<InboundDispatchPorts, DelegationDispatchPortName>>;
export type DeviceLinkShareDelegationHoldClasses = Readonly<Record<DelegationDispatchPortName, 'read'>>;

export type DeviceLinkShareRemoteAgentHostDeps = Pick<
  RemoteAgentHostDeps,
  | 'isAgentAvailable'
  | 'startHosted'
  | 'forkHosted'
  | 'pluginEngines'
  | 'managedSkills'
  | 'isControllerAuthorized'
  | 'controllerTrust'
  | 'withPollAuthorizationSnapshot'
  | 'providerAccess'
  | 'bindGuestProviderRoute'
  | 'captureGuestExecution'
  | 'reshare'
  | 'bindOwnerProviderRoute'
  | 'ownerModelAllowed'
  | 'readHostedSessionProvider'
  | 'purgeHostedTranscripts'
  | 'settleContextWindowBudget'
>;

export interface DeviceLinkShareInboundPluginEngines {
  getMaker(): Pick<Maker, 'startHostedAgentSession'> | null;
  supportsHostToolsOnly(providerId: string): boolean;
  isOffered(providerId: string, model?: string): boolean;
  managedSkills?(): Promise<Array<{ command: string; dir: string }>>;
}

export interface DeviceLinkShareInboundHostPorts {
  current(): boolean;
  assertCurrent(): void;
  refuseWhileHeld(): void;
  businessWriteHold(): boolean;
  assertAccepting?(): void;
  isNormalControllerAuthorized(controller: string): boolean;
  readonly pluginEngines: DeviceLinkShareInboundPluginEngines;
  readonly builtin?: HostBuiltinRemoteHosting;
}

export interface DeviceLinkShareInboundOwnerDeviceLinkPorts {
  readonly providerShareAccess: ProviderShareAccessPort;
  readonly isControllerAuthorized: (controller: string) => boolean;
  readonly dispatchDelegationPorts: DeviceLinkShareDelegationPorts;
  readonly delegationPortHoldClasses: DeviceLinkShareDelegationHoldClasses;
  readonly remoteAgentHostDeps: DeviceLinkShareRemoteAgentHostDeps;
  createRemoteAgentHandler(host: RemoteAgentHost): RemoteAgentHandler;
}

export interface DeviceLinkShareInboundOwnerController {
  readonly deviceLink: DeviceLinkShareInboundOwnerDeviceLinkPorts;
  attachRunHost(host: RemoteAgentHost | null): void;
  syncAccess?(options?: { readonly force?: boolean }): Promise<unknown>;
  syncGeneration?(): Promise<unknown>;
}

export interface DeviceLinkShareInboundBinding {
  readonly providerShareAccess: ProviderShareAccessPort;
  readonly dispatchDelegationPorts: DeviceLinkShareDelegationPorts;
  readonly delegationPortHoldClasses: DeviceLinkShareDelegationHoldClasses;
  readonly remoteAgentHostDeps: DeviceLinkShareRemoteAgentHostDeps;
  createRemoteAgentHandler(host: RemoteAgentHost): RemoteAgentHandler;
  attachRunHost(host: RemoteAgentHost | null): void;
  onAccessChanged(): void;
  dispose(): void;
}

export type DeviceLinkShareInboundSeam = (
  host: DeviceLinkShareInboundHostPorts,
) => DeviceLinkShareInboundBinding | null;

export interface ProviderShareDeviceLinkInboundBridgeOptions {
  readonly pluginRemoteUse: {
    isOfferedToGuests(providerId: string): boolean;
    isModelTurnedOff(providerId: string, model?: string): boolean;
  };
  readonly guestHosting?: {
    getMaker(): Pick<Maker, 'startHostedAgentSession'> | null;
    createFastModePolicy?(
      hostSessionId: string,
      providerId: () => string | null | undefined,
      requireGroupPolicy?: boolean,
    ): StartSessionOptions['fastModePolicy'] | undefined;
  } | null;
  readonly startGuestHosted?: RemoteAgentHostDeps['startHosted'];
  remoteModels?(providerId: string): string[] | null;
  now?: () => number;
}

interface ActiveBindingToken {
  readonly id: number;
  readonly host: DeviceLinkShareInboundHostPorts;
  readonly owner: DeviceLinkShareInboundOwnerController;
  attachedHost: RemoteAgentHost | null;
  disposed: boolean;
}

function notBound(message = 'Device link share guest inbound host is not bound'): never {
  throwIpcError('PRECONDITION_FAILED', message);
}

function builtinUnavailable(): never {
  throw new Error('[REMOTE_AGENT_UNSUPPORTED] Built-in remote agent hosting is not available on Node Host');
}

function validateHostPorts(host: DeviceLinkShareInboundHostPorts): void {
  if (
    !host
    || typeof host.current !== 'function'
    || typeof host.assertCurrent !== 'function'
    || typeof host.refuseWhileHeld !== 'function'
    || typeof host.businessWriteHold !== 'function'
    || typeof host.isNormalControllerAuthorized !== 'function'
    || !host.pluginEngines
    || typeof host.pluginEngines.getMaker !== 'function'
    || typeof host.pluginEngines.supportsHostToolsOnly !== 'function'
    || typeof host.pluginEngines.isOffered !== 'function'
  ) {
    throwIpcError('PRECONDITION_FAILED', 'Device link share guest inbound requires complete host ports');
  }
}

function validateOwnerController(owner: DeviceLinkShareInboundOwnerController): DeviceLinkShareDelegationHoldClasses {
  const dl = owner?.deviceLink;
  if (
    !dl
    || typeof owner.attachRunHost !== 'function'
    || !dl.providerShareAccess
    || typeof dl.providerShareAccess.guestAccess !== 'function'
    || typeof dl.isControllerAuthorized !== 'function'
    || !dl.dispatchDelegationPorts
    || !dl.delegationPortHoldClasses
    || !dl.remoteAgentHostDeps
    || typeof dl.createRemoteAgentHandler !== 'function'
  ) {
    throwIpcError('PRECONDITION_FAILED', 'Device link share guest inbound requires complete owner activation ports');
  }
  const holdClasses: Record<string, 'read'> = {};
  for (const name of DELEGATION_DISPATCH_PORT_NAMES) {
    if (typeof dl.dispatchDelegationPorts[name] !== 'function') {
      throwIpcError('PRECONDITION_FAILED', `Missing share delegation dispatch port: ${name}`);
    }
    if (dl.delegationPortHoldClasses[name] !== 'read') {
      throwIpcError('PRECONDITION_FAILED', `Invalid share delegation hold class for ${name}`);
    }
    holdClasses[name] = 'read';
  }
  return Object.freeze(holdClasses) as DeviceLinkShareDelegationHoldClasses;
}

export function createProviderShareDeviceLinkInboundCore(
  options: ProviderShareDeviceLinkInboundBridgeOptions,
) {
  let closed = false;
  let generation = 0;
  let activeBinding: ActiveBindingToken | null = null;

  const liveHost = (): DeviceLinkShareInboundHostPorts | null => {
    if (closed || !activeBinding || activeBinding.disposed) return null;
    return activeBinding.host;
  };

  const builtinProxy: HostBuiltinRemoteHosting = {
    isAgentAvailable: kind => liveHost()?.builtin?.isAgentAvailable(kind) ?? false,
    startHosted: async input => {
      const host = liveHost();
      if (!host) notBound();
      if (!host.builtin) builtinUnavailable();
      return host.builtin.startHosted(input);
    },
    forkHosted: async (kind, forkOptions) => {
      const host = liveHost();
      if (!host) notBound();
      if (!host.builtin) builtinUnavailable();
      return host.builtin.forkHosted(kind, forkOptions);
    },
    bindOwnerProviderRoute: (hostSessionId, providerId, allowsModel) => {
      const host = liveHost();
      if (!host) notBound();
      if (!host.builtin) builtinUnavailable();
      return host.builtin.bindOwnerProviderRoute(hostSessionId, providerId, allowsModel);
    },
    ownerModelAllowed: (hostSessionId, providerId, kind, model) => {
      const host = liveHost();
      return host?.builtin ? host.builtin.ownerModelAllowed(hostSessionId, providerId, kind, model) : false;
    },
    readHostedSessionProvider: hostSessionId => {
      const host = liveHost();
      return host?.builtin ? host.builtin.readHostedSessionProvider(hostSessionId) : null;
    },
    purgeHostedTranscripts: async (hostSessionIds, nativeIds) => {
      const host = liveHost();
      if (!host) notBound();
      if (!host.builtin) builtinUnavailable();
      return host.builtin.purgeHostedTranscripts(hostSessionIds, nativeIds);
    },
    providerAccess: {
      resolve: async (...args) => {
        const host = liveHost();
        if (!host?.builtin) return null;
        return host.builtin.providerAccess.resolve(...args);
      },
      isAllowed: (...args) => {
        const host = liveHost();
        return host?.builtin ? host.builtin.providerAccess.isAllowed(...args) : false;
      },
      models: async (...args) => {
        const host = liveHost();
        if (!host?.builtin?.providerAccess.models) return [];
        return host.builtin.providerAccess.models(...args);
      },
      restricted: (...args) => {
        const host = liveHost();
        if (!host?.builtin?.providerAccess.restricted) return true;
        return host.builtin.providerAccess.restricted(...args);
      },
    },
    settleContextWindowBudget: (...args) => {
      const host = liveHost();
      if (!host) notBound();
      if (!host.builtin?.settleContextWindowBudget) return null;
      return host.builtin.settleContextWindowBudget(...args);
    },
  };

  const inboundDeps = {
    current: () => liveHost()?.current() ?? false,
    assertCurrent: () => {
      const host = liveHost();
      if (!host) notBound();
      host.assertCurrent();
    },
    refuseWhileHeld: () => {
      const host = liveHost();
      if (!host) notBound();
      host.refuseWhileHeld();
    },
    businessWriteHold: () => {
      const host = liveHost();
      return host ? host.businessWriteHold() : true;
    },
    assertAccepting: () => {
      const host = liveHost();
      if (!host) notBound();
      host.assertAccepting?.();
    },
    isControllerAuthorized: (controller: string) => {
      const host = liveHost();
      return host ? host.isNormalControllerAuthorized(controller) : false;
    },
    ...(options.remoteModels ? { remoteModels: options.remoteModels } : {}),
    pluginEngines: {
      getMaker: () => liveHost()?.pluginEngines.getMaker() ?? null,
      supportsHostToolsOnly: (providerId: string) => liveHost()?.pluginEngines.supportsHostToolsOnly(providerId) ?? false,
      isOffered: (providerId: string, model?: string) => liveHost()?.pluginEngines.isOffered(providerId, model) ?? false,
      managedSkills: async () => {
        const host = liveHost();
        if (!host?.pluginEngines.managedSkills) return [];
        return host.pluginEngines.managedSkills();
      },
    },
    pluginRemoteUse: options.pluginRemoteUse,
    builtin: builtinProxy,
    ...(options.guestHosting !== undefined ? { guestHosting: options.guestHosting } : {}),
    ...(options.startGuestHosted ? { startGuestHosted: options.startGuestHosted } : {}),
    ...(options.now ? { now: options.now } : {}),
  };

  function disposeToken(token: ActiveBindingToken): void {
    if (token.disposed) return;
    token.disposed = true;
    if (activeBinding === token) activeBinding = null;
    if (token.attachedHost !== null) {
      token.attachedHost = null;
      token.owner.attachRunHost(null);
    }
  }

  function createSeam(owner: DeviceLinkShareInboundOwnerController): DeviceLinkShareInboundSeam {
    const validatedHoldClasses = validateOwnerController(owner);
    return (host: DeviceLinkShareInboundHostPorts): DeviceLinkShareInboundBinding | null => {
      if (closed) return null;
      validateHostPorts(host);
      if (activeBinding && !activeBinding.disposed) {
        throwIpcError('PRECONDITION_FAILED', 'Device link share guest inbound already has an active host binding');
      }
      const token: ActiveBindingToken = {
        id: ++generation,
        host,
        owner,
        attachedHost: null,
        disposed: false,
      };
      activeBinding = token;

      const isTokenActive = () => !closed && !token.disposed && activeBinding === token;
      const dl = owner.deviceLink;
      const baseAccess = dl.providerShareAccess;
      const baseDelegation = dl.dispatchDelegationPorts;
      const baseHostDeps = dl.remoteAgentHostDeps;
      const hasBuiltin = Boolean(host.builtin);
      const hasSettleBudget = Boolean(host.builtin?.settleContextWindowBudget);
      const hasManagedSkills = Boolean(host.pluginEngines.managedSkills);

      const providerShareAccess: ProviderShareAccessPort = {
        guestAccess: controller => (isTokenActive() ? baseAccess.guestAccess(controller) : null),
        catalogGuestAccess: controller => (isTokenActive()
          ? (baseAccess.catalogGuestAccess ? baseAccess.catalogGuestAccess(controller) : baseAccess.guestAccess(controller))
          : null),
        denial: controller => (isTokenActive()
          ? (baseAccess.denial ? baseAccess.denial(controller) : null)
          : 'host-not-running'),
        ensureKnown: async controller => {
          if (!isTokenActive()) return;
          await baseAccess.ensureKnown(controller);
        },
        hasShares: () => (isTokenActive() ? baseAccess.hasShares() : false),
        ...(baseAccess.modelAllowed ? {
          modelAllowed: (controller, providerId, model) =>
            (isTokenActive() ? baseAccess.modelAllowed!(controller, providerId, model) : false),
        } : {}),
        ...(baseAccess.hasExplicitModelSelection ? {
          hasExplicitModelSelection: (controller, providerId) =>
            (isTokenActive() ? baseAccess.hasExplicitModelSelection!(controller, providerId) : false),
        } : {}),
        ...(baseAccess.remoteModels ? {
          remoteModels: providerId => (isTokenActive() ? baseAccess.remoteModels!(providerId) : null),
        } : {}),
        ...(baseAccess.insights ? {
          insights: (controller, request) => {
            if (!isTokenActive()) notBound();
            return baseAccess.insights!(controller, request);
          },
        } : {}),
        ...(baseAccess.insightsCurrent ? {
          insightsCurrent: (controller, result) =>
            (isTokenActive() ? baseAccess.insightsCurrent!(controller, result) : false),
        } : {}),
        ...(baseAccess.agentNetLink ? {
          agentNetLink: (controller, request) => {
            if (!isTokenActive()) notBound();
            return baseAccess.agentNetLink!(controller, request);
          },
        } : {}),
        ...(baseAccess.refreshPluginEngine ? {
          refreshPluginEngine: providerId => {
            if (!isTokenActive()) return;
            baseAccess.refreshPluginEngine!(providerId);
          },
        } : {}),
        ...(baseAccess.revision ? {
          revision: () => (isTokenActive() ? baseAccess.revision!() : -token.id),
        } : {}),
      };

      const dispatchDelegationPorts: DeviceLinkShareDelegationPorts = {
        delegatedProviderShareGuestAccess: controller =>
          (isTokenActive() ? baseDelegation.delegatedProviderShareGuestAccess(controller) : null),
        locallyProvenProviderShareDelegation: controller =>
          (isTokenActive() ? baseDelegation.locallyProvenProviderShareDelegation(controller) : false),
        delegatedProviderShareLeases: () =>
          (isTokenActive() ? baseDelegation.delegatedProviderShareLeases() : []),
        invalidateProviderShareDelegation: (...args) => {
          if (!isTokenActive()) return;
          baseDelegation.invalidateProviderShareDelegation(...args);
        },
      };

      const remoteAgentHostDeps: DeviceLinkShareRemoteAgentHostDeps = {
        isAgentAvailable: kind => (isTokenActive() && hasBuiltin ? baseHostDeps.isAgentAvailable(kind) : false),
        startHosted: input => {
          if (!isTokenActive()) notBound();
          return baseHostDeps.startHosted(input);
        },
        ...(hasBuiltin && baseHostDeps.forkHosted ? {
          forkHosted: (kind, forkOptions) => {
            if (!isTokenActive()) notBound();
            return baseHostDeps.forkHosted!(kind, forkOptions);
          },
        } : {}),
        ...(hasBuiltin && baseHostDeps.bindOwnerProviderRoute ? {
          bindOwnerProviderRoute: (...args) => {
            if (!isTokenActive()) notBound();
            return baseHostDeps.bindOwnerProviderRoute!(...args);
          },
        } : {}),
        ...(hasBuiltin && baseHostDeps.ownerModelAllowed ? {
          ownerModelAllowed: (...args) => (isTokenActive() ? baseHostDeps.ownerModelAllowed!(...args) : false),
        } : {}),
        ...(hasBuiltin && baseHostDeps.readHostedSessionProvider ? {
          readHostedSessionProvider: (...args) => (isTokenActive() ? baseHostDeps.readHostedSessionProvider!(...args) : null),
        } : {}),
        ...(hasBuiltin && baseHostDeps.purgeHostedTranscripts ? {
          purgeHostedTranscripts: async (...args) => {
            if (!isTokenActive()) notBound();
            return baseHostDeps.purgeHostedTranscripts!(...args);
          },
        } : {}),
        ...(hasSettleBudget && baseHostDeps.settleContextWindowBudget ? {
          settleContextWindowBudget: (...args) => {
            if (!isTokenActive()) notBound();
            return baseHostDeps.settleContextWindowBudget!(...args);
          },
        } : {}),
        pluginEngines: baseHostDeps.pluginEngines ? {
          ...baseHostDeps.pluginEngines,
          canUse: controller => (isTokenActive() ? (baseHostDeps.pluginEngines!.canUse?.(controller) ?? false) : false),
          ...(baseHostDeps.pluginEngines.supportsHostToolsOnly ? {
            supportsHostToolsOnly: providerId =>
              (isTokenActive() ? baseHostDeps.pluginEngines!.supportsHostToolsOnly!(providerId) : false),
          } : {}),
          isOffered: (providerId, controller, model) =>
            (isTokenActive() ? baseHostDeps.pluginEngines!.isOffered(providerId, controller, model) : false),
          ...(baseHostDeps.pluginEngines.assertBudget ? {
            assertBudget: (providerId, controller) => {
              if (!isTokenActive()) notBound();
              baseHostDeps.pluginEngines!.assertBudget!(providerId, controller);
            },
          } : {}),
          start: input => {
            if (!isTokenActive()) notBound();
            return baseHostDeps.pluginEngines!.start(input);
          },
        } : undefined,
        ...(hasManagedSkills && baseHostDeps.managedSkills ? {
          managedSkills: async () => (isTokenActive() ? baseHostDeps.managedSkills!() : []),
        } : {}),
        isControllerAuthorized: controller => (isTokenActive() ? baseHostDeps.isControllerAuthorized(controller) : false),
        controllerTrust: baseHostDeps.controllerTrust,
        ...(baseHostDeps.withPollAuthorizationSnapshot ? {
          withPollAuthorizationSnapshot: baseHostDeps.withPollAuthorizationSnapshot,
        } : {}),
        ...(baseHostDeps.providerAccess ? {
          providerAccess: {
            resolve: async (...args) => {
              if (!isTokenActive()) return null;
              const resolved = await baseHostDeps.providerAccess!.resolve(...args);
              return isTokenActive() ? resolved : null;
            },
            isAllowed: (...args) => (isTokenActive() ? baseHostDeps.providerAccess!.isAllowed(...args) : false),
            ...(baseHostDeps.providerAccess.models ? {
              models: async (...args) => {
                if (!isTokenActive()) return [];
                const list = await baseHostDeps.providerAccess!.models!(...args);
                return isTokenActive() ? list : [];
              },
            } : {}),
            ...(baseHostDeps.providerAccess.restricted ? {
              restricted: (...args) => (isTokenActive() ? baseHostDeps.providerAccess!.restricted!(...args) : true),
            } : {}),
          },
        } : {}),
        ...(baseHostDeps.bindGuestProviderRoute ? {
          bindGuestProviderRoute: async input => {
            if (!isTokenActive()) return null;
            const bound = await baseHostDeps.bindGuestProviderRoute!({
              ...input,
              isCurrent: () => isTokenActive() && input.isCurrent(),
            });
            if (!bound) return null;
            if (!isTokenActive()) {
              bound.release();
              return null;
            }
            return {
              ...bound,
              ...(bound.allowsModel ? {
                allowsModel: async model =>
                  isTokenActive() && await bound.allowsModel!(model) === true && isTokenActive(),
              } : {}),
            };
          },
        } : {}),
        ...(baseHostDeps.captureGuestExecution ? {
          captureGuestExecution: controller => {
            if (!isTokenActive()) notBound();
            const captured = baseHostDeps.captureGuestExecution!(controller);
            return {
              current: () => isTokenActive() && captured.current(),
              recordGuestUsage: (...args) => {
                if (!isTokenActive()) notBound();
                captured.recordGuestUsage(...args);
              },
            };
          },
        } : {}),
        ...(baseHostDeps.reshare ? {
          reshare: {
            ...baseHostDeps.reshare,
            ...(baseHostDeps.reshare.canUse ? {
              canUse: (...args) => (isTokenActive() ? baseHostDeps.reshare!.canUse!(...args) : false),
            } : {}),
            sync: async (...args) => {
              if (!isTokenActive()) notBound();
              return baseHostDeps.reshare!.sync(...args);
            },
            allows: (...args) => (isTokenActive() ? baseHostDeps.reshare!.allows(...args) : false),
          },
        } : {}),
      };

      return {
        providerShareAccess,
        dispatchDelegationPorts,
        delegationPortHoldClasses: validatedHoldClasses,
        remoteAgentHostDeps,
        createRemoteAgentHandler(runHost) {
          if (!isTokenActive()) notBound();
          const handler = dl.createRemoteAgentHandler(runHost);
          return {
            ...handler,
            handle: async (controller, raw) => {
              if (!isTokenActive()) notBound();
              return handler.handle(controller, raw);
            },
            ...(handler.purgeControllers ? {
              purgeControllers: async (match, requireComplete) => {
                if (!isTokenActive()) notBound();
                return handler.purgeControllers!(match, requireComplete);
              },
            } : {}),
          };
        },
        attachRunHost(runHost) {
          if (runHost === null) {
            if (token.attachedHost !== null) {
              token.attachedHost = null;
              owner.attachRunHost(null);
            }
            return;
          }
          if (!isTokenActive()) notBound();
          if (token.attachedHost !== null && token.attachedHost !== runHost) {
            throwIpcError('PRECONDITION_FAILED', 'Device link share guest inbound already has an attached runHost');
          }
          owner.attachRunHost(runHost);
          token.attachedHost = runHost;
        },
        onAccessChanged() {
          if (!isTokenActive()) return;
          void owner.syncAccess?.().catch(() => undefined);
        },
        dispose() {
          disposeToken(token);
        },
      };
    };
  }

  function close(): void {
    closed = true;
    if (activeBinding) {
      disposeToken(activeBinding);
    }
  }

  function state() {
    return Object.freeze({
      closed,
      bound: activeBinding !== null && !activeBinding.disposed,
      runHostAttached: activeBinding !== null && !activeBinding.disposed && activeBinding.attachedHost !== null,
      generation,
    });
  }

  return {
    inboundDeps,
    createSeam,
    close,
    state,
  };
}

export type ProviderShareDeviceLinkInboundBridge = ReturnType<typeof createProviderShareDeviceLinkInboundCore>;
