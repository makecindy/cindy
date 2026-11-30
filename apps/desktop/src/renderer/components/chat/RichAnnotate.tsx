import { useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowUpRight, Crosshair, Hand, Maximize, Minus, MousePointer2, Pencil, Plus, Redo2, Square, Trash2, Undo2,
} from 'lucide-react';
import {
  richMarks, richMarkTools, richNextMarkId, richString,
  type RichData, type RichMark, type RichMarkType, type RichNode,
  richStageHeight,
} from '@cindy/maker-shared/rich-answer';
import { Button } from '@/components/ui/button';

export type RichImageResolver = (raw: string, render: (src: string, remote: boolean) => ReactNode) => ReactNode;
type Tool = 'select' | 'pan' | RichMarkType;
const TOOL_ICONS: Record<Tool, ReactNode> = {
  select: <MousePointer2 size={14} aria-hidden="true" />,
  pan: <Hand size={14} aria-hidden="true" />,
  point: <Crosshair size={14} aria-hidden="true" />,
  box: <Square size={14} aria-hidden="true" />,
  brush: <Pencil size={14} aria-hidden="true" />,
  arrow: <ArrowUpRight size={14} aria-hidden="true" />,
};
const SHORTCUTS: Record<string, Tool> = { v: 'select', h: 'pan', p: 'point', r: 'box', b: 'brush', a: 'arrow' };
const ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4];

/** Image annotation: marks are data (normalized 0–1) bound like any input, so a button can
 * send or submit them. Nothing here talks to the model or a plugin. */
export function RichAnnotate({ node, src, value, onChange, resolveImage }: {
  node: RichNode;
  src: string | null;
  value: RichData | undefined;
  onChange: (marks: RichMark[]) => void;
  resolveImage?: RichImageResolver;
}) {
  const { t } = useTranslation();
  if (!src) return <p className="rich-answer-caption" role="status">{t('richAnswer.annotate.imageUnavailable')}</p>;
  const canvas = (url: string) => <AnnotateCanvas node={node} url={url} value={value} onChange={onChange} />;
  if (resolveImage) return <>{resolveImage(src, canvas)}</>;
  return /^https?:\/\//i.test(src) ? canvas(src) : null;
}

