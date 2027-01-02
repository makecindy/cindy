import { publicBytes, verifyCertificate } from '@cindy/agent-net-relay';
import type { AgentNetClient } from '@cindy/agent-net-relay/client';
import type { AgentNetSharingRoute as Route } from '../../../desktop/src/main/device-link/agentNetSharing.js';
import { validSharingRoute } from '../../../desktop/src/main/device-link/agentNetSharingVaultCore.js';
import type { createHostServerApi } from '../server-api.js';
import type { HostSharingNetwork } from '../shared-tasks.js';

type Check = () => void;
type Selection = Pick<HostSharingNetwork, 'realm' | 'app' | 'serverRoot'> & {
  subject: string | null;
  authApiBaseUrl: string;
  encryptedActive: boolean;
  allowLegacy: boolean;
  service: Route | null;
  selectionKey?: string;
};

export interface SharedTaskNetworkPorts {
  selection(): Selection;
  displayName(): string | null;
  member(route: Readonly<Route>, check: Check): Promise<AgentNetClient>;
  ownsPrivateRelay?(route: Readonly<Route>, subject: string, check: Check): boolean;
  serverApi: ReturnType<typeof createHostServerApi>;
  outboundFetch(input: Parameters<typeof fetch>[0], init: RequestInit, beforeDispatch: Check): Promise<Response>;
  openSocket(...args: [...Parameters<HostSharingNetwork['createWebSocket']>, Check]): ReturnType<HostSharingNetwork['createWebSocket']>;
}

function origin(r: Route) {
  return JSON.stringify([r.server, r.rootPublicKey, r.networkId]);
}

export function isOriginDiscoveryServiceRoute(r: Route): boolean {
  return r.v === 2 && r.kind === 'shared-task' && r.resourceId === 'origin-discovery'
    && r.hostDeviceId === 'origin-discovery' && !r.guest && !r.memberId;
}

export function sharedTaskSelectionStamp(s: Selection) {
  return JSON.stringify([s.subject, s.realm, s.app, s.serverRoot, s.authApiBaseUrl, s.allowLegacy, s.encryptedActive,
    s.selectionKey ?? null,
    s.service && [origin(s.service), s.service.region, s.service.v, s.service.hostDeviceId, s.service.kind,
      s.service.retired, s.service.memberId, s.service.guest]]);
}

