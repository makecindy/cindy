import { isProviderSharePeer, isScopedPeer } from '@cindy/device-link';

export type GroupSessionAccess = 'ordinary' | 'visible' | 'hidden' | 'background' | 'missing';

export interface GroupDeviceAuthorizationContext {
  controllerDeviceId?: string;
  channel?: string;
  sharedTask?: unknown;
}

export interface GroupDeviceAuthorizationPorts {
  invokeContext(): GroupDeviceAuthorizationContext | null | undefined;
  captureAccess(peer: string): (() => void) | null;
  captureLink(peer: string): (() => boolean) | null;
  channelAllowed(channel: string): boolean;
  sessionAccess(sessionId: string): GroupSessionAccess;
  sharedTaskSessionActive(sessionId: string): boolean;
}

export type AssertGroupDeviceAuthorized = (
  peer: string,
  channel: string,
  sessionId: string,
  source: GroupDeviceAuthorizationContext,
) => void;

export const GROUP_DEVICE_AUTHORIZATION_EXPIRED = 'TASK_ACTION_AUTHORIZATION_EXPIRED';

const SESSION_ID = /^[a-zA-Z0-9_-]{1,128}$/;

interface Grant {
  peer: string;
  channel: string;
  sessionId: string;
  access: () => void;
  link: () => boolean;
  revoked: boolean;
}

function expired(): never {
  throw new Error(GROUP_DEVICE_AUTHORIZATION_EXPIRED);
}

export function createGroupDeviceAuthorization(ports: GroupDeviceAuthorizationPorts): AssertGroupDeviceAuthorized {
  const grants = new WeakMap<object, Grant>();

  function open(source: GroupDeviceAuthorizationContext, peer: string, channel: string, sessionId: string): Grant {
    if (!peer.trim() || !channel || !SESSION_ID.test(sessionId) || source.controllerDeviceId !== peer || source.channel !== channel
      || source.sharedTask || isScopedPeer(peer) || isProviderSharePeer(peer)) expired();
    const access = ports.captureAccess(peer), link = ports.captureLink(peer);
    if (!access || !link) expired();
    return { peer, channel, sessionId, access, link, revoked: false };
  }

  function verify(grant: Grant) {
    if (!ports.channelAllowed(grant.channel)) expired();
    grant.access();
    if (!grant.link()) expired();
    const access = ports.sessionAccess(grant.sessionId);
    if ((access !== 'ordinary' && access !== 'visible' && access !== 'background') || ports.sharedTaskSessionActive(grant.sessionId)) expired();
  }

  return function assertDeviceAuthorized(peer, channel, sessionId, source) {
    let grant: Grant | undefined;
    try {
      if (!source || typeof source !== 'object') expired();
      grant = grants.get(source);
      if (!grant) {
        if (ports.invokeContext() !== source) expired();
        grant = open(source, peer, channel, sessionId);
        grants.set(source, grant);
      }
      if (grant.revoked || grant.peer !== peer || grant.channel !== channel || grant.sessionId !== sessionId) expired();
      verify(grant);
    } catch {
      if (grant) grant.revoked = true;
      expired();
    }
  };
}
