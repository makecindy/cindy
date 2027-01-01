import { z } from 'zod';
import type { LiziMcpSessionContext } from '../types.js';
import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import { accountProviderId } from './app_models.js';
import { errorPayload, okPayload } from './_payload.js';

export interface SubscriptionUsageCallbacks {
  read(context: LiziMcpSessionContext, providerId?: string, device?: string): Promise<Record<string, unknown>>;
  readProviderAccounts?: SubscriptionUsageCallbacks['read'];
  readSession?(context: LiziMcpSessionContext, sessionId: string): Promise<Record<string, unknown>>;
}

export const subscriptionUsageInputSchema = z.strictObject({
  providerId: z.string().regex(/^[a-z0-9_-]{1,40}$/).optional(),
  device: z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/).optional(),
});

const PUBLIC_SUBSCRIPTION_USAGE_ERRORS: Readonly<Record<string, string>> = {
  REMOTE_UNSUPPORTED: '目标电脑的版本不支持跨电脑查询订阅用量，请更新目标电脑。',
  UNSUPPORTED_CAPABILITY: '目标电脑不支持跨电脑查询订阅用量，请更新目标电脑。',
  REMOTE_DEVICE_OFFLINE: '目标电脑不在线，无法查询订阅用量。',
  REMOTE_DISABLED: '目标电脑未允许本机远程控制，无法查询订阅用量。',
  REMOTE_ACCESS_REVOKED: '目标电脑已撤销远程控制授权，无法查询订阅用量。',
  REMOTE_UNAVAILABLE: '暂时无法连接目标电脑，请稍后重试。',
  SUBSCRIPTION_PROVIDER_NOT_FOUND: '没有找到这个供应商编号，可能已被删除或填写有误。省略 providerId 可查看全部订阅账号。',
  PERMISSION_DENIED: '当前调用无权读取目标电脑的订阅用量。',
};

export function projectSubscriptionUsageError(error?: unknown): { code: string; message: string } {
  const rawCode = typeof (error as { code?: unknown } | null)?.code === 'string'
    ? (error as { code: string }).code
    : error instanceof Error
      ? /(?:^|:\s*(?:Error:\s*)?)\[([A-Z0-9_]+)\]/.exec(error.message)?.[1] ?? ''
      : '';
  if (rawCode && Object.hasOwn(PUBLIC_SUBSCRIPTION_USAGE_ERRORS, rawCode)) {
    return { code: rawCode, message: PUBLIC_SUBSCRIPTION_USAGE_ERRORS[rawCode]! };
  }
  return { code: 'SUBSCRIPTION_USAGE_UNAVAILABLE', message: '订阅用量未能读取；账号或插件授权可能已变化。' };
}

export function registerSubscriptionUsageTools(registry: XdtHelperToolRegistry, callbacks: SubscriptionUsageCallbacks,
  current: () => LiziMcpSessionContext): void {
  const handleRead = (read: SubscriptionUsageCallbacks['read']) =>
    async ({ providerId, device }: z.infer<typeof subscriptionUsageInputSchema>) => {
      const context = current();
      if (context.remoteHostId || (!context.sessionId && !context.hostCaller))
        return errorPayload('CAPABILITY_NOT_AVAILABLE', '此用量接口只支持执行电脑上的本机任务或已获准插件。');
      try {
        const result = device !== undefined
          ? await read(context, providerId, device)
          : await read(context, providerId);
        return okPayload(result);
      }
      catch (error) {
        const failure = projectSubscriptionUsageError(error);
        return errorPayload(failure.code, failure.message);
      }
    };
  registry.register({ name: 'get_subscription_usage', category: 'usage',
    description: '只读查询本机或同账号已授权电脑上当前 Cindy 账号已连接的 Claude/Codex 订阅用量。返回每个账号的本地标识、供应商、套餐、额度窗口、更新时间和数据状态；省略 providerId 读取全部订阅账号，已并入账号组的旧供应商编号仍返回对应账号，编号不存在时报错；省略 device 或传 local 查询本机，传其他电脑的 deviceId（来自 host_devices / list_machines / list_history_devices）查询那台电脑的已脱敏订阅投影。与界面共用缓存，不强制刷新。没有数据不是零用量；不含邮箱、凭证、目录、内部身份指纹或他人分享供应商的账号。插件需声明 agent.hostTools:["usage"]。',
    inputShape: subscriptionUsageInputSchema.shape,
    handler: handleRead(callbacks.read),
  });
  if (callbacks.readProviderAccounts) registry.register({ name: 'get_provider_account_usage', category: 'usage',
    description: '只读查询本机或同账号已授权电脑菜单栏中的供应商套餐额度，支持 Kimi Code 和报告额度的插件引擎。返回窗口、已用百分比、重置时间、余额或不限量状态；时间戳以毫秒计。可按 providerId 筛选，省略 device 查询本机。插件需声明 usage。',
    inputShape: { ...subscriptionUsageInputSchema.shape, providerId: accountProviderId.optional() },
    handler: handleRead(callbacks.readProviderAccounts),
  });
  const readSession = callbacks.readSession;
  if (readSession) registry.register({ name: 'get_session_quota', category: 'usage',
    description: '只读查询指定任务实际执行来源的额度。支持本机、同账号已授权电脑和获准查看额度的分享供应商。没有可确认读数时返回 unavailable。插件需声明 usage。不返回任务内容、设备或账号标识。',
    inputShape: { sessionId: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/) },
    handler: async ({ sessionId }) => {
      const context = current();
      if (context.remoteHostId || (!context.sessionId && !context.hostCaller))
        return errorPayload('CAPABILITY_NOT_AVAILABLE', '此额度接口需要当前用户的本机任务或已获准插件。');
      try { return okPayload(await readSession(context, sessionId)); }
      catch {
        const failure = projectSubscriptionUsageError();
        return errorPayload(failure.code, failure.message);
      }
    },
  });
}
