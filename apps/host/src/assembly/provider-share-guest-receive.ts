import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import {
  createGuestAcceptReceipts, createShareGuestReceive, type ShareGuestReceiveSources, type ShareGuestReceivePort,
} from '../agent/wave4/providerShareGuestReceiveCore.js';
import type { createHostServerApi } from '../server-api.js';

export function createGuestReceiptNetwork(api: ReturnType<typeof createHostServerApi>) {
  const receipts = createGuestAcceptReceipts();
  const serverApi: typeof api = <T>(path: string, init: Parameters<typeof api>[1]) =>
    receipts.observe(path, init.method, api<T>(path, init));
  return { receipts, serverApi };
}

export const HOST_PROVIDER_SHARE_GUEST_RECEIVE_NOTES = {
  dormant: '7b 休眠装配：不进 hostIpcEntries、不注册通道、不被生产模块加载。分享合装在有来宾请求端口时给出 guestReceive，由 D5 的休眠分流器在识别出 receive-share 后调用；分组入站对 receive-share 的明确拒绝在切换包之前保持不变。',
  pin: '分享合装传入的 local 已用本机来宾命令同一个钉住授权的取法包好（命令停止或统一写权换代后拒绝），每次调用各钉一份，不复用上一条调用的授权。',
  owner: '合成请求文档的属主取分享列表的属主戳，与本机目录核对的属主是同一份。',
} as const;

export interface HostShareGuestReceiveDeps {
  local: ShareGuestReceiveSources['local'];
  receipts?: ShareGuestReceiveSources['receipts'];
  captureReceipt?: ShareGuestReceiveSources['captureReceipt'];
  ownerStamp(): HostIpcOwnerStamp | null;
}

export function bindHostShareGuestReceive(deps: HostShareGuestReceiveDeps | undefined): ShareGuestReceivePort | null {
  if (!deps) return null;
  return createShareGuestReceive({
    local: controller => deps.local(controller),
    receipts: deps.receipts,
    captureReceipt: deps.captureReceipt,
    ownerStamp: () => deps.ownerStamp(),
  });
}
