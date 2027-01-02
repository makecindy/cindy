import { richAnswerText } from '@cindy/maker-shared/rich-answer';
import { normalizeMathDelimiters } from '@cindy/maker-shared/math-markdown';
import { isCarouselFenceLanguage, splitCarouselSlides } from '@cindy/maker-shared/markdown-carousel';
import { isSvgFenceLanguage } from '@cindy/maker-shared/svg-to-rich-vector';
import {
  BARE_HTTP_URL_RE_SOURCE,
  clipBareHttpAutolinkText,
  markdownWrapMarkerFromPrefix,
} from '@cindy/maker-shared/url-text-boundary';
import {
  classifyChatPathLinkTarget,
  findBareFilePathMatch,
} from '@/session/chatPathCandidate';
import { DEEP_LINK_SCHEME_GROUP, unescapeMarkdownLabelBrackets } from '@/session/sessionLinks';
import i18n from 'i18next';
import { createMarkdownRegexSearch } from './markdownRegexSearch';
import { isMobileMarkdownImageDirectUrl, normalizeImageUrlScheme, SAFE_IMAGE_SRC_RE } from './markdownImageSource';
export { isMobileMarkdownImageDirectUrl, mobileMarkdownImageUrlForWorkdir, mobileMarkdownManagedImagePreviewUrl } from './markdownImageSource';

export type MobileMarkdownInlineMark = 'strong' | 'emphasis' | 'strikethrough';

export type MobileMarkdownInline = (
  | { type: 'text'; text: string }
  | { type: 'break'; text: '\n' }
  | { type: 'link'; text: string; url: string; bare?: true; managedMediaKind?: 'video' }
  | { type: 'strong'; text: string }
  | { type: 'emphasis'; text: string }
  | { type: 'code'; text: string }
  | { type: 'strikethrough'; text: string }
  | { type: 'math'; text: string }
  | MobileMarkdownImageInline
) & { marks?: MobileMarkdownInlineMark[] };

export interface MobileMarkdownImageInline {
  type: 'image';
  alt: string;
  url: string;
  width?: number;
  height?: number;
}

export interface MobileMarkdownTableRow {
  key: string;
  cells: MobileMarkdownInline[][];
}

export type MobileMarkdownBlock =
  | { type: 'paragraph'; key: string; srcLine?: number; inlines: MobileMarkdownInline[] }
  | { type: 'heading'; key: string; srcLine?: number; level: number; inlines: MobileMarkdownInline[] }
  | { type: 'blockquote'; key: string; srcLine?: number; inlines: MobileMarkdownInline[] }
  | { type: 'list_item'; key: string; srcLine?: number; ordered: boolean; marker: string; depth?: number; checked?: boolean; inlines: MobileMarkdownInline[] }
  | { type: 'table'; key: string; srcLine?: number; header: MobileMarkdownInline[][]; rows: MobileMarkdownTableRow[] }
  | { type: 'mermaid'; key: string; srcLine?: number; text: string }
  | { type: 'svg'; key: string; srcLine?: number; language?: string; text: string }
  | { type: 'math'; key: string; srcLine?: number; text: string }
  | { type: 'carousel'; key: string; srcLine?: number; slides: MobileMarkdownBlock[][]; raw: string }
  | { type: 'code'; key: string; srcLine?: number; language?: string; text: string };

export function mobileMarkdownTableToTsv(table: Extract<MobileMarkdownBlock, { type: 'table' }>): string {
  const rows = [table.header, ...table.rows.map(row => row.cells)];
  const columns = Math.max(...rows.map(row => row.length));
  return rows.map(row => Array.from({ length: columns }, (_, index) =>
    (row[index] ?? []).map(inline => inline.type === 'image' ? inline.alt : inline.text)
      .join('').replace(/[\t\r\n]+/g, ' '),
  ).join('\t')).join('\n');
}

export function mobileMarkdownPreviewText(markdown: string): string {
  const inlineText = (inlines: MobileMarkdownInline[]) => inlines.map(inline => inline.type === 'image' ? inline.alt : inline.text).join('');
  const blockText = (block: MobileMarkdownBlock): string => {
    if ('inlines' in block) return inlineText(block.inlines);
    if (block.type === 'table') return [...block.header, ...block.rows.flatMap(row => row.cells)].map(inlineText).join(' ');
    if (block.type === 'carousel') return block.slides.flatMap(slide => slide.map(blockText)).join(' ');
    return block.text;
  };
  return parseMobileMarkdown(richAnswerText(markdown)).map(blockText).join(' ').replace(/\s+/gu, ' ').trim();
}

export interface ParseMobileMarkdownOptions {
  srcLines?: boolean;
  lineOffset?: number;
  blockIndexOffset?: number;
  charOffset?: number;
  sourceIsNormalized?: boolean;
  listIndents?: readonly number[];
  previous?: MobileMarkdownParseResult;
  insideCarousel?: boolean;
  allowLocalHtmlImages?: boolean;
}

export interface MobileMarkdownBlockRange {
  startLine: number;
  endLineExclusive: number;
}

export interface MobileMarkdownParseCheckpoint {
  charOffset: number;
  lineIndex: number;
  blockCount: number;
  listIndents?: readonly number[];
}

export interface MobileMarkdownParseResult {
  source: string;
  blocks: MobileMarkdownBlock[];
  ranges: MobileMarkdownBlockRange[];
  checkpoints: MobileMarkdownParseCheckpoint[];
  incremental: boolean;
  reusedBlockCount: number;
  parsedSourceUtf16Length: number;
  reusedInlineUtf16Length?: number;
}

interface ParagraphInlineSnapshot {
  source: string;
  safeOffset: number;
  stable: MobileMarkdownInline[];
}

const paragraphInlineSnapshots = new WeakMap<MobileMarkdownBlock, ParagraphInlineSnapshot>();

function safeParagraphInlineEnd(input: string, from: number): number {
  const atom = /(?:[\p{L}\p{N},，。;；、=+\-]+|\s+|\*\*[\p{L}\p{N} ,，。;；、=+\-]+\*\*|`[\p{L}\p{N} ,，。;；、=+\-]+`)/uy;
  let cursor = from;
  let safe = from;
  while (cursor < input.length) {
    atom.lastIndex = cursor;
    const match = atom.exec(input);
    if (!match) break;
    cursor = atom.lastIndex;
    if (/\s$/.test(match[0])) safe = cursor;
  }
  return safe;
}

function joinParagraphInlines(left: MobileMarkdownInline[], right: MobileMarkdownInline[]): MobileMarkdownInline[] {
  const end = left.at(-1);
  const start = right[0];
  if (end?.type === 'text' && !end.marks && start?.type === 'text' && !start.marks) {
    return [...left.slice(0, -1), { type: 'text', text: end.text + start.text }, ...right.slice(1)];
  }
  return [...left, ...right];
}

interface ParsedTableBlock {
  header: string[];
  rows: Array<{ lineIndex: number; cells: string[] }>;
  endIndex: number;
}

interface CodeFenceState {
  language?: string;
  lines: string[];
  start: number;
  marker: '`' | '~';
  markerLength: number;
  indent: string;
}

interface ParsedOpeningCodeFence {
  language?: string;
  marker: '`' | '~';
  markerLength: number;
  indent: string;
}

function leadingIndentColumns(line: string): number {
  let columns = 0;
  for (const character of line) {
    if (character === '\t') columns += 4 - columns % 4;
    else if (character === ' ') columns += 1;
    else break;
  }
  return columns;
}

export function parseMobileMarkdown(
  input: string,
  options?: ParseMobileMarkdownOptions,
): MobileMarkdownBlock[] {
  return parseMobileMarkdownDocument(input, options).blocks;
}

