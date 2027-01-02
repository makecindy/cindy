import type { AgentKind } from '@cindy/maker-core';
import type { Catalog } from '@cindy/model-providers';
import {
  contextWindowBudgetTierPercent,
  MAX_CONTEXT_WINDOW_BUDGET,
  MIN_CONTEXT_WINDOW_BUDGET,
  normalizeContextWindowBudget,
  resolveContextWindowBudgetTiers,
} from '../../shared/sessionContextWindowBudget.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import { resolveRouteContextWindowBounds, resolveShareClientDefaultWindow } from '../../shared/sessionContextWindow.js';
import type { SessionContextWindowBounds } from '../../shared/sessionContextWindowBounds.js';
import { readModelContextLimit, resolveModelCompactionPct } from '../maker-host/model-context-limit-store.js';

export type RemoteContextWindowCatalogReader = (
  deviceId: string,
) => Promise<{ views: Pick<Catalog, 'providers'>['providers'] }>;

export function resolveRequestedSessionContextWindowProviderId(input: {
  requestedRoute: { agent?: AgentKind | null; providerId?: string | null; model?: string | null } | null;
  savedAgent: AgentKind;
  savedModel: string | null;
  liveProviderId: string | null;
  savedProviderId: string | null;
}): string | null {
  const currentProviderId = input.liveProviderId ?? input.savedProviderId ?? null;
  if (!input.requestedRoute) return currentProviderId;
  if (input.requestedRoute.providerId) return input.requestedRoute.providerId;
  if (input.requestedRoute.agent === input.savedAgent && input.requestedRoute.model === input.savedModel) {
    return currentProviderId;
  }
  return null;
}

export function resolveSessionContextWindowBoundsAcrossCatalogs(input: {
  catalogs: readonly (() => Pick<Catalog, 'providers'>)[];
  resolve: (catalog: Pick<Catalog, 'providers'>) => SessionContextWindowBounds;
}): SessionContextWindowBounds {
  let last: SessionContextWindowBounds | null = null;
  for (const getCatalog of input.catalogs) {
    const bounds = input.resolve(getCatalog());
    if (bounds.defaultWindow !== null || bounds.maxWindow !== null) return bounds;
    last = bounds;
  }
  return last!;
}

export function resolveSessionContextWindowCompactionPercent(input: {
  agentDeviceId?: string | null;
  agent: AgentKind;
  providerId: string | null;
  modelId: string;
  catalog: Pick<Catalog, 'providers'>;
  settledElsewhere: boolean;
}): number | null {
  if (input.settledElsewhere) {
    if (!isProviderShareAgentDeviceId(input.agentDeviceId)) return null;
    return resolveModelCompactionPct(
      input.catalog,
      input.agent,
      input.providerId,
      input.modelId,
      input.agentDeviceId,
    );
  }
  return resolveModelCompactionPct(input.catalog, input.agent, input.providerId, input.modelId);
}

export async function resolveRemoteSessionContextWindowBounds(input: {
  agentDeviceId: string;
  agent: AgentKind;
  providerId: string | null;
  modelId: string;
  budget: number | null;
  budgetCustomized: boolean;
  readCatalog: RemoteContextWindowCatalogReader;
  onError?: (error: unknown) => void;
}): Promise<SessionContextWindowBounds | null> {
  let catalog: { views: Pick<Catalog, 'providers'>['providers'] };
  try {
    catalog = await input.readCatalog(input.agentDeviceId);
  } catch (error) {
    input.onError?.(error);
    return null;
  }
  const share = isProviderShareAgentDeviceId(input.agentDeviceId);
  const remoteBounds = resolveRouteContextWindowBounds(
    { providers: catalog.views },
    input.agent,
    input.providerId,
    input.modelId,
    share ? 'share' : 'remote',
  );
  if (!remoteBounds) return null;
  const clientLimit = share
    ? readModelContextLimit(input.agent, remoteBounds.providerId, input.modelId, input.agentDeviceId)
    : null;
  const budget = typeof input.budget === 'number' && Number.isFinite(input.budget) && input.budget > 0
    ? Math.round(input.budget)
    : null;
  return {
    providerId: remoteBounds.providerId,
    defaultWindow: share
      ? resolveShareClientDefaultWindow(clientLimit, remoteBounds.defaultWindow, remoteBounds.maxWindow)
      : remoteBounds.defaultWindow,
    maxWindow: remoteBounds.maxWindow,
    modelLimit: null,
    budget,
    budgetCustomized: input.budgetCustomized === true,
    defaultEffectiveWindow: null,
    maxEffectiveWindow: null,
    effectiveWindowsReported: false,
  };
}

