export const UNSAVED_ANNOTATION_PREVIEW_SELECTOR = '[data-preview-annotation-unsaved="true"]';
export const BLOCKING_ANNOTATION_PREVIEW_SELECTOR = `${UNSAVED_ANNOTATION_PREVIEW_SELECTOR}[data-preview-annotation-trim-host]`;

export class UnsavedAnnotationPreviewError extends Error {}

export function focusUnsavedAnnotationPreview(): boolean {
  if (typeof document === 'undefined') return false;
  const preview = document.querySelector<HTMLElement>(UNSAVED_ANNOTATION_PREVIEW_SELECTOR);
  if (!preview) return false;
  preview.focus({ preventScroll: true });
  return true;
}

export function focusBlockingAnnotationPreview(
  hasHistoricalWindow: boolean,
  streamId: string | null,
  retainedRowKeys?: ReadonlySet<string>,
): boolean {
  if (!hasHistoricalWindow || !streamId) return false;
  const preview = Array.from(
    document.querySelectorAll<HTMLElement>(BLOCKING_ANNOTATION_PREVIEW_SELECTOR),
  ).find((candidate) => {
    if (candidate.dataset.previewAnnotationTrimHost !== streamId) return false;
    const rowKey = candidate.dataset.previewAnnotationRowKey;
    return !rowKey || !retainedRowKeys?.has(rowKey);
  });
  if (!preview) return false;
  preview.focus({ preventScroll: true });
  return true;
}

function previewAncestorHosts(preview: HTMLElement): readonly string[] {
  const raw = preview.dataset.previewAncestorHosts;
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((id): id is string => typeof id === 'string')
      : [];
  } catch {
    return [];
  }
}

function matchesUnsavedPreviewHosts(
  candidate: HTMLElement,
  ids: ReadonlySet<string>,
): boolean {
  const ownedHosts = [
    candidate.dataset.previewHost,
    candidate.dataset.workGroupPreview,
    ...previewAncestorHosts(candidate),
  ];
  return ownedHosts.some(
    (id) =>
      typeof id === 'string' &&
      ids.has(id) &&
      candidate.dataset.previewPersistentNarration !== id,
  );
}

export function hasUnsavedAnnotationPreviewForHosts(
  hostIds: readonly (string | null)[],
): boolean {
  const ids = new Set(hostIds.filter((id): id is string => typeof id === 'string'));
  if (ids.size === 0 || typeof document === 'undefined') return false;
  return Array.from(
    document.querySelectorAll<HTMLElement>(UNSAVED_ANNOTATION_PREVIEW_SELECTOR),
  ).some((candidate) => matchesUnsavedPreviewHosts(candidate, ids));
}

export function focusAnnotationPreviewForHosts(hostIds: readonly (string | null)[]): boolean {
  const ids = new Set(hostIds.filter((id): id is string => typeof id === 'string'));
  if (ids.size === 0 || typeof document === 'undefined') return false;
  const preview = Array.from(
    document.querySelectorAll<HTMLElement>(UNSAVED_ANNOTATION_PREVIEW_SELECTOR),
  ).find((candidate) => matchesUnsavedPreviewHosts(candidate, ids));
  if (!preview) return false;
  preview.focus({ preventScroll: true });
  return true;
}

export function focusAnnotationPreviewForHost(hostId: string | null): boolean {
  return focusAnnotationPreviewForHosts(hostId ? [hostId] : []);
}

export function focusPersistentAnnotationPreviewForHost(hostId: string | null): boolean {
  if (!hostId || typeof document === 'undefined') return false;
  const preview = Array.from(
    document.querySelectorAll<HTMLElement>(UNSAVED_ANNOTATION_PREVIEW_SELECTOR),
  ).find((candidate) => candidate.dataset.previewPersistentNarration === hostId);
  if (!preview) return false;
  preview.focus({ preventScroll: true });
  return true;
}
