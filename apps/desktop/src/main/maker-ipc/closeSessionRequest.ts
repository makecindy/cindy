export interface CloseSessionRequestDeps {
  closeSession(sessionId: string): Promise<void>;
  withRehydrateCloseSuppressed<T>(sessionId: string, fn: () => Promise<T>): Promise<T>;
  cleanupPendingInteractions(sessionId: string): void;
  isBusyForIdleClose?: (sessionId: string) => boolean;
}

export interface CloseSessionRequestOptions {
  preserveWorkspace?: boolean;
  onlyIfIdle?: boolean;
}

export function parseCloseSessionOptions(raw: unknown): CloseSessionRequestOptions {
  if (typeof raw !== 'object' || raw === null) return {};
  const record = raw as { preserveWorkspace?: unknown; onlyIfIdle?: unknown };
  const preserveWorkspace = record.preserveWorkspace;
  return {
    preserveWorkspace: preserveWorkspace === true,
    ...(record.onlyIfIdle === true ? { onlyIfIdle: true } : {}),
  };
}

export async function handleCloseSessionRequest(
  deps: CloseSessionRequestDeps,
  sessionId: string,
  rawOpts: unknown,
): Promise<void> {
  const opts = parseCloseSessionOptions(rawOpts);
  if (opts.onlyIfIdle && deps.isBusyForIdleClose?.(sessionId)) {
    return;
  }
  if (opts.preserveWorkspace) {
    await deps.withRehydrateCloseSuppressed(sessionId, () => deps.closeSession(sessionId));
  } else {
    await deps.closeSession(sessionId);
  }
  deps.cleanupPendingInteractions(sessionId);
}
