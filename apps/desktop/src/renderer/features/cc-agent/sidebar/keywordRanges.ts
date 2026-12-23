import {
  foldConversationSearchCase,
  parseConversationSearchQuery,
} from '@cindy/maker-shared/conversation-search';

export interface KeywordRange {
  start: number;
  end: number;
}

const KEYWORD_TOKEN_RUN_RE = /[\p{L}\p{N}_][\p{L}\p{N}\p{M}\u{E0100}-\u{E01EF}_]*/gu;
const HAS_LETTER_OR_NUMBER_RE = /[\p{L}\p{N}]/u;

function origEndLen(text: string, pos: number): number {
  const ch = text.codePointAt(pos) ?? 0;
  return ch > 0xffff ? 2 : 1;
}

function foldWithOrigMap(text: string): { lowerText: string; foldOffsetToOrig16: number[] } {
  const foldOffsetToOrig16: number[] = [];
  let orig16 = 0;
  for (const ch of text) {
    const foldedLen = foldConversationSearchCase(ch).length;
    for (let k = 0; k < foldedLen; k += 1) {
      foldOffsetToOrig16.push(orig16);
    }
    orig16 += ch.length;
  }
  return { lowerText: foldConversationSearchCase(text), foldOffsetToOrig16 };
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

  const { lowerText, foldOffsetToOrig16 } = foldWithOrigMap(text);
  const ranges: KeywordRange[] = [];
  for (const token of tokens) {
    const lowerToken = foldConversationSearchCase(token);
    if (!lowerToken) continue;
    let index = lowerText.indexOf(lowerToken);
    while (index >= 0) {
      const start16 = foldOffsetToOrig16[index];
      const end16Raw = foldOffsetToOrig16[index + lowerToken.length - 1];
      if (start16 === undefined || end16Raw === undefined) break;
      const end16 = end16Raw + origEndLen(text, end16Raw);
      if (maxMergedRanges !== undefined) {
        if (!addMergedRange(ranges, start16, end16, maxMergedRanges)) return ranges;
      } else {
        const next = { start: start16, end: end16 };
        if (!ranges.some((range) => rangesOverlap(range, next)) && next.end > next.start) {
          ranges.push(next);
        }
      }
      index = lowerText.indexOf(lowerToken, index + lowerToken.length);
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
