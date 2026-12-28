import type { HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { PROVIDER_GROUP_IPC } from '../../shared/providerGroup.js';
import {
  createHostGroupChangedBridge,
  type HostGroupChangedBridgeDeps,
} from './hostOwnedGroupCore.js';

export const PROVIDER_GROUP_CUTOVER_NOTES = {
  single: '7a 桌面半边的唯一装配点：bootstrap 在装 Host 代理之前建一次。是否切换只看「客户端模式且 Host 合同声明 provider-group:command」；主干共享注册表未声明该通道时恒为假，独立桌面与过渡期客户端行为不变。',
  retire: '开关为真时，bootstrap 不注册桌面窗口分组 IPC（registerProviderGroupIpc）与桌面转分享执行者（registerProviderGroupReshare），对端入口（registerProviderGroupRemoteHandler）不再传桌面 onGroupChanged 回调，仅保留 7b 迁移前的共享/续跑/只读路径。',
  push: 'onPluginPush 在 relayHost 与 providerShare 之后交给 receivePush。开关关闭时 receivePush 直接返回 false、不认领；开关打开时按当前属主戳认领 provider-group:changed，向主窗与侧栏发一次并通知桌面分享侧一次。',
  writers: '桌面各分组落盘写口（store、bindings.desktop、fastPolicyStore、remoteRegistration、sessionPrefs、coolingStore）经同一条件判定 hostOwnsGroups，切管后一律按 PRECONDITION_FAILED 拒绝写入。',
} as const;

export interface ProviderGroupCutoverInput {
  hostClientMode: boolean;
  entries: readonly HostIpcEntry[];
  push: HostGroupChangedBridgeDeps;
}

export function providerGroupHostDeclaresCommand(entries: readonly HostIpcEntry[]): boolean {
  return entries.some(entry => entry.channel === PROVIDER_GROUP_IPC.COMMAND);
}

export function isProviderGroupHostOwned(
  hostClientMode: boolean,
  entries: readonly HostIpcEntry[],
): boolean {
  return hostClientMode && providerGroupHostDeclaresCommand(entries);
}

export function createProviderGroupCutover(input: ProviderGroupCutoverInput) {
  const hostOwnsGroups = isProviderGroupHostOwned(input.hostClientMode, input.entries);
  const bridge = createHostGroupChangedBridge(input.push);
  return {
    hostOwnsGroups,
    remoteHandlerOptions(onGroupChanged: (providerId: string) => void): { onGroupChanged?: (providerId: string) => void } {
      return hostOwnsGroups ? {} : { onGroupChanged };
    },
    receivePush(channel: string, payload: unknown, ownerStamp: unknown): boolean {
      return hostOwnsGroups ? bridge.receive(channel, payload, ownerStamp) : false;
    },
  };
}

export type ProviderGroupCutover = ReturnType<typeof createProviderGroupCutover>;
