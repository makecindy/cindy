export const LIST_ITEM_DEGRADE_THRESHOLD = 10_000;
export const PLAIN_TEXT_FALLBACK_CHUNK_LINES = 200;
export const MAX_BLOCKQUOTE_NESTING_DEPTH = 200;

const FENCE_LINE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const LIST_ITEM_MARKER_RE = /^(?:[-+*]|\d{1,9}[.)])[\t ]/;
const UNICODE_LIST_MARKER_RE = /^\u2003*[•◦▪][\t ]+\S/;

export interface PlainTextChunk {
  startLine: number;
  text: string;
}

function stripLeadingBlockquotes(line: string): { depth: number; rest: string } {
  let pos = 0;
  let depth = 0;
  const len = line.length;
  while (pos < len) {
    let spaces = 0;
    while (pos < len && (line.charCodeAt(pos) === 32 || line.charCodeAt(pos) === 9)) {
      spaces += 1;
      pos += 1;
    }
    if (pos < len && line.charCodeAt(pos) === 62) {
      depth += 1;
      pos += 1;
      if (pos < len && (line.charCodeAt(pos) === 32 || line.charCodeAt(pos) === 9)) {
        pos += 1;
      }
      continue;
    }
    if (spaces > 0) {
      return { depth, rest: line.slice(pos) };
    }
    break;
  }
  return { depth, rest: pos > 0 ? line.slice(pos) : line };
}

function isMarkdownListItemLine(rest: string): boolean {
  if (rest.length < 2) return false;
  const code = rest.charCodeAt(0);
  if (code === 45 || code === 43 || code === 42) {
    const next = rest.charCodeAt(1);
    return next === 32 || next === 9;
  }
  if (code >= 48 && code <= 57) {
    return LIST_ITEM_MARKER_RE.test(rest);
  }
  if (code >= 128) {
    return UNICODE_LIST_MARKER_RE.test(rest);
  }
  return false;
}

export function shouldDegradeMarkdownToPlainText(
  content: string,
  listItemThreshold = LIST_ITEM_DEGRADE_THRESHOLD,
): boolean {
  if (content.length <= MAX_BLOCKQUOTE_NESTING_DEPTH) return false;
  let fenceMarker = '';
  let fenceLength = 0;
  let listItems = 0;
  let lineStart = 0;
  const len = content.length;

  while (lineStart <= len) {
    const newlineIndex = content.indexOf('\n', lineStart);
    const rawEnd = newlineIndex === -1 ? len : newlineIndex;
    const lineEnd = rawEnd > lineStart && content.charCodeAt(rawEnd - 1) === 13 ? rawEnd - 1 : rawEnd;
    const line = content.slice(lineStart, lineEnd);

    const trimmedLead = line.length > 0 && (line.charCodeAt(0) === 96 || line.charCodeAt(0) === 126 || line.charCodeAt(0) === 32);
    const fenceMatch = trimmedLead ? FENCE_LINE_RE.exec(line) : null;
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      const markerLen = fenceMatch[1].length;
      const info = fenceMatch[2];
      if (!fenceMarker) {
        if (!(marker === '`' && info.includes('`'))) {
          fenceMarker = marker;
          fenceLength = markerLen;
        }
      } else if (marker === fenceMarker && markerLen >= fenceLength && info.trim().length === 0) {
        fenceMarker = '';
        fenceLength = 0;
      }
    } else if (!fenceMarker && line.length > 0) {
      const { depth, rest } = stripLeadingBlockquotes(line);
      if (depth > MAX_BLOCKQUOTE_NESTING_DEPTH) return true;
      if (isMarkdownListItemLine(rest)) {
        listItems += 1;
        if (listItems > listItemThreshold) return true;
      }
    }

    if (newlineIndex === -1) break;
    lineStart = newlineIndex + 1;
  }

  return false;
}

export function splitPlainTextChunks(
  content: string,
  linesPerChunk = PLAIN_TEXT_FALLBACK_CHUNK_LINES,
): PlainTextChunk[] {
  if (content.length === 0) return [];
  const step = Math.max(1, linesPerChunk);
  const chunks: PlainTextChunk[] = [];
  const len = content.length;
  let chunkStart = 0;
  let chunkStartLine = 1;
  let lineCount = 0;
  let cursor = 0;

  while (cursor < len) {
    const newlineIndex = content.indexOf('\n', cursor);
    if (newlineIndex === -1) {
      chunks.push({ startLine: chunkStartLine, text: content.slice(chunkStart) });
      return chunks;
    }
    lineCount += 1;
    if (lineCount === step) {
      chunks.push({ startLine: chunkStartLine, text: content.slice(chunkStart, newlineIndex) });
      chunkStart = newlineIndex + 1;
      chunkStartLine += step;
      lineCount = 0;
    }
    cursor = newlineIndex + 1;
  }

  if (chunkStart < len) {
    chunks.push({ startLine: chunkStartLine, text: content.slice(chunkStart) });
  }
  return chunks;
}
