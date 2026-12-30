import { isFenceClose, readFenceOpen } from './markdownCarousel.js';

export interface ChatQuote {
  text: string;
  sourcePath?: string;
  startLine?: number;
  endLine?: number;
}

export type ChatQuoteSegment =
  | { kind: 'text'; text: string }
  | { kind: 'quote'; quote: ChatQuote };

const SOURCE_LINE_PREFIX = '— source: ';

const QUOTE_BLOCK_MARKER = '<!-- cindy-composer-quote -->';
const QUOTE_BLOCK_MARKER_LINE = `> ${QUOTE_BLOCK_MARKER}`;

export function stripChatQuoteMarkerLines(content: string): string {
  return content
    .split('\n')
    .filter((line) => line.trimStart() !== QUOTE_BLOCK_MARKER_LINE)
    .join('\n');
}

interface ScannedQuoteBlock {
  start: number;
  markerLine: string;
  encoded: boolean;
  key: string;
}

function splitQuoteLines(text: string): string[] {
  return text.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
}

function isBlockquoteLine(line: string | undefined, indent: string): boolean {
  if (line === undefined) return false;
  const prefix = `${indent}>`;
  return line === prefix || line.startsWith(`${prefix} `);
}

function lineBlockquoteIndent(line: string): string | null {
  const trimmed = line.trimStart();
  if (trimmed === QUOTE_BLOCK_MARKER_LINE) return null;
  if (trimmed === '>' || trimmed.startsWith('> ')) {
    return line.slice(0, line.length - trimmed.length);
  }
  return null;
}

function fencedLineIndexes(lines: readonly string[]): ReadonlySet<number> {
  const fenced = new Set<number>();
  let fence: ReturnType<typeof readFenceOpen> = null;
  lines.forEach((line, index) => {
    if (!fence) {
      fence = readFenceOpen(line);
      return;
    }
    fenced.add(index);
    if (isFenceClose(line, fence.char, fence.len)) fence = null;
  });
  return fenced;
}

function scanQuoteBlocks(
  lines: readonly string[],
  allowLegacyLeading: boolean,
  fenced = fencedLineIndexes(lines),
): ScannedQuoteBlock[] {
  const blocks: ScannedQuoteBlock[] = [];
  let legacyAllowed = allowLegacyLeading;
  let index = 0;

  while (index < lines.length) {
    const line = lines[index];
    const trimmed = line.trimStart();
    const marked = trimmed === QUOTE_BLOCK_MARKER_LINE;
    const indent = marked ? line.slice(0, line.length - trimmed.length) : lineBlockquoteIndent(line);
    if (indent === null) {
      if (line !== '') legacyAllowed = false;
      index += 1;
      continue;
    }

    const legacyLeading = !marked && legacyAllowed && line.startsWith('> ');
    const encoded = marked || legacyLeading;
    const markerLine = marked ? line : `${indent}${QUOTE_BLOCK_MARKER_LINE}`;
    if (marked || !legacyLeading) legacyAllowed = false;
    if (marked) index += 1;

    const start = index;
    const blockLines: string[] = [];
    while (
      index < lines.length &&
      lines[index].trimStart() !== QUOTE_BLOCK_MARKER_LINE &&
      isBlockquoteLine(lines[index], indent)
    ) {
      blockLines.push(lines[index]);
      index += 1;
    }
    if (blockLines.length > 0) {
      const key = `${fenced.has(start) ? 'code' : 'text'}\n${blockLines.join('\n')}`;
      blocks.push({ start, markerLine, encoded, key });
    }
  }

  return blocks;
}

