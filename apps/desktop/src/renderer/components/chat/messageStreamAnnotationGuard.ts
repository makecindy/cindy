/**
 * A preview opened from MessageStream's historical render window owns its
 * annotation strokes until that window is explicitly left. Portaled previews
 * are outside the scroll DOM, so the editor marks only viewer-local unsaved
 * state; the MessageStream scope marks only previews whose host can be trimmed.
 */
export const UNSAVED_ANNOTATION_PREVIEW_SELECTOR = '[data-preview-annotation-unsaved="true"]';
export const BLOCKING_ANNOTATION_PREVIEW_SELECTOR = `${UNSAVED_ANNOTATION_PREVIEW_SELECTOR}[data-preview-annotation-trim-host]`;

/** Keep the historical window and focus its editor when a trim would unmount it. */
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
    // Previews without a row identity keep the conservative pre-fix behaviour.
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

/** True when any unsaved preview belongs to one of the requested hosts. */
export function hasUnsavedAnnotationPreviewForHosts(
  hostIds: readonly (string | null)[],
): boolean {
  const ids = new Set(hostIds.filter((id): id is string => typeof id === 'string'));
  if (ids.size === 0 || typeof document === 'undefined') return false;
  return Array.from(
    document.querySelectorAll<HTMLElement>(UNSAVED_ANNOTATION_PREVIEW_SELECTOR),
  ).some((candidate) => matchesUnsavedPreviewHosts(candidate, ids));
}

/** Focus the first unsaved preview owned by any of the requested hosts. */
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

/** Focus a portaled unsaved preview that belongs to a collapsible/replaceable host. */
export function focusAnnotationPreviewForHost(hostId: string | null): boolean {
  return focusAnnotationPreviewForHosts(hostId ? [hostId] : []);
}

/**
 * Focus an unsaved preview retained by a summary tail. The generic host guard
 * deliberately exempts these previews from parent-collapse checks; a summary
 * mode switch still replaces their provider-wrapped tail subtree.
 */
export function focusPersistentAnnotationPreviewForHost(hostId: string | null): boolean {
  if (!hostId || typeof document === 'undefined') return false;
  const preview = Array.from(
    document.querySelectorAll<HTMLElement>(UNSAVED_ANNOTATION_PREVIEW_SELECTOR),
  ).find((candidate) => candidate.dataset.previewPersistentNarration === hostId);
  if (!preview) return false;
  preview.focus({ preventScroll: true });
  return true;
}
