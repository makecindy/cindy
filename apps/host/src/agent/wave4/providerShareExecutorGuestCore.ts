import { randomUUID } from 'node:crypto';
import { parseProviderSharePeer, REMOTE_AGENT_PLUGIN_ENGINE_KIND, type RemoteAgentRequest } from '@cindy/device-link';
import type { createRemoteModelAccessStore } from '../../../../desktop/src/main/device-link/remoteModelAccessCore.js';
import {
  createGuestProviderRouteBinder, guestProviderModelIds, resolveGuestProviderId,
} from '../../../../desktop/src/main/remote-agent/host/providerAccess.js';
import type { GuestUsageSample } from '../../../../desktop/src/main/remote-agent/host/guestUsage.js';
import type { RemoteAgentGroupRelayDeps } from '../../../../desktop/src/main/remote-agent/host/runHost.js';
import type { ShareExecutionScope } from './providerShareExecutionCore.js';
import type { createShareLeaseCore } from './providerShareLeaseCore.js';
import type { ShareOwnerInboundGuestExecution as Guest } from './providerShareOwnerInboundCore.js';

export const PROVIDER_SHARE_EXECUTOR_GUEST_NOTES = {
  role: '本机替属主的另一台电脑执行时，来宾能用哪个模型、用量记给谁。只接管持有委托的来宾，其余来宾原样交给属主那一套。',
  model: '一段对话只能用委托里写明的那个服务商和模型，同时受本机的远程开关和模型开关约束。委托在读取途中变了就拒绝。',
  usage: '备用授权的用量记进本机待报队列，直连授权的用量送回属主电脑，失败后重试，半小时后或换了账号就放弃。委托刚到期或被撤时，已经跑出来的用量按开对话时的凭据送达。',
} as const;

type Lease = Pick<ReturnType<typeof createShareLeaseCore>, 'guestAccess' | 'taskAccess' | 'modelAllowed' | 'captureReceipt'>;
type Usage = Extract<RemoteAgentRequest, { op: 'direct-usage' }>;

export interface ShareExecutorGuestPorts extends Pick<ShareExecutionScope, 'readProviders' | 'captureWritable' | 'providerAllowed'> {
  lease(): Lease | null;
  ownerScope(): string;
  readonly models: Pick<ReturnType<typeof createRemoteModelAccessStore>, 'read' | 'allows'>;
  connect(ownerDeviceId: string): Pick<ReturnType<RemoteAgentGroupRelayDeps['connect']>, 'invoke'>;
  captureStandby(peer: string, sessionId: string): ((samples: GuestUsageSample[]) => Promise<void>) | null;
  warn(message: string): void;
}

const USAGE_TTL_MS = 30 * 60_000;
const MAX_PENDING = 20_000;

