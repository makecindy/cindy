import {
  ghostAppContextLocale, ghostAppContextOrganization, ghostAppContextSessionUser,
  type GhostAppContextResult, type GhostAppRegion,
} from '../../../desktop/src/shared/ghost.js';

export interface HostAppContextInput {
  region: GhostAppRegion;
  locale: string;
  authenticated: boolean;
  user: { id: string; membershipKind?: string | null; orgId?: string | null } | null;
  boundaryPending: boolean;
  session: { mode: string; dataOwnerId: string | null };
}

export function hostAppContext(input: HostAppContextInput): GhostAppContextResult {
  const user = ghostAppContextSessionUser({
    user: input.authenticated ? input.user : null,
    boundaryPending: input.boundaryPending,
    session: input.session,
  });
  return {
    ok: true,
    context: { region: input.region, locale: ghostAppContextLocale(input.locale), ...ghostAppContextOrganization(user) },
  };
}
