import type { HostProviderShareEntryPort } from '../provider-share.js';
import type { SharedWiringServices } from './services.js';

export type ProviderShareServices = Pick<SharedWiringServices, 'profileDir'>;

const entries = new WeakMap<ProviderShareServices, HostProviderShareEntryPort>();

export function attachProviderShareEntry(services: ProviderShareServices, entry: HostProviderShareEntryPort): () => void {
  if (entries.has(services)) throw new Error('Provider share entry is already attached');
  entries.set(services, entry);
  return () => { if (entries.get(services) === entry) entries.delete(services); };
}

export function wireProviderShare(services: ProviderShareServices): { providerShareEntry: HostProviderShareEntryPort } {
  return { providerShareEntry: () => entries.get(services)?.() ?? null };
}
