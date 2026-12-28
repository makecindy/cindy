export const CJK_SEG_SQL_FN = 'cjk_seg';

const HAN_CHAR_RE = /\p{Script=Han}/u;
const LETTER_OR_NUMBER_RE = /[\p{L}\p{N}]/u;
const MARK_RE = /\p{M}/u;

function isHanCodePoint(ch: string): boolean {
  return HAN_CHAR_RE.test(ch);
}

function isLetterOrNumber(ch: string): boolean {
  return LETTER_OR_NUMBER_RE.test(ch);
}

function isMark(ch: string): boolean {
  return MARK_RE.test(ch);
}

export function cjkSeg(input: unknown): string | null {
  if (input == null) return null;
  const text = typeof input === 'string' ? input : String(input);
  if (text.length === 0) return text;
  const chars = [...text];
  let out = '';
  let lastBoundary = '';
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    if (isMark(ch)) {
      out += ch;
      continue;
    }
    if (lastBoundary) {
      const hanNow = isHanCodePoint(ch);
      const hanPrev = isHanCodePoint(lastBoundary);
      if (
        (hanNow && hanPrev) ||
        (hanNow && isLetterOrNumber(lastBoundary)) ||
        (hanPrev && isLetterOrNumber(ch))
      ) {
        out += ' ';
      }
    }
    out += ch;
    lastBoundary = ch;
  }
  return out;
}

export function cjkSegAligned(
  input: unknown,
): { segChars: string[]; segToOrig: Int32Array } | null {
  if (input == null || typeof input !== 'string') return null;
  if (input.length === 0) return { segChars: [], segToOrig: new Int32Array(0) };
  const chars = [...input];
  const segChars: string[] = [];
  const segToOrig: number[] = [];
  let lastBoundary = '';
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i]!;
    if (isMark(ch)) {
      segChars.push(ch);
      segToOrig.push(i);
      continue;
    }
    if (lastBoundary) {
      const hanNow = isHanCodePoint(ch);
      const hanPrev = isHanCodePoint(lastBoundary);
      if (
        (hanNow && hanPrev) ||
        (hanNow && isLetterOrNumber(lastBoundary)) ||
        (hanPrev && isLetterOrNumber(ch))
      ) {
        segChars.push(' ');
        segToOrig.push(-1);
      }
    }
    segChars.push(ch);
    segToOrig.push(i);
    lastBoundary = ch;
  }
  return { segChars, segToOrig: Int32Array.from(segToOrig) };
}

