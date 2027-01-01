import { isAntigravityPluginId } from './branding.js';

export type ConnectionCounts = { providers: number; accounts: number };
type Provider = {
  id: string;
  connected?: boolean;
  removed?: boolean;
  suspended?: boolean;
  subscriptionPoolAlias?: boolean;
  subscriptionReadUnavailable?: boolean;
  subscriptionReadUnreachable?: boolean;
  subscriptionAccountKeys?: readonly string[];
  subscriptionAccountPool?: string;
  subscriptionPool?: string;
  auth?: { native?: string; method?: string };
  subscriptionAccount?: { identity?: string; reconnectRequired?: boolean };
  openAiAccount?: { accountKey?: string; identity?: string; reconnectRequired?: boolean };
};
type Catalog = {
  byokReadUnavailable?: boolean;
  providerContinuity?: { stale?: boolean };
  deferredProviderIds?: readonly string[];
  providers: readonly Provider[];
};
type Engine = {
  providerId: string;
  suspended?: boolean;
  availability?: { state: string };
  accounts?: unknown;
  standaloneProvider?: boolean;
  boundByokModels?: unknown;
};
type Member = { accountKey?: string; identity?: string; status: string; apiKey?: unknown };
type Pool = { providerId: string; accounts: readonly Member[] };
export interface RecapSource {
  catalog(): Promise<Catalog | null>;
  engines(): Promise<readonly Engine[] | null>;
  accounts(providerId: string): Promise<Pool>;
}

const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

export function recapProviderId(id: string): string {
  if (/^openai-(?:sub-)?[a-f0-9]{8}$/.test(id)) return 'openai';
  if (/^anthropic-(?:sub-)?[a-f0-9]{8}$/.test(id)) return 'anthropic';
  if (/^xai-[a-f0-9]{8}$/.test(id)) return 'xai';
  if (/^gemini-[a-f0-9]{32}$/.test(id)) return 'gemini';
  if (!id.startsWith('acp-plugin:')) return id;
  const host = id.match(/^acp-plugin:[^@]+@([^@]{1,128})$/)?.[1];
  if (host) return recapProviderId(host);
  if (isAntigravityPluginId(id.split(':')[1])) return 'gemini';
  return id.replace(/~[a-z0-9]{8}$/, '');
}

function providerFamily(p: Provider) {
  const pool = p.subscriptionAccountPool ?? p.subscriptionPool;
  if (pool) return pool;
  switch (p.auth?.native) {
    case 'codex':
      return 'openai';
    case 'claude':
      return 'anthropic';
    case 'xai':
      return 'xai';
    default:
      return recapProviderId(p.id);
  }
}

