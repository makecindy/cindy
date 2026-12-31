import type { DeviceLinkClientOptions } from '@cindy/device-link';
import { getDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { isProviderShareAgentDeviceId } from '../../../desktop/src/shared/providerShare.js';
import { catalogOptions } from '../agent/wave4/providerCatalogReadCore.js';
import {
  createProviderShareDirectoryCore,
  type ProviderShareDirectoryDomain,
  type ProviderShareDirectoryLink,
  type ProviderShareDirectoryOwnerInput,
  type ProviderShareDirectoryRealm,
  type ProviderShareDirectoryTransportLink,
} from '../agent/wave4/providerShareDirectoryCore.js';
import { requireHostWindowBinding } from '../ipc/document-lifetime.js';
import {
  createHostReceivedDirectoryShareSession,
  type ReceivedShareHostSession,
} from './received-directory-share-session.js';
import type { ProviderDirectoryServices, wireProviderDirectory } from './wiring/provider-directory.js';

export const HOST_PROVIDER_SHARE_DIRECTORY_NOTES = {
  dormant: '分享目录真正装配的独立休眠入口：仅导出工厂，不被生产模块加载、不注册 IPC 通道、不起计时器，不修改 main.ts、CI、切换开关、H3 合同、属主或分组。',
  wiring: '进程启动时调一次 createHostProviderShareDirectory({ services, peerSocket })：把返回的 directory 交给 hostAssemblySources / providerDirectoryFamily，把 readRemoteContextWindowCatalog 供上下文窗口目录读取调用；每个账号运行时调一次 openOwner({ realm, link, domain, ... })，把返回的 providerDirectory 交给 createHostDeviceLink。domain 结构化匹配本机分享域的 session 出口，不重复包装或复制已有工厂。',
  isolation: '每个账号运行时分配独立代次、独立 services 代理与中止信号：换号、跨区切区（cn/global）、失权、hold、passportId 漂移/冲突、retireOwner() 或 close() 时立即令 providerDirectory.link() 返回 null、经 ownerServices.hostWriteRefusal()/serverApi() 阻断本机与入站目录读取、中止在途目录与上下文窗口读取、令已注册的 replyCheck（含 hold 代次钉住）返回 false 并令已捕获的 shareSession 视图同步 fail-closed；旧账号残留的 WeakMap 目录项不会越界服务新账号或未登录期。',
  closing: '推荐停机顺序：摘除通道 -> retireOwner() / close()（或经 lifecycle 挂入 owner-lifecycle）-> deviceLink.stop() -> 分享服务 stop()/close() -> 本机分享域 close()。任意先行关闭顺序（先停 deviceLink、先停服务/域、或先调 close()）均保持幂等与 fail-closed，close() 后拒绝再次 openOwner()。',
} as const;

export interface HostProviderShareDirectoryDeps {
  readonly services: ProviderDirectoryServices;
  readonly peerSocket?: DeviceLinkClientOptions['createWebSocket'];
}

export type HostProviderShareDirectoryOwnerDeps = ProviderShareDirectoryOwnerInput;

export function createHostProviderShareDirectory(deps: HostProviderShareDirectoryDeps) {
  const core = createProviderShareDirectoryCore({
    services: deps.services,
    ...(deps.peerSocket ? { peerSocket: deps.peerSocket } : {}),
    createSessionDirectory: input => createHostReceivedDirectoryShareSession(input),
    assertLocalWindow(caller) {
      if (getDeviceLinkInvokeContext()) {
        throwIpcError('PERMISSION_DENIED', 'Local catalog document required');
      }
      requireHostWindowBinding(caller);
    },
    validateArgs: catalogOptions,
    isShareDevice: isProviderShareAgentDeviceId,
    emptyDirectoryResult: () => ({ ready: false, shares: [] }),
    unavailableError: () => new Error('SHARE_CATALOG_UNAVAILABLE'),
    permissionError: message => createIpcError('PERMISSION_DENIED', message),
    closedError: () => createIpcError('PRECONDITION_FAILED', 'Provider share directory is closed'),
  });

  const directory: ReturnType<typeof wireProviderDirectory> = core.directory;

  return {
    directory,
    openOwner: core.openOwner,
    retireOwner: core.retireOwner,
    close: core.close,
    active: core.active,
    activeRealm: core.activeRealm,
    shareSession: core.shareSession,
    readRemoteContextWindowCatalog: core.readRemoteContextWindowCatalog,
    lifecycle: core.lifecycle,
  };
}

export type HostProviderShareDirectory = ReturnType<typeof createHostProviderShareDirectory>;
export type HostProviderShareDirectoryOwner = ReturnType<HostProviderShareDirectory['openOwner']>;
export type {
  ProviderDirectoryServices,
  ProviderShareDirectoryDomain,
  ProviderShareDirectoryLink,
  ProviderShareDirectoryRealm,
  ProviderShareDirectoryTransportLink,
  ReceivedShareHostSession,
};
