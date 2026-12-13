import {
  extractExt,
  getMimeType,
  type AttachedFile,
  type ImageAnnotationStroke,
} from '@/lib/fileTypes';

export interface AnnotationEditMeta {
  sourceUrl: string;
  strokes: readonly ImageAnnotationStroke[];
}

export function cloneAnnotationStrokes(
  strokes: readonly ImageAnnotationStroke[],
): ImageAnnotationStroke[] {
  return strokes.map((stroke) => ({
    points: stroke.points.map((point) => ({ x: point.x, y: point.y })),
  }));
}

export function annotationStrokesEqual(
  left: readonly ImageAnnotationStroke[] | undefined,
  right: readonly ImageAnnotationStroke[] | undefined,
): boolean {
  const a = left ?? [];
  const b = right ?? [];
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const pa = a[i].points;
    const pb = b[i].points;
    if (pa.length !== pb.length) return false;
    for (let j = 0; j < pa.length; j++) {
      if (pa[j].x !== pb[j].x || pa[j].y !== pb[j].y) return false;
    }
  }
  return true;
}

export function queuedAnnotationEditMeta(
  file: { annotated?: boolean; path: string; url?: string },
  retryFile: AttachedFile | undefined,
): AnnotationEditMeta | null {
  if (
    file.annotated !== true ||
    retryFile?.annotated !== true ||
    retryFile.path !== file.path ||
    retryFile.url !== file.url ||
    !retryFile.annotationSourceUrl ||
    !retryFile.annotationStrokes?.length
  ) {
    return null;
  }
  return { sourceUrl: retryFile.annotationSourceUrl, strokes: retryFile.annotationStrokes };
}

export function toEditableAnnotatedAttachment<
  T extends {
    path: string;
    ext: string;
    mimeType: string;
    url?: string;
    annotated?: boolean;
    annotationSourceUrl?: string;
    annotationStrokes?: ImageAnnotationStroke[];
    annotationRegions?: unknown;
  },
>(file: T, meta: AnnotationEditMeta): T {
  const sourceExt = extractExt(meta.sourceUrl) || file.ext;
  const editable = { ...file };
  delete editable.annotated;
  delete editable.annotationSourceUrl;
  delete editable.annotationRegions;
  return {
    ...editable,
    path: meta.sourceUrl,
    url: meta.sourceUrl,
    ext: sourceExt,
    mimeType: getMimeType(sourceExt, 'image'),
    annotationStrokes: cloneAnnotationStrokes(meta.strokes),
  };
}
