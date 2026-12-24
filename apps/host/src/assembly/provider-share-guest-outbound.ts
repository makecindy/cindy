import { randomUUID } from 'node:crypto';
import type { HostShareDirectoryAccess } from '../agent/wave4/providerShareAccessCore.js';
import {
  createProviderShareGuestOutboundCore, type ShareOutboundReply, type ShareOutboundSendOptions,
} from '../agent/wave4/providerShareGuestOutboundCore.js';

export const HOST_PROVIDER_SHARE_GUEST_OUTBOUND_NOTES = {
  dormant: '同区来宾发起的分享对话出站核心，暂无生产导入者，不注册通道，不放开任何拒绝点。',
  access: '授权快照复用 captureShareGuestAccess：分享、成员、属主账号、hold 与撤权；本层再钉住 Device Link 实例和连接代次。',
  replay: '开、调用请求在写出前登记，同一请求不会再发；回包到达时再核一次授权，过期回包按失败处理。',
} as const;

export interface HostShareGuestOutboundLink {
  connectionStamp(wirePeer: string): string | null;
  send(wirePeer: string, args: unknown[], options: ShareOutboundSendOptions): Promise<ShareOutboundReply>;
}

export interface HostShareGuestOutboundDeps {
  writable(): boolean;
  shareDirectory(): Pick<HostShareDirectoryAccess, 'captureShareGuestAccess'> | null;
  link(): HostShareGuestOutboundLink | null;
  readonly changes: readonly ((listener: () => void) => () => void)[];
  newId?(): string;
  readonly log?: { warn(message: string, meta?: Record<string, unknown>): void };
}

function unavailable(): never {
  throw Object.assign(new Error('[REMOTE_AGENT_UNAVAILABLE] shared provider access is unavailable on this computer'), {
    code: 'PROVIDER_SHARE_OUTBOUND_UNAVAILABLE',
  });
}

export function createHostProviderShareGuestOutbound(deps: HostShareGuestOutboundDeps) {
  return createProviderShareGuestOutboundCore({
    current: () => deps.writable(),
    capture(shareId) {
      const access = deps.shareDirectory()?.captureShareGuestAccess(shareId) ?? unavailable();
      const link = deps.link() ?? unavailable();
      return {
        shareId: access.shareId,
        memberId: access.memberId,
        hostDeviceId: access.hostDeviceId,
        accessEpoch: access.accessEpoch,
        assertCurrent() {
          access.assertCurrent();
          if (deps.link() !== link) unavailable();
        },
      };
    },
    connectionStamp: wirePeer => deps.link()?.connectionStamp(wirePeer) ?? null,
    send: (wirePeer, args, options) => (deps.link() ?? unavailable()).send(wirePeer, args, options),
    onInvalidated(listener) {
      const offs = deps.changes.map(subscribe => subscribe(listener));
      return () => {
        for (const off of offs) {
          try { off(); } catch { }
        }
      };
    },
    newId: deps.newId ?? randomUUID,
    ...(deps.log ? { log: deps.log } : {}),
  });
}