export function parseMobileMarkdownDocument(
  input: string,
  options?: ParseMobileMarkdownOptions,
): MobileMarkdownParseResult {
  const withSrc = options?.srcLines === true;
  const lineOffset = options?.lineOffset ?? 0;
  const blockIndexOffset = options?.blockIndexOffset ?? 0;
  const charOffset = options?.charOffset ?? 0;
  const source = options?.sourceIsNormalized === true ? input : input.replace(/\r\n/g, '\n');
  const normalized = options?.sourceIsNormalized === true
    ? source
    : normalizeMathDelimiters(source, { preserveLineCount: withSrc });
  const lines = normalized.split('\n');
  const blocks: MobileMarkdownBlock[] = [];
  const ranges: MobileMarkdownBlockRange[] = [];
  let previousParagraphs: Map<number, ParagraphInlineSnapshot> | undefined;
  const previousParagraphSnapshot = (startLine: number): ParagraphInlineSnapshot | undefined => {
    if (!previousParagraphs) {
      previousParagraphs = new Map();
      const previous = options?.previous;
      if (previous) {
        for (let index = Math.max(0, blockIndexOffset); index < previous.blocks.length; index += 1) {
          const snapshot = paragraphInlineSnapshots.get(previous.blocks[index]);
          if (snapshot) previousParagraphs.set(previous.ranges[index].startLine, snapshot);
        }
      }
    }
    return previousParagraphs.get(startLine);
  };
  let reusedInlineUtf16Length = 0;
  const listIndents = [...(options?.listIndents ?? [])];
  const checkpoints: MobileMarkdownParseCheckpoint[] = [{
    charOffset,
    lineIndex: lineOffset,
    blockCount: blockIndexOffset,
    ...(listIndents.length ? { listIndents: [...listIndents] } : {}),
  }];
  const lineNumber = (index: number) => lineOffset + index;
  const blockNumber = () => blockIndexOffset + blocks.length;
  const lineEndOffsets: number[] = [];
  let sourceOffset = charOffset;
  for (let index = 0; index < lines.length; index += 1) {
    sourceOffset += lines[index].length;
    if (index < lines.length - 1) sourceOffset += 1;
    lineEndOffsets[index] = sourceOffset;
  }
  const lineEndOffset = (index: number): number => (
    lineEndOffsets[Math.max(0, Math.min(index, lineEndOffsets.length - 1))] ?? charOffset
  );
  const pushBlock = (
    block: MobileMarkdownBlock,
    startLine: number,
    endLineExclusive: number,
  ): void => {
    if (block.type !== 'list_item' && listIndents.length) {
      const contextEnd = block.type === 'code' || block.type === 'mermaid' || block.type === 'svg' || block.type === 'math' || block.type === 'carousel'
        ? startLine + 1
        : endLineExclusive;
      let indent = Infinity;
      for (let line = startLine; line < contextEnd; line++) {
        if (lines[line]?.trim()) indent = Math.min(indent, leadingIndentColumns(lines[line]));
      }
      while (listIndents.length && listIndents[listIndents.length - 1] >= indent) listIndents.pop();
    }
    blocks.push(block);
    ranges.push({
      startLine: lineNumber(startLine),
      endLineExclusive: lineNumber(endLineExclusive),
    });
  };
  let paragraph: string[] = [];
  let code: CodeFenceState | null = null;
  let math: { lines: string[]; start: number; openingLine?: string } | null = null;
  let inHtmlComment = false;
  let paragraphStartsInComment = false;
  let paragraphStart = 0;

  const allowLocalHtmlImages = options?.allowLocalHtmlImages === true;

  const flushParagraph = (lineIndex: number) => {
    const text = paragraph.join('\n').trim();
    paragraph = [];
    if (!text) return;
    let snapshot: ParagraphInlineSnapshot | undefined;
    let inlines: MobileMarkdownInline[];
    const imageOnlyParagraph = !paragraphStartsInComment
      ? parseImageOnlyHtmlParagraph(text, allowLocalHtmlImages)
      : null;
    if (imageOnlyParagraph) {
      inlines = imageOnlyParagraph;
    } else if (!paragraphStartsInComment && !allowLocalHtmlImages && text.length >= 1024) {
      const previous = previousParagraphSnapshot(lineNumber(paragraphStart));
      const retained = previous && text.startsWith(previous.source) ? previous : undefined;
      const from = retained?.safeOffset ?? 0;
      const safeOffset = safeParagraphInlineEnd(text, from);
      const stable = joinParagraphInlines(retained?.stable ?? [],
        safeOffset > from ? parseMobileMarkdownInlines(text.slice(from, safeOffset)) : []);
      inlines = joinParagraphInlines(stable,
        safeOffset < text.length ? parseMobileMarkdownInlines(text.slice(safeOffset)) : []);
      snapshot = { source: text, safeOffset, stable };
      reusedInlineUtf16Length += from;
    } else {
      inlines = parseMobileMarkdownInlines(text, paragraphStartsInComment, allowLocalHtmlImages);
    }
    const block: MobileMarkdownBlock = {
      type: 'paragraph',
      key: `p:${lineNumber(lineIndex)}:${blockNumber()}`,
      ...(withSrc ? { srcLine: lineNumber(paragraphStart) } : {}),
      inlines,
    };
    if (snapshot) paragraphInlineSnapshots.set(block, snapshot);
    pushBlock(block, paragraphStart, lineIndex);
  };

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (code) {
      if (isClosingCodeFence(line, code)) {
        pushBlock(
          buildCodeBlock(code, blockNumber(), withSrc, lineOffset, true, options?.insideCarousel === true, allowLocalHtmlImages),
          code.start,
          index + 1,
        );
        code = null;
        checkpoints.push({
          charOffset: lineEndOffset(index),
          lineIndex: lineNumber(index + 1),
          blockCount: blockNumber(),
          ...(listIndents.length ? { listIndents: [...listIndents] } : {}),
        });
      } else {
        code.lines.push(stripCodeFenceIndent(line, code.indent));
      }
      continue;
    }

    if (math) {
      const mathClosingTrimmed = line.trimEnd();
      const closesMathFence = mathClosingTrimmed.trim() === '$$'
        || (
          mathClosingTrimmed.endsWith('$$')
          && !isBackslashEscaped(mathClosingTrimmed, mathClosingTrimmed.length - 2)
          && !mathClosingTrimmed.slice(0, -2).includes('$$')
        );
      if (closesMathFence) {
        const trailingContent = mathClosingTrimmed.trim() === '$$'
          ? ''
          : mathClosingTrimmed.slice(0, -2);
        const collectedLines = trailingContent.trim()
          ? [...math.lines, trailingContent]
          : math.lines;
        const mathText = collectedLines.join('\n').trim();
        if (mathText) {
          pushBlock(
            buildMathBlock(mathText, math.start, blockNumber(), withSrc, lineOffset),
            math.start,
            index + 1,
          );
          checkpoints.push({
            charOffset: lineEndOffset(index),
            lineIndex: lineNumber(index + 1),
            blockCount: blockNumber(),
            ...(listIndents.length ? { listIndents: [...listIndents] } : {}),
          });
        } else {
          paragraphStart = math.start;
          paragraphStartsInComment = false;
          paragraph = [math.openingLine ?? '$$', ...math.lines, line];
          flushParagraph(index + 1);
        }
        math = null;
      } else {
        math.lines.push(line);
      }
      continue;
    }

    const fence = parseOpeningCodeFence(line);
    if (fence) {
      flushParagraph(index);
      code = {
        language: fence.language,
        lines: [],
        start: index,
        marker: fence.marker,
        markerLength: fence.markerLength,
        indent: fence.indent,
      };
      continue;
    }

    const mathTrimmed = line.trim();
    const singleLineMath = mathTrimmed.match(/^\$\$((?:(?!\$\$).)+)\$\$$/);
    if (singleLineMath && singleLineMath[1].trim()) {
      flushParagraph(index);
      pushBlock(
        buildMathBlock(singleLineMath[1], index, blockNumber(), withSrc, lineOffset),
        index,
        index + 1,
      );
      continue;
    }
    if (mathTrimmed === '$$' || (mathTrimmed.startsWith('$$') && !mathTrimmed.slice(2).includes('$$'))) {
      flushParagraph(index);
      const firstBody = mathTrimmed.slice(2).trimStart();
      math = {
        lines: firstBody ? [firstBody] : [],
        start: index,
        openingLine: mathTrimmed === '$$' ? undefined : line,
      };
      continue;
    }

    if (!line.trim()) {
      flushParagraph(index);
      if (!inHtmlComment && paragraph.length === 0 && index < lines.length - 1) {
        checkpoints.push({
          charOffset: lineEndOffset(index),
          lineIndex: lineNumber(index + 1),
          blockCount: blockNumber(),
          ...(listIndents.length ? { listIndents: [...listIndents] } : {}),
        });
      }
      continue;
    }

    const lineStartsInComment = inHtmlComment;
    inHtmlComment = advanceHtmlCommentState(line, inHtmlComment);

    const heading = line.match(/^(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/);
    if (heading) {
      flushParagraph(index);
      pushBlock({
        type: 'heading',
        key: `h:${lineNumber(index)}:${blockNumber()}`,
        ...(withSrc ? { srcLine: lineNumber(index) } : {}),
        level: heading[1].length,
        inlines: parseMobileMarkdownInlines(heading[2].trim(), lineStartsInComment, allowLocalHtmlImages),
      }, index, index + 1);
      continue;
    }

    if (/^\s*>\s?/.test(line)) {
      flushParagraph(index);
      const quoteStart = index;
      const quoteLines: string[] = [];
      while (index < lines.length && /^\s*>\s?/.test(lines[index])) {
        if (index > quoteStart) inHtmlComment = advanceHtmlCommentState(lines[index], inHtmlComment);
        quoteLines.push(lines[index].replace(/^\s*>\s?/, ''));
        index += 1;
      }
      index -= 1;
      pushBlock({
        type: 'blockquote',
        key: `quote:${lineNumber(quoteStart)}:${blockNumber()}`,
        ...(withSrc ? { srcLine: lineNumber(quoteStart) } : {}),
        inlines: parseMobileMarkdownInlines(quoteLines.join('\n').trim(), lineStartsInComment, allowLocalHtmlImages),
      }, quoteStart, index + 1);
      continue;
    }

    const table = parseTableBlock(lines, index);
    if (table) {
      flushParagraph(index);
      const tableStart = index;
      const parseCellsWithCommentState = (cells: readonly string[], rowState: boolean) => {
        let cellState = rowState;
        return cells.map((cell) => {
          const parsed = parseInlines(cell, cellState, false, allowLocalHtmlImages, true);
          cellState = advanceHtmlCommentState(cell, cellState);
          return parsed;
        });
      };
      const rowStartsInComment = new Map<number, boolean>();
      for (let consumed = index + 1; consumed <= table.endIndex; consumed += 1) {
        rowStartsInComment.set(consumed, inHtmlComment);
        inHtmlComment = advanceHtmlCommentState(lines[consumed], inHtmlComment);
      }
      const header = parseCellsWithCommentState(table.header, lineStartsInComment);
      const rows = table.rows.map((row, rowIndex): MobileMarkdownTableRow => ({
        key: `tr:${lineNumber(row.lineIndex)}:${rowIndex}`,
        cells: parseCellsWithCommentState(row.cells, rowStartsInComment.get(row.lineIndex) ?? lineStartsInComment),
      }));
      index = table.endIndex;
      pushBlock({
        type: 'table',
        key: `table:${lineNumber(tableStart)}:${blockNumber()}`,
        ...(withSrc ? { srcLine: lineNumber(tableStart) } : {}),
        header,
        rows,
      }, tableStart, table.endIndex + 1);
      const followingLine = lines[index + 1];
      if (!inHtmlComment && index + 2 < lines.length && followingLine?.trim() && !followingLine.includes('|')) {
        checkpoints.push({
          charOffset: lineEndOffset(index),
          lineIndex: lineNumber(index + 1),
          blockCount: blockNumber(),
          ...(listIndents.length ? { listIndents: [...listIndents] } : {}),
        });
      }
      continue;
    }

    const list = line.match(/^(\s*)([-*]|\d+[.)])\s+(.+)$/);
    if (list) {
      flushParagraph(index);
      const indent = leadingIndentColumns(list[1]);
      while (listIndents.length && listIndents[listIndents.length - 1] > indent) listIndents.pop();
      if (listIndents.at(-1) !== indent) listIndents.push(indent);
      const depth = listIndents.length - 1;
      const marker = list[2];
      const task = list[3].match(/^\[([ xX])\]\s+(.+)$/);
      pushBlock({
        type: 'list_item',
        key: `li:${lineNumber(index)}:${blockNumber()}`,
        ...(withSrc ? { srcLine: lineNumber(index) } : {}),
        ordered: /^\d/.test(marker),
        marker,
        ...(depth ? { depth } : {}),
        checked: task ? task[1].toLowerCase() === 'x' : undefined,
        inlines: parseMobileMarkdownInlines(task ? task[2] : list[3], lineStartsInComment, allowLocalHtmlImages),
      }, index, index + 1);
      continue;
    }

    if (paragraph.length === 0) {
      paragraphStartsInComment = lineStartsInComment;
      paragraphStart = index;
    }
    paragraph.push(line);
  }

  if (code) {
    pushBlock(
      buildCodeBlock(code, blockNumber(), withSrc, lineOffset, false, options?.insideCarousel === true, allowLocalHtmlImages),
      code.start,
      lines.length,
    );
  }
  if (math) {
    paragraphStart = math.start;
    paragraphStartsInComment = false;
    paragraph = math.openingLine !== undefined
      ? [math.openingLine, ...math.lines.slice(math.lines.length > 0 && math.openingLine.trim().slice(2).trimStart() === math.lines[0] ? 1 : 0)]
      : ['$$', ...math.lines];
  }
  flushParagraph(lines.length);
  return {
    source: normalized,
    blocks,
    ranges,
    checkpoints,
    incremental: false,
    reusedBlockCount: 0,
    parsedSourceUtf16Length: normalized.length,
    reusedInlineUtf16Length,
  };
}

