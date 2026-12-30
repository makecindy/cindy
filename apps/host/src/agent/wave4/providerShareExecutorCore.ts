import {
  checkAgentNetSharingExecutor, grantAgentNetSharingExecutor, revokeAgentNetSharingExecutor,
  type SharingExecutorInput, type SharingRequestOptions,
} from '@cindy/agent-net';
import { verifyCertificate, verifyDelegation } from '@cindy/agent-net-relay';
import { AgentNetClient } from '@cindy/agent-net-relay/client';
import { providerShareGuestPeer } from '@cindy/device-link';
import type { AgentNetSharingRoute } from '../../../../desktop/src/main/device-link/agentNetSharing.js';
import { sameAgentNetShareOrigin, type createHostAgentNetShareRoutes } from './agentNetShareRoutesCore.js';

type Route = AgentNetSharingRoute;
type Input = SharingExecutorInput;
type Action = 'grant' | 'revoke' | 'check' | 'proof';
type Routes = Pick<ReturnType<typeof createHostAgentNetShareRoutes>, 'route' | 'request' | 'pinnedMember'>;

export interface ProviderExecutorScope {
  readonly device: string;
  enabled(): boolean;
  capture(input: Readonly<Input>, action: Action): { current(): boolean; admit(): void } | null;
  reserve(task: {
    route: Readonly<Route>; input: Readonly<Input>; generation: string; expiresAt: number;
  }): { settle(outcome: 'superseded' | 'delivered' | 'cleanup'): void };
  routes(check: () => void): Routes;
  relay(route: Route): { connected(): boolean; target(peer: string): unknown } | null;
}

function denied(): never {
  throw new Error('AGENT_NET_SHARING_HOST_UNAVAILABLE');
}

function matches(route: Route, input: Input) {
  return route.kind === 'provider-share' && route.resourceId === input.shareId &&
    !route.retired && !route.guest && !route.memberId && !route.seed;
}

function trusted(client: AgentNetClient | null, route: Route, device: string) {
  return client && !client.delegation && client.base === route.server && client.rootPublicKey === route.rootPublicKey &&
    client.certificate.networkId === route.networkId && client.identity.deviceId === device &&
    verifyCertificate(route.rootPublicKey, client.certificate) ? client : denied();
}

function delay(signal?: AbortSignal) {
  return new Promise<void>(resolve => {
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    const timer = setTimeout(done, 25);
    timer.unref();
    signal?.addEventListener('abort', done, { once: true });
    if (signal?.aborted) done();
  });
}

