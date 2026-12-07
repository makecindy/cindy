import { memo, useMemo, type CSSProperties, type Ref } from 'react';
import {
  ANNOTATION_OUTLINE_COLOR,
  ANNOTATION_STROKE_COLOR,
  annotationOutlineWidth,
  annotationStrokeWidth,
  strokeToSvgPath,
  type AnnotationStroke,
} from './lightboxAnnotations';

export interface AnnotationDraftPathRefs {
  outline: Ref<SVGPathElement>;
  stroke: Ref<SVGPathElement>;
}

interface AnnotationStrokesSvgProps {
  strokes: readonly AnnotationStroke[];
  naturalWidth: number;
  naturalHeight: number;
  preserveAspectRatio?: string;
  className?: string;
  style?: CSSProperties;
  draftRefs?: AnnotationDraftPathRefs;
}

export const AnnotationStrokesSvg = memo(function AnnotationStrokesSvg({
  strokes,
  naturalWidth,
  naturalHeight,
  preserveAspectRatio = 'none',
  className,
  style,
  draftRefs,
}: AnnotationStrokesSvgProps) {
  const paths = useMemo(
    () =>
      strokes
        .map((stroke) => strokeToSvgPath(stroke, naturalWidth, naturalHeight))
        .filter((d) => d.length > 0),
    [strokes, naturalWidth, naturalHeight],
  );
  const strokeWidth = annotationStrokeWidth(naturalWidth, naturalHeight);
  const outlineWidth = annotationOutlineWidth(strokeWidth);
  return (
    <svg
      viewBox={`0 0 ${naturalWidth} ${naturalHeight}`}
      preserveAspectRatio={preserveAspectRatio}
      className={className}
      style={style}
      aria-hidden
    >
      <g
        data-annotation-layer="outline"
        fill="none"
        stroke={ANNOTATION_OUTLINE_COLOR}
        strokeWidth={outlineWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {paths.map((d, i) => (
          <path key={i} d={d} />
        ))}
        {draftRefs ? <path ref={draftRefs.outline} data-annotation-draft="" /> : null}
      </g>
      <g
        data-annotation-layer="stroke"
        fill="none"
        stroke={ANNOTATION_STROKE_COLOR}
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {paths.map((d, i) => (
          <path key={i} d={d} />
        ))}
        {draftRefs ? <path ref={draftRefs.stroke} data-annotation-draft="" /> : null}
      </g>
    </svg>
  );
});
