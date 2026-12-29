import { AsyncLocalStorage } from 'node:async_hooks';
import { AgentNetSocket, type PeerLinks } from '@cindy/agent-net';
import { agentNetSharingSubject } from '@cindy/agent-net-protocol';
import { identityFromSeed, verifyDelegation } from '@cindy/agent-net-relay';
import type { AgentNetClient } from '@cindy/agent-net-relay/client';
import { DeviceLinkClient, parseSharedTaskPeer, PROTOCOL_VERSION, SHARED_TASK_CAPABILITY,
  type DeviceLinkClientOptions, type RoutedDeviceLinkClient, type SharedTaskDetail } from '@cindy/device-link';
import type { SharedTaskResources } from '../assembly/shared-tasks-stage5.js';
import type { createHostSharedTaskApi } from '../shared-tasks.js';

type Check = () => void;
type Source = ReturnType<typeof createHostSharedTaskApi>;
type Scoped = Awaited<ReturnType<SharedTaskResources['connect']>>['scoped'];

export interface SharedTaskScopedPorts {
  links: PeerLinks;
  routed?: RoutedDeviceLinkClient;
  owner: string;
  realm: 'cn' | 'global';
  deviceId: string;
  assertCurrent: Check;
  allowLegacy(): boolean;
  getHello: DeviceLinkClientOptions['getHello'];
  module?: WebAssembly.Module;
  source(): { routeFor: Source['routeFor']; tasks: Pick<Source['tasks'], 'get'> };
}

function deny(): never { throw new Error('SHARED_TASK_ACCESS_DENIED'); }

function bindMember(p: SharedTaskScopedPorts, peer: string, api: AgentNetClient | null,
  route: ReturnType<Source['routeFor']>, detail: SharedTaskDetail) {
  const host = parseSharedTaskPeer(peer);
  if (host?.role !== 'host' || detail.sharedTaskId !== host.sharedTaskId || detail.status !== 'active' ||
    detail.hostDeviceId !== host.deviceId || detail.ownerAccountId === p.owner) deny();
  const grant = api?.delegation;
  if (api) {
    if (!route?.guest || !route.seed || route.retired || route.kind !== 'shared-task' || route.resourceId !== host.sharedTaskId ||
      route.hostDeviceId !== host.deviceId || route.server !== api.base || route.rootPublicKey !== api.rootPublicKey ||
      !verifyDelegation(route.rootPublicKey, grant) || !grant.scope || grant.kind !== 'shared-task' ||
      grant.networkId !== route.networkId || grant.resourceId !== host.sharedTaskId || grant.hostDeviceId !== host.deviceId ||
      grant.guestSigningKey !== api.identity.signingKey || grant.guestTransportKey !== api.identity.transportKey ||
      grant.guestDeviceId !== api.identity.deviceId || route.memberId !== grant.scope.memberId ||
      grant.guestDeviceId !== (route.v === 3 ? grant.scope.guestSubject : p.deviceId) ||
      route.v === 2 && grant.scope.guestSubject !== agentNetSharingSubject(p.owner, p.realm, route.region)) deny();
    const identity = identityFromSeed(JSON.stringify(['cindy-agent-net/sharing-transport/2', route.rootPublicKey,
      route.kind, route.resourceId]), route.seed, grant.guestDeviceId);
    if (identity.signingKey !== grant.guestSigningKey || identity.transportKey !== grant.guestTransportKey) deny();
  } else if (route || !p.allowLegacy()) deny();
  const scope = grant?.scope;
  const member = detail.guests.find(g => g.accountId === (scope?.guestSubject ?? p.owner)
    && g.deviceIds.includes(api?.identity.deviceId ?? p.deviceId));
  if (!member || scope && (member.memberId !== scope.memberId || member.version !== scope.memberVersion)) deny();
  return { memberId: member.memberId, key: JSON.stringify([detail.sessionId, detail.ownerAccountId, member.memberId, member.version]) };
}