export function createProviderShareExecutorCore(live: () => ProviderExecutorScope | null) {
  function open(value: Input, action: Action, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const input = Object.freeze({ shareId: value.shareId, memberId: value.memberId,
      guestDeviceId: value.guestDeviceId, executorDeviceId: value.executorDeviceId });
    const peer = providerShareGuestPeer(input.shareId, input.memberId, input.guestDeviceId);
    if (!input.executorDeviceId) denied();
    const scope = live() ?? denied();
    const device = scope.device;
    const guard = scope.capture(input, action) ?? denied();
    function current() {
      signal?.throwIfAborted();
      if (live() !== scope || scope.device !== device || !guard.current() || (action !== 'revoke' && !scope.enabled())) denied();
    }
    current();
    const routes = scope.routes(current);
    const pinned = routes.route('provider-share', input.shareId);
    if (!pinned) return null;
    const route = Object.freeze({ ...pinned });
    if (!matches(route, input)) denied();
    const write = action === 'grant' || action === 'revoke';
    if (write && route.hostDeviceId !== device) denied();
    if (action === 'proof' && device !== input.executorDeviceId) denied();
    if (action === 'check' && device !== input.executorDeviceId && device !== route.hostDeviceId) denied();
    const member = trusted(routes.pinnedMember(route), route, device);
    const certificate = member.certificate.signature;
    function check() {
      current();
      const now = scope.routes(current).route('provider-share', input.shareId);
      if (!now || !matches(now, input) || !sameAgentNetShareOrigin(route, now)) denied();
      if (trusted(routes.pinnedMember(now), now, device).certificate.signature !== certificate) denied();
    }
    function beforeSend() {
      check();
      if (write) guard.admit();
    }
    function options() {
      function signingClient() {
        const fetch = member.transport.fetch ?? denied();
        return new AgentNetClient(member.base, member.identity, member.certificate, member.rootPublicKey,
          undefined, { ...member.transport, fetch: (...args) => { beforeSend(); return fetch(...args); } });
      }
      const client = write ? signingClient() : member;
      return { client, assertCurrent: check, sharing: {
        request(path: string, request: SharingRequestOptions) {
          beforeSend();
          return scope.routes(beforeSend).request(route, path, { ...request, isCurrent() {
            current();
            return true;
          } });
        },
      } };
    }
    function proof() {
      check();
      const relay = scope.relay(route);
      if (!relay?.connected()) return null;
      const delegation = relay.target(peer);
      check();
      if (!verifyDelegation(route.rootPublicKey, delegation) || delegation.kind !== 'provider-share' ||
        delegation.networkId !== route.networkId || delegation.hostDeviceId !== route.hostDeviceId ||
        delegation.resourceId !== input.shareId || delegation.scope?.memberId !== input.memberId ||
        delegation.guestDeviceId !== input.guestDeviceId) return null;
      const executor = delegation.executors?.find(row => row.certificate.deviceId === device);
      if (!executor || executor.expiresAt <= Date.now() || executor.certificate.subject !== member.certificate.subject ||
        executor.certificate.signingKey !== member.identity.signingKey ||
        executor.certificate.transportKey !== member.identity.transportKey) return null;
      return { active: true as const, delegation, generation: executor.generation,
        expiresAt: executor.expiresAt, ownerDeviceId: delegation.hostDeviceId };
    }
    function reserve(lease: { generation: string; expiresAt: number }) {
      beforeSend();
      const ticket = scope.reserve({ route, input, ...lease });
      if (typeof ticket?.settle !== 'function') denied();
      return ticket;
    }
    return { input, route, check, options, proof, reserve, connected: () => scope.relay(route)?.connected() === true };
  }

  async function grant(input: Input) {
    const bound = open(input, 'grant');
    if (!bound) return null;
    let pending: ReturnType<typeof bound.reserve> | undefined;
    try {
      const result = await grantAgentNetSharingExecutor(bound.options(), bound.input, lease => {
        pending?.settle('superseded');
        pending = undefined;
        pending = bound.reserve(lease);
      });
      bound.check();
      if (!pending || result.expiresAt <= Date.now()) denied();
      pending.settle('delivered');
      return result;
    } catch (error) {
      pending?.settle('cleanup');
      throw error;
    }
  }

  async function revoke(input: Input & { generation: string }) {
    if (!input.generation) denied();
    const bound = open(input, 'revoke');
    if (!bound) return false;
    await revokeAgentNetSharingExecutor(bound.options(), { ...bound.input, generation: input.generation });
    bound.check();
    return true;
  }

  async function check(input: Input, signal?: AbortSignal) {
    const bound = open(input, 'check', signal);
    if (!bound) return null;
    const result = await checkAgentNetSharingExecutor(bound.options(), bound.input, signal).catch(error => {
      bound.check();
      throw error;
    });
    bound.check();
    if (result.active && (result.ownerDeviceId !== bound.route.hostDeviceId || result.expiresAt <= Date.now())) denied();
    return result;
  }

  function proof(input: Input, generation?: string) {
    const result = open(input, 'proof')?.proof();
    return result && (generation === undefined || generation === result.generation) ? result : null;
  }

  function wait(input: Input, generation?: string, signal?: AbortSignal) {
    if (signal?.aborted) return null;
    const bound = open(input, 'proof', signal);
    if (!bound?.connected()) return null;
    return (async () => {
      const deadline = performance.now() + 1500;
      do {
        const result = bound.proof();
        if (result && (generation === undefined || result.generation === generation)) return result;
        if (!bound.connected()) return null;
        await delay(signal);
        bound.check();
      } while (performance.now() < deadline);
      return null;
    })();
  }
  return { grant, revoke, check, proof, wait };
}
