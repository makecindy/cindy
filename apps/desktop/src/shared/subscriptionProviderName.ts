/**
 * Shared naming rules for subscription providers and their flattened accounts.
 *
 * Keeps Desktop main, Desktop renderer, and Node Host aligned on one rule:
 * - Auto-generated single-account provider names ("OpenAI · sub1@huang.co") never
 *   leak a stale email into multi-account labels ("OpenAI · sub1@huang.co · dash@gmail.com").
 * - User-chosen provider names (customName: true or non-generated custom labels) are always preserved.
 * - Custom per-account labels (account.label) take precedence over raw email/identity.
 */

export const GENERATED_SUBSCRIPTION_BRANDS = ['OpenAI', 'Anthropic', 'Claude', 'xAI', 'Grok'] as const;

const CANONICAL_BRAND_BY_LOWER: Readonly<Record<string, (typeof GENERATED_SUBSCRIPTION_BRANDS)[number]>> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  claude: 'Claude',
  xai: 'xAI',
  grok: 'Grok',
};

const BARE_BRAND_PATTERN = /^(openai|anthropic|claude|xai|grok)(?:\s*\((?:[2-9]|[1-9]\d+)\))?$/i;
const GENERATED_EMAIL_NAME_PATTERN = /^(openai|anthropic|claude|xai|grok)\s*·\s*\S+@\S+(?:\s*\((?:[2-9]|[1-9]\d+)\))?$/i;
const COPY_SUFFIX_PATTERN = /^ \((?:[2-9]|[1-9]\d+)\)$/;
const TRAILING_EMAIL_SUFFIX_PATTERN = /\s*·\s*\S+@\S+(?:\s*\((?:[2-9]|[1-9]\d+)\))?$/;

const BRAND_FAMILY_BY_LOWER: Readonly<Record<string, string>> = {
  openai: 'openai',
  anthropic: 'anthropic',
  claude: 'anthropic',
  xai: 'xai',
  grok: 'xai',
};

/** True when two labels represent the same brand family (including Anthropic/Claude and xAI/Grok aliases). */
export function sameSubscriptionBrand(a: string | undefined | null, b: string | undefined | null): boolean {
  const left = a?.trim().toLowerCase();
  const right = b?.trim().toLowerCase();
  if (!left || !right) return false;
  if (left === right) return true;
  const leftFamily = BRAND_FAMILY_BY_LOWER[left];
  const rightFamily = BRAND_FAMILY_BY_LOWER[right];
  return Boolean(leftFamily && leftFamily === rightFamily);
}

/** Canonical brand display name for a subscription account pool kind. */
export function subscriptionBrandName(kind: 'openai' | 'anthropic'): 'OpenAI' | 'Claude' {
  return kind === 'anthropic' ? 'Claude' : 'OpenAI';
}

/**
 * If `name` is an auto-generated subscription provider name (bare brand or
 * `"Brand · identity"` with optional 50-char truncation / `(2)` suffix), return
 * its clean brand prefix; otherwise return `null`.
 */
export function extractGeneratedSubscriptionBrand(
  name: string,
  identities: readonly (string | undefined | null)[] = [],
): (typeof GENERATED_SUBSCRIPTION_BRANDS)[number] | null {
  const trimmed = name.trim();
  if (!trimmed) return null;
  const bareMatch = BARE_BRAND_PATTERN.exec(trimmed);
  if (bareMatch) {
    return CANONICAL_BRAND_BY_LOWER[bareMatch[1]!.toLowerCase()] ?? null;
  }
  const lower = trimmed.toLowerCase();
  for (const rawIdentity of identities) {
    const identity = rawIdentity?.trim();
    if (!identity) continue;
    for (const brand of GENERATED_SUBSCRIPTION_BRANDS) {
      const full = `${brand} · ${identity}`;
      for (const candidate of [full, full.slice(0, 64), full.slice(0, 50)]) {
        const candidateLower = candidate.toLowerCase();
        if (
          lower === candidateLower ||
          (lower.startsWith(candidateLower) && COPY_SUFFIX_PATTERN.test(trimmed.slice(candidate.length)))
        ) {
          return brand;
        }
      }
    }
  }
  const emailMatch = GENERATED_EMAIL_NAME_PATTERN.exec(trimmed);
  if (emailMatch) {
    return CANONICAL_BRAND_BY_LOWER[emailMatch[1]!.toLowerCase()] ?? null;
  }
  return null;
}