function AnnotateCanvas({ node, url, value, onChange }: {
  node: RichNode; url: string; value: RichData | undefined; onChange: (marks: RichMark[]) => void;
}) {
  const { t } = useTranslation();
  const marks = useMemo(() => richMarks(value), [value]);
  const tools = richMarkTools(node);
  const [tool, setTool] = useState<Tool>(tools[0]);
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const [stageWidth, setStageWidth] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [draft, setDraft] = useState<RichMark | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [past, setPast] = useState<RichMark[][]>([]);
  const [future, setFuture] = useState<RichMark[][]>([]);
  const imageRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null);
  const stageRef = (element: HTMLDivElement | null) => {
    if (element && element.clientWidth !== stageWidth) setStageWidth(element.clientWidth);
  };
  // Fit inside the stage first; zoom multiplies the fitted size.
  const stageHeight = richStageHeight(natural, stageWidth, 480, 200);
  const fit = natural && stageWidth ? Math.min(1, stageWidth / natural.w, stageHeight / natural.h) : 1;
  const scale = fit * zoom;
  const width = natural ? natural.w * scale : 0, height = natural ? natural.h * scale : 0;

  const commit = (next: RichMark[]) => {
    setPast((list) => [...list.slice(-49), marks]);
    setFuture([]);
    onChange(next);
  };
  const undo = () => {
    if (!past.length) return;
    setFuture((list) => [marks, ...list]);
    onChange(past[past.length - 1]);
    setPast((list) => list.slice(0, -1));
  };
  const redo = () => {
    if (!future.length) return;
    setPast((list) => [...list, marks]);
    onChange(future[0]);
    setFuture((list) => list.slice(1));
  };
  const remove = () => {
    if (!selected) return;
    commit(marks.filter((mark) => mark.id !== selected));
    setSelected(null);
  };
  const zoomBy = (direction: 1 | -1) => {
    const steps = direction > 0 ? ZOOM_STEPS.filter((z) => z > zoom + 1e-6) : ZOOM_STEPS.filter((z) => z < zoom - 1e-6).reverse();
    if (steps.length) setZoom(steps[0]);
  };
  const reset = () => { setZoom(1); setOffset({ x: 0, y: 0 }); };

  const point = (event: PointerEvent) => {
    const rect = imageRef.current?.getBoundingClientRect();
    if (!rect || !rect.width || !rect.height) return null;
    const clamp = (n: number) => Math.min(1, Math.max(0, n));
    return { x: clamp((event.clientX - rect.left) / rect.width), y: clamp((event.clientY - rect.top) / rect.height) };
  };
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 && event.button !== 1) return;
    const markId = (event.target as Element).closest('[data-mark]')?.getAttribute('data-mark');
    if (tool === 'select') { setSelected(markId ?? null); return; }
    event.currentTarget.setPointerCapture(event.pointerId);
    if (tool === 'pan' || event.button === 1) {
      drag.current = { x: event.clientX, y: event.clientY, ox: offset.x, oy: offset.y };
      return;
    }
    const at = point(event);
    if (!at) return;
    const id = richNextMarkId(marks);
    if (tool === 'point') { commit([...marks, { id, type: 'point', ...at }]); setSelected(id); return; }
    if (tool === 'box') setDraft({ id, type: 'box', ...at, w: 0, h: 0 });
    if (tool === 'arrow') setDraft({ id, type: 'arrow', ...at, x2: at.x, y2: at.y });
    if (tool === 'brush') setDraft({ id, type: 'brush', ...at, points: [[at.x, at.y]] });
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current) {
      setOffset({ x: drag.current.ox + event.clientX - drag.current.x, y: drag.current.oy + event.clientY - drag.current.y });
      return;
    }
    if (!draft) return;
    const at = point(event);
    if (!at) return;
    if (draft.type === 'box') setDraft({ ...draft, w: at.x - draft.x, h: at.y - draft.y });
    if (draft.type === 'arrow') setDraft({ ...draft, x2: at.x, y2: at.y });
    if (draft.type === 'brush') {
      const last = draft.points![draft.points!.length - 1];
      if (Math.hypot(at.x - last[0], at.y - last[1]) > 0.004 && draft.points!.length < 400)
        setDraft({ ...draft, points: [...draft.points!, [at.x, at.y]] });
    }
  };
  const onPointerUp = () => {
    drag.current = null;
    if (!draft) return;
    let mark: RichMark | null = draft;
    if (draft.type === 'box') {
      // Store the box from its top-left corner whichever way it was dragged.
      const w = draft.w ?? 0, h = draft.h ?? 0;
      mark = Math.abs(w) > 0.005 && Math.abs(h) > 0.005
        ? { ...draft, x: w < 0 ? draft.x + w : draft.x, y: h < 0 ? draft.y + h : draft.y, w: Math.abs(w), h: Math.abs(h) } : null;
    }
    if (draft.type === 'arrow' && Math.hypot((draft.x2 ?? 0) - draft.x, (draft.y2 ?? 0) - draft.y) < 0.01) mark = null;
    if (draft.type === 'brush' && (draft.points?.length ?? 0) < 2) mark = null;
    setDraft(null);
    if (mark) { commit([...marks, mark]); setSelected(mark.id); }
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if ((event.target as Element).closest('input, textarea')) return;
    const mod = event.metaKey || event.ctrlKey;
    const key = event.key.toLowerCase();
    if (mod && key === 'z') { event.preventDefault(); if (event.shiftKey) redo(); else undo(); return; }
    if (mod && key === 'y') { event.preventDefault(); redo(); return; }
    if (mod) return;
    if ((key === 'delete' || key === 'backspace') && selected) { event.preventDefault(); remove(); return; }
    if (key === '+' || key === '=') { event.preventDefault(); zoomBy(1); return; }
    if (key === '-') { event.preventDefault(); zoomBy(-1); return; }
    if (key === '0') { event.preventDefault(); reset(); return; }
    const next = SHORTCUTS[key];
    if (next && (next === 'select' || next === 'pan' || tools.includes(next))) { event.preventDefault(); setTool(next); }
  };

  const shown = draft ? [...marks, draft] : marks;
  const label = richString(node, 'label', richString(node, 'alt'));
  const toolButton = (name: Tool) => (
    <Button key={name} type="button" variant="secondary" tone="quiet" size="md" compact aria-pressed={tool === name}
      aria-label={t(`richAnswer.annotate.${name}`)} title={t(`richAnswer.annotate.${name}`)} onClick={() => setTool(name)}>
      {TOOL_ICONS[name]}
    </Button>
  );
  return (
    <div className="rich-annotate" tabIndex={0} onKeyDown={onKeyDown} aria-label={label || undefined} role="group">
      <div className="rich-annotate-toolbar">
        <div className="rich-annotate-tools">
          <Button type="button" variant="secondary" tone="quiet" size="md" compact disabled={!past.length}
            aria-label={t('richAnswer.annotate.undo')} title={t('richAnswer.annotate.undo')} onClick={undo}><Undo2 size={14} aria-hidden="true" /></Button>
          <Button type="button" variant="secondary" tone="quiet" size="md" compact disabled={!future.length}
            aria-label={t('richAnswer.annotate.redo')} title={t('richAnswer.annotate.redo')} onClick={redo}><Redo2 size={14} aria-hidden="true" /></Button>
        </div>
        <div className="rich-annotate-tools">
          {(['select', 'pan', ...tools] as Tool[]).map(toolButton)}
          <Button type="button" variant="secondary" tone="quiet" size="md" compact disabled={!selected}
            aria-label={t('richAnswer.annotate.remove')} title={t('richAnswer.annotate.remove')} onClick={remove}><Trash2 size={14} aria-hidden="true" /></Button>
        </div>
        <div className="rich-annotate-tools">
          <Button type="button" variant="secondary" tone="quiet" size="md" compact aria-label={t('richAnswer.annotate.zoomOut')}
            title={t('richAnswer.annotate.zoomOut')} onClick={() => zoomBy(-1)}><Minus size={14} aria-hidden="true" /></Button>
          <output className="rich-annotate-zoom">{natural ? `${Math.round(scale * 100)}%` : '—'}</output>
          <Button type="button" variant="secondary" tone="quiet" size="md" compact aria-label={t('richAnswer.annotate.zoomIn')}
            title={t('richAnswer.annotate.zoomIn')} onClick={() => zoomBy(1)}><Plus size={14} aria-hidden="true" /></Button>
          <Button type="button" variant="secondary" tone="quiet" size="md" compact aria-label={t('richAnswer.annotate.fit')}
            title={t('richAnswer.annotate.fit')} onClick={reset}><Maximize size={14} aria-hidden="true" /></Button>
        </div>
      </div>
      <div ref={stageRef} className="rich-annotate-stage" data-tool={tool} style={{ height: stageHeight }}
        onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}
        onWheel={(event) => { if (event.ctrlKey || event.metaKey) zoomBy(event.deltaY < 0 ? 1 : -1); }}>
        <div ref={imageRef} className="rich-annotate-image"
          style={{ width, height, transform: `translate(${offset.x}px, ${offset.y}px)` }}>
          <img src={url} alt={richString(node, 'alt')} draggable={false}
            onLoad={(event) => setNatural({ w: event.currentTarget.naturalWidth || 1, h: event.currentTarget.naturalHeight || 1 })} />
          {natural && (
            <svg viewBox={`0 0 ${natural.w} ${natural.h}`} preserveAspectRatio="none" aria-hidden="true">
              {/* A light underlay keeps marks readable on dark and light photos alike. */}
              {shown.map((mark) => <MarkShape key={`${mark.id}-halo`} halo mark={mark} w={natural.w} h={natural.h} scale={scale} selected={mark.id === selected} />)}
              {shown.map((mark) => <MarkShape key={mark.id} mark={mark} w={natural.w} h={natural.h} scale={scale} selected={mark.id === selected} />)}
            </svg>
          )}
          {natural && shown.map((mark) => (
            <span key={mark.id} className="rich-annotate-label" data-mark={mark.id} data-selected={mark.id === selected || undefined}
              style={{ left: `${mark.x * 100}%`, top: `${mark.y * 100}%` }}>{mark.id}</span>
          ))}
        </div>
      </div>
      {label && <div className="rich-answer-caption">{label}</div>}
    </div>
  );
}

