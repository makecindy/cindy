import type { CindyAuthRegion } from '@/config/env';

export interface IdentifierProviderFlags {
  email: boolean;
  phone: boolean;
}

export type IdentifierMethod = 'email' | 'phone';

export function resolveIdentifierMethod(
  region: CindyAuthRegion,
  providers: IdentifierProviderFlags,
): IdentifierMethod {
  const preferred: IdentifierMethod = region === 'global' ? 'email' : 'phone';
  const fallback: IdentifierMethod = preferred === 'email' ? 'phone' : 'email';
  if (providers[preferred]) return preferred;
  if (providers[fallback]) return fallback;
  return preferred;
}
