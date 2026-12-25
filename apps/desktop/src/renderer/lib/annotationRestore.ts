import {
  annotationMarksEqual,
  cloneAnnotationMark,
} from '@cindy/maker-shared/image-annotation-marks';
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
  return strokes.map(cloneAnnotationMark);
}

export { annotationMarksEqual as annotationStrokesEqual };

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
    annotationCrop?: unknown;
  },
>(file: T, meta: AnnotationEditMeta): T {
  const sourceExt = extractExt(meta.sourceUrl) || file.ext;
  const editable = { ...file };
  delete editable.annotated;
  delete editable.annotationSourceUrl;
  delete editable.annotationRegions;
  delete editable.annotationCrop;
  return {
    ...editable,
    path: meta.sourceUrl,
    url: meta.sourceUrl,
    ext: sourceExt,
    mimeType: getMimeType(sourceExt, 'image'),
    annotationStrokes: cloneAnnotationStrokes(meta.strokes),
  };
}
