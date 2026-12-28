import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { isAppSessionBoundaryPending, onAppSessionInvalidated } from '../../../desktop/src/main/appSessionState.js';
import type { HostRelayCommandOwner } from '../device-link/selfHostedRelayCommandCore.js';
import { assembleHostRelayOwner, type HostRelayOwnerAssemblyPorts, type HostRelayStateSources } from './self-hosted-relay-owner.js';

export interface HostRelayOwnerWiringSources {
  readonly profileDir: string;
  readSessionOwnerStamp: HostRelayOwnerAssemblyPorts['readOwnerStamp'];
  readonly profileHolds: { subscribe(listener: () => void): () => void };
  captureDocument(context: HostIpcHandlerContext): ReturnType<HostRelayOwnerAssemblyPorts['captureDocument']>;
  readonly account: { readonly authenticated: boolean };
  readonly eventHub: { publish(event: Parameters<HostRelayStateSources['publish']>[0]): unknown };
  readonly hostLog?: HostRelayOwnerAssemblyPorts['log'];
}

export interface HostRelayOwnerLocalSources {
  isHeldForDesktop(): boolean;
  profileHoldGeneration(): number;
  relaySettings: HostRelayStateSources['deviceLinkSettings'];
}

const ownersByHost = new WeakMap<object, HostRelayCommandOwner>();

export function registerHostRelayCommandOwner(host: object, owner: HostRelayCommandOwner): () => void {
  if (ownersByHost.has(host)) throw new Error('This Host already registered a local relay owner');
  ownersByHost.set(host, owner);
  return () => {
    if (ownersByHost.get(host) === owner) ownersByHost.delete(host);
  };
}

export function registeredHostRelayCommandOwner(host: object): HostRelayCommandOwner | null {
  return ownersByHost.get(host) ?? null;
}

export function wireHostRelayOwner(sources: HostRelayOwnerWiringSources, local: HostRelayOwnerLocalSources) {
  const assembly = assembleHostRelayOwner({
    profileDir: sources.profileDir,
    readOwnerStamp: () => sources.readSessionOwnerStamp(),
    isAppSessionBoundaryPending,
    isHeldForDesktop: () => local.isHeldForDesktop(),
    profileHoldGeneration: () => local.profileHoldGeneration(),
    onHold: listener => sources.profileHolds.subscribe(listener),
    onSessionInvalidated: onAppSessionInvalidated,
    captureDocument: context => sources.captureDocument(context),
    stateSources: {
      authenticated: () => sources.account.authenticated,
      deviceLinkSettings: () => local.relaySettings(),
      publish: event => { sources.eventHub.publish(event); },
    },
    log: sources.hostLog,
  });
  const unregister = registerHostRelayCommandOwner(sources, assembly.commands);
  return {
    ...assembly,
    dispose() {
      unregister();
      return assembly.dispose();
    },
  };
}