export interface SessionContextWindowSource {
  agent: AgentKind;
  providerId: string | null;
  modelId: string;
  bounds: SessionContextWindowBounds | null;
  compactionPercent: number | null;
  runtimeWindow?: number | null;
  storedBudget?: number | null;
  storedBudgetCustomized?: boolean;
}

export interface SessionContextWindowOptionView {
  tokens: number;
  kind: 'default' | 'percent' | 'current';
  percent: number | null;
}

export interface SessionContextWindowView {
  harness: AgentKind;
  model: string;
  providerId: string | null;
  available: boolean;
  currentWindow: number | null;
  defaultWindow: number | null;
  maxWindow: number | null;
  customized: boolean;
  budget: number | null;
  modelLimit: number | null;
  options: SessionContextWindowOptionView[];
  compactionPercent: number | null;
}

export function projectSessionContextWindow(source: SessionContextWindowSource): SessionContextWindowView {
  const bounds = source.bounds;
  const storedBudget = normalizeContextWindowBudget(bounds ? bounds.budget : (source.storedBudget ?? null));
  const budgetCustomized = bounds ? bounds.budgetCustomized === true : source.storedBudgetCustomized === true;
  const tiers = resolveContextWindowBudgetTiers({
    defaultWindow: bounds?.defaultWindow ?? null,
    maxWindow: bounds?.maxWindow ?? null,
    modelLimit: bounds?.modelLimit ?? null,
    effectiveWindowsReported: bounds?.effectiveWindowsReported === true,
    maxEffectiveWindow: bounds?.maxEffectiveWindow ?? null,
    defaultEffectiveWindow: bounds?.defaultEffectiveWindow ?? null,
    storedBudget,
  });
  const available = tiers.defaultTokens !== null && tiers.options.length > 0 && tiers.selectedTokens !== null;
  const runtimeWindow = typeof source.runtimeWindow === 'number' && Number.isFinite(source.runtimeWindow)
    && source.runtimeWindow > 0 ? Math.round(source.runtimeWindow) : null;
  return {
    harness: source.agent,
    model: source.modelId,
    providerId: bounds?.providerId ?? source.providerId,
    available,
    currentWindow: available ? tiers.selectedTokens : (runtimeWindow ?? tiers.selectedTokens),
    defaultWindow: tiers.defaultTokens,
    maxWindow: tiers.ceiling,
    customized: budgetCustomized && storedBudget !== null,
    budget: storedBudget,
    modelLimit: bounds?.modelLimit ?? null,
    options: available
      ? tiers.options.map((option) => ({
          tokens: option.tokens,
          kind: option.kind,
          percent: option.kind === 'current' ? null : contextWindowBudgetTierPercent(option.tokens, tiers.percentBase),
        }))
      : [],
    compactionPercent: source.compactionPercent,
  };
}

export type SessionContextWindowRequest = number | 'default' | 'max';

export function resolveSessionContextWindowBudget(
  view: SessionContextWindowView,
  request: SessionContextWindowRequest,
): { ok: true; budget: number | null } | { ok: false; message: string } {
  if (request === 'default') return { ok: true, budget: null };
  if (!view.available) {
    return { ok: false, message: '这个任务当前的模型路由没有可靠的窗口边界，只能恢复默认（window="default"）。' };
  }
  let tokens: number;
  if (request === 'max') {
    if (view.maxWindow === null) {
      return { ok: false, message: '这条路由没有已知的窗口上限，请传具体的 tokens 数。' };
    }
    tokens = view.maxWindow;
  } else {
    if (!Number.isInteger(request) || request < MIN_CONTEXT_WINDOW_BUDGET || request > MAX_CONTEXT_WINDOW_BUDGET) {
      return { ok: false, message: `窗口必须是 ${MIN_CONTEXT_WINDOW_BUDGET} 到 ${MAX_CONTEXT_WINDOW_BUDGET} 之间的整数 tokens，或 "default" / "max"。` };
    }
    if (request === view.defaultWindow) return { ok: true, budget: null };
    if (view.maxWindow !== null && request > view.maxWindow) {
      return { ok: false, message: `超过这个任务能用的上限 ${view.maxWindow} tokens。要更大的上限请先在模型设置里调整该模型的上下文上限。` };
    }
    tokens = request;
  }
  return { ok: true, budget: tokens === view.defaultWindow ? null : tokens };
}
