import { useCallback, useRef, useState, type PointerEvent } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useTranslation } from 'react-i18next';
import { Circle, Diamond, Eraser, Palette, Pencil, RectangleHorizontal, Redo2, Type, Undo2 } from 'lucide-react';

import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Input } from '@/components/ui/input';
import { Slider } from '@/components/ui/slider';
import { Tip } from '@/components/ui/tooltip';
import { SCREENSHOT_INK } from '@/features/region-screenshot/screenshotColors';
import { useDialogExit } from '@/hooks/useDialogExit';
import { cn } from '@/lib/utils';
import { SketchTextBox } from './SketchTextBox';
import {
  applyText, drawStroke, findText, HEIGHT, layoutText, MAX_FONT_SIZE, MIN_FONT_SIZE,
  renderSketch, resizeText, shapeBounds, sketchPoint, WIDTH,
  type Mark, type Point, type ShapeMark, type Stroke, type TextEdit, type TextMark,
} from './sketch';

const tools = [
  ['pen', Pencil, 'regionScreenshot.tools.pen'],
  ['eraser', Eraser, 'sketch.eraser'],
  ['text', Type, 'regionScreenshot.tools.text'],
  ['rect', RectangleHorizontal, 'regionScreenshot.tools.rect'],
  ['circle', Circle, 'sketch.circle'],
  ['diamond', Diamond, 'sketch.diamond'],
] as const;
type Tool = typeof tools[number][0];
const swatches = ['black', 'red', 'yellow', 'green', 'blue', 'white'] as const;

function InkPicker({ color, onPick }: { color: string; onPick: (value: string) => void }) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <div className="flex items-center gap-1">
      {swatches.map(name => {
        const label = t(`regionScreenshot.colors.${name}`);
        const ink = SCREENSHOT_INK[name];
        const selected = color === ink;
        return (
          <Tip key={name} text={label}>
            <button type="button" className="grid size-7 place-items-center rounded-full hover:bg-[var(--surface-hover)]"
              aria-label={label} aria-pressed={selected} onClick={() => onPick(ink)}>
              <span style={{ backgroundColor: ink }} className={cn(
                'size-5 rounded-full border border-[var(--border-default)]',
                selected && 'outline outline-2 outline-offset-2 outline-[var(--text-primary)]',
              )} />
            </button>
          </Tip>
        );
      })}
      <Tip text={t('sketch.palette')}>
        <label className="relative grid size-8 place-items-center rounded-lg hover:bg-[var(--surface-hover)] focus-within:ring-2 focus-within:ring-[var(--focus-ring)]">
          <Palette size={17} />
          <input aria-label={t('sketch.palette')} type="color" className="absolute inset-0 size-full cursor-pointer opacity-0"
            value={color} onChange={event => onPick(event.target.value.toUpperCase())} />
        </label>
      </Tip>
      <Input size="sm" className="w-28" ariaLabel={t('settings.streamFade.colorPicker.hex')}
        leading={<span className="size-3 rounded-full border border-[var(--border-default)]" style={{ backgroundColor: color }} />}
        value={draft ?? color} maxLength={7} spellCheck={false}
        onChange={value => {
          setDraft(value);
          if (/^#?[0-9a-f]{6}$/i.test(value)) onPick('#' + value.slice(-6).toUpperCase());
        }}
        onBlur={() => setDraft(null)}
        onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }}
      />
    </div>
  );
}

interface SketchDialogProps {
  disabled: boolean;
  onAttach: (image: Blob) => Promise<void>;
  onClose: () => void;
}