export function captureSharedTaskNetwork(ports: SharedTaskNetworkPorts, deviceId: string, locked: Check, delivery: Check) {
  locked();
  const selected = ports.selection();
  const { subject, realm, app, serverRoot, authApiBaseUrl, allowLegacy, encryptedActive } = selected;
  const service = selected.service && Object.freeze({ ...selected.service });
  const initial = sharedTaskSelectionStamp(selected);
  if (!subject || !serverRoot || !authApiBaseUrl || encryptedActive !== !!service || (!service && !allowLegacy))
    throw Error('SharedTask network unavailable');
  const verify = (guard: Check) => {
    guard();
    if (sharedTaskSelectionStamp(ports.selection()) !== initial) throw Error('SharedTask selection changed');
  };
  const check = () => verify(locked);
  const members = new Map<string, () => AgentNetClient>();
  const network: HostSharingNetwork = {
    realm, app, serverRoot,
    service() { check(); if (service) members.get(origin(service))?.(); return service; },
    encryptedActive() { check(); return encryptedActive; },
    allowLegacy() { check(); return allowLegacy; },
    displayName() { check(); return ports.displayName(); },
    member(route) {
      check();
      return members.get(origin(route))?.() ?? null;
    },
    ownsPrivateRelay(route) {
      check();
      const owned = ports.ownsPrivateRelay?.(Object.freeze({ ...route }), subject, check) === true;
      check();
      return owned;
    },
    async legacyRequest(path, options) {
      const beforeDispatch = () => {
        check();
        if (!allowLegacy || !options.isCurrent() || !/^\/api\/device-link\/shared-tasks(?:\/|$)/.test(path)
          || new URL(path, serverRoot).pathname !== path) throw Error('SharedTask legacy request denied');
      };
      beforeDispatch();
      const result = await ports.serverApi(path, {
        baseUrl: serverRoot, method: options.method, body: options.body, beforeDispatch,
        cache: 'no-store', timeoutMs: 15_000, logLabel: '/api/device-link/shared-tasks', redactErrorDetails: true,
        skipAutoRefresh: true, skipSessionInvalidation: true,
        allowedRedactedErrorCodes: ['NOT_FOUND', 'CONFLICT', 'PERMISSION_DENIED', 'INVALID_PARAMS', 'RATE_LIMITED',
          'SHARED_TASK_HOST_LIMIT', 'SHARED_TASK_JOIN_LIMIT', 'SHARED_TASK_GUEST_LIMIT', 'SHARED_TASK_SELF_JOIN'],
      });
      verify(delivery);
      options.observeResponse?.(result);
      return result;
    },
    async identityCard(nonce, current) {
      const beforeDispatch = () => { check(); current(); };
      beforeDispatch();
      if (!/^[a-f0-9]{64}$/.test(nonce)) throw Error('Invalid sharing challenge');
      const result = await ports.serverApi<{ card: string; expiresAt: string }>('/api/me/identity-card', {
        baseUrl: authApiBaseUrl, method: 'POST', beforeDispatch, timeoutMs: 12_000,
        body: { audience: 'cindy-agent-net-sharing', purpose: 'network-session', nonce },
        cache: 'no-store', logLabel: '/api/me/identity-card', redactErrorDetails: true,
        skipAutoRefresh: true, skipSessionInvalidation: true,
      });
      beforeDispatch();
      if (typeof result?.card !== 'string' || !result.card || result.card.length > 8192 || !(Date.parse(result.expiresAt) > Date.now())) throw Error('Invalid sharing identity card');
      return result;
    },
    fetch(input, init) {
      check();
      return ports.outboundFetch(input, { ...init, redirect: 'error' }, check);
    },
    async createWebSocket(url, options) {
      check();
      const socket = await ports.openSocket(url, options, check);
      try { check(); return socket; }
      catch (error) { socket.terminate(); throw error; }
    },
  };
  let started = false;
  async function prefetch(routes: Route[]) {
    if (started) throw Error('SharedTask network already captured');
    started = true;
    const targets = service ? [service, ...routes] : routes;
    for (const r of targets) {
      if (r.kind !== 'shared-task' || !validSharingRoute(r, () => !r.guest && !r.retired) ||
          (r === service && (r.retired || r.guest || r.memberId || r.region !== realm || r.hostDeviceId !== deviceId)))
        throw Error('Invalid sharing service');
    }
    for (const r of targets) {
      if (r.retired || r.guest || r.memberId || (r !== service && isOriginDiscoveryServiceRoute(r))) continue;
      if (r.hostDeviceId !== deviceId) throw Error('SharedTask host mismatch');
      if (members.has(origin(r))) continue;
      check();
      const client = await ports.member(Object.freeze({ ...r }), check);
      check();
      const signature = client.certificate.signature;
      const resolve = () => {
        const { certificate: cert, identity } = client;
        if (client.delegation || client.base !== r.server || client.rootPublicKey !== r.rootPublicKey ||
            cert.networkId !== r.networkId || cert.subject !== subject || cert.signature !== signature ||
            !verifyCertificate(r.rootPublicKey, cert) || cert.deviceId !== deviceId || identity.deviceId !== deviceId ||
            cert.signingKey !== publicBytes(identity.signingPrivateKey) || cert.transportKey !== publicBytes(identity.transportPrivateKey))
          throw Error('SharedTask member mismatch');
        return client;
      };
      resolve();
      members.set(origin(r), resolve);
    }
    check();
    return network;
  }
  return { prefetch, check };
}
