import type { ProviderShareOwned } from '@cindy/device-link';
import { getDeviceId } from '../authManager.js';
import { agentNetSharingRoute, registerAgentNetPoolHosts, requestAgentNetSharing } from './agentNetSharing.js';
import { setAgentNetPoolGuests, type PoolGuest } from './agentNetPoolGuest.js';
import { syncAgentNetPoolPolicy } from './agentNetPoolPolicy.js';
import { listProviderShareReshares } from './providerShareReshareStore.js';
import { readDeviceLinkSettings } from './settings-store.desktop.js';

export function startAgentNetPoolSync(ports: {
  scope(): string;
  shares(): readonly ProviderShareOwned[];
  failed(): void;
}) {
  const scope = ports.scope();
  let stopped = false, busy = false, pending = false, publish = false;
  const registered = new Set<string>();
  const guard = () => {
    if (stopped || ports.scope() !== scope) throw new Error('AGENT_NET_OWNER_CHANGED');
  };
  async function refresh(share: ProviderShareOwned) {
    guard();
    const sourceShareId = share.shareId;
    const route = agentNetSharingRoute('provider-share', sourceShareId);
    if (!route || route.v !== 2 || route.retired || route.guest || route.memberId
      || !route.networkId.startsWith('account:') || route.hostDeviceId !== getDeviceId()) return;
    const entries = listProviderShareReshares().flatMap(row => row.shareId === sourceShareId
      && row.state === 'approved' && row.decidedAt !== undefined
      ? [{ sourceMemberId: row.memberId, sourceDeviceId: row.deviceId, key: row.key,
        generation: row.id + '-' + row.decidedAt, approvedAt: row.decidedAt }] : []);
    if (!entries.length && !registered.has(sourceShareId)) return;
    registered.add(sourceShareId);
    const body = { sourceShareId, entries };
    if (Buffer.byteLength(JSON.stringify(body)) > 16_384) body.entries = [];
    const response = await requestAgentNetSharing(route, '/api/device-link/provider-shares/pool/approve',
      { method: 'POST', body, isCurrent: () => { guard(); return true; } }) as { routes: PoolGuest[] };
    guard();
    if (!Array.isArray(response?.routes)) throw new Error('INVALID_AGENT_NET_POOL');
    registerAgentNetPoolHosts(sourceShareId, response.routes.map(row => row.resourceId));
    setAgentNetPoolGuests(sourceShareId, response.routes);
    if (!entries.length) registered.delete(sourceShareId);
  }
  async function run() {
    if (busy || stopped) return;
    busy = true;
    try {
      while (pending && !stopped) {
        pending = false;
        guard();
        if (!readDeviceLinkSettings().agentNetEnabled) return;
        const policies = publish;
        publish = false;
        const shares = ports.shares().filter(share => share.hostDeviceId === getDeviceId());
        for (const id of registered) if (!shares.some(share => share.shareId === id)) {
          registerAgentNetPoolHosts(id, []);
          setAgentNetPoolGuests(id, []);
          registered.delete(id);
        }
        await Promise.all(shares.map(async share => {
          await refresh(share).catch(ports.failed);
          if (policies) await syncAgentNetPoolPolicy(share, guard).catch(ports.failed);
        }));
      }
    } finally { busy = false; }
  }
  function kick(policies = true) {
    pending = true;
    publish ||= policies;
    void run().catch(ports.failed);
  }
  const timer = setInterval(() => kick(false), 15_000);
  timer.unref?.();
  return { kick, stop() { stopped = true; clearInterval(timer); } };
}
