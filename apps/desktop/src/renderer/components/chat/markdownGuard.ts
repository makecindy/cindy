export const LIST_ITEM_DEGRADE_THRESHOLD = 10_000;
export const PLAIN_TEXT_FALLBACK_CHUNK_LINES = 200;
export const MAX_BLOCKQUOTE_NESTING_DEPTH = 200;

const LIST_ITEM_MARKER_RE = /^(?:[-+*]|\d{1,9}[.)])[\t ]/;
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
  if (
    listItemThreshold >= LIST_ITEM_DEGRADE_THRESHOLD &&
    content.length <= MAX_BLOCKQUOTE_NESTING_DEPTH
  ) {
    return false;
  }
  let fence: OpenFence | null = null;
  const listStack: ListContainer[] = [];
  let listItems = 0;
  let lineStart = 0;
  const len = content.length;

  while (lineStart <= len) {
    const newlineIndex = content.indexOf('\n', lineStart);
    const rawEnd = newlineIndex === -1 ? len : newlineIndex;
    const lineEnd = rawEnd > lineStart && content.charCodeAt(rawEnd - 1) === 13 ? rawEnd - 1 : rawEnd;
    const line = content.slice(lineStart, lineEnd);

    let consumedByFence = false;
    if (fence !== null) {
      if (fence.quoteDepth === 0 && fence.minIndent === 0) {
        const { pos, col } = advanceIndent(line, 0, 0);
        if (col <= 3) {
          const closeMatch = matchFenceAt(line, pos);
          if (closeMatch && isClosingFence(closeMatch, fence)) {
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
        if (depth > MAX_BLOCKQUOTE_NESTING_DEPTH) return true;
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
          if (directFence && isOpeningFence(directFence)) {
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

            if (!matchedCommonMarkList && isMarkdownListItemLine(afterQuotes.slice(pos))) {
              listItems += 1;
              if (listItems > listItemThreshold) return true;
            }
          }
        }
      }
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
