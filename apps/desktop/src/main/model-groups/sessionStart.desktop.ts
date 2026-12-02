/**
 * 新建任务按模式选来源的桌面装配(sessionStart.ts)：选路用本机的模型组解析器，说明写在第一轮那条用户消息下面。
 * 依赖都是顶层静态导入(architecture-invariants §2)；端口都在调用时转调(§5)，模块加载时不取任何依赖的值。
 */
import { randomUUID } from 'node:crypto';

import { and, eq } from 'drizzle-orm';

import { getResolvedMainLocale, t } from '../i18n.desktop.js';
import { createLogger } from '../logger.js';
import { getDbClient } from '../localDb/client/current.js';
import { createMessage } from '../localDb/ipc/messages.js';
import { messages } from '../localDb/schema.js';
import { pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { isSubscriptionProvider } from '../../shared/subscriptionAccounts.js';
import { bindSessionPluginEngineAccount } from '../plugin-engine-accounts/runtime.js';
import { markProviderGroupReleased, readProviderGroupBinding } from '../provider-group/bindings.desktop.js';
import { readProviderGroup } from '../provider-group/store.js';
import { bindSessionSubscriptionAccount, readSubscriptionSessionAccount } from '../subscription-accounts/runtime.js';
import { localProviderView, refreshAutoModelGroupRoutes, resolver } from './desktopResolver.js';
import { bindModelGroupSession } from './sessionBindings.js';
import { createModelGroupSessionStart } from './sessionStart.js';
import { registerModelGroupStartBridge } from './startBridge.js';

const log = createLogger('model-groups:session-start');

async function userMessageAt(sessionId: string, clientId: string): Promise<number | null> {
  const [row] = await getDbClient().drizzle.select({ createdAt: messages.createdAt }).from(messages)
    .where(and(eq(messages.sessionId, sessionId), eq(messages.clientId, clientId), eq(messages.role, 'user')))
    .limit(1);
  const value = row?.createdAt as unknown;
  const at = value instanceof Date ? value.getTime() : typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isFinite(at) ? at : null;
}

export const modelGroupSessionStart = createModelGroupSessionStart({
  resolve: (request) => resolver.resolve(request),
  commit: (decisionId) => {
    try {
      resolver.commit(decisionId);
    } catch (error) {
      log.warn('model group start commit failed', { error: String(error) });
    }
  },
  bind: (sessionId, selection, pickedKey, options) => bindModelGroupSession(sessionId, selection, pickedKey, Date.now(), options),
  pinLocalSource: async (sessionId, { providerId, accountId }) => {
    if (accountId) {
      if (pluginEngineKeyFromProviderId(providerId)) {
        await bindSessionPluginEngineAccount(sessionId, providerId, accountId).catch(() => undefined);
      } else {
        await bindSessionSubscriptionAccount(sessionId, providerId, accountId).catch(() => undefined);
      }
    }
    if (readProviderGroup(providerId)) {
      await markProviderGroupReleased(sessionId, { providerId }).catch(() => undefined);
    }
  },
  // 派发钩子在那条用户消息落库之后才调，直接按 clientId 找。
  writeNote: (sessionId, note, { clientId, anchorClientId }) => {
    void (async () => {
      const userAt = await userMessageAt(sessionId, anchorClientId).catch(() => null);
      await createMessage(sessionId, {
        clientId,
        role: 'assistant',
        content: '',
        agentMeta: { pluginModelRoute: note } as never,
        ...(userAt !== null ? { createdAt: userAt + 1 } : {}),
      });
    })().catch((error: unknown) => log.warn('model group start note failed', { sessionId, error: String(error) }));
  },
  t: (key, values) => t(key as never, values as never) as string,
  locale: () => getResolvedMainLocale(),
  // 主进程没有其他电脑的名单：写「另一台电脑」，与界面里名单查不到时的写法相同。
  locationName: () => t('bots.cloud.unknownDevice' as never) as string,
  now: () => Date.now(),
  createToken: () => randomUUID(),
  innerChoice: async (sessionId, route) => {
    // 电脑组：这个任务分到组里哪一台。别的电脑写电脑名，分享来的写组里记下的那个分享的名字；分到本机再看账号。
    const binding = readProviderGroup(route.providerId) ? readProviderGroupBinding(sessionId) : null;
    const member = binding ? readProviderGroup(route.providerId)?.members.find((item) => item.key === binding.memberKey) : undefined;
    if (member && member.kind !== 'local') return member.label || null;
    // 几个账号的连接：这个任务绑定的那个账号。只有一个账号时不写，免得每条说明都带上账号名。
    const view = localProviderView(route.providerId);
    if ((view?.subscriptionAccountKeys?.length ?? 0) < 2) return null;
    const pool = isSubscriptionProvider(route.providerId) ? route.providerId : view?.subscriptionAccountPool ?? view?.subscriptionPool;
    if (!isSubscriptionProvider(pool)) return null;
    const account = await readSubscriptionSessionAccount(pool, { sessionId, model: route.model, routeProviderId: route.providerId });
    if (account.state !== 'bound') return null;
    return account.account.identity || (t('providerGroup.member.accountFallback' as never, { index: account.account.number } as never) as string);
  },
});

registerModelGroupStartBridge({
  resolve: (request) => resolver.resolve(request),
  commit: (decisionId) => resolver.commit(decisionId),
  refresh: () => refreshAutoModelGroupRoutes(),
  prepare: modelGroupSessionStart.prepare,
  attach: modelGroupSessionStart.attach,
  dispatched: modelGroupSessionStart.dispatched,
});
