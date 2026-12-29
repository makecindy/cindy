import { splitRichAnswer } from '@cindy/maker-shared/rich-answer';

export const LIST_ITEM_DEGRADE_THRESHOLD = 10_000;
export const PLAIN_TEXT_FALLBACK_CHUNK_LINES = 200;
export const MAX_BLOCKQUOTE_NESTING_DEPTH = 200;
const MAX_FALLBACK_RICH_BLOCKS = 8;
const MAX_FALLBACK_RICH_CHARS = 32_768;

const UNICODE_LIST_MARKER_RE = /^\u2003*[•◦▪][\t ]+\S/;

export interface PlainTextChunk {
  startLine: number;
  text: string;
}

interface ParsedBlockquoteLine {
  depth: number;
  afterQuotes: string;
}

interface OpenFence {
  marker: string;
  length: number;
  quoteDepth: number;
  minIndent: number;
}

interface ListContainer {
  quoteDepth: number;
  contentIndent: number;
}

interface CommonMarkListMarkerMatch {
  contentIndent: number;
  nextPos: number;
  nextCol: number;
  hasContent: boolean;
  isIndentedCode: boolean;
}

function advanceIndent(text: string, start: number, startCol: number): { pos: number; col: number } {
  let pos = start;
  let col = startCol;
  const len = text.length;
  while (pos < len) {
    const code = text.charCodeAt(pos);
    if (code === 32) {
      col += 1;
      pos += 1;
    } else if (code === 9) {
      col += 4 - (col % 4);
      pos += 1;
    } else {
      break;
    }
  }
  return { pos, col };
}

