import type { HostIpcHandlerContext, HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { RelayServerHandle } from '../../../../packages/device-link-relay/src/index.ts';
import { isDeviceLinkInvoke } from '../../../desktop/src/main/device-link/invoke-context.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostRelayCommandOwner } from '../device-link/selfHostedRelayCommandCore.js';
import { createHostRelayOwner, type HostRelayOwnerPorts } from '../device-link/selfHostedRelayHostOwnerCore.js';
import type { RequestDocumentScope } from './request-document.js';
import { assembleHostRelayHost } from './self-hosted-relay-host.js';
import { assembleHostSelfHostedRelayState, type HostSelfHostedRelayAssemblyPorts } from './self-hosted-relay-state.js';

type RelaySettings = ReturnType<HostSelfHostedRelayAssemblyPorts['deviceLinkSettings']>;
type RelayCredentials = NonNullable<ReturnType<HostSelfHostedRelayAssemblyPorts['credentialStore']>>;

export interface HostRelayStateSources {
  authenticated(): boolean;
  deviceLinkSettings(): RelaySettings | null;
  publish: HostSelfHostedRelayAssemblyPorts['publish'];
  watchFile?: HostSelfHostedRelayAssemblyPorts['watchFile'];
}

export interface HostRelayOwnerAssemblyPorts {
  profileDir: string;
  readOwnerStamp(): HostIpcOwnerStamp | null;
  isAppSessionBoundaryPending(): boolean;
  isHeldForDesktop(): boolean;
  profileHoldGeneration(): number;
  onHold(listener: () => void): () => void;
  onSessionInvalidated(listener: () => void): () => void;
  captureDocument(ctx: HostIpcHandlerContext): RequestDocumentScope | null;
  stateSources: HostRelayStateSources;
  remote?(): boolean;
  createHost?: HostRelayOwnerPorts<RelayServerHandle>['createHost'];
  log?: { info(message: string, fields?: Record<string, unknown>): void; warn(message: string, fields?: Record<string, unknown>): void };
}

export interface HostRelayOwnerRuntime {
  credentials: RelayCredentials;
  current(): boolean;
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
  const releaseSession = ports.onSessionInvalidated(() => { void owner.retire('owner-changed'); });
  let bound: { view: ReturnType<typeof state>; stop(): void } | null = null;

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

  function unbind() {
    const binding = bound;
    bound = null;
    binding?.stop();
  }

  function bindOwnerRuntime(runtime: HostRelayOwnerRuntime) {
    unbind();
    const sources = ports.stateSources;
    const view = state({
      authenticated: () => sources.authenticated(),
      credentialStore: () => (runtime.current() ? runtime.credentials : null),
      deviceLinkSettings: () => sources.deviceLinkSettings() ??
        throwIpcError('PRECONDITION_FAILED', 'Device link settings are not available on this Host'),
      publish: event => sources.publish(event),
      ...(sources.watchFile ? { watchFile: sources.watchFile } : {}),
    });
    const feed = view.startChangeFeed();
    const offChange = owner.onChange(() => feed.notify());
    const binding = {
      view,
      stop() {
        offChange();
        feed.dispose();
      },
    };
    bound = binding;
    return {
      view,
      settled: () => feed.settled(),
      stop() { if (bound === binding) unbind(); },
    };
  }

  const commands: HostRelayCommandOwner = {
    command(ctx, raw) {
      const view = bound?.view;
      if (!view) throwIpcError('PRECONDITION_FAILED', 'Self-hosted relay runtime is not owned by this Host');
      return view.invoke(ctx, raw);
    },
    takeOver: (ctx, proof, options) => owner.takeOver(ctx, proof, options),
    handBack: (ctx, handoverId) => owner.handBack(ctx, handoverId),
  };

  return {
    owner,
    state,
    commands,
    bindOwnerRuntime,
    retire: () => owner.retire('owner-changed'),
    releaseOwnerRuntime() {
      unbind();
      return owner.retire('owner-changed');
    },
    async dispose() {
      releaseHold();
      releaseSession();
      unbind();
      return owner.dispose();
    },
  };
}

export type HostRelayOwnerAssembly = ReturnType<typeof assembleHostRelayOwner>;
