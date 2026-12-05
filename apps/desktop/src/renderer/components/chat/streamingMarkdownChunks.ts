import { unicodeListMarkerAtStart } from './remarkUnicodeListMarkers';

export interface StreamingMarkdownChunk {
  /** 原文中的稳定起点，可直接作为 React key 与淡入状态分片 key。 */
  start: number;
  content: string;
}

function isTopLevelContinuation(line: string): boolean {
  return (
    /^[\t ]/.test(line) ||
    /^[-+*][\t ]+/.test(line) ||
    unicodeListMarkerAtStart.test(line) ||
    /^\d{1,9}[.)][\t ]+/.test(line) ||
    line.startsWith('>')
  );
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
const POTENTIAL_HTML_BLOCK_LINE_RE =
  /^ {0,3}<(?:!--|\?|!\[CDATA\[|![A-Za-z]|\/?[A-Za-z][A-Za-z0-9-]*(?:[\t />]|$))/;

/**
 * 多个标题不再强制整篇解析：流式期间标题 id 不在分片内各自计算，而是渲染后按
 * 文档顺序统一分配（streamingHeadingIds.ts），与整篇解析的去重结果一致。
 *
 * 缩进的围栏可能是列表中的闭围栏，也可能是顶层开围栏。遇到歧义后不再
 * 跳过后续行，避免把真实的链接定义或 HTML 块误当成代码。
 */
function needsWholeDocumentContext(markdown: string): boolean {
  let fence: FenceState | null = null;
  let canSkipFencedContent = true;
  let lineStart = 0;
  while (lineStart <= markdown.length) {
    const newlineIndex = markdown.indexOf('\n', lineStart);
    const lineEnd = newlineIndex === -1 ? markdown.length : newlineIndex;
    const line = markdown.slice(lineStart, lineEnd).replace(/\r$/, '');
    const fenceRun = canSkipFencedContent ? readFenceRun(line) : null;
    if (fenceRun) {
      if (!fence) {
        if (!(fenceRun.marker === '`' && fenceRun.rest.includes('`'))) {
          if (line.startsWith(fenceRun.marker)) fence = fenceRun;
          else canSkipFencedContent = false;
        }
      } else if (
        fenceRun.marker === fence.marker &&
        fenceRun.length >= fence.length &&
        fenceRun.rest.trim().length === 0
      ) {
        fence = null;
      }
    } else if (!fence) {
      if (GLOBAL_MARKDOWN_DEF_LINE_RE.test(line) || POTENTIAL_HTML_BLOCK_LINE_RE.test(line)) {
        return true;
      }
    }
    if (newlineIndex === -1) break;
    lineStart = newlineIndex + 1;
  }
  return false;
}

export const STREAMING_MARKDOWN_THROTTLE_BASE_MS = 100;
export const STREAMING_MARKDOWN_THROTTLE_MAX_MS = 400;

/**
 * Choose a bounded stream update interval from the amount of Markdown work.
 *
 * Documents with reference definitions or raw HTML stay one ReactMarkdown tree
 * so they keep their document-wide context.
 * Increasing the interval for those expensive trees reduces repeated parse /
 * highlight work without changing the rendered source or chunk boundaries.
 * The caller still flushes the latest value when streaming ends.
 */
export function getStreamingMarkdownThrottleInterval(markdown: string): number {
  const length = markdown.length;
  let interval = STREAMING_MARKDOWN_THROTTLE_BASE_MS;

  if (length > 12_000) interval = 125;
  if (length > 32_000) interval = 175;
  if (length > 80_000) interval = 250;
  if (length > 160_000) interval = 325;
  if (length > 320_000) interval = STREAMING_MARKDOWN_THROTTLE_MAX_MS;

  // Length is intentionally the only signal here. This function runs on
  // every incoming token before the throttle can coalesce it; scanning for
  // headings or HTML at that point would recreate the O(n) work we are trying
  // to avoid. The length buckets conservatively cover long multi-heading,
  // fenced-code, and HTML-heavy documents alike.
  return Math.min(interval, STREAMING_MARKDOWN_THROTTLE_MAX_MS);
}

/**
 * 把流式 Markdown 切成已经封口的顶层前缀块与仍在增长的尾块。
 *
 * 分界只落在代码围栏 / directive 外的空行，并且下一条非空行必须是新的顶层块；
 * 缩进、列表和引用的续行不会被拆开。这样已封口块可由 React.memo 永久复用，
 * 后续 token 只会让最后一个块重新走 Markdown 解析。
 */
export function splitStreamingMarkdownChunks(markdown: string): StreamingMarkdownChunk[] {
  if (
    (!markdown.includes('\n\n') && !markdown.includes('\r\n\r\n')) ||
    needsWholeDocumentContext(markdown)
  ) {
    return [{ start: 0, content: markdown }];
  }

  const boundaries: number[] = [];
  let pendingBoundary: number | null = null;
  let fence: FenceState | null = null;
  let mathBlock = false;
  let directiveDepth = 0;
  let lineStart = 0;

  while (lineStart <= markdown.length) {
    const newlineIndex = markdown.indexOf('\n', lineStart);
    const lineEnd = newlineIndex === -1 ? markdown.length : newlineIndex;
    const nextLineStart = newlineIndex === -1 ? markdown.length : newlineIndex + 1;
    const line = markdown.slice(lineStart, lineEnd).replace(/\r$/, '');
    const trimmedLine = line.trimStart();

    if (pendingBoundary !== null && trimmedLine.length > 0) {
      if (!isTopLevelContinuation(line)) boundaries.push(pendingBoundary);
      pendingBoundary = null;
    }

    const fenceRun = readFenceRun(line);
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
    } else if (!fence && directiveDepth === 0 && /^ {0,3}\$\$[\t ]*$/.test(line)) {
      mathBlock = !mathBlock;
    } else if (!fence && !mathBlock && isDirectiveOpen(trimmedLine)) {
      directiveDepth += 1;
    } else if (!fence && !mathBlock && directiveDepth > 0 && isDirectiveClose(trimmedLine)) {
      directiveDepth -= 1;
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
