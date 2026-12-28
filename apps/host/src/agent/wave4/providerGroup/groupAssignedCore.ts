import { isPluginGroupProviderId } from '../../../../../desktop/src/shared/pluginGroupIdentity.js';

export const PROVIDER_GROUP_ASSIGNED_NOTES = {
  role: 'Host 派到别的电脑时，按桌面 maker-host 的 isGroupAssigned 同一判定给 open 带 groupAssigned：会话有分组绑定且不是插件分组。对端据此要求这一轮先有分组快速策略绑定，没有绑定就不放开快速。',
  timing: '执行核心在交给设备启动器之前已写好本轮分组绑定，启动器在启动时读取，首轮与续轮都能读到。',
  unchanged: '没有分组绑定的会话不带这个字段，open 请求与原来完全一致；插件分组在 Host 仍按现状拒绝，不走这里。',
} as const;

export function isHostGroupAssigned(binding: { providerId: string } | null | undefined): boolean {
  return !!binding && !isPluginGroupProviderId(binding.providerId);
}
