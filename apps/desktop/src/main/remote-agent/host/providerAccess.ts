import {
  actualSourceIdForModel,
  findCatalogModel,
  effectiveSourceIdForModel,
  type AgentKind,
  type ProviderView,
} from '@cindy/model-providers';
import { isProviderSharePeer } from '@cindy/device-link';
import { adaptProviderShareToExecutionSubject } from '@cindy/maker-shared/execution-policy';
import { registerGuestProviderRoute, guestProviderModelAllowed, guestProviderRouteForToken } from '../../maker-host/guest-provider-route-store.js';
import { providerWeeklyQuotaSource } from '../../../shared/providerQuotaSource.js';
import type { GuestRequestUsage } from '../../maker-host/guest-provider-route-store.js';
import {
  hasActiveMemberBudgetRestriction,
  isMemberBudgetPaused,
  isMemberTokenLimitPaused,
} from '../../../shared/providerShareBudget.js';
import { getSessionSubscriptionAccount, readPoolExecutionRoute } from '../../subscription-accounts/session.js';
import { sharedCodexTurnValue } from './sharedCodexTurnValue.js';
import type { RemoteAgentHostDeps } from './runHost.js';
import { resolveSessionRuntimeAxes } from '../../maker-ipc/sessionRuntimeControl.js';

