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
import { gateShareDirectExecution, type ShareDirectGuestExecution } from './providerShareDirectInboundGateCore.js';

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
  | 'groupRelay'
  | 'canSwitchLocalAccount'
  | 'directGuestExecution'
  | 'bindOwnerProviderRoute'
  | 'ownerModelAllowed'
  | 'readHostedSessionProvider'
  | 'purgeHostedTranscripts'
  | 'fastPolicy'
  | 'recordOwnerUsage'
  | 'settleContextWindowBudget'
  | 'getTextGenerator'
  | 'textAdmission'
  | 'textReservePercent'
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
    bindLocalGroupFastPolicy?(providerId: string, hostSessionId: string): Promise<void>;
  } | null;
  readonly startGuestHosted?: RemoteAgentHostDeps['startHosted'];
  readonly groupRelay?: RemoteAgentHostDeps['groupRelay'];
  readonly sharedGroupStatus?: RemoteAgentHandler['sharedGroupStatus'];
  readonly canSwitchLocalAccount?: RemoteAgentHostDeps['canSwitchLocalAccount'];
  readonly directGuestExecution?: ShareDirectGuestExecution;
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
  const pendingDetach = new Set<ActiveBindingToken>();
  const closedStaleHandles = new WeakSet<object>();

  const isTokenCurrent = (token: ActiveBindingToken | null): token is ActiveBindingToken =>
    token !== null && !closed && !token.disposed && activeBinding === token;

  const liveToken = (): ActiveBindingToken | null => (isTokenCurrent(activeBinding) ? activeBinding : null);

  const liveHost = (): DeviceLinkShareInboundHostPorts | null => liveToken()?.host ?? null;

  async function closeStaleHandleOnce(handle: unknown): Promise<void> {
    if (!handle || typeof handle !== 'object') return;
    if (closedStaleHandles.has(handle)) return;
    closedStaleHandles.add(handle);
    const closeFn = (handle as { close?: unknown }).close;
    if (typeof closeFn !== 'function') return;
    try {
      await (closeFn as () => Promise<unknown>).call(handle);
    } catch { }
  }

  const textAdmission = () => liveHost()?.builtin?.textAdmission ?? notBound();
  const builtinProxy: Required<Omit<HostBuiltinRemoteHosting, 'recordOwnerUsage'>> = {
    isAgentAvailable: kind => liveHost()?.builtin?.isAgentAvailable(kind) ?? false,
    startHosted: async input => {
      const token = liveToken();
      if (!token) notBound();
      if (!token.host.builtin) builtinUnavailable();
      const handle = await token.host.builtin.startHosted(input);
      if (!isTokenCurrent(token)) {
        await closeStaleHandleOnce(handle);
        notBound();
      }
      return handle;
    },
    forkHosted: async (kind, forkOptions) => {
      const token = liveToken();
      if (!token) notBound();
      if (!token.host.builtin) builtinUnavailable();
      const result = await token.host.builtin.forkHosted(kind, forkOptions);
      if (!isTokenCurrent(token)) notBound();
      return result;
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
      const token = liveToken();
      if (!token) notBound();
      if (!token.host.builtin) builtinUnavailable();
      await token.host.builtin.purgeHostedTranscripts(hostSessionIds, nativeIds);
      if (!isTokenCurrent(token)) notBound();
    },
    checkHostedReserve: async input => {
      const token = liveToken();
      if (!token?.host.builtin) return 'ok';
      const status = await token.host.builtin.checkHostedReserve(input);
      return isTokenCurrent(token) ? status : 'ok';
    },
    providerAccess: {
      resolve: async (...args) => {
        const token = liveToken();
        if (!token?.host.builtin) return null;
        const resolved = await token.host.builtin.providerAccess.resolve(...args);
        return isTokenCurrent(token) ? resolved : null;
      },
      isAllowed: (...args) => {
        const host = liveHost();
        return host?.builtin ? host.builtin.providerAccess.isAllowed(...args) : false;
      },
      models: async (...args) => {
        const token = liveToken();
        if (!token?.host.builtin?.providerAccess.models) return [];
        const list = await token.host.builtin.providerAccess.models(...args);
        return isTokenCurrent(token) ? list : [];
      },
      restricted: (...args) => {
        const host = liveHost();
        if (!host?.builtin?.providerAccess.restricted) return true;
        return host.builtin.providerAccess.restricted(...args);
      },
    },
    fastPolicy: async (controller, command) => {
      const token = liveToken();
      if (!token) notBound();
      const receive = token.host.builtin?.fastPolicy ?? builtinUnavailable();
      const result = await receive(controller, command);
      if (!isTokenCurrent(token)) notBound();
      return result;
    },
    settleContextWindowBudget: (...args) => {
      const host = liveHost();
      if (!host) notBound();
      if (!host.builtin?.settleContextWindowBudget) return null;
      return host.builtin.settleContextWindowBudget(...args);
    },
    getTextGenerator: () => liveHost()?.builtin?.getTextGenerator?.(),
    textAdmission: {
      holdGeneration: () => textAdmission().holdGeneration(),
      assertAccepting: () => textAdmission().assertAccepting(),
      assertWritable: () => textAdmission().assertWritable(),
    },
    textReservePercent: providerId => liveHost()?.builtin?.textReservePercent?.(providerId),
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
        const token = liveToken();
        if (!token?.host.pluginEngines.managedSkills) return [];
        const skills = await token.host.pluginEngines.managedSkills();
        return isTokenCurrent(token) ? skills : [];
      },
    },
    pluginRemoteUse: options.pluginRemoteUse,
    builtin: builtinProxy,
    ...(options.guestHosting !== undefined ? { guestHosting: options.guestHosting } : {}),
    ...(options.startGuestHosted ? { startGuestHosted: options.startGuestHosted } : {}),
    ...(options.groupRelay ? { groupRelay: options.groupRelay } : {}),
    ...(options.sharedGroupStatus ? { sharedGroupStatus: options.sharedGroupStatus } : {}),
    ...(options.canSwitchLocalAccount ? { canSwitchLocalAccount: options.canSwitchLocalAccount } : {}),
    ...(options.directGuestExecution ? { directGuestExecution: options.directGuestExecution } : {}),
    ...(options.now ? { now: options.now } : {}),
  };

  function detachTokenHost(token: ActiveBindingToken): void {
    if (token.attachedHost === null) {
      pendingDetach.delete(token);
      return;
    }
    pendingDetach.add(token);
    token.owner.attachRunHost(null);
    token.attachedHost = null;
    pendingDetach.delete(token);
  }

  function flushPendingDetaches(): void {
    let firstError: unknown;
    let hasError = false;
    for (const pending of [...pendingDetach]) {
      try {
        detachTokenHost(pending);
      } catch (error) {
        if (!hasError) {
          firstError = error;
          hasError = true;
        }
      }
    }
    if (hasError) throw firstError;
  }

  function disposeToken(token: ActiveBindingToken): void {
    token.disposed = true;
    if (activeBinding === token) activeBinding = null;
    detachTokenHost(token);
  }

  function createSeam(owner: DeviceLinkShareInboundOwnerController): DeviceLinkShareInboundSeam {
    const validatedHoldClasses = validateOwnerController(owner);
    return (host: DeviceLinkShareInboundHostPorts): DeviceLinkShareInboundBinding | null => {
      if (closed) return null;
      validateHostPorts(host);
      if (activeBinding && !activeBinding.disposed) {
        throwIpcError('PRECONDITION_FAILED', 'Device link share guest inbound already has an active host binding');
      }
      if (pendingDetach.size > 0) {
        flushPendingDetaches();
      }
      const token: ActiveBindingToken = {
        id: ++generation,
        host,
        owner,
        attachedHost: null,
        disposed: false,
      };
      activeBinding = token;

      const isTokenActive = () => isTokenCurrent(token);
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
          insights: async (controller, request) => {
            if (!isTokenActive()) notBound();
            const result = await baseAccess.insights!(controller, request);
            if (!isTokenActive()) notBound();
            return result;
          },
        } : {}),
        ...(baseAccess.insightsCurrent ? {
          insightsCurrent: (controller, result) =>
            (isTokenActive() ? baseAccess.insightsCurrent!(controller, result) : false),
        } : {}),
        ...(baseAccess.agentNetLink ? {
          agentNetLink: async (controller, request) => {
            if (!isTokenActive()) notBound();
            const result = await baseAccess.agentNetLink!(controller, request);
            if (!isTokenActive()) notBound();
            return result;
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
        startHosted: async input => {
          if (!isTokenActive()) notBound();
          const handle = await baseHostDeps.startHosted(input);
          if (!isTokenActive()) {
            await closeStaleHandleOnce(handle);
            notBound();
          }
          return handle;
        },
        ...(hasBuiltin && baseHostDeps.forkHosted ? {
          forkHosted: async (kind, forkOptions) => {
            if (!isTokenActive()) notBound();
            const result = await baseHostDeps.forkHosted!(kind, forkOptions);
            if (!isTokenActive()) notBound();
            return result;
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
            await baseHostDeps.purgeHostedTranscripts!(...args);
            if (!isTokenActive()) notBound();
          },
        } : {}),
        ...(host.builtin?.fastPolicy && baseHostDeps.fastPolicy ? {
          fastPolicy: async (controller, command) => {
            if (!isTokenActive()) notBound();
            const result = await baseHostDeps.fastPolicy!(controller, command);
            if (!isTokenActive()) notBound();
            return result;
          },
        } : {}),
        ...(host.builtin?.recordOwnerUsage ? { recordOwnerUsage: host.builtin.recordOwnerUsage } : {}),
        ...(hasSettleBudget && baseHostDeps.settleContextWindowBudget ? {
          settleContextWindowBudget: (...args) => {
            if (!isTokenActive()) notBound();
            return baseHostDeps.settleContextWindowBudget!(...args);
          },
        } : {}),
        ...(hasBuiltin ? {
          getTextGenerator: () => (isTokenActive() ? baseHostDeps.getTextGenerator?.() : undefined),
          textAdmission: baseHostDeps.textAdmission,
          textReservePercent: providerId => (isTokenActive() ? baseHostDeps.textReservePercent?.(providerId) : undefined),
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
          start: async input => {
            if (!isTokenActive()) notBound();
            const handle = await baseHostDeps.pluginEngines!.start(input);
            if (!isTokenActive()) {
              await closeStaleHandleOnce(handle);
              notBound();
            }
            return handle;
          },
        } : undefined,
        ...(hasManagedSkills && baseHostDeps.managedSkills ? {
          managedSkills: async () => {
            if (!isTokenActive()) return [];
            const skills = await baseHostDeps.managedSkills!();
            return isTokenActive() ? skills : [];
          },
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
              try { bound.release(); } catch { }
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
              const result = await baseHostDeps.reshare!.sync(...args);
              if (!isTokenActive()) notBound();
              return result;
            },
            allows: (...args) => (isTokenActive() ? baseHostDeps.reshare!.allows(...args) : false),
          },
        } : {}),
        ...(baseHostDeps.groupRelay ? {
          groupRelay: {
            plan: async input => {
              if (!isTokenActive()) return { kind: 'unavailable' };
              const result = await baseHostDeps.groupRelay!.plan(input);
              if (isTokenActive()) return result;
              if (result && result.kind !== 'unavailable') { try { result.load?.release(); } catch {} }
              return { kind: 'unavailable' };
            },
            connect: device => { if (!isTokenActive()) notBound(); return baseHostDeps.groupRelay!.connect(device); },
            ...(baseHostDeps.groupRelay.bindFastPolicy ? {
              bindFastPolicy: async input => { if (!isTokenActive()) notBound(); await baseHostDeps.groupRelay!.bindFastPolicy!(input); if (!isTokenActive()) notBound(); },
            } : {}),
            ...(baseHostDeps.groupRelay.canSwitchMemberAccount ? {
              canSwitchMemberAccount: async input => isTokenActive() && await baseHostDeps.groupRelay!.canSwitchMemberAccount!(input) === true && isTokenActive(),
            } : {}),
            ...(baseHostDeps.groupRelay.isMemberAllowed ? { isMemberAllowed: (...args) => isTokenActive() && baseHostDeps.groupRelay!.isMemberAllowed!(...args) } : {}),
            ...(baseHostDeps.groupRelay.isSwitchMemberCurrent ? { isSwitchMemberCurrent: (...args) => isTokenActive() && baseHostDeps.groupRelay!.isSwitchMemberCurrent!(...args) } : {}),
            ...(baseHostDeps.groupRelay.noteReshareDenied ? {
              noteReshareDenied: (...args) => { if (!isTokenActive()) notBound(); baseHostDeps.groupRelay!.noteReshareDenied!(...args); },
            } : {}),
            noteStartFailure: (...args) => isTokenActive() && baseHostDeps.groupRelay!.noteStartFailure(...args),
            noteRunFailure: (...args) => isTokenActive() && baseHostDeps.groupRelay!.noteRunFailure(...args),
            trackRun: (...args) => { if (!isTokenActive()) notBound(); return baseHostDeps.groupRelay!.trackRun(...args); },
            forget: async (device, key) => { if (!isTokenActive()) notBound(); await baseHostDeps.groupRelay!.forget(device, key); },
          },
        } : {}),
        ...(baseHostDeps.canSwitchLocalAccount ? {
          canSwitchLocalAccount: async input =>
            isTokenActive() && await baseHostDeps.canSwitchLocalAccount!(input) === true && isTokenActive(),
        } : {}),
        ...(baseHostDeps.directGuestExecution ? {
          directGuestExecution: gateShareDirectExecution(baseHostDeps.directGuestExecution as ShareDirectGuestExecution, {
            active: isTokenActive,
            assertActive() { if (!isTokenActive()) notBound(); },
          }),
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
              const result = await handler.handle(controller, raw);
              if (!isTokenActive()) notBound();
              return result;
            },
            ...(handler.purgeControllers ? {
              purgeControllers: async (match, requireComplete) => {
                if (!isTokenActive()) notBound();
                const result = await handler.purgeControllers!(match, requireComplete);
                if (!isTokenActive()) notBound();
                return result;
              },
            } : {}),
            ...(handler.sharedGroupStatus ? {
              sharedGroupStatus: async (providerId, guestController) => {
                if (!isTokenActive()) return null;
                const result = await handler.sharedGroupStatus!(providerId, guestController);
                return isTokenActive() ? result : null;
              },
            } : {}),
          };
        },
        attachRunHost(runHost) {
          if (runHost === null) {
            if (token.attachedHost !== null) {
              try {
                detachTokenHost(token);
              } catch (error) {
                token.disposed = true;
                if (activeBinding === token) activeBinding = null;
                throw error;
              }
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
    const prev = activeBinding;
    if (prev) {
      prev.disposed = true;
      activeBinding = null;
      if (prev.attachedHost !== null) pendingDetach.add(prev);
    }
    flushPendingDetaches();
  }

  function state() {
    return Object.freeze({
      closed,
      bound: activeBinding !== null && !activeBinding.disposed,
      runHostAttached: (activeBinding !== null && !activeBinding.disposed && activeBinding.attachedHost !== null)
        || pendingDetach.size > 0,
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
