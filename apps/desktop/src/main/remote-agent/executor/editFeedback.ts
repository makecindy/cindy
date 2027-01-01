import { structuredPatch } from 'diff';

export const EDIT_DIFF_MAX_CHARS = 3_000;
export const EDIT_CLOSEST_MAX_LINES = 12;
export const EDIT_CLOSEST_MAX_CHARS = 1_500;

const DIFF_CONTEXT_LINES = 2;
const DIFF_MAX_EDITS = 256;
const EDIT_FEEDBACK_MAX_FILE_LINES = 20_000;
const EDIT_FEEDBACK_MAX_CONTENT_CHARS = 512 * 1024;
const CLOSEST_MAX_NEEDLE_CHARS = 8 * 1024;
const CLOSEST_MAX_LINE_CHARS = 4_000;
const CLOSEST_MIN_SCORE = 0.4;

function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function clampPrefix(text: string, max: number): string {
  let end = Math.max(0, Math.min(max, text.length));
  if (end > 0 && end < text.length) {
    const prev = text.charCodeAt(end - 1);
    const next = text.charCodeAt(end);
    if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end -= 1;
  }
  return text.slice(0, end);
}

function capLines(lines: string[], maxChars: number, trailer: string): string {
  const joined = lines.join('\n');
  if (joined.length <= maxChars) return joined;
  const budget = Math.max(0, maxChars - trailer.length - 1);
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    const next = used === 0 ? line.length : used + 1 + line.length;
    if (next > budget) {
      if (kept.length === 0 && budget > 0) kept.push(clampPrefix(line, budget));
      break;
    }
    kept.push(line);
    used = next;
  }
  return kept.length > 0 ? `${kept.join('\n')}\n${trailer}` : trailer;
}