function collector() {
  const providers = new Set<string>();
  const accounts = new Set<string>();
  const knownLogins = new Set<string>();
  let partial = false;
  const incomplete = () => {
    partial = true;
  };
  function account(family: string, key?: string, identity?: string) {
    const name = text(identity).toLowerCase();
    const stable = text(key);
    const login = JSON.stringify(['login', family, name]);
    if (family === 'xai' && (name || stable)) {
      accounts.add('xai:' + (name || stable.replace(/^xai:/i, '').toLowerCase()));
    } else if (family === 'anthropic' && name) {
      accounts.add('anthropic:' + name);
    } else if (stable) {
      if (name) {
        knownLogins.add(login);
        accounts.delete(login);
      }
      accounts.add(
        JSON.stringify([
          'key',
          family.startsWith('acp-plugin:') || family === 'gemini' ? family : '',
          stable,
        ]),
      );
    } else if (name) {
      if (!knownLogins.has(login)) accounts.add(login);
    } else incomplete();
  }
  function catalog(value: Catalog | null, pool: (id: string, family: string) => void) {
    if (
      !value ||
      !Array.isArray(value.providers) ||
      value.byokReadUnavailable ||
      value.providerContinuity?.stale
    )
      return incomplete();
    if (value.deferredProviderIds?.length) incomplete();
    for (const p of value.providers as readonly Provider[]) {
      if (!p || !text(p.id) || p.removed || p.suspended || p.subscriptionPoolAlias) continue;
      const family = providerFamily(p);
      const pooled = p.subscriptionAccountPool || p.subscriptionPool;
      if (p.subscriptionReadUnavailable || p.subscriptionReadUnreachable) {
        incomplete();
        if (pooled) pool(p.id, family);
        continue;
      }
      if (
        !p.connected ||
        (!pooled &&
          (p.subscriptionAccount?.reconnectRequired || p.openAiAccount?.reconnectRequired))
      )
        continue;
      providers.add(family);
      const keys = Array.isArray(p.subscriptionAccountKeys)
        ? p.subscriptionAccountKeys.filter(text)
        : [];
      if (keys.length) {
        const name =
          keys.length === 1
            ? (p.openAiAccount?.identity ?? p.subscriptionAccount?.identity)
            : undefined;
        for (const key of keys) account(family, key, name);
        if (pooled && keys.length === 1 && p.openAiAccount?.accountKey === keys[0]) pool(p.id, family);
      } else if (pooled) {
        pool(p.id, family);
      } else if (p.openAiAccount?.accountKey || p.openAiAccount?.identity) {
        account(family, p.openAiAccount.accountKey, p.openAiAccount.identity);
      } else if (p.subscriptionAccount?.identity && p.auth?.method !== 'apiKey') {
        account(family, undefined, p.subscriptionAccount.identity);
      } else if (p.id === 'anthropic' || p.id === 'openai') {
        pool(p.id, family);
      } else if (p.auth?.native || p.id === 'xai') {
        incomplete();
      }
    }
  }
  function engines(values: readonly Engine[] | null, pool: (id: string, family: string) => void) {
    if (!Array.isArray(values)) return incomplete();
    for (const engine of values as readonly Engine[]) {
      const id = text(engine?.providerId);
      if (!id.startsWith('acp-plugin:') || engine.suspended || engine.boundByokModels !== undefined)
        continue;
      if (!engine.availability || engine.availability.state === 'unavailable') continue;
      if (engine.accounts) pool(id, recapProviderId(id));
      else if (engine.standaloneProvider && engine.availability.state === 'available')
        providers.add(recapProviderId(id));
    }
  }
  function members(value: Pool, id: string, family: string) {
    if (value?.providerId !== id || !Array.isArray(value.accounts)) return incomplete();
    for (const m of value.accounts) {
      if (!m || m.apiKey || m.status === 'signed-out') continue;
      if (m.status !== 'ready' && m.status !== 'limited') {
        incomplete();
        continue;
      }
      providers.add(family);
      account(family, m.accountKey, m.identity);
    }
  }
  function result() {
    const counts = providers.size
      ? { providers: providers.size, accounts: accounts.size }
      : undefined;
    return { counts, partial };
  }
  return { catalog, engines, members, incomplete, result };
}

export async function readRecapConnections(
  sources: readonly RecapSource[],
  current: () => boolean,
) {
  const totals = collector();
  if (!sources.length) totals.incomplete();
  const jobs: Array<() => Promise<void>> = [];
  let stopped = false;
  const live = () => !stopped && current();
  for (const source of sources) {
    const requested = new Set<string>();
    const pool = (id: string, family: string) => {
      if (requested.has(id)) return;
      requested.add(id);
      jobs.unshift(async () => {
        const value = await source.accounts(id);
        if (live()) totals.members(value, id, family);
      });
    };
    jobs.push(
      async () => {
        const value = await source.catalog();
        if (live()) totals.catalog(value, pool);
      },
      async () => {
        const value = await source.engines();
        if (live()) totals.engines(value, pool);
      },
    );
  }
  async function worker() {
    while (live() && jobs.length) {
      try {
        await jobs.shift()!();
      } catch {
        if (live()) totals.incomplete();
      }
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.all(Array.from({ length: Math.min(jobs.length, 4) }, worker)),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          totals.incomplete();
          resolve();
        }, 3000);
      }),
    ]);
    return current() ? totals.result() : { counts: undefined, partial: true };
  } finally {
    stopped = true;
    clearTimeout(timer);
  }
}

export type ProviderYears = Record<string, string[]>;
export type YearlyProviderCounts = Record<string, { count: number; partial: boolean }>;

export function parseProviderYears(value: unknown): ProviderYears | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const entries = Object.entries(value);
  if (entries.length > 32) return;
  const years: ProviderYears = {};
  for (const [year, keys] of entries) {
    if (
      !/^\d{4}$/.test(year) ||
      !Array.isArray(keys) ||
      keys.length > 512 ||
      !keys.every((key) => typeof key === 'string' && /^[0-9a-f]{24}$/.test(key))
    )
      return;
    years[year] = keys;
  }
  return years;
}

export function countYearlyProviders(
  sources: readonly { years: ReadonlySet<string>; providers?: ProviderYears }[],
): YearlyProviderCounts {
  const seen = new Map<string, Set<string>>();
  const missing = new Set<string>();
  for (const { years, providers } of sources) {
    for (const year of years) {
      const keys = providers?.[year];
      if (!keys?.length) missing.add(year);
      const set = seen.get(year) ?? new Set<string>();
      for (const key of keys ?? []) set.add(key);
      seen.set(year, set);
    }
  }
  return Object.fromEntries(
    [...seen].map(([year, keys]) => [year, { count: keys.size, partial: missing.has(year) }]),
  );
}
