import type { MakerAgentKindWire } from './agentKindConversion.js';

export interface SessionContextWindowBounds {
  providerId: string | null;
  defaultWindow: number | null;
  maxWindow: number | null;
  modelLimit: number | null;
  budget: number | null;
  budgetCustomized: boolean;
  defaultEffectiveWindow: number | null;
  maxEffectiveWindow: number | null;
  effectiveWindowsReported: boolean;
}

export function normalizeSessionContextWindowBounds(
  value: unknown,
  options?: { allowBudgetOnly?: boolean },
): SessionContextWindowBounds | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const positive = (input: unknown): number | null =>
    typeof input === 'number' && Number.isFinite(input) && input > 0 ? Math.round(input) : null;
  const defaultWindow = positive(raw.defaultWindow);
  const maxWindow = positive(raw.maxWindow);
  const budget = positive(raw.budget);
  const hasTaskBudget = options?.allowBudgetOnly && (budget !== null || raw.budget === null);
  if (defaultWindow === null && maxWindow === null && !hasTaskBudget) return null;
  return {
    providerId: typeof raw.providerId === 'string' && raw.providerId ? raw.providerId : null,
    defaultWindow,
    maxWindow,
    modelLimit: positive(raw.modelLimit),
    budget,
    budgetCustomized: raw.budgetCustomized === true,
    defaultEffectiveWindow: positive(raw.defaultEffectiveWindow),
    maxEffectiveWindow: positive(raw.maxEffectiveWindow),
    effectiveWindowsReported:
      'defaultEffectiveWindow' in raw || 'maxEffectiveWindow' in raw,
  };
}

export function isSessionContextWindowAgentKind(
  value: unknown,
): value is MakerAgentKindWire {
  return value === 'claude-code' || value === 'codex' || value === 'pi';
}

export interface SessionContextWindowBoundsRoute {
  agent?: MakerAgentKindWire | null;
  providerId?: string | null;
  model?: string | null;
}

const MAX_ROUTE_FIELD_LENGTH = 256;

export function normalizeSessionContextWindowBoundsRoute(
  value: unknown,
): SessionContextWindowBoundsRoute | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const text = (input: unknown): string | null | undefined => {
    if (input === undefined || input === null) return null;
    if (typeof input !== 'string') return undefined;
    const trimmed = input.trim();
    if (!trimmed) return null;
    return trimmed.length > MAX_ROUTE_FIELD_LENGTH ? undefined : trimmed;
  };
  const agent = text(raw.agent);
  const providerId = text(raw.providerId);
  const model = text(raw.model);
  if (agent === undefined || providerId === undefined || model === undefined) return null;
  if (!isSessionContextWindowAgentKind(agent) || !model) return null;
  return { agent, providerId, model };
}
