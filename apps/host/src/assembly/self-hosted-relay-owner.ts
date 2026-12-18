import type { HostIpcHandlerContext, HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { RelayServerHandle } from '../../../../packages/device-link-relay/src/index.ts';
import { isDeviceLinkInvoke } from '../../../desktop/src/main/device-link/invoke-context.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createHostRelayOwner, type HostRelayOwnerPorts } from '../device-link/selfHostedRelayHostOwnerCore.js';
import type { RequestDocumentScope } from './request-document.js';
import { assembleHostRelayHost } from './self-hosted-relay-host.js';
import { assembleHostSelfHostedRelayState, type HostSelfHostedRelayAssemblyPorts } from './self-hosted-relay-state.js';

export interface HostRelayOwnerAssemblyPorts {
  profileDir: string;
  readOwnerStamp(): HostIpcOwnerStamp | null;
  isAppSessionBoundaryPending(): boolean;
  isHeldForDesktop(): boolean;
  profileHoldGeneration(): number;
  onHold(listener: () => void): () => void;
  captureDocument(ctx: HostIpcHandlerContext): RequestDocumentScope | null;
  remote?(): boolean;
  createHost?: HostRelayOwnerPorts<RelayServerHandle>['createHost'];
  log?: { info(message: string, fields?: Record<string, unknown>): void; warn(message: string, fields?: Record<string, unknown>): void };
}

export type HostRelayStateAssemblyPorts = Omit<HostSelfHostedRelayAssemblyPorts,
  'profileDir' | 'admission' | 'isHeldForDesktop' | 'captureDocument' | 'relayRuntime'>;

export function assembleHostRelayOwner(ports: HostRelayOwnerAssemblyPorts) {
  const log = ports.log;
  const owner = createHostRelayOwner<RelayServerHandle>({
    owner: ports.readOwnerStamp,
    ownerBoundaryPending: ports.isAppSessionBoundaryPending,
    holdGeneration: ports.profileHoldGeneration,
    isHeldForDesktop: ports.isHeldForDesktop,
    remote: ports.remote ?? isDeviceLinkInvoke,
    captureDocument: ctx => ports.captureDocument(ctx),
    createHost: ports.createHost ?? (input => assembleHostRelayHost({
      profileDir: ports.profileDir,
      owner: input.owner,
      admission: input.admission,
      onRetired: input.onRetired,
      onCloseFailed: error => log?.warn('local relay close was not confirmed; keeping its data locked',
        { error: error instanceof Error ? error.message : String(error) }),
    })),
    onRetired: event => log?.info('local relay handed back by Host', { reason: event.reason, result: typeof event.result === 'string' ?
      event.result : event.result.status }),
  });
  const releaseHold = ports.onHold(() => owner.revalidate());

  function state(statePorts: HostRelayStateAssemblyPorts) {
    return assembleHostSelfHostedRelayState({
      ...statePorts,
      profileDir: ports.profileDir,
      admission: {
        readOwnerStamp: () => ports.readOwnerStamp() ?? throwIpcError('OWNER_CHANGED', 'Relay settings account changed'),
        isOwnerBoundaryPending: ports.isAppSessionBoundaryPending,
        profileHoldGeneration: ports.profileHoldGeneration,
      },
      isHeldForDesktop: ports.isHeldForDesktop,
      captureDocument: ctx => ports.captureDocument(ctx),
      relayRuntime: ownerId => owner.runtime(ownerId),
    });
  }

  return {
    owner,
    state,
    retire: () => owner.retire('owner-changed'),
    async dispose() {
      releaseHold();
      return owner.dispose();
    },
  };
}

export type HostRelayOwnerAssembly = ReturnType<typeof assembleHostRelayOwner>;
