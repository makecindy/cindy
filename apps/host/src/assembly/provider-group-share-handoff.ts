import type { HostShareDirectoryAccess } from '../agent/wave4/providerShareAccessCore.js';
import type { GroupDeviceAccess } from '../agent/wave4/providerGroup/deviceDispatchCore.js';
import {
  createProviderGroupShareHandoff, type ProviderGroupShareExecutor, type ProviderGroupShareTarget, type ProviderGroupShareTaskRead,
} from '../agent/wave4/providerGroup/shareHandoffCore.js';

export const HOST_PROVIDER_GROUP_SHARE_HANDOFF_NOTES = {
  dormant: '分组共享成员交接装配：休眠，暂无生产导入者，不注册通道、不进 IPC 入口表和 main.ts，不起定时器。',
  executor: '只认分享出站装配暴露的同一个 executor（出站读授权用的也是它），不另建租约、续租或发送；writable() 为假时视同没有 executor，共享成员在选择前被排除。',
  access: '分享授权复用共享目录的 captureShareGuestAccess（账号、hold 代次、分享 active、memberId 与主机、accessEpoch、撤销证据），同一个凭据既交给交接核心，也交给设备分派预约的 shareAccess。',
  route: 'routeReady(target, sessionId, executorDeviceId) 由接线方证明：会话启动器与历史已能把这条会话真正派到共享电脑；选择前 executorDeviceId 为 null，拿到授权后是属主实际分到的电脑，有历史的会话换了电脑必须返回假。没有证明、返回假或抛错一律视为不可达，共享成员被排除，执行层原有拒绝保留；只拿到租约不算交接成功。',
  task: 'readTask 读会话表里的引擎与模型，交接前后用来核对准入时冻结的任务。',
} as const;

export interface HostProviderGroupShareDeps {
  writable(): boolean;
  executor(): ProviderGroupShareExecutor | null;
  shareDirectory(): Pick<HostShareDirectoryAccess, 'captureShareGuestAccess'> | null;
  readTask(sessionId: string): ProviderGroupShareTaskRead | null;
  routeReady?(target: ProviderGroupShareTarget, sessionId: string, executorDeviceId: string | null): boolean;
  now?(): number;
}

function unavailable(): never {
  throw new Error('[REMOTE_AGENT_SHARE_UNAVAILABLE] shared provider access is unavailable on this computer');
}

export function createHostProviderGroupShare(deps: HostProviderGroupShareDeps) {
  const captureAccess = (shareId: string) => {
    if (!deps.writable()) unavailable();
    return deps.shareDirectory()?.captureShareGuestAccess(shareId) ?? unavailable();
  };
  const routable = (target: ProviderGroupShareTarget, sessionId: string, executorDeviceId: string | null) => {
    try {
      return deps.writable() && deps.routeReady?.(target, sessionId, executorDeviceId) === true;
    } catch {
      return false;
    }
  };
  const handoff = createProviderGroupShareHandoff({
    captureAccess,
    executor: () => (deps.writable() ? deps.executor() : null),
    readTask: deps.readTask,
    routable,
    ...(deps.now ? { now: deps.now } : {}),
  });
  const shareAccess = (shareId: string): GroupDeviceAccess | null => {
    try {
      const access = captureAccess(shareId);
      return () => { if (!deps.writable()) unavailable(); access.assertCurrent(); };
    } catch {
      return null;
    }
  };
  return { handoff, shareAccess };
}

export type HostProviderGroupShare = ReturnType<typeof createHostProviderGroupShare>;