function parseLeadingBlockquotes(
  line: string,
  maxDepth = Number.POSITIVE_INFINITY,
): ParsedBlockquoteLine {
  let pos = 0;
  let depth = 0;
  const len = line.length;
  while (pos < len && depth < maxDepth) {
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
  return {
    depth,
    afterQuotes: pos > 0 ? line.slice(pos) : line,
  };
}

function matchFenceAt(
  text: string,
  pos: number,
): { marker: string; length: number; info: string } | null {
  const len = text.length;
  if (pos + 2 >= len) return null;
  const first = text.charCodeAt(pos);
  if (first !== 96 && first !== 126) return null;
  let end = pos + 1;
  while (end < len && text.charCodeAt(end) === first) {
    end += 1;
  }
  const length = end - pos;
  if (length < 3) return null;
  return {
    marker: first === 96 ? '`' : '~',
    length,
    info: text.slice(end),
  };
}

function isOpeningFence(match: { marker: string; info: string }): boolean {
  return !(match.marker === '`' && match.info.includes('`'));
}

function isClosingFence(
  match: { marker: string; length: number; info: string },
  fence: OpenFence,
): boolean {
  return (
    match.marker === fence.marker &&
    match.length >= fence.length &&
    match.info.trim().length === 0
  );
}

function matchCommonMarkListMarker(
  text: string,
  pos: number,
  col: number,
): CommonMarkListMarkerMatch | null {
  const len = text.length;
  if (pos >= len) return null;
  const first = text.charCodeAt(pos);
  let markerEnd = -1;
  if (first === 45 || first === 43 || first === 42) {
    markerEnd = pos + 1;
  } else if (first >= 48 && first <= 57) {
    let digitEnd = pos;
    while (digitEnd < len && digitEnd - pos < 9) {
      const code = text.charCodeAt(digitEnd);
      if (code < 48 || code > 57) break;
      digitEnd += 1;
    }
    if (digitEnd < len && (text.charCodeAt(digitEnd) === 46 || text.charCodeAt(digitEnd) === 41)) {
      markerEnd = digitEnd + 1;
    }
  }
  if (markerEnd === -1) return null;

  const markerColEnd = col + (markerEnd - pos);
  if (markerEnd === len) {
    return {
      contentIndent: markerColEnd + 1,
      nextPos: len,
      nextCol: markerColEnd + 1,
      hasContent: false,
      isIndentedCode: false,
    };
  }

  const afterMarker = text.charCodeAt(markerEnd);
  if (afterMarker !== 32 && afterMarker !== 9) return null;

  const { pos: nextPos, col: afterWsCol } = advanceIndent(text, markerEnd, markerColEnd);
  if (nextPos === len) {
    return {
      contentIndent: markerColEnd + 1,
      nextPos: len,
      nextCol: markerColEnd + 1,
      hasContent: false,
      isIndentedCode: false,
    };
  }

  const wsCols = afterWsCol - markerColEnd;
  if (wsCols >= 5) {
    return {
      contentIndent: markerColEnd + 1,
      nextPos,
      nextCol: afterWsCol,
      hasContent: true,
      isIndentedCode: true,
    };
  }

  return {
    contentIndent: afterWsCol,
    nextPos,
    nextCol: afterWsCol,
    hasContent: true,
    isIndentedCode: false,
  };
}

function popExitedListContainers(
  listStack: ListContainer[],
  quoteDepth: number,
  leadingCol: number,
  isBlank: boolean,
): void {
  while (listStack.length > 0) {
    const top = listStack[listStack.length - 1];
    if (top.quoteDepth > quoteDepth) {
      listStack.pop();
      continue;
    }
    if (!isBlank && top.quoteDepth === quoteDepth && leadingCol < top.contentIndent) {
      listStack.pop();
      continue;
    }
    break;
  }
}

function isUnicodeListItemLine(text: string, pos: number): boolean {
  if (pos + 2 >= text.length) return false;
  if (text.charCodeAt(pos) < 128) return false;
  return UNICODE_LIST_MARKER_RE.test(pos > 0 ? text.slice(pos) : text);
}

export function shouldDegradeMarkdownToPlainText(
  content: string,
  listItemThreshold = LIST_ITEM_DEGRADE_THRESHOLD,
): boolean {
  if (
    listItemThreshold >= LIST_ITEM_DEGRADE_THRESHOLD &&
    content.length <= MAX_BLOCKQUOTE_NESTING_DEPTH
  ) {
    return false;
  }
  return scanMarkdown(content, listItemThreshold);
}

interface RootFenceVisitor {
  open(start: number, nextLine: number): 'inline' | 'open' | undefined;
  close(start: number, nextLine: number): void;
}

function scanMarkdown(
  content: string,
  listItemThreshold: number,
  visitor?: RootFenceVisitor,
): boolean {
  let fence: OpenFence | null = null;
  const listStack: ListContainer[] = [];
  let listItems = 0;
  let lineStart = 0;
  const len = content.length;

  const lineBreaks = /\r\n?|\n/g;
  while (lineStart <= len) {
    const lineBreak = lineBreaks.exec(content);
    const line = content.slice(lineStart, lineBreak?.index ?? len);

    let consumedByFence = false;
    if (fence !== null) {
      if (fence.quoteDepth === 0 && fence.minIndent === 0) {
        const { pos, col } = advanceIndent(line, 0, 0);
        if (col <= 3) {
          const closeMatch = matchFenceAt(line, pos);
          if (closeMatch && isClosingFence(closeMatch, fence)) {
            visitor?.close(lineStart, lineBreak ? lineBreaks.lastIndex : len);
            fence = null;
          }
        }
        consumedByFence = true;
      } else {
        const { depth, afterQuotes } = parseLeadingBlockquotes(line, fence.quoteDepth);
        if (depth < fence.quoteDepth) {
          fence = null;
        } else {
          const { pos, col } = advanceIndent(afterQuotes, 0, 0);
          if (pos === afterQuotes.length) {
            consumedByFence = true;
          } else if (col < fence.minIndent) {
            fence = null;
          } else {
            if (col <= fence.minIndent + 3) {
              const closeMatch = matchFenceAt(afterQuotes, pos);
              if (closeMatch && isClosingFence(closeMatch, fence)) {
                fence = null;
              }
            }
            consumedByFence = true;
          }
        }
      }
    }

    if (!consumedByFence) {
      if (line.length === 0) {
        popExitedListContainers(listStack, 0, 0, true);
      } else {
        const { depth, afterQuotes } = parseLeadingBlockquotes(line);
        if (!visitor && depth > MAX_BLOCKQUOTE_NESTING_DEPTH) return true;
        const { pos, col } = advanceIndent(afterQuotes, 0, 0);
        const isBlank = pos === afterQuotes.length;
        popExitedListContainers(listStack, depth, col, isBlank);

        if (!isBlank) {
          let currentContainerIndent =
            listStack.length > 0 && listStack[listStack.length - 1].quoteDepth === depth
              ? listStack[listStack.length - 1].contentIndent
              : 0;
          const directFence =
            col <= currentContainerIndent + 3 ? matchFenceAt(afterQuotes, pos) : null;
          const answer = directFence && depth === 0 && currentContainerIndent === 0
            ? visitor?.open(lineStart, lineBreak ? lineBreaks.lastIndex : len)
            : undefined;
          if (directFence && answer !== 'inline' && (answer === 'open' || isOpeningFence(directFence))) {
            fence = {
              marker: directFence.marker,
              length: directFence.length,
              quoteDepth: depth,
              minIndent: currentContainerIndent,
            };
          } else {
            let cursorPos = pos;
            let cursorCol = col;
            let matchedCommonMarkList = false;

            while (cursorCol <= currentContainerIndent + 3) {
              const marker = matchCommonMarkListMarker(afterQuotes, cursorPos, cursorCol);
              if (!marker) break;
              matchedCommonMarkList = true;
              listItems += 1;
              if (listItems > listItemThreshold) return true;
              listStack.push({ quoteDepth: depth, contentIndent: marker.contentIndent });
              currentContainerIndent = marker.contentIndent;
              if (!marker.hasContent || marker.isIndentedCode) {
                break;
              }
              cursorPos = marker.nextPos;
              cursorCol = marker.nextCol;
              const inlineFence = matchFenceAt(afterQuotes, cursorPos);
              if (inlineFence && isOpeningFence(inlineFence)) {
                fence = {
                  marker: inlineFence.marker,
                  length: inlineFence.length,
                  quoteDepth: depth,
                  minIndent: currentContainerIndent,
                };
                break;
              }
            }

            if (
              !matchedCommonMarkList &&
              col <= currentContainerIndent + 3 &&
              isUnicodeListItemLine(afterQuotes, pos)
            ) {
              listItems += 1;
              if (listItems > listItemThreshold) return true;
            }
          }
        }
      }
    }

    if (!lineBreak) break;
    lineStart = lineBreaks.lastIndex;
  }

  return false;
}

type DegradedAnswerPart =
  | { kind: 'plain'; key: number; source: string; startLine: number }
  | { kind: 'rich'; key: number; source: string; complete: true }
  | { kind: 'rich-overflow'; key: number };

export function degradedAnswerParts(source: string, renderRichAnswers = false, emitSourceLines = false): DegradedAnswerPart[] {
  if (!renderRichAnswers || !/cindy-ui/i.test(source)) {
    return [{ kind: 'plain', key: 0, source, startLine: 1 }];
  }
  const normalized = source.replace(/\r(?!\n)/g, '\n');
  const result: DegradedAnswerPart[] = [];
  let remaining = MAX_FALLBACK_RICH_CHARS;
  let blocks = 0;
  let hasRichOverflow = false;
  let start = 0;
  let startLine = 1;
  let cursor = 0;
  const text: string[] = [];
  const flush = (end: number) => {
    text.push(source.slice(cursor, end));
    const content = text.join('');
    if (content) result.push({ kind: 'plain', key: start, source: content, startLine });
    text.length = 0;
  };
  const addBlock = (key: number, end: number, body?: string) => {
    if (body === undefined || blocks >= MAX_FALLBACK_RICH_BLOCKS || body.length > remaining) {
      if (body !== undefined) hasRichOverflow = true;
      text.push(source.slice(cursor, key));
      if (emitSourceLines) text.push(source.slice(key, end).replace(/[^\r\n]+/g, ''));
    } else {
      flush(key);
      result.push({ kind: 'rich', key, source: body, complete: true });
      blocks++;
      remaining -= body.length;
      if (emitSourceLines) {
        const breaks = /\r\n?|\n/g;
        breaks.lastIndex = start;
        while (breaks.lastIndex < end && breaks.exec(source)) startLine++;
      }
      start = end;
    }
    cursor = end;
  };
  let pending: { key: number; bodyStart: number } | undefined;
  scanMarkdown(normalized, Infinity, {
    open(key, nextLine) {
      const [part] = splitRichAnswer(normalized.slice(key, nextLine));
      if (part?.kind !== 'rich' || part.bodyStart === undefined) return;
      if (part.complete) {
        addBlock(key, nextLine, part.source);
        return 'inline';
      }
      pending = { key, bodyStart: key + part.bodyStart };
      return 'open';
    },
    close(lineStart, nextLine) {
      if (!pending) return;
      addBlock(pending.key, nextLine, normalized.slice(pending.bodyStart, lineStart));
      pending = undefined;
    },
  });
  if (pending) addBlock(pending.key, source.length);
  flush(source.length);
  if (hasRichOverflow) result.push({ kind: 'rich-overflow', key: source.length });
  return result;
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
  source: string,
  linesPerChunk = PLAIN_TEXT_FALLBACK_CHUNK_LINES,
  anchorLine?: number,
  startLine = 1,
): PlainTextChunk[] {
  if (source.length === 0) return [];
  const content = source.includes('\r') ? source.replace(/\r\n?/g, '\n') : source;
  const step = Math.max(1, linesPerChunk);
  const validAnchor =
    typeof anchorLine === 'number' && Number.isInteger(anchorLine) && anchorLine > 0
      ? anchorLine
      : undefined;
  const chunks: PlainTextChunk[] = [];
  const len = content.length;
  let chunkStart = 0;
  let chunkStartLine = startLine;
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
