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

export type AssertGroupDeviceAuthorized = (peer: string, channel: string, sessionId: string) => void;

export const GROUP_DEVICE_AUTHORIZATION_EXPIRED = 'TASK_ACTION_AUTHORIZATION_EXPIRED';

const SESSION_ID = /^[a-zA-Z0-9_-]{1,128}$/;
const DETACHED_GRANT_LIMIT = 512;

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
  const detached = new Map<string, Grant>();

  function remember(grant: Grant) {
    const key = JSON.stringify([grant.peer, grant.channel, grant.sessionId]);
    detached.delete(key);
    detached.set(key, grant);
    if (detached.size > DETACHED_GRANT_LIMIT) detached.delete(detached.keys().next().value!);
  }

  function open(context: GroupDeviceAuthorizationContext, peer: string, channel: string, sessionId: string): Grant {
    if (!peer.trim() || !channel || !SESSION_ID.test(sessionId) || context.controllerDeviceId !== peer || context.channel !== channel
      || context.sharedTask || isScopedPeer(peer) || isProviderSharePeer(peer)) expired();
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

  return function assertDeviceAuthorized(peer, channel, sessionId) {
    let grant: Grant | undefined;
    try {
      const context = ports.invokeContext();
      if (context && typeof context === 'object') {
        grant = grants.get(context);
        if (!grant) {
          grant = open(context, peer, channel, sessionId);
          grants.set(context, grant);
          remember(grant);
        }
      } else {
        grant = detached.get(JSON.stringify([peer, channel, sessionId]));
        if (!grant) expired();
      }
      if (grant.revoked || grant.peer !== peer || grant.channel !== channel || grant.sessionId !== sessionId) expired();
      verify(grant);
    } catch {
      if (grant) grant.revoked = true;
      expired();
    }
  };
}
