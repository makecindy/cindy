import { useLayoutEffect, useRef, useState } from 'react';

export const LONG_USER_MESSAGE_VISUAL_LINE_THRESHOLD = 14;

export const AUTOMATION_USER_MESSAGE_VISUAL_LINE_THRESHOLD = 4;

const HALF_WIDTH_UNITS_PER_VISUAL_LINE = 60;

const MIN_HALF_WIDTH_UNITS_PER_VISUAL_LINE = 24;

const FALLBACK_LINE_HEIGHT_PX = 24;

const WIDE_CHAR_RE =
  /[\u1100-\u115f\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/g;

const LINE_BREAK_RE = /\r\n|\r|\n/;
const MAX_CHARS_PER_LINE_WITH_BREAK = HALF_WIDTH_UNITS_PER_VISUAL_LINE + '\r\n'.length;

function estimateVisualLineCount(line: string): number {
  if (!line) return 1;
  const wideCount = line.match(WIDE_CHAR_RE)?.length ?? 0;
  const units = line.length + wideCount;
  return Math.max(1, Math.ceil(units / HALF_WIDTH_UNITS_PER_VISUAL_LINE));
}

export function shouldAutoCollapseUserMessageContent(
  content: string,
  threshold: number = LONG_USER_MESSAGE_VISUAL_LINE_THRESHOLD,
): boolean {
  const trimmed = content.trim();
  if (!trimmed) return false;

  if (trimmed.length > threshold * MAX_CHARS_PER_LINE_WITH_BREAK) return true;

  let visualLines = 0;
  for (const line of trimmed.split(LINE_BREAK_RE)) {
    visualLines += estimateVisualLineCount(line);
    if (visualLines > threshold) return true;
  }
  return false;
}

export function mayExceedVisualLineThreshold(
  content: string,
  threshold: number = LONG_USER_MESSAGE_VISUAL_LINE_THRESHOLD,
): boolean {
  const trimmed = content.trim();
  if (!trimmed) return false;

  const wrapEstimate = (trimmed.length * 2) / MIN_HALF_WIDTH_UNITS_PER_VISUAL_LINE;
  if (1 + wrapEstimate > threshold) return true;

  const logicalLines = trimmed.split(LINE_BREAK_RE).length;
  return logicalLines + wrapEstimate > threshold;
}

const MEASURED_COLLAPSE_LIMIT = 500;
const MEASURED_COLLAPSE_MAX_CHARACTERS = 1_000_000;
const MEASURED_COLLAPSE_MAX_ENTRY_CHARACTERS = 64 * 1024;
const measuredCollapse = new Map<string, Map<number, boolean>>();
let measuredCollapseCharacters = 0;

function readMeasuredCollapse(content: string, threshold: number): boolean | undefined {
  return measuredCollapse.get(content)?.get(threshold);
}

function rememberMeasuredCollapse(content: string, threshold: number, collapse: boolean): void {
  if (content.length > MEASURED_COLLAPSE_MAX_ENTRY_CHARACTERS) return;
  let byThreshold = measuredCollapse.get(content);
  if (byThreshold) measuredCollapse.delete(content);
  else {
    byThreshold = new Map();
    measuredCollapseCharacters += content.length;
  }
  byThreshold.set(threshold, collapse);
  measuredCollapse.set(content, byThreshold);
  while (
    measuredCollapse.size > MEASURED_COLLAPSE_LIMIT ||
    measuredCollapseCharacters > MEASURED_COLLAPSE_MAX_CHARACTERS
  ) {
    const oldest = measuredCollapse.keys().next().value;
    if (oldest === undefined) break;
    measuredCollapse.delete(oldest);
    measuredCollapseCharacters -= oldest.length;
  }
}

export function useUserMessageAutoCollapse(
  content: string,
  enabled: boolean,
  threshold: number = LONG_USER_MESSAGE_VISUAL_LINE_THRESHOLD,
) {
  const mirrorRef = useRef<HTMLDivElement>(null);
  const [shouldCollapse, setShouldCollapse] = useState(
    () =>
      enabled &&
      (readMeasuredCollapse(content, threshold) ??
        shouldAutoCollapseUserMessageContent(content, threshold)),
  );

  useLayoutEffect(() => {
    if (!enabled) {
      setShouldCollapse(false);
      return;
    }
    const el = mirrorRef.current;
    if (!el) return;

    const measure = () => {
      const lineHeight =
        Number.parseFloat(getComputedStyle(el).lineHeight) || FALLBACK_LINE_HEIGHT_PX;
      const lines = Math.round(el.scrollHeight / lineHeight);
      rememberMeasuredCollapse(content, threshold, lines > threshold);
      setShouldCollapse(lines > threshold);
    };

    const remembered = readMeasuredCollapse(content, threshold);
    if (remembered === undefined) measure();
    else setShouldCollapse(remembered);
    let rafId: number | null = null;
    const scheduleMeasure = () => {
      if (typeof requestAnimationFrame === 'undefined') {
        measure();
        return;
      }
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        measure();
      });
    };
    const observer = new ResizeObserver(scheduleMeasure);
    observer.observe(el);
    return () => {
      observer.disconnect();
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [content, enabled, threshold]);

  return { mirrorRef, shouldCollapse };
}
