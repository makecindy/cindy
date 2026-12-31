import type { InboundDispatchPorts, ProviderShareAccessPort, RemoteAgentHandler } from '../../../desktop/src/main/device-link/dispatch.js';
import type { RemoteAgentHost, RemoteAgentHostDeps } from '../../../desktop/src/main/remote-agent/host/runHost.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostBuiltinRemoteHosting } from '../agent/remote-agent-builtin-hosting.js';
import type { HostDeviceLinkPorts } from '../device-link.js';

export const HOST_PROVIDER_SHARE_OWNER_DEVICE_LINK_NOTES = {
  ownership: '显式收口 deviceLink 端口包与包外 attachRunHost/syncAccess/syncGeneration，并为每次设备链路绑定分配单调代次令牌，保证旧代次迟到关闭或重复解绑绝不误解绑新代次 runHost。',
  rebuild: '设备链路断连重建或交叠重连时，新代次接管前先安全退役旧绑定并解除旧代次对属主控制器的挂载；构造回滚或关闭后严格 fail-closed。',
} as const;

type DelegationPort = 'delegatedProviderShareGuestAccess' | 'locallyProvenProviderShareDelegation'
  | 'delegatedProviderShareLeases' | 'invalidateProviderShareDelegation';

export interface HostDeviceLinkGuestInboundHostPorts {
  current(): boolean;
  assertCurrent(): void;
  refuseWhileHeld(): void;
  businessWriteHold(): boolean;
  assertAccepting?(): void;
  isNormalControllerAuthorized(controller: string): boolean;
  readonly pluginEngines: NonNullable<HostDeviceLinkPorts['remoteAgentPluginEngines']>;
  readonly builtin?: HostBuiltinRemoteHosting;
}

export interface HostDeviceLinkGuestInboundBinding {
  readonly providerShareAccess: ProviderShareAccessPort;
  readonly dispatchDelegationPorts: Required<Pick<InboundDispatchPorts, DelegationPort>>;
  readonly delegationPortHoldClasses: Readonly<Record<DelegationPort, 'read'>>;
  readonly remoteAgentHostDeps: Pick<RemoteAgentHostDeps,
    | 'isAgentAvailable' | 'startHosted' | 'forkHosted' | 'pluginEngines' | 'managedSkills' | 'isControllerAuthorized' | 'controllerTrust'
    | 'withPollAuthorizationSnapshot' | 'providerAccess' | 'bindGuestProviderRoute' | 'captureGuestExecution' | 'reshare' | 'groupRelay'
    | 'canSwitchLocalAccount' | 'directGuestExecution' | 'bindOwnerProviderRoute' | 'ownerModelAllowed' | 'readHostedSessionProvider'
    | 'purgeHostedTranscripts' | 'settleContextWindowBudget'>;
  createRemoteAgentHandler(host: RemoteAgentHost): RemoteAgentHandler;
  attachRunHost(host: RemoteAgentHost | null): void;
  onAccessChanged?(): void;
  dispose?(): void;
}

export type HostDeviceLinkGuestInboundSeam = (host: HostDeviceLinkGuestInboundHostPorts) => HostDeviceLinkGuestInboundBinding | null;

export interface HostOwnerDeviceLinkController<TDeviceLink = unknown> {
  readonly deviceLink: TDeviceLink;
  attachRunHost(host: RemoteAgentHost | null): void;
  syncAccess?(options?: { readonly force?: boolean }): Promise<unknown>;
  syncGeneration?(): Promise<unknown>;
}

export interface HostProviderShareOwnerDeviceLinkAdapterDeps<
  TDeviceLink,
  TOwner extends HostOwnerDeviceLinkController<TDeviceLink>,
> {
  readonly owner: TOwner;
  createSeam(owner: HostOwnerDeviceLinkController<TDeviceLink>): HostDeviceLinkGuestInboundSeam;
}

export interface HostProviderShareOwnerDeviceLinkAdapterState {
  readonly closed: boolean;
  readonly generation: number;
  readonly bound: boolean;
  readonly attached: boolean;
}

interface ActiveGenerationBinding {
  readonly generation: number;
  disposed: boolean;
  dispose(): void;
}

function staleGeneration(message = 'Stale device link share guest inbound generation'): never {
  throwIpcError('PRECONDITION_FAILED', message);
}

export function createHostProviderShareOwnerDeviceLinkAdapter<
  TDeviceLink,
  TOwner extends HostOwnerDeviceLinkController<TDeviceLink>,
