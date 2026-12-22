let requestSync: (() => void) | null = null;

export function setSessionArchiveSyncRequester(request: (() => void) | null): void {
  requestSync = request;
}

export function requestSessionArchiveSync(): void {
  requestSync?.();
}
