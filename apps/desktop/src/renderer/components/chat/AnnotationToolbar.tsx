import { useSyncExternalStore, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Circle,
  Crop,
  Eraser,
  Eye,
  EyeOff,
  ListOrdered,
  MousePointer2,
  MoveUpRight,
  Pencil,
  Pentagon,
  Redo2,
  Slash,
  Square,
  Trash2,
  Type,
  Undo2,
  type LucideIcon,
} from 'lucide-react';
import {
  ANNOTATION_MARK_INKS,
  annotationCropMark,
  annotationInkMarks,
  type AnnotationMarkSize,
} from '@cindy/maker-shared/image-annotation-marks';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { SCREENSHOT_INK } from '@/features/region-screenshot/screenshotColors';
import {
  ANNOTATION_TOOLS,
  annotationTargetKind,
  annotationTargetStyle,
  canFillAnnotation,
  type AnnotationEditor,
  type AnnotationTool,
} from './annotationEditor';
import { cropBox, fittedCropPoints, type ImageSize } from './annotationMarks';
import { PreviewButton } from './PreviewChrome';

export const ANNOTATION_TOOL_KEYS: Record<AnnotationTool, string> = {
  select: 'V',
  pen: 'P',
  rect: 'R',
  ellipse: 'E',
  polygon: 'G',
  line: 'L',
  arrow: 'A',
  step: 'N',
  text: 'T',
};

const TOOL_ICONS: Record<AnnotationTool, LucideIcon> = {
  select: MousePointer2,
  pen: Pencil,
  rect: Square,
  ellipse: Circle,
  polygon: Pentagon,
  line: Slash,
  arrow: MoveUpRight,
  step: ListOrdered,
  text: Type,
};

const TOOL_LABELS: Record<AnnotationTool, string> = {
  select: 'chat.media.annotateSelect',
  pen: 'regionScreenshot.tools.pen',
  rect: 'regionScreenshot.tools.rect',
  ellipse: 'regionScreenshot.tools.ellipse',
  polygon: 'chat.media.annotatePolygon',
  line: 'regionScreenshot.tools.line',
  arrow: 'regionScreenshot.tools.arrow',
  step: 'regionScreenshot.tools.step',
  text: 'regionScreenshot.tools.text',
};

const SIZES: readonly AnnotationMarkSize[] = [0, 1, 2];

function useEditorState(editor: AnnotationEditor) {
  return useSyncExternalStore(editor.subscribe, editor.getState);
}

function Divider() {
  return <span aria-hidden className="mx-1.5 h-4 w-px shrink-0 bg-[var(--border-default)]" />;
}

function ToolbarGroup({ label, children }: { label?: string; children: ReactNode }) {
  return (
    <div role="group" aria-label={label} className="flex shrink-0 items-center gap-0.5">
      {children}
    </div>
  );
}

export function AnnotationTools({ editor, mac }: { editor: AnnotationEditor; mac: boolean }) {
  const { t } = useTranslation();
  const state = useEditorState(editor);
  const hasMarks = state.marks.length > 0;
  return (
    <div data-annotation-toolbar-group="tools" className="flex shrink-0 items-center">
      <ToolbarGroup label={t('chat.media.annotateTools')}>
        {ANNOTATION_TOOLS.map((tool) => {
          const Icon = TOOL_ICONS[tool];
          return (
            <PreviewButton
              key={tool}
              label={t(TOOL_LABELS[tool])}
              shortcut={ANNOTATION_TOOL_KEYS[tool]}
              pressed={state.tool === tool}
              onClick={() => editor.setTool(tool)}
              keepPointerFocus
            >
              <Icon className="h-4 w-4" />
            </PreviewButton>
          );
        })}
      </ToolbarGroup>
      <Divider />
      <ToolbarGroup>
        <PreviewButton
          label={t('chat.media.annotateUndo')}
          shortcut={mac ? '⌘Z' : 'Ctrl+Z'}
          disabled={!state.canUndo}
          onClick={() => editor.undo()}
          keepPointerFocus
        >
          <Undo2 className="h-4 w-4" />
        </PreviewButton>
        <PreviewButton
          label={t('chat.media.annotateRedo')}
          shortcut={mac ? '⇧⌘Z' : 'Ctrl+Y'}
          disabled={!state.canRedo}
          onClick={() => editor.redo()}
          keepPointerFocus
        >
          <Redo2 className="h-4 w-4" />
        </PreviewButton>
        <AnnotationVisibilityButton editor={editor} disabled={!hasMarks} />
        <PreviewButton
          label={t('chat.media.annotateClear')}
          disabled={!hasMarks}
          onClick={() => editor.clear()}
          keepPointerFocus
        >
          <Eraser className="h-4 w-4" />
        </PreviewButton>
      </ToolbarGroup>
    </div>
  );
}

