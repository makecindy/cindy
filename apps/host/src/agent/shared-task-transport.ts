import { delegationRequestPolicyValid, type DelegationRequest } from '@cindy/agent-net-protocol';
import { parseSharedTaskPeer, SHARED_TASK_CAPABILITY } from '@cindy/device-link';
import type { createInboundDispatch } from '../../../desktop/src/main/device-link/dispatch.js';
import { getKnownControllerIds } from '../../../desktop/src/main/device-link/subscriptions.js';
import type { SharedTaskCaller, startHostSharedTasks } from '../assembly/shared-tasks-stage5.js';
import { createSharedTaskScoped, type SharedTaskScopedPorts } from './shared-task-scoped.js';

type Runtime = Awaited<ReturnType<typeof startHostSharedTasks>>;
type Dispatch = ReturnType<typeof createInboundDispatch>;

export interface SharedTaskTransportPorts extends SharedTaskScopedPorts {
  runtime(): Pick<Runtime, 'authorizeTransport' | 'captureGuestDelegation' | 'openJoined'> | undefined;
  networkId(): string | undefined;
  dispatch: Pick<Dispatch, 'captureInboundController' | 'purgeRevokedController' | 'forgetControllerInvokeState'>;
}

function denied(): never { throw new Error('SHARED_TASK_ACCESS_DENIED'); }

export function createSharedTaskTransport(p: SharedTaskTransportPorts) {
  const link = createSharedTaskScoped(p);
  const pending = new Set<DelegationRequest>();
  const guests = new Map<string, object>();
  let stopped = false;

  function capture() {
    const runtime = p.runtime() ?? denied();
    const base = p.links.crossAccountConnection();
    const epoch = base.getConnectionEpoch();
    const check = () => {
      p.assertCurrent();
      if (stopped || runtime !== p.runtime() || base !== p.links.crossAccountConnection() ||
        base.getConnectionEpoch() !== epoch || base.getStatus() !== 'online' || base.getSelfDeviceId() !== p.deviceId ||
        !base.hasServerCapability(SHARED_TASK_CAPABILITY)) denied();
    };
    check();
    return { runtime, check };
  }

  function revoke(id: string, member?: string) {
    if (stopped) return;
    for (const request of pending) {
      if (request.resourceId === id && (!member || member === request.scope.memberId)) pending.delete(request);
    }
    const errors: unknown[] = [];
    function clean(run: () => void) { try { run(); } catch (error) { errors.push(error); } }
    clean(() => link.revoke(id, member));
    for (const peer of new Set([...getKnownControllerIds(), ...guests.keys()])) {
      const guest = parseSharedTaskPeer(peer);
      if (guest?.role !== 'guest' || guest.sharedTaskId !== id || member && guest.memberId !== member) continue;
      guests.delete(peer);
      clean(() => p.dispatch.purgeRevokedController(peer));
      clean(() => p.dispatch.forgetControllerInvokeState(peer));
      clean(() => p.links.closeLink(peer, 'revoked', 'inbound'));
    }
    if (errors.length) throw new AggregateError(errors, 'SHARED_TASK_REVOKE_FAILED');
  }

  return {
    scoped: link.scoped,
    async authorizeTransport(request: DelegationRequest) {
      let copy: DelegationRequest | undefined;
      try {
        const snapshot = structuredClone(request);
        copy = snapshot;
        const { runtime, check } = capture();
        const valid = () => {
          const networkId = p.networkId();
          return !!networkId && snapshot.kind === 'shared-task' && delegationRequestPolicyValid(snapshot, { networkId, deviceId: p.deviceId });
        };
        if (!valid()) return false;
        pending.add(copy);
        if (!await runtime.authorizeTransport(copy)) return false;
        check();
        return pending.has(copy) && valid() && JSON.stringify(copy) === JSON.stringify(request);
      } catch { return false; }
      finally { if (copy) pending.delete(copy); }
    },
    captureGuestDelegation(peer: string) {
      if (parseSharedTaskPeer(peer)?.role !== 'guest') denied();
      const { runtime, check } = capture();
      const inbound = p.dispatch.captureInboundController(peer);
      const current = runtime.captureGuestDelegation(peer);
      const token = guests.get(peer) ?? {};
      if (!inbound()) denied();
      guests.set(peer, token);
      return () => {
        check();
        if (guests.get(peer) !== token || !inbound()) denied();
        current();
      };
    },
    openJoined(caller: SharedTaskCaller, id: string) {
      return link.joining(id, async () => {
        const { runtime, check } = capture();
        if (caller.kind !== 'document' || caller.owner !== p.owner) denied();
        caller.assertCurrent();
        const joined = await runtime.openJoined(caller, id);
        caller.assertCurrent();
        check();
        return { ...joined, close: link.captureClose(joined.peer) };
      });
    },
    revoke,
    dispose() {
      stopped = true;
      pending.clear();
      guests.clear();
      link.dispose();
    },
  };
}
