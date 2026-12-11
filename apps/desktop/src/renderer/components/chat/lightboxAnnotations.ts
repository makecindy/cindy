import { annotationStrokeToSvgPath as strokeToSvgPathImpl } from '@cindy/maker-shared/image-annotation';
import type { ImageAnnotationStroke } from '@/lib/fileTypes';

export {
  ANNOTATION_OUTLINE_COLOR,
  ANNOTATION_STROKE_COLOR,
  MIN_POINT_DISTANCE_RATIO,
  annotationOutlineWidth,
  annotationStrokeWidth,
  drawAnnotationStrokes as drawStrokesOnCanvas,
  normalizeAnnotationPoint as normalizePoint,
  shouldAppendAnnotationPoint as shouldAppendPoint,
  annotationStrokeToSvgPath as strokeToSvgPath,
  type AnnotationCanvasContext as StrokeCanvasContext,
} from '@cindy/maker-shared/image-annotation';

export type AnnotationStroke = ImageAnnotationStroke;

export interface DraftSvgPathCache {
  count: number;
  width: number;
  height: number;
  d: string;
}

export function extendDraftSvgPath(
  points: readonly AnnotationStroke['points'][number][],
  width: number,
  height: number,
  cache: DraftSvgPathCache | null,
): DraftSvgPathCache {
  const reusable =
    cache !== null &&
    cache.width === width &&
    cache.height === height &&
    cache.count >= 2 &&
    cache.count <= points.length;
  if (!reusable) {
    return {
      count: points.length,
      width,
      height,
      d: strokeToSvgPathImpl({ points: [...points] }, width, height),
    };
  }
  let d = cache.d;
  for (let i = cache.count; i < points.length; i++) {
    const p = points[i];
    d += ` L ${(p.x * width).toFixed(1)} ${(p.y * height).toFixed(1)}`;
  }
  return { count: points.length, width, height, d };
}