const PARSED_DOCUMENT_CACHE_MAX_ENTRIES = 400;
const PARSED_DOCUMENT_CACHE_MAX_UTF16 = 600_000;
const PARSED_DOCUMENT_MAX_ENTRY_UTF16 = 120_000;
const parsedDocumentCache = new Map<string, MobileMarkdownParseResult>();
let parsedDocumentCacheUtf16 = 0;

export function cachedMobileMarkdownDocument(input: string): MobileMarkdownParseResult | undefined {
  const cached = parsedDocumentCache.get(input);
  if (!cached) return undefined;
  parsedDocumentCache.delete(input);
  parsedDocumentCache.set(input, cached);
  return cached;
}

export function rememberMobileMarkdownDocument(input: string, result: MobileMarkdownParseResult): void {
  if (input.length === 0 || input.length > PARSED_DOCUMENT_MAX_ENTRY_UTF16) return;
  const existing = parsedDocumentCache.get(input);
  if (existing) {
    parsedDocumentCache.delete(input);
  } else {
    parsedDocumentCacheUtf16 += input.length;
  }
  parsedDocumentCache.set(input, result);
  while (
    parsedDocumentCache.size > PARSED_DOCUMENT_CACHE_MAX_ENTRIES
    || parsedDocumentCacheUtf16 > PARSED_DOCUMENT_CACHE_MAX_UTF16
  ) {
    const oldest = parsedDocumentCache.keys().next().value;
    if (oldest === undefined) break;
    parsedDocumentCache.delete(oldest);
    parsedDocumentCacheUtf16 -= oldest.length;
  }
}

export function clearMobileMarkdownDocumentCache(): void {
  parsedDocumentCache.clear();
  parsedDocumentCacheUtf16 = 0;
}

export function parseMobileMarkdownIncremental(
  input: string,
  previous?: MobileMarkdownParseResult | null,
): MobileMarkdownParseResult {
  const normalizedInput = normalizeMathDelimiters(input.replace(/\r\n/g, '\n'));

  if (!previous || !normalizedInput.startsWith(previous.source)) {
    return parseMobileMarkdownDocument(input);
  }

  if (hasUnclosedEscapedMathDelimiter(previous.source)
    || hasUnclosedEscapedMathDelimiter(normalizedInput)) {
    return parseMobileMarkdownDocument(input);
  }

  const checkpoint = [...previous.checkpoints]
    .reverse()
    .find((candidate) => (
      candidate.charOffset > 0
      && candidate.charOffset <= previous.source.length
      && candidate.blockCount <= previous.blocks.length
      && !(
        candidate.charOffset === previous.source.length
        && !previous.source.endsWith('\n')
        && normalizedInput[candidate.charOffset] !== '\n'
      )
    ));

  if (!checkpoint) return parseMobileMarkdownDocument(input, { previous });

  let suffixCharOffset = checkpoint.charOffset;
  let suffix = normalizedInput.slice(suffixCharOffset);
  if (
    checkpoint.charOffset === previous.source.length
    && !previous.source.endsWith('\n')
    && suffix.startsWith('\n')
  ) {
    suffix = suffix.slice(1);
    suffixCharOffset += 1;
  }
  const suffixResult = parseMobileMarkdownDocument(
    suffix,
    {
      sourceIsNormalized: true,
      listIndents: checkpoint.listIndents,
      lineOffset: checkpoint.lineIndex,
      blockIndexOffset: checkpoint.blockCount,
      charOffset: suffixCharOffset,
      previous,
    },
  );

  return {
    source: normalizedInput,
    blocks: [
      ...previous.blocks.slice(0, checkpoint.blockCount),
      ...suffixResult.blocks,
    ],
    ranges: [
      ...previous.ranges.slice(0, checkpoint.blockCount),
      ...suffixResult.ranges,
    ],
    checkpoints: [
      ...previous.checkpoints.filter(
        (candidate) => candidate.charOffset < checkpoint.charOffset,
      ),
      ...suffixResult.checkpoints,
    ],
    incremental: true,
    reusedBlockCount: checkpoint.blockCount,
    parsedSourceUtf16Length: suffixResult.parsedSourceUtf16Length,
    reusedInlineUtf16Length: suffixResult.reusedInlineUtf16Length,
  };
}

function hasUnclosedEscapedMathDelimiter(source: string): boolean {
  const openParen = source.lastIndexOf('\\(');
  const closeParen = source.lastIndexOf('\\)');
  const openBracket = source.lastIndexOf('\\[');
  const closeBracket = source.lastIndexOf('\\]');
  return openParen > closeParen || openBracket > closeBracket;
}

function buildMathBlock(
  text: string,
  startLine: number,
  blockIndex: number,
  withSrc: boolean,
  lineOffset = 0,
): MobileMarkdownBlock {
  return {
    type: 'math',
    key: `math:${startLine + lineOffset}:${blockIndex}`,
    ...(withSrc ? { srcLine: startLine + lineOffset } : {}),
    text: text.trim(),
  };
}

const MARKDOWN_IMAGE_HINT_RE = /!\[|<img/i;

export function collectMobileMarkdownImages(
  input: string,
  options?: { allowLocalHtmlImages?: boolean },
): MobileMarkdownImageInline[] {
  if (!MARKDOWN_IMAGE_HINT_RE.test(input)) return [];
  const images: MobileMarkdownImageInline[] = [];
  const visitInlines = (inlines: readonly MobileMarkdownInline[]) => {
    for (const inline of inlines) {
      if (inline.type === 'image') images.push(inline);
    }
  };
  const visitBlocks = (blocks: readonly MobileMarkdownBlock[]) => {
    for (const block of blocks) {
      switch (block.type) {
        case 'paragraph':
        case 'heading':
        case 'blockquote':
        case 'list_item':
          visitInlines(block.inlines);
          break;
        case 'table':
          block.header.forEach(visitInlines);
          block.rows.forEach((row) => row.cells.forEach(visitInlines));
          break;
        case 'carousel':
          block.slides.forEach(visitBlocks);
          break;
        case 'mermaid':
        case 'svg':
        case 'math':
        case 'code':
          break;
      }
    }
  };
  visitBlocks(parseMobileMarkdown(input, options?.allowLocalHtmlImages ? { allowLocalHtmlImages: true } : undefined));
  return images;
}

export type MobileMarkdownTextRunBlock =
  Extract<MobileMarkdownBlock, { type: 'paragraph' | 'heading' | 'list_item' | 'blockquote' }>
  & { textRunContinuation?: boolean };

export type MobileMarkdownBlockGroup =
  | { type: 'text_run'; key: string; blocks: MobileMarkdownTextRunBlock[]; textRunContinuation?: boolean }
  | { type: 'single'; key: string; block: MobileMarkdownBlock };

export interface MobileMarkdownTextRunGroupingOptions {
  includeBlockquotes?: boolean;
  keepCompactQuotedTextTogether?: boolean;
  imageRendersPreview?: (image: MobileMarkdownImageInline) => boolean;
  maxTextRunBlocks?: number;
  maxTextRunUtf16Length?: number;
  maxTextRunInlineFragments?: number;
}

const MOBILE_MARKDOWN_TEXT_RUN_BLOCK_SEPARATOR_UTF16_LENGTH = 2;
const COMPACT_QUOTED_RUN_MAX_BLOCKS = 16;
const COMPACT_QUOTED_RUN_MAX_FRAGMENTS = 32;
const COMPACT_QUOTED_RUN_MAX_UTF16_LENGTH = 256;

function compactQuotedTextRun(
  blocks: readonly MobileMarkdownBlock[],
  options: MobileMarkdownTextRunGroupingOptions | undefined,
  maxUtf16Length: number,
): MobileMarkdownBlockGroup | undefined {
  if (blocks.length > COMPACT_QUOTED_RUN_MAX_BLOCKS
    || !blocks.some(block => block.type === 'blockquote')) return;
  const run: MobileMarkdownTextRunBlock[] = [];
  const maxLength = Math.min(maxUtf16Length, COMPACT_QUOTED_RUN_MAX_UTF16_LENGTH);
  let length = (blocks.length - 1) * MOBILE_MARKDOWN_TEXT_RUN_BLOCK_SEPARATOR_UTF16_LENGTH;
  let fragments = 0;
  for (const block of blocks) {
    if (!isTextRunBlock(block, options)) return;
    fragments += block.inlines.length;
    if (fragments > COMPACT_QUOTED_RUN_MAX_FRAGMENTS) return;
    length += mobileMarkdownTextRunMarker(block).length;
    for (const inline of block.inlines) {
      const text = inline.type === 'image' ? mobileMarkdownImageAltChipText(inline.alt) : inline.text;
      length += text.length;
      if (length > maxLength || /[\r\u2028\u2029]/.test(text)) return;
    }
    run.push(block);
  }
  return { type: 'text_run', key: `run:${run[0].key}`, blocks: run };
}

export const MOBILE_MARKDOWN_IMAGE_ALT_CHIP_MAX_UTF16_LENGTH = 256;

export function groupMobileMarkdownSelectableBlocks(
  blocks: readonly MobileMarkdownBlock[],
  options?: MobileMarkdownTextRunGroupingOptions,
): MobileMarkdownBlockGroup[] {
  const groups: MobileMarkdownBlockGroup[] = [];
  let run: MobileMarkdownTextRunBlock[] = [];
  let runTextLength = 0;
  let runInlineFragmentCount = 0;
  const maxTextRunBlocks = normalizePositiveLimit(options?.maxTextRunBlocks);
  const maxTextRunUtf16Length = normalizePositiveLimit(options?.maxTextRunUtf16Length);
  const maxTextRunInlineFragments = normalizePositiveLimit(options?.maxTextRunInlineFragments);
  const flushRun = () => {
    if (run.length === 0) return;
    groups.push({
      type: 'text_run',
      key: `run:${run[0].key}`,
      blocks: run,
      ...(run[0].textRunContinuation ? { textRunContinuation: true } : {}),
    });
    run = [];
    runTextLength = 0;
    runInlineFragmentCount = 0;
  };
  const appendBlock = (block: MobileMarkdownBlock) => {
    if (!isTextRunBlock(block, options)) {
      flushRun();
      groups.push({ type: 'single', key: block.key, block });
      return;
    }
    for (const chunk of splitOversizedTextRunBlock(
      block,
      maxTextRunUtf16Length,
      maxTextRunInlineFragments,
    )) {
      const blockTextLength = mobileMarkdownTextRunBlockLength(chunk);
      const blockInlineFragmentCount = chunk.inlines.length;
      const separatorLength = run.length > 0 && !chunk.textRunContinuation
        ? MOBILE_MARKDOWN_TEXT_RUN_BLOCK_SEPARATOR_UTF16_LENGTH
        : 0;
      if (
        run.length > 0
        && (
          run.length >= maxTextRunBlocks
          || runTextLength + separatorLength + blockTextLength > maxTextRunUtf16Length
          || runInlineFragmentCount + blockInlineFragmentCount > maxTextRunInlineFragments
        )
      ) {
        flushRun();
      }
      const pushedSeparatorLength = run.length > 0 && !chunk.textRunContinuation
        ? MOBILE_MARKDOWN_TEXT_RUN_BLOCK_SEPARATOR_UTF16_LENGTH
        : 0;
      run.push(chunk);
      runTextLength += pushedSeparatorLength + blockTextLength;
      runInlineFragmentCount += blockInlineFragmentCount;
    }
  };
  const keepCompactQuotedTextTogether = options?.keepCompactQuotedTextTogether && options.includeBlockquotes;
  for (let index = 0; index < blocks.length;) {
    const block = blocks[index]!;
    if (keepCompactQuotedTextTogether && isTextRunBlock(block, options)) {
      let end = index + 1;
      while (end < blocks.length && isTextRunBlock(blocks[end]!, options)) end += 1;
      const compact = compactQuotedTextRun(blocks.slice(index, end), options, maxTextRunUtf16Length);
      if (compact) {
        flushRun();
        groups.push(compact);
        index = end;
        continue;
      }
      for (; index < end; index += 1) {
        const current = blocks[index]!;
        if (current.type === 'blockquote' && current.inlines.length > maxTextRunInlineFragments) {
          const compactQuote = compactQuotedTextRun([current], options, maxTextRunUtf16Length);
          if (compactQuote) {
            flushRun();
            groups.push(compactQuote);
            continue;
          }
        }
        appendBlock(current);
      }
      continue;
    }
    appendBlock(block);
    index += 1;
  }
  flushRun();
  return groups;
}

function isTextRunBlock(
  block: MobileMarkdownBlock,
  options?: MobileMarkdownTextRunGroupingOptions,
): block is MobileMarkdownTextRunBlock {
  if (block.type !== 'paragraph' && block.type !== 'heading' && block.type !== 'list_item'
    && !(block.type === 'blockquote' && options?.includeBlockquotes)) {
    return false;
  }
  return !block.inlines.some(
    (inline) => inline.type === 'image' && (options?.imageRendersPreview?.(inline) ?? isMobileMarkdownImageDirectUrl(inline.url)),
  );
}

function normalizePositiveLimit(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return Number.POSITIVE_INFINITY;
  }
  const normalized = Math.floor(value);
  return normalized > 0 ? normalized : Number.POSITIVE_INFINITY;
}

