import { providerShareMemberNotes } from '../../../desktop/src/main/device-link/providerShareMemberNotes.js';
import { captureProviderManagementScope } from '../../../desktop/src/main/provider-group/managementScope.js';
import type { ShareOwnerHandle } from '../agent/wave4/providerShareLifecycleCore.js';
import {
  createHostProviderShareOwnerWriteApi, hostProviderShareOwnerRuntime, type HostProviderShareOwnerWriteNetwork,
} from '../agent/wave4/providerShareOwnerWriteHostCore.js';
import {
  createProviderShareOwnerWriteLocal, type ProviderShareOwnerWriteLocalSources,
} from '../agent/wave4/providerShareOwnerWriteLocalCore.js';

export const HOST_PROVIDER_SHARE_OWNER_WRITE_NOTES = {
  dormant: '休眠装配：第 7 单切换前不进 hostIpcEntries，也不被生产模块加载。',
  agentNet: 'agentNet 在 4c-1（#22995）合入前不接，缺这个端口时所有服务器写一律 UNSUPPORTED，Host 不写 provider-share 路由。',
  approvalWindows: '请求免打扰窗口是桌面通知界面的状态，Host 不接；未接时 create-link 拒绝，第 7 单随切换补。',
} as const;

export interface HostProviderShareOwnerWriteDeps {
  lifecycle: { owner(): ShareOwnerHandle | null };
  lists: Pick<HostProviderShareOwnerWriteNetwork, 'serverApi' | 'endpoint' | 'ownerScopeKey' | 'isAuthenticated' | 'isBoundaryPending' | 'isProfileHeld'>;
  authEndpoint(): string;
  deviceId(): string | null;
  profileHoldGeneration(): number;
  agentNet?: ProviderShareOwnerWriteLocalSources['agentNet'];
  link?: ProviderShareOwnerWriteLocalSources['link'];
  forceV1ForProvider?: ProviderShareOwnerWriteLocalSources['forceV1ForProvider'];
  forceLegacyProvider?: ProviderShareOwnerWriteLocalSources['forceLegacyProvider'];
  approvalWindows?: ProviderShareOwnerWriteLocalSources['approvalWindows'];
  memberNotes?: ProviderShareOwnerWriteLocalSources['memberNotes'];
  listSource?: ProviderShareOwnerWriteLocalSources['listSource'];
  captureOwner?(): () => void;
  assertCurrent(): void;
}

export function createHostProviderShareOwnerWrite(deps: HostProviderShareOwnerWriteDeps) {
  const { lists, agentNet } = deps;
  const api = createHostProviderShareOwnerWriteApi({
    serverApi: lists.serverApi, endpoint: lists.endpoint, authEndpoint: deps.authEndpoint, deviceId: deps.deviceId,
    ownerScopeKey: lists.ownerScopeKey, profileHoldGeneration: deps.profileHoldGeneration,
    isAuthenticated: lists.isAuthenticated, isBoundaryPending: lists.isBoundaryPending, isProfileHeld: lists.isProfileHeld,
    allowsLegacy: () => agentNet?.allowsLegacy() ?? false,
    owner: () => deps.lifecycle.owner(),
  });
  return createProviderShareOwnerWriteLocal({
    owner() {
      const owner = deps.lifecycle.owner();
      return owner && hostProviderShareOwnerRuntime(owner);
    },
    api, agentNet, link: deps.link, approvalWindows: deps.approvalWindows,
    ...(deps.forceV1ForProvider ? { forceV1ForProvider: deps.forceV1ForProvider } : {}),
    ...(deps.forceLegacyProvider ? { forceLegacyProvider: deps.forceLegacyProvider } : {}),
    memberNotes: deps.memberNotes ?? providerShareMemberNotes,
    ...(deps.listSource ? { listSource: deps.listSource } : {}),
    captureOwner: () => deps.captureOwner?.() ?? captureProviderManagementScope(),
    assertCurrent: () => deps.assertCurrent(),
  });
}
