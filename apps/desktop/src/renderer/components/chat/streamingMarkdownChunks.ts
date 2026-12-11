import { unicodeListMarkerAtStart } from './remarkUnicodeListMarkers';

export interface StreamingMarkdownChunk {
  start: number;
  content: string;
}

function isTopLevelContinuation(line: string): boolean {
  const first = line.charCodeAt(0);
  if (first === 9 || first === 32 || first === 62) return true;
  if (first === 45 || first === 43 || first === 42) {
    const second = line.charCodeAt(1);
    return second === 9 || second === 32;
  }
  if (first >= 48 && first <= 57) return /^\d{1,9}[.)][\t ]+/.test(line);
  if (first < 128) return false;
  return unicodeListMarkerAtStart.test(line);
}

interface FenceState {
  marker: '`' | '~';
  length: number;
}

function readFenceRun(line: string): { marker: '`' | '~'; length: number; rest: string } | null {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return null;
  return {
    marker: match[1][0] as '`' | '~',
    length: match[1].length,
    rest: match[2],
  };
}

function isDirectiveOpen(trimmedLine: string): boolean {
  return /^:::[a-zA-Z]/.test(trimmedLine);
}

function isDirectiveClose(trimmedLine: string): boolean {
  return /^:::[\t ]*$/.test(trimmedLine);
}