export function restoreEncodedChatQuotes(
  originalWireText: string,
  editedVisibleText: string,
  fencedLines?: { original: ReadonlySet<number>; edited: ReadonlySet<number> },
): { text: string; quotesEncoded: boolean } {
  const editedLines = splitQuoteLines(editedVisibleText);
  if (editedLines.some((line) => line.trimStart() === QUOTE_BLOCK_MARKER_LINE)) {
    return { text: editedVisibleText, quotesEncoded: false };
  }

  const originalBlocks = scanQuoteBlocks(
    splitQuoteLines(originalWireText),
    !originalWireText.includes(QUOTE_BLOCK_MARKER_LINE),
    fencedLines?.original,
  );
  const plainKeys = new Set<string>();
  const encodedCount = new Map<string, number>();
  const markerByKey = new Map<string, string>();
  for (const block of originalBlocks) {
    if (block.encoded) {
      encodedCount.set(block.key, (encodedCount.get(block.key) ?? 0) + 1);
      if (!markerByKey.has(block.key)) markerByKey.set(block.key, block.markerLine);
    } else {
      plainKeys.add(block.key);
    }
  }
  if (encodedCount.size === 0) {
    return { text: editedVisibleText, quotesEncoded: false };
  }

  const editedBlocks = scanQuoteBlocks(editedLines, false, fencedLines?.edited);
  const editedCount = new Map<string, number>();
  for (const block of editedBlocks) {
    editedCount.set(block.key, (editedCount.get(block.key) ?? 0) + 1);
  }

  const markerInsertions = new Map<number, string>();
  for (const block of editedBlocks) {
    if (plainKeys.has(block.key)) continue;
    const originalTotal = encodedCount.get(block.key) ?? 0;
    if (originalTotal === 0 || (editedCount.get(block.key) ?? 0) > originalTotal) continue;
    markerInsertions.set(block.start, markerByKey.get(block.key) ?? block.markerLine);
  }

  if (markerInsertions.size === 0) {
    return { text: editedVisibleText, quotesEncoded: false };
  }

  const rebuilt: string[] = [];
  const markerEnd = editedVisibleText.includes('\r\n') ? '\r' : '';
  editedVisibleText.split('\n').forEach((line, index) => {
    const markerLine = markerInsertions.get(index);
    if (markerLine !== undefined) rebuilt.push(`${markerLine}${markerEnd}`);
    rebuilt.push(line);
  });
  return { text: rebuilt.join('\n'), quotesEncoded: true };
}

function isValidLine(line: number | undefined): line is number {
  return typeof line === 'number' && Number.isInteger(line) && line > 0;
}

function formatSourceLine(q: ChatQuote): string | null {
  if (!q.sourcePath) return null;
  if (!isValidLine(q.startLine)) return q.sourcePath;
  const endLine = isValidLine(q.endLine) && q.endLine >= q.startLine ? q.endLine : q.startLine;
  return endLine === q.startLine
    ? `${q.sourcePath}#L${q.startLine}`
    : `${q.sourcePath}#L${q.startLine}-L${endLine}`;
}

function parseSourceLine(raw: string): Omit<ChatQuote, 'text'> {
  const match = raw.match(/^(.*)#L(\d+)(?:-L(\d+))?$/);
  if (!match) return { sourcePath: raw };
  const sourcePath = match[1];
  const startLine = Number(match[2]);
  const endLine = match[3] ? Number(match[3]) : startLine;
  if (!sourcePath || !isValidLine(startLine) || !isValidLine(endLine)) return { sourcePath: raw };
  return { sourcePath, startLine, endLine: Math.max(startLine, endLine) };
}

function stripOuterNewlines(text: string): string {
  let start = 0;
  while (start < text.length && text[start] === '\n') start += 1;
  let end = text.length;
  while (end > start && text[end - 1] === '\n') end -= 1;
  return text.slice(start, end);
}

export function formatQuoteForSend(quote: ChatQuote): string {
  const lines = stripOuterNewlines(quote.text).split('\n');
  const sourceLine = formatSourceLine(quote);
  if (sourceLine) lines.push(`${SOURCE_LINE_PREFIX}${sourceLine}`);
  return [
    QUOTE_BLOCK_MARKER_LINE,
    ...lines.map((line) => (line ? `> ${line}` : '>')),
  ].join('\n');
}

export function formatQuotesForSend(quotes: readonly ChatQuote[], body: string): string {
  if (quotes.length === 0) return body;
  const block = quotes.map(formatQuoteForSend).join('\n\n');
  return `${block}\n\n${body}`.trimEnd();
}

function quoteFromLines(lines: string[]): ChatQuote {
  const last = lines[lines.length - 1];
  if (last?.startsWith(SOURCE_LINE_PREFIX) && lines.length > 1) {
    return {
      text: lines.slice(0, -1).join('\n'),
      ...parseSourceLine(last.slice(SOURCE_LINE_PREFIX.length)),
    };
  }
  return { text: lines.join('\n') };
}

export function parseChatQuoteSegments(
  content: string,
): ChatQuoteSegment[] {
  if (!content.includes('> ')) {
    return content ? [{ kind: 'text', text: content }] : [];
  }

  const lines = content.split('\n');
  const segments: ChatQuoteSegment[] = [];
  let textLines: string[] = [];

  const flushText = ({ beforeQuote }: { beforeQuote: boolean }) => {
    const followsQuote = segments[segments.length - 1]?.kind === 'quote';
    const pending = textLines;
    textLines = [];
    if (pending.length === 0) return;

    if (pending.every((line) => line === '')) {
      const structuralEmptyLineCount = followsQuote || beforeQuote ? 1 : 0;
      const preservedLineBreakCount = Math.max(0, pending.length - structuralEmptyLineCount);
      if (preservedLineBreakCount > 0) {
        segments.push({ kind: 'text', text: '\n'.repeat(preservedLineBreakCount) });
      }
      return;
    }

    let start = 0;
    let end = pending.length;
    if (followsQuote && pending[start] === '') start += 1;
    if (beforeQuote && end > start && pending[end - 1] === '') end -= 1;
    const text = pending.slice(start, end).join('\n');
    if (text) {
      segments.push({ kind: 'text', text });
    }
  };

  const hasExplicitMarkers = content.includes(QUOTE_BLOCK_MARKER_LINE);
  let allowLegacyLeadingQuotes = !hasExplicitMarkers;
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    const markerIndent =
      line.trimStart() === QUOTE_BLOCK_MARKER_LINE
        ? line.slice(0, line.length - line.trimStart().length)
        : null;
    const marked = markerIndent !== null;
    const legacyLeading = allowLegacyLeadingQuotes && line.startsWith('> ');
    if (!marked && !legacyLeading) {
      textLines.push(line);
      if (line !== '') allowLegacyLeadingQuotes = false;
      index += 1;
      continue;
    }

    flushText({ beforeQuote: true });
    if (marked) {
      allowLegacyLeadingQuotes = false;
      index += 1;
    }
    const quoteLines: string[] = [];
    while (index < lines.length) {
      const quoteLine = lines[index];
      const quotePrefix = `${markerIndent ?? ''}>`;
      if (quoteLine.startsWith(`${quotePrefix} `)) {
        quoteLines.push(quoteLine.slice(quotePrefix.length + 1));
        index += 1;
        continue;
      }
      if (quoteLine === quotePrefix) {
        quoteLines.push('');
        index += 1;
        continue;
      }
      break;
    }
    segments.push({ kind: 'quote', quote: quoteFromLines(quoteLines) });
  }

  flushText({ beforeQuote: false });
  return segments;
}