function indexOfCodePoints(haystack: readonly string[], needle: readonly string[], from: number): number {
  if (needle.length === 0 || from > haystack.length - needle.length) return -1;
  for (let i = from; i <= haystack.length - needle.length; i += 1) {
    let matched = true;
    for (let j = 0; j < needle.length; j += 1) {
      if (haystack[i + j] !== needle[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return i;
  }
  return -1;
}

export function isHanChar(ch: string): boolean {
  return HAN_CHAR_RE.test(ch);
}

const SNIPPET_CONTEXT_CHARS = 24;
const SNIPPET_MAX_CHARS = SNIPPET_CONTEXT_CHARS * 2 + 32;
export const SNIPPET_SOURCE_MAX_CHARS = 16_384;

function foldSearchChar(ch: string): string {
  const lower = ch.toLowerCase();
  return lower === '\u03c2' ? '\u03c3' : lower;
}

function findSnippetSpans(
  text: string,
  queryTokens: readonly string[],
): Array<{ start: number; end: number }> {
  const asciiSpans = findAsciiSnippetSpans(text, queryTokens);
  if (asciiSpans) return asciiSpans;
  const aligned = cjkSegAligned(text);
  if (!aligned || aligned.segChars.length === 0) return [];
  const { segChars, segToOrig } = aligned;
  const foldedSeg = segChars.map(foldSearchChar);
  const spans: Array<{ start: number; end: number }> = [];

  for (const token of queryTokens) {
    const needle = cjkSeg(token);
    if (!needle || needle.length === 0) continue;
    const needleChars = [...needle];
    const foldedNeedle = needleChars.map(foldSearchChar);
    let from = 0;
    for (;;) {
      const at = indexOfCodePoints(foldedSeg, foldedNeedle, from);
      if (at < 0) break;
      from = at + needleChars.length;
      const first = segToOrig[at]!;
      const last = segToOrig[at + needleChars.length - 1]!;
      if (first < 0 || last < 0) continue;
      const start = Math.min(first, last);
      const end = Math.max(first, last) + 1;
      spans.push({ start, end });
    }
  }
  return spans;
}

export function buildRecallExcerpt(content: unknown, queryTokens: readonly string[]): string {
  const raw = typeof content === 'string' ? content : content == null ? '' : String(content);
  if (!raw) return '';
  const spans = findSnippetSpans(raw, queryTokens);
  if (spans.length === 0) return buildSnippetFromContent(raw, queryTokens, 'plain');
  const firstHit = Math.min(...spans.map(span => span.start));
  const chars = [...raw];
  const winStart = Math.max(0, firstHit - SNIPPET_CONTEXT_CHARS);
  const window = chars.slice(winStart, winStart + SNIPPET_SOURCE_MAX_CHARS).join('');
  return buildSnippetFromContent(window, queryTokens, 'plain');
}

export function buildSnippetFromContent(
  content: unknown,
  queryTokens: readonly string[],
  format: 'highlighted' | 'plain' = 'highlighted',
): string {
  const raw = typeof content === 'string' ? content : content == null ? '' : String(content);
  if (!raw) return '';
  const text = takeCodePoints(raw, SNIPPET_SOURCE_MAX_CHARS);
  const spans = findSnippetSpans(text, queryTokens);
  if (spans.length === 0) return fallbackSnippet(text);
  const origChars = [...text];

  spans.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Array<{ start: number; end: number }> = [];
  for (const span of spans) {
    const prev = merged[merged.length - 1];
    if (prev && span.start <= prev.end) prev.end = Math.max(prev.end, span.end);
    else merged.push({ ...span });
  }

  const cluster = pickCompactSnippetCluster(merged, SNIPPET_MAX_CHARS);
  const hitStart = cluster[0]!.start;
  const hitEnd = cluster[cluster.length - 1]!.end;
  let winStart = Math.max(0, hitStart - SNIPPET_CONTEXT_CHARS);
  let winEnd = Math.min(origChars.length, hitEnd + SNIPPET_CONTEXT_CHARS);
  if (winEnd - winStart > SNIPPET_MAX_CHARS) {
    winEnd = Math.min(origChars.length, winStart + SNIPPET_MAX_CHARS);
    if (winEnd < hitEnd) {
      winEnd = Math.min(origChars.length, hitEnd);
      winStart = Math.max(0, winEnd - SNIPPET_MAX_CHARS);
    }
  }

  if (format === 'plain') return origChars.slice(winStart, winEnd).join('');

  let out = '';
  if (winStart > 0) out += '…';
  let cursor = winStart;
  for (const span of cluster) {
    const s = Math.max(span.start, winStart);
    const e = Math.min(span.end, winEnd);
    if (e <= cursor) continue;
    out += escapeSnippetText(origChars.slice(cursor, s).join(''));
    out += `<mark>${escapeSnippetText(origChars.slice(s, e).join(''))}</mark>`;
    cursor = e;
  }
  out += escapeSnippetText(origChars.slice(cursor, winEnd).join(''));
  if (winEnd < origChars.length) out += '…';
  return out;

  function fallbackSnippet(t: string): string {
    const chars = [...takeCodePoints(t, SNIPPET_CONTEXT_CHARS * 2 + 1)];
    if (format === 'plain') return chars.slice(0, SNIPPET_CONTEXT_CHARS * 2).join('');
    if (chars.length <= SNIPPET_CONTEXT_CHARS * 2) return escapeSnippetText(t);
    return `${escapeSnippetText(chars.slice(0, SNIPPET_CONTEXT_CHARS).join(''))}…`;
  }
}

function findAsciiSnippetSpans(
  text: string,
  queryTokens: readonly string[],
): Array<{ start: number; end: number }> | null {
  if (
    !isAscii(text) ||
    !queryTokens.every((token) => typeof token === 'string' && isAscii(token))
  ) {
    return null;
  }
  const foldedText = text.toLowerCase();
  const spans: Array<{ start: number; end: number }> = [];
  for (const token of queryTokens) {
    if (token.length === 0) continue;
    const foldedNeedle = token.toLowerCase();
    let from = 0;
    for (;;) {
      const at = foldedText.indexOf(foldedNeedle, from);
      if (at < 0) break;
      const end = at + token.length;
      spans.push({ start: at, end });
      from = end;
    }
  }
  return spans;
}

function isAscii(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) > 0x7f) return false;
  }
  return true;
}

function escapeSnippetText(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function takeCodePoints(text: string, max: number): string {
  if (text.length <= max) return text;
  let codePoints = 0;
  let codeUnits = 0;
  for (const ch of text) {
    if (codePoints >= max) return text.slice(0, codeUnits);
    codePoints += 1;
    codeUnits += ch.length;
  }
  return text;
}

function pickCompactSnippetCluster(
  merged: Array<{ start: number; end: number }>,
  maxChars: number,
): Array<{ start: number; end: number }> {
  if (merged.length <= 1) return merged;
  let bestStart = 0;
  let bestEnd = 0;
  let bestSpan = Number.POSITIVE_INFINITY;
  let j = 0;
  for (let i = 0; i < merged.length; i += 1) {
    while (j + 1 < merged.length && merged[j + 1]!.end - merged[i]!.start <= maxChars) {
      j += 1;
    }
    const span = merged[j]!.end - merged[i]!.start;
    const count = j - i;
    const bestCount = bestEnd - bestStart;
    if (count > bestCount || (count === bestCount && span < bestSpan)) {
      bestStart = i;
      bestEnd = j;
      bestSpan = span;
    }
  }
  return merged.slice(bestStart, bestEnd + 1);
}
