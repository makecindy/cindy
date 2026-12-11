import type { ProviderView } from '@cindy/model-providers';

type ProviderIdentity = Pick<ProviderView, 'id' | 'name' | 'subscriptionAccountPool' | 'subscriptionPool'> & {
  auth?: { method?: string; native?: string; oauth?: unknown } | null;
};

const OFFICIAL_PROVIDER_IDS = new Set(['anthropic', 'openai', 'xai', 'gemini', 'xd']);
const NATIVE_BRAND: Readonly<Record<string, string>> = { claude: 'anthropic', codex: 'openai', xai: 'xai' };
const ACCOUNT_ID = /^([a-z0-9_]+(?:-[a-z0-9_]+)*?)-[0-9a-f]{8}$/;

export function providerBrand(view: ProviderIdentity): string | null {
  const pool = view.subscriptionAccountPool ?? view.subscriptionPool;
  if (pool === 'openai' || pool === 'anthropic') return pool;
  const native = view.auth?.native;
  if (typeof native === 'string' && NATIVE_BRAND[native]) return NATIVE_BRAND[native];
  if (OFFICIAL_PROVIDER_IDS.has(view.id)) return view.id;
  const account = ACCOUNT_ID.exec(view.id);
  if (account && OFFICIAL_PROVIDER_IDS.has(account[1])) return account[1];
  if (view.auth?.method === 'oauth') return `oauth:${account ? account[1] : view.id}`;
  return null;
}

function normalizeName(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

export function isSameProvider(a: ProviderIdentity, b: ProviderIdentity): boolean {
  const brandA = providerBrand(a);
  const brandB = providerBrand(b);
  if (brandA !== null || brandB !== null) return brandA !== null && brandA === brandB;
  if (a.id === b.id) return true;
  return typeof a.name === 'string' && typeof b.name === 'string'
    && normalizeName(a.name) !== '' && normalizeName(a.name) === normalizeName(b.name);
}
