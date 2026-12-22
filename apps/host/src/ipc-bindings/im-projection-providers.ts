import type { ProviderView } from '@cindy/model-providers';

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
