import type { AgentKind, Catalog } from '@cindy/model-providers';

import { normalizeContextWindowBudget } from '../../shared/sessionContextWindowBudget.js';
import { findContextWindowModels, resolveRouteContextWindowBounds } from '../../shared/sessionContextWindow.js';
import type { SessionContextWindowBounds } from '../../shared/sessionContextWindowBounds.js';
import { resolveVerifiedContextWindow } from './catalog-to-descriptors.js';
import { readModelContextLimit } from './model-context-limit-store.js';
import type { ModelContextProviderResolver } from './routeModelEfforts.js';

export interface SessionContextBudgetOpts {
  contextWindowBudget?: number | null;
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

export interface SessionContextBudgetPorts {
  resolveContextProviderId: ModelContextProviderResolver;
  readSessionContextWindowBudget(sessionId: string): number | null;
  readBotContextWindowBudget?(sessionId: string): number | null | Promise<number | null>;
  logger: { warn(message: string, fields?: Record<string, unknown>): void };
}

function tighterBudget(
  sessionBudget: number | null | undefined,
  modelLimit: number | null,
): number | null {
  const session = typeof sessionBudget === 'number' && Number.isFinite(sessionBudget) && sessionBudget > 0
    ? Math.round(sessionBudget) : null;
  if (session === null) return modelLimit;
  if (modelLimit === null) return session;
  return Math.min(session, modelLimit);
}

export function createSessionContextBudget(ports: SessionContextBudgetPorts) {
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

  async function readStoredBotContextWindowBudget(sessionId: string): Promise<number | null> {
    if (!ports.readBotContextWindowBudget) return null;
    try {
      return normalizeContextWindowBudget(await ports.readBotContextWindowBudget(sessionId));
    } catch (error) {
      ports.logger.warn('bot context window budget read failed', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  async function readEffectiveStoredContextWindowBudget(sessionId: string): Promise<number | null> {
    const sessionBudget = await readStoredSessionContextWindowBudget(sessionId);
    if (sessionBudget !== null) return sessionBudget;
    return readStoredBotContextWindowBudget(sessionId);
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
    const explicitBudget = normalizeContextWindowBudget(opts.contextWindowBudget);
    const sessionBudget = explicitBudget === null
      ? await readStoredSessionContextWindowBudget(sessionId)
      : null;
    const requestedBudget = explicitBudget ?? sessionBudget
      ?? await readStoredBotContextWindowBudget(sessionId);
    if (requestedBudget === null) {
      delete opts.contextWindowBudget;
      return;
    }
    if (typeof opts.model !== 'string' || opts.model.length === 0) {
      delete opts.contextWindowBudget;
      return;
    }
    const resolvedBudget = resolveConfiguredContextWindow(
      catalog, opts.agentKind, opts.providerId ?? null, opts.model, requestedBudget,
    );
    if (resolvedBudget !== null) opts.contextWindowBudget = resolvedBudget;
    else if (contextWindowBudgetSettledElsewhere(opts)) opts.contextWindowBudget = requestedBudget;
    else delete opts.contextWindowBudget;
  }

  function resolveConfiguredContextWindow(
    catalog: Pick<Catalog, 'providers'>,
    agent: AgentKind,
    providerId: string | null | undefined,
    modelId: string,
    sessionBudget?: number | null,
    verification?: 'required',
  ): number | null {
    const source = ports.resolveContextProviderId(catalog, agent, providerId, modelId);
    const modelLimit = source ? readModelContextLimit(agent, source, modelId) : null;
    const rows = catalog.providers
      .filter(provider => provider.id === source && provider.routing[agent]?.disabled !== true)
      .flatMap(provider => findContextWindowModels(provider, agent, modelId));
    const declaredMax = rows.length === 1
      && typeof rows[0]!.contextWindowMax === 'number'
      && Number.isFinite(rows[0]!.contextWindowMax)
      && rows[0]!.contextWindowMax > 0
      ? Math.round(rows[0]!.contextWindowMax)
      : null;
    const requested = typeof sessionBudget === 'number' && Number.isFinite(sessionBudget) && sessionBudget > 0
      ? Math.round(sessionBudget) : null;
    const clampedByCatalog = requested !== null && declaredMax !== null
      ? Math.min(requested, declaredMax) : requested;
    const budget = tighterBudget(clampedByCatalog, modelLimit);
    const budgetValue = typeof budget === 'number' && Number.isFinite(budget) && budget > 0 ? budget : null;
    const verified = resolveVerifiedContextWindow(catalog, agent, source, modelId, budget);
    if (verified !== null) return verified;
    if (verification === 'required') {
      return rows.length === 1 && modelLimit !== null && budgetValue !== null ? budgetValue : null;
    }
    if (budgetValue === null) return null;
    return rows.length === 1 && rows[0]!.contextWindowVerified !== true ? budgetValue : null;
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
    const effective = (budget: number | null) => resolveConfiguredContextWindow(
      input.catalog, input.agent, input.providerId, input.modelId, budget,
    ) ?? (input.settledElsewhere === true ? normalizeContextWindowBudget(budget) : null);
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
    const bounds = resolveRouteContextWindowBounds(input.catalog, input.agent, source, input.modelId);
    const modelLimit = source ? readModelContextLimit(input.agent, source, input.modelId) : null;
    const budget = typeof input.budget === 'number' && Number.isFinite(input.budget) && input.budget > 0
      ? Math.round(input.budget) : null;
    return {
      providerId: source,
      defaultWindow: bounds?.defaultWindow ?? null,
      maxWindow: bounds?.maxWindow ?? null,
      defaultEffectiveWindow: resolveConfiguredContextWindow(
        input.catalog, input.agent, source, input.modelId, null,
      ),
      maxEffectiveWindow: resolveVerifiedContextWindow(
        input.catalog, input.agent, source, input.modelId, Number.MAX_SAFE_INTEGER,
      ),
      effectiveWindowsReported: true,
      modelLimit: typeof modelLimit === 'number' && Number.isFinite(modelLimit) && modelLimit > 0
        ? modelLimit : null,
      budget,
      budgetCustomized: input.budgetCustomized === true,
    };
  }

  return { readStoredSessionContextWindowBudget, readEffectiveStoredContextWindowBudget,
    applySessionContextWindowBudgetToCreateOpts, resolveConfiguredContextWindow,
    contextWindowBudgetChangesEffectiveWindow, resolveSessionContextWindowBounds };
}
