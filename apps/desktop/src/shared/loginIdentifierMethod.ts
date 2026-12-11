import type { CindyRegion } from '@cindy/maker-shared/brand-identity';

export interface IdentifierProviderFlags {
  email: boolean;
  phone: boolean;
}

export type IdentifierMethod = 'email' | 'phone';

export function resolveIdentifierMethod(
  region: CindyRegion,
  providers: IdentifierProviderFlags,
): IdentifierMethod {
  const preferred: IdentifierMethod = region === 'global' ? 'email' : 'phone';
  const fallback: IdentifierMethod = preferred === 'email' ? 'phone' : 'email';
  if (providers[preferred]) return preferred;
  if (providers[fallback]) return fallback;
  return preferred;
}
