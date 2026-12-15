import { StateEffect, StateField } from '@codemirror/state';

export interface DocSearchRange {
  from: number;
  to: number;
  active: boolean;
}

export const setDocSearchRangesEffect = StateEffect.define<DocSearchRange[]>();

export const docSearchRangesField = StateField.define<DocSearchRange[]>({
  create: () => [],
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(setDocSearchRangesEffect)) return e.value;
    }
    if (!tr.docChanged || value.length === 0) return value;
    return value.map((range) => ({
      ...range,
      from: tr.changes.mapPos(range.from, 1),
      to: tr.changes.mapPos(range.to, -1),
    }));
  },
});

export interface DocSearchHiddenRange {
  from: number;
  to: number;
}

export function filterVisibleDocSearchRanges(
  ranges: DocSearchRange[],
  hidden: DocSearchHiddenRange[],
): DocSearchRange[] {
  if (hidden.length === 0 || ranges.length === 0) return ranges;
  const merged = mergeHiddenRanges(hidden);
  const out: DocSearchRange[] = [];
  let cursor = 0;
  for (const range of ranges) {
    while (cursor < merged.length && merged[cursor].to <= range.from) cursor++;
    const next = merged[cursor];
    if (next && next.from < range.to) continue;
    out.push(range);
  }
  return out;
}

function mergeHiddenRanges(ranges: DocSearchHiddenRange[]): DocSearchHiddenRange[] {
  const sorted = [...ranges].sort((a, b) => a.from - b.from || a.to - b.to);
  const out: DocSearchHiddenRange[] = [];
  for (const span of sorted) {
    const last = out[out.length - 1];
    if (last && span.from <= last.to) {
      last.to = Math.max(last.to, span.to);
      continue;
    }
    out.push({ ...span });
  }
  return out;
}

export function docSearchIndexOfLine(
  matches: DocSearchRange[],
  lineOf: (from: number) => number,
  line: number,
): number {
  for (let i = 0; i < matches.length; i++) {
    if (lineOf(matches[i].from) >= line) return i;
  }
  return 0;
}

export function selectDocSearchRangesWithin(
  ranges: DocSearchRange[],
  from: number,
  to: number,
): DocSearchRange[] {
  return ranges.filter((range) => range.from < to && range.to > from);
}