function mobileMarkdownTextRunBlockLength(block: MobileMarkdownTextRunBlock): number {
  const inlineLength = block.inlines.reduce((total, inline) => total + mobileMarkdownInlineTextLength(inline), 0);
  return inlineLength + mobileMarkdownTextRunMarker(block).length;
}

function mobileMarkdownInlineTextLength(inline: MobileMarkdownInline): number {
  if (inline.type === 'image') {
    return mobileMarkdownImageAltChipText(inline.alt).length;
  }
  return inline.text.length;
}

export function mobileMarkdownImageAltChipText(alt: string): string {
  if (alt.length <= MOBILE_MARKDOWN_IMAGE_ALT_CHIP_MAX_UTF16_LENGTH) return alt;
  const end = safeUtf16SliceEnd(alt, 0, MOBILE_MARKDOWN_IMAGE_ALT_CHIP_MAX_UTF16_LENGTH - 1);
  return `${alt.slice(0, end)}…`;
}

function splitOversizedTextRunBlock(
  block: MobileMarkdownTextRunBlock,
  maxTextRunUtf16Length: number,
  maxTextRunInlineFragments: number,
): MobileMarkdownTextRunBlock[] {
  if (
    (!Number.isFinite(maxTextRunUtf16Length)
      || mobileMarkdownTextRunBlockLength(block) <= maxTextRunUtf16Length)
    && (!Number.isFinite(maxTextRunInlineFragments)
      || block.inlines.length <= maxTextRunInlineFragments)
  ) {
    return [block];
  }

  const chunks: MobileMarkdownInline[][] = [];
  let current: MobileMarkdownInline[] = [];
  let currentTextLength = 0;
  const currentLimit = () => Math.max(
    1,
    maxTextRunUtf16Length - (chunks.length === 0 ? mobileMarkdownTextRunMarker(block).length : 0),
  );
  const flushCurrent = () => {
    if (current.length === 0) return;
    chunks.push(current);
    current = [];
    currentTextLength = 0;
  };
  const appendInlineTextChunks = (
    text: string,
    buildInline: (text: string) => MobileMarkdownInline,
  ) => {
    let start = 0;
    while (start < text.length) {
      if (
        currentTextLength >= currentLimit()
        || current.length >= maxTextRunInlineFragments
      ) {
        flushCurrent();
      }
      const capacity = currentLimit() - currentTextLength;
      if (
        currentTextLength > 0
        && capacity === 1
        && startsWithSurrogatePair(text, start)
      ) {
        flushCurrent();
        continue;
      }
      const end = safeUtf16SliceEnd(text, start, capacity);
      current.push(buildInline(text.slice(start, end)));
      currentTextLength += end - start;
      start = end;
    }
  };

  for (const inline of block.inlines) {
    if (inline.type === 'image' || inline.type === 'break') {
      const inlineLength = mobileMarkdownInlineTextLength(inline);
      if (
        current.length > 0
        && (
          currentTextLength + inlineLength > currentLimit()
          || current.length >= maxTextRunInlineFragments
        )
      ) {
        flushCurrent();
      }
      current.push(inline);
      currentTextLength += inlineLength;
      if (
        currentTextLength >= currentLimit()
        || current.length >= maxTextRunInlineFragments
      ) {
        flushCurrent();
      }
      continue;
    }

    appendInlineTextChunks(inline.text, (text) => ({ ...inline, text }));
  }
  flushCurrent();

  if (chunks.length <= 1) return [block];
  return chunks.map((inlines, index) => cloneTextRunBlockChunk(block, inlines, index));
}

export function mobileMarkdownTextRunMarker(block: MobileMarkdownTextRunBlock): string {
  if (block.textRunContinuation) return '';
  if (block.type === 'blockquote') return '> ';
  return block.type === 'list_item' ? mobileMarkdownListMarkerText(block) : '';
}

export function mobileMarkdownListMarkerText(block: Extract<MobileMarkdownBlock, { type: 'list_item' }>): string {
  const depth = block.depth ?? 0;
  const marker = typeof block.checked === 'boolean' ? (block.checked ? '☑' : '☐')
    : block.ordered ? block.marker : ['•', '◦', '▪'][depth % 3];
  return `${'\u2003'.repeat(depth)}${marker} `;
}

function cloneTextRunBlockChunk(
  block: MobileMarkdownTextRunBlock,
  inlines: MobileMarkdownInline[],
  index: number,
): MobileMarkdownTextRunBlock {
  const key = index === 0 ? block.key : `${block.key}:split:${index}`;
  const continuation = index > 0 ? { textRunContinuation: true } : {};
  if (block.type === 'paragraph') return { ...block, key, inlines, ...continuation };
  if (block.type === 'heading') return { ...block, key, inlines, ...continuation };
  return {
    ...block,
    key,
    inlines,
    ...continuation,
  };
}

export function safeUtf16SliceEnd(text: string, start: number, maxLength: number): number {
  const length = Math.max(1, maxLength);
  if (length === 1 && startsWithSurrogatePair(text, start)) {
    return start + 2;
  }
  let end = Math.min(text.length, start + length);
  if (
    end < text.length
    && end > start
    && isHighSurrogate(text.charCodeAt(end - 1))
    && isLowSurrogate(text.charCodeAt(end))
  ) {
    end -= 1;
  }
  return end > start ? end : Math.min(text.length, start + 1);
}

function startsWithSurrogatePair(text: string, start: number): boolean {
  return (
    start + 1 < text.length
    && isHighSurrogate(text.charCodeAt(start))
    && isLowSurrogate(text.charCodeAt(start + 1))
  );
}

function isHighSurrogate(value: number): boolean {
  return value >= 0xD800 && value <= 0xDBFF;
}

function isLowSurrogate(value: number): boolean {
  return value >= 0xDC00 && value <= 0xDFFF;
}

const MARKDOWN_INLINE_IMAGE_DEFAULT_WIDTH = 150;
const MARKDOWN_INLINE_IMAGE_MAX_EDGE = 220;

export function mobileMarkdownInlineImageSize(inline: MobileMarkdownImageInline): {
  width: number;
  height: number;
} {
  const width = Math.min(inline.width ?? MARKDOWN_INLINE_IMAGE_DEFAULT_WIDTH, MARKDOWN_INLINE_IMAGE_MAX_EDGE);
  const rawHeight = inline.width && inline.height
    ? Math.round(width * (inline.height / inline.width))
    : inline.height ?? Math.round(width * 0.75);
  const height = Math.max(1, Math.min(rawHeight, MARKDOWN_INLINE_IMAGE_MAX_EDGE));
  return { width, height };
}

