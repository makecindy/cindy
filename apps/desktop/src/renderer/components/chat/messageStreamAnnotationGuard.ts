/**
 * A preview opened from MessageStream's historical render window owns its
 * annotation strokes until that window is explicitly left. Portaled previews
 * are outside the scroll DOM, so the editor marks only viewer-local unsaved
 * state; the MessageStream scope marks only previews whose host can be trimmed.
 */
export const UNSAVED_ANNOTATION_PREVIEW_SELECTOR = '[data-preview-annotation-unsaved="true"]';
export const BLOCKING_ANNOTATION_PREVIEW_SELECTOR = `${UNSAVED_ANNOTATION_PREVIEW_SELECTOR}[data-preview-annotation-trim-host]`;

/** Keep the historical window and focus its editor when a trim would unmount it. */
export function focusBlockingAnnotationPreview(hasHistoricalWindow: boolean, streamId: string | null): boolean {
  if (!hasHistoricalWindow || !streamId) return false;
  const preview = Array.from(
    document.querySelectorAll<HTMLElement>(BLOCKING_ANNOTATION_PREVIEW_SELECTOR),
  ).find((candidate) => candidate.dataset.previewAnnotationTrimHost === streamId);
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

/** Focus a portaled unsaved preview that belongs to a collapsible/replaceable host. */
export function focusAnnotationPreviewForHost(hostId: string | null): boolean {
  if (!hostId) return false;
  const preview = Array.from(
    document.querySelectorAll<HTMLElement>(UNSAVED_ANNOTATION_PREVIEW_SELECTOR),
  ).find(
    (candidate) =>
      candidate.dataset.previewPersistentNarration !== hostId &&
      (candidate.dataset.previewHost === hostId ||
        candidate.dataset.workGroupPreview === hostId ||
        previewAncestorHosts(candidate).includes(hostId)),
  );
  if (!preview) return false;
  preview.focus({ preventScroll: true });
  return true;
}