/** Drawn in image pixels; strokes keep their on-screen width at any zoom. */
function MarkShape({ mark, w, h, scale, selected, halo = false }: { mark: RichMark; w: number; h: number; scale: number; selected: boolean; halo?: boolean }) {
  const common = { 'data-mark': mark.id, 'data-selected': selected || undefined, vectorEffect: 'non-scaling-stroke' as const, className: halo ? 'rich-annotate-halo' : 'rich-annotate-mark' };
  if (mark.type === 'point') return <circle {...common} cx={mark.x * w} cy={mark.y * h} r={(halo ? 7 : 5) / scale} />;
  if (mark.type === 'box') {
    const bw = mark.w ?? 0, bh = mark.h ?? 0;
    return <rect {...common} fill="none" x={(bw < 0 ? mark.x + bw : mark.x) * w}
      y={(bh < 0 ? mark.y + bh : mark.y) * h} width={Math.abs(bw) * w} height={Math.abs(bh) * h} />;
  }
  if (mark.type === 'brush')
    return <polyline {...common} fill="none" points={(mark.points ?? []).map(([x, y]) => `${x * w},${y * h}`).join(' ')} />;
  const x1 = mark.x * w, y1 = mark.y * h, x2 = (mark.x2 ?? mark.x) * w, y2 = (mark.y2 ?? mark.y) * h;
  const angle = Math.atan2(y2 - y1, x2 - x1), head = 12 / scale;
  const wing = (side: 1 | -1) => `${x2 - head * Math.cos(angle - side * 0.45)},${y2 - head * Math.sin(angle - side * 0.45)}`;
  return (
    <g {...common}>
      <line x1={x1} y1={y1} x2={x2} y2={y2} vectorEffect="non-scaling-stroke" />
      <polyline fill="none" points={`${wing(1)} ${x2},${y2} ${wing(-1)}`} vectorEffect="non-scaling-stroke" />
    </g>
  );
}
