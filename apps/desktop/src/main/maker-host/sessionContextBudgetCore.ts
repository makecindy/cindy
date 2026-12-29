import type { ModelCompactionPolicy } from '@cindy/maker-core';
import type { AgentKind, Catalog } from '@cindy/model-providers';

import { normalizeContextWindowBudget } from '../../shared/sessionContextWindowBudget.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import {
  resolveConfiguredContextWindowValue,
  resolveConfiguredMaxEffectiveWindow,
  resolveRouteContextWindowBounds,
} from '../../shared/sessionContextWindow.js';
import type { SessionContextWindowBounds } from '../../shared/sessionContextWindowBounds.js';
import { readModelCompactionPct, readModelContextLimit } from './model-context-limit-store.js';
import type { ModelContextProviderResolver } from './routeModelEfforts.js';

export interface SessionContextBudgetOpts {
  contextWindowBudget?: number | null;
  compactionPolicy?: ModelCompactionPolicy;
  agentKind: AgentKind | 'acp';
  providerId?: string | null;
  model?: string | null;
  agentDeviceId?: string | null;
  remoteHostId?: string | null;
}

export function contextWindowBudgetSettledElsewhere(opts: {
  agentDeviceId?: string | null;
  remoteHostId?: string | null;
}): boolean {
  return typeof opts.agentDeviceId === 'string' && opts.agentDeviceId.length > 0 && !opts.remoteHostId;
}

export function resolveProviderShareClientBudget(input: {
  agentDeviceId: string | null | undefined;
  agentKind: AgentKind;
  providerId: string | null | undefined;
  model: string;
  sessionBudget?: number | null;
  workingBudget?: number | null;
}): number | null {
  if (!isProviderShareAgentDeviceId(input.agentDeviceId) || !input.providerId) return null;
  const explicit = normalizeContextWindowBudget(input.workingBudget)
    ?? normalizeContextWindowBudget(input.sessionBudget);
  if (explicit !== null) return explicit;
  return normalizeContextWindowBudget(
    readModelContextLimit(input.agentKind, input.providerId, input.model, input.agentDeviceId),
  );
}

export interface SessionContextBudgetPorts {
  resolveContextProviderId: ModelContextProviderResolver;
  readSessionContextWindowBudget(sessionId: string): number | null;
  isSubscriptionAccountPoolProvider?: (providerId: string) => boolean;
  logger: { warn(message: string, fields?: Record<string, unknown>): void };
}