export function formatEditDiff(
  before: string,
  after: string,
  maxChars = EDIT_DIFF_MAX_CHARS,
): string {
  if (before === after) return '';
  if (
    before.length > EDIT_FEEDBACK_MAX_CONTENT_CHARS
    || after.length > EDIT_FEEDBACK_MAX_CONTENT_CHARS
  ) {
    return '[Diff too large to display; read the file to inspect.]';
  }
  const a = splitLines(before);
  const b = splitLines(after);
  if (a.length > EDIT_FEEDBACK_MAX_FILE_LINES || b.length > EDIT_FEEDBACK_MAX_FILE_LINES) {
    return '[Diff too large to display; read the file to inspect.]';
  }
  const shortest = Math.min(a.length, b.length);
  let head = 0;
  while (head < shortest && a[head] === b[head]) head += 1;
  let tail = 0;
  while (tail < shortest - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
  const aEnd = a.length - tail;
  const bEnd = b.length - tail;

  if (head >= aEnd && head >= bEnd) {
    const hadNewline = before.endsWith('\n');
    const hasNewline = after.endsWith('\n');
    if (hadNewline !== hasNewline) {
      return hasNewline ? '[Added trailing newline]' : '[Removed trailing newline]';
    }
    return '';
  }

  const midBefore = a.slice(head, aEnd).map((line) => `${line}\n`).join('');
  const midAfter = b.slice(head, bEnd).map((line) => `${line}\n`).join('');
  const patch = structuredPatch('', '', midBefore, midAfter, '', '', {
    context: DIFF_CONTEXT_LINES,
    maxEditLength: DIFF_MAX_EDITS,
  });
  if (!patch) {
    const endLine = Math.max(head + 1, bEnd);
    return `[Diff too large to display; changed lines ${head + 1}-${endLine}. Read the file to inspect.]`;
  }

  const formatted: string[] = [];
  for (let idx = Math.max(0, head - DIFF_CONTEXT_LINES); idx < head; idx += 1) {
    formatted.push(` ${idx + 1}: ${b[idx]}`);
  }
  for (let hunkIndex = 0; hunkIndex < patch.hunks.length; hunkIndex += 1) {
    if (hunkIndex > 0) formatted.push('...');
    const hunk = patch.hunks[hunkIndex];
    let oldLine = head + hunk.oldStart;
    let newLine = head + hunk.newStart;
    for (const entry of hunk.lines) {
      if (entry.startsWith('\\')) continue;
      const op = entry[0];
      const text = entry.slice(1);
      if (op === '-') {
        formatted.push(`-${oldLine}: ${text}`);
        oldLine += 1;
      } else if (op === '+') {
        formatted.push(`+${newLine}: ${text}`);
        newLine += 1;
      } else {
        formatted.push(` ${newLine}: ${text}`);
        oldLine += 1;
        newLine += 1;
      }
    }
  }
  for (let idx = bEnd; idx < Math.min(b.length, bEnd + DIFF_CONTEXT_LINES); idx += 1) {
    formatted.push(` ${idx + 1}: ${b[idx]}`);
  }
  return capLines(formatted, maxChars, '[... diff truncated; read the file to see the rest]');
}

interface PreparedLine {
  normalized: string;
  tokens?: Set<string>;
}

function normalizeForSimilarity(line: string): string {
  return line.trim().replace(/\s+/g, ' ');
}

function tokenize(text: string): Set<string> {
  const tokens = text.toLowerCase().match(/[a-z0-9_]+|[^\s]/g);
  return new Set(tokens ?? []);
}

function prepareLine(line: string): PreparedLine {
  const bounded = line.length > CLOSEST_MAX_LINE_CHARS ? line.slice(0, CLOSEST_MAX_LINE_CHARS) : line;
  return { normalized: normalizeForSimilarity(bounded) };
}

function getTokens(line: PreparedLine): Set<string> {
  if (!line.tokens) {
    line.tokens = line.normalized ? tokenize(line.normalized) : new Set<string>();
  }
  return line.tokens;
}

function lineSimilarity(a: PreparedLine, b: PreparedLine): number {
  const na = a.normalized;
  const nb = b.normalized;
  if (na === '' && nb === '') return 1;
  if (na === '' || nb === '') return 0;
  if (na === nb) return 1;
  if (na.includes(nb) || nb.includes(na)) {
    return (Math.min(na.length, nb.length) / Math.max(na.length, nb.length)) * 0.9;
  }
  const ta = getTokens(a);
  const tb = getTokens(b);
  if (ta.size === 0 || tb.size === 0) return 0;
  const [smaller, larger] = ta.size <= tb.size ? [ta, tb] : [tb, ta];
  let shared = 0;
  for (const token of smaller) {
    if (larger.has(token)) shared += 1;
  }
  if (shared === 0) return 0;
  return (2 * shared) / (ta.size + tb.size);
}

export function findClosestEditMatch(
  content: string,
  needle: string,
  maxLines = EDIT_CLOSEST_MAX_LINES,
  maxChars = EDIT_CLOSEST_MAX_CHARS,
): string | null {
  if (
    !content
    || !needle
    || content.length > EDIT_FEEDBACK_MAX_CONTENT_CHARS
    || needle.length > CLOSEST_MAX_NEEDLE_CHARS
  ) {
    return null;
  }
  const fileLines = splitLines(content);
  const needleLines = splitLines(needle);
  if (fileLines.length === 0 || needleLines.length === 0 || fileLines.length > EDIT_FEEDBACK_MAX_FILE_LINES) {
    return null;
  }
  const windowSize = Math.min(needleLines.length, maxLines, fileLines.length);
  const preparedNeedle = needleLines.slice(0, windowSize).map(prepareLine);
  const nonEmptyNeedleCount = preparedNeedle.filter((line) => line.normalized.length > 0).length;
  if (nonEmptyNeedleCount === 0) return null;

  const preparedFile = fileLines.map(prepareLine);
  let bestScore = 0;
  let bestStart = -1;
  const limit = fileLines.length - windowSize;
  for (let start = 0; start <= limit; start += 1) {
    let scoreSum = 0;
    for (let offset = 0; offset < windowSize; offset += 1) {
      scoreSum += lineSimilarity(preparedFile[start + offset], preparedNeedle[offset]);
    }
    const score = scoreSum / windowSize;
    if (score > bestScore) {
      bestScore = score;
      bestStart = start;
      if (bestScore >= 0.999) break;
    }
  }

  if (bestStart < 0 || bestScore < CLOSEST_MIN_SCORE) return null;

  let from = bestStart;
  let to = bestStart + windowSize;
  if (to - from + 2 <= maxLines) {
    from = Math.max(0, from - 1);
    to = Math.min(fileLines.length, to + 1);
  }
  const snippetLines: string[] = [];
  for (let idx = from; idx < to; idx += 1) {
    snippetLines.push(`${idx + 1}\t${fileLines[idx]}`);
  }
  const body = capLines(snippetLines, maxChars, '[... snippet truncated]');
  return `Closest lines in file (lines ${from + 1}-${to}):\n${body}`;
}
