import { randomUUID } from 'node:crypto';

import { and, eq } from 'drizzle-orm';

import { activeOwnerScopeKey } from '../appSessionState.js';
import { getSelfDeviceId } from '../device-link/index.js';
import { findReceivedShare, parseProviderShareAgentDeviceId } from '../device-link/providerShareGuest.js';
import { isPlaceholderDeviceName, readLastKnownDeviceNames } from '../device-link/settings-store.desktop.js';
import { recoveryStage } from '../handoverFailureCore.js';
import { getResolvedMainLocale, t } from '../i18n.desktop.js';
import { createLogger } from '../logger.js';
import { getDbClient } from '../localDb/client/current.js';
import { createMessage } from '../localDb/ipc/messages.js';
import { messages } from '../localDb/schema.js';
import { pluginEngineHostProviderIdFromProviderId, pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { isSubscriptionProvider } from '../../shared/subscriptionAccounts.js';
import { listPluginEngineViews } from '../maker-ipc/pluginEnginesIpc.js';
import { bindSessionPluginEngineAccount, readSessionBoundPluginEngineAccountOn } from '../plugin-engine-accounts/runtime.js';
import { markProviderGroupReleased, readProviderGroupBinding } from '../provider-group/bindings.desktop.js';
import { readProviderGroup } from '../provider-group/store.js';
import { bindSessionSubscriptionAccount, readSessionBoundSubscriptionAccountOn, readSubscriptionSessionAccount } from '../subscription-accounts/runtime.js';
import { localAccountSourceName, localProviderView, refreshAutoModelGroupRoutes, resolveDesktopBoundScheduleModelGroup, resolver } from './desktopResolver.js';
import { bindModelGroupSession, isModelGroupSessionBound, readModelGroupSessionBindingRevision } from './sessionBindings.js';
import { createModelGroupSessionStart } from './sessionStart.js';
import { recordRouteSourceFailure } from './sourceCooldown.js';
import { registerModelGroupStartBridge } from './startBridge.js';

const log = createLogger('model-groups:session-start');
const LOCATION_NAME_WARNING_INTERVAL_MS = 60_000;
let lastLocationNameWarningAt = Number.NEGATIVE_INFINITY;

async function userMessageAt(sessionId: string, clientId: string): Promise<number | null> {
  const [row] = await getDbClient().drizzle.select({ createdAt: messages.createdAt }).from(messages)
    .where(and(eq(messages.sessionId, sessionId), eq(messages.clientId, clientId), eq(messages.role, 'user')))
    .limit(1);
  const value = row?.createdAt as unknown;
  const at = value instanceof Date ? value.getTime() : typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isFinite(at) ? at : null;
}

export function resolveDesktopModelGroupLocationName(agentDeviceId: string): string {
  const shareId = parseProviderShareAgentDeviceId(agentDeviceId);
  if (shareId) {
    const share = findReceivedShare(shareId, { retainUnavailable: true });
    const ownerName = share?.owner?.displayName?.trim();
    if (ownerName) {
      return t('providerShare.received.fromOwner').replaceAll('{{name}}', () => ownerName);
    }
    return t('bots.cloud.unknownDevice' as never) as string;
  }
  try {
    const raw = readLastKnownDeviceNames()[agentDeviceId];
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (trimmed && trimmed !== agentDeviceId && !isPlaceholderDeviceName(trimmed)) {
      return trimmed;
    }
    if (agentDeviceId === getSelfDeviceId()) {
      return t('bots.cloud.thisComputer' as never) as string;
    }
  } catch (error) {
    const now = performance.now();
    if (now - lastLocationNameWarningAt >= LOCATION_NAME_WARNING_INTERVAL_MS) {
      lastLocationNameWarningAt = now;
      log.warn('model group route device name resolution failed', {
        code: recoveryStage(error) ?? 'DEVICE_NAME_LOOKUP_FAILED',
      });
    }
  }
  return t('bots.cloud.unknownDevice' as never) as string;
}

export const modelGroupSessionStart = createModelGroupSessionStart({
  resolve: (request, limits) => resolver.resolve(request, limits),
  discardDecision: id => resolver.discard(id),
  commit: (decisionId, adopted) => {
    try {
      resolver.commit(decisionId, adopted);
    } catch (error) {
      log.warn('model group start commit failed', { error: String(error) });
    }
  },
  bind: (sessionId, selection, pickedKey, options) => bindModelGroupSession(sessionId, selection, pickedKey, Date.now(), options),
  isBound: (...args) => isModelGroupSessionBound(...args),
  bindingRevision: sessionId => readModelGroupSessionBindingRevision(sessionId),
  recordFailure: (target, options) => {
    const scope = activeOwnerScopeKey();
    if (options?.unavailableDeviceId) {
      recordRouteSourceFailure(scope, { agentDeviceId: options.unavailableDeviceId }, 'device');
    } else if (options?.connectionUnreachable) {
      recordRouteSourceFailure(scope, target, 'connection', { providerWide: true });
    } else if (options?.accountUnavailable) {
      recordRouteSourceFailure(scope, target, 'connection');
    } else {
      recordRouteSourceFailure(scope, target, 'model');
    }
  },
  readBoundAccount: (sessionId, providerId) => pluginEngineKeyFromProviderId(providerId)
    ? readSessionBoundPluginEngineAccountOn(sessionId, providerId)
    : readSessionBoundSubscriptionAccountOn(sessionId, providerId),
  sourceNameFor: (candidate) => localAccountSourceName(candidate),
  pinLocalSource: async (sessionId, { providerId, accountId }) => {
    const hostProviderId = pluginEngineHostProviderIdFromProviderId(providerId);
    const effectiveProviderId = hostProviderId ?? providerId;
    if (accountId) {
      if (!hostProviderId && pluginEngineKeyFromProviderId(providerId)) {
        await bindSessionPluginEngineAccount(sessionId, providerId, accountId).catch(() => undefined);
      } else {
        await bindSessionSubscriptionAccount(sessionId, effectiveProviderId, accountId).catch(() => undefined);
      }
    }
    if (readProviderGroup(effectiveProviderId)) {
      await markProviderGroupReleased(sessionId, { providerId: effectiveProviderId }).catch(() => undefined);
    }
  },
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
  t: (key, values) => t(key).replace(/\{\{(\w+)\}\}/g, (match, name: string) => String(values?.[name] ?? match)),
  locale: () => getResolvedMainLocale(),
  locationName: resolveDesktopModelGroupLocationName,
  harnessName: (route) => {
    if (route.agentKind !== 'acp' || !pluginEngineHostProviderIdFromProviderId(route.providerId)) return undefined;
    const key = pluginEngineKeyFromProviderId(route.providerId);
    return key ? listPluginEngineViews().find((engine) => engine.key === key)?.name : undefined;
  },
  now: () => Date.now(),
  createToken: () => randomUUID(),
  innerChoice: async (sessionId, route) => {
    const effectiveProviderId = pluginEngineHostProviderIdFromProviderId(route.providerId) ?? route.providerId;
    const binding = readProviderGroup(effectiveProviderId) ? readProviderGroupBinding(sessionId) : null;
    const member = binding ? readProviderGroup(effectiveProviderId)?.members.find((item) => item.key === binding.memberKey) : undefined;
    if (member && member.kind !== 'local') return member.label || null;
    const view = localProviderView(effectiveProviderId);
    if ((view?.subscriptionAccountKeys?.length ?? 0) < 2) return null;
    const pool = isSubscriptionProvider(effectiveProviderId) ? effectiveProviderId : view?.subscriptionAccountPool ?? view?.subscriptionPool;
    if (!isSubscriptionProvider(pool)) return null;
    const account = await readSubscriptionSessionAccount(pool, { sessionId, model: route.model, routeProviderId: effectiveProviderId });
    if (account.state !== 'bound') return null;
    return account.account.identity || (t('providerGroup.member.accountFallback' as never, { index: account.account.number } as never) as string);
  },
});

registerModelGroupStartBridge({
  resolve: (request) => resolver.resolve(request),
  commit: (decisionId) => resolver.commit(decisionId),
  refresh: () => refreshAutoModelGroupRoutes(),
  prepare: modelGroupSessionStart.prepare,
  discard: modelGroupSessionStart.discard,
  retrySharedAcp: modelGroupSessionStart.retrySharedAcp,
  retryNext: modelGroupSessionStart.retryNext,
  isBound: modelGroupSessionStart.isBound,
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
