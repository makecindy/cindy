import type {
  AgentCredentialMode,
  ClaudeSubagentModelAccessResult,
} from '@cindy/maker-core';
import { isSubscriptionDirectModel, type ProviderView } from '@cindy/model-providers';

const CLAUDE_ALIASES = ['sonnet', 'opus', 'haiku', 'fable'] as const;

function normalizeModel(model: string): string {
  const normalized = model.trim().toLowerCase();
  return normalized.endsWith('[1m]')
    ? normalized.slice(0, -'[1m]'.length)
    : normalized;
}

function modelMatches(requested: string, candidate: string): boolean {
  const normalizedCandidate = normalizeModel(candidate);
  if (requested === normalizedCandidate) return true;
  return CLAUDE_ALIASES.some(
    (alias) => requested === alias && normalizedCandidate.includes(`claude-${alias}-`),
  );
}

interface XdAccessModel {
  id: string;
  agents?: readonly string[];
  availability?: 'available' | 'requires_payment';
}

interface XdAccessSnapshot {
  authoritative: boolean;
  models: readonly XdAccessModel[];
  paymentRequiredModelIds: readonly string[];
}

function xdClaudeCodeModels(models: readonly XdAccessModel[]): readonly string[] {
  return models
    .filter(
      (model) =>
        model.availability !== 'requires_payment'
        && model.agents?.includes('claude-code'),
    )
    .map((model) => model.id);
}

export function classifyClaudeSubagentModelAccess(input: {
  providerId?: string | null;
  credentialMode?: AgentCredentialMode;
  model: string;
  gatewayKeyAvailable: boolean;
  xdSnapshot: XdAccessSnapshot;
  providers: readonly Pick<ProviderView, 'id' | 'connected' | 'suspended' | 'models'>[];
}): ClaudeSubagentModelAccessResult {
  const requested = normalizeModel(input.model);
  if (!requested) return { status: 'unknown' };

  const providerId = input.providerId?.trim() || null;
  if (isSubscriptionDirectModel(requested) && input.providers.some((provider) =>
    provider.connected
    && !provider.suspended
    && (provider.models['claude-code'] ?? []).some((model) => !model.disabled && modelMatches(requested, model.id)),
  )) return { status: 'allowed' };

  const usesXdGateway = providerId === 'xd'
    || (!providerId && input.credentialMode === 'gateway-key')
    || (!providerId && input.gatewayKeyAvailable);

  if (usesXdGateway) {
    if (input.xdSnapshot.paymentRequiredModelIds.some(
      (id) => modelMatches(requested, id),
    )) return { status: 'denied' };
    if (!input.xdSnapshot.authoritative) return { status: 'unknown' };
    return xdClaudeCodeModels(input.xdSnapshot.models).some((id) => modelMatches(requested, id))
      ? { status: 'allowed' }
      : { status: 'denied' };
  }

  const candidates = providerId
    ? input.providers.filter((provider) => provider.id === providerId)
    : input.providers;
  const positivelyAvailable = candidates.some((provider) =>
    provider.connected
    && !provider.suspended
    && (provider.models['claude-code'] ?? []).some(
      (model) => !model.disabled && modelMatches(requested, model.id),
    ),
  );
  return positivelyAvailable ? { status: 'allowed' } : { status: 'unknown' };
}
