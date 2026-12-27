import { memo, type CSSProperties } from 'react';
import {
  annotationInkMarks,
  type AnnotationMark,
} from '@cindy/maker-shared/image-annotation-marks';
import {
  ANNOTATION_OUTLINE_COLOR,
  ANNOTATION_STROKE_COLOR,
  annotationOutlineWidth,
  annotationStrokeWidth,
} from './lightboxAnnotations';
import {
  ANNOTATION_CROP_SHADE,
  ANNOTATION_FONT_FAMILY,
  annotationPaint,
  cropBox,
  cropShadePath,
  type AnnotationPrimitive,
} from './annotationMarks';

export function AnnotationPrimitives({
  primitives,
  draft,
}: {
  primitives: readonly AnnotationPrimitive[];
  draft?: boolean;
}) {
  return primitives.map((primitive, index) =>
    primitive.type === 'path' ? (
      <path
        key={index}
        d={primitive.d}
        data-annotation-draft={draft ? '' : undefined}
        fill={primitive.fill ?? 'none'}
        fillOpacity={primitive.fillOpacity}
        stroke={primitive.stroke ?? 'none'}
        strokeWidth={primitive.stroke ? primitive.strokeWidth : undefined}
      />
    ) : (
      <text
        key={index}
        fill={primitive.fill}
        stroke={primitive.stroke ?? 'none'}
        strokeWidth={primitive.stroke ? primitive.strokeWidth : undefined}
        fontFamily={ANNOTATION_FONT_FAMILY}
        fontSize={primitive.fontSize}
        fontWeight={primitive.fontWeight}
        textAnchor={primitive.anchor}
        textRendering="geometricPrecision"
        xmlSpace="preserve"
        style={{ whiteSpace: 'pre' }}
      >
        {primitive.lines.map((line, lineIndex) => (
          <tspan key={lineIndex} x={line.x} y={line.y}>
            {line.text}
          </tspan>
        ))}
      </text>
    ),
  );
}

interface AnnotationStrokesSvgProps {
  strokes: readonly AnnotationMark[];
  naturalWidth: number;
  naturalHeight: number;
  preserveAspectRatio?: string;
  className?: string;
  style?: CSSProperties;
}

export const AnnotationStrokesSvg = memo(function AnnotationStrokesSvg({
  strokes,
  naturalWidth,
  naturalHeight,
  preserveAspectRatio = 'none',
  className,
  style,
}: AnnotationStrokesSvgProps) {
  const size = { width: naturalWidth, height: naturalHeight };
  const paints = annotationInkMarks(strokes).map((mark) => annotationPaint(mark, size));
  const strokeWidth = annotationStrokeWidth(naturalWidth, naturalHeight);
  const crop = cropBox(strokes, size);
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
        strokeWidth={annotationOutlineWidth(strokeWidth)}
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {paints.map((paint, index) => (
          <AnnotationPrimitives key={index} primitives={paint.outline} />
        ))}
      </g>
      <g
        data-annotation-layer="stroke"
        fill="none"
        stroke={ANNOTATION_STROKE_COLOR}
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {paints.map((paint, index) => (
          <AnnotationPrimitives key={index} primitives={paint.ink} />
        ))}
      </g>
      {crop ? (
        <path
          data-annotation-crop=""
          d={cropShadePath(crop, size)}
          fill={ANNOTATION_CROP_SHADE}
          fillRule="evenodd"
        />
      ) : null}
    </svg>
  );
});
