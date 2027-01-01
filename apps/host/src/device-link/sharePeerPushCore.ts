import { parseProviderSharePeer } from '@cindy/device-link';
import { MAKER_PUSH } from '../../../desktop/src/main/maker-ipc/channels.js';

export const SHARE_PEER_PUSH_NOTES = {
  scope: '只转交同区分享的 host 端 peer 发来的 maker:provider:changed；其他角色、其他通道和普通设备推送一律不经这里，scoped 帧也不进普通推送。',
  delivery: '直连与守护进程两个入口都把同一原始帧 ID 原样作为 deliveryId 交给 createInboundPeerPushHandler(current) 的回调，由分享侧按 (属主, 运行期, 来源, 通道, ID) 去重；没有 ID 或 ID 不合规时照常转交，只是不去重。',
  authority: '这里只做形状与目的地址的收窄，授权、份额状态、属主和失权都由回调自己核对；回调没有注入时什么都不做。',
} as const;

export const SHARE_PEER_PUSH_DELIVERY_ID_MAX = 256;

export type SharePeerPushHandler = (srcPeer: string, channel: string, deliveryId?: string) => boolean;

export interface SharePeerPushSource {
  createInboundPeerPushHandler(current: () => boolean): SharePeerPushHandler;
}

export interface SharePeerPushFrame {
  src: string;
  channel: unknown;
  id?: unknown;
  dst?: unknown;
}

export interface SharePeerPushRouterPorts {
  source(): SharePeerPushSource | null | undefined;
  current(): boolean;
  selfDeviceId(): string | null | undefined;
}

export function sharePeerPushDeliveryId(id: unknown): string | undefined {
  if (typeof id !== 'string' || id.length === 0 || id.length > SHARE_PEER_PUSH_DELIVERY_ID_MAX) return undefined;
  for (let i = 0; i < id.length; i++) {
    const code = id.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return undefined;
  }
  return id;
}

export function createSharePeerPushRouter(ports: SharePeerPushRouterPorts) {
  const handlers = new WeakMap<SharePeerPushSource, SharePeerPushHandler>();
  return {
    route(frame: SharePeerPushFrame): boolean {
      if (!ports.current()) return false;
      if (frame.channel !== MAKER_PUSH.PROVIDER_CHANGED) return false;
      const remote = parseProviderSharePeer(frame.src);
      if (remote?.role !== 'host') return false;
      if (frame.dst !== undefined) {
        const local = parseProviderSharePeer(frame.dst);
        const self = ports.selfDeviceId();
        if (local?.role !== 'guest' || local.shareId !== remote.shareId || !self || local.deviceId !== self) return false;
      }
      try {
        const source = ports.source();
        if (!source) return false;
        let handler = handlers.get(source);
        if (!handler) {
          handler = source.createInboundPeerPushHandler(ports.current);
          handlers.set(source, handler);
        }
        const deliveryId = sharePeerPushDeliveryId(frame.id);
        return (deliveryId === undefined
          ? handler(frame.src, MAKER_PUSH.PROVIDER_CHANGED)
          : handler(frame.src, MAKER_PUSH.PROVIDER_CHANGED, deliveryId)) === true;
      } catch {
        return false;
      }
    },
  };
}
