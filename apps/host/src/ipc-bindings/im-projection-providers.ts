import type { ProviderView } from '@cindy/model-providers';

/**
 * One catalog snapshot for the IM default projection, shared by the Host binding tests and main.ts.
 *
 * The desktop's listProvidersForDefaults answers the same shape: a catalog that cannot be read
 * this time only drops the resolved automatic preview (providers: null, the saved settings still
 * show), it never turns a settings GET or an already-committed SET/RESET into a 500. An account
 * that actually moved still ends as owner_scope_changed through the route's owner-stamp check.
 */
export async function readImProjectionProviders(deps: {
  listProviders(): Promise<ProviderView[]>;
  warn(message: string, meta: Record<string, unknown>): void;
}): Promise<ProviderView[] | null> {
  try {
    return await deps.listProviders();
  } catch (error) {
    deps.warn('IM default provider catalog unavailable; projecting saved settings', {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