export function createGuestProviderRouteBinder(deps: {
  recordRequestUsage?(controller: string, providerId: string, kind: AgentKind, sample: GuestRequestUsage): void;
  receiptMeteringAllowed?(controller: string, sessionId: string): boolean;
  readProviders(): Promise<readonly ProviderView[]>;
  guestAccess(controller: string, sessionId: string): { providerId: string; memberId: string } | null;
  modelAllowed?(controller: string, model: string, sessionId: string): boolean;
  modelRestricted?(controller: string, sessionId: string): boolean;
  ownerAllowed(controller: string): boolean;
  providerAllowed(providerId: string): boolean;
  memberBudgetDenial?(providerId: string, model: string, memberId?: string): { code: string; message: string } | null;
  memberBudgetAllows?(providerId: string, model: string, memberId?: string): Promise<boolean>;
  modelAccess: {
    allows(providerId: string, model: string, memberId?: string): boolean;
    read(providerId: string, memberId?: string): {
      models: readonly string[] | null;
      providerModels: readonly string[] | null;
      memberBudget?: { enabled: boolean; rules: unknown[] } | null;
      memberTokenLimit?: { enabled: boolean } | null;
    };
  };
}): NonNullable<RemoteAgentHostDeps['bindGuestProviderRoute']> {
  return async ({ kind, hostSessionId, providerId, controller, sessionId, isCurrent, relayModelAccess }) => {
    const views = await deps.readProviders();
    if (!isCurrent()) return null;
    const providerSubject = adaptProviderShareToExecutionSubject({
      isGuest: isProviderSharePeer(controller),
      sessionId,
    });
    const sharedPeer = providerSubject.zone === 'external';
    const memberId = sharedPeer ? deps.guestAccess(controller, sessionId)?.memberId : undefined;
    const providerAllowed = (): boolean => {
      const access = sharedPeer ? deps.guestAccess(controller, sessionId) : null;
      return (sharedPeer
        ? !!access && access.memberId === memberId && access.providerId === providerId
        : deps.ownerAllowed(controller)) && deps.providerAllowed(providerId);
    };
    if (!providerAllowed()) return null;
    const catalogAllows = (model: string) => isCurrent() && providerAllowed()
      && deps.modelAccess.allows(providerId, model, memberId);
    const localAllows = (model: string) => catalogAllows(model)
      && (deps.modelAllowed?.(controller, model, sessionId) ?? true);
    const relayDenials = new Map<string, { code: string; message: string }>();
    const allowsModel = async (model: string) => {
      relayDenials.delete(model);
      try {
        return localAllows(model) && (!relayModelAccess || await relayModelAccess.allows(model))
          && (!deps.memberBudgetAllows || await deps.memberBudgetAllows(providerId, model, memberId)) && localAllows(model);
      } catch (error) {
        if (isMemberTokenLimitPaused(error)) relayDenials.set(model, {
          code: 'REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED',
          message: '[REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED] This shared provider has reached the 30-day token usage limit set by the owner.',
        });
        else if (isMemberBudgetPaused(error)) relayDenials.set(model, {
          code: 'REMOTE_AGENT_MEMBER_BUDGET_PAUSED',
          message: '[REMOTE_AGENT_MEMBER_BUDGET_PAUSED] This model has reached your shared-provider model limit.',
        });
        else throw error;
        return false;
      }
    };
    const modelDenial = (model: string) => localAllows(model)
      ? deps.memberBudgetDenial?.(providerId, model, memberId) ?? relayDenials.get(model) ?? null : null;
    const modelIds = guestProviderModelIds(views, providerId, kind)
      .filter(model => catalogAllows(model) && (!relayModelAccess || relayModelAccess.models.includes(model)));
    if (!isCurrent()) return null;
    const provider = views.find(view => view.id === providerId);
    const receiptMetering = sharedPeer && (deps.receiptMeteringAllowed?.(controller, sessionId) ?? true)
      && (kind === 'codex' || kind === 'pi') && provider && providerWeeklyQuotaSource(provider) === 'codex' && !!deps.recordRequestUsage;
    const binding = registerGuestProviderRoute(hostSessionId, providerId, allowsModel, () => {
      if (deps.modelRestricted?.(controller, sessionId)) return true;
      if (relayModelAccess) return true;
      try {
        const rule = deps.modelAccess.read(providerId, memberId);
        return rule.models !== null || rule.providerModels !== null || hasActiveMemberBudgetRestriction(rule);
      } catch { return true; }
    }, modelDenial, receiptMetering ? sample => {
      if (!isCurrent()) return;
      const model = findCatalogModel(provider, sample.model, kind)?.id ?? sample.model;
      deps.recordRequestUsage!(controller, providerId, kind, { ...sample, model });
    } : undefined);
    return {
      ...(kind === 'codex' && provider && providerWeeklyQuotaSource(provider) === 'codex' ? {
        estimateTurn: (event) => {
          if (!isCurrent() || !providerAllowed() || !guestProviderRouteForToken(binding.token) || readPoolExecutionRoute(hostSessionId)) return;
          const account = getSessionSubscriptionAccount(hostSessionId);
          const engineProviderId = account?.sharedProviderId === providerId ? 'openai' : providerId;
          return sharedCodexTurnValue(providerId, engineProviderId, event);
        },
      } : {}),
      receiptMetering: !!receiptMetering,
      routeToken: binding.token,
      modelIds,
      allowsModel: model => guestProviderModelAllowed(providerId, model, hostSessionId),
      modelDenial,
      release: binding.release,
    };
  };
}

