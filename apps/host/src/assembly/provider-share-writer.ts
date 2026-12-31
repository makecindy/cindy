import path from 'node:path';
import { createShareWriter, type ShareWriterAdmission, type ShareWriterAuthority, type ShareWriteView } from '../agent/wave4/providerShareWriterCore.js';

export const HOST_SHARE_WRITER_NOTES = {
  dormant: '本文件只提供工厂，不注册通道、不启动分享生命周期、不新增轮询或常驻写者；第 7b 切换包按证据目录的合装步骤接入。',
  admission: 'admission 传 profileOccupancy.admission（profile 准入），不是会话租约；会话租约仍经 createShareWriteAuthority 的 lease 进入授权。',
  deliveryScope: 'shareDeliveryScope 给 createShareWriteAuthority 的 deliveryScope：与 lifecycle 的作用域键同源但去掉 hold 代次、不因 hold 变空，用来让同属主仅 hold 变化时已提交的回执照常送达。',
  usage: 'usageFile 是 U 根下跨账号共用的 remote-agent/provider-share-usage.json；它和 .delta.json 用同一把文件闸，lifecycle 的 effects.withWriter 接 usageWriter()。',
} as const;

export interface ShareDeliveryScopeLists {
  isAuthenticated(): boolean;
  isBoundaryPending(): boolean;
  shareOwnerKey(): unknown;
  ownerLifetime(): unknown;
  ownerScopeKey(): unknown;
  authorityOwnerKey(): unknown;
  endpoint(): unknown;
  authRealm(): unknown;
  encryptedSharing(): unknown;
  sharingPolicyGeneration(): unknown;
}

export interface ShareDeliveryScopeOwned {
  selfDeviceId(): string | null | undefined;
}

export function shareDeliveryScope(lists: ShareDeliveryScopeLists, owned: ShareDeliveryScopeOwned): () => string | null {
  return () => {
    if (!lists.isAuthenticated() || lists.isBoundaryPending()) return null;
    const deviceId = owned.selfDeviceId();
    if (!deviceId) return null;
    return JSON.stringify([lists.shareOwnerKey(), deviceId, lists.ownerLifetime(), lists.ownerScopeKey(), lists.authorityOwnerKey(),
      lists.endpoint(), lists.authRealm(), lists.encryptedSharing(), lists.sharingPolicyGeneration()]);
  };
}

export function createHostShareWriter(input: {
  authority: ShareWriterAuthority;
  admission(): ShareWriterAdmission | null;
  userDataDir: string;
}) {
  const writer = createShareWriter({ authority: input.authority, admission: input.admission });
  const usageFile = path.join(input.userDataDir, 'remote-agent', 'provider-share-usage.json');
  return {
    ...writer,
    usageFile,
    usageWriter: (view?: ShareWriteView) => writer.withWriter(usageFile, view),
  };
}

export type HostShareWriter = ReturnType<typeof createHostShareWriter>;