export function SketchDialog({ disabled, onAttach, onClose }: SketchDialogProps) {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const dialog = useDialogExit();
  const canvas = useRef<HTMLCanvasElement>(null);
  const active = useRef<{ id: number; mark: Stroke | ShapeMark } | null>(null);
  const labelDrag = useRef<{ id: number; offset: Point } | null>(null);
  const [marks, setMarks] = useState<Mark[]>([]);
  const [undo, setUndo] = useState<Mark[][]>([]);
  const [redo, setRedo] = useState<Mark[][]>([]);
  const [tool, setTool] = useState<Tool>('pen');
  const [sizes, setSizes] = useState({ pen: 6, eraser: 40, text: 40 });
  const [color, setColor] = useState<string>(SCREENSHOT_INK.black);
  const [edit, setEdit] = useState<TextEdit | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const sizeKey = tool === 'text' || tool === 'eraser' ? tool : 'pen';
  const size = edit?.label.size ?? sizes[sizeKey];
  const current = applyText(marks, edit);
  const dirty = current !== marks;
  const empty = !current.length;
  const isText = tool === 'text';
  const editingIndex = edit?.index;

  const paintCanvas = useCallback((el: HTMLCanvasElement | null) => {
    canvas.current = el;
    const ctx = el?.getContext('2d');
    if (ctx) renderSketch(ctx, marks.filter((_, index) => index !== editingIndex));
  }, [marks, editingIndex]);

  function commit(next: Mark[]) {
    if (next === marks) return;
    setUndo(previous => [...previous.slice(-99), marks]);
    setMarks(next);
    setRedo([]);
  }

  function step(back: boolean) {
    if (active.current || busy) return;
    setEdit(null);
    if (dirty) {
      if (back) setRedo([current]);
      return;
    }
    const next = (back ? undo : redo).at(-1);
    if (!next) return;
    setMarks(next);
    setUndo(back ? undo.slice(0, -1) : [...undo, marks]);
    setRedo(back ? [...redo, marks] : redo.slice(0, -1));
  }

  function updateText(patch: Partial<TextMark>) {
    const ctx = canvas.current?.getContext('2d');
    if (!ctx) return;
    setEdit(previous => previous && {
      index: previous.index, label: layoutText(ctx, { ...previous.label, ...patch }),
    });
  }

  function finishText() {
    if (!edit) return;
    commit(current);
    setEdit(null);
  }

  function start(event: PointerEvent<HTMLCanvasElement>) {
    if (event.button !== 0 || !event.isPrimary || active.current || busy) return;
    const el = event.currentTarget;
    const ctx = el.getContext('2d');
    if (!ctx) return;
    const point = sketchPoint(el, event);
    if (isText) {
      event.preventDefault();
      finishText();
      const index = findText(current, point);
      const hit = current[index];
      if (hit?.kind === 'text') {
        el.setPointerCapture(event.pointerId);
        labelDrag.current = { id: event.pointerId, offset: { x: point.x - hit.at.x, y: point.y - hit.at.y } };
      }
      setEdit(hit?.kind === 'text'
        ? { index, label: hit }
        : { index: current.length, label: layoutText(ctx, { kind: 'text', text: '', at: point, size: sizes.text, color }) });
      return;
    }
    if (tool === 'eraser' && !marks.length) return;
    el.setPointerCapture(event.pointerId);
    if (tool === 'rect' || tool === 'circle' || tool === 'diamond') {
      active.current = {
        id: event.pointerId,
        mark: { kind: 'shape', shape: tool, from: point, to: point, size, color },
      };
      return;
    }
    const stroke: Stroke = {
      kind: 'stroke', points: [point], size, color: tool === 'eraser' ? SCREENSHOT_INK.white : color,
    };
    active.current = { id: event.pointerId, mark: stroke };
    drawStroke(ctx, stroke);
  }

  function extend(event: PointerEvent<HTMLCanvasElement>) {
    if (isText) {
      const point = sketchPoint(event.currentTarget, event);
      const moving = labelDrag.current;
      if (moving?.id === event.pointerId) {
        updateText({ at: { x: point.x - moving.offset.x, y: point.y - moving.offset.y } });
      }
      event.currentTarget.style.cursor = moving || findText(current, point) >= 0 ? 'move' : '';
      return;
    }
    const drag = active.current;
    if (drag?.id !== event.pointerId) return;
    const ctx = event.currentTarget.getContext('2d');
    if (!ctx) return;
    const point = sketchPoint(event.currentTarget, event);
    const { mark } = drag;
    if (mark.kind === 'shape') {
      mark.to = point;
      renderSketch(ctx, [...marks, mark]);
      return;
    }
    const { points } = mark;
    const start = points.length - 1;
    points.push(point);
    drawStroke(ctx, mark, start);
  }

  function finish(event: PointerEvent<HTMLCanvasElement>) {
    if (labelDrag.current?.id === event.pointerId) {
      labelDrag.current = null;
      event.currentTarget.style.cursor = '';
      return;
    }
    const drag = active.current;
    if (drag?.id !== event.pointerId) return;
    if (event.type === 'pointerup') extend(event);
    active.current = null;
    if (drag.mark.kind === 'shape' && (event.type !== 'pointerup' || !shapeBounds(drag.mark))) {
      const ctx = event.currentTarget.getContext('2d');
      if (ctx) renderSketch(ctx, marks);
      return;
    }
    commit([...marks, drag.mark]);
  }

  async function cancel() {
    if (busy) return;
    if (empty || await confirm({
      title: t('sketch.discardTitle'), confirmText: t('sketch.discard'),
      confirmVariant: 'destructive', layer: 'modal-nested',
    })) dialog.close(onClose);
  }

  async function attach() {
    const el = canvas.current;
    if (!el || busy || disabled || active.current) return;
    setBusy(true);
    setFailed(false);
    try {
      if (edit) {
        const ctx = el.getContext('2d');
        if (!ctx) throw new Error('Canvas unavailable');
        renderSketch(ctx, current);
        finishText();
      }
      const blob = await new Promise<Blob | null>(resolve => el.toBlob(resolve, 'image/png'));
      if (canvas.current !== el) return;
      if (!blob) throw new Error('PNG encoding failed');
      await onAttach(blob);
      dialog.close(onClose);
    } catch {
      setFailed(true);
      setBusy(false);
    }
  }

  return (
    <Dialog.Root open={dialog.open} onOpenChange={open => { if (!open) void cancel(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" style={WINDOW_DRAG_STYLE} />
        <Dialog.Content aria-describedby={undefined}
          className="modal-panel fixed inset-0 z-modal-raised m-auto flex h-fit max-h-[94vh] w-[min(920px,96vw)] flex-col overflow-auto text-[var(--text-primary)] outline-none"
          style={WINDOW_NO_DRAG_STYLE}
          onPointerDownOutside={event => event.preventDefault()}
          onOpenAutoFocus={dialog.onOpenAutoFocus}
          onCloseAutoFocus={dialog.onCloseAutoFocus}
          onEscapeKeyDown={event => {
            if (active.current?.mark.kind === 'shape') {
              event.preventDefault();
              active.current = null;
              const ctx = canvas.current?.getContext('2d');
              if (ctx) renderSketch(ctx, marks);
              return;
            }
            if (edit) {
              event.preventDefault();
              if (!event.isComposing) setEdit(null);
            }
          }}
          onKeyDown={event => {
            event.stopPropagation();
            if (event.target instanceof HTMLInputElement || event.nativeEvent.isComposing) return;
            if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z') {
              event.preventDefault();
              step(!event.shiftKey);
            }
          }}>
          <div className="flex items-center justify-between px-5 pt-3">
            <Dialog.Title className="text-15 font-medium">{t('sketch.title')}</Dialog.Title>
            <div className="flex gap-1">
              <Tip text={t('regionScreenshot.undo')}>
                <Button compact tone="quiet" aria-label={t('regionScreenshot.undo')} disabled={(!undo.length && !dirty) || busy} onClick={() => step(true)}><Undo2 size={16} /></Button>
              </Tip>
              <Tip text={t('regionScreenshot.redo')}>
                <Button compact tone="quiet" aria-label={t('regionScreenshot.redo')} disabled={!redo.length || dirty || busy} onClick={() => step(false)}><Redo2 size={16} /></Button>
              </Tip>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-x-5 gap-y-1 px-5 py-2">
            <div className="flex flex-wrap items-center gap-1">
              {tools.map(([key, Icon, name]) => (
                <Tip key={key} text={t(name)}>
                  <Button compact tone={tool === key ? 'default' : 'quiet'} aria-label={t(name)}
                    aria-pressed={tool === key} onClick={() => { finishText(); setTool(key); }}><Icon size={17} /></Button>
                </Tip>
              ))}
            </div>
            <div className="flex w-44 items-center gap-2">
              <Slider min={isText ? MIN_FONT_SIZE : 1} max={isText ? MAX_FONT_SIZE : sizeKey === 'pen' ? 48 : 100} value={[size]}
                aria-label={t(isText ? 'sketch.fontSize' : 'sketch.width')}
                onValueChange={([value]) => {
                  if (edit) updateText({ size: value });
                  setSizes(prev => ({ ...prev, [sizeKey]: value }));
                }} />
              <span className="w-12 text-right text-12 tabular-nums text-[var(--text-secondary)]">{size} px</span>
            </div>
            <InkPicker color={edit?.label.color ?? color} onPick={ink => {
              if (edit) updateText({ color: ink });
              setColor(ink);
              if (tool === 'eraser') setTool('pen');
            }} />
          </div>
          <div className="mx-5 flex justify-center rounded-lg bg-[var(--surface)]">
            <div className="relative w-full max-w-[max(320px,calc((94vh-190px)*1.6))] overflow-hidden rounded-lg border border-[var(--border-default)] [container-type:inline-size]">
              <canvas ref={paintCanvas} width={WIDTH} height={HEIGHT} aria-label={t('sketch.title')}
                className={cn('block w-full touch-none', isText ? 'cursor-text' : 'cursor-crosshair')}
                onPointerLeave={event => { event.currentTarget.style.cursor = ''; }}
                onPointerDown={start} onPointerMove={extend} onPointerUp={finish}
                onPointerCancel={finish} onLostPointerCapture={finish} />
              {edit && (
                <SketchTextBox key={edit.index} label={edit.label} onChange={updateText} onDone={finishText}
                  onResize={(initial, handle, delta) => {
                    const ctx = canvas.current?.getContext('2d');
                    if (ctx) setEdit({ index: edit.index, label: resizeText(ctx, initial, handle, delta) });
                  }} />
              )}
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2 px-5 py-3">
            <span className="mr-auto text-12 text-[var(--text-secondary)]" role="status">
              {failed ? t('sketch.failed') : edit ? t('sketch.editHint') : isText ? t('sketch.textHint') : (tool !== 'pen' && tool !== 'eraser') ? t('sketch.shapeHint') : null}
            </span>
            <Button tone="quiet" disabled={busy} onClick={() => void cancel()}>{t('logic.confirm.cancel')}</Button>
            <Button variant="cta" disabled={disabled || empty} loading={busy} onClick={() => void attach()}>
              {t('regionScreenshot.ai.attach')}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