export function resolveSharedProviderId(
  views: readonly ProviderView[],
  isAllowed: (providerId: string) => boolean,
  kind: AgentKind,
  model: string,
  providerId: string | null | undefined,
  context: {
    runtimeAxes?: Pick<Parameters<typeof resolveSessionRuntimeAxes>[0], 'effort' | 'fastMode'>;
    actualModel?: string;
    quotaAllows?: (providerId: string) => boolean;
    assertQuota?: (providerId: string) => void;
  } = {},
): string | null {
  const checkRuntimeAxes = (selected: string): { ok: true } | { ok: false; error?: Error } => {
    if (!context.runtimeAxes) return { ok: true };
    const offered = findCatalogModel(views.find((view) => view.id === selected), model, kind, { exact: true });
    if (!offered) return { ok: false };
    if (context.actualModel !== undefined && context.actualModel !== offered.id &&
        context.actualModel !== offered.selectedInterface?.wireModelId) return { ok: false };
    const axes = resolveSessionRuntimeAxes({ model: offered, ...context.runtimeAxes, effortExplicit: true, fastExplicit: true });
    if (!axes.ok) {
      return {
        ok: false,
        error: new Error(`[REMOTE_AGENT_PROVIDER_NOT_ALLOWED] The execution computer does not support this model's ${axes.reason === 'effort-unavailable' ? 'effort' : 'Fast setting'}.`),
      };
    }
    return { ok: true };
  };
  if (providerId) {
    let selected: string | null;
    if (!context.runtimeAxes) {
      selected = views.some((view) => view.id === providerId) && isAllowed(providerId) ? providerId : null;
    } else {
      const candidates = views.filter((view) => view.id === providerId);
      const matched = effectiveSourceIdForModel(candidates, providerId, model, kind);
      if (!matched || !isAllowed(matched)) return null;
      const checked = checkRuntimeAxes(matched);
      if (!checked.ok) {
        if (checked.error) throw checked.error;
        return null;
      }
      selected = matched;
    }
    if (!selected) return null;
    if (context.assertQuota) context.assertQuota(selected);
    else if (context.quotaAllows && !context.quotaAllows(selected)) return null;
    return selected;
  }
  const pick = (
    selector: (pool: ProviderView[]) => string | null,
    skipExhausted: boolean,
  ): { selected: string | null; exhausted: string | null; axisError?: Error } => {
    let candidates = [...views];
    let exhausted: string | null = null;
    let axisError: Error | undefined;
    let selected = selector(candidates);
    while (selected) {
      if (isAllowed(selected)) {
        const checked = checkRuntimeAxes(selected);
        if (!checked.ok) {
          if (checked.error) axisError ??= checked.error;
          if (!skipExhausted) return { selected: null, exhausted, axisError };
        } else if (!skipExhausted || !context.quotaAllows || context.quotaAllows(selected)) {
          return { selected, exhausted, axisError };
        } else {
          exhausted ??= selected;
        }
      }
      candidates = candidates.filter((view) => view.id !== selected);
      selected = selector(candidates);
    }
    return { selected: null, exhausted, axisError };
  };
  const effective = pick((pool) => effectiveSourceIdForModel(pool, null, model, kind), true);
  if (effective.selected) {
    if (!context.quotaAllows) context.assertQuota?.(effective.selected);
    return effective.selected;
  }
  if (effective.exhausted) {
    context.assertQuota?.(effective.exhausted);
    return null;
  }
  if (effective.axisError) throw effective.axisError;
  if (context.runtimeAxes) return null;
  const actual = pick((pool) => actualSourceIdForModel(pool, null, model, kind), false);
  if (!actual.selected) return null;
  if (context.assertQuota) context.assertQuota(actual.selected);
  else if (context.quotaAllows && !context.quotaAllows(actual.selected)) return null;
  return actual.selected;
}

export function resolveGuestProviderId(
  views: readonly ProviderView[],
  sharedProviderId: string | null | undefined,
  isAllowed: (providerId: string) => boolean,
  kind: AgentKind,
  model: string,
  providerId: string | null | undefined,
  context: { groupRouting?: boolean } = {},
): string | null {
  if (!sharedProviderId || !isAllowed(sharedProviderId)) return null;
  if (providerId && providerId !== sharedProviderId) return null;
  if (!model) return null;
  const shared = views.filter((view) => view.id === sharedProviderId)
    .map((view) => context.groupRouting ? { ...view, connected: true } : view);
  return effectiveSourceIdForModel(shared, sharedProviderId, model, kind)
    ?? actualSourceIdForModel(shared, sharedProviderId, model, kind);
}

export function guestProviderModelIds(
  views: readonly ProviderView[],
  providerId: string,
  kind: AgentKind,
): string[] {
  const view = views.find((candidate) => candidate.id === providerId);
  return (view?.models[kind] ?? []).filter((model) => model.disabled !== true).map((model) => model.id);
}
