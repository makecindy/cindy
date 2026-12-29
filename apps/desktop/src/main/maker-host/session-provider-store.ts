interface HostedBinding {
  allowsModel?: (providerId: string, model: string) => boolean;
  abort: AbortController;
}

const bySession = new Map<string, string | null>();
const hostModelBySession = new Map<string, string>();
const hostedBindings = new Map<string, HostedBinding>();
const sessionSignals = new Map<string, AbortController>();
const MAX_REVOKED_HOSTED_SESSIONS = 512;
const revokedHostedModelSessions = new Set<string>();

function rememberRevokedHostedModelSession(sessionId: string): void {
  revokedHostedModelSessions.delete(sessionId);
  if (revokedHostedModelSessions.size >= MAX_REVOKED_HOSTED_SESSIONS) {
    const oldest = revokedHostedModelSessions.values().next().value;
    if (oldest !== undefined) revokedHostedModelSessions.delete(oldest);
  }
  revokedHostedModelSessions.add(sessionId);
}

function abortSessionSignal(sessionId: string): void {
  const controller = sessionSignals.get(sessionId);
  if (!controller) return;
  sessionSignals.delete(sessionId);
  controller.abort();
}

function abortHostedBinding(sessionId: string, recordRevocation = false): void {
  const existing = hostedBindings.get(sessionId);
  if (!existing) return;
  hostedBindings.delete(sessionId);
  if (recordRevocation && existing.allowsModel) {
    rememberRevokedHostedModelSession(sessionId);
  }
  existing.abort.abort();
}

export function normalizeSessionProviderId(
  providerId: string | null | undefined,
): string | null | undefined {
  if (providerId === undefined) return undefined;
  if (typeof providerId !== 'string') return null;
  return providerId.trim() || null;
}

export function setSessionProvider(sessionId: string, providerId: string | null): void {
  revokedHostedModelSessions.delete(sessionId);
  abortHostedBinding(sessionId);
  const next = normalizeSessionProviderId(providerId) ?? null;
  if (bySession.get(sessionId) !== next) {
    abortSessionSignal(sessionId);
    hostModelBySession.delete(sessionId);
  }
  bySession.set(sessionId, next);
}

export function setSessionHostModel(sessionId: string, modelId: string): void {
  const trimmed = modelId.trim();
  if (trimmed) hostModelBySession.set(sessionId, trimmed);
  else hostModelBySession.delete(sessionId);
}

export function getSessionHostModel(sessionId: string): string | null {
  return hostModelBySession.get(sessionId) ?? null;
}

export function bindHostedSessionProvider(
  sessionId: string,
  providerId: string,
  allowsModel?: (providerId: string, model: string) => boolean,
): {
  setProvider(providerId: string): void;
  currentProvider(): string | null;
  release(): void;
} {
  revokedHostedModelSessions.delete(sessionId);
  abortHostedBinding(sessionId);
  abortSessionSignal(sessionId);
  const binding: HostedBinding = { allowsModel, abort: new AbortController() };
  hostedBindings.set(sessionId, binding);
  bySession.set(sessionId, normalizeSessionProviderId(providerId) ?? null);
  return {
    currentProvider: () => hostedBindings.get(sessionId) === binding ? getSessionProvider(sessionId) : null,
    setProvider(nextProviderId) {
      if (hostedBindings.get(sessionId) !== binding) return;
      const next = normalizeSessionProviderId(nextProviderId) ?? null;
      if (bySession.get(sessionId) !== next) {
        abortSessionSignal(sessionId);
        hostModelBySession.delete(sessionId);
      }
      bySession.set(sessionId, next);
    },
    release() {
      if (hostedBindings.get(sessionId) !== binding) return;
      clearSessionProvider(sessionId);
    },
  };
}

export function hasHostedSessionModelAccess(sessionId: string | null | undefined): boolean {
  return !!sessionId && !!hostedBindings.get(sessionId)?.allowsModel;
}

export function wasHostedSessionModelAccessRevoked(sessionId: string | null | undefined): boolean {
  return !!sessionId && revokedHostedModelSessions.has(sessionId);
}

export function captureHostedSessionModelAccess(sessionId: string) {
  const binding = hostedBindings.get(sessionId);
  if (!binding?.allowsModel) return undefined;
  const isCurrent = () => hostedBindings.get(sessionId) === binding;
  return {
    isCurrent,
    signal: binding.abort.signal,
    allowsModel: (providerId: string, model: string) => isCurrent()
      && hostedSessionModelAllowed(sessionId, providerId, model) && isCurrent(),
  };
}

export function getHostedSessionSignal(sessionId: string): AbortSignal | undefined {
  return hostedBindings.get(sessionId)?.abort.signal;
}

export function getSessionProviderSignal(sessionId: string): AbortSignal {
  if (!bySession.has(sessionId)) return AbortSignal.abort();
  let controller = sessionSignals.get(sessionId);
  if (!controller) {
    controller = new AbortController();
    sessionSignals.set(sessionId, controller);
  }
  return controller.signal;
}

export function hostedSessionModelAllowed(sessionId: string, providerId: string, model: string): boolean {
  try { return hostedBindings.get(sessionId)?.allowsModel?.(providerId, model) ?? true; }
  catch { return false; }
}

export function freezeSessionProviderAtStart(
  sessionId: string,
  providerId: string | null | undefined,
): void {
  if (providerId !== undefined) setSessionProvider(sessionId, providerId);
}

export function getSessionProvider(sessionId: string): string | null {
  return bySession.get(sessionId) ?? null;
}

export function hasSessionProvider(sessionId: string): boolean {
  return bySession.has(sessionId);
}

export function hydrateSessionProvider(sessionId: string, providerId: string | null): void {
  if (!bySession.has(sessionId)) {
    bySession.set(sessionId, normalizeSessionProviderId(providerId) ?? null);
  }
}

export function clearSessionProvider(sessionId: string): void {
  abortHostedBinding(sessionId, true);
  abortSessionSignal(sessionId);
  bySession.delete(sessionId);
  hostModelBySession.delete(sessionId);
}

export function clearAllSessionProviders(): void {
  for (const binding of hostedBindings.values()) binding.abort.abort();
  hostedBindings.clear();
  for (const controller of sessionSignals.values()) controller.abort();
  sessionSignals.clear();
  revokedHostedModelSessions.clear();
  bySession.clear();
  hostModelBySession.clear();
}
