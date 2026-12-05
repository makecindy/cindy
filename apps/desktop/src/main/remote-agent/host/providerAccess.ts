/**
 * 「允许被远程调用」(供应商级授权)的来源解析：Agent 在本机替另一台电脑运行时，只能用本机
 * 开放了的供应商。授权本身存在 maker-host/remote-provider-access-store(默认关)。
 */
import {
  actualSourceIdForModel,
  findCatalogModel,
  effectiveSourceIdForModel,
  type AgentKind,
  type ProviderView,
} from '@cindy/model-providers';
import { isProviderSharePeer } from '@cindy/device-link';
import { registerGuestProviderRoute, guestProviderModelAllowed, guestProviderRouteForToken } from '../../maker-host/guest-provider-route-store.js';
import { providerWeeklyQuotaSource } from '../../../shared/providerQuotaSource.js';
import type { GuestRequestUsage } from '../../maker-host/guest-provider-route-store.js';
import { isMemberBudgetPaused } from '../../../shared/providerShareBudget.js';
import { getSessionSubscriptionAccount, readPoolExecutionRoute } from '../../subscription-accounts/session.js';
import { sharedCodexTurnValue } from './sharedCodexTurnValue.js';
import type { RemoteAgentHostDeps } from './runHost.js';
import { resolveSessionRuntimeAxes } from '../../maker-ipc/sessionRuntimeControl.js';

/** Shared users and same-account group relays both need a guest-isolated proxy binding. */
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
    read(providerId: string, memberId?: string): { models: readonly string[] | null; providerModels: readonly string[] | null; memberBudget?: { enabled: boolean; rules: unknown[] } | null };
  };
}): NonNullable<RemoteAgentHostDeps['bindGuestProviderRoute']> {
  return async ({ kind, hostSessionId, providerId, controller, sessionId, isCurrent, relayModelAccess }) => {
    const views = await deps.readProviders();
    // An obsolete asynchronous launch must never replace the current binding.
    if (!isCurrent()) return null;
    // A same-account group relay is isolated as a guest, but the group owner is
    // not a direct-share member of this computer. Intersect this computer's
    // provider grants with the original member's live grant at the coordinator.
    const sharedPeer = isProviderSharePeer(controller);
    const memberId = sharedPeer ? deps.guestAccess(controller, sessionId)?.memberId : undefined;
    const providerAllowed = (): boolean => {
      const access = sharedPeer ? deps.guestAccess(controller, sessionId) : null;
      return (sharedPeer
        ? !!access && access.memberId === memberId && access.providerId === providerId
        : deps.ownerAllowed(controller)) && deps.providerAllowed(providerId);
    };
    if (!providerAllowed()) return null;
    // The CLI catalog lists models the member may switch to; the current M
    // lease pins the model allowed to execute right now. G must reauthorize
    // that same task at O before the proxy permits a different model.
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
        if (isMemberBudgetPaused(error)) relayDenials.set(model, {
          code: 'REMOTE_AGENT_MEMBER_BUDGET_PAUSED',
          message: '[REMOTE_AGENT_MEMBER_BUDGET_PAUSED] This model has reached your shared-provider model limit.',
        });
        return false;
      }
    };
    const modelDenial = (model: string) => localAllows(model)
      ? deps.memberBudgetDenial?.(providerId, model, memberId) ?? relayDenials.get(model) ?? null : null;
    // The native runtime freezes this list at startup. Keep temporary pauses out of
    // it: each request is checked live, and a recovered model must work without restart.
    const modelIds = guestProviderModelIds(views, providerId, kind)
      .filter(model => catalogAllows(model) && (!relayModelAccess || relayModelAccess.models.includes(model)));
    if (!isCurrent()) return null;
    const provider = views.find(view => view.id === providerId);
    // Delegated runs send their turn counters to O. Local-only proxy receipts
    // would otherwise zero those counters without delivering them to O.
    const receiptMetering = sharedPeer && (deps.receiptMeteringAllowed?.(controller, sessionId) ?? true)
      && (kind === 'codex' || kind === 'pi') && provider && providerWeeklyQuotaSource(provider) === 'codex' && !!deps.recordRequestUsage;
    const binding = registerGuestProviderRoute(hostSessionId, providerId, allowsModel, () => {
      if (deps.modelRestricted?.(controller, sessionId)) return true;
      if (relayModelAccess) return true;
      try {
        const rule = deps.modelAccess.read(providerId, memberId);
        return rule.models !== null || rule.providerModels !== null || !!(rule.memberBudget?.enabled && rule.memberBudget.rules.length);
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
          // The native subscription lease alone authorizes translation from the shared
          // pool's ID to the engine's built-in route. An API-key pool member has no such lease.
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

/**
 * 对方指定了来源时只核对它是否开放；没指定时按本机默认规则在开放的供应商里挑(新路由口径
 * 优先，找不到再按实际路由口径，恢复仍在用已下架模型的任务时不被误拦)。
 * 返回 null = 没有开放的供应商可用。
 */
export function resolveSharedProviderId(
  views: readonly ProviderView[],
  isAllowed: (providerId: string) => boolean,
  kind: AgentKind,
  model: string,
  providerId: string | null | undefined,
  context: { runtimeAxes?: Pick<Parameters<typeof resolveSessionRuntimeAxes>[0], 'effort' | 'fastMode'>; actualModel?: string } = {},
): string | null {
  if (context.runtimeAxes) {
    const candidates = views.filter(view => (!providerId || view.id === providerId) && isAllowed(view.id));
    const selected = effectiveSourceIdForModel(candidates, providerId, model, kind);
    if (selected) {
      const offered = findCatalogModel(candidates.find(view => view.id === selected), model, kind, { exact: true });
      if (!offered) return null;
      if (context.actualModel !== undefined && context.actualModel !== offered.id &&
          context.actualModel !== offered.selectedInterface?.wireModelId) return null;
      const axes = resolveSessionRuntimeAxes({ model: offered, ...context.runtimeAxes, effortExplicit: true, fastExplicit: true });
      if (!axes.ok) {
        throw new Error(`[REMOTE_AGENT_PROVIDER_NOT_ALLOWED] The execution computer does not support this model's ${axes.reason === 'effort-unavailable' ? 'effort' : 'Fast setting'}.`);
      }
    }
    return selected;
  }
  if (providerId) {
    return isAllowed(providerId) && views.some((view) => view.id === providerId) ? providerId : null;
  }
  const shared = views.filter((view) => isAllowed(view.id));
  return effectiveSourceIdForModel(shared, null, model, kind)
    ?? actualSourceIdForModel(shared, null, model, kind);
}

/**
 * 供应商分享的受邀者：来源只能是分享给它的那个供应商(没指定时也落到它上面)，而且这个供应商
 * 要为本 Agent 提供所选模型(口径同上：新路由优先，再按实际路由)。只看分享的这一个供应商，
 * 不会因为本机别的供应商有同名模型而放行。返回 null = 不允许。
 * groupRouting 只给宿主分配组员或向已确认的组员转发时核对来源：本机登录不代表整组的可用性；本机执行不带它核对。
 */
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

/** 分享的供应商为本 Agent 提供的模型(受邀者 Claude Code 的可选模型只列这些)。 */
export function guestProviderModelIds(
  views: readonly ProviderView[],
  providerId: string,
  kind: AgentKind,
): string[] {
  const view = views.find((candidate) => candidate.id === providerId);
  return (view?.models[kind] ?? []).filter((model) => model.disabled !== true).map((model) => model.id);
}
