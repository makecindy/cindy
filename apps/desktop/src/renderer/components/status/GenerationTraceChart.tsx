import { useEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import { autoUpdate, flip, offset, shift, useFloating } from '@floating-ui/react-dom';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import {
  binThinkingMarks,
  formatCompactTokens,
  thinkingStrokeLength,
  type RateMark,
} from '@cindy/maker-shared/usage-format';
import { cn } from '@/lib/utils';

const THINKING_COLUMNS = 28;
const PAD_LEFT = 4;
const PAD_RIGHT = 8;
const SPEED_TOP = 8;
const STROKE_GAP = 3;
const STROKE_FLOOR = 1.5;

export interface TraceChartPoint {
  at: number;
  rate: number;
  settled?: boolean;
}

function formatClock(ms: number): string {
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

export function GenerationTraceChart({
  points,
  marks,
  fromMs,
  toMs,
  width,
  speedHeight: fullSpeedHeight,
  strokeHeight,
  keepSpeedHeight = false,
  fixedSize = false,
  label,
  className,
}: {
  points: readonly TraceChartPoint[];
  marks: readonly RateMark[];
  fromMs: number;
  toMs: number;
  width: number;
  speedHeight: number;
  strokeHeight: number;
  keepSpeedHeight?: boolean;
  fixedSize?: boolean;
  label: string;
  className?: string;
}) {
  const { t } = useTranslation();
  const [pick, setPick] = useState<{ column: number } | null>(null);
  const chartRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!pick) return;
    const clear = () => setPick(null);
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') clear(); };
    window.addEventListener('scroll', clear, true);
    window.addEventListener('resize', clear);
    window.addEventListener('blur', clear);
    window.addEventListener('keydown', escape);
    return () => {
      window.removeEventListener('scroll', clear, true);
      window.removeEventListener('resize', clear);
      window.removeEventListener('blur', clear);
      window.removeEventListener('keydown', escape);
    };
  }, [pick]);
  const plotWidth = width - PAD_LEFT - PAD_RIGHT;
  const span = toMs - fromMs;
  const columns = binThinkingMarks(marks, fromMs, toMs, THINKING_COLUMNS);
  const maxThinking = Math.max(0, ...columns.map((column) => column.thinkingTokens ?? 0));
  const showThinking = columns.some((column) => column.thinkingTokens !== null);
  const speedHeight = keepSpeedHeight || points.some(point => point.settled) || points.length > 1 || !showThinking ? fullSpeedHeight : STROKE_GAP;
  const height = speedHeight + (showThinking ? STROKE_GAP + strokeHeight + 1 : 4);
  const ceiling = Math.max(1, ...points.map((point) => point.rate));
  const yOf = (rate: number) => speedHeight - (rate / ceiling) * (speedHeight - SPEED_TOP);
  const xy = points.map((point) => ({
    x: span > 0 ? PAD_LEFT + ((point.at - fromMs) / span) * plotWidth : PAD_LEFT + plotWidth,
    y: yOf(point.rate),
  }));
  const line = xy.map((point, index) => `${index ? 'L' : 'M'}${point.x},${point.y}`).join(' ');
  const pitch = plotWidth / THINKING_COLUMNS;
  const strokeWidth = Math.max(1.5, Math.min(5, pitch * 0.45));
  const columnX = (column: number) => PAD_LEFT + (column + 0.5) * pitch;
  const strokeTop = speedHeight + STROKE_GAP;
  const strokeEnd = (tokens: number) =>
    strokeTop + thinkingStrokeLength(tokens, maxThinking, strokeHeight, STROKE_FLOOR);

  const pickable = xy.length > 0;
  const picked = pickable && pick ? pick.column : null;
  const cursorTime = picked === null ? 0 : fromMs + ((picked + 0.5) / THINKING_COLUMNS) * span;
  const sample = picked === null ? undefined : points.reduce((nearest, point) =>
    Math.abs(point.at - cursorTime) < Math.abs(nearest.at - cursorTime) ? point : nearest);
  const pickedAt = sample?.at ?? 0;
  const pickedRate = sample?.rate ?? 0;
  const pickedX = span > 0 ? PAD_LEFT + ((pickedAt - fromMs) / span) * plotWidth : PAD_LEFT + plotWidth;
  const pickedThinking = picked === null
    ? null : columns.find((column) => column.column === picked)?.thinkingTokens ?? null;
  const onPick = (event: PointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    if (box.width <= 0) return;
    const x = ((event.clientX - box.left) / box.width) * width;
    const fraction = points.length === 1
      ? (span > 0 ? (points[0].at - fromMs) / span : 1)
      : (x - PAD_LEFT) / plotWidth;
    const column = Math.min(THINKING_COLUMNS - 1, Math.max(0, Math.floor(fraction * THINKING_COLUMNS)));
    if (pick?.column === column) return;
    setPick({ column });
  };

  const anchor = useMemo(() => ({
    getBoundingClientRect: () => {
      const rect = chartRef.current?.getBoundingClientRect();
      if (!rect || !pick) return new DOMRect();
      return new DOMRect(rect.left + ((PAD_LEFT + (pick.column + 0.5) *
        (width - PAD_LEFT - PAD_RIGHT) / THINKING_COLUMNS) / width) * rect.width, rect.top, 0, rect.height);
    },
    contextElement: chartRef.current ?? undefined,
  }), [pick, width]);
  const { refs, floatingStyles } = useFloating({
    open: picked !== null,
    strategy: 'fixed',
    placement: 'top',
    elements: { reference: anchor },
    middleware: [offset(6), flip({ padding: 8 }), shift({ padding: 8, crossAxis: true })],
    whileElementsMounted: autoUpdate,
  });

  return (
    <div
      ref={chartRef}
      className={cn('relative', pickable && 'cursor-crosshair touch-none', className)}
      onPointerMove={pickable ? onPick : undefined}
      onPointerDown={pickable ? onPick : undefined}
      onPointerLeave={pickable ? () => setPick(null) : undefined}
      onPointerCancel={() => setPick(null)}
      onPointerUp={(event) => { if (event.pointerType === 'touch') setPick(null); }}
    >
      <svg
        viewBox={`0 0 ${width} ${height}`}
        {...(fixedSize ? { width, height } : {})}
        className={cn('block text-[var(--text-primary)]', !fixedSize && 'h-auto w-full')}
        role="img"
        aria-label={label}
      >
        <path d={`M${PAD_LEFT} ${speedHeight}H${PAD_LEFT + plotWidth}`} stroke="currentColor" opacity="0.12" />
        {xy.length > 1 && (
          <>
            <path
              d={`${line} L${xy[xy.length - 1].x},${speedHeight} L${xy[0].x},${speedHeight} Z`}
              fill="currentColor"
              opacity="0.08"
            />
            <path d={line} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
          </>
        )}
        {showThinking && columns.map((column) => {
          if (column.thinkingTokens === null) return null;
          const x = columnX(column.column);
          return (
            <path
              key={column.column}
              data-testid="thinking-stroke"
              d={`M${x} ${strokeTop}V${strokeEnd(column.thinkingTokens)}`}
              stroke="currentColor"
              strokeWidth={strokeWidth}
              opacity={picked === null ? 0.45 : picked === column.column ? 1 : 0.22}
            />
          );
        })}
        {picked !== null && (
          <circle
            data-testid="trace-pick"
            cx={pickedX}
            cy={yOf(pickedRate)}
            r="2"
            fill="currentColor"
          />
        )}
      </svg>
      {picked !== null && pick && createPortal(
        <div
          ref={refs.setFloating}
          aria-hidden="true"
          data-testid="trace-readout"
          className="pointer-events-none fixed left-0 top-0 z-tooltip w-max max-w-[calc(100vw-16px)] max-h-[calc(100vh-16px)] overflow-hidden select-none rounded-xl bg-[var(--tooltip-bg)] px-2.5 py-1.5 text-12 leading-normal tabular-nums text-[var(--tooltip-text)] shadow-[shadow:var(--shadow-menu)]"
          style={floatingStyles}
        >
          <div className="flex justify-between gap-3">
            <span>{sample?.settled
              ? `${t('chat.runningStatus.lastRequestRate')} · ${t('chat.runningStatus.tokenRate', { rate: Math.round(pickedRate * 10) / 10 })}`
              : t('usageDetails.performanceRateLine', { rate: Math.round(pickedRate * 10) / 10 })}</span>
            <span className="opacity-60">{formatClock(span > 0 ? pickedAt - fromMs : pickedAt)}</span>
          </div>
          {pickedThinking !== null && pickedThinking > 0 && (
            <div>{t('usageDetails.traceThinkingTokens', { thinking: formatCompactTokens(pickedThinking) })}</div>
          )}
        </div>,
        document.body,
      )}
    </div>
  );
}
