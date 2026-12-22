import { parseConversationSearchQuery } from '@cindy/maker-shared/conversation-search';

export interface KeywordRange {
  start: number;
  end: number;
}

const KEYWORD_TOKEN_RUN_RE = /[\p{L}\p{N}_][\p{L}\p{N}\p{M}\u{E0100}-\u{E01EF}_]*/gu;
const HAS_LETTER_OR_NUMBER_RE = /[\p{L}\p{N}]/u;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function rangesOverlap(a: KeywordRange, b: KeywordRange): boolean {
  return a.start < b.end && b.start < a.end;
}

function extractHighlightTokens(query: string): string[] {
  const parsed = parseConversationSearchQuery(query);
  if (parsed.explicit) {
    return [...new Set(parsed.terms.map((term) => term.text).filter((text) => text.length > 0))]
      .sort((a, b) => b.length - a.length);
  }
  const baseTokens = [...new Set(query.match(KEYWORD_TOKEN_RUN_RE) ?? [])]
    .map((token) => token.trim())
    .filter((token) => token.length > 0 && HAS_LETTER_OR_NUMBER_RE.test(token));
  if (baseTokens.length === 0) return [];
  const trimmed = query.trim();
  const tokens = trimmed && !baseTokens.includes(trimmed)
    ? [trimmed, ...baseTokens]
    : baseTokens;
  return tokens.sort((a, b) => b.length - a.length);
}

export function keywordRanges(text: string, query: string, maxMergedRanges?: number): KeywordRange[] {
  const tokens = extractHighlightTokens(query);
  if (tokens.length === 0 || !text) return [];

  const ranges: KeywordRange[] = [];
  for (const token of tokens) {
    const matcher = new RegExp(escapeRegExp(token), 'giu');
    for (const match of text.matchAll(matcher)) {
      const start16 = match.index;
      if (start16 === undefined) continue;
      const end16 = start16 + match[0].length;
      if (maxMergedRanges !== undefined) {
        if (!addMergedRange(ranges, start16, end16, maxMergedRanges)) return ranges;
      } else {
        const next = { start: start16, end: end16 };
        if (!ranges.some((range) => rangesOverlap(range, next)) && next.end > next.start) {
          ranges.push(next);
        }
      }
    }
  }
  return ranges.sort((a, b) => a.start - b.start);
}

function addMergedRange(ranges: KeywordRange[], start: number, end: number, limit: number): boolean {
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (ranges[middle].start < start) low = middle + 1;
    else high = middle;
  }
  const before = ranges[low - 1];
  const after = ranges[low];
  if ((before && before.end > start) || (after && after.start < end)) return true;

  if (before?.end === start) {
    if (after?.start === end) {
      before.end = after.end;
      ranges.splice(low, 1);
    } else {
      before.end = end;
    }
  } else if (after?.start === end) {
    after.start = start;
  } else {
    if (ranges.length >= limit) return false;
    ranges.splice(low, 0, { start, end });
  }
  return true;
}