export function mobileMarkdownImageTitle(url: string, alt?: string): string {
  const trimmedAlt = alt?.trim();
  if (trimmedAlt) return trimmedAlt;
  const fileName = url.split('?')[0].split('#')[0].split('/').pop() ?? '';
  try {
    return decodeURIComponent(fileName) || i18n.t('message.renderer.imageFallbackTitle');
  } catch {
    return fileName || i18n.t('message.renderer.imageFallbackTitle');
  }
}

function buildCodeBlock(
  code: CodeFenceState,
  blockIndex: number,
  withSrc = false,
  lineOffset = 0,
  closed = true,
  insideCarousel = false,
  allowLocalHtmlImages = false,
): MobileMarkdownBlock {
  const normalized = normalizeCodeFencePayload(code);
  const text = normalized.lines.join('\n');
  if (isMermaidLanguage(normalized.language)) {
    return {
      type: 'mermaid',
      key: `mermaid:${code.start + lineOffset}:${blockIndex}`,
      ...(withSrc ? { srcLine: code.start + lineOffset } : {}),
      text,
    };
  }
  if (closed && isSvgFenceLanguage(normalized.language)) {
    return {
      type: 'svg',
      key: `svg:${code.start + lineOffset}:${blockIndex}`,
      ...(withSrc ? { srcLine: code.start + lineOffset } : {}),
      language: normalized.language,
      text,
    };
  }
  if (closed && !insideCarousel && isCarouselFenceLanguage(normalized.language)) {
    const slideSources = splitCarouselSlides(text);
    if (slideSources.length > 0) {
      return {
        type: 'carousel',
        key: `carousel:${code.start + lineOffset}:${blockIndex}`,
        ...(withSrc ? { srcLine: code.start + lineOffset } : {}),
        slides: slideSources.map((slide, slideIndex) =>
          parseMobileMarkdown(slide, {
            srcLines: false,
            lineOffset: code.start + lineOffset + slideIndex,
            insideCarousel: true,
            ...(allowLocalHtmlImages ? { allowLocalHtmlImages: true } : {}),
          }),
        ),
        raw: text,
      };
    }
  }
  return {
    type: 'code',
    key: `code:${code.start + lineOffset}:${blockIndex}`,
    ...(withSrc ? { srcLine: code.start + lineOffset } : {}),
    language: normalized.language,
    text,
  };
}

export function svgFenceBlocksAsCode(blocks: MobileMarkdownBlock[]): MobileMarkdownBlock[] {
  if (!blocks.some(block => block.type === 'svg' || block.type === 'carousel')) return blocks;
  return blocks.map((block): MobileMarkdownBlock => {
    if (block.type === 'carousel') return { ...block, slides: block.slides.map(svgFenceBlocksAsCode) };
    if (block.type !== 'svg') return block;
    const { language, key, ...rest } = block;
    return { ...rest, type: 'code', key: key.replace(/^svg:/, 'code:'), language, text: block.text };
  });
}

function normalizeCodeFencePayload(code: CodeFenceState): { language?: string; lines: string[] } {
  if (code.language || code.markerLength >= 3 || code.lines.length < 2) {
    return { language: code.language, lines: code.lines };
  }

  const firstLine = code.lines[0]?.trim();
  if (!firstLine || !isLikelyFenceLanguage(firstLine)) {
    return { language: code.language, lines: code.lines };
  }

  return {
    language: normalizeFenceLanguage(firstLine),
    lines: code.lines.slice(1),
  };
}

function isMermaidLanguage(language: string | undefined): boolean {
  const normalized = language?.trim().toLowerCase();
  return normalized === 'mermaid' || normalized === 'mmd';
}