export function createSharedTaskScoped(p: SharedTaskScopedPorts) {
  type Slot = { task: string; member?: string; release?: Check; ready?: Check; session?: Scoped['session'] };
  const slots = new Map<string, Slot>();
  const attempts = new AsyncLocalStorage<{ task: string; slot?: Slot }>();
  let stopped = false;
  function release(peer: string, slot: Slot) {
    if (slots.get(peer) !== slot) return;
    slots.delete(peer);
    slot.release?.();
  }
  const scoped: Scoped = {
    async open(peer, api, check) {
      const host = parseSharedTaskPeer(peer);
      const attempt = attempts.getStore();
      if (stopped || host?.role !== 'host' || attempt && attempt.task !== host.sharedTaskId ||
        [...slots.values()].some(s => s.task === host.sharedTaskId)) deny();
      const slot: Slot = { task: host.sharedTaskId };
      if (attempt) attempt.slot = slot;
      slots.set(peer, slot);
      try {
        const base = p.links.crossAccountConnection();
        const epoch = base.getConnectionEpoch();
        const grant = api?.delegation;
        const live = () => {
          p.assertCurrent();
          if (slots.get(peer) !== slot || p.links.crossAccountConnection() !== base || base.getConnectionEpoch() !== epoch ||
            base.getStatus() !== 'online' || base.getSelfDeviceId() !== p.deviceId || !base.hasServerCapability(SHARED_TASK_CAPABILITY) ||
            (api ? !grant || api.delegation !== grant || grant.expiresAt <= Date.now() : !p.allowLegacy())) deny();
        };
        const current = () => { check(); live(); };
        current();
        const source = p.source();
        const route = source.routeFor(slot.task);
        if (!!route !== !!api) deny();
        const detail = await source.tasks.get(slot.task);
        current();
        const member = bindMember(p, peer, api, route, detail);
        slot.member = member.memberId;
        const refresh = async (guard: Check) => {
          guard();
          const latest = p.source();
          if (!!latest.routeFor(slot.task) !== !!api) deny();
          const row = await latest.tasks.get(slot.task);
          guard();
          if (bindMember(p, peer, api, latest.routeFor(slot.task), row).key !== member.key) deny();
        };
        let carrier: PeerLinks = base;
        if (api) {
          const router = p.routed ?? deny();
          const previous = router.connectionFor(peer);
          if (previous !== router.crossAccountConnection() && previous.getStatus() === 'online') deny();
          const connection = new DeviceLinkClient({
            scopedPeersOnly: true, getHello: p.getHello,
            getWsUrl: () => api.base.replace(/^http/, 'ws') + '/api/agent-net/guest/ws',
            getToken: async () => { live(); return 'agent-net-scoped-node'; },
            transportAllowed: () => { try { live(); return true; } catch { return false; } },
            createWebSocket: async () => {
              live();
              const socket = await AgentNetSocket.open({ client: api, userId: p.owner, assertCurrent: live,
                scoped: true, module: p.module, udp: false, lanDiscovery: false });
              try { live(); } catch (error) { socket.close(); throw error; }
              return socket;
            },
          });
          slot.release = router.registerScopedConnection({ kind: 'shared-task', resourceId: slot.task }, connection);
          await connection.waitUntilOnline(10_000);
          current();
          await refresh(current);
          if (router.connectionFor(peer) !== connection) deny();
          carrier = p.links.connectionFor(peer);
          if (carrier === base || carrier.getSelfDeviceId() !== api.identity.deviceId) deny();
        }
        const connectionEpoch = carrier.getConnectionEpoch();
        const same = () => p.links.connectionFor(peer) === carrier && carrier.getConnectionEpoch() === connectionEpoch;
        const connected = () => {
          live();
          if (!same() || carrier.getStatus() !== 'online' || !carrier.hasServerCapability(SHARED_TASK_CAPABILITY)) deny();
        };
        connected();
        if (p.links.isLinkReady(peer)) deny();
        const hello = p.getHello();
        const accepted = await p.links.openLink(peer, { controllerName: hello.deviceName, appVersion: hello.appVersion,
          protocolVersion: PROTOCOL_VERSION, capabilities: [SHARED_TASK_CAPABILITY] }, undefined,
          { preSend: () => { check(); connected(); } });
        const generation = p.links.getPeerLinkGeneration(peer);
        const original = () => same() && p.links.getPeerLinkGeneration(peer) === generation;
        if (!api) slot.release = () => { if (original()) p.links.closeLink(peer, 'user', 'outbound'); };
        if (slots.get(peer) !== slot) { if (!api && !slots.has(peer)) slot.release?.(); deny(); }
        check();
        connected();
        if (!accepted.capabilities?.includes(SHARED_TASK_CAPABILITY)) deny();
        const ready = slot.ready = () => {
          connected();
          if (!original() || !p.links.isLinkReady(peer)) deny();
        };
        slot.session = async (_, id, guard) => {
          const preSend = () => {
            guard();
            ready();
            if (id !== detail.sessionId) deny();
          };
          await refresh(preSend);
          const reply = await p.links.invoke(peer, { channel: 'local-db:sessions:get', args: [id] }, undefined,
            { preSend, beforeDispatch: preSend, noResultCache: true });
          preSend();
          if (!reply.ok || (reply.result as { id?: unknown } | null)?.id !== id) deny();
          await refresh(preSend);
          return reply.result as { id: string };
        };
      } catch (error) { release(peer, slot); throw error; }
    },
    async session(peer, id, check) {
      const slot = slots.get(peer);
      const attempt = attempts.getStore();
      if (!slot?.session || attempt && attempt.slot !== slot) deny();
      return slot.session(peer, id, check);
    },
    close(peer) {
      const slot = slots.get(peer);
      const attempt = attempts.getStore();
      if (slot && (!attempt || attempt.slot === slot)) release(peer, slot);
    },
  };
  return {
    scoped,
    captureClose(peer: string) {
      const slot = slots.get(peer);
      if (!slot?.ready || attempts.getStore()?.slot !== slot) deny();
      slot.ready();
      return () => release(peer, slot);
    },
    async joining<T>(task: string, run: () => Promise<T>) {
      const attempt: { task: string; slot?: Slot } = { task };
      try { return await attempts.run(attempt, run); }
      catch (error) {
        for (const [peer, slot] of slots) if (slot === attempt.slot) release(peer, slot);
        throw error;
      }
    },
    revoke(task: string, member?: string) {
      for (const [peer, slot] of slots)
        if (task === slot.task && (!member || !slot.member || member === slot.member)) release(peer, slot);
    },
    dispose() {
      stopped = true;
      for (const [peer, slot] of slots) release(peer, slot);
    },
  };
}
