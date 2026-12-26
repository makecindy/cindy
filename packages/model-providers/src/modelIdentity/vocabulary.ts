import type { ModelIdentityInput } from './types.js';

export interface CandidateVocabulary {
  vendors: string[];
  hosts: string[];
}

export type ModelIdentitySource = ModelIdentityInput & { hosts?: Iterable<string> };

export function collectCandidateVocabulary(input: ModelIdentitySource): CandidateVocabulary {
  const config = input.config ?? input.catalog.modelRegistry?.modelIdentity;
  const vendors = new Set<string>();
  for (const f of config?.families ?? []) for (const v of f.vendors ?? []) vendors.add(v);
  for (const p of config?.publishers ?? []) vendors.add(p);
  const hosts = new Set<string>();
  const add = (raw?: string) => {
    const prefix = raw?.trim().toLowerCase();
    if (!prefix || prefix === 'byok' || prefix.startsWith('byok-') || prefix === 'cindy' || prefix.includes('/')) return;
    hosts.add(prefix);
  };
  for (const h of input.hosts ?? []) add(h);
  for (const c of config?.channels ?? []) add(c);
  for (const p of input.catalog.providers ?? []) add(p.id);
  for (const p of input.catalog.presets ?? []) add(p.id);
  for (const m of input.catalog.modelRegistry?.models ?? []) {
    const slash = m.id.indexOf('/');
    if (slash > 0) add(m.id.slice(0, slash));
    for (const r of m.routes ?? []) add(r.providerId);
  }
  return { vendors: [...vendors].sort(), hosts: [...hosts].sort() };
}