/** True when `name` matches an auto-generated subscription provider name shape. */
export function isGeneratedSubscriptionProviderName(
  name: string,
  identities: readonly (string | undefined | null)[] = [],
): boolean {
  return extractGeneratedSubscriptionBrand(name, identities) !== null;
}

export interface ProviderNameSubject {
  id?: string;
  name?: string;
  source?: string;
  customName?: boolean;
  openAiAccount?: { identity?: string };
  subscriptionAccount?: { identity?: string };
}

/**
 * Resolve the clean container name of a provider when labeling one of its accounts.
 * Explicit user renames are preserved; auto-generated single-account names
 * ("OpenAI · sub1@huang.co") collapse back to their brand ("OpenAI").
 */
export function subscriptionProviderContainerName(
  provider: ProviderNameSubject,
  identities: readonly (string | undefined | null)[] = [],
): string {
  const trimmed = provider.name?.trim() || provider.id || '';
  if (!trimmed) return '';
  if (provider.customName === true && provider.id !== 'xd') return trimmed;
  const knownIdentities = [
    provider.openAiAccount?.identity,
    provider.subscriptionAccount?.identity,
    ...identities,
  ];
  return extractGeneratedSubscriptionBrand(trimmed, knownIdentities) ?? trimmed;
}

/**
 * Resolve the clean container name of a plugin engine when labeling one of its accounts.
 * Explicit user renames (`declaredName` differs) are preserved; auto-generated standalone
 * `"Engine · email"` names collapse back to the base engine name.
 */
export function pluginEngineContainerName(
  engine: { name?: string; declaredName?: string; providerId?: string },
  identities: readonly (string | undefined | null)[] = [],
): string {
  const trimmed = engine.name?.trim() || engine.providerId || '';
  if (!trimmed) return '';
  if (engine.declaredName && engine.declaredName.trim() !== trimmed) return trimmed;
  const lower = trimmed.toLowerCase();
  for (const rawIdentity of identities) {
    const identity = rawIdentity?.trim();
    if (!identity) continue;
    const suffix = ` · ${identity}`;
    const idx = lower.lastIndexOf(suffix.toLowerCase());
    if (idx > 0) {
      const rest = trimmed.slice(idx + suffix.length);
      if (rest === '' || COPY_SUFFIX_PATTERN.test(rest)) {
        const base = trimmed.slice(0, idx).trim();
        if (base) return base;
      }
    }
  }
  const stripped = trimmed.replace(TRAILING_EMAIL_SUFFIX_PATTERN, '').trim();
  return stripped || trimmed;
}

/** Primary display label for an account: user-chosen label first, then identity, then fallback. */
export function subscriptionAccountDisplayName(
  account: { label?: string | null; identity?: string | null },
  fallback = '',
): string {
  return account.label?.trim() || account.identity?.trim() || fallback;
}

/** Format a single-line `"Container · Account"` label without duplicating stale emails. */
export function formatProviderAccountLabel(
  provider: ProviderNameSubject,
  accountName: string | undefined | null,
  identities: readonly (string | undefined | null)[] = [],
): string {
  const base = subscriptionProviderContainerName(provider, [accountName, ...identities]);
  const acct = accountName?.trim();
  if (!acct) return base;
  if (!base || acct === base) return acct;
  return `${base} · ${acct}`;
}

/** Format a single-line `"PluginEngine · Account"` label without duplicating stale emails. */
export function formatPluginEngineAccountLabel(
  engine: { name?: string; declaredName?: string; providerId?: string },
  accountName: string | undefined | null,
  identities: readonly (string | undefined | null)[] = [],
): string {
  const base = pluginEngineContainerName(engine, [accountName, ...identities]);
  const acct = accountName?.trim();
  if (!acct) return base;
  if (!base || acct === base) return acct;
  return `${base} · ${acct}`;
}
