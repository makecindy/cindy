import { isDeepStrictEqual } from 'node:util';
import { PROVIDER_GROUP_REMOTE_CHANNEL } from '@cindy/device-link';
import type { ProviderGroupRemoteInvoke } from '../../../../desktop/src/main/provider-group/remoteClient.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { ProviderManagementRequest } from '../../../../desktop/src/shared/providerManagement.js';
import type { GuardedDeviceRead } from '../../device-link/guarded-read.js';
import { isRemoteShareLinkCreate } from './providerGroup/groupCutoverGuardCore.js';
import type { ProviderGroupRemoteManageSources } from './providerGroup/remoteManage.js';

export const PROVIDER_SHARE_GROUP_SOURCES_NOTES = {
  handle: '分组属主只交出一个窄把手：对某台电脑取一次关注连接检查，和通知一次 Fast 策略。同一个分组实例始终是同一个把手，换了实例就是另一个。把手里没有远控管理、分组命令、写者或发送口。',
  unavailable: '分组没有接上，或眼下没有实例（正在换手或打不开）时，groupOwner 每次给出一个新身份。通知器在写盘前会连读两次身份，两次不同就按作用域已变拒绝，所以这时的保存在落盘前就被拒绝，可以重试。不会回 null：null 的意思是“没有分组要通知”，会让保存成功而分组不知道。',
  invoke: '经设备链路只放行一种请求：同账号电脑上「列出我管理的分享」的只读快照。通道和请求内容都必须逐项相同，发出去的是这里自己的那份请求；必须带发送前检查，不用结果缓存。跨账号、分享对端、本机和已停用的电脑由设备链路的访问检查拒绝。',
  reopen: '读取走设备链路带检查的只读入口，不走 invokeRemoteWorker：对方电脑退出或重启会主动关掉链接，后者之后只报「链接已关闭」，不会重开，这几分钟的关注就断在那里；前者和桌面版一样先重开再读，写出前一刻再查一遍访问权和关注是否还有效。读取途中链接被关，这次结果作废。',
  approvals: '出站建链后的关注登记只在分享域正在运行时转给它。没有运行时，建链请求在发到对方电脑之前就被拒绝：对方不会多出一条链接，免打扰窗口文件也不会被写。撤销没有运行时直接忽略，因为没有可撤的关注。',
  instance: '登记口按这一次启动钉住：换号后旧实例的登记口立刻失效，不会把新账号的关注交给旧会话，也不会反过来。还有实例在运行时不能再接第二个。',
} as const;

type Check = () => void;

export interface ShareGroupHandle {
  captureWatchConnection(deviceId: string): Check;
  notifyFastPolicyChanged(): Promise<unknown>;
}

export interface ShareGroupBundle {
  readonly command: { captureShareWatchConnection?(deviceId: string): Check };
  notifyFastPolicyChanged(): Promise<unknown>;
}

export interface ShareWatchLink {
  captureRemoteAgentAccess(peer: string, readOnly?: boolean): Check;
  invokeGuardedDeviceRead(read: GuardedDeviceRead): Promise<unknown>;
}

export type ShareApprovalHooks = Required<Pick<ProviderGroupRemoteManageSources, 'onApprovalWatchRegistered' | 'forgetWatchedRequest'>>;

const OWNED_SHARES: ProviderManagementRequest = { action: 'manage-share', command: { action: 'owned', range: '7d' } };

function refuse(message: string): never {
  throwIpcError('PRECONDITION_FAILED', message);
}

function unsupported(message: string): never {
  throwIpcError('UNSUPPORTED_CAPABILITY', message);
}

export function createShareGroupReader(bundle: () => ShareGroupBundle | null): () => ShareGroupHandle | null {
  const handles = new WeakMap<ShareGroupBundle, ShareGroupHandle>();
  return () => {
    const current = bundle();
    if (!current) return null;
    let handle = handles.get(current);
    if (!handle) {
      handle = Object.freeze({
        captureWatchConnection: (deviceId: string) => current.command.captureShareWatchConnection?.(deviceId)
          ?? unsupported('This provider group cannot check linked computers'),
        notifyFastPolicyChanged: () => current.notifyFastPolicyChanged(),
      });
      handles.set(current, handle);
    }
    return handle;
  };
}

export function createShareGroupSources(group: () => { shareGroup(): ShareGroupHandle | null } | null) {
  return {
    remoteManage() {
      const handle = group()?.shareGroup();
      return handle ? { captureConnection: (deviceId: string) => handle.captureWatchConnection(deviceId) } : null;
    },
    groupOwner() {
      const handle = group()?.shareGroup();
      return handle
        ? { identity: handle, notifyFastPolicyChanged: () => handle.notifyFastPolicyChanged() }
        : { identity: {}, notifyFastPolicyChanged: async () => refuse('The provider group is not ready') };
    },
  };
}

export function createWatchedSharesInvoke(link: ShareWatchLink): ProviderGroupRemoteInvoke {
  return async (deviceId, channel, args, options) => {
    if (channel !== PROVIDER_GROUP_REMOTE_CHANNEL || !isDeepStrictEqual(args, [OWNED_SHARES])) {
      unsupported('Provider sharing can only read the shares managed by another computer');
    }
    const preSend = options?.preSend ?? refuse('A provider share snapshot needs a check before it is sent');
    const access = link.captureRemoteAgentAccess(deviceId, true);
    return await link.invokeGuardedDeviceRead({
      peer: deviceId, channel: PROVIDER_GROUP_REMOTE_CHANNEL, args: [structuredClone(OWNED_SHARES)],
      flightKey: JSON.stringify(['watched-shares', deviceId]), revocationStamp: '', signal: new AbortController().signal,
      assertCurrent() { access(); preSend(); },
    }) as Awaited<ReturnType<ProviderGroupRemoteInvoke>>;
  };
}

export function createShareApprovalBridge() {
  let connected: { readonly hooks: ShareApprovalHooks; running(): boolean } | null = null;
  const current = () => connected?.running() ? connected.hooks : null;
  return {
    current,
    connect(hooks: ShareApprovalHooks, running: () => boolean): () => void {
      if (!running()) refuse('Provider sharing is not running');
      if (current()) refuse('Provider sharing already receives approval watches');
      const mine = connected = { hooks, running };
      return () => { if (connected === mine) connected = null; };
    },
  };
}

export function createShareApprovalGate(hooks: () => ShareApprovalHooks | null, refused: () => never) {
  return {
    assertRequest(request: unknown): void {
      if (isRemoteShareLinkCreate({ action: 'remote-manage', request }) && !hooks()) refused();
    },
    onApprovalWatchRegistered: (watch => (hooks() ?? refused()).onApprovalWatchRegistered(watch)) satisfies ShareApprovalHooks['onApprovalWatchRegistered'],
    forgetWatchedRequest: (requestId => { hooks()?.forgetWatchedRequest(requestId); }) satisfies ShareApprovalHooks['forgetWatchedRequest'],
  };
}