>(
  deps: HostProviderShareOwnerDeviceLinkAdapterDeps<TDeviceLink, TOwner>,
) {
  if (
    !deps
    || !deps.owner
    || !deps.owner.deviceLink
    || typeof deps.owner.attachRunHost !== 'function'
    || (deps.owner.syncAccess !== undefined && typeof deps.owner.syncAccess !== 'function')
    || (deps.owner.syncGeneration !== undefined && typeof deps.owner.syncGeneration !== 'function')
    || typeof deps.createSeam !== 'function'
  ) {
    throw new Error('Host share owner device-link adapter requires owner (deviceLink + attachRunHost) and createSeam');
  }

  const { owner, createSeam } = deps;
  let closed = false;
  let currentGeneration = 0;
  let activeAttachment: { readonly generation: number; readonly host: RemoteAgentHost } | null = null;
  let activeBinding: ActiveGenerationBinding | null = null;
  let pendingDispose: (() => void) | null = null;

  function detachIfOwned(generation: number): void {
    if (!activeAttachment || activeAttachment.generation !== generation) return;
    owner.attachRunHost(null);
    if (activeAttachment?.generation === generation) {
      activeAttachment = null;
    }
  }

  function flushPendingCleanup(): void {
    if (pendingDispose) {
      const retryDispose = pendingDispose;
      retryDispose();
      if (pendingDispose === retryDispose) {
        pendingDispose = null;
      }
    }
    if (activeAttachment !== null) {
      detachIfOwned(activeAttachment.generation);
    }
  }

  const seam: HostDeviceLinkGuestInboundSeam = (hostPorts: HostDeviceLinkGuestInboundHostPorts) => {
    if (closed) return null;
    if (activeBinding && !activeBinding.disposed) {
      activeBinding.dispose();
    }
    flushPendingCleanup();

    const generation = ++currentGeneration;
    let disposed = false;

    const guardedOwner: HostOwnerDeviceLinkController<TDeviceLink> = {
      deviceLink: owner.deviceLink,
      attachRunHost(runHost: RemoteAgentHost | null) {
        if (runHost === null) {
          detachIfOwned(generation);
          return;
        }
        if (closed || disposed || generation !== currentGeneration) {
          staleGeneration();
        }
        const previous = activeAttachment;
        activeAttachment = { generation, host: runHost };
        try {
          owner.attachRunHost(runHost);
        } catch (error) {
          if (activeAttachment?.generation === generation && activeAttachment.host === runHost) {
            activeAttachment = previous;
          }
          throw error;
        }
      },
      ...(owner.syncAccess ? {
        syncAccess: (options?: { readonly force?: boolean }) => {
          if (closed || disposed || generation !== currentGeneration) {
            return Promise.resolve();
          }
          return owner.syncAccess!(options);
        },
      } : {}),
      ...(owner.syncGeneration ? {
        syncGeneration: () => {
          if (closed || disposed || generation !== currentGeneration) {
            return Promise.resolve();
          }
          return owner.syncGeneration!();
        },
      } : {}),
    };

    const innerSeam = createSeam(guardedOwner);
    const raw = innerSeam(hostPorts);
    if (!raw) return null;

    const retryRawDispose = raw.dispose ? () => { raw.dispose!(); } : null;

    const disposeGeneration = (): void => {
      if (
        disposed
        && (!activeAttachment || activeAttachment.generation !== generation)
        && (retryRawDispose === null || pendingDispose !== retryRawDispose)
      ) {
        return;
      }
      disposed = true;
      if (activeBinding?.generation === generation) {
        activeBinding = null;
      }
      if (retryRawDispose) {
        pendingDispose = retryRawDispose;
        retryRawDispose();
        if (pendingDispose === retryRawDispose) {
          pendingDispose = null;
        }
      }
      detachIfOwned(generation);
    };

    const entry: ActiveGenerationBinding = {
      generation,
      get disposed() {
        return disposed;
      },
      set disposed(value: boolean) {
        disposed = value;
      },
      dispose: disposeGeneration,
    };
    activeBinding = entry;

    const binding: HostDeviceLinkGuestInboundBinding = {
      providerShareAccess: raw.providerShareAccess,
      dispatchDelegationPorts: raw.dispatchDelegationPorts,
      delegationPortHoldClasses: raw.delegationPortHoldClasses,
      remoteAgentHostDeps: raw.remoteAgentHostDeps,
      createRemoteAgentHandler(host: RemoteAgentHost) {
        if (closed || disposed || generation !== currentGeneration) {
          staleGeneration();
        }
        return raw.createRemoteAgentHandler(host);
      },
      attachRunHost(host: RemoteAgentHost | null) {
        if (host === null) {
          if (disposed || generation !== currentGeneration) {
            return;
          }
          try {
            raw.attachRunHost(null);
          } catch (error) {
            disposed = true;
            if (activeBinding?.generation === generation) {
              activeBinding = null;
            }
            if (retryRawDispose) {
              pendingDispose = retryRawDispose;
            }
            throw error;
          }
          detachIfOwned(generation);
          return;
        }
        if (closed || disposed || generation !== currentGeneration) {
          staleGeneration();
        }
        raw.attachRunHost(host);
      },
      onAccessChanged() {
        if (closed || disposed || generation !== currentGeneration) {
          return;
        }
        raw.onAccessChanged?.();
      },
      dispose: disposeGeneration,
    };

    return binding;
  };

  function close(): void {
    closed = true;
    if (activeBinding && !activeBinding.disposed) {
      activeBinding.dispose();
    }
    flushPendingCleanup();
  }

  function state(): HostProviderShareOwnerDeviceLinkAdapterState {
    return Object.freeze({
      closed,
      generation: currentGeneration,
      bound: activeBinding !== null && !activeBinding.disposed,
      attached: activeAttachment !== null,
    });
  }

  return {
    seam,
    close,
    state,
  };
}

export type HostProviderShareOwnerDeviceLinkAdapter = ReturnType<typeof createHostProviderShareOwnerDeviceLinkAdapter>;
