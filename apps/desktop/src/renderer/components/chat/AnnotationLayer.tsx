import { useEffect, useMemo, useRef, useSyncExternalStore, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import {
  annotationCropMark,
  annotationInkMarks,
  annotationMarkKind,
  type AnnotationMark,
} from '@cindy/maker-shared/image-annotation-marks';
import { SCREENSHOT_INK, SCREENSHOT_OVERLAY } from '@/features/region-screenshot/screenshotColors';
import {
  ANNOTATION_FONT_FAMILY,
  ANNOTATION_TEXT_LINE_HEIGHT,
  ANNOTATION_TEXT_WEIGHT,
  annotationPaint,
  cropBox,
  layoutText,
  markBounds,
  markHandles,
  refitCrop,
  type ImageSize,
} from './annotationMarks';
import type { AnnotationEditor, AnnotationTextEdit } from './annotationEditor';
import { AnnotationPrimitives, AnnotationStrokesSvg } from './AnnotationStrokesSvg';
import { extendDraftSvgPath, type DraftSvgPathCache } from './lightboxAnnotations';

export const MIDDLE_HANDLE_MIN_EDGE_PX = 48;

const OVERLAY_STYLE: CSSProperties = {
  position: 'absolute',
  inset: 0,
  width: '100%',
  height: '100%',
  pointerEvents: 'none',
  overflow: 'visible',
};

const CLIPPED_OVERLAY_STYLE: CSSProperties = { ...OVERLAY_STYLE, overflow: 'hidden' };

const HINT_OVERLAY_STYLE: CSSProperties = { ...CLIPPED_OVERLAY_STYLE, opacity: 0.6 };

function DraftMark({
  mark,
  size,
  style = CLIPPED_OVERLAY_STYLE,
}: {
  mark: AnnotationMark;
  size: ImageSize;
  style?: CSSProperties;
}) {
  const cacheRef = useRef<{ start: unknown; path: DraftSvgPathCache } | null>(null);
  const paint = useMemo(() => {
    if (annotationMarkKind(mark) !== 'pen') return annotationPaint(mark, size);
    const start = mark.points[0]!;
    const reusable = cacheRef.current?.start === start ? cacheRef.current.path : null;
    const path = extendDraftSvgPath(mark.points, size.width, size.height, reusable);
    cacheRef.current = { start, path };
    const { outline, ink } = annotationPaint({ ...mark, points: [start] }, size);
    const redraw = (primitives: typeof ink) =>
      primitives.map((primitive) =>
        primitive.type === 'path' ? { ...primitive, d: path.d } : primitive,
      );
    return { outline: redraw(outline), ink: redraw(ink) };
  }, [mark, size]);
  return (
    <svg
      viewBox={`0 0 ${size.width} ${size.height}`}
      preserveAspectRatio="none"
      style={style}
      aria-hidden
    >
      <g strokeLinecap="round" strokeLinejoin="round">
        <AnnotationPrimitives primitives={paint.outline} draft />
        <AnnotationPrimitives primitives={paint.ink} draft />
      </g>
    </svg>
  );
}

const FRAMELESS_KINDS = new Set(['rect', 'line', 'arrow', 'polygon']);

function SelectionFrame({
  mark,
  size,
  unit,
  handles,
}: {
  mark: AnnotationMark;
  size: ImageSize;
  unit: number;
  handles: boolean;
}) {
  const kind = annotationMarkKind(mark);
  const isCrop = kind === 'crop';
  const box = markBounds(mark, size);
  const gap = isCrop || kind === 'ellipse' ? 0 : (kind === 'step' ? 4 : 6) * unit;
  const frame = {
    x: box.x - gap,
    y: box.y - gap,
    width: box.width + gap * 2,
    height: box.height + gap * 2,
    rx: isCrop ? 0 : kind === 'step' ? box.width / 2 + gap : 3 * unit,
    fill: 'none',
  };
  const side = (isCrop ? 10 : 9) * unit;
  return (
    <g data-annotation-selection={kind}>
      {FRAMELESS_KINDS.has(kind) ? null : (
        <>
          <rect
            {...frame}
            stroke={SCREENSHOT_OVERLAY.edgeOuter}
            strokeWidth={(isCrop ? 3 : 1) * unit}
          />
          <rect
            {...frame}
            stroke={SCREENSHOT_OVERLAY.edge}
            strokeWidth={(isCrop ? 1.5 : 1) * unit}
            strokeDasharray={isCrop ? undefined : `${4 * unit} ${4 * unit}`}
          />
        </>
      )}
      {handles
        ? markHandles(mark, size, MIDDLE_HANDLE_MIN_EDGE_PX * unit).map(({ id, point }) => (
            <rect
              key={id}
              data-annotation-handle={id}
              x={point.x - side / 2}
              y={point.y - side / 2}
              width={side}
              height={side}
              rx={isCrop ? 2 * unit : side / 2}
              fill={SCREENSHOT_OVERLAY.edge}
              stroke={SCREENSHOT_OVERLAY.edgeOuter}
              strokeWidth={unit}
            />
          ))
        : null}
    </g>
  );
}

function AnnotationTextInput({
  editor,
  edit,
  size,
  fit,
}: {
  editor: AnnotationEditor;
  edit: AnnotationTextEdit;
  size: ImageSize;
  fit: number;
}) {
  const { t } = useTranslation();
  const ref = useRef<HTMLTextAreaElement>(null);
  const { box, fontSize, maxWidth, lines } = layoutText(edit.mark, size);
  const text = edit.mark.text ?? '';
  const ink = SCREENSHOT_INK[edit.mark.ink ?? 'red'];
  const wraps = lines.length > text.split('\n').length;
  const width = wraps
    ? maxWidth
    : Math.min(maxWidth, Math.max(box.width + fontSize, text ? 0 : fontSize * 7));
  useEffect(() => {
    const input = ref.current;
    if (!input) return;
    input.focus({ preventScroll: true });
    input.setSelectionRange(input.value.length, input.value.length);
  }, []);
  const stop = (event: { stopPropagation: () => void }) => event.stopPropagation();
  return (
    <textarea
      ref={ref}
      value={text}
      rows={1}
      spellCheck={false}
      aria-label={t('regionScreenshot.tools.text')}
      aria-placeholder={t('chat.media.annotateTextPlaceholder')}
      className="absolute left-0 top-0 m-0 resize-none overflow-hidden border-0 bg-transparent p-0 text-transparent outline-none"
      style={{
        caretColor: ink,
        fontFamily: ANNOTATION_FONT_FAMILY,
        fontWeight: ANNOTATION_TEXT_WEIGHT,
        fontSize,
        lineHeight: ANNOTATION_TEXT_LINE_HEIGHT,
        textRendering: 'geometricPrecision',
        whiteSpace: 'pre-wrap',
        overflowWrap: 'anywhere',
        width,
        height: lines.length * fontSize * ANNOTATION_TEXT_LINE_HEIGHT,
        transform: `scale(${fit}) translate(${box.x}px, ${box.y}px)`,
        transformOrigin: '0 0',
      }}
      onChange={(event) => editor.changeText(event.target.value)}
      onBlur={() => {
        if (document.hasFocus()) editor.commitText();
      }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.key !== 'Enter') return;
        if (!event.metaKey && !event.ctrlKey) return;
        event.preventDefault();
        event.stopPropagation();
        editor.commitText();
      }}
      onPointerDown={stop}
      onMouseDown={stop}
      onDoubleClick={stop}
    />
  );
}

