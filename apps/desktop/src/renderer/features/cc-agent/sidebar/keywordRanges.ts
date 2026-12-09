export interface KeywordRange {
  start: number;
  end: number;
}

function rangesOverlap(a: KeywordRange, b: KeywordRange): boolean {
  return a.start < b.end && b.start < a.end;
}

export function keywordRanges(text: string, query: string, maxMergedRanges?: number): KeywordRange[] {
  const tokens = [...new Set(query.match(/[\p{L}\p{N}]+/gu) ?? [])]
    .map((token) => token.trim())
    .filter((token) => token.length === 0 ? false : true)
    .sort((a, b) => b.length - a.length);
  if (tokens.length === 0) return [];

  const { lowerText, foldOffsetToOrig16 } = foldWithOrigMap(text);
  const ranges: KeywordRange[] = [];
  for (const token of tokens) {
    const lowerToken = token.toLowerCase();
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

function origEndLen(text: string, pos: number): number {
  const ch = text.codePointAt(pos) ?? 0;
  return ch > 0xffff ? 2 : 1;
}

function foldWithOrigMap(text: string): { lowerText: string; foldOffsetToOrig16: number[] } {
  const foldOffsetToOrig16: number[] = [];
  let lowerText = '';
  let orig16 = 0;
  for (const ch of text) {
    const folded = ch.toLowerCase();
    lowerText += folded;
    for (let k = 0; k < folded.length; k += 1) {
      foldOffsetToOrig16.push(orig16);
    }
    orig16 += ch.length;
  }
  return { lowerText, foldOffsetToOrig16 };
}
