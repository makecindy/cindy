import { DeviceLinkError, parseProviderSharePeer, type InvokeResultPayload, type ProviderShareReceived } from '@cindy/device-link';
import type { GuardedDeviceRead } from '../../device-link/guarded-read.js';
import type { HostCrossRegionInvokePorts } from './providerShareCrossRegionInvokeCore.js';

export const PROVIDER_SHARE_CATALOG_ROUTE_NOTES = {
  role: '读分享方模型目录时按这份分享所属的区选链路：和账号同区走设备链路，另一个区走分享会话的跨区实例。',
  refusal: '名单里没有、出现多份，或者另一个区但没有跨区实例时，都按未连接拒绝，不改走同区链路。',
  guard: '跨区读取每次发送前重新核对调用方的权限；调用方取消时立刻结束等待，晚到的回复丢弃。',
} as const;

const READ_TIMEOUT_MS = 15_000;

export interface ShareCatalogRoutePorts {
  readonly realm: 'cn' | 'global';
  received(): readonly ProviderShareReceived[];
  crossRegion(): Pick<HostCrossRegionInvokePorts, 'crossRegionInvoke'> | null;
  sameRegion(read: GuardedDeviceRead): Promise<InvokeResultPayload>;
}

const unreachable = () => new DeviceLinkError('NOT_CONNECTED', 'The shared provider is not reachable from this computer');

async function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  const aborted = Promise.withResolvers<never>();
  const stop = () => aborted.reject(signal.reason);
  signal.addEventListener('abort', stop, { once: true });
  try {
    signal.throwIfAborted();
    return await Promise.race([work, aborted.promise]);
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

export function createShareCatalogRead(ports: ShareCatalogRoutePorts): (read: GuardedDeviceRead) => Promise<InvokeResultPayload> {
  return async read => {
    const peer = parseProviderSharePeer(read.peer);
    const [row, ...others] = peer?.role === 'host' ? ports.received().filter(item => item.shareId === peer.shareId) : [];
    if (!row || others.length) throw unreachable();
    if (row.owner.region === ports.realm) return ports.sameRegion(read);
    const crossRegion = ports.crossRegion();
    if (!crossRegion) throw unreachable();
    const preSend = () => {
      read.signal.throwIfAborted();
      read.assertCurrent();
      if (ports.crossRegion() !== crossRegion) throw unreachable();
    };
    preSend();
    const reply = await untilAborted(crossRegion.crossRegionInvoke(read.peer, read.channel, read.args, READ_TIMEOUT_MS, {
      preSend,
      beforeDispatch: preSend,
      cancelWait: read.signal,
      liveProviderMetadata: true,
      expectedHostDeviceId: row.hostDeviceId,
      requireCredential: true,
    }), read.signal);
    preSend();
    return reply;
  };
}