const GLOBAL_MARKDOWN_DEF_LINE_RE = /^ {0,3}\[(?:\\[^\r\n]|[^\]\\\r\n])+\]:/;
const MATH_BLOCK_LINE_RE = /^ {0,3}\$\$[\t ]*$/;
const HTML_SPECIAL_BLOCK_LINE_RE = /^ {0,3}<(?:!--|\?|!\[CDATA\[|![A-Za-z])/;
const HTML_TAG_LINE_RE = /^ {0,3}<\/?([A-Za-z][A-Za-z0-9-]*)(?:[\t />]|$)/;

const BLOCK_HTML_TAGS = new Set([
  'address',
  'article',
  'aside',
  'base',
  'basefont',
  'blockquote',
  'body',
  'caption',
  'center',
  'col',
  'colgroup',
  'dd',
  'details',
  'dialog',
  'dir',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'frame',
  'frameset',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'head',
  'header',
  'hr',
  'html',
  'iframe',
  'legend',
  'li',
  'link',
  'main',
  'menu',
  'menuitem',
  'nav',
  'noframes',
  'ol',
  'optgroup',
  'option',
  'p',
  'param',
  'pre',
  'script',
  'search',
  'section',
  'style',
  'summary',
  'table',
  'tbody',
  'td',
  'textarea',
  'tfoot',
  'th',
  'thead',
  'title',
  'tr',
  'track',
  'ul',
]);

function isGlobalHtmlBlockLine(line: string): boolean {
  if (HTML_SPECIAL_BLOCK_LINE_RE.test(line)) return true;
  const tagMatch = HTML_TAG_LINE_RE.exec(line);
  return tagMatch !== null && BLOCK_HTML_TAGS.has(tagMatch[1].toLowerCase());
}

export const STREAMING_MARKDOWN_THROTTLE_BASE_MS = 100;
export const STREAMING_MARKDOWN_THROTTLE_MAX_MS = 400;

export function getStreamingMarkdownThrottleInterval(markdown: string): number {
  const length = markdown.length;
  let interval = STREAMING_MARKDOWN_THROTTLE_BASE_MS;

  if (length > 12_000) interval = 125;
  if (length > 32_000) interval = 175;
  if (length > 80_000) interval = 250;
  if (length > 160_000) interval = 325;
  if (length > 320_000) interval = STREAMING_MARKDOWN_THROTTLE_MAX_MS;

  return Math.min(interval, STREAMING_MARKDOWN_THROTTLE_MAX_MS);
}

export function splitStreamingMarkdownChunks(markdown: string): StreamingMarkdownChunk[] {
  if (!markdown.includes('\n\n') && !markdown.includes('\r\n\r\n')) {
    return [{ start: 0, content: markdown }];
  }

  const boundaries: number[] = [];
  let pendingBoundary: number | null = null;
  let fence: FenceState | null = null;
  let globalFence: FenceState | null = null;
  let canSkipGlobalFence = true;
  let mathBlock = false;
  let directiveDepth = 0;
  let lineStart = 0;

  while (lineStart <= markdown.length) {
    const newlineIndex = markdown.indexOf('\n', lineStart);
    const rawLineEnd = newlineIndex === -1 ? markdown.length : newlineIndex;
    const lineEnd =
      rawLineEnd > lineStart && markdown.charCodeAt(rawLineEnd - 1) === 13
        ? rawLineEnd - 1
        : rawLineEnd;
    const nextLineStart = newlineIndex === -1 ? markdown.length : newlineIndex + 1;
    const line = markdown.slice(lineStart, lineEnd);

    let leadingSpaces = 0;
    while (
      leadingSpaces < 4 &&
      leadingSpaces < line.length &&
      line.charCodeAt(leadingSpaces) === 32
    ) {
      leadingSpaces += 1;
    }
    const leadChar =
      leadingSpaces < 4 && leadingSpaces < line.length ? line.charCodeAt(leadingSpaces) : -1;
    const fenceRun = leadChar === 96 || leadChar === 126 ? readFenceRun(line) : null;

    if (canSkipGlobalFence && fenceRun) {
      if (!globalFence) {
        if (!(fenceRun.marker === '`' && fenceRun.rest.includes('`'))) {
          if (leadingSpaces === 0) {
            globalFence = { marker: fenceRun.marker, length: fenceRun.length };
          } else {
            canSkipGlobalFence = false;
          }
        }
      } else if (
        fenceRun.marker === globalFence.marker &&
        fenceRun.length >= globalFence.length &&
        fenceRun.rest.trim().length === 0
      ) {
        globalFence = null;
      }
    } else if (!globalFence) {
      if (leadChar === 91 && GLOBAL_MARKDOWN_DEF_LINE_RE.test(line)) {
        return [{ start: 0, content: markdown }];
      }
      if (leadChar === 60 && isGlobalHtmlBlockLine(line)) {
        return [{ start: 0, content: markdown }];
      }
    }

    const trimmedLine = line.trimStart();

    if (pendingBoundary !== null && trimmedLine.length > 0) {
      if (!isTopLevelContinuation(line)) boundaries.push(pendingBoundary);
      pendingBoundary = null;
    }

    if (fenceRun) {
      if (!fence) {
        if (!(fenceRun.marker === '`' && fenceRun.rest.includes('`'))) {
          fence = { marker: fenceRun.marker, length: fenceRun.length };
        }
      } else if (
        fenceRun.marker === fence.marker &&
        fenceRun.length >= fence.length &&
        fenceRun.rest.trim().length === 0
      ) {
        fence = null;
      }
    } else if (!fence && directiveDepth === 0 && leadChar === 36 && MATH_BLOCK_LINE_RE.test(line)) {
      mathBlock = !mathBlock;
    } else if (!fence && !mathBlock && trimmedLine.charCodeAt(0) === 58) {
      if (isDirectiveOpen(trimmedLine)) directiveDepth += 1;
      else if (directiveDepth > 0 && isDirectiveClose(trimmedLine)) directiveDepth -= 1;
    }

    if (
      !fence &&
      !mathBlock &&
      directiveDepth === 0 &&
      trimmedLine.length === 0 &&
      newlineIndex !== -1
    ) {
      pendingBoundary = nextLineStart;
    }

    if (newlineIndex === -1) break;
    lineStart = nextLineStart;
  }

  if (boundaries.length === 0) return [{ start: 0, content: markdown }];

  const chunks: StreamingMarkdownChunk[] = [];
  let start = 0;
  for (const boundary of boundaries) {
    if (boundary <= start || boundary > markdown.length) continue;
    chunks.push({ start, content: markdown.slice(start, boundary) });
    start = boundary;
  }
  chunks.push({ start, content: markdown.slice(start) });
  return chunks;
}