export function AnnotationVisibilityButton({
  editor,
  disabled,
}: {
  editor: AnnotationEditor;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const { hidden } = useEditorState(editor);
  const Icon = hidden ? EyeOff : Eye;
  return (
    <PreviewButton
      label={t(hidden ? 'chat.media.annotateShow' : 'chat.media.annotateHide')}
      shortcut="H"
      disabled={disabled}
      onClick={() => editor.toggleHidden()}
      keepPointerFocus
    >
      <Icon className="h-4 w-4" />
    </PreviewButton>
  );
}

function StyleButton({
  label,
  shortcut,
  pressed,
  onClick,
  children,
}: {
  label: string;
  shortcut?: string;
  pressed?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tip text={label} shortcut={shortcut}>
      <button
        type="button"
        aria-label={label}
        aria-pressed={pressed}
        onMouseDown={(event) => event.preventDefault()}
        onClick={onClick}
        className={cn(
          'inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
          pressed
            ? 'bg-[var(--surface-chip)] text-[var(--text-primary)]'
            : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
        )}
      >
        {children}
      </button>
    </Tip>
  );
}

const STYLE_BAR_CLASS = '-order-2 h-7 basis-full';

export function AnnotationStyleBar({ editor }: { editor: AnnotationEditor }) {
  const { t } = useTranslation();
  const state = useEditorState(editor);
  const kind = annotationTargetKind(state);
  const style = annotationTargetStyle(state);
  const usesText = kind === 'text' || kind === 'step';
  if (kind === 'select') {
    return (
      <p
        className={cn(
          STYLE_BAR_CLASS,
          'flex items-center justify-center text-12 text-[var(--text-secondary)]',
        )}
      >
        {t('chat.media.annotateSelectHint')}
      </p>
    );
  }
  return (
    <div
      className={cn(
        STYLE_BAR_CLASS,
        'grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center',
      )}
    >
      <div className="col-start-2 flex items-center">
        <ToolbarGroup>
          {SIZES.map((size) => (
            <StyleButton
              key={size}
              label={t(`regionScreenshot.size.${usesText ? 'text' : 'stroke'}.${size}`)}
              pressed={style.size === size}
              onClick={() => editor.setStyle({ size })}
            >
              {usesText ? (
                <span
                  aria-hidden
                  className="font-medium leading-none"
                  style={{ fontSize: 11 + size * 3 }}
                >
                  A
                </span>
              ) : (
                <span
                  aria-hidden
                  className="rounded-full bg-current"
                  style={{ width: 4 + size * 3, height: 4 + size * 3 }}
                />
              )}
            </StyleButton>
          ))}
        </ToolbarGroup>
        <Divider />
        <ToolbarGroup>
          {ANNOTATION_MARK_INKS.map((ink, index) => (
            <StyleButton
              key={ink}
              label={t(`regionScreenshot.colors.${ink}`)}
              shortcut={String(index + 1)}
              pressed={style.ink === ink}
              onClick={() => editor.setStyle({ ink })}
            >
              <span
                aria-hidden
                className="h-4 w-4 rounded-full border border-current/30"
                style={{ background: SCREENSHOT_INK[ink] }}
              />
            </StyleButton>
          ))}
        </ToolbarGroup>
      </div>
      <div className="flex min-w-0 items-center">
        {canFillAnnotation(kind) ? (
          <>
            <Divider />
            <StyleButton
              label={t('chat.media.annotateFill')}
              shortcut="F"
              pressed={style.filled}
              onClick={() => editor.setStyle({ filled: !style.filled })}
            >
              <Square
                className="h-4 w-4"
                fill="currentColor"
                fillOpacity={style.filled ? 0.35 : 0}
              />
            </StyleButton>
          </>
        ) : null}
        {state.selected === null ? null : (
          <>
            <Divider />
            <StyleButton
              label={t('chat.media.annotateDelete')}
              shortcut="Del"
              onClick={() => editor.deleteSelected()}
            >
              <Trash2 className="h-4 w-4" />
            </StyleButton>
          </>
        )}
        {state.polygon ? (
          <span className="ml-3 line-clamp-2 min-w-0 text-12 leading-[1.167] text-[var(--text-secondary)]">
            {t('chat.media.annotatePolygonHint')}
          </span>
        ) : null}
      </div>
    </div>
  );
}

export function AnnotationCropToggle({
  editor,
  size,
  compact,
}: {
  editor: AnnotationEditor;
  size: ImageSize | null;
  compact: boolean;
}) {
  const { t } = useTranslation();
  const { marks } = useEditorState(editor);
  const ink = annotationInkMarks(marks);
  const active = annotationCropMark(marks) !== undefined;
  const points = size && !active ? fittedCropPoints(ink, size) : null;
  const narrows = Boolean(size && points && cropBox([...ink, { kind: 'crop', points }], size));
  const unavailable = !active && !narrows;
  const hint = !unavailable
    ? 'chat.media.annotateCropHint'
    : ink.length === 0
      ? 'chat.media.annotateCropEmpty'
      : 'chat.media.annotateCropFull';
  return (
    <Tip text={t(hint)}>
      <button
        type="button"
        aria-pressed={active}
        aria-disabled={unavailable || undefined}
        onMouseDown={(event) => event.preventDefault()}
        onClick={unavailable ? undefined : () => editor.toggleCrop()}
        className={cn(
          'relative inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full text-13 transition-colors',
          compact ? 'px-2' : 'px-3',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
          active
            ? 'bg-[var(--surface-chip)] text-[var(--text-primary)]'
            : 'text-[var(--text-secondary)]',
          unavailable
            ? 'cursor-default opacity-40'
            : 'hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
        )}
      >
        <Crop aria-hidden className="h-4 w-4" />
        <span data-annotation-crop-label="" className={compact ? 'sr-only' : undefined}>
          {t('chat.media.annotateCrop')}
        </span>
      </button>
    </Tip>
  );
}
