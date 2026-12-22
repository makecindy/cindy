import { REMOTE_AGENT_CHANNEL, providerShareHostPeer, type InvokeResultPayload, type ProviderShareOwned } from '@cindy/device-link';
import { parseProviderShareAgentDeviceId } from '../../../desktop/src/main/device-link/providerShareGuestCore.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { GuardedDeviceRead } from '../device-link/guarded-read.js';
import type { HostShareDirectory } from '../agent/provider-share-directory.js';
import { createHostGroupReshareCore, type HostGroupReshareReceived } from '../agent/wave4/providerGroup/reshareExecutorCore.js';
import type { createHostGroupStorage } from './provider-group-storage.js';

export const HOST_GROUP_RESHARE_ASSEMBLY_NOTES = {
  dormant: '7a-0 休眠装配：不进 hostIpcEntries、不注册通道、不被生产模块加载。7a 切换时由分组运行时接入，已收分享与分享目录用 #23482 sources.shared 的同一份实例，不另起轮询。',
  transport: '撤销请求沿分享目录的同一条受控通道发往原主人那台电脑：先按当前已收分享捕获来宾访问（成员、主机、访问代次、撤销凭据），发前和收后都复核；对方拒绝时如实抛出，由核心退避重试。',
} as const;

export interface HostGroupReshareSources {
  storage: Pick<ReturnType<typeof createHostGroupStorage>, 'groups' | 'bindings' | 'writer' | 'withWriter'>;
  ownerKey(): string;
  isBoundaryPending(): boolean;
  received: HostGroupReshareReceived;
  onScopeChanged(listener: () => void): () => void;
  shareDirectory: Pick<HostShareDirectory, 'captureShareGuestAccess'>;
  read(read: GuardedDeviceRead): Promise<InvokeResultPayload>;
  ownedShares?(): readonly ProviderShareOwned[] | null;
  changed?(providerId: string): void;
  now?(): number;
}

export function createHostGroupReshare(sources: HostGroupReshareSources) {
  const { storage } = sources;
  let lifetime = new AbortController();
  const core = createHostGroupReshareCore({
    ownerKey: sources.ownerKey,
    isBoundaryPending: sources.isBoundaryPending,
    writer: () => storage.writer(),
    withWriter: task => storage.withWriter(task),
    groups: storage.groups,
    pruneBindings: (providerId, keep) => storage.bindings.pruneProviderGroupBindings(providerId, keep),
    received: sources.received,
    onScopeChanged: sources.onScopeChanged,
    ...(sources.ownedShares ? { ownedShares: sources.ownedShares } : {}),
    async invoke(agentDeviceId, request, assertCurrent) {
      const shareId = parseProviderShareAgentDeviceId(agentDeviceId);
      if (!shareId) throwIpcError('UNSUPPORTED_CAPABILITY', 'Reshare cleanup only reaches shared computers');
      const access = sources.shareDirectory.captureShareGuestAccess(shareId);
      const check = () => { assertCurrent(); access.assertCurrent(); };
      check();
      const reply = await sources.read({
        peer: providerShareHostPeer(shareId, access.hostDeviceId), channel: REMOTE_AGENT_CHANNEL, args: [request],
        flightKey: JSON.stringify(['reshare', shareId, access.memberId, access.hostDeviceId, access.accessEpoch]),
        revocationStamp: access.revocation.stamp, signal: lifetime.signal, assertCurrent: check,
      });
      check();
      if (!reply.ok) throw Object.assign(new Error(reply.error.message || reply.error.code), { code: reply.error.code });
      return reply.result;
    },
    ...(sources.changed ? { changed: sources.changed } : {}),
    now: sources.now ?? (() => Date.now()),
    log: createLogger('host:provider-group:reshare'),
  });
  return {
    ...core,
    start(): void {
      if (lifetime.signal.aborted) lifetime = new AbortController();
      core.start();
    },
    stop(): void {
      lifetime.abort(new Error('[PRECONDITION_FAILED] Provider group reshare stopped'));
      core.stop();
    },
  };
}

export type HostGroupReshare = ReturnType<typeof createHostGroupReshare>;
