export const EDIT_DIFF_MAX_CHARS = 3_000;
export const EDIT_CLOSEST_MAX_LINES = 12;
export const EDIT_CLOSEST_MAX_CHARS = 1_500;

const DIFF_CONTEXT_LINES = 2;
const DIFF_MAX_EDITS = 256;
const CLOSEST_MAX_FILE_LINES = 20_000;
const CLOSEST_MIN_SCORE = 0.4;

function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function computeChangedLines(
  before: string[],
  after: string[],
): { removed: boolean[]; added: boolean[] } | null {
  const removed = new Array<boolean>(before.length).fill(false);
  const added = new Array<boolean>(after.length).fill(false);
  if (before.length === 0 || after.length === 0) {
    removed.fill(true);
    added.fill(true);
    return { removed, added };
  }
  const max = Math.min(before.length + after.length, DIFF_MAX_EDITS);
  const mid = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let rounds = -1;
  for (let d = 0; d <= max && rounds < 0; d += 1) {
    trace.push(v.slice(mid - d - 1, mid + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[mid + k - 1] < v[mid + k + 1])
        ? v[mid + k + 1]
        : v[mid + k - 1] + 1;
      let y = x - k;
      while (x < before.length && y < after.length && before[x] === after[y]) {
        x += 1;
        y += 1;
      }
      v[mid + k] = x;
      if (x >= before.length && y >= after.length) {
        rounds = d;
        break;
      }
    }
  }
  if (rounds < 0) return null;
  let x = before.length;
  let y = after.length;
  for (let d = rounds; d > 0; d -= 1) {
    const at = (k: number): number => trace[d][k + d + 1];
    const k = x - y;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    x = down ? at(k + 1) : at(k - 1);
    y = x - (down ? k + 1 : k - 1);
    if (down) added[y] = true;
    else removed[x] = true;
  }
  return { removed, added };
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
  const a = splitLines(before);
  const b = splitLines(after);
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

  const changed = computeChangedLines(a.slice(head, aEnd), b.slice(head, bEnd));
  if (!changed) {
    const endLine = Math.max(head + 1, bEnd);
    return `[Diff too large to display; changed lines ${head + 1}-${endLine}. Read the file to inspect.]`;
  }

  type DiffRow = { op: ' ' | '-' | '+'; line: number; text: string };
  const rows: DiffRow[] = [];
  for (let i = Math.max(0, head - DIFF_CONTEXT_LINES); i < head; i += 1) {
    rows.push({ op: ' ', line: i + 1, text: b[i] });
  }
  let i = head;
  let j = head;
  while (i < aEnd || j < bEnd) {
    const oldStart = i;
    const newStart = j;
    while (i < aEnd && changed.removed[i - head]) i += 1;
    while (j < bEnd && changed.added[j - head]) j += 1;
    for (let n = oldStart; n < i; n += 1) rows.push({ op: '-', line: n + 1, text: a[n] });
    for (let n = newStart; n < j; n += 1) rows.push({ op: '+', line: n + 1, text: b[n] });
    if (i < aEnd && j < bEnd) {
      rows.push({ op: ' ', line: j + 1, text: b[j] });
      i += 1;
      j += 1;
    }
  }
  for (let n = bEnd; n < Math.min(b.length, bEnd + DIFF_CONTEXT_LINES); n += 1) {
    rows.push({ op: ' ', line: n + 1, text: b[n] });
  }

  const near = new Array<boolean>(rows.length).fill(false);
  for (let idx = 0, lastChange = -Infinity; idx < rows.length; idx += 1) {
    if (rows[idx].op !== ' ') lastChange = idx;
    if (idx - lastChange <= DIFF_CONTEXT_LINES) near[idx] = true;
  }
  for (let idx = rows.length - 1, nextChange = Infinity; idx >= 0; idx -= 1) {
    if (rows[idx].op !== ' ') nextChange = idx;
    if (nextChange - idx <= DIFF_CONTEXT_LINES) near[idx] = true;
  }

  const formatted: string[] = [];
  let skipping = false;
  for (let idx = 0; idx < rows.length; idx += 1) {
    if (!near[idx]) {
      skipping = true;
      continue;
    }
    if (skipping && formatted.length > 0) formatted.push('...');
    skipping = false;
    const row = rows[idx];
    formatted.push(`${row.op}${row.line}: ${row.text}`);
  }
  return capLines(formatted, maxChars, '[... diff truncated; read the file to see the rest]');
}

function normalizeForSimilarity(line: string): string {
  return line.trim().replace(/\s+/g, ' ');
}

function tokenize(text: string): Set<string> {
  const tokens = text.toLowerCase().match(/[a-z0-9_]+|[^\s]/g);
  return new Set(tokens ?? []);
}

function lineSimilarity(a: string, b: string): number {
  const na = normalizeForSimilarity(a);
  const nb = normalizeForSimilarity(b);
  if (na === '' && nb === '') return 1;
  if (na === '' || nb === '') return 0;
  if (na === nb) return 1;
  if (na.includes(nb) || nb.includes(na)) {
    return (Math.min(na.length, nb.length) / Math.max(na.length, nb.length)) * 0.9;
  }
  const ta = tokenize(na);
  const tb = tokenize(nb);
  if (ta.size === 0 || tb.size === 0) return 0;
  let shared = 0;
  for (const token of ta) {
    if (tb.has(token)) shared += 1;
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
  if (!content || !needle) return null;
  const fileLines = splitLines(content);
  const needleLines = splitLines(needle);
  if (fileLines.length === 0 || needleLines.length === 0 || fileLines.length > CLOSEST_MAX_FILE_LINES) {
    return null;
  }
  const windowSize = Math.min(needleLines.length, maxLines, fileLines.length);
  const sampleNeedle = needleLines.slice(0, windowSize);
  const nonEmptyNeedleCount = sampleNeedle.filter((line) => normalizeForSimilarity(line).length > 0).length;
  if (nonEmptyNeedleCount === 0) return null;

  let bestScore = 0;
  let bestStart = -1;
  const limit = fileLines.length - windowSize;
  for (let start = 0; start <= limit; start += 1) {
    let scoreSum = 0;
    for (let offset = 0; offset < windowSize; offset += 1) {
      scoreSum += lineSimilarity(fileLines[start + offset], sampleNeedle[offset]);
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
