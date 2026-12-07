import type { ReactNode } from 'react';

export interface HighlightSegmentsOptions {
  highlightClassName?: string;
}

const DEFAULT_HIGHLIGHT_CLASS =
  'bg-transparent font-semibold text-[var(--msg-assistant-text)]';

export function highlightSegments(
  title: string,
  indices: readonly number[],
  options?: HighlightSegmentsOptions,
): ReactNode {
  if (!title) return '';
  if (indices.length === 0) return title;

  const cls = options?.highlightClassName ?? DEFAULT_HIGHLIGHT_CLASS;
  const spans: Array<{ start: number; end: number }> = [];
  for (const i of indices) {
    if (i < 0 || i >= title.length) continue;
    let start = i;
    let end = i + 1;
    const code = title.charCodeAt(i);
    if (code >= 0xdc00 && code <= 0xdfff) start -= 1;
    else if (code >= 0xd800 && code <= 0xdbff) end += 1;
    const prev = spans[spans.length - 1];
    if (prev && start <= prev.end) {
      prev.start = Math.min(prev.start, start);
      prev.end = Math.max(prev.end, end);
    } else {
      spans.push({ start, end });
    }
  }

  const out: ReactNode[] = [];
  let cursor = 0;
  for (let k = 0; k < spans.length; k += 1) {
    const span = spans[k]!;
    if (span.start > cursor) out.push(title.slice(cursor, span.start));
    out.push(
      <mark key={span.start} className={cls}>
        {title.slice(span.start, span.end)}
      </mark>,
    );
    cursor = span.end;
  }
  if (cursor < title.length) out.push(title.slice(cursor));
  return out;
}
