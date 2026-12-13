import { randomUUID } from 'node:crypto';

import { and, eq } from 'drizzle-orm';

import { getResolvedMainLocale, t } from '../i18n.desktop.js';
import { createLogger } from '../logger.js';
import { getDbClient } from '../localDb/client/current.js';
import { createMessage } from '../localDb/ipc/messages.js';
import { messages } from '../localDb/schema.js';
import { pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { isSubscriptionProvider } from '../../shared/subscriptionAccounts.js';
import { bindSessionPluginEngineAccount, readSessionBoundPluginEngineAccountOn } from '../plugin-engine-accounts/runtime.js';
import { markProviderGroupReleased, readProviderGroupBinding } from '../provider-group/bindings.desktop.js';
import { readProviderGroup } from '../provider-group/store.js';
import { bindSessionSubscriptionAccount, readSessionBoundSubscriptionAccountOn, readSubscriptionSessionAccount } from '../subscription-accounts/runtime.js';
import { localAccountSourceName, localProviderView, refreshAutoModelGroupRoutes, resolveDesktopBoundScheduleModelGroup, resolver } from './desktopResolver.js';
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
  commit: (decisionId, adopted) => {
    try {
      resolver.commit(decisionId, adopted);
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
  readBoundAccount: (sessionId, providerId) => pluginEngineKeyFromProviderId(providerId)
    ? readSessionBoundPluginEngineAccountOn(sessionId, providerId)
    : readSessionBoundSubscriptionAccountOn(sessionId, providerId),
  sourceNameFor: (candidate) => localAccountSourceName(candidate),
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
  locationName: () => t('bots.cloud.unknownDevice' as never) as string,
  now: () => Date.now(),
  createToken: () => randomUUID(),
  innerChoice: async (sessionId, route) => {
    const binding = readProviderGroup(route.providerId) ? readProviderGroupBinding(sessionId) : null;
    const member = binding ? readProviderGroup(route.providerId)?.members.find((item) => item.key === binding.memberKey) : undefined;
    if (member && member.kind !== 'local') return member.label || null;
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

export { resolveDesktopBoundScheduleModelGroup };

export function commitDesktopBoundScheduleModelGroupDecision(decisionId: string): void {
  try {
    resolver.commit(decisionId);
  } catch (error) {
    log.warn('bound schedule model group commit failed', { error: String(error) });
  }
}
