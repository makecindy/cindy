import type { RsbWindowUiState } from './rightSidebarWindowState';

export function sessionIdForDetachedSidebarClose(
  detachedHostSessionId: string | null | undefined,
  focusedSessionId: string | null | undefined,
): string | null {
  return detachedHostSessionId || focusedSessionId || null;
}

export function nextDetachedHostAfterFocus(
  detachedHostSessionId: string | null | undefined,
  focusedSessionId: string | null | undefined,
): string | null {
  if (focusedSessionId && focusedSessionId === detachedHostSessionId) return null;
  return detachedHostSessionId ?? null;
}

export function detachedHostAfterOpen(params: {
  currentSessionId: string | null | undefined;
  targetSessionId: string;
  previousHostSessionId: string | null | undefined;
}): string | null {
  if (params.targetSessionId !== params.currentSessionId) return params.targetSessionId;
  if (
    params.previousHostSessionId &&
    params.previousHostSessionId !== params.targetSessionId
  ) {
    return null;
  }
  return params.previousHostSessionId ?? null;
}

export function didUserCloseDetachedSidebarWindow(
  previous: RsbWindowUiState,
  next: RsbWindowUiState,
  isPrimaryWindow = true,
): boolean {
  return Boolean(
    isPrimaryWindow &&
    previous.loaded &&
    previous.detached &&
    previous.open &&
    next.loaded &&
    next.detached &&
    !next.open &&
    next.userClose !== false,
  );
}
