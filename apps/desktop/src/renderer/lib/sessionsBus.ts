import type { Session } from '@/lib/ccAgent.types';

const REFRESH_EVENT = 'cc-sessions-refresh';
const PATCH_EVENT = 'cc-session-patch';
const AUTO_TITLE_PREVIEW_EVENT = 'cc-session-auto-title-preview';
const AUTO_TITLE_PREVIEW_CLEARED_EVENT = 'cc-session-auto-title-preview-cleared';

interface PatchDetail {
  sessionId: string;
  patch: Partial<Session>;
}

interface AutoTitlePreviewDetail {
  sessionId: string;
  title: string;
}

export function emitRefresh(): void {
  window.dispatchEvent(new Event(REFRESH_EVENT));
}

export function emitPatch(sessionId: string, patch: Partial<Session>): void {
  if (!sessionId || !patch) return;
  window.dispatchEvent(
    new CustomEvent<PatchDetail>(PATCH_EVENT, { detail: { sessionId, patch } }),
  );
}

export function emitAutoTitlePreview(sessionId: string, title: string): void {
  if (!sessionId || !title) return;
  window.dispatchEvent(
    new CustomEvent<AutoTitlePreviewDetail>(AUTO_TITLE_PREVIEW_EVENT, {
      detail: { sessionId, title },
    }),
  );
}

export function emitAutoTitlePreviewCleared(sessionId: string): void {
  if (!sessionId) return;
  window.dispatchEvent(
    new CustomEvent<{ sessionId: string }>(AUTO_TITLE_PREVIEW_CLEARED_EVENT, {
      detail: { sessionId },
    }),
  );
}

export function onRefresh(handler: () => void): () => void {
  window.addEventListener(REFRESH_EVENT, handler);
  return () => window.removeEventListener(REFRESH_EVENT, handler);
}

export function onPatch(
  handler: (sessionId: string, patch: Partial<Session>) => void,
): () => void {
  const wrapped = (ev: Event) => {
    const detail = (ev as CustomEvent<PatchDetail>).detail;
    if (!detail || !detail.sessionId || !detail.patch) return;
    handler(detail.sessionId, detail.patch);
  };
  window.addEventListener(PATCH_EVENT, wrapped);
  return () => window.removeEventListener(PATCH_EVENT, wrapped);
}

export function onAutoTitlePreview(
  handler: (sessionId: string, title: string) => void,
): () => void {
  const wrapped = (ev: Event) => {
    const detail = (ev as CustomEvent<AutoTitlePreviewDetail>).detail;
    if (!detail || !detail.sessionId || !detail.title) return;
    handler(detail.sessionId, detail.title);
  };
  window.addEventListener(AUTO_TITLE_PREVIEW_EVENT, wrapped);
  return () => window.removeEventListener(AUTO_TITLE_PREVIEW_EVENT, wrapped);
}

export function onAutoTitlePreviewCleared(
  handler: (sessionId: string) => void,
): () => void {
  const wrapped = (ev: Event) => {
    const detail = (ev as CustomEvent<{ sessionId: string }>).detail;
    if (!detail || !detail.sessionId) return;
    handler(detail.sessionId);
  };
  window.addEventListener(AUTO_TITLE_PREVIEW_CLEARED_EVENT, wrapped);
  return () => window.removeEventListener(AUTO_TITLE_PREVIEW_CLEARED_EVENT, wrapped);
}
