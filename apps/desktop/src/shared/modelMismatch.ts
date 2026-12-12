import { stripCodexGatewayWirePrefix } from '@cindy/model-providers';

export interface ModelMismatchInfo {
  selected: string;
  actual: string;
  providerName?: string;
}

export interface ModelMismatchProviderContext {
  providerId?: string | null;
  providerName?: string | null;
  subscriptionKind?: 'claude' | 'codex' | 'xai' | null;
  observedClaudeRoute?: 'subscription' | 'gateway' | null;
  officialAnthropicApi?: boolean;
  billingRoute?: 'subscription' | 'xd-gateway' | 'provider-api' | 'unknown';
}

export function resolveModelMismatchProviderName(
  ctx: ModelMismatchProviderContext,
): string | undefined {
  const providerId = ctx.providerId?.trim() || null;
  if (providerId === 'xd' || ctx.billingRoute === 'xd-gateway') {
    return undefined;
  }
  if (
    ctx.subscriptionKind === 'claude' ||
    ctx.billingRoute === 'subscription' ||
    ctx.officialAnthropicApi === true ||
    providerId === 'anthropic' ||
    (providerId === null && ctx.observedClaudeRoute === 'subscription')
  ) {
    return 'Anthropic';
  }
  const name = ctx.providerName?.trim();
  if (!name || /^cindy(\s+ai)?$/i.test(name)) {
    return undefined;
  }
  return name;
}

export interface ActualModelEntry {
  model: string;
  outputTokens?: number;
}

export function canonicalModelFamilyKey(modelId: string | null | undefined): string {
  if (typeof modelId !== 'string') return '';
  let id = modelId.trim().toLowerCase();
  if (!id) return '';
  id = id.replace(/\[[^\]]*\]\s*$/, '').trim();
  id = id.replace(/-\d{8}$/, '').replace(/-latest$/, '');
  id = stripCodexGatewayWirePrefix(
    id.replace(/^us\.anthropic\./, '').replace(/^eu\.anthropic\./, '').replace(/^anthropic\./, ''),
  );
  id = id.replace(/\./g, '-');
  id = id.replace(/^claude-/, '');
  return id;
}

function isAnthropicFamilyKey(key: string): boolean {
  return /^(opus|sonnet|haiku|fable|mythos)(-|$)/.test(key);
}

export function detectClaudeModelMismatch(
  selectedModel: string | null | undefined,
  actualEntries: readonly ActualModelEntry[],
  providerName?: string,
): ModelMismatchInfo | null {
  const selectedKey = canonicalModelFamilyKey(selectedModel);
  if (!selectedKey || selectedKey === 'unknown' || !isAnthropicFamilyKey(selectedKey)) return null;

  const anthropicEntries = actualEntries.filter((e) =>
    isAnthropicFamilyKey(canonicalModelFamilyKey(e.model)),
  );
  if (anthropicEntries.length === 0) return null;
  if (anthropicEntries.some((e) => canonicalModelFamilyKey(e.model) === selectedKey)) return null;

  let picked = anthropicEntries[0];
  for (const e of anthropicEntries) {
    if ((e.outputTokens ?? 0) > (picked.outputTokens ?? 0)) picked = e;
  }
  const trimmedProvider = providerName?.trim();
  return {
    selected: (selectedModel ?? '').trim(),
    actual: picked.model.trim(),
    ...(trimmedProvider ? { providerName: trimmedProvider } : {}),
  };
}
