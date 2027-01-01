import type { HostIpcEntry, HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { PROVIDER_SHARE_IPC } from '../../shared/providerShare.js';
import { isProviderShareHostProxyChannel } from './providerShareHostProxyCore.js';
import { createProviderShareWindowDispatch, type ProviderShareWindowDispatchPorts } from './providerShareWindowDispatchCore.js';
import type { ProviderShareWindowTarget } from './providerShareWindowPushCore.js';

export const PROVIDER_SHARE_CUTOVER_NOTES = {
  single: 'B14b 桌面半边的唯一装配点：bootstrap 在装 Host 代理之前建一次。是否切换只看 Host 合同是否声明 provider-share:command，客户端模式下声明即由 Host 代理路由，hostOwnsShareEvents 与之同源；未声明时独立桌面与过渡期客户端行为不变。',
  retire: '切换时在构造里同步退役旧分享运行时，早于 Host 代理注册、Device Link 启动和 registerProviderShareIpc，旧运行时从进程启动起不启动、不注册通道。',
  pair: '两条分享通道必须由 Host 合同同包声明：只声明命令时名单导出既无 Host 路由也无旧处理。',
  group: '分组事件归 7a，主干尚无 hostGroupChanged，这里不传 hostOwnsGroupEvents，分组 CHANGED 不认领。',
} as const;

export interface ProviderShareCutoverLegacy {
  isActive(): boolean;
  retire(): Promise<void>;
}

export interface ProviderShareCutoverProxyPorts {
  currentOwner(): HostIpcOwnerStamp | null;
  issuedLink(command: unknown, result: unknown, owner: HostIpcOwnerStamp): boolean;
}

export interface ProviderShareCutoverInput<W extends ProviderShareWindowTarget, P> {
  hostClientMode: boolean;
  entries: readonly HostIpcEntry[];
  legacy: ProviderShareCutoverLegacy;
  currentOwner(): HostIpcOwnerStamp | null;
  windows: Omit<ProviderShareWindowDispatchPorts<W>, 'currentOwner' | 'hostOwnsShareEvents' | 'hostOwnsGroupEvents'>;
  proxy(ports: ProviderShareCutoverProxyPorts): P;
}

export function providerShareHostDeclaresCommand(entries: readonly HostIpcEntry[]): boolean {
  return entries.some(entry => entry.channel === PROVIDER_SHARE_IPC.COMMAND);
}

export function createProviderShareCutover<W extends ProviderShareWindowTarget, P>(input: ProviderShareCutoverInput<W, P>) {
  const legacyRetired = input.hostClientMode && providerShareHostDeclaresCommand(input.entries);
  if (legacyRetired) void input.legacy.retire();
  const currentOwner = () => input.currentOwner();
  const hostOwnsShareEvents = () => legacyRetired && !input.legacy.isActive();
  const windows = createProviderShareWindowDispatch<W>({ ...input.windows, currentOwner, hostOwnsShareEvents });
  const proxy = input.proxy({ currentOwner, issuedLink: (command, result, owner) => windows.issuedLink(command, result, owner) });
  return {
    legacyRetired,
    hostOwnsShareEvents,
    windows,
    proxy,
    handles: (channel: string) => isProviderShareHostProxyChannel(channel),
  };
}

export type ProviderShareCutover<W extends ProviderShareWindowTarget, P> = ReturnType<typeof createProviderShareCutover<W, P>>;