export function createSessionContextBudget(ports: SessionContextBudgetPorts) {
  function allowsCustomModelLimitForProvider(providerId: string | null | undefined): boolean {
    if (!providerId || !ports.isSubscriptionAccountPoolProvider) return true;
    try {
      return !ports.isSubscriptionAccountPoolProvider(providerId);
    } catch (error) {
      ports.logger.warn('subscription account pool provider check failed', {
        providerId,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }
  async function readStoredSessionContextWindowBudget(sessionId: string): Promise<number | null> {
    try {
      return ports.readSessionContextWindowBudget(sessionId);
    } catch (error) {
      ports.logger.warn('stored session context window budget read failed', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  async function applySessionContextWindowBudgetToCreateOpts(
    sessionId: string,
    opts: SessionContextBudgetOpts,
    catalog: Pick<Catalog, 'providers'>,
  ): Promise<void> {
    if (opts.agentKind === 'acp') {
      delete opts.contextWindowBudget;
      return;
    }
    if (typeof opts.model !== 'string' || opts.model.length === 0) {
      delete opts.contextWindowBudget;
      return;
    }
    const explicitBudget = normalizeContextWindowBudget(opts.contextWindowBudget);
    const requestedBudget = explicitBudget
      ?? normalizeContextWindowBudget(await readStoredSessionContextWindowBudget(sessionId));
    if (contextWindowBudgetSettledElsewhere(opts)) {
      const remoteScope = isProviderShareAgentDeviceId(opts.agentDeviceId) ? opts.agentDeviceId : null;
      const effectiveBudget = remoteScope
        ? (resolveProviderShareClientBudget({
            agentDeviceId: remoteScope,
            agentKind: opts.agentKind,
            providerId: opts.providerId,
            model: opts.model,
            sessionBudget: requestedBudget,
          }) ?? requestedBudget)
        : requestedBudget;
      if (effectiveBudget !== null) opts.contextWindowBudget = effectiveBudget;
      else delete opts.contextWindowBudget;
      if (remoteScope && opts.compactionPolicy === undefined && opts.providerId) {
        const clientPct = readModelCompactionPct(opts.providerId, opts.model, remoteScope);
        opts.compactionPolicy = clientPct !== null
          ? { mode: 'pct', pct: clientPct }
          : { mode: 'native' };
      }
      return;
    }
    if (requestedBudget === null) {
      delete opts.contextWindowBudget;
      return;
    }
    const resolvedBudget = resolveConfiguredContextWindow(
      catalog, opts.agentKind, opts.providerId ?? null, opts.model, requestedBudget,
    );
    if (resolvedBudget !== null) opts.contextWindowBudget = resolvedBudget;
    else delete opts.contextWindowBudget;
  }

  function resolveConfiguredContextWindow(
    catalog: Pick<Catalog, 'providers'>,
    agent: AgentKind,
    providerId: string | null | undefined,
    modelId: string,
    sessionBudget?: number | null,
    verification?: 'required',
    options?: { ignoreHostModelLimit?: boolean },
  ): number | null {
    const source = ports.resolveContextProviderId(catalog, agent, providerId, modelId);
    const modelLimit = options?.ignoreHostModelLimit === true
      ? null
      : (source ? readModelContextLimit(agent, source, modelId) : null);
    const allowCustomModelLimitOverride = allowsCustomModelLimitForProvider(source);
    return resolveConfiguredContextWindowValue({
      catalog,
      agent,
      sourceProviderId: source,
      modelId,
      sessionBudget,
      modelLimit,
      verification,
      allowCustomModelLimitOverride,
    });
  }

  function contextWindowBudgetChangesEffectiveWindow(input: {
    catalog: Pick<Catalog, 'providers'>;
    agent: AgentKind;
    providerId: string | null | undefined;
    modelId: string;
    previous: number | null;
    next: number | null;
    settledElsewhere?: boolean;
  }): boolean {
    if (input.settledElsewhere) {
      return normalizeContextWindowBudget(input.previous) !== normalizeContextWindowBudget(input.next);
    }
    const effective = (budget: number | null) => resolveConfiguredContextWindow(
      input.catalog, input.agent, input.providerId, input.modelId, budget,
    );
    return effective(input.previous) !== effective(input.next);
  }

  function resolveSessionContextWindowBounds(input: {
    catalog: Pick<Catalog, 'providers'>;
    agent: AgentKind;
    providerId: string | null | undefined;
    modelId: string;
    budget?: number | null;
    budgetCustomized?: boolean;
  }): SessionContextWindowBounds {
    const source = ports.resolveContextProviderId(
      input.catalog, input.agent, input.providerId, input.modelId,
    );
    const allowCustomModelLimitOverride = allowsCustomModelLimitForProvider(source);
    const bounds = resolveRouteContextWindowBounds(
      input.catalog,
      input.agent,
      source,
      input.modelId,
      'catalog',
      { allowCustomModelLimitOverride },
    );
    const rawModelLimit = source ? readModelContextLimit(input.agent, source, input.modelId) : null;
    const modelLimit = typeof rawModelLimit === 'number' && Number.isFinite(rawModelLimit) && rawModelLimit > 0
      ? Math.round(rawModelLimit) : null;
    const budget = typeof input.budget === 'number' && Number.isFinite(input.budget) && input.budget > 0
      ? Math.round(input.budget) : null;
    return {
      providerId: source,
      defaultWindow: bounds?.defaultWindow ?? null,
      maxWindow: bounds?.maxWindow ?? null,
      defaultEffectiveWindow: resolveConfiguredContextWindow(
        input.catalog, input.agent, source, input.modelId, null,
      ),
      maxEffectiveWindow: resolveConfiguredMaxEffectiveWindow({
        catalog: input.catalog,
        agent: input.agent,
        sourceProviderId: source,
        modelId: input.modelId,
        modelLimit,
        allowCustomModelLimitOverride,
      }),
      effectiveWindowsReported: true,
      modelLimit,
      budget,
      budgetCustomized: input.budgetCustomized === true,
    };
  }

  return { readStoredSessionContextWindowBudget, applySessionContextWindowBudgetToCreateOpts, resolveConfiguredContextWindow,
    contextWindowBudgetChangesEffectiveWindow, resolveSessionContextWindowBounds };
}