export function createShareExecutorGuest(ports: ShareExecutorGuestPorts) {
  const receipts = new Map<string, { read: NonNullable<ReturnType<Lease['captureReceipt']>>; standby: ReturnType<ShareExecutorGuestPorts['captureStandby']> }>();
  const pending = new Map<string, { scope: string; owner: string; request: Usage; at: number; sending: boolean }>();
  const trim = (rows: Map<string, unknown>) => { if (rows.size > MAX_PENDING) rows.delete(rows.keys().next().value!); };
  const delegated = (controller: string) => ports.lease()?.guestAccess(controller) != null;

  function receiptOf(controller: string, sessionId: string) {
    const key = JSON.stringify([controller, sessionId]);
    const read = ports.lease()?.captureReceipt(controller, sessionId);
    if (read) {
      receipts.delete(key);
      receipts.set(key, { read, standby: read()?.availability ? ports.captureStandby(controller, sessionId) : null });
      trim(receipts);
    }
    return receipts.get(key);
  }

  function access(controller: string, sessionId = '') {
    const row = ports.lease()?.taskAccess(controller, sessionId) ?? null;
    if (!row || !ports.providerAllowed(row.providerId)) return null;
    receiptOf(controller, sessionId);
    return row;
  }

  const allows = (controller: string, id: string, model: string, sessionId = '') => {
    const row = access(controller, sessionId);
    return row?.providerId === id && ports.lease()?.modelAllowed(controller, model, sessionId) === true && ports.models.allows(id, model, row.memberId);
  };

  const providerAccess: Guest['providerAccess'] = {
    async resolve(kind, model, _id, controller, sessionId, context) {
      const views = await ports.readProviders();
      return resolveGuestProviderId(views, access(controller, sessionId)?.providerId, id => allows(controller, id, model, sessionId), kind, model, undefined, context);
    },
    isAllowed: (id, controller, model, sessionId) => allows(controller, id, model ?? '', sessionId),
    async models(kind, id, controller, sessionId) {
      return guestProviderModelIds(await ports.readProviders(), id, kind).filter(model => allows(controller, id, model, sessionId));
    },
    restricted: () => true,
  };

  const bindGuestProviderRoute = createGuestProviderRouteBinder({
    readProviders: () => ports.readProviders(), guestAccess: access,
    modelAllowed: (controller, model, sessionId) => ports.lease()?.modelAllowed(controller, model, sessionId) === true,
    modelRestricted: () => true, receiptMeteringAllowed: () => false, ownerAllowed: () => false,
    providerAllowed: id => ports.providerAllowed(id), modelAccess: ports.models,
  });

  function send(id: string) {
    const row = pending.get(id);
    if (!row || row.sending) return;
    if (row.scope !== ports.ownerScope() || row.at + USAGE_TTL_MS <= Date.now()) return void pending.delete(id);
    row.sending = true;
    void Promise.resolve().then(() => ports.connect(row.owner).invoke([row.request])).then(() => { pending.delete(id); }, () => { row.sending = false; });
  }

  const captureGuestExecution: Guest['captureGuestExecution'] = controller => {
    const writable = ports.captureWritable();
    writable();
    return {
      current() {
        try { writable(); return delegated(controller); } catch { return false; }
      },
      recordGuestUsage(peer, sample, sessionId) {
        const guest = parseProviderSharePeer(peer);
        const held = sessionId ? receiptOf(peer, sessionId) : undefined;
        const receipt = held?.read();
        if (peer !== controller || guest?.role !== 'guest' || !sessionId || !receipt || (receipt.availability && !held?.standby)) {
          return ports.warn('delegated share usage could not be attributed');
        }
        if (receipt.availability) return void held!.standby!(sample.samples).catch(() => ports.warn('standby share usage was not saved'));
        if (sample.kind === REMOTE_AGENT_PLUGIN_ENGINE_KIND) return;
        for (let start = 0; start < sample.samples.length; start += 64) {
          const usageId = randomUUID();
          pending.set(usageId, { scope: ports.ownerScope(), owner: receipt.ownerDeviceId, at: Date.now(), sending: false, request: {
            op: 'direct-usage', shareId: guest.shareId, memberId: guest.memberId, guestDeviceId: guest.deviceId,
            sessionId: receipt.receiptSessionId ?? sessionId, generation: receipt.generation, usageId, agentKind: sample.kind,
            samples: sample.samples.slice(start, start + 64),
          } });
          trim(pending);
          send(usageId);
        }
      },
    };
  };

  return {
    guest<Owned extends Guest>(owned: Owned) {
      const pick = (controller: string) => (delegated(controller) ? providerAccess : owned.providerAccess);
      return {
        providerAccess: {
          resolve: (kind, model, id, controller, ...rest) => pick(controller).resolve(kind, model, id, controller, ...rest),
          isAllowed: (id, controller, ...rest) => pick(controller).isAllowed(id, controller, ...rest),
          models: async (kind, id, controller, ...rest) => await pick(controller).models?.(kind, id, controller, ...rest) ?? [],
          restricted: (id, controller, ...rest) => pick(controller).restricted?.(id, controller, ...rest) ?? true,
        },
        bindGuestProviderRoute: input => (delegated(input.controller) ? bindGuestProviderRoute : owned.bindGuestProviderRoute)(input),
        captureGuestExecution: controller => (delegated(controller) ? captureGuestExecution : owned.captureGuestExecution)(controller),
        reshare: owned.reshare as Owned['reshare'],
      } satisfies Guest;
    },
    remember(controller: string, sessionId: string) { receiptOf(controller, sessionId); },
    retry() { for (const id of [...pending.keys()]) send(id); },
  };
}
