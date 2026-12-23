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

export function sameSubscriptionBrand(a: string | undefined | null, b: string | undefined | null): boolean {
  const left = a?.trim().toLowerCase();
  const right = b?.trim().toLowerCase();
  if (!left || !right) return false;
  if (left === right) return true;
  const leftFamily = BRAND_FAMILY_BY_LOWER[left];
  const rightFamily = BRAND_FAMILY_BY_LOWER[right];
  return Boolean(leftFamily && leftFamily === rightFamily);
}

export function subscriptionBrandName(kind: 'openai' | 'anthropic'): 'OpenAI' | 'Claude' {
  return kind === 'anthropic' ? 'Claude' : 'OpenAI';
}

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

export function subscriptionAccountDisplayName(
  account: { label?: string | null; identity?: string | null },
  fallback = '',
): string {
  return account.label?.trim() || account.identity?.trim() || fallback;
}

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

export function remoteProviderSourceDisplay(
  provider: ProviderNameSubject & { name: string; subscriptionAccountKeys?: readonly unknown[]; subscriptionAccountPool?: 'openai' | 'anthropic' },
  deviceName: string,
): { label: string; displayTitle: string; displayContainer?: string; displayDetail: string } {
  const multiOrUnknownPool = (provider.subscriptionAccountKeys?.length ?? 0) >= 2
    || (Boolean(provider.subscriptionAccountPool) && provider.subscriptionAccountKeys?.length !== 1);
  const identity = multiOrUnknownPool ? undefined
    : provider.openAiAccount?.identity?.trim() || provider.subscriptionAccount?.identity?.trim();
  const containerName = subscriptionProviderContainerName(provider, [identity]);
  if (identity && provider.customName !== true
    && (provider.source === 'builtin' || isGeneratedSubscriptionProviderName(provider.name, [identity]))) {
    return {
      label: `${formatProviderAccountLabel(provider, identity)} · ${deviceName}`,
      displayTitle: identity, displayContainer: containerName !== identity ? containerName : undefined,
      displayDetail: deviceName,
    };
  }
  const base = multiOrUnknownPool ? containerName : provider.name;
  return { label: `${base} · ${deviceName}`, displayTitle: base, displayDetail: deviceName };
}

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
