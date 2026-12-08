export async function hydrateProviderIdBeforeSessionStart(
  options: { id?: string; providerId?: string | null },
  readProviderId: (sessionId: string) => Promise<string | null | undefined>,
): Promise<void> {
  if (options.providerId !== undefined) {
    if (typeof options.providerId === 'string') options.providerId = options.providerId.trim() || null;
    return;
  }
  if (!options.id) return;
  const providerId = await readProviderId(options.id);
  if (providerId !== undefined) options.providerId = providerId?.trim() || null;
}

export interface PersistAndHydrateSessionProviderInput {
  sessionId: string;
  providerId: string | null | undefined;
  updateProviderId: (sessionId: string, providerId: string | null) => Promise<void>;
  readProviderId: (sessionId: string) => Promise<string | null | undefined>;
  hydrateSessionProvider: (sessionId: string, providerId: string | null) => void;
}

export async function persistAndHydrateSessionProvider(
  input: PersistAndHydrateSessionProviderInput,
): Promise<void> {
  const createProviderId =
    typeof input.providerId === 'string' && input.providerId.trim()
      ? input.providerId.trim()
      : null;
  if (input.providerId !== undefined) {
    await input.updateProviderId(input.sessionId, createProviderId);
  }
  const persistedProviderId = await input.readProviderId(input.sessionId);
  if (persistedProviderId !== undefined) {
    input.hydrateSessionProvider(input.sessionId, persistedProviderId);
  }
}
