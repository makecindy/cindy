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

interface ParsedBlockquoteLine {
  depth: number;
  afterQuotes: string;
  rest: string;
}

function parseLeadingBlockquotes(line: string): ParsedBlockquoteLine {
  let pos = 0;
  let depth = 0;
  const len = line.length;
  while (pos < len) {
    let spaces = 0;
    while (pos < len && line.charCodeAt(pos) === 32 && spaces < 4) {
      spaces += 1;
      pos += 1;
    }
    if (spaces < 4 && pos < len && line.charCodeAt(pos) === 62) {
      depth += 1;
      pos += 1;
      if (pos < len && (line.charCodeAt(pos) === 32 || line.charCodeAt(pos) === 9)) {
        pos += 1;
      }
      continue;
    }
    pos -= spaces;
    break;
  }
  const afterQuotes = pos > 0 ? line.slice(pos) : line;
  let restPos = pos;
  while (restPos < len && (line.charCodeAt(restPos) === 32 || line.charCodeAt(restPos) === 9)) {
    restPos += 1;
  }
  const rest = restPos > 0 ? line.slice(restPos) : line;
  return { depth, afterQuotes, rest };
}

function matchFenceLine(candidate: string): { marker: string; length: number; info: string } | null {
  if (candidate.length < 3) return null;
  const first = candidate.charCodeAt(0);
  if (first !== 96 && first !== 126 && first !== 32) return null;
  const match = FENCE_LINE_RE.exec(candidate);
  if (!match) return null;
  return {
    marker: match[1][0],
    length: match[1].length,
    info: match[2],
  };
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
  let fence: { marker: string; length: number; quoteDepth: number } | null = null;
  let listItems = 0;
  let lineStart = 0;
  const len = content.length;

  while (lineStart <= len) {
    const newlineIndex = content.indexOf('\n', lineStart);
    const rawEnd = newlineIndex === -1 ? len : newlineIndex;
    const lineEnd = rawEnd > lineStart && content.charCodeAt(rawEnd - 1) === 13 ? rawEnd - 1 : rawEnd;
    const line = content.slice(lineStart, lineEnd);

    if (fence !== null && fence.quoteDepth === 0) {
      const fenceMatch = matchFenceLine(line);
      if (
        fenceMatch &&
        fenceMatch.marker === fence.marker &&
        fenceMatch.length >= fence.length &&
        fenceMatch.info.trim().length === 0
      ) {
        fence = null;
      }
    } else if (line.length > 0) {
      const { depth, afterQuotes, rest } = parseLeadingBlockquotes(line);
      if (depth > MAX_BLOCKQUOTE_NESTING_DEPTH) return true;
      if (fence !== null && depth < fence.quoteDepth) {
        fence = null;
      }
      const fenceMatch = matchFenceLine(afterQuotes);
      if (fence === null) {
        if (fenceMatch && !(fenceMatch.marker === '`' && fenceMatch.info.includes('`'))) {
          fence = {
            marker: fenceMatch.marker,
            length: fenceMatch.length,
            quoteDepth: depth,
          };
        } else if (isMarkdownListItemLine(rest)) {
          listItems += 1;
          if (listItems > listItemThreshold) return true;
        }
      } else if (
        depth === fence.quoteDepth &&
        fenceMatch &&
        fenceMatch.marker === fence.marker &&
        fenceMatch.length >= fence.length &&
        fenceMatch.info.trim().length === 0
      ) {
        fence = null;
      }
    } else if (fence !== null && fence.quoteDepth > 0) {
      fence = null;
    }

    if (newlineIndex === -1) break;
    lineStart = newlineIndex + 1;
  }

  return false;
}

function splitChunkAtAnchorLine(chunk: PlainTextChunk, anchorLine: number): PlainTextChunk[] {
  if (anchorLine <= chunk.startLine) return [chunk];
  const linesBeforeAnchor = anchorLine - chunk.startLine;
  let newlineIndex = -1;
  let cursor = 0;
  for (let seen = 0; seen < linesBeforeAnchor; seen += 1) {
    newlineIndex = chunk.text.indexOf('\n', cursor);
    if (newlineIndex === -1) return [chunk];
    cursor = newlineIndex + 1;
  }
  return [
    { startLine: chunk.startLine, text: chunk.text.slice(0, newlineIndex) },
    { startLine: anchorLine, text: chunk.text.slice(newlineIndex + 1) },
  ];
}

export function splitPlainTextChunks(
  content: string,
  linesPerChunk = PLAIN_TEXT_FALLBACK_CHUNK_LINES,
  anchorLine?: number,
): PlainTextChunk[] {
  if (content.length === 0) return [];
  const step = Math.max(1, linesPerChunk);
  const validAnchor =
    typeof anchorLine === 'number' && Number.isInteger(anchorLine) && anchorLine > 0
      ? anchorLine
      : undefined;
  const chunks: PlainTextChunk[] = [];
  const len = content.length;
  let chunkStart = 0;
  let chunkStartLine = 1;
  let lineCount = 0;
  let cursor = 0;

  const pushChunk = (startLine: number, text: string) => {
    const chunk: PlainTextChunk = { startLine, text };
    if (validAnchor !== undefined && validAnchor > startLine && validAnchor < startLine + step) {
      for (const part of splitChunkAtAnchorLine(chunk, validAnchor)) {
        chunks.push(part);
      }
      return;
    }
    chunks.push(chunk);
  };

  while (cursor < len) {
    const newlineIndex = content.indexOf('\n', cursor);
    if (newlineIndex === -1) {
      pushChunk(chunkStartLine, content.slice(chunkStart));
      return chunks;
    }
    lineCount += 1;
    if (lineCount === step) {
      pushChunk(chunkStartLine, content.slice(chunkStart, newlineIndex));
      chunkStart = newlineIndex + 1;
      chunkStartLine += step;
      lineCount = 0;
    }
    cursor = newlineIndex + 1;
  }

  if (chunkStart < len) {
    pushChunk(chunkStartLine, content.slice(chunkStart));
  }
  return chunks;
}