export function AnnotationLayer({
  editor,
  size,
  fit,
  scale,
  annotating,
}: {
  editor: AnnotationEditor;
  size: ImageSize;
  fit: number;
  scale: number;
  annotating: boolean;
}) {
  const { t } = useTranslation();
  const { marks, live, draft, polygon, selected, textEdit, hidden, dragging } =
    useSyncExternalStore(editor.subscribe, editor.getState);
  const shown = useMemo(() => {
    const base = live ?? marks;
    const visible =
      textEdit && textEdit.index !== null
        ? base.filter((_, index) => index !== textEdit.index)
        : base;
    const pending = polygon
      ? null
      : (draft ?? (textEdit?.mark.text?.trim() ? textEdit.mark : null));
    const crop = annotationCropMark(visible);
    if (!pending || !crop?.fitted) return { marks: visible, crop };
    const ink = annotationInkMarks(visible);
    const refitted = annotationCropMark(refitCrop([...ink, pending, crop], size));
    return { marks: refitted ? [...ink, refitted] : ink, crop: refitted };
  }, [draft, live, marks, polygon, size, textEdit]);
  if (hidden) return null;
  const unit = 1 / (fit * scale);
  const selectedMark = selected === null ? undefined : (live ?? marks)[selected];
  const crop = shown.crop && cropBox(shown.marks, size) ? shown.crop : undefined;
  return (
    <>
      <AnnotationStrokesSvg
        strokes={shown.marks}
        naturalWidth={size.width}
        naturalHeight={size.height}
        style={CLIPPED_OVERLAY_STYLE}
      />
      {draft ? <DraftMark mark={draft} size={size} /> : null}
      {textEdit?.mark.text ? <DraftMark mark={textEdit.mark} size={size} /> : null}
      {textEdit && !textEdit.mark.text ? (
        <DraftMark
          mark={{ ...textEdit.mark, text: t('chat.media.annotateTextPlaceholder') }}
          size={size}
          style={HINT_OVERLAY_STYLE}
        />
      ) : null}
      {annotating ? (
        <svg
          viewBox={`0 0 ${size.width} ${size.height}`}
          preserveAspectRatio="none"
          style={OVERLAY_STYLE}
          aria-hidden
        >
          {crop ? (
            <SelectionFrame mark={crop} size={size} unit={unit} handles={!draft && !textEdit} />
          ) : null}
          {selectedMark ? (
            <SelectionFrame mark={selectedMark} size={size} unit={unit} handles={!dragging} />
          ) : null}
          {textEdit?.mark.text ? (
            <SelectionFrame mark={textEdit.mark} size={size} unit={unit} handles={false} />
          ) : null}
          {polygon ? (
            <circle
              data-annotation-polygon-start=""
              cx={polygon.start.x}
              cy={polygon.start.y}
              r={(polygon.closable ? 7 : 5) * unit}
              fill={SCREENSHOT_OVERLAY.edge}
              stroke={SCREENSHOT_OVERLAY.edgeOuter}
              strokeWidth={unit}
            />
          ) : null}
        </svg>
      ) : null}
      {annotating && textEdit ? (
        <AnnotationTextInput editor={editor} edit={textEdit} size={size} fit={fit} />
      ) : null}
    </>
  );
}
