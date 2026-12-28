import type { DeviceLinkClientOptions } from '@cindy/device-link';
import {
  createReceivedDirectoryShareSessionAdapter,
  type ReceivedDirectoryShareSessionSources,
} from '../agent/wave4/receivedDirectoryShareSessionCore.js';
import type { createHostDeviceLink } from '../device-link.js';
import {
  readHostRemoteContextWindowCatalog,
  wireProviderDirectory,
  type ProviderDirectoryServices,
  type ReceivedShareHostSession,
} from './wiring/provider-directory.js';

export const HOST_RECEIVED_DIRECTORY_SHARE_SESSION_NOTES = {
  dormant: '已收分享目录与分享会话的独立休眠组合装配：只导出工厂，不被生产模块加载、不注册通道、不起计时器、不修改 main.ts 或既有分享会话本体。',
  wiring: '将 wireProviderDirectory 所需的 services、device-link 的 providerDirectory 配置与可选 shareSession 组合在一起；切换单直接传入本机分享域导出的 session（结构化匹配 ReceivedShareHostSession），再将返回的 providerDirectory 交给 createHostDeviceLink，将 directory 绑定到 providerDirectoryFamily。',
  isolation: '未启动、hold、换号、失权或 close() 后 shareSession 立即返回 null，已捕获的会话视图在 authority.current()、access.receivedShares()、ownerStamp() 与 passportId() 同步失效，绝不沿用过期会话；停机时应先停 deviceLink/摘除通道再调用 close()；跨区与同区路由分流仍完全由分享会话与 #25473 既有逻辑负责。',
} as const;

type DirectoryLink = Pick<
  ReturnType<typeof createHostDeviceLink>,
  'adaptReceivedPeerCatalog' | 'createReceivedCatalogInvoke' | 'getSelfDeviceId' | 'state'
>;
type ContextWindowLink = Pick<ReturnType<typeof createHostDeviceLink>, 'invokeRemoteWorker'>;

export interface HostReceivedDirectoryShareSessionDeps extends ReceivedDirectoryShareSessionSources {
  readonly services: ProviderDirectoryServices;
  link(): DirectoryLink | null;
  readonly realm: 'cn' | 'global';
  readonly peerSocket?: DeviceLinkClientOptions['createWebSocket'];
}

export function createHostReceivedDirectoryShareSession(deps: HostReceivedDirectoryShareSessionDeps) {
  const adapter = createReceivedDirectoryShareSessionAdapter({
    session: deps.session,
    ...(deps.passportId ? { passportId: deps.passportId } : {}),
    ...(deps.isCurrent ? { isCurrent: deps.isCurrent } : {}),
    ...(deps.isHeld ? { isHeld: deps.isHeld } : {}),
  });

  const providerDirectory = {
    services: deps.services,
    link: deps.link,
    realm: deps.realm,
    ...(deps.peerSocket ? { peerSocket: deps.peerSocket } : {}),
    shareSession: adapter.shareSession,
  };

  const directory = wireProviderDirectory(deps.services);

  return {
    providerDirectory,
    directory,
    shareSession: adapter.shareSession,
    active: adapter.active,
    close: adapter.close,
    readRemoteContextWindowCatalog(link: ContextWindowLink, deviceId: string) {
      return readHostRemoteContextWindowCatalog(deps.services, link, deviceId);
    },
  };
}

export type HostReceivedDirectoryShareSession = ReturnType<typeof createHostReceivedDirectoryShareSession>;
export type { ReceivedShareHostSession };