export function joinChatQuoteTextSegments(segments: readonly ChatQuoteSegment[]): string {
  let body = '';
  let hasTextSegment = false;
  for (const segment of segments) {
    if (segment.kind !== 'text') continue;
    if (!hasTextSegment) {
      body = segment.text;
      hasTextSegment = true;
      continue;
    }

    let trailingNewlines = 0;
    for (let index = body.length - 1; index >= 0 && trailingNewlines < 2; index -= 1) {
      if (body[index] !== '\n') break;
      trailingNewlines += 1;
    }
    let leadingNewlines = 0;
    for (let index = 0; index < segment.text.length && leadingNewlines < 2; index += 1) {
      if (segment.text[index] !== '\n') break;
      leadingNewlines += 1;
    }
    body += '\n'.repeat(Math.max(0, 2 - trailingNewlines - leadingNewlines));
    body += segment.text;
  }
  return body;
}

export function parseLeadingBlockquotes(content: string): {
  quotes: ChatQuote[];
  body: string;
} {
  if (!content.startsWith('> ')) {
    return { quotes: [], body: content };
  }
  const lines = content.split('\n');
  const quotes: ChatQuote[] = [];
  let current: string[] = [];
  let markerConsumedForCurrent = false;

  const flush = () => {
    if (current.length === 0) return;
    quotes.push(quoteFromLines(current));
    current = [];
    markerConsumedForCurrent = false;
  };

  let i = 0;
  for (; i < lines.length; i++) {
    const line = lines[i];
    if (
      line === QUOTE_BLOCK_MARKER_LINE &&
      current.length === 0 &&
      !markerConsumedForCurrent
    ) {
      markerConsumedForCurrent = true;
      continue;
    }
    if (line.startsWith('> ')) {
      current.push(line.slice(2));
      continue;
    }
    if (line === '>') {
      current.push('');
      continue;
    }
    if (line === '' && current.length > 0 && lines[i + 1]?.startsWith('> ')) {
      flush();
      continue;
    }
    break;
  }
  flush();
  const body = lines.slice(i).join('\n').replace(/^\n+/, '');
  return { quotes, body };
}

export function quoteSourceBasename(sourcePath: string): string {
  return sourcePath.split(/[\\/]/).filter(Boolean).pop() ?? sourcePath;
}

export function quoteSourceLineRangeLabel(quote: ChatQuote): string | null {
  if (!isValidLine(quote.startLine)) return null;
  const endLine =
    isValidLine(quote.endLine) && quote.endLine >= quote.startLine
      ? quote.endLine
      : quote.startLine;
  return endLine === quote.startLine ? `L${quote.startLine}` : `L${quote.startLine}-L${endLine}`;
}

export function quoteSourceDisplayLabel(quote: ChatQuote): string | null {
  if (!quote.sourcePath) return null;
  const lineLabel = quoteSourceLineRangeLabel(quote);
  return `${quoteSourceBasename(quote.sourcePath)}${lineLabel ? `:${lineLabel}` : ''}`;
}