function parseOpeningCodeFence(line: string): ParsedOpeningCodeFence | null {
  const match = line.match(/^([ \t]*)(`{2,}|~{2,})(.*)$/);
  if (!match) return null;
  const markerRun = match[2];
  const marker = markerRun[0] as '`' | '~';
  const info = match[3].trim();
  if (marker === '`' && info.includes('`')) return null;
  const language = normalizeFenceLanguage(info);
  return {
    language,
    marker,
    markerLength: markerRun.length,
    indent: match[1],
  };
}

function isClosingCodeFence(line: string, code: CodeFenceState): boolean {
  if (code.indent) {
    const trimmed = line.trim();
    if (trimmed.length < code.markerLength) return false;
    for (let index = 0; index < trimmed.length; index += 1) {
      if (trimmed[index] !== code.marker) return false;
    }
    return true;
  }

  const match = line.match(/^ {0,3}(`+|~+)[ \t]*$/);
  if (!match || match[1][0] !== code.marker || match[1].length < code.markerLength) return false;
  return true;
}

function normalizeFenceLanguage(info: string): string | undefined {
  const language = info.split(/\s+/)[0]?.trim();
  return language || undefined;
}

function isLikelyFenceLanguage(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return [
    'bash',
    'cmd',
    'css',
    'diff',
    'html',
    'javascript',
    'js',
    'json',
    'jsx',
    'mermaid',
    'mmd',
    'powershell',
    'ps1',
    'python',
    'sh',
    'shell',
    'sql',
    'tsx',
    'ts',
    'typescript',
    'yaml',
    'yml',
    'zsh',
  ].includes(normalized);
}

function stripCodeFenceIndent(line: string, indent: string): string {
  if (!indent || !line.startsWith(indent)) return line;
  return line.slice(indent.length);
}

export function parseMobileMarkdownInlines(
  input: string,
  startsInsideHtmlComment = false,
  allowLocalHtmlImages = false,
): MobileMarkdownInline[] {
  return parseInlines(input, startsInsideHtmlComment, false, allowLocalHtmlImages);
}

function parseInlines(
  input: string,
  startsInsideHtmlComment: boolean,
  imagesAsText: boolean,
  allowLocalHtmlImages = false,
  tableCellBreaks = false,
  inheritedHtmlTags?: InheritedHtmlTagContext,
): MobileMarkdownInline[] {
  const out: MobileMarkdownInline[] = [];
  const context = createInlineParseContext(
    input,
    startsInsideHtmlComment,
    allowLocalHtmlImages,
    tableCellBreaks,
    inheritedHtmlTags,
  );
  let cursor = 0;
  while (cursor < input.length) {
    const token = findNextInlineToken(input, cursor, context);
    if (!token) {
      pushText(out, input.slice(cursor));
      break;
    }
    if (token.index > cursor) pushText(out, input.slice(cursor, token.index));
    if (isMarkedInline(token.inline)) {
      out.push(...parseMarkedInlines(token.inline.type, token.inline.text, token.index, token.end, context));
    } else if (imagesAsText && token.inline.type === 'image') {
      pushText(out, input.slice(token.index, token.end));
    } else {
      out.push(token.inline);
    }
    cursor = token.end;
  }
  return out.length > 0 ? out : [{ type: 'text', text: input }];
}

export function mobileMarkdownInlineHasMark(inline: MobileMarkdownInline, mark: MobileMarkdownInlineMark): boolean {
  return inline.type === mark || inline.marks?.includes(mark) === true;
}

function isMarkedInline(
  inline: MobileMarkdownInline,
): inline is Extract<MobileMarkdownInline, { type: MobileMarkdownInlineMark }> {
  return inline.type === 'strong' || inline.type === 'emphasis' || inline.type === 'strikethrough';
}

type HtmlTagSpan = readonly [start: number, end: number];
interface InheritedHtmlTagContext {
  spans: readonly HtmlTagSpan[];
  offset: number;
}

function parseMarkedInlines(
  mark: MobileMarkdownInlineMark,
  text: string,
  index: number,
  end: number,
  context: InlineParseContext,
): MobileMarkdownInline[] {
  const innerStartsInsideHtmlComment = context.isInsideHtmlComment(index);
  const markerWidth = Math.max(0, Math.floor((end - index - text.length) / 2));
  const innerHtmlTags = context.hasTableLineBreak
    ? { spans: context.htmlTagSpans(), offset: context.htmlTagOffset + index + markerWidth }
    : undefined;
  return parseInlines(
    text,
    innerStartsInsideHtmlComment,
    true,
    false,
    context.tableCellBreaks,
    innerHtmlTags,
  ).map((inline) => (
    inline.type === 'break'
      ? inline
      : inline.type === 'text'
        ? { type: mark, text: inline.text }
        : { ...inline, marks: [mark, ...(inline.marks ?? [])] }
  ));
}

function mobileMarkdownWrapMarker(prefix: string): string | null {
  const marker = markdownWrapMarkerFromPrefix(prefix);
  return marker === '~' ? null : marker;
}

function createInlineParseContext(
  input: string,
  startsInsideHtmlComment: boolean,
  allowLocalHtmlImages = false,
  tableCellBreaks = false,
  inheritedHtmlTags?: InheritedHtmlTagContext,
) {
  let probe: string | undefined;
  let commentSpans: HtmlTagSpan[] | undefined;
  let tagSpans: readonly HtmlTagSpan[] | undefined = inheritedHtmlTags?.spans;
  const htmlTagOffset = inheritedHtmlTags?.offset ?? 0;
  let imagesAllowed: boolean | undefined;
  let bareUrl: ReturnType<typeof matchBareUrl> | undefined;
  let markdownLink: ReturnType<typeof matchMarkdownLink> | undefined;
  let localPathLink: ReturnType<typeof matchLocalPathLink> | undefined;
  let linkLabelStarts: Map<number, number> | undefined;
  const findLocalDestinationEnd = createLocalDestinationSearch(input);
  const needsCommentCheck = startsInsideHtmlComment || input.includes('<!--');
  const commentProbe = () => (probe ??= blankEscapedAngles(blankCodeSpans(input)));
  const getCommentSpans = () => (commentSpans ??= collectHtmlCommentSpans(commentProbe(), startsInsideHtmlComment));
  const getHtmlTagSpans = () => (tagSpans ??= collectHtmlTagSpans(
    needsCommentCheck ? blankHtmlComments(commentProbe(), startsInsideHtmlComment) : commentProbe(),
  ));
  const getLinkLabelStarts = () => (linkLabelStarts ??= buildMarkdownLinkLabelStarts(input));
  return {
    startsInsideHtmlComment,
    allowLocalHtmlImages,
    tableCellBreaks,
    htmlTagOffset,
    search: createMarkdownRegexSearch<{ index: number; end: number; inline: MobileMarkdownInline } | null>(input),
    needsCommentCheck,
    hasMarkdownImage: input.includes('!['),
    hasHtmlImage: HTML_IMG_HINT_RE.test(input),
    hasTableLineBreak: tableCellBreaks && TABLE_LINE_BREAK_HINT_RE.test(input),
    commentProbe,
    isInsideHtmlComment: (index: number) => needsCommentCheck && isIndexInSpans(getCommentSpans(), index),
    htmlTagSpans: getHtmlTagSpans,
    nextLink: (from: number) => {
      if (markdownLink === undefined || (markdownLink !== null && markdownLink.index < from)) {
        markdownLink = matchMarkdownLink(input, from, getLinkLabelStarts);
      }
      return markdownLink;
    },
    nextLocalPathLink: (from: number) => {
      if (localPathLink === undefined || (localPathLink !== null && localPathLink.index < from)) {
        localPathLink = matchLocalPathLink(input, from, getLinkLabelStarts, findLocalDestinationEnd);
      }
      return localPathLink;
    },
    nextBareUrl: (from: number) => {
      if (bareUrl === undefined || (bareUrl !== null && bareUrl.index < from)) {
        bareUrl = matchBareUrl(input, from);
      }
      return bareUrl;
    },
    allowsImages: () => {
      if (imagesAllowed === undefined) {
        const guarded = blankBenignInlineTags(blankHtmlComments(commentProbe(), startsInsideHtmlComment));
        imagesAllowed = !NON_IMG_HTML_TAG_RE.test(guarded) && !NON_COMMENT_MARKUP_RE.test(guarded);
      }
      return imagesAllowed;
    },
  };
}
type InlineParseContext = ReturnType<typeof createInlineParseContext>;

function findNextInlineToken(
  input: string,
  from: number,
  context: InlineParseContext,
): { index: number; end: number; inline: MobileMarkdownInline } | null {
  context.search.begin();
  const candidates = [
    context.search.next('MarkdownImage', from, () => matchMarkdownImage(input, from, context)),
    context.search.next('HtmlImage', from, () => matchHtmlImage(input, from, context)),
    context.search.next('TableLineBreak', from, () => matchTableLineBreak(input, from, context)),
    context.nextLink(from),
    context.nextLocalPathLink(from),
    context.search.next('BareFilePathLink', from, () => matchBareFilePathLink(input, from, context)),
    matchRegex(input, from, /`([^`]+)`/g, (match) => ({ type: 'code' as const, text: match[1] }), undefined, context.search.exec),
    matchRegex(input, from, /\$\$([^$`\n]+?)\$\$/g, (match) => ({
      type: 'math' as const,
      text: match[1].trim(),
    }), undefined, context.search.exec),
    matchRegex(input, from, /(^|[^\\$])\$([^$`\n\s](?:[^$`\n]*[^$`\n\s])?)\$(?!\d)/g, (match) => ({
      type: 'math' as const,
      text: match[2],
    }), 1, context.search.exec),
    matchRegex(input, from, /\*\*([^*\n]+)\*\*/g, (match) => ({ type: 'strong' as const, text: match[1] }), undefined, context.search.exec),
    matchRegex(input, from, /__([^_\n]+)__/g, (match) => ({ type: 'strong' as const, text: match[1] }), undefined, context.search.exec),
    matchRegex(input, from, /~~([^~\n]+)~~/g, (match) => ({ type: 'strikethrough' as const, text: match[1] }), undefined, context.search.exec),
    matchRegex(input, from, /(^|[^\w*])\*([^*\n\s](?:[^*\n]*[^*\n\s])?)\*/g, (match) => ({
      type: 'emphasis' as const,
      text: match[2],
    }), 1, context.search.exec),
    matchRegex(input, from, /(^|[^\w_])_([^_\n\s](?:[^_\n]*[^_\n\s])?)_(?!\w)/g, (match) => ({
      type: 'emphasis' as const,
      text: match[2],
    }), 1, context.search.exec),
    context.nextBareUrl(from),
  ].filter((item): item is { index: number; end: number; inline: MobileMarkdownInline } => !!item);
  if (candidates.length === 0) return null;
  return candidates.sort((a, b) => a.index - b.index || a.end - b.end)[0];
}

function matchBareUrl(input: string, from: number) {
  const raw = matchRegex(
    input,
    from,
    new RegExp(
      `(?:${BARE_HTTP_URL_RE_SOURCE}|(?:${DEEP_LINK_SCHEME_GROUP})://session/[A-Za-z0-9%~_-]+(?:\\?[A-Za-z0-9%&=~._-]*[A-Za-z0-9%~_-])?|(?:${DEEP_LINK_SCHEME_GROUP})://project/[A-Za-z0-9%~._!*-]+(?![A-Za-z0-9%~._!*('-]))`,
      'g',
    ),
    (match) => {
      const rawHref = match[0];
      const href = /^https?:\/\//i.test(rawHref)
        ? clipBareHttpAutolinkText(rawHref, {
            prefix: input.slice(0, match.index),
            markdownWrapMarker: mobileMarkdownWrapMarker(
              input.slice(0, match.index),
            ),
            cutPathBrackets: false,
          })
        : trimUrlPunctuation(rawHref);
      return { type: 'link' as const, text: href, url: href };
    },
  );
  if (raw && raw.inline.type === 'link') {
    return { ...raw, end: raw.index + raw.inline.url.length };
  }
  return raw;
}

function buildMarkdownLinkLabelStarts(input: string): Map<number, number> {
  const map = new Map<number, number>();
  const codeEnds = new Map<number, number>();
  if (input.includes('`')) {
    const runs: Array<{ start: number; end: number; len: number }> = [];
    const byLen = new Map<number, number[]>();
    let pos = 0;
    while (pos < input.length) {
      const tick = input.indexOf('`', pos);
      if (tick === -1) break;
      let end = tick + 1;
      while (end < input.length && input[end] === '`') end += 1;
      const len = end - tick;
      const idx = runs.length;
      runs.push({ start: tick, end, len });
      let list = byLen.get(len);
      if (!list) {
        list = [];
        byLen.set(len, list);
      }
      list.push(idx);
      pos = end;
    }
    const headByLen = new Map<number, number>();
    let r = 0;
    while (r < runs.length) {
      const run = runs[r];
      const list = byLen.get(run.len)!;
      let head = headByLen.get(run.len) ?? 0;
      while (head < list.length && list[head] <= r) head += 1;
      headByLen.set(run.len, head);
      if (head >= list.length) {
        r += 1;
        continue;
      }
      const closeIdx = list[head];
      headByLen.set(run.len, head + 1);
      codeEnds.set(run.start, runs[closeIdx].end);
      r = closeIdx + 1;
    }
  }

  const stack: number[] = [];
  let i = 0;
  while (i < input.length) {
    const codeEnd = codeEnds.get(i);
    if (codeEnd !== undefined) {
      i = codeEnd;
      continue;
    }
    const ch = input.charCodeAt(i);
    if (ch === 92 ) {
      i += 2;
      continue;
    }
    if (ch === 10 ) {
      stack.length = 0;
      i += 1;
      continue;
    }
    if (ch === 91 ) {
      stack.push(i);
      i += 1;
      continue;
    }
    if (ch === 93 ) {
      const openIdx = stack.pop();
      if (openIdx !== undefined) {
        map.set(i, openIdx);
      }
      i += 1;
      continue;
    }
    i += 1;
  }
  return map;
}

const MARKDOWN_LINK_CLOSE_RE_SOURCE =
  `\\]\\((https?://(?:[^()\\s]|\\([^()\\s]*\\))+|(?:${DEEP_LINK_SCHEME_GROUP})://(?:session|project)/[^)\\s]+|cindy-media://blobs/[0-9a-f]{64}\\.(?:mp4|webm|mov)|cindy-attachment://[A-Za-z0-9][A-Za-z0-9._:-]{0,127})\\)`;

function matchMarkdownLink(
  input: string,
  from: number,
  getLabelStarts: () => Map<number, number>,
): { index: number; end: number; inline: MobileMarkdownInline } | null {
  if (input.indexOf('](', from) === -1 || input.indexOf('[', from) === -1) return null;
  const labelStarts = getLabelStarts();
  const closeRe = new RegExp(MARKDOWN_LINK_CLOSE_RE_SOURCE, 'g');
  closeRe.lastIndex = from;
  let match: RegExpExecArray | null;
  while ((match = closeRe.exec(input)) !== null) {
    const closeIdx = match.index;
    const labelStart = labelStarts.get(closeIdx);
    if (labelStart === undefined || labelStart < from || closeIdx <= labelStart + 1) continue;
    const rawUrl = match[1];
    const url = trimUrlPunctuation(rawUrl, rawUrl.includes('('));
    return {
      index: labelStart,
      end: closeIdx + match[0].length,
      inline: {
        type: 'link',
        text: unescapeMarkdownLabelBrackets(input.slice(labelStart + 1, closeIdx)),
        url,
        ...(url.startsWith('cindy-media://') ? { managedMediaKind: 'video' as const } : {}),
      },
    };
  }
  return null;
}

function createLocalDestinationSearch(input: string) {
  const angleBoundary = /[>\n]/g;
  const plain = /(?:[^()\n]|\([^()\n]*\))+\)/y;
  let angleStart = -1;
  let angleEnd = -1;
  return (start: number): number => {
    if (input[start] === '<') {
      if (start < angleStart || start > angleEnd) {
        angleStart = start;
        angleBoundary.lastIndex = start + 1;
        angleEnd = angleBoundary.exec(input)?.index ?? input.length;
      }
      if (angleEnd > start + 1 && input[angleEnd] === '>' && input[angleEnd + 1] === ')') {
        return angleEnd + 2;
      }
    }
    plain.lastIndex = start;
    return plain.test(input) ? plain.lastIndex : -1;
  };
}

function matchLocalPathLink(
  input: string,
  from: number,
  getLabelStarts: () => Map<number, number>,
  findDestinationEnd: (start: number) => number,
): { index: number; end: number; inline: MobileMarkdownInline } | null {
  if (input.indexOf('](', from) === -1 || input.indexOf('[', from) === -1) return null;
  const opener = /\]\(/g;
  opener.lastIndex = from;
  let labelStarts: Map<number, number> | null = null;
  let match: RegExpExecArray | null;
  while ((match = opener.exec(input)) !== null) {
    const closeIdx = match.index;
    const end = findDestinationEnd(opener.lastIndex);
    if (end === -1) continue;
    opener.lastIndex = end;
    const labelStart = (labelStarts ??= getLabelStarts()).get(closeIdx);
    if (labelStart === undefined || labelStart < from || closeIdx <= labelStart + 1) continue;
    if (labelStart > 0 && input[labelStart - 1] === '!') continue;
    const url = parseLocalMarkdownDestination(input.slice(closeIdx + 2, end - 1));
    if (!url || !classifyChatPathLinkTarget(url)) continue;
    return {
      index: labelStart,
      end,
      inline: {
        type: 'link',
        text: unescapeMarkdownLabelBrackets(input.slice(labelStart + 1, closeIdx)),
        url,
      },
    };
  }
  return null;
}

function matchBareFilePathLink(
  input: string,
  from: number,
  context: InlineParseContext,
): { index: number; end: number; inline: MobileMarkdownInline } | null {
  const { needsCommentCheck, startsInsideHtmlComment } = context;
  let cursor = from;
  for (;;) {
    const match = findBareFilePathMatch(input, cursor, context.search.exec);
    if (!match) return null;
    if (needsCommentCheck) {
      if (isInsideHtmlComment(context.commentProbe(), match.index, startsInsideHtmlComment)) {
        cursor = match.end;
        continue;
      }
    }
    if (isInsideHtmlTagMarkup(input, match.index)) {
      cursor = match.end;
      continue;
    }
    return {
      index: match.index,
      end: match.end,
      inline: { type: 'link', text: match.value, url: match.value, bare: true },
    };
  }
}

function matchRegex(
  input: string,
  from: number,
  regex: RegExp,
  build: (match: RegExpExecArray) => MobileMarkdownInline,
  prefixGroupIndex?: number,
  search?: ReturnType<typeof createMarkdownRegexSearch>['exec'],
): { index: number; end: number; inline: MobileMarkdownInline } | null {
  regex.lastIndex = from;
  const match = search ? search(regex) : regex.exec(input);
  if (!match || match.index < from) return null;
  const prefixLength = prefixGroupIndex === undefined ? 0 : (match[prefixGroupIndex]?.length ?? 0);
  return {
    index: match.index + prefixLength,
    end: match.index + match[0].length,
    inline: build(match),
  };
}

const HTML_IMG_TAG_RE = /<img(?=[\s/>])(?:"[^"]*"|'[^']*'|[^<>"'])*\/?>/gi;
const HTML_IMG_ATTR_RE = /([A-Za-z_:][A-Za-z0-9:._-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
const SAFE_IMAGE_DIMENSION_RE = /^\d{1,4}$/;
const NON_IMG_HTML_TAG_RE = /<\/?(?!img[\s/>])[A-Za-z][\w.-]*(?::[A-Za-z][\w.-]*)*(?:\s[^<>]*)?\/?>/i;
const HTML_IMG_HINT_RE = /<img/i;
const TABLE_LINE_BREAK_HINT_RE = /<br/i;
const TABLE_LINE_BREAK_TAG_RE = /<br\s*\/?>/gi;

function advanceHtmlCommentState(line: string, inComment: boolean): boolean {
  const scan = blankCodeSpans(line);
  let pos = 0;
  let state = inComment;
  while (pos < scan.length) {
    if (state) {
      const close = scan.indexOf('-->', pos);
      if (close === -1) return true;
      state = false;
      pos = close + 3;
    } else {
      const open = scan.indexOf('<!--', pos);
      if (open === -1) return false;
      state = true;
      pos = open + 4;
    }
  }
  return state;
}

function blankCodeSpans(input: string): string {
  return input.replace(/`[^`]*`/g, (span) => ' '.repeat(span.length));
}

const BENIGN_INLINE_TAG_RE = /<\/?(?:br|hr|b|i|em|strong|u|s|del|ins|sub|sup|small|mark|abbr|wbr)(?=[\s/>])[^<>]*\/?>/gi;

function blankBenignInlineTags(input: string): string {
  return input.replace(BENIGN_INLINE_TAG_RE, (tag) => ' '.repeat(tag.length));
}

function isBackslashEscaped(input: string, index: number): boolean {
  let backslashes = 0;
  for (let probe = index - 1; probe >= 0 && input[probe] === '\\'; probe -= 1) backslashes += 1;
  return backslashes % 2 === 1;
}

function blankEscapedAngles(input: string): string {
  let out = '';
  for (let cursor = 0; cursor < input.length; cursor += 1) {
    out += input[cursor] === '<' && isBackslashEscaped(input, cursor) ? ' ' : input[cursor];
  }
  return out;
}

function blankHtmlComments(input: string, startsInsideHtmlComment = false): string {
  let out = '';
  let cursor = 0;
  if (startsInsideHtmlComment) {
    const close = input.indexOf('-->');
    const end = close === -1 ? input.length : close + 3;
    out += ' '.repeat(end);
    cursor = end;
  }
  while (cursor < input.length) {
    const open = input.indexOf('<!--', cursor);
    if (open === -1) {
      out += input.slice(cursor);
      break;
    }
    const close = input.indexOf('-->', open + 4);
    const end = close === -1 ? input.length : close + 3;
    out += input.slice(cursor, open) + ' '.repeat(end - open);
    cursor = end;
  }
  return out;
}

const NON_COMMENT_MARKUP_RE = /<!(?!--)|<\?/;

function matchTableLineBreak(
  input: string,
  from: number,
  context: InlineParseContext,
): { index: number; end: number; inline: MobileMarkdownInline } | null {
  if (!context.hasTableLineBreak) return null;
  TABLE_LINE_BREAK_TAG_RE.lastIndex = from;
  let match: RegExpExecArray | null;
  while ((match = context.search.exec(TABLE_LINE_BREAK_TAG_RE)) !== null) {
    if (context.isInsideHtmlComment(match.index)) continue;
    if (isBackslashEscaped(input, match.index)) continue;
    if (isIndexNestedInHtmlTagSpans(context.htmlTagSpans(), context.htmlTagOffset + match.index)) continue;
    return { index: match.index, end: match.index + match[0].length, inline: { type: 'break', text: '\n' } };
  }
  return null;
}

function matchHtmlImage(
  input: string,
  from: number,
  context: InlineParseContext,
): { index: number; end: number; inline: MobileMarkdownInline } | null {
  if (!context.hasHtmlImage || !context.allowsImages()) return null;
  const codeBlanked = context.commentProbe();
  const { startsInsideHtmlComment } = context;
  HTML_IMG_TAG_RE.lastIndex = from;
  let match: RegExpExecArray | null;
  while ((match = context.search.exec(HTML_IMG_TAG_RE)) !== null) {
    if (isInsideHtmlComment(codeBlanked, match.index, startsInsideHtmlComment)) continue;
    if (isBackslashEscaped(input, match.index)) continue;
    const inline = parseHtmlImgTag(match[0], context.allowLocalHtmlImages);
    if (inline) {
      return { index: match.index, end: match.index + match[0].length, inline };
    }
  }
  return null;
}

const LOCAL_HTML_IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)(?:[?#].*)?$/i;
const IMAGE_ONLY_P_WRAPPER_RE = /^<p(?:\s[^<>]*)?>([\s\S]*?)<\/p>$/i;

function isSafeHtmlImgSrc(src: string, allowLocalHtmlImages: boolean): boolean {
  if (SAFE_IMAGE_SRC_RE.test(src)) return true;
  if (!allowLocalHtmlImages) return false;
  if (!LOCAL_HTML_IMAGE_EXT_RE.test(src)) return false;
  if (src.startsWith('//') || src.startsWith('\\\\')) return false;
  return classifyChatPathLinkTarget(src) !== null;
}

function parseImageOnlyHtmlParagraph(text: string, allowLocalHtmlImages: boolean): MobileMarkdownImageInline[] | null {
  const match = IMAGE_ONLY_P_WRAPPER_RE.exec(text);
  if (!match) return null;
  const inner = match[1];
  const images: MobileMarkdownImageInline[] = [];
  HTML_IMG_TAG_RE.lastIndex = 0;
  let lastIndex = 0;
  let imgMatch: RegExpExecArray | null;
  while ((imgMatch = HTML_IMG_TAG_RE.exec(inner)) !== null) {
    const between = inner.slice(lastIndex, imgMatch.index);
    if (!/^(?:\s|<br\s*\/?>)*$/i.test(between)) return null;
    const parsed = parseHtmlImgTag(imgMatch[0], allowLocalHtmlImages);
    if (!parsed) return null;
    images.push(parsed);
    lastIndex = imgMatch.index + imgMatch[0].length;
  }
  const trailing = inner.slice(lastIndex);
  if (images.length === 0 || !/^(?:\s|<br\s*\/?>)*$/i.test(trailing)) return null;
  return images;
}

function parseHtmlImgTag(tag: string, allowLocalHtmlImages = false): MobileMarkdownImageInline | null {
  const inner = tag.replace(/^<img/i, '').replace(/\/?>$/, '');
  const attrs = new Map<string, string>();
  HTML_IMG_ATTR_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = HTML_IMG_ATTR_RE.exec(inner)) !== null) {
    attrs.set(match[1].toLowerCase(), decodeHtmlAttribute(match[2] ?? match[3] ?? match[4] ?? ''));
  }
  const src = attrs.get('src')?.trim();
  if (!src || !isSafeHtmlImgSrc(src, allowLocalHtmlImages)) return null;
  const inline: MobileMarkdownImageInline = {
    type: 'image',
    alt: attrs.get('alt') ?? '',
    url: SAFE_IMAGE_SRC_RE.test(src) ? normalizeImageUrlScheme(src) : src,
  };
  const width = attrs.get('width');
  if (width && SAFE_IMAGE_DIMENSION_RE.test(width)) inline.width = Number(width);
  const height = attrs.get('height');
  if (height && SAFE_IMAGE_DIMENSION_RE.test(height)) inline.height = Number(height);
  return inline;
}

const MARKDOWN_IMAGE_RE = /!\[([^\]]*)\]\(((?:https?|xdt-image|xdt-file|cindy-media):\/\/(?:[^()\s]|\([^()\s]*\))+)\)/gi;
const LOCAL_MARKDOWN_IMAGE_RE = /!\[([^\]]*)\]\((<[^>\n]+>|(?:[^()\n]|\([^()\n]*\))+)\)/g;

function stripLocalMarkdownTitle(destination: string): string {
  const last = destination.at(-1);
  if (last === ')') return destination.match(/^(.*\S)[ \t]+\([^()\n]*\)$/)?.[1] ?? destination;
  if (last !== '"' && last !== "'") return destination;
  const beforeClose = destination.slice(0, -1);
  const opening = beforeClose.match(last === '"' ? /^(.*\S)[ \t]+"/ : /^(.*\S)[ \t]+'/);
  if (!opening || !/^(?:[^\n\\]|\\.)*$/.test(beforeClose.slice(opening[0].length))) return destination;
  return opening[1];
}

function parseLocalMarkdownDestination(raw: string): string {
  const destination = stripLocalMarkdownTitle(raw.trim());
  if (destination.startsWith('<') && destination.endsWith('>')) {
    return destination.slice(1, -1).trim();
  }
  return destination;
}

const HTML_TAG_SPAN_RE =
  /<\/?[A-Za-z][\w.-]*(?::[A-Za-z][\w.-]*)*(?:\s(?:"[^"]*"|'[^']*'|[^<>"'])*)?\/?>/g;

function collectHtmlTagSpans(input: string): HtmlTagSpan[] {
  if (!input.includes('<')) return [];
  const spans: HtmlTagSpan[] = [];
  HTML_TAG_SPAN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = HTML_TAG_SPAN_RE.exec(input)) !== null) {
    spans.push([m.index, m.index + m[0].length]);
  }
  return spans;
}

function isIndexNestedInHtmlTagSpans(spans: readonly HtmlTagSpan[], index: number): boolean {
  let low = 0;
  let high = spans.length - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const [start, end] = spans[mid];
    if (index <= start) high = mid - 1;
    else if (index >= end) low = mid + 1;
    else return true;
  }
  return false;
}

function collectHtmlCommentSpans(input: string, startsInsideHtmlComment = false): HtmlTagSpan[] {
  const spans: HtmlTagSpan[] = [];
  let cursor = 0;
  if (startsInsideHtmlComment) {
    const close = input.indexOf('-->');
    const end = close === -1 ? input.length : close + 3;
    spans.push([0, end]);
    cursor = end;
  }
  while (cursor < input.length) {
    const open = input.indexOf('<!--', cursor);
    if (open === -1) break;
    const close = input.indexOf('-->', open + 4);
    const end = close === -1 ? input.length : close + 3;
    spans.push([open, end]);
    cursor = end;
  }
  return spans;
}

function isIndexInSpans(spans: readonly HtmlTagSpan[], index: number): boolean {
  let low = 0;
  let high = spans.length - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const [start, end] = spans[mid];
    if (index < start) high = mid - 1;
    else if (index >= end) low = mid + 1;
    else return true;
  }
  return false;
}

function isInsideHtmlTagMarkup(input: string, index: number): boolean {
  if (!input.includes('<')) return false;
  HTML_TAG_SPAN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = HTML_TAG_SPAN_RE.exec(input)) !== null) {
    if (index >= m.index && index < m.index + m[0].length) return true;
    if (m.index > index) return false;
  }
  return false;
}

function isInsideHtmlComment(input: string, index: number, startsInsideHtmlComment = false): boolean {
  let cursor = 0;
  if (startsInsideHtmlComment) {
    const close = input.indexOf('-->');
    const end = close === -1 ? input.length : close + 3;
    if (index < end) return true;
    cursor = end;
  }
  while (cursor < input.length) {
    const open = input.indexOf('<!--', cursor);
    if (open === -1 || open > index) return false;
    const close = input.indexOf('-->', open + 4);
    const end = close === -1 ? input.length : close + 3;
    if (index < end) return true;
    cursor = end;
  }
  return false;
}

function matchMarkdownImage(
  input: string,
  from: number,
  context: InlineParseContext,
): { index: number; end: number; inline: MobileMarkdownInline } | null {
  if (!context.hasMarkdownImage || !context.allowsImages()) return null;
  const guarded = context.commentProbe();
  const { startsInsideHtmlComment } = context;
  const matchers: Array<{ re: RegExp; local: boolean }> = [
    { re: MARKDOWN_IMAGE_RE, local: false },
    { re: LOCAL_MARKDOWN_IMAGE_RE, local: true },
  ];
  const matches: Array<{ match: RegExpExecArray; url: string }> = [];
  for (const matcher of matchers) {
    matcher.re.lastIndex = from;
    let candidate: RegExpExecArray | null;
    while ((candidate = context.search.exec(matcher.re)) !== null) {
      const rawUrl = matcher.local ? parseLocalMarkdownDestination(candidate[2]) : candidate[2];
      if (matcher.local && !classifyChatPathLinkTarget(rawUrl)
        && !(SAFE_IMAGE_SRC_RE.test(rawUrl) && !/\s/.test(rawUrl))) continue;
      if (isInsideHtmlComment(guarded, candidate.index, startsInsideHtmlComment)) continue;
      if (isBackslashEscaped(input, candidate.index)) continue;
      matches.push({ match: candidate, url: rawUrl });
      break;
    }
  }
  matches.sort((a, b) => a.match.index - b.match.index || a.match[0].length - b.match[0].length);
  for (const { match, url } of matches) {
    return {
      index: match.index,
      end: match.index + match[0].length,
      inline: {
        type: 'image',
        alt: match[1],
        url: SAFE_IMAGE_SRC_RE.test(url) ? normalizeImageUrlScheme(url) : url,
      },
    };
  }
  return null;
}

function decodeHtmlAttribute(value: string): string {
  return value.replace(/&(amp|quot|#39|apos|lt|gt);/g, (entity, name: string) => {
    switch (name) {
      case 'amp':
        return '&';
      case 'quot':
        return '"';
      case '#39':
      case 'apos':
        return "'";
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      default:
        return entity;
    }
  });
}

function pushText(out: MobileMarkdownInline[], text: string): void {
  if (!text) return;
  const last = out[out.length - 1];
  if (last?.type === 'text') {
    last.text += text;
  } else {
    out.push({ type: 'text', text });
  }
}

function trimUrlPunctuation(url: string, preserveClosingParen = false): string {
  const punctuation = preserveClosingParen ? '.,;:!?' : '),.;:!?';
  let end = url.length;
  while (end > 0 && punctuation.includes(url[end - 1])) end -= 1;
  return url.slice(0, end);
}

function parseTableBlock(lines: readonly string[], index: number): ParsedTableBlock | null {
  const header = parseTableRow(lines[index]);
  if (!isTableDataRow(lines[index]) || header.length < 2) return null;

  if (isTableSeparator(lines[index + 1] ?? '', header.length)) {
    const rows: ParsedTableBlock['rows'] = [];
    let rowIndex = index + 2;
    while (rowIndex < lines.length && isTableDataRow(lines[rowIndex])) {
      rows.push({
        lineIndex: rowIndex,
        cells: parseTableRow(lines[rowIndex]),
      });
      rowIndex += 1;
    }
    return {
      header,
      rows,
      endIndex: rowIndex - 1,
    };
  }

  return parseLooseTableBlock(lines, index, header);
}

function parseLooseTableBlock(
  lines: readonly string[],
  index: number,
  header: string[],
): ParsedTableBlock | null {
  if (!isLooseTableDataRow(lines[index])) return null;
  const columnCount = header.length;
  const rows: ParsedTableBlock['rows'] = [];
  let rowIndex = index + 1;
  while (rowIndex < lines.length && isLooseTableDataRow(lines[rowIndex])) {
    const cells = parseTableRow(lines[rowIndex]);
    if (cells.length !== columnCount) break;
    rows.push({
      lineIndex: rowIndex,
      cells,
    });
    rowIndex += 1;
  }
  if (rows.length === 0) return null;
  return {
    header,
    rows,
    endIndex: rowIndex - 1,
  };
}

const TABLE_BLOCK_INTERRUPT_RE = /^(?:#{1,6}\s+\S|[ \t]*(?:>|(?:[-*]|1[.)])\s+\S))/;

function isTableDataRow(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.includes('|')
    && !TABLE_BLOCK_INTERRUPT_RE.test(line)
    && !isTableSeparator(trimmed);
}

function isLooseTableDataRow(line: string): boolean {
  const cells = parseTableRow(line);
  return isTableDataRow(line) && cells.length >= 2 && cells.every((cell) => cell.length > 0);
}

function isTableSeparator(line: string, headerColumns?: number): boolean {
  const cells = parseTableRow(line);
  if (cells.length < 2) return false;
  const pattern = cells.length === headerColumns ? /^:?-+:?$/ : /^:?-{3,}:?$/;
  return cells.every((cell) => pattern.test(cell.trim()));
}

function parseTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  const hasTrailingPipe = endsWithUnescapedPipe(trimmed);
  if (hasTrailingPipe) trimmed = trimmed.slice(0, -1);
  const rawCells: { value: string; endsAtPipe: boolean }[] = [];
  let cellStart = 0;
  for (let index = 0; index < trimmed.length; index += 1) {
    if (trimmed[index] !== '|' || isBackslashEscaped(trimmed, index)) continue;
    rawCells.push({ value: trimmed.slice(cellStart, index), endsAtPipe: true });
    cellStart = index + 1;
  }
  rawCells.push({ value: trimmed.slice(cellStart), endsAtPipe: hasTrailingPipe });

  return rawCells.map(({ value, endsAtPipe }) => {
    const codeSpans = blankCodeSpans(value);
    let cell = '';
    for (let index = 0; index < value.length; index++) {
      const char = value[index];
      if (char === '\\') {
        let slashCount = 1;
        while (value[index + slashCount] === '\\') slashCount += 1;
        const next = value[index + slashCount];
        if (next === '|') {
          const inCodeSpan = codeSpans[index] === ' ';
          cell += '\\'.repeat(inCodeSpan && slashCount % 2 === 1
            ? slashCount - 1
            : Math.floor(slashCount / 2));
          cell += '|';
          index += slashCount;
          continue;
        }
        if (next === undefined && endsAtPipe) {
          cell += '\\'.repeat(slashCount / 2);
          index += slashCount - 1;
          continue;
        }
        cell += '\\'.repeat(slashCount);
        index += slashCount - 1;
        continue;
      }
      cell += char;
    }
    return cell.trim();
  });
}

function endsWithUnescapedPipe(value: string): boolean {
  if (!value.endsWith('|')) return false;
  let backslashCount = 0;
  for (let index = value.length - 2; index >= 0 && value[index] === '\\'; index--) {
    backslashCount += 1;
  }
  return backslashCount % 2 === 0;
}
