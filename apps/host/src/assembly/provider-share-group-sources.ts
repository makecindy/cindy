import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import {
  createShareApprovalBridge, createShareGroupSources, createWatchedSharesInvoke, type ShareApprovalHooks, type ShareGroupHandle, type ShareWatchLink,
} from '../agent/wave4/providerShareGroupSourcesCore.js';
import type { createHostDeviceLink } from '../device-link.js';

export const HOST_PROVIDER_SHARE_GROUP_SOURCES_NOTES = {
  use: '进程启动时建一次。group 给当前接好的分组属主（没接就回 null），deviceLink 给当前设备链路。把 domain 展开进分享启动入口的 owner.domain，就补齐了 remoteManage、groupOwner 和设备链路的 invokeRemote；把 approvals 交给分组装配的 shareApprovals。',
  connect: '每次 opened.start() 成功后调一次 connect(activation, opened)，远控建链才放行。换号、停止后自动失效，不调返回的断开函数也不会漏登记到别的账号；重新启动后要再调一次。',
  order: '先切 provider-group:command，或同一个包里一起切；没切时统一启动入口不启动分享。运行中分组属主变空时，关注读取全部跳过，改 Fast 策略在落盘前拒绝，可以重试。',
  link: '交给分享域的设备链路只有六个具名的口，逐个列出，不展开整个链路对象。',
} as const;

type SharingPorts = Pick<ReturnType<typeof createHostDeviceLink>,
  'state' | 'getKnownDeviceName' | 'providerShareRuns' | 'abortProviderShareReshare' | 'createReceivedCatalogInvoke'>;

export interface HostProviderShareGroupSourcesDeps {
  group(): { shareGroup(): ShareGroupHandle | null } | null;
  deviceLink(): (SharingPorts & ShareWatchLink) | null;
}

export function createHostProviderShareGroupSources(deps: HostProviderShareGroupSourcesDeps) {
  const approvals = createShareApprovalBridge();
  return {
    domain: {
      ...createShareGroupSources(() => deps.group()),
      deviceLink() {
        const link = deps.deviceLink();
        return link && {
          state: link.state,
          getKnownDeviceName: link.getKnownDeviceName,
          providerShareRuns: link.providerShareRuns,
          abortProviderShareReshare: link.abortProviderShareReshare,
          createReceivedCatalogInvoke: link.createReceivedCatalogInvoke,
          invokeRemote: createWatchedSharesInvoke(link),
        };
      },
    },
    approvals: approvals.current,
    connect(activation: { entry(): object | null }, opened: { readonly remoteManage: ShareApprovalHooks }): () => void {
      const entry = activation.entry() ?? throwIpcError('PRECONDITION_FAILED', 'Provider sharing is not running');
      return approvals.connect(opened.remoteManage, () => activation.entry() === entry);
    },
  };
}

export type HostProviderShareGroupSources = ReturnType<typeof createHostProviderShareGroupSources>;
