import { richAnswerText } from '@cindy/maker-shared/rich-answer';
import { normalizeMathDelimiters } from '@cindy/maker-shared/math-markdown';
import { isCarouselFenceLanguage, splitCarouselSlides } from '@cindy/maker-shared/markdown-carousel';
import {
  BARE_HTTP_URL_RE_SOURCE,
  clipBareHttpAutolinkText,
  markdownWrapMarkerFromPrefix,
} from '@cindy/maker-shared/url-text-boundary';
import {
  classifyChatPathLinkTarget,
  findBareFilePathMatch,
  resolveChatAbsPath,
  toWorkdirRel,
} from '@/session/chatPathCandidate';
import { DEEP_LINK_SCHEME_GROUP, unescapeMarkdownLabelBrackets } from '@/session/sessionLinks';
// App bootstrap initializes this instance; parsing summaries must not initialize React bindings.
import i18n from 'i18next';
import { createMarkdownRegexSearch } from './markdownRegexSearch';
import { HTML_TAG_SPAN_RE, RAW_HTML_BLOCK_END_RE, inlineMarkdownLinkRanges, markdownCodeSpanEnds, markdownReferenceLiteralSpans, nextMarkdownReference, readMarkdownReferenceDefinition, type MarkdownReferenceDefinitions } from './markdownReferences';

// 加粗 / 斜体 / 删除线里的内容会继续按行内语法解析(`**https://…**` 的链接照样可点,
// 与桌面 remark 同口径),结果拍平进同一层 inline 列表:里面的纯文本就是该强调类型本身,
// 其余 token(链接、路径、代码、公式;图片除外,见 parseMarkedInlines)带 marks 标出外层
// 强调,由渲染层叠加样式。拍平而不是做成树,分段、图集收集、长度估算等按单层列表遍历的
// 逻辑都不用改。
export type MobileMarkdownInlineMark = 'strong' | 'emphasis' | 'strikethrough';

export type MobileMarkdownInline = (
  | { type: 'text'; text: string }
  // bare:这条 link 是从正文纯文本里切出来的裸路径(matchBareFilePathLink),不是作者
  // 手写的 `[label](url)`。渲染层据此决定点亮后是否套等宽 chip —— 裸路径的未点亮态是
  // 普通正文,套等宽会让同一句里点亮/未点亮的路径在字体、底色、下划线三处齐变;作者
  // 手写且 label 像文件名的仍保留 chip(那是作者的排版意图)。见 DESIGN.md §14.5。
  // 与桌面 remarkLocalPathLinks 打的 data-bare-path 标记是同一件事的两端实现。
  | { type: 'link'; text: string; url: string; bare?: true; managedMediaKind?: 'video' }
  | { type: 'strong'; text: string }
  | { type: 'emphasis'; text: string }
  | { type: 'code'; text: string }
  | { type: 'strikethrough'; text: string }
  // inline LaTeX 公式($...$ / $$...$$,text 为去定界符后的 LaTeX 源码)。
  // 原生 Text 流渲染时经 latexToUnicodeApproximation 近似;WebView 面(文件
  // 阅读器)可用 KaTeX 精确渲染。
  | { type: 'math'; text: string }
  | MobileMarkdownImageInline
) & { marks?: MobileMarkdownInlineMark[] };

// 正文图片:来自 ![alt](url) 或模型常用的 raw HTML <img src="..." width="150">(见桌面端 remarkHtmlImages)。
// Markdown 图片还可保留桌面本地/相对路径;会话渲染时再结合被控端 workdir
// 转成 xdt-file 取件 URL。width/height 是可选的展示提示(像素)。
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
  // display LaTeX 公式块($$ 围栏,text 为 LaTeX 源码)。渲染走 WebView KaTeX
  // (仿 mermaid 块的形态),失败/离线降级显示源码。
  | { type: 'math'; key: string; srcLine?: number; text: string }
  // ````carousel 围栏块:每页由 <!-- slide --> 分隔,可放图片或任意 markdown。
  | { type: 'carousel'; key: string; srcLine?: number; slides: MobileMarkdownBlock[][]; raw: string }
  | { type: 'code'; key: string; srcLine?: number; language?: string; text: string };

/** Preserve the rendered grid when pasting a complete table into a spreadsheet. */
export function mobileMarkdownTableToTsv(table: Extract<MobileMarkdownBlock, { type: 'table' }>): string {
  const rows = [table.header, ...table.rows.map(row => row.cells)];
  const columns = Math.max(...rows.map(row => row.length));
  return rows.map(row => Array.from({ length: columns }, (_, index) =>
    (row[index] ?? []).map(inline => inline.type === 'image' ? inline.alt : inline.text)
      .join('').replace(/[\t\r\n]+/g, ' '),
  ).join('\t')).join('\n');
}

/** Plain summaries share the message parser, keeping labels and omitting link destinations. */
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

interface MarkdownReferenceEntry { line: number; label: string; url: string }
const documentReferences = new WeakMap<MobileMarkdownParseResult, {
  entries: readonly MarkdownReferenceEntry[];
  active: boolean;
}>();
const REFERENCE_DEFINITION_CANDIDATE = /^ {0,3}\[(?!\^)[^\n]*\]:/m;
const REFERENCE_ATX_BOUNDARY = /^ {0,3}#{1,6}(?=[\t ]|$)/;
const REFERENCE_SETEXT_UNDERLINE = /^ {0,3}(?:=+|-+)[\t ]*$/;
const REFERENCE_THEMATIC_BREAK = /^ {0,3}(?:-(?:[\t ]*-){2,}|\*(?:[\t ]*\*){2,}|_(?:[\t ]*_){2,})[\t ]*$/;
const REFERENCE_CONTAINER_PROBE_DEPTH = 8;

export interface ParseMobileMarkdownOptions {
  /** Definitions committed before the suffix being parsed. */
  referenceEntries?: readonly MarkdownReferenceEntry[];
  /** Whether the whole document needs reference-aware block boundaries. */
  hasReferenceContext?: boolean;
  referenceListColumns?: readonly number[];
  /**
   * 给每个块附上源码起始行 srcLine(0-based)。供文件阅读器「渲染态定位到源码行」
   * 使用(块 key 里的行号语义不一:段落 key 用的是 flush 行 = 末行+1,不能当起始行用)。
   * 默认关闭:聊天气泡路径不需要,且既有消费方/测试按无此字段的形状断言。
   */
  srcLines?: boolean;
  /** Internal offsets used when parsing an append-only suffix. */
  lineOffset?: number;
  blockIndexOffset?: number;
  charOffset?: number;
  sourceIsNormalized?: boolean;
  /** List indentation context when parsing an append-only suffix. */
  listIndents?: readonly number[];
  /** Previous committed parse, used only for immutable paragraph inline prefixes. */
  previous?: MobileMarkdownParseResult;
  /** Internal recursion guard: carousel slides render nested carousels as code. */
  insideCarousel?: boolean;
  /**
   * Allow safe relative/local paths in raw HTML `<img>` tags (e.g. README
   * `<img src="./docs/a.png">`). Enabled for Markdown document previews; off by
   * default for chat inline parsing where bare HTML attributes stay literal.
   */
  allowLocalHtmlImages?: boolean;
}

export interface MobileMarkdownBlockRange {
  startLine: number;
  endLineExclusive: number;
}

export interface MobileMarkdownParseCheckpoint {
  /** UTF-16 offset in the normalized source immediately after a safe boundary. */
  charOffset: number;
  /** Global line index at the beginning of the suffix. */
  lineIndex: number;
  /** Number of blocks already emitted at this boundary. */
  blockCount: number;
  listIndents?: readonly number[];
  referenceListColumns?: readonly number[];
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

// Owned by the caller's block lifetime, not a process-wide text cache.
const paragraphInlineSnapshots = new WeakMap<MobileMarkdownBlock, ParagraphInlineSnapshot>();

// Deliberately narrow: these atoms have no unresolved opener or context-sensitive
// URL/path boundary. Only commit through whitespace after complete atoms. Other
// syntax remains in the reparsed tail; do not split arbitrary Markdown by length.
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

/**
 * Parse Markdown while retaining enough source metadata to reuse completed
 * blocks when a streaming message only grows at the end.
 *
 * The incremental path is deliberately conservative: it only starts after a
 * parser-safe blank-line boundary. If the source is edited in the middle, or
 * no safe checkpoint exists, callers get the normal full parse result.
 */
export function parseMobileMarkdownDocument(
  input: string,
  options?: ParseMobileMarkdownOptions,
): MobileMarkdownParseResult {
  const withSrc = options?.srcLines === true;
  // LaTeX 定界符归一化(\(...\) / \[...\] → $...$ / $$...$$,desktop/mobile 共用
  // 实现)。srcLines 模式走保行数变体:单行 inline 照常转换(同行替换,不破坏
  // 「块 srcLine ↔ 源码行」映射),会插行的 display 保持源码——与桌面端
  // emitSourceLines 门控同一原则。
  const lineOffset = options?.lineOffset ?? 0;
  const blockIndexOffset = options?.blockIndexOffset ?? 0;
  const charOffset = options?.charOffset ?? 0;
  const source = options?.sourceIsNormalized === true ? input : input.replace(/\r\n/g, '\n');
  const normalized = options?.sourceIsNormalized === true
    ? source
    : normalizeMathDelimiters(source, { preserveLineCount: withSrc });
  const referenceEntries = [...(options?.referenceEntries ?? [])];
  const definitions = new Map(referenceEntries.map(entry => [entry.label, entry.url]));
  // Resolve inline bodies only after the existing block loop has collected all
  // definitions. No second block grammar or URL rewriting pass is involved.
  const hasReferenceContext = options?.hasReferenceContext
    ?? (definitions.size > 0 || REFERENCE_DEFINITION_CANDIDATE.test(normalized));
  const pendingInlines: Array<() => void> = [];
  const parseDocumentInlines = (text: string, inComment = false, localImages = false, rawEnd?: RegExp, closesLiteralHtml = false, referenceStart = 0, htmlLimit = Infinity, quoteHtmlSpans?: Array<[number, number]>, rawElementBlockInitialIndent?: number) => {
    if (!hasReferenceContext) return parseMobileMarkdownInlines(text, inComment, localImages);
    const result: MobileMarkdownInline[] = [];
    // The block owns its entire closing line, even after the terminating marker.
    const referenceLimit = Math.min(htmlLimit, closesLiteralHtml ? text.lastIndexOf('\n') + 1 : Infinity);
    pendingInlines.push(() => result.push(...parseMobileMarkdownInlines(text, inComment, localImages, definitions, rawEnd, referenceLimit, referenceStart, quoteHtmlSpans, rawElementBlockInitialIndent)));
    return result;
  };
  const lines = normalized.split('\n');
  const blocks: MobileMarkdownBlock[] = [];
  const ranges: MobileMarkdownBlockRange[] = [];
  const previousParagraphs = new Map<number, ParagraphInlineSnapshot>();
  options?.previous?.blocks.forEach((block, index) => {
    const snapshot = paragraphInlineSnapshots.get(block);
    if (snapshot) previousParagraphs.set(options!.previous!.ranges[index].startLine, snapshot);
  });
  let reusedInlineUtf16Length = 0;
  const listIndents = [...(options?.listIndents ?? [])];
  const referenceListColumns = [...(options?.referenceListColumns ?? [])];
  const checkpoints: MobileMarkdownParseCheckpoint[] = [{
    charOffset,
    lineIndex: lineOffset,
    blockCount: blockIndexOffset,
    ...(listIndents.length ? { listIndents: [...listIndents] } : {}),
    ...(referenceListColumns.length ? { referenceListColumns: [...referenceListColumns] } : {}),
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
      // Child paragraphs, quotes and fences do not end their enclosing list.
      // Keep only ancestors whose marker starts left of the block's content.
      // A fence's body is literal text: its indentation cannot exit the list.
      const contextEnd = block.type === 'code' || block.type === 'mermaid' || block.type === 'math' || block.type === 'carousel'
        ? startLine + 1
        : endLineExclusive;
      let indent = Infinity;
      for (let line = startLine; line < contextEnd; line++) {
        if (lines[line]?.trim()) indent = Math.min(indent, leadingIndentColumns(lines[line]));
      }
      while (listIndents.length && listIndents[listIndents.length - 1] >= indent) listIndents.pop();
      while (referenceListColumns.length && referenceListColumns.at(-1)! > indent) referenceListColumns.pop();
    }
    blocks.push(block);
    ranges.push({
      startLine: lineNumber(startLine),
      endLineExclusive: lineNumber(endLineExclusive),
    });
  };
  let paragraph: string[] = [];
  let code: CodeFenceState | null = null;
  // display math 围栏状态($$ 与 $$ 之间;与 code fence 一样跨行收集)。
  let math: { lines: string[]; start: number; openingLine?: string; referenceListColumn?: number } | null = null;
  // 跨块 HTML 注释状态:<!-- 与 --> 之间隔空行时会被拆成多个块,后续块自身没有注释标记,
  // 必须把"仍在注释内"的状态带给 inline 解析,否则注释里的图片标记会被当正常图渲染(review 实捉)。
  // 代码围栏内是字面代码,不参与注释状态推进。
  let inHtmlComment = false;
  let paragraphStartsInComment = false;
  let paragraphReferenceHtmlEnd: RegExp | undefined;
  let paragraphHtmlLine: number | undefined;
  let paragraphIndentedCodeLines = 0;
  let paragraphStart = 0;
  // Only exclusion state for definitions inside raw HTML that survives blank lines.
  // Ordinary tags already stay in the existing open paragraph until a blank line.
  let referenceHtmlEnd: RegExp | undefined;
  let referenceHtmlBlock = false;
  let referenceBlockComment = false;
  let containerParagraphEnd = -1;
  let listHtmlIndent: number | undefined;
  let listQuoteSeed: { content: string; column: number; ownsBlockComment: boolean; hasLiteral: boolean; closedChild: boolean } | undefined;
  let listReferenceFence: { column: number; fence: ParsedOpeningCodeFence | '$$' } | undefined;
  let codeReferenceListColumn: number | undefined;
  let listReferenceCodeColumn: number | undefined;
  let closedListChild: { nextLine: number; column: number } | undefined;
  let rootHtmlBlockStart = -1;

  const referenceListChildColumn = (line: string) => {
    if (!hasReferenceContext || inHtmlComment || referenceHtmlEnd || referenceHtmlBlock) return undefined;
    const indent = leadingIndentColumns(line);
    return referenceListColumns.filter(column => column <= indent && indent - column <= 3).at(-1);
  };

  const rememberContainerParagraph = (content: string, endLine: number, startedInHtmlBlock: boolean, contentIndent?: number) => {
    // Lazy paragraph continuation still belongs to the Markdown container,
    // even though the Mobile renderer draws the next physical line separately.
    if (!hasReferenceContext) return;
    const nextIsDefinition = REFERENCE_DEFINITION_CANDIDATE.test(lines[endLine] ?? '');
    const openedContainerComment = inHtmlComment && !startedInHtmlBlock;
    if (!nextIsDefinition && !openedContainerComment) return;
    let tail = content;
    for (let depth = 0; tail && depth < REFERENCE_CONTAINER_PROBE_DEPTH; depth++) {
      const lines = tail.split('\n');
      const parsed = parseMobileMarkdownDocument(tail, { sourceIsNormalized: true, hasReferenceContext: false });
      const range = parsed.ranges.at(-1);
      if (!range || range.endLineExclusive !== lines.length) return;
      const block = parsed.blocks.at(-1);
      if (block?.type === 'paragraph') {
        const isIndentedCode = lines.slice(range.startLine).every(line => leadingIndentColumns(line) >= 4);
        if (isIndentedCode || endsInReferenceHtml(lines, range.startLine)) {
          if (openedContainerComment && contentIndent === undefined) inHtmlComment = false;
          if (openedContainerComment && contentIndent !== undefined) listHtmlIndent = contentIndent;
        } else if (nextIsDefinition && !isReferenceBlockBoundary(lines.at(-1)!, lines.length - 1 > range.startLine)) {
          containerParagraphEnd = endLine;
        }
        return;
      }
      if (block?.type === 'blockquote') {
        tail = lines.slice(range.startLine).map(line => line.replace(/^\s*>\s?/, '')).join('\n');
      } else if (block?.type === 'list_item') {
        tail = lines[range.startLine].replace(/^\s*(?:[-*]|\d+[.)])\s+/, '');
      } else {
        return;
      }
    }
    // Keep ambiguous source visible if deeply nested markup exhausts the probe.
    // Re-parsing every remaining prefix can otherwise block a streaming update.
    if (tail && nextIsDefinition) containerParagraphEnd = endLine;
  };

  const advanceReferenceHtmlAcrossFence = (line: string) => {
    if (referenceHtmlBlock && !line.trim()) referenceHtmlBlock = false;
    if (referenceHtmlEnd?.test(line)) referenceHtmlEnd = undefined;
  };

  const advanceReferenceCommentState = (line: string, inComment: boolean, initialEnd?: RegExp) => {
    if (!hasReferenceContext) return advanceHtmlCommentState(line, inComment);
    const scan = blankReferenceCodeSpans(line);
    const rawSpans = markdownReferenceLiteralSpans(blankEscapedAngles(scan), inComment, initialEnd, false, undefined, line);
    if (!rawSpans.length) return advanceHtmlCommentState(scan, inComment, true);
    const parts: string[] = [];
    let cursor = 0;
    for (const [start, end] of rawSpans) {
      parts.push(scan.slice(cursor, start), ' '.repeat(end - start));
      cursor = end;
    }
    parts.push(scan.slice(cursor));
    return advanceHtmlCommentState(parts.join(''), inComment, true);
  };

  const advanceDocumentCommentState = (line: string, inComment: boolean, initialEnd = referenceHtmlEnd, htmlLine = line) => {
    if (!hasReferenceContext) return advanceHtmlCommentState(line, inComment);
    // A blank-line-terminated HTML block owns its contents, including any
    // comment or raw tag opener that would otherwise survive the blank line.
    if (referenceHtmlBlock) return inComment;
    if (referenceBlockComment) {
      // The whole closing line belongs to this block; it cannot reopen it.
      referenceBlockComment = !line.includes('-->');
      return referenceBlockComment;
    }
    if (initialEnd) {
      if (initialEnd.test(line)) referenceHtmlEnd = undefined;
      return inComment;
    }
    if (!inComment) {
      const end = referenceRawHtmlEnd(htmlLine);
      if (end) {
        if (!end.test(line)) referenceHtmlEnd = end;
        return inComment;
      }
    }
    const nextComment = advanceReferenceCommentState(line, inComment, initialEnd);
    if (!nextComment) {
      referenceBlockComment = false;
    }
    return nextComment;
  };

  const allowLocalHtmlImages = options?.allowLocalHtmlImages === true;

  const flushParagraph = (lineIndex: number, closesLiteralHtml = false) => {
    const source = paragraph.join('\n');
    const text = source.trim();
    const htmlLimit = paragraphHtmlLine === undefined ? Infinity : paragraphHtmlLine === 0 ? 0
      : Math.max(0, paragraph.slice(0, paragraphHtmlLine).join('\n').length + 1 - (source.length - source.trimStart().length));
    const referenceStart = paragraphIndentedCodeLines === 0 ? 0 : paragraphIndentedCodeLines === paragraph.length ? text.length
      : Math.max(0, paragraph.slice(0, paragraphIndentedCodeLines).join('\n').length + 1 - (source.length - source.trimStart().length));
    paragraph = [];
    paragraphHtmlLine = undefined;
    paragraphIndentedCodeLines = 0;
    if (!text) return;
    const block: Extract<MobileMarkdownBlock, { type: 'paragraph' }> = {
      type: 'paragraph',
      key: `p:${lineNumber(lineIndex)}:${blockNumber()}`,
      ...(withSrc ? { srcLine: lineNumber(paragraphStart) } : {}),
      inlines: [],
    };
    const imageOnlyParagraph = !paragraphStartsInComment
      ? parseImageOnlyHtmlParagraph(text, allowLocalHtmlImages)
      : null;
    if (imageOnlyParagraph) {
      block.inlines = imageOnlyParagraph;
    } else if (!paragraphStartsInComment && !paragraphReferenceHtmlEnd && !closesLiteralHtml && htmlLimit === Infinity && referenceStart === 0 && !allowLocalHtmlImages && text.length >= 1024) {
      const previous = previousParagraphs.get(lineNumber(paragraphStart));
      const resolveParagraph = () => {
        const retained = previous && text.startsWith(previous.source) ? previous : undefined;
        const from = retained?.safeOffset ?? 0;
        const safeOffset = safeParagraphInlineEnd(text, from);
        // Safe atoms contain no reference brackets. Their cached nodes survive
        // definition changes, while the tail uses the final map after collection.
        const stable = joinParagraphInlines(retained?.stable ?? [],
          safeOffset > from ? parseMobileMarkdownInlines(text.slice(from, safeOffset)) : []);
        // A cached tail may begin partway through its original physical line.
        const beforeTail = text.slice(Math.max(0, safeOffset - 4), safeOffset);
        const rawInitialIndent = /(?:^|\n)( {0,3})$/.exec(beforeTail)?.[1].length ?? 4;
        block.inlines = joinParagraphInlines(stable,
          safeOffset < text.length ? parseMobileMarkdownInlines(text.slice(safeOffset), false, false, definitions, undefined, Infinity, 0, undefined, rawInitialIndent) : []);
        paragraphInlineSnapshots.set(block, { source: text, safeOffset, stable });
        reusedInlineUtf16Length += from;
      };
      if (hasReferenceContext) pendingInlines.push(resolveParagraph);
      else resolveParagraph();
    } else {
      block.inlines = parseDocumentInlines(text, paragraphStartsInComment, allowLocalHtmlImages, paragraphReferenceHtmlEnd, closesLiteralHtml, referenceStart, htmlLimit, undefined, 0);
    }
    pushBlock(block, paragraphStart, lineIndex);
  };

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const inListReferenceCode = listReferenceCodeColumn !== undefined && line.trim() !== ''
      && leadingIndentColumns(line) >= listReferenceCodeColumn;
    if (listReferenceCodeColumn !== undefined && !inListReferenceCode && line.trim()) {
      listReferenceCodeColumn = undefined;
      if (readMarkdownReferenceDefinition(line) && paragraph.length === paragraphIndentedCodeLines) flushParagraph(index);
    }
    if (listQuoteSeed && (!/^\s*>/.test(line) || leadingIndentColumns(line) < listQuoteSeed.column)) listQuoteSeed = undefined;
    if (listReferenceFence && line.trim()) {
      const { column, fence } = listReferenceFence;
      const indent = leadingIndentColumns(line);
      if (indent < column) {
        flushParagraph(index);
        listReferenceFence = undefined;
      } else {
        if (!paragraph.length) {
          paragraphStart = index;
          paragraphStartsInComment = false;
          paragraphReferenceHtmlEnd = undefined;
          paragraphHtmlLine = 0;
        }
        paragraph.push(line);
        if (indent - column <= 3 && (fence === '$$' ? line.trim() === '$$' : isClosingCodeFence(line, fence))) {
          flushParagraph(index + 1);
          listReferenceFence = undefined;
          closedListChild = { nextLine: index + 1, column };
        }
        continue;
      }
    }
    if (listHtmlIndent !== undefined) {
      if (!inHtmlComment && !referenceHtmlEnd && !referenceHtmlBlock) {
        listHtmlIndent = undefined;
      } else if (line.trim() && leadingIndentColumns(line) < listHtmlIndent) {
        // Outdent ends the list's HTML, not a literal HTML block at the root.
        flushParagraph(index);
        listHtmlIndent = undefined;
        inHtmlComment = referenceBlockComment = referenceHtmlBlock = false;
        referenceHtmlEnd = undefined;
      }
    }
    if (code) {
      advanceReferenceHtmlAcrossFence(line);
      if (isClosingCodeFence(line, code)) {
        pushBlock(
          buildCodeBlock(code, blockNumber(), withSrc, lineOffset, true, options?.insideCarousel === true, allowLocalHtmlImages),
          code.start,
          index + 1,
        );
        const column = codeReferenceListColumn;
        const relativeIndent = column === undefined ? -1 : leadingIndentColumns(line) - column;
        if (column !== undefined && relativeIndent >= 0 && relativeIndent <= 3) {
          closedListChild = { nextLine: index + 1, column };
        }
        code = null;
        codeReferenceListColumn = undefined;
        // Do not resume from a checkpoint that would lose the list-child boundary.
        if (closedListChild?.nextLine !== index + 1 && !inHtmlComment && !referenceHtmlEnd && !referenceHtmlBlock) checkpoints.push({
          charOffset: lineEndOffset(index),
          lineIndex: lineNumber(index + 1),
          blockCount: blockNumber(),
          ...(listIndents.length ? { listIndents: [...listIndents] } : {}),
          ...(referenceListColumns.length ? { referenceListColumns: [...referenceListColumns] } : {}),
        });
      } else {
        code.lines.push(stripCodeFenceIndent(line, code.indent));
      }
      continue;
    }

    if (math) {
      advanceReferenceHtmlAcrossFence(line);
      const mathClosingTrimmed = line.trimEnd();
      const closesMathFence = mathClosingTrimmed.trim() === '$$'
        || (
          mathClosingTrimmed.endsWith('$$')
          && !mathClosingTrimmed.endsWith('\\$$')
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
          const column = math.referenceListColumn;
          if (column !== undefined && referenceListChildColumn(line) === column) {
            closedListChild = { nextLine: index + 1, column };
          }
          if (closedListChild?.nextLine !== index + 1 && !inHtmlComment && !referenceHtmlEnd && !referenceHtmlBlock) checkpoints.push({
            charOffset: lineEndOffset(index),
            lineIndex: lineNumber(index + 1),
            blockCount: blockNumber(),
            ...(listIndents.length ? { listIndents: [...listIndents] } : {}),
            ...(referenceListColumns.length ? { referenceListColumns: [...referenceListColumns] } : {}),
          });
        } else {
          // 空围栏($$ 与 $$ 之间无内容):没有可渲染的公式,保持原文段落。
          // 渲染层(math WebView)因此永远不需要「空公式」占位文案,规避
          // 硬编码 UI 文案的 i18n 问题(规则 18,review 实捉)。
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
      if (hasReferenceContext && fence.markerLength >= 3 && !inHtmlComment && !referenceHtmlEnd && !referenceHtmlBlock) {
        const indent = leadingIndentColumns(line);
        codeReferenceListColumn = referenceListColumns.filter(column => column <= indent && indent - column <= 3).at(-1);
      }
      advanceReferenceHtmlAcrossFence(line);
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

    // display math 块:$$ 围栏(normalizeMathDelimiters 已把 \[...\] 归一成此
    // 形态;模型也会原生输出)。单行 $$x$$ 直接成块(不含内嵌 $$);
    // 裸 $$ 或以 $$ 开头但未在同行闭合的行开围栏跨行收集。
    const mathTrimmed = line.trim();
    const singleLineMath = mathTrimmed.match(/^\$\$((?:(?!\$\$).)+)\$\$$/);
    if (singleLineMath && singleLineMath[1].trim()) {
      const column = referenceListChildColumn(line);
      if (column !== undefined) closedListChild = { nextLine: index + 1, column };
      advanceReferenceHtmlAcrossFence(line);
      flushParagraph(index);
      pushBlock(
        buildMathBlock(singleLineMath[1], index, blockNumber(), withSrc, lineOffset),
        index,
        index + 1,
      );
      continue;
    }
    if (mathTrimmed === '$$' || (mathTrimmed.startsWith('$$') && !mathTrimmed.slice(2).includes('$$'))) {
      const referenceListColumn = referenceListChildColumn(line);
      flushParagraph(index);
      advanceReferenceHtmlAcrossFence(line);
      const firstBody = mathTrimmed.slice(2).trimStart();
      math = {
        lines: firstBody ? [firstBody] : [],
        start: index,
        openingLine: mathTrimmed === '$$' ? undefined : line,
        referenceListColumn,
      };
      continue;
    }

    if (!line.trim()) {
      referenceHtmlBlock = false;
      flushParagraph(index);
      // The final empty split segment after a trailing newline is not itself
      // a terminated line yet; retaining a checkpoint for it would advance
      // lineIndex one extra step on the next streaming append.
      if (!inHtmlComment && !referenceHtmlEnd && !listReferenceFence && listReferenceCodeColumn === undefined && paragraph.length === 0 && index < lines.length - 1) {
        if (!inHtmlComment && !referenceHtmlEnd) checkpoints.push({
          charOffset: lineEndOffset(index),
          lineIndex: lineNumber(index + 1),
          blockCount: blockNumber(),
          ...(listIndents.length ? { listIndents: [...listIndents] } : {}),
          ...(referenceListColumns.length ? { referenceListColumns: [...referenceListColumns] } : {}),
        });
      }
      continue;
    }

    const referenceLineHtmlEnd = referenceHtmlEnd;
    const insideReferenceHtml = Boolean(referenceHtmlEnd);
    if (referenceHtmlEnd?.test(line)) referenceHtmlEnd = undefined;
    const candidate = index !== containerParagraphEnd && !inHtmlComment && !insideReferenceHtml && !referenceHtmlBlock
      ? readMarkdownReferenceDefinition(line) : null;
    if (candidate && paragraph.length === paragraphIndentedCodeLines) {
      while (referenceListColumns.length && referenceListColumns.at(-1)! > leadingIndentColumns(line)) referenceListColumns.pop();
    }
    if (candidate && referenceListColumns.length === 0 && paragraph.length === paragraphIndentedCodeLines) {
      // The definition is deindented. End a root indented-code paragraph for
      // reference parsing without adding a new rendered block type.
      if (paragraph.length > 0) flushParagraph(index);
      listIndents.length = 0;
      if (!definitions.has(candidate.label)) {
        definitions.set(candidate.label, candidate.url);
        referenceEntries.push({ ...candidate, line: lineNumber(index) });
      }
      continue;
    }
    const lineStartsInComment = inHtmlComment;
    const afterClosedChild = closedListChild?.nextLine === index ? closedListChild : undefined;
    if (afterClosedChild && paragraph.length && !lineStartsInComment && !insideReferenceHtml && !referenceHtmlBlock) {
      const relative = stripReferenceListIndent(line, afterClosedChild.column);
      // The renderer may still have the continuation heading buffered as prose.
      // Only split it when the upcoming literal block needs its own scope.
      if (relative !== undefined && (leadingIndentColumns(relative) >= 4 || startsReferenceHtmlBlock(relative, true))) {
        flushParagraph(index);
      }
    }
    // The existing renderer keeps plain indented code in a paragraph. Work
    // out its reference scope before a literal "<!--" can open a comment.
    let isIndentedReferenceCodeLine = inListReferenceCode;
    if (!isIndentedReferenceCodeLine && hasReferenceContext && paragraphIndentedCodeLines === paragraph.length
      && index !== containerParagraphEnd && !lineStartsInComment && !insideReferenceHtml && !referenceHtmlBlock) {
      const indent = leadingIndentColumns(line);
      const owner = afterClosedChild && indent >= afterClosedChild.column
        ? afterClosedChild.column : referenceListColumns.filter(column => column <= indent).at(-1);
      // Less indentation than a wide marker's content column can still
      // lazily continue its prose unless a blank line separated the blocks.
      const startsNewBlock = index === 0 || !lines[index - 1].trim();
      if (owner === undefined) {
        isIndentedReferenceCodeLine = indent >= 4 && (referenceListColumns.length === 0 || startsNewBlock);
      } else if ((startsNewBlock || afterClosedChild?.column === owner) && indent - owner >= 4) {
        listReferenceCodeColumn = owner + 4;
        isIndentedReferenceCodeLine = true;
      }
    }
    let htmlLine = line;
    let rawHtmlEnd = referenceLineHtmlEnd;
    if (!isIndentedReferenceCodeLine && hasReferenceContext && !inHtmlComment && !insideReferenceHtml && !referenceHtmlBlock && /^[\t ]*</.test(line)) {
      const indent = leadingIndentColumns(line);
      const owner = referenceListColumns.filter(column => column <= indent).at(-1);
      if (owner !== undefined) {
        // HTML indentation is relative to the innermost list content column.
        htmlLine = ' '.repeat(Math.min(4, indent - owner)) + line.trimStart();
      }
      const followsOpenListItem = owner !== undefined && owner === referenceListColumns.at(-1)
        && afterClosedChild?.column !== owner
        && index > 0 && Boolean(lines[index - 1].trim()) && blocks.at(-1)?.type === 'list_item';
      rawHtmlEnd = referenceRawHtmlEnd(htmlLine);
      const startsBlock = (paragraph.length > 0 ? paragraph.length === paragraphIndentedCodeLines : !followsOpenListItem)
        || (owner === undefined && index === rootHtmlBlockStart);
      referenceHtmlBlock = !rawHtmlEnd && startsReferenceHtmlBlock(htmlLine, startsBlock);
      referenceBlockComment = !referenceHtmlBlock && /^ {0,3}<!--/.test(htmlLine);
      if (rawHtmlEnd || referenceHtmlBlock || referenceBlockComment) listHtmlIndent = owner;
    }
    const wasBlockComment = referenceBlockComment;
    if (!isIndentedReferenceCodeLine && !listQuoteSeed?.ownsBlockComment) {
      inHtmlComment = advanceDocumentCommentState(line, inHtmlComment, referenceLineHtmlEnd, htmlLine);
    }
    const closesLiteralHtml = (wasBlockComment && !inHtmlComment) || rawHtmlEnd?.test(line) === true;
    if (closesLiteralHtml && listHtmlIndent !== undefined) {
      closedListChild = { nextLine: index + 1, column: listHtmlIndent };
    }
    const htmlLimit = referenceHtmlBlock ? 0 : Infinity;
    // Keep the existing rendering of separators; only end reference collection
    // before a valid root definition on the next physical line.
    let endsAtReferenceBlock = false;
    const nextLine = lines[index + 1] ?? '';
    const nextMayBeHtml = hasReferenceContext && /^[\t ]*</.test(nextLine);
    if (hasReferenceContext && !inHtmlComment && !insideReferenceHtml && !referenceHtmlBlock
      && (nextMayBeHtml || readMarkdownReferenceDefinition(nextLine))) {
      const indent = leadingIndentColumns(line);
      const owner = referenceListColumns.filter(column => column <= indent).at(-1);
      const relativeLine = owner === undefined ? line : stripReferenceListIndent(line, owner) ?? line;
      const nextIsRoot = owner === undefined || leadingIndentColumns(nextLine) < referenceListColumns[0];
      const hasOpenParagraph = paragraph.length > 0 || (owner !== undefined && blocks.at(-1)?.type === 'list_item');
      if (isReferenceBlockBoundary(relativeLine, hasOpenParagraph)) {
        if (nextMayBeHtml && owner === undefined && !isIndentedReferenceCodeLine) rootHtmlBlockStart = index + 1;
        else endsAtReferenceBlock = !nextMayBeHtml && nextIsRoot;
      }
    }

    const heading = line.match(/^(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/);
    if (heading) {
      flushParagraph(index);
      pushBlock({
        type: 'heading',
        key: `h:${lineNumber(index)}:${blockNumber()}`,
        ...(withSrc ? { srcLine: lineNumber(index) } : {}),
        level: heading[1].length,
        inlines: parseDocumentInlines(heading[2].trim(), lineStartsInComment, allowLocalHtmlImages, referenceLineHtmlEnd, closesLiteralHtml, 0, htmlLimit),
      }, index, index + 1);
      continue;
    }

    if (!isIndentedReferenceCodeLine && /^\s*>\s?/.test(line)) {
      flushParagraph(index);
      const quoteStart = index;
      const quoteLines: string[] = [];
      const seed = listQuoteSeed;
      listQuoteSeed = undefined;
      let quoteListColumn = hasReferenceContext && !lineStartsInComment && !insideReferenceHtml && htmlLimit !== 0
        ? referenceListColumns.filter(column => column <= leadingIndentColumns(line)).at(-1) : undefined;
      let seedEndsAt: number | undefined;
      let quoteLength = 0;
      let literalPrefixEnd = 0;
      while (index < lines.length && /^\s*>\s?/.test(lines[index])) {
        if (quoteListColumn !== undefined
          && !REFERENCE_QUOTE_PREFIX.test(stripReferenceListIndent(lines[index], quoteListColumn) ?? '')) {
          quoteListColumn = undefined;
        }
        if (seed && seedEndsAt === undefined && leadingIndentColumns(lines[index]) < seed.column) seedEndsAt = quoteLines.length;
        const ownsSeededComment = seed?.ownsBlockComment && seedEndsAt === undefined;
        let closesHtml = closesLiteralHtml;
        if (index > quoteStart && !ownsSeededComment) {
          const startsInBlockComment = referenceBlockComment;
          const closesRaw = referenceHtmlEnd?.test(lines[index]) === true;
          inHtmlComment = advanceDocumentCommentState(lines[index], inHtmlComment);
          closesHtml = (startsInBlockComment && !inHtmlComment) || closesRaw;
        }
        const quoteLine = lines[index].replace(/^\s*>\s?/, '');
        quoteLines.push(quoteLine);
        quoteLength += quoteLine.length + 1;
        if (closesHtml) literalPrefixEnd = quoteLength;
        index += 1;
      }
      index -= 1;
      const quoteText = quoteLines.join('\n');
      const trimOffset = quoteText.length - quoteText.trimStart().length;
      const referenceStart = Math.max(0, literalPrefixEnd - trimOffset);
      let quoteHtmlSpans: Array<[number, number]> | undefined;
      let canLazyContinue = true;
      if (hasReferenceContext && htmlLimit !== 0) {
        if (seed && !literalPrefixEnd && !lineStartsInComment && !referenceLineHtmlEnd) {
          const owned = quoteLines.slice(0, seedEndsAt);
          const scan = scanQuoteReferenceBlocks([seed.content, ...owned], 0, trimOffset + seed.content.length + 1, false);
          quoteHtmlSpans = scan.spans;
          canLazyContinue = scan.canLazyContinue;
          if (seedEndsAt !== undefined) {
            const start = owned.join('\n').length + 1;
            for (const [from, to] of scanQuoteReferenceBlocks(quoteLines.slice(seedEndsAt), 0, 0, false).spans) {
              quoteHtmlSpans.push([Math.max(0, start + from - trimOffset), start + to - trimOffset]);
            }
          }
        } else if (quoteListColumn !== undefined || /<|\$\$|`{2}|~{2}| {4}|\t/.test(quoteText)) {
          const scan = scanQuoteReferenceBlocks(quoteLines, literalPrefixEnd, trimOffset, lineStartsInComment, referenceLineHtmlEnd);
          quoteHtmlSpans = scan.spans;
          canLazyContinue = scan.canLazyContinue;
        }
      }
      if (quoteListColumn !== undefined && !canLazyContinue) {
        closedListChild = { nextLine: index + 1, column: quoteListColumn };
      } else {
        rememberContainerParagraph(quoteText, index + 1, lineStartsInComment || insideReferenceHtml || referenceHtmlBlock);
      }
      pushBlock({
        type: 'blockquote',
        key: `quote:${lineNumber(quoteStart)}:${blockNumber()}`,
        ...(withSrc ? { srcLine: lineNumber(quoteStart) } : {}),
        inlines: parseDocumentInlines(quoteText.trim(), lineStartsInComment, allowLocalHtmlImages, referenceLineHtmlEnd, false, referenceStart, htmlLimit, quoteHtmlSpans),
      }, quoteStart, index + 1);
      continue;
    }

    const table = !isIndentedReferenceCodeLine && parseTableBlock(lines, index);
    if (table) {
      flushParagraph(index);
      const tableStart = index;
      // 注释状态按行推进:注释可能在表格中途开启/闭合(如某行含 <!--、后续行才有 -->),
      // 每个数据行的单元格用该行行首的注释状态解析,不再沿用表头行状态近似(review 实捉)。
      // 同一行内注释也可能跨单元格(| start <!-- | ![hidden] | --> |):每个 cell 以
      // "行首状态 + 前序 cell 逐个推进"后的状态解析,不再整行共用行首状态(review 实捉)。
      const parseCellsWithCommentState = (cells: readonly string[], rowState: boolean, closesHtml: boolean, rawEnd?: RegExp) => {
        let cellState = rowState;
        return cells.map((cell) => {
          const parsed = parseDocumentInlines(cell, cellState, allowLocalHtmlImages, rawEnd, closesHtml, 0, htmlLimit);
          cellState = advanceReferenceCommentState(cell, cellState);
          return parsed;
        });
      };
      const rowStartsInComment = new Map<number, boolean>();
      const rowRawEnds = new Map<number, RegExp>();
      const htmlClosingRows = new Set<number>();
      // Loose pipe rows can still be prose for reference scoping.
      let tableListColumn = !lineStartsInComment && !insideReferenceHtml ? referenceListChildColumn(line) : undefined;
      const separator = lines[index + 1] ?? '';
      if (tableListColumn !== undefined && (!isTableSeparator(separator) || parseTableRow(separator).length !== table.header.length)) {
        tableListColumn = undefined;
      }
      for (let consumed = index + 1; consumed <= table.endIndex; consumed += 1) {
        if (tableListColumn !== undefined) {
          const indent = leadingIndentColumns(lines[consumed]) - tableListColumn;
          if (indent < 0 || indent > 3) tableListColumn = undefined;
        }
        rowStartsInComment.set(consumed, inHtmlComment);
        if (referenceHtmlEnd) rowRawEnds.set(consumed, referenceHtmlEnd);
        const startsInBlockComment = referenceBlockComment;
        const closesRaw = referenceHtmlEnd?.test(lines[consumed]) === true;
        inHtmlComment = advanceDocumentCommentState(lines[consumed], inHtmlComment);
        if ((startsInBlockComment && !inHtmlComment) || closesRaw) htmlClosingRows.add(consumed);
      }
      const header = parseCellsWithCommentState(table.header, lineStartsInComment, closesLiteralHtml, referenceLineHtmlEnd);
      const rows = table.rows.map((row, rowIndex): MobileMarkdownTableRow => ({
        key: `tr:${lineNumber(row.lineIndex)}:${rowIndex}`,
        cells: parseCellsWithCommentState(row.cells, rowStartsInComment.get(row.lineIndex) ?? lineStartsInComment, htmlClosingRows.has(row.lineIndex), rowRawEnds.get(row.lineIndex)),
      }));
      index = table.endIndex;
      if (tableListColumn !== undefined && !inHtmlComment && !referenceHtmlEnd && !referenceHtmlBlock) {
        closedListChild = { nextLine: index + 1, column: tableListColumn };
      }
      pushBlock({
        type: 'table',
        key: `table:${lineNumber(tableStart)}:${blockNumber()}`,
        ...(withSrc ? { srcLine: lineNumber(tableStart) } : {}),
        header,
        rows,
      }, tableStart, table.endIndex + 1);
      continue;
    }

    // The legacy renderer may treat a spaced thematic break as a list item.
    // Keep that rendering, but do not let it replace the reference owner.
    let thematicListOwner: number | undefined;
    if (hasReferenceContext && !isIndentedReferenceCodeLine && !lineStartsInComment
      && !inHtmlComment && !insideReferenceHtml && !referenceHtmlEnd && !referenceHtmlBlock
      && /^[\t ]*[-*_]/.test(line)) {
      const indent = leadingIndentColumns(line);
      const owner = referenceListColumns.filter(column => column <= indent && indent - column <= 3).at(-1);
      if (owner !== undefined && REFERENCE_THEMATIC_BREAK.test(stripReferenceListIndent(line, owner) ?? '')) {
        thematicListOwner = owner;
        closedListChild = { nextLine: index + 1, column: owner };
      }
    }
    const list = !isIndentedReferenceCodeLine && line.match(/^(\s*)([-*]|\d+[.)])\s+(.+)$/);
    if (list) {
      flushParagraph(index);
      // Use observed indentation levels rather than assuming two/four spaces:
      // both conventions (and tab stops) must yield the same parent/sibling tree.
      const indent = leadingIndentColumns(list[1]);
      while (listIndents.length && listIndents[listIndents.length - 1] > indent) listIndents.pop();
      if (listIndents.at(-1) !== indent) listIndents.push(indent);
      const depth = listIndents.length - 1;
      const padding = /^(\s*)(?:[-*]|\d+[.)])(\s+)/.exec(line)!;
      const paddedColumn = leadingIndentColumns(padding[0].replace(/\S/g, ' '));
      const markerColumn = leadingIndentColumns(padding[0].slice(0, -padding[2].length).replace(/\S/g, ' '));
      const contentColumn = paddedColumn - markerColumn > 4 ? markerColumn + 1 : paddedColumn;
      if (thematicListOwner === undefined) {
        while (referenceListColumns.length && referenceListColumns.at(-1)! > indent) referenceListColumns.pop();
        if (!endsAtReferenceBlock) referenceListColumns.push(contentColumn);
      }
      const marker = list[2];
      const task = list[3].match(/^\[([ xX])\]\s+(.+)$/);
      const itemText = task ? task[2] : list[3];
      // Markup starting in the marker's content owns the indented body.
      // Keep the existing item renderer and only exclude reference syntax.
      const canOpenListLiteral = hasReferenceContext && thematicListOwner === undefined && !endsAtReferenceBlock && !lineStartsInComment && !referenceHtmlEnd
        && !insideReferenceHtml && !referenceHtmlBlock;
      let opensListCode = canOpenListLiteral && paddedColumn - markerColumn > 4;
      let literalContent = list[3];
      let literalColumn = contentColumn;
      if (canOpenListLiteral && !opensListCode) {
        for (let nesting = 0; nesting < REFERENCE_CONTAINER_PROBE_DEPTH; nesting++) {
          const quote = REFERENCE_QUOTE_PREFIX.exec(literalContent);
          if (quote) {
            const seed = literalContent.slice(quote[0].length);
            let ownsBlockComment = false;
            let hasLiteral = false;
            if (/<|\$\$|`{2}|~{2}| {4}|\t/.test(seed)) {
              const { spans } = scanQuoteReferenceBlocks([seed], 0, 0, false, undefined, () => { ownsBlockComment = true; });
              hasLiteral = spans.length > 0;
            }
            // Even plain prose can prevent an indented continuation from opening code.
            listQuoteSeed = { content: seed, column: literalColumn, ownsBlockComment, hasLiteral, closedChild: isReferenceBlockBoundary(seed, false) };
            break;
          }
          const nested = readReferenceListPrefix(literalContent);
          if (!nested) break;
          literalContent = literalContent.slice(nested.length);
          literalColumn += nested.columns;
          if (nested.excessIndent) {
            opensListCode = true;
            break;
          }
        }
      }
      if (opensListCode) listReferenceCodeColumn = literalColumn + 4;
      const canOpenListMarkup = canOpenListLiteral && !opensListCode;
      const opensListComment = canOpenListMarkup && /^ {0,3}<!--/.test(literalContent);
      const listRawEnd = opensListComment ? /-->/ : canOpenListMarkup ? referenceRawHtmlEnd(literalContent) : undefined;
      const listRawClosesHere = listRawEnd?.test(literalContent);
      // A closed marker-line child cannot have a lazy paragraph continuation.
      if (canOpenListMarkup && (listQuoteSeed ? listQuoteSeed.closedChild : listRawClosesHere || isReferenceBlockBoundary(literalContent, false))) {
        closedListChild = { nextLine: index + 1, column: literalColumn };
      }
      // Container-owned comments must not also live in the document's inline
      // state. The direct marker uses a list terminator and the seed uses the
      // existing quote-local literal scanner.
      if (opensListCode || opensListComment || listQuoteSeed?.ownsBlockComment) inHtmlComment = false;
      const opensListHtml = canOpenListMarkup && !listRawEnd && startsReferenceHtmlBlock(literalContent, true);
      const itemFence = canOpenListMarkup && !listRawEnd && !opensListHtml ? parseOpeningCodeFence(literalContent) : null;
      const itemMath = canOpenListMarkup && !listRawEnd && !opensListHtml && parseReferenceMathFence(literalContent);
      if (itemMath === 'single') {
        closedListChild = { nextLine: index + 1, column: literalColumn };
      }
      if (itemMath === 'open' || (itemFence && itemFence.markerLength >= 3)) {
        listReferenceFence = { column: literalColumn, fence: itemMath === 'open' ? '$$' : itemFence! };
      }
      if (listRawEnd && !listRawClosesHere) referenceHtmlEnd = listRawEnd;
      if (opensListHtml) referenceHtmlBlock = true;
      if ((listRawEnd && referenceHtmlEnd === listRawEnd) || opensListHtml) listHtmlIndent = literalColumn;
      const opensListLiteral = Boolean(opensListCode || listRawEnd || opensListHtml || listReferenceFence || itemMath || listQuoteSeed?.hasLiteral);
      if (!endsAtReferenceBlock && !opensListLiteral && closedListChild?.nextLine !== index + 1) {
        rememberContainerParagraph(itemText, index + 1, lineStartsInComment || insideReferenceHtml || referenceHtmlBlock, contentColumn);
      }
      pushBlock({
        type: 'list_item',
        key: `li:${lineNumber(index)}:${blockNumber()}`,
        ...(withSrc ? { srcLine: lineNumber(index) } : {}),
        ordered: /^\d/.test(marker),
        marker,
        ...(depth ? { depth } : {}),
        checked: task ? task[1].toLowerCase() === 'x' : undefined,
        inlines: parseDocumentInlines(itemText, lineStartsInComment, allowLocalHtmlImages, referenceLineHtmlEnd, closesLiteralHtml, 0, opensListLiteral ? 0 : htmlLimit),
      }, index, index + 1);
      continue;
    }

    if (paragraph.length === 0) {
      paragraphStartsInComment = lineStartsInComment;
      paragraphReferenceHtmlEnd = referenceLineHtmlEnd;
      paragraphStart = index;
    }
    if (referenceHtmlBlock) paragraphHtmlLine ??= paragraph.length;
    // Preserve the literal prefix before paragraph trimming discards indent.
    // Indented lines cannot start a code block in an open prose paragraph.
    if (isIndentedReferenceCodeLine) paragraphIndentedCodeLines++;
    if (hasReferenceContext && !isIndentedReferenceCodeLine && !lineStartsInComment && !inHtmlComment
      && !insideReferenceHtml && !referenceHtmlEnd && !referenceHtmlBlock && /[#=-]/.test(line)) {
      const indent = leadingIndentColumns(line);
      const owner = referenceListColumns.filter(column => column <= indent && indent - column <= 3).at(-1);
      if (owner !== undefined) {
        const relative = stripReferenceListIndent(line, owner) ?? '';
        const followsOpenListParagraph = owner === referenceListColumns.at(-1) && afterClosedChild?.column !== owner
          && index > 0 && Boolean(lines[index - 1].trim())
          && (paragraph.length > paragraphIndentedCodeLines || blocks.at(-1)?.type === 'list_item');
        if (REFERENCE_ATX_BOUNDARY.test(relative) || (followsOpenListParagraph && REFERENCE_SETEXT_UNDERLINE.test(relative))) {
          closedListChild = { nextLine: index + 1, column: owner };
        }
      }
    }
    paragraph.push(line);
    // Delimited blocks end on the closing line. Inline comments and HTML
    // blocks that extend to the next blank line keep their current scope.
    if (closesLiteralHtml || endsAtReferenceBlock) flushParagraph(index + 1, closesLiteralHtml);
  }

  if (code) {
    pushBlock(
      buildCodeBlock(code, blockNumber(), withSrc, lineOffset, false, options?.insideCarousel === true, allowLocalHtmlImages),
      code.start,
      lines.length,
    );
  }
  if (math) {
    // 未闭合的 $$ 围栏(streaming 中途):不升级成 math 块——math 块渲染在
    // WebView 里,source 随流式每 tick 变化会触发整页 reload,滚动/性能上
    // 不可接受。按原文段落展示(含开围栏的 $$ 行),闭合后下一轮重解析自然
    // 升级成 math 块——与 mermaid「fence 未闭合先当 code、闭合才进 WebView」
    // 的口径一致。
    paragraphStart = math.start;
    paragraphStartsInComment = false;
    paragraph = math.openingLine !== undefined
      ? [math.openingLine, ...math.lines.slice(math.lines.length > 0 && math.openingLine.trim().slice(2).trimStart() === math.lines[0] ? 1 : 0)]
      : ['$$', ...math.lines];
  }
  flushParagraph(lines.length);
  pendingInlines.forEach(resolve => resolve());
  const result: MobileMarkdownParseResult = {
    source: normalized,
    blocks,
    ranges,
    checkpoints,
    incremental: false,
    reusedBlockCount: 0,
    parsedSourceUtf16Length: normalized.length,
    reusedInlineUtf16Length,
  };
  documentReferences.set(result, { entries: referenceEntries, active: hasReferenceContext });
  return result;
}

// Message rows remount whenever a task reopens or a row scrolls back into the draw window
// (production lists do not recycle rows). Settled bodies keep their text, so reuse their
// parsed blocks process-wide instead of parsing the same Markdown on every mount. Parse
// results are never mutated after creation; bounded by entries and source length.
const PARSED_DOCUMENT_CACHE_MAX_ENTRIES = 400;
const PARSED_DOCUMENT_CACHE_MAX_UTF16 = 600_000;
const PARSED_DOCUMENT_MAX_ENTRY_UTF16 = 120_000;
const parsedDocumentCache = new Map<string, MobileMarkdownParseResult>();
let parsedDocumentCacheUtf16 = 0;

/** A settled body's earlier parse result, or undefined. Refreshes its recency. */
export function cachedMobileMarkdownDocument(input: string): MobileMarkdownParseResult | undefined {
  const cached = parsedDocumentCache.get(input);
  if (!cached) return undefined;
  parsedDocumentCache.delete(input);
  parsedDocumentCache.set(input, cached);
  return cached;
}

/** Keep a settled body's parse result for later mounts. Streaming text should not be stored. */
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

/** Account switch / sign-out and tests: drop every cached body. */
export function clearMobileMarkdownDocumentCache(): void {
  parsedDocumentCache.clear();
  parsedDocumentCacheUtf16 = 0;
}

/**
 * Reparse only the suffix of an append-only Markdown stream when a previously
 * parsed document exposes a safe block boundary. Any non-append edit falls
 * back to the regular parser so callers retain the existing semantics.
 */
export function parseMobileMarkdownIncremental(
  input: string,
  previous?: MobileMarkdownParseResult | null,
): MobileMarkdownParseResult {
  const normalizedInput = normalizeMathDelimiters(input.replace(/\r\n/g, '\n'));

  if (!previous || !normalizedInput.startsWith(previous.source)) {
    return parseMobileMarkdownDocument(input);
  }

  // normalizeMathDelimiters can resolve a delimiter that was incomplete in an
  // earlier streaming flush. In that case the normalized prefix itself changes
  // when new text closes `\\(` / `\\[`, so reusing blocks from the old result
  // would preserve stale inline semantics. Complete escaped math pairs are
  // stable and do not need to disable incremental parsing.
  if (hasUnclosedEscapedMathDelimiter(previous.source)
    || hasUnclosedEscapedMathDelimiter(normalizedInput)) {
    return parseMobileMarkdownDocument(input);
  }

  const previousReferences = documentReferences.get(previous);
  // A definition-shaped literal can change paragraph boundaries even when the
  // final definition map is empty. Once present, append-only input keeps it.
  if (!previousReferences || (!previousReferences.active && REFERENCE_DEFINITION_CANDIDATE.test(normalizedInput))) {
    return parseMobileMarkdownDocument(input);
  }

  const checkpoint = [...previous.checkpoints]
    .reverse()
    .find((candidate) => (
      candidate.charOffset > 0
      && candidate.charOffset <= previous.source.length
      && candidate.blockCount <= previous.blocks.length
      // A checkpoint at EOF without a trailing newline points into the last
      // line. An append that does not begin with a newline mutates that line,
      // so this checkpoint is no longer safe to reuse (an earlier checkpoint,
      // if any, may still be selected by the reverse scan).
      && !(
        candidate.charOffset === previous.source.length
        && !previous.source.endsWith('\n')
        && normalizedInput[candidate.charOffset] !== '\n'
      )
    ));

  if (!checkpoint) return parseMobileMarkdownDocument(input, { previous });

  let suffixCharOffset = checkpoint.charOffset;
  let suffix = normalizedInput.slice(suffixCharOffset);
  // A checkpoint after a line's final character points at the next logical
  // line. If the old source did not already contain that line terminator, the
  // first appended newline is only the separator and must not create an extra
  // empty line in the suffix parser.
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
      referenceListColumns: checkpoint.referenceListColumns,
      referenceEntries: previousReferences.entries.filter(entry => entry.line < checkpoint.lineIndex),
      hasReferenceContext: previousReferences.active,
      lineOffset: checkpoint.lineIndex,
      blockIndexOffset: checkpoint.blockCount,
      charOffset: suffixCharOffset,
      previous,
    },
  );

  const suffixReferences = documentReferences.get(suffixResult)!;
  const signature = (items: readonly MarkdownReferenceEntry[]) => JSON.stringify(items.map(({label, url}) => [label, url]));
  if (signature(suffixReferences.entries) !== signature(previousReferences.entries)) {
    return parseMobileMarkdownDocument(input);
  }
  const result: MobileMarkdownParseResult = {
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
  documentReferences.set(result, suffixReferences);
  return result;
}

function hasUnclosedEscapedMathDelimiter(source: string): boolean {
  const openParen = source.lastIndexOf('\\(');
  const closeParen = source.lastIndexOf('\\)');
  const openBracket = source.lastIndexOf('\\[');
  const closeBracket = source.lastIndexOf('\\]');
  return openParen > closeParen || openBracket > closeBracket;
}

/** display math 块构造:text 存去围栏后的 LaTeX 源码(trim 掉围栏内缘空白)。 */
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

// 收集正文里的全部图片 inline(段落/标题/引用/列表 + 表格单元格),供会话图集(全屏查看器横滑翻页)使用。
// 先用廉价正则短路:绝大多数消息不含图片,不为它们付整段 Markdown 解析的开销(gallery 收集跑在列表 useMemo 热路径)。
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
        case 'math':
        case 'code':
          break;
      }
    }
  };
  visitBlocks(parseMobileMarkdown(input, options?.allowLocalHtmlImages ? { allowLocalHtmlImages: true } : undefined));
  return images;
}

/**
 * Markdown 图片地址 → 手机可消费地址。本地相对路径必须在消费点结合被控端
 * workdir 解析,再复用既有 xdt-file/media:fetch 链路;不让手机尝试读取 file://。
 * 原始路径只在这里解包一次,避免空格、%20 与字面百分号被二次编码。cacheKey
 * 用消息身份区分同一路径的后续引用,让手机端按 URL 缓存的 resolver 不复用旧图。
 * SSH 会话额外携带 sessionId + remoteHostId + workdir；被控端必须按 sessionId
 * 反查可信 SSH 上下文后再走 file-service，绝不能只信 Markdown URL 里的路径边界。
 */
export function mobileMarkdownImageUrlForWorkdir(
  url: string,
  workdir?: string,
  cacheKey?: string,
  remoteHostId?: string,
  sessionId?: string,
): string | null {
  if (SAFE_IMAGE_SRC_RE.test(url)) {
    const normalized = normalizeImageUrlScheme(url);
    if (!normalized.startsWith('xdt-file://')) return normalized;
    try {
      const parsed = new URL(normalized);
      if (!parsed.searchParams.get('path')) return null;
      // 旧 cache key 同样来自 Markdown，不得影响当前消息的资源身份；统一在上下文后重建。
      parsed.searchParams.delete('v');
      if (remoteHostId) {
        if (!workdir || !sessionId) return null;
        // 必须覆盖而非 append：Markdown 来源不可信，旧参数不得选择其它 SSH 会话/host/workdir。
        parsed.searchParams.delete('sessionId');
        parsed.searchParams.delete('remoteHostId');
        parsed.searchParams.delete('workdir');
        parsed.searchParams.set('sessionId', sessionId);
        parsed.searchParams.set('remoteHostId', remoteHostId);
        parsed.searchParams.set('workdir', workdir);
      } else {
        // 本地会话同样不能信任 Markdown 自带的 SSH context，否则会把本机取件导向任意 SSH host。
        parsed.searchParams.delete('sessionId');
        parsed.searchParams.delete('remoteHostId');
        parsed.searchParams.delete('workdir');
      }
      if (cacheKey) parsed.searchParams.set('v', cacheKey);
      return parsed.toString();
    } catch {
      return null;
    }
  }
  if (!workdir || !classifyChatPathLinkTarget(url)) return null;
  const absPath = resolveChatAbsPath(url, workdir);
  const base = `xdt-file://open?path=${encodeURIComponent(absPath)}`;
  if (remoteHostId && !sessionId) return null;
  const sshContext = remoteHostId && sessionId
    ? `&sessionId=${encodeURIComponent(sessionId)}&remoteHostId=${encodeURIComponent(remoteHostId)}&workdir=${encodeURIComponent(workdir)}`
    : '';
  const version = cacheKey ? `&v=${encodeURIComponent(cacheKey)}` : '';
  return `${base}${sshContext}${version}`;
}

/** Automatic previews must not upload arbitrary model-named files. Explicit
 * clicks keep the existing viewer path; the Host enforces baseDir after realpath. */
export function mobileMarkdownManagedImagePreviewUrl(
  url: string, workdir?: string, cacheKey?: string, remoteHostId?: string, sessionId?: string,
): string | null {
  const resolved = mobileMarkdownImageUrlForWorkdir(url, workdir, cacheKey, remoteHostId, sessionId);
  if (!resolved || isMobileMarkdownImageDirectUrl(resolved)) return null;
  if (!resolved.startsWith('xdt-file://')) return resolved;
  if (!workdir) return null;
  const parsed = new URL(resolved);
  const file = parsed.searchParams.get('path');
  if (!file || toWorkdirRel(workdir, file) === null) return null;
  // Do not trust baseDir supplied in Markdown (including duplicate parameters).
  parsed.searchParams.delete('baseDir');
  parsed.searchParams.set('baseDir', workdir);
  return parsed.toString();
}

// 流式(native)路径下正文图片的缩略图尺寸:默认宽 150,宽高都封顶 220。有声明宽高时按比例
// 换算,但换算结果同样封顶——width/height 只过了「1-4 位纯数字」白名单,height="9999" 这类
// 极端比例若不封顶会在流式阶段渲染出近万像素高的图,撑爆气泡(review P2)。
/**
 * 可跨段选择的「文本运行组」分组:把连续的纯文本块(段落 / 标题 / 列表项,且不含直连内联图)
 * 合并为一个 text_run —— 渲染层将整个 run 塞进同一个原生文本视图(iOS UITextView / Android Text),
 * 原生选择即可横跨这些块。代码块 / 表格 / mermaid / 引用 / 含直连图的块保持独立(single),
 * 它们承载非文本结构(横向滚动 / 边框 / 内嵌 View),不能进原生文本树,选择也天然止步于此。
 */
export type MobileMarkdownTextRunBlock =
  Extract<MobileMarkdownBlock, { type: 'paragraph' | 'heading' | 'list_item' }>
  & { textRunContinuation?: boolean };

export type MobileMarkdownBlockGroup =
  | { type: 'text_run'; key: string; blocks: MobileMarkdownTextRunBlock[]; textRunContinuation?: boolean }
  | { type: 'single'; key: string; block: MobileMarkdownBlock };

export interface MobileMarkdownTextRunGroupingOptions {
  /** Only actual native image previews break text selection; text chips do not. */
  imageRendersPreview?: (image: MobileMarkdownImageInline) => boolean;
  /**
   * Upper bound for one selectable native text view. Undefined keeps the
   * historical "merge until a non-text block" behavior.
   */
  maxTextRunBlocks?: number;
  /** Same guard by rendered inline text length, measured in JS UTF-16 units. */
  maxTextRunUtf16Length?: number;
  /** Same guard by the number of inline fragments rendered as nested native text spans. */
  maxTextRunInlineFragments?: number;
}

const MOBILE_MARKDOWN_TEXT_RUN_BLOCK_SEPARATOR_UTF16_LENGTH = 2;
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
  for (const block of blocks) {
    if (isTextRunBlock(block, options?.imageRendersPreview)) {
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
    } else {
      flushRun();
      groups.push({ type: 'single', key: block.key, block });
    }
  }
  flushRun();
  return groups;
}

function isTextRunBlock(
  block: MobileMarkdownBlock,
  imageRendersPreview: (image: MobileMarkdownImageInline) => boolean = (image) => isMobileMarkdownImageDirectUrl(image.url),
): block is MobileMarkdownTextRunBlock {
  if (block.type !== 'paragraph' && block.type !== 'heading' && block.type !== 'list_item') {
    return false;
  }
  // Only image previews embed Views; fallback text chips remain selectable.
  return !block.inlines.some(
    (inline) => inline.type === 'image' && imageRendersPreview(inline),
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
  if (block.type === 'list_item' && !block.textRunContinuation) {
    return inlineLength + mobileMarkdownListMarkerText(block).length;
  }
  return inlineLength;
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
    maxTextRunUtf16Length - (chunks.length === 0 ? mobileMarkdownTextRunBlockPrefixLength(block) : 0),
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
    if (inline.type === 'image') {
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

function mobileMarkdownTextRunBlockPrefixLength(block: MobileMarkdownTextRunBlock): number {
  if (block.type !== 'list_item' || block.textRunContinuation) return 0;
  return mobileMarkdownListMarkerText(block).length;
}

/** Exact visible prefix shared by native rendering and UTF-16 run budgets. */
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

// 图片查看器标题:优先 alt,否则取 URL 文件名(尽量解码),兜底「图片」。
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

function isClosingCodeFence(line: string, code: Pick<CodeFenceState, 'marker' | 'markerLength'>): boolean {
  const trimmed = line.trim();
  if (trimmed.length < code.markerLength) return false;
  for (let index = 0; index < trimmed.length; index += 1) {
    if (trimmed[index] !== code.marker) return false;
  }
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
  references: MarkdownReferenceDefinitions = new Map(),
  referenceRawEnd?: RegExp,
  referenceLimit = Infinity,
  referenceStart = 0,
  quoteHtmlSpans?: Array<[number, number]>,
  rawElementBlockInitialIndent?: number,
): MobileMarkdownInline[] {
  return parseInlines(input, startsInsideHtmlComment, false, allowLocalHtmlImages, references, referenceRawEnd, referenceLimit, referenceStart, quoteHtmlSpans, rawElementBlockInitialIndent);
}

function parseInlines(
  input: string,
  startsInsideHtmlComment: boolean,
  imagesAsText: boolean,
  allowLocalHtmlImages = false,
  references: MarkdownReferenceDefinitions = new Map(),
  referenceRawEnd?: RegExp,
  referenceLimit = Infinity,
  referenceStart = 0,
  quoteHtmlSpans?: Array<[number, number]>,
  rawElementBlockInitialIndent?: number,
): MobileMarkdownInline[] {
  const out: MobileMarkdownInline[] = [];
  // Emphasis already checks the surrounding literal span before passing any
  // definitions down. Its legacy comment hint only applies to ordinary inlines.
  const referenceStartsInsideComment = !imagesAsText && startsInsideHtmlComment;
  const context = createInlineParseContext(input, startsInsideHtmlComment, allowLocalHtmlImages, references, referenceRawEnd, referenceStartsInsideComment, referenceLimit, referenceStart, quoteHtmlSpans, rawElementBlockInitialIndent);
  let cursor = 0;
  while (cursor < input.length) {
    const token = findNextInlineToken(input, cursor, context);
    if (!token) {
      pushText(out, input.slice(cursor));
      break;
    }
    if (token.index > cursor) pushText(out, input.slice(cursor, token.index));
    if (isMarkedInline(token.inline)) {
      out.push(...parseMarkedInlines(token.inline.type, token.inline.text, token.index, context));
    } else if (imagesAsText && token.inline.type === 'image') {
      pushText(out, input.slice(token.index, token.end));
    } else {
      out.push(token.inline);
    }
    cursor = token.end;
  }
  return out.length > 0 ? out : [{ type: 'text', text: input }];
}

/** 该 inline 是否呈现为某种强调:自身就是该类型,或被外层同类强调包裹(marks)。样式消费方统一用它判断。 */
export function mobileMarkdownInlineHasMark(inline: MobileMarkdownInline, mark: MobileMarkdownInlineMark): boolean {
  return inline.type === mark || inline.marks?.includes(mark) === true;
}

function isMarkedInline(
  inline: MobileMarkdownInline,
): inline is Extract<MobileMarkdownInline, { type: MobileMarkdownInlineMark }> {
  return inline.type === 'strong' || inline.type === 'emphasis' || inline.type === 'strikethrough';
}

// 强调内容再解析一遍并拍平(见 MobileMarkdownInlineMark 的说明)。内层文本严格短于外层,
// 递归必然收敛;强调起点在 HTML 注释里时内层也按注释内处理,注释里的裸路径不会被点亮。
// 强调里的图片保持原文:GitHub review 常见 `**<sub>![P2 Badge](…)</sub> 标题**`,渲染成
// 图片预览会把小徽章撑成大图并打断可选中的正文;原文仍整段占位,`[alt](url)` 不会被当成链接。
function parseMarkedInlines(
  mark: MobileMarkdownInlineMark,
  text: string,
  index: number,
  context: InlineParseContext,
): MobileMarkdownInline[] {
  const innerStartsInsideHtmlComment = context.needsCommentCheck
    && isInsideHtmlComment(context.commentProbe(), index, context.startsInsideHtmlComment);
  return parseInlines(text, innerStartsInsideHtmlComment, true, context.allowLocalHtmlImages, context.referenceIsLiteral(index) ? new Map() : context.references).map((inline) => (
    inline.type === 'text'
      ? { type: mark, text: inline.text }
      : { ...inline, marks: [mark, ...(inline.marks ?? [])] }
  ));
}

/** Mobile 只把 `~~` 当删除线，单个 `~` 是普通字符，不能当 URL 包裹标记。 */
function mobileMarkdownWrapMarker(prefix: string): string | null {
  const marker = markdownWrapMarkerFromPrefix(prefix);
  return marker === '~' ? null : marker;
}

// A context lives only for this immutable paragraph/recursive emphasis body.
// Image guards inspect the whole paragraph, not the remaining suffix: a later
// disallowed HTML tag must still suppress an earlier image. Prepare those masks
// lazily once rather than copying/scanning the paragraph for every inline token.
function createInlineParseContext(input: string, startsInsideHtmlComment: boolean, allowLocalHtmlImages = false, references: MarkdownReferenceDefinitions = new Map(), referenceRawEnd?: RegExp, referenceStartsInsideComment = startsInsideHtmlComment, referenceLimit = Infinity, referenceStart = 0, quoteHtmlSpans?: Array<[number, number]>, rawElementBlockInitialIndent?: number) {
  let probe: string | undefined;
  let imagesAllowed: boolean | undefined;
  let bareUrl: ReturnType<typeof matchBareUrl> | undefined;
  let markdownLink: ReturnType<typeof matchMarkdownLink> | undefined;
  let localPathLink: ReturnType<typeof matchLocalPathLink> | undefined;
  let linkLabelStarts: Map<number, number> | undefined;
  let reference: ReturnType<typeof nextMarkdownReference> | undefined;
  let literalSpans: Array<[number, number]> | undefined;
  const commentProbe = () => (probe ??= blankEscapedAngles(blankCodeSpans(input)));
  let codeSpanEnds: ReadonlyMap<number, number> | undefined;
  const getCodeSpanEnds = () => (codeSpanEnds ??= markdownCodeSpanEnds(input));
  const getLinkLabelStarts = () => (linkLabelStarts ??= buildMarkdownLinkLabelStarts(input, getCodeSpanEnds()));
  return {
    startsInsideHtmlComment,
    references,
    referenceLimit,
    referenceIsLiteral: (index: number) => {
      if (!references.size) return false;
      if (index < referenceStart || index >= referenceLimit) return true;
      if (!literalSpans) {
        // Quote-local raw block bodies are blanked before scanning inline
        // markup so a comment inside literal HTML cannot leak out of the block.
        const source = quoteHtmlSpans?.length ? blankReferenceRanges(input, quoteHtmlSpans) : input;
        const body = source.slice(referenceStart);
        const runs = referenceStart === 0 && source === input ? getCodeSpanEnds() : markdownCodeSpanEnds(body);
        const probe = blankEscapedAngles(blankReferenceCodeSpans(body, runs));
        literalSpans = markdownReferenceLiteralSpans(probe, referenceStart === 0 && referenceStartsInsideComment, referenceStart === 0 ? referenceRawEnd : undefined, true, rawElementBlockInitialIndent, body)
          .map(([start, end]) => [start + referenceStart, end + referenceStart]);
        // The legacy code renderer may tokenize an inner, shorter backtick
        // run. Reference eligibility follows the actual equal-length span.
        for (const [start, end] of runs) literalSpans.push([start + referenceStart, end + referenceStart]);
        if (quoteHtmlSpans?.length) literalSpans.push(...quoteHtmlSpans);
        const inlineLinks = input.includes('](') ? inlineMarkdownLinkRanges(input, getLinkLabelStarts()) : [];
        literalSpans.push(...inlineLinks);
        if (runs.size || quoteHtmlSpans?.length || inlineLinks.length) {
          literalSpans.sort(([a], [b]) => a - b);
          // The binary lookup needs disjoint ranges (e.g. code inside a tag).
          let count = 0;
          for (const span of literalSpans) {
            const last = literalSpans[count - 1];
            if (last && span[0] <= last[1]) last[1] = Math.max(last[1], span[1]);
            else literalSpans[count++] = [...span];
          }
          literalSpans.length = count;
        }
      }
      let left = 0;
      let right = literalSpans.length - 1;
      while (left <= right) {
        const middle = (left + right) >>> 1;
        const [start, end] = literalSpans[middle];
        if (index < start) right = middle - 1;
        else if (index >= end) left = middle + 1;
        else return true;
      }
      return false;
    },
    referenceCrossesQuoteLiteral: (start: number, end: number) => {
      if (!quoteHtmlSpans?.length) return false;
      // Quote spans cover block boundaries. Inline code and inline links use
      // start-only checks so a valid reference can retain those label forms.
      let left = 0;
      let right = quoteHtmlSpans.length - 1;
      while (left <= right) {
        const middle = (left + right) >>> 1;
        const [literalStart, literalEnd] = quoteHtmlSpans[middle];
        if (end <= literalStart) right = middle - 1;
        else if (start >= literalEnd) left = middle + 1;
        else return true;
      }
      return false;
    },
    nextReference: (from: number) => {
      from = Math.max(from, referenceStart);
      if (reference === undefined || (reference !== null && reference.index < from)) {
        reference = nextMarkdownReference(input, from, references, regex => regex.exec(input), getCodeSpanEnds);
      }
      return reference;
    },
    allowLocalHtmlImages,
    search: createMarkdownRegexSearch<{ index: number; end: number; inline: MobileMarkdownInline } | null>(input),
    needsCommentCheck: startsInsideHtmlComment || input.includes('<!--'),
    hasMarkdownImage: input.includes('!['),
    hasHtmlImage: HTML_IMG_HINT_RE.test(input),
    commentProbe,
    nextLink: (from: number) => {
      if (markdownLink === undefined || (markdownLink !== null && markdownLink.index < from)) {
        markdownLink = matchMarkdownLink(input, from, getLinkLabelStarts);
      }
      return markdownLink;
    },
    nextLocalPathLink: (from: number) => {
      if (localPathLink === undefined || (localPathLink !== null && localPathLink.index < from)) {
        localPathLink = matchLocalPathLink(input, from, getLinkLabelStarts);
      }
      return localPathLink;
    },
    nextBareUrl: (from: number) => {
      // parseInlines advances monotonically. Reuse only this paragraph's pending
      // candidate (including a miss), never a token whose start was consumed.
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

const REFERENCE_LINK_URL_RE = new RegExp(
  `^(?:https?://[^\\s]+|(?:${DEEP_LINK_SCHEME_GROUP})://(?:session|project)/[^\\s]+|cindy-media://blobs/[0-9a-f]{64}\\.(?:mp4|webm|mov))$`,
);

function matchMarkdownReference(input: string, from: number, context: InlineParseContext): {
  index: number; end: number; inline: MobileMarkdownInline;
} | null {
  let cursor = from;
  while (cursor < input.length) {
    const reference = context.nextReference(cursor);
    if (!reference || reference.index >= context.referenceLimit) return null;
    cursor = reference.end;
    if (isBackslashEscaped(input, reference.index)) { cursor = reference.index + 1; continue; }
    if (reference.end > context.referenceLimit || context.referenceIsLiteral(reference.index)
      || context.referenceCrossesQuoteLiteral(reference.index, reference.end)) continue;
    const url = reference.url;
    if (/[\x00-\x1f\x7f]/.test(url)) continue;
    if (reference.image) {
      if (!context.allowsImages() || (!(SAFE_IMAGE_SRC_RE.test(url) && !/\s/.test(url)) && !classifyChatPathLinkTarget(url))) continue;
      return { ...reference, inline: { type: 'image', alt: reference.text,
        url: SAFE_IMAGE_SRC_RE.test(url) ? normalizeImageUrlScheme(url) : url } };
    }
    if (!REFERENCE_LINK_URL_RE.test(url) && !classifyChatPathLinkTarget(url)) continue;
    return { ...reference, inline: { type: 'link', text: unescapeMarkdownLabelBrackets(reference.text), url,
      ...(url.startsWith('cindy-media://') ? { managedMediaKind: 'video' as const } : {}) } };
  }
  return null;
}

function findNextInlineToken(
  input: string,
  from: number,
  context: InlineParseContext,
): { index: number; end: number; inline: MobileMarkdownInline } | null {
  context.search.begin();
  const candidates = [
    // 图片要放在 link / 裸 URL 之前:![alt](url) 的 "[alt](url)" 子串会被 link 规则命中,
    // 靠 image 的起点(`!`)更靠前在排序里胜出,这里的顺序只是可读性上的强调。
    matchMarkdownReference(input, from, context),
    context.search.next('MarkdownImage', from, () => matchMarkdownImage(input, from, context)),
    context.search.next('HtmlImage', from, () => matchHtmlImage(input, from, context)),
    // 链接语法:http(s) 之外放行 Cindy 深链(双 scheme:cindy 主 + xdt-maker
    // 兼容存量消息)session|project/(session 渲染成会话 chip;project 在
    // renderInline 里显示 label 纯文本,不落 Linking.openURL——桌面端粘贴
    // chip 化后会按 [标题](深链) 发送,不 tokenize 会把整段渲染成原始
    // markdown 源码,review P1)。cindy-media 只收字节仓严格地址中的视频
    // 后缀;由 managedMediaKind 让渲染层走既有媒体查看器/远端取件,绝不把
    // 私有 scheme 交给 Linking.openURL。
    // label 采用 CommonMark 方括号平衡回扫(支持 `[\[Schedule\] 标题](url)` /
    // `[[WIP] 标题](url)` 等转义或嵌套方括号,并在展示前反转义 `\[` / `\]`)。
    context.nextLink(from),
    // 本地路径链接:[README.md](/abs/path/README.md:17) 这类模型高频输出形态。
    // URL 经 classifyChatPathLinkTarget 判形状(http/session 之外的路径形态才收),
    // 渲染层再经被控端 stat 决定点亮 chip 还是保持纯文本标签。
    context.nextLocalPathLink(from),
    // 正文纯文本里裸写的本地路径(`见 src/App.tsx 第 20 行`、`改的是 C:\proj\a.ts`):
    // 模型高频形态,桌面端由 remarkLocalPathLinks 切成 link 节点,这里补齐同一入口。
    // 产出 link inline 后与 `[label](path)` 形态共用 LinkPathChipSpan → 远端 stat →
    // 点亮 chip / 保持纯文本。
    context.search.next('BareFilePathLink', from, () => matchBareFilePathLink(input, from, context)),
    matchRegex(input, from, /`([^`]+)`/g, (match) => ({ type: 'code' as const, text: match[1] }), undefined, context.search.exec),
    // inline math:$$x$$(双 dollar 行内形态)与 $x$。候选按起点排序,公式起点
    // 的 $ 早于公式体内的 * / _,强调规则不会拆走公式内容。单 dollar 采用
    // Pandoc 风格紧贴规则:内容首尾必须非空白、闭合 $ 后不能紧跟数字——
    // 「$5 和 $10」这类货币文本不会误判成公式。`\$` 转义与 $$ 的首个 $ 由
    // 前缀组排除(prefixGroupIndex 语义同 emphasis matcher)。内容里排除反
    // 引号:合法 LaTeX 不含 backtick,而放行它会让「$10 …;`$HOME`」这类
    // 货币 + code span 文本被跨 code 边界配对成公式(模拟器实测误伤)。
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
    matchRegex(input, from, /(^|[^\w*])\*([^*\n]+)\*/g, (match) => ({
      type: 'emphasis' as const,
      text: match[2],
    }), 1, context.search.exec),
    matchRegex(input, from, /(^|[^\w_])_([^_\n]+)_/g, (match) => ({
      type: 'emphasis' as const,
      text: match[2],
    }), 1, context.search.exec),
    // 裸链接:http(s) 走共享 BARE_HTTP_URL_RE_SOURCE + clipBareHttpAutolink
    // （CJK/全角标点/包裹括号/尾部句读同一套）；会话/项目深链仍是。project
    // 白名单与桌面 PROJECT_DEEP_LINK_RE_SOURCE 同口径,含尾部负向前瞻
    // (白名单 ∪ `'(`):旧编码产出的链接可能含裸 `'` `(`,白名单在此截断
    // 会得到指错项目的前缀匹配——匹配终止处紧跟 `'` / `(` 时整段拒绝;
    // 前瞻并入白名单字符本身,回溯出的短前缀必败,等效原子组(与桌面注释
    // 同一推导,review P2)。
    context.nextBareUrl(from),
  ].filter((item): item is { index: number; end: number; inline: MobileMarkdownInline } => !!item);
  if (candidates.length === 0) return null;
  return candidates.sort((a, b) => a.index - b.index || a.end - b.end)[0];
}

// This regex has no consumed prefix group: starting anywhere before its next
// match yields the same URL and normalization against the immutable full input.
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
  // 剥掉的尾部句读要留在正文里:matchRegex 的 end 按未剥原文推进,而
  // project 白名单含 `.`(`!` 同理),`…%2Frepo.` 的句号会被吞掉不再
  // 渲染(review P2;session / http 形态靠正则末字符排除句读,此处
  // 天然 no-op)。end 收缩到剥后长度,句读作为 text 回流。
  if (raw && raw.inline.type === 'link') {
    return { ...raw, end: raw.index + raw.inline.url.length };
  }
  return raw;
}

/**
 * 一次性前向 O(n) 计算段落内每个未转义 `]` 对应的配对 `[` 下标(不跨行,
 * 跳过反斜杠转义 `\[` / `\]` 与 inline code span `` `...` `` 内的括号)。
 * 供 `matchMarkdownLink` 与 `matchLocalPathLink` 共用:
 * - 查找任意 `](` 的标签起点均为 O(1),杜绝重复回扫导致平方级耗时;
 * - 行内代码内的方括号(如 ``[`arr[0`](https://example.com)``)不污染括号栈,
 *   避免外层链接被拆开。
 */
function buildMarkdownLinkLabelStarts(input: string, codeEnds: ReadonlyMap<number, number>): Map<number, number> {
  const map = new Map<number, number>();

  const stack: number[] = [];
  let i = 0;
  while (i < input.length) {
    const codeEnd = codeEnds.get(i);
    if (codeEnd !== undefined) {
      i = codeEnd;
      continue;
    }
    const ch = input.charCodeAt(i);
    if (ch === 92 /* \\ */) {
      i += 2;
      continue;
    }
    if (ch === 10 /* \n */) {
      stack.length = 0;
      i += 1;
      continue;
    }
    if (ch === 91 /* [ */) {
      stack.push(i);
      i += 1;
      continue;
    }
    if (ch === 93 /* ] */) {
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
  `\\]\\(((?:https?://|(?:${DEEP_LINK_SCHEME_GROUP})://(?:session|project)/)[^)\\s]+|cindy-media://blobs/[0-9a-f]{64}\\.(?:mp4|webm|mov))\\)`;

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
    const url = trimUrlPunctuation(match[1]);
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

// 本地路径链接 matcher:通用 [text](url) 形态逐个 exec,URL 过
// classifyChatPathLinkTarget 形状门(http(s) / 会话深链 / mailto 等 scheme 不收,
// 那些归原有 matcher);`![alt](url)` 是图片语法,前置 `!` 时跳过——图片 matcher
// 不收本地路径 URL(MARKDOWN_IMAGE_RE 只认 http/xdt 系),该形态维持字面文本现状。
//
// destination 与本地图片同一套口径(LOCAL_MARKDOWN_IMAGE_RE + parseLocalMarkdownDestination):
// 允许裸空格路径、`<...>` 包裹、以及 CommonMark 的**可选 title**(`[源码](src/a.ts "实现")`)。
// 原先 destination 卡在 `[^)\s]+`,带 title 的链接整段不匹配 → 退回字面文本;而裸路径
// matcher 会从括号里命中 `src/a.ts`,把它切成「字面 `[源码](` + 可点路径 + 字面 ` "实现")`」
// 三段(PR #1144 review 实捉)。补上 title 支持后整段正常成链,裸路径 matcher 因起点
// index 更靠后而天然让位。
function matchLocalPathLink(
  input: string,
  from: number,
  getLabelStarts: () => Map<number, number>,
): { index: number; end: number; inline: MobileMarkdownInline } | null {
  if (input.indexOf('](', from) === -1 || input.indexOf('[', from) === -1) return null;
  // 正则每次调用新建:g 标志的 lastIndex 是可变状态,模块级共享在提前 return /
  // 未过重置路径时会漏匹配(bot review 实捉);同文件其它 matcher 也是每调用新建字面量。
  const closeRe = /\]\((<[^>\n]+>|(?:[^()\n]|\([^()\n]*\))+)\)/g;
  closeRe.lastIndex = from;
  let labelStarts: Map<number, number> | null = null;
  let match: RegExpExecArray | null;
  while ((match = closeRe.exec(input)) !== null) {
    // 先判目标是否为本地路径,排除 http(s)/深链等不支持的目标,再 O(1) 查预计算的括号表
    const url = parseLocalMarkdownDestination(match[1]);
    if (!url || !classifyChatPathLinkTarget(url)) continue;
    const closeIdx = match.index;
    const labelStart = (labelStarts ??= getLabelStarts()).get(closeIdx);
    if (labelStart === undefined || labelStart < from || closeIdx <= labelStart + 1) continue;
    if (labelStart > 0 && input[labelStart - 1] === '!') continue;
    return {
      index: labelStart,
      end: closeIdx + match[0].length,
      inline: {
        type: 'link',
        text: unescapeMarkdownLabelBrackets(input.slice(labelStart + 1, closeIdx)),
        url,
      },
    };
  }
  return null;
}

// 正文纯文本裸路径 matcher(桌面 remarkLocalPathLinks 的分词层对等物)。词法判定在
// chatPathCandidate.findBareFilePathMatch 里(含「必须带分隔符」的严判与廉价短路),
// 这里只负责两件事:注释内压制、包装成 link inline。
//
// **不需要为「别抢走包裹语法」做特判**:`[图](/a.png)` / `![图](/a.png)` /
// `` `src/a.ts` `` / `https://x.com/a/b.png` 这些形态里,包裹语法候选的起点 index 都
// 严格小于其内部路径的 index,findNextInlineToken 既有的 index 升序排序天然让它们胜出。
// 反过来,未闭合的反引号(`` `src/a.ts `` 流式中途)不构成 code span,此时裸路径照常
// 命中——与桌面 remark 同口径(remark 也不会把它当 inlineCode)。
function matchBareFilePathLink(
  input: string,
  from: number,
  context: InlineParseContext,
): { index: number; end: number; inline: MobileMarkdownInline } | null {
  // 廉价短路:绝大多数消息段既不含 `<!--`、也不在跨块注释里,不为它们付
  // blankCodeSpans + blankEscapedAngles 两趟整串拷贝的开销(本函数在渲染热路径上
  // 逐 token 调用;同 HTML_IMG_HINT_RE / MARKDOWN_IMAGE_HINT_RE 的套路)。
  const { needsCommentCheck, startsInsideHtmlComment } = context;
  let cursor = from;
  // 注释 span 定位与 matchHtmlImage / matchMarkdownImage 同口径:在 code-span 与转义
  // `<` 空白填充(偏移保持)的副本上判定,行内代码里的字面 `<!--` 不把后文毒化成
  // 「注释内」。命中在注释里的跳过(桌面侧注释是 html 节点、插件根本看不到,压制
  // 才是同口径),注释外的照常识别。
  for (;;) {
    const match = findBareFilePathMatch(input, cursor, context.search.exec);
    if (!match) return null;
    if (needsCommentCheck) {
      if (isInsideHtmlComment(context.commentProbe(), match.index, startsInsideHtmlComment)) {
        cursor = match.end;
        continue;
      }
    }
    // 标签标记内部(属性值等)跳过:命中会拆坏标签结构。元素内容不挡 —— 与既有
    // strong / inlineCode / 裸 URL matcher 同口径(见 isInsideHtmlTagMarkup 的说明)。
    if (isInsideHtmlTagMarkup(input, match.index)) {
      cursor = match.end;
      continue;
    }
    return {
      index: match.index,
      end: match.end,
      // 裸形态没有独立 label,显示文本就是路径原文(桌面切出的 link 节点同样以
      // 路径原文作 children)。bare 标记供渲染层区分来源(见 MobileMarkdownInline)。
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

// raw HTML <img> → image inline 的安全转换(对齐桌面端 remarkHtmlImages 的口径):
// 只识别单个自闭合/未闭合的 <img> 标签,src 必须是 http(s),width/height 只接受 1-4 位纯数字。
// 其它任意 HTML(嵌套标签、事件属性、非 http src)不转换,保持现状按纯文本展示。
// img 标签名必须"恰好是 img":后面紧跟空白、"/" 或 ">"。\b 会把 -/./: 当边界,
// <img-wrapper src=...> 这类自定义元素会被误当 img 解析出 src(review 实捉)。
const HTML_IMG_TAG_RE = /<img(?=[\s/>])(?:"[^"]*"|'[^']*'|[^<>"'])*\/?>/gi;
const HTML_IMG_ATTR_RE = /([A-Za-z_:][A-Za-z0-9:._-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
const SAFE_IMAGE_DIMENSION_RE = /^\d{1,4}$/;
// 安全图片协议:http(s) + xdt-image/xdt-file(MCP Jira/Confluence 等合同会在 Markdown 里内嵌
// ![](xdt-image://...);xdt 系经 remote-media resolver 取图,非直连预览)+ cindy-media
// (媒体总仓迁移后生成图的新地址形态,同走 resolver)。⚠️ 不含桌面端的
// cindy-remote-media://:它不在手机 resolver 门(isPayloadDesktopLocalMediaUrl)内,点开必失败,
// 收进来只会产出死图(review 实捉),留作字面文本更诚实。
const SAFE_IMAGE_SRC_RE = /^(?:https?|xdt-image|xdt-file|cindy-media):\/\//i;

// 图片 URL 是否可直连预览(WebView/RN Image 直接加载):http(s) 可以;xdt 系 scheme 需要经
// device-link resolver 换成可下载地址,渲染层按占位 chip 展示、点开后由查看器完成解析。
export function isMobileMarkdownImageDirectUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

// 「只转独立单个 img」:整个 inline 段(段落/表格单元格/列表项)里只要出现任何非 img 的
// HTML 标签(<div>...</div> / <a>...</a> / </span> 等,含有文字夹在中间的包裹形态),该段的
// <img> 一律不转换,整段保持纯文本——对齐桌面端「嵌套/任意 HTML 留字面」的口径。
// 标签名字符集放宽到 \w 与 "."(<foo_bar> / <x.y> 这类 tag-like 包裹同样拒转,review 实捉绕过),
// 并支持命名空间段(<svg:svg>);标签名后必须紧跟空白、"/>" 或 ">",而 <https://example.com>
// 尖括号 URL 的 ":" 后是 "/",各分支都不命中,不会误判。
const NON_IMG_HTML_TAG_RE = /<\/?(?!img[\s/>])[A-Za-z][\w.-]*(?::[A-Za-z][\w.-]*)*(?:\s[^<>]*)?\/?>/i;
// 廉价短路:findNextInlineToken 对每个 token 都会调本函数,绝大多数消息段不含 <img,
// 不为它们付整串 replace 拷贝 + 两个拒转正则的开销(与 collectMobileMarkdownImages 的 hint 同套路)。
const HTML_IMG_HINT_RE = /<img/i;

// 跨块注释状态推进:按 <!-- / --> 出现顺序逐行配对(供 parseMobileMarkdown 携带跨段落状态)。
// 与 inline matcher 同口径,标记检测在 code-span 空白填充的副本上做:文档文本里的字面 `<!--`
// 不能把状态卡在"注释内"、吞掉后续段落的图片(review 实捉)。取舍:注释内部文本里的反引号
// 本无 code-span 语义,填充可能漏掉恰好被反引号夹住的 -->,该形态远罕于字面 `<!--` 的文档场景。
function advanceHtmlCommentState(line: string, inComment: boolean, codeAlreadyBlanked = false): boolean {
  const scan = codeAlreadyBlanked ? line : blankCodeSpans(line);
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

// code span 以等长空白填充(偏移保持):`<div>` / `<!--` 这类行内代码里的字面标记是代码文本、
// 不是任意 HTML,不参与拒转判定;等长填充让注释 span 的位置与原串上的匹配位置对齐。
function blankReferenceRanges(input: string, ranges: Iterable<[number, number]>): string {
  let cursor = 0;
  const parts: string[] = [];
  for (const [start, end] of ranges) {
    if (start >= input.length || start >= end) continue;
    parts.push(input.slice(cursor, start), input.slice(start, end).replace(/[^\n]/g, ' '));
    cursor = end;
  }
  return parts.length ? parts.join('') + input.slice(cursor) : input;
}

function blankReferenceCodeSpans(input: string, runs?: ReadonlyMap<number, number>): string {
  return input.includes('`') ? blankReferenceRanges(input, runs ?? markdownCodeSpanEnds(input)) : input;
}

function blankCodeSpans(input: string): string {
  return input.replace(/`[^`]*`/g, (span) => ' '.repeat(span.length));
}

// 无害行内标签白名单:<br> / <b> / <sub> 等格式类 void/inline 元素常被模型夹在正文里,
// 桌面端 skipHtml 逐节点丢弃它们、同段并列的 ![]() 仍独立渲染;移动端若因此整段拒转会把
// 本该显示的图误杀(review 实捉)。拒转判定前把它们等长空白填充(偏移保持)。
// 不含 <a>(可包裹语义)与 <span>/<div> 等容器标签——包裹形态仍按「任意 HTML」整段拒转。
// 标签名后必须紧跟空白、"/" 或 ">":\b 会让 <b-card> / <br-wrapper> 这类自定义包裹蒙混过关(review 实捉)。
const BENIGN_INLINE_TAG_RE = /<\/?(?:br|hr|b|i|em|strong|u|s|del|ins|sub|sup|small|mark|abbr|wbr)(?=[\s/>])[^<>]*\/?>/gi;

function blankBenignInlineTags(input: string): string {
  return input.replace(BENIGN_INLINE_TAG_RE, (tag) => ' '.repeat(tag.length));
}

// CommonMark 反斜杠转义:标记(![ 或 <)前有奇数个连续反斜杠即为字面转义,不作图片解析;
// 偶数个转义的是反斜杠本身,照常解析。
function isBackslashEscaped(input: string, index: number): boolean {
  let backslashes = 0;
  for (let probe = index - 1; probe >= 0 && input[probe] === '\\'; probe -= 1) backslashes += 1;
  return backslashes % 2 === 1;
}

// 守卫副本里把反斜杠转义的 "<" 空白化(偏移保持):\<div> 是 CommonMark 字面文本,
// 不是 raw HTML,不应触发整段拒转或开启注释 span(review 实捉)。
function blankEscapedAngles(input: string): string {
  let out = '';
  for (let cursor = 0; cursor < input.length; cursor += 1) {
    out += input[cursor] === '<' && isBackslashEscaped(input, cursor) ? ' ' : input[cursor];
  }
  return out;
}

// 注释 span 以等长空白填充(偏移保持):注释里的内容(含 <div> 等标签)只影响注释内的匹配,
// 不能触发整段拒转把注释外的合法图片一起隐藏(review 实捉);未闭合注释延伸到段尾。
function blankHtmlComments(input: string, startsInsideHtmlComment = false): string {
  let out = '';
  let cursor = 0;
  if (startsInsideHtmlComment) {
    // 段起点仍在上一块开启的注释里:开头到首个 -->(不存在则整段)都是注释内容。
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

// doctype(<!DOCTYPE)/处理指令(<?xml)等非注释、非元素标记:出现即整段拒转(同「任意 HTML」)。
// 注释(<!--)单独按 span 处理(拒转判定前已被 blankHtmlComments 填充,不落入本正则)。
const NON_COMMENT_MARKUP_RE = /<!(?!--)|<\?/;

function matchHtmlImage(
  input: string,
  from: number,
  context: InlineParseContext,
): { index: number; end: number; inline: MobileMarkdownInline } | null {
  if (!context.hasHtmlImage || !context.allowsImages()) return null;
  // codeBlanked 保留注释原文供 span 定位;guarded 再把注释也填充掉,拒转判定只看注释外的标记。
  // startsInsideHtmlComment: 段起点仍在上一块开启的注释里(<!-- 与 --> 之间隔空行被拆块),
  // 开头到首个 --> 同样按注释处理。
  const codeBlanked = context.commentProbe();
  const { startsInsideHtmlComment } = context;
  HTML_IMG_TAG_RE.lastIndex = from;
  let match: RegExpExecArray | null;
  while ((match = context.search.exec(HTML_IMG_TAG_RE)) !== null) {
    // 注释里的 <img> 是被注释掉的内容,跳过;注释外的照常转换。
    if (isInsideHtmlComment(codeBlanked, match.index, startsInsideHtmlComment)) continue;
    // \<img ...> 转义的 < 使标签保持字面(与 Markdown 图片路径同口径,review 实捉)。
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

// 协议归一为小写(RFC 3986 scheme 大小写不敏感):下游 bridge 校验、图集匹配、
// 共享的 previewable 判断(isPayloadDirectPreviewableUrl 大小写敏感 startsWith)都按小写协议工作。
function normalizeImageUrlScheme(url: string): string {
  return url.replace(/^(https?|xdt-image|xdt-file|cindy-media):\/\//i, (matched) => matched.toLowerCase());
}

// Markdown 图片 ![alt](url):协议白名单与 HTML <img> 同一口径(SAFE_IMAGE_SRC_RE),大小写不敏感。
// URL 由 ")" 定界,支持一层平衡括号(![x](https://e.com/shot(1).png),CommonMark 语义);
// 不做尾部标点裁剪——那是裸 URL 场景的规则,这里边界已由定界符明确。
const MARKDOWN_IMAGE_RE = /!\[([^\]]*)\]\(((?:https?|xdt-image|xdt-file|cindy-media):\/\/(?:[^()\s]|\([^()\s]*\))+)\)/gi;
// 本地图片目标允许空格(模型常直接输出 `![图](docs/a b.png)`),但只在路径
// classifier 通过时接纳,不会把 javascript/mailto 等任意 scheme 变成图片。
// 尖括号是 CommonMark 对含空格 destination 的无歧义写法,产出的 url 去掉括号。
const LOCAL_MARKDOWN_IMAGE_RE = /!\[([^\]]*)\]\((<[^>\n]+>|(?:[^()\n]|\([^()\n]*\))+)\)/g;

/**
 * 本地 Markdown destination → 路径。保留模型常输出的裸空格路径，
 * 只剥离由空白分隔、位于末尾的标准可选 title（双引号 / 单引号 / 括号）。
 *
 * 图片（`![alt](dest "title")`）与链接（`[label](dest "title")`）共用这一套口径，
 * 两处的 destination 语法在 CommonMark 里本就相同；分开实现过一次，结果链接侧漏了
 * title 支持（PR #1144 review 实捉）。
 */
function parseLocalMarkdownDestination(raw: string): string {
  let destination = raw.trim();
  // ⚠️ 引号内的字符类**必须排除反斜杠**(`[^\n\\]` 而不是 `[^\n]`)。写成 `[^\n]` 时它与
  // `\\.` 两个分支在反斜杠上重叠 —— 一个 `\` 既能被 `[^\n]` 当 1 个字符吃、也能作为
  // `\\.` 的开头吃 2 个,于是一串反斜杠有 Fib(n) 种切法;引号未闭合时末尾的 `\2$` 必然
  // 失配,回溯会把所有切法枚举一遍,时间指数增长(实测:26 个反斜杠 8ms、34 个 75ms、
  // 38 个 518ms、42 个 3575ms,每 +4 慢约 7 倍)。触发面就是聊天正文里一条
  // `[x](a "\\\\…`,而本函数在渲染热路径上(图片与链接共用),手机端会冻住整个 JS 线程。
  // 两个分支互斥后即为线性(实测同样输入恒 0ms)。回归用例见 messageMarkdown.test.ts
  // 「title 剥离不得灾难性回溯」。(PR #1144 review 实捉;本 PR 把链接 destination 也接进
  // 本函数,阅读器 buildSelectableMarkdownHtml 同样走这条,所以接触面比原来的图片更广。)
  const quotedTitle = destination.match(/^(.*\S)[ \t]+(["'])(?:[^\n\\]|\\.)*\2$/);
  const parenthesizedTitle = destination.match(/^(.*\S)[ \t]+\([^()\n]*\)$/);
  destination = (quotedTitle?.[1] ?? parenthesizedTitle?.[1] ?? destination).trim();
  if (destination.startsWith('<') && destination.endsWith('>')) {
    return destination.slice(1, -1).trim();
  }
  return destination;
}

// HTML 注释里的 Markdown 图片是被注释掉的内容,不渲染(桌面端 skipHtml 同样留字面/丢弃);
// 只压制落在注释 span 内的匹配,注释之外的合法图片不受影响(与 matchHtmlImage 的整段拒转不同,
// 因为 remark 语义下注释不会"包裹"住整段的独立 Markdown 图片)。未闭合注释视为延伸到段尾。
// 标签标记(`<span title="…">`、`</div>`)的字符区间。用于把裸路径 matcher 挡在标签
// **标记内部**之外:命中属性值会把整段拆成 `<span title="` + 链接 + `">x</span>`,那是在
// 破坏标签结构,而不是给正文加链接(PR #1144 review 实捉)。
//
// 只挡标记内部,**不挡元素内容**:`<div>src/App.tsx</div>` 里的路径与既有的
// strong / inlineCode / 裸 URL matcher 行为一致(它们同样会在字面 HTML 的内容里解析,
// 实测过),单独把裸路径排除反而会造成本文件内部不一致。
// 只认真正像标签的形态,`a < b` 这类散文里的 `<` 不构成区间。
//
// 属性段是**引号感知**的:带引号的属性值里出现 `>` 完全合法(`<span title="a > b">`),
// 若按 `[^<>]*` 扫,区间会在属性内的 `>` 提前收尾,后面的路径重新暴露给裸路径 matcher,
// 于是这道守卫在它声称保护的一部分属性值上失效(PR #1144 review 实捉:守卫的覆盖面
// 小于它声称的范围)。故属性段按「双引号串 | 单引号串 | 非引号非尖括号字符」逐段吃。
// 未闭合引号(`<span title="a > b`)整体不成立区间 —— 那已是坏 HTML,退化为不识别,
// 与本条守卫加入前的行为一致,不额外造新语义。
// CommonMark type-6 blocks end at a blank line; a similarly named custom tag
// must not acquire that boundary merely because its name starts with "div".
const REFERENCE_BLOCK_HTML_PREFIX_RE = /^ {0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hgroup|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?=[\t ]|\/?>|$)/i;
// CommonMark type 7 requires a standalone tag. Closing tags have no
// attributes, and an opening tag's equals sign must introduce a value.
const REFERENCE_STANDALONE_HTML_TAG_RE = /^ {0,3}(?:<[A-Za-z][A-Za-z0-9-]*(?:[\t ]+[A-Za-z_:][A-Za-z0-9_.:-]*(?:[\t ]*=[\t ]*(?:[^\t "'=<>\x60]+|'[^']*'|"[^"]*"))?)*[\t ]*\/?>|<\/[A-Za-z][A-Za-z0-9-]*[\t ]*>)[\t ]*$/;

function startsReferenceHtmlBlock(line: string, atParagraphStart: boolean): boolean {
  return REFERENCE_BLOCK_HTML_PREFIX_RE.test(line)
    || (atParagraphStart && REFERENCE_STANDALONE_HTML_TAG_RE.test(line));
}

// The existing quote renderer flattens marker-stripped lines into one body.
// Record the literal subranges without changing that body or its source lines.
function scanQuoteReferenceBlocks(lines: readonly string[], skipUntil: number, trimOffset: number,
  startsInComment: boolean, initialEnd?: RegExp, onBlockComment?: () => void): { spans: Array<[number, number]>; canLazyContinue: boolean } {
  const spans: Array<[number, number]> = [];
  type Literal = { start: number; depth: number } & (
    { kind: 'html' | 'math' | 'indented' } | { kind: 'raw'; end: RegExp } | { kind: 'code'; fence: ParsedOpeningCodeFence }
  );
  const outerEnd = skipUntil > 0 ? undefined : initialEnd ?? (startsInComment ? /-->/ : undefined);
  let literal: Literal | undefined = outerEnd ? { kind: 'raw', start: 0, depth: 0, end: outerEnd } : undefined;
  let offset = 0;
  let frames: number[] = []; // 0 is a quote marker. Positive values are list content columns.
  let paragraphStart = true;
  let previousTableColumns = 0;
  let inTable = false;
  const addRange = (start: number, end: number) => {
    if (end > Math.max(start, trimOffset)) spans.push([Math.max(0, start - trimOffset), end - trimOffset]);
  };
  for (const line of lines) {
    const start = offset;
    offset += line.length + 1;
    if (start < skipUntil) continue;
    let content = line;
    let depth = 0;
    for (const frame of frames) {
      if (frame === 0) {
        const quote = REFERENCE_QUOTE_PREFIX.exec(content);
        if (!quote) break;
        content = content.slice(quote[0].length);
      } else {
        const rest = stripReferenceListIndent(content, frame);
        if (rest === undefined) break;
        content = rest;
      }
      depth++;
    }
    if (literal && (depth < literal.depth || (literal.kind === 'html' && !content.trim())
      || (literal.kind === 'indented' && content.trim() && leadingIndentColumns(content) < 4))) {
      addRange(literal.start, start);
      literal = undefined;
      paragraphStart = true;
    }
    if (depth < frames.length) {
      frames.length = depth;
      paragraphStart = true;
      previousTableColumns = 0;
      inTable = false;
    }
    if (literal) {
      const closes = literal.kind === 'raw' ? literal.end.test(content)
        : literal.kind === 'code' ? leadingIndentColumns(content) <= 3 && isClosingCodeFence(content, literal.fence)
        : literal.kind === 'math' && content.trim() === '$$';
      if (closes) {
        addRange(literal.start, offset);
        literal = undefined;
        paragraphStart = true;
      }
      continue;
    }
    for (let nesting = frames.length; nesting < REFERENCE_CONTAINER_PROBE_DEPTH; nesting++) {
      const quote = REFERENCE_QUOTE_PREFIX.exec(content);
      const list = !quote && readReferenceListPrefix(content, !paragraphStart);
      if (!quote && !list) break;
      frames.push(list ? list.columns : 0);
      content = content.slice(list ? list.length : quote![0].length);
      paragraphStart = true;
      previousTableColumns = 0;
      inTable = false;
      if (list && list.excessIndent) {
        content = ' '.repeat(list.excessIndent) + content;
        break;
      }
    }
    depth = frames.length;
    const trimmed = content.trim();
    if (paragraphStart && trimmed && leadingIndentColumns(content) >= 4) {
      literal = { kind: 'indented', start, depth };
      previousTableColumns = 0;
      inTable = false;
      continue;
    }
    // Only an explicit, matching header/separator makes the quote paragraph
    // end as a table. Leave the flattened quote and its ordinary pipes alone.
    if (previousTableColumns >= 2 && isTableSeparator(content)
        && parseTableRow(content).length === previousTableColumns) {
      paragraphStart = true;
      previousTableColumns = 0;
      inTable = true;
      continue;
    }
    if (inTable) {
      if (isTableDataRow(content)) continue;
      inTable = false;
    }
    previousTableColumns = 0;
    const startsBlockComment = /^ {0,3}<!--/.test(content);
    if (startsBlockComment) onBlockComment?.();
    const rawEnd = startsBlockComment ? /-->/ : referenceRawHtmlEnd(content);
    const fence = rawEnd || leadingIndentColumns(content) > 3 ? null : parseOpeningCodeFence(content);
    const math = rawEnd || fence ? null : parseReferenceMathFence(content);
    if (rawEnd) {
      if (rawEnd.test(content)) addRange(start, offset);
      else literal = { kind: 'raw', start, depth, end: rawEnd };
    } else if (fence) {
      literal = { kind: 'code', start, depth, fence };
    } else if (math) {
      if (math === 'single') addRange(start, offset);
      else literal = { kind: 'math', start, depth };
    } else if (startsReferenceHtmlBlock(content, paragraphStart)) {
      literal = { kind: 'html', start, depth };
    } else {
      paragraphStart = !trimmed || isReferenceBlockBoundary(content, !paragraphStart);
      if (!paragraphStart && leadingIndentColumns(content) <= 3 && isTableDataRow(content)) {
        previousTableColumns = parseTableRow(content).length;
      }
      continue;
    }
    paragraphStart = true;
  }
  if (literal) addRange(literal.start, offset);
  return { spans, canLazyContinue: !paragraphStart && !literal && !inTable };
}

const REFERENCE_QUOTE_PREFIX = /^ {0,3}>[\t ]?/;

function readReferenceListPrefix(line: string, interruptsParagraph = false): { columns: number; length: number; excessIndent?: number } | undefined {
  const marker = /^ {0,3}(?:[-+*]|(\d{1,9})[.)])[\t ]+/.exec(line);
  if (!marker || REFERENCE_THEMATIC_BREAK.test(line)) return undefined;
  if (interruptsParagraph && ((marker[1] !== undefined && Number(marker[1]) !== 1) || !line.slice(marker[0].length).trim())) return undefined;
  const prefix = marker[0];
  const markerColumn = prefix.trimEnd().length;
  const columns = leadingIndentColumns(prefix.replace(/\S/g, ' '));
  if (columns - markerColumn > 4) {
    return { columns: markerColumn + 1, length: prefix.length, excessIndent: columns - markerColumn - 1 };
  }
  return { columns, length: prefix.length };
}

function stripReferenceListIndent(line: string, width: number): string | undefined {
  if (!line.trim()) return '';
  let columns = 0;
  let cursor = 0;
  while (columns < width && cursor < line.length) {
    const char = line[cursor++];
    if (char === ' ') columns++;
    else if (char === '\t') columns += 4 - columns % 4;
    else return undefined;
  }
  return columns < width ? undefined : ' '.repeat(columns - width) + line.slice(cursor);
}

// Inspect existing math delimiters for reference exclusion only.
function parseReferenceMathFence(line: string): 'open' | 'single' | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('$$')) return null;
  if (/^\$\$(?:(?!\$\$).)+\$\$$/.test(trimmed)) return 'single';
  return trimmed.slice(2).includes('$$') ? null : 'open';
}

function referenceRawHtmlEnd(line: string): RegExp | undefined {
  if (/^ {0,3}<(?:script|pre|style|textarea)(?=[\t >]|$)/i.test(line)) return RAW_HTML_BLOCK_END_RE;
  if (/^ {0,3}<\?/.test(line)) return /\?>/;
  if (/^ {0,3}<!\[CDATA\[/.test(line)) return /\]\]>/;
  if (/^ {0,3}<![A-Za-z]/.test(line)) return />/;
  return undefined;
}

function isReferenceBlockBoundary(line: string, hasOpenParagraph: boolean): boolean {
  return REFERENCE_ATX_BOUNDARY.test(line) || REFERENCE_THEMATIC_BREAK.test(line)
    || (hasOpenParagraph ? REFERENCE_SETEXT_UNDERLINE.test(line)
      : /^ {0,3}(?:[-*]|\d{1,9}[.)])[\t ]*$/.test(line));
}

// Mobile draws literal HTML in paragraphs. For a container's lazy boundary,
// recognize whether its last paragraph actually ends inside or on an HTML block.
function endsInReferenceHtml(lines: readonly string[], start: number): boolean {
  let rawEnd: RegExp | undefined;
  let atBlockStart = true;
  let htmlLine = false;
  for (let index = start; index < lines.length; index++) {
    const line = lines[index];
    if (rawEnd) {
      if (rawEnd.test(line)) {
        rawEnd = undefined;
        atBlockStart = true;
      }
      continue;
    }
    rawEnd = /^ {0,3}<!--/.test(line) ? /-->/ : referenceRawHtmlEnd(line);
    htmlLine = Boolean(rawEnd);
    if (rawEnd) {
      if (rawEnd.test(line)) rawEnd = undefined;
      atBlockStart = !rawEnd;
    } else {
      if (startsReferenceHtmlBlock(line, atBlockStart)) return true;
      atBlockStart = false;
    }
  }
  return htmlLine;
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
  // 拒转判定统一在 code-span 空白填充(偏移保持)的副本上做,行内代码里的字面 <div> / <!--
  // 不参与判定(review 实捉:字面 <!-- 会把段尾全部毒化成"注释内"、误杀合法图片)。
  const guarded = context.commentProbe();
  const { startsInsideHtmlComment } = context;
  // 与 raw <img> 同口径:段内出现任何非 img HTML 标签(<div>...![图]...</div> 的块级包裹)
  // 或 doctype / 处理指令,Markdown 图片同样整段拒转——桌面端 skipHtml 会把这类 raw HTML
  // 块整体丢弃,其中的图片不该在移动端被渲染出来。注释按 span 压制(其内容先空白填充再喂给
  // 标签守卫,注释里的 <div> 不触发整段拒转),注释外合法图不受影响。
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
      // The destination parser also handles standard titles and angle brackets
      // for remote images, just as it does for local image paths.
      if (matcher.local && !classifyChatPathLinkTarget(rawUrl)
        && !(SAFE_IMAGE_SRC_RE.test(rawUrl) && !/\s/.test(rawUrl))) continue;
      // 当前 matcher 的第一个正则命中可能只是注释/转义里的示例;必须继续 exec,
      // 否则同段后面的合法图片会被丢掉(review P2)。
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

function trimUrlPunctuation(url: string): string {
  return url.replace(/[),.;:!?]+$/g, '');
}

function parseTableBlock(lines: readonly string[], index: number): ParsedTableBlock | null {
  const header = parseTableRow(lines[index]);
  if (!isTableDataRow(lines[index]) || header.length < 2) return null;

  if (isTableSeparator(lines[index + 1] ?? '')) {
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

function isTableDataRow(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.includes('|') && !isTableSeparator(trimmed);
}

function isLooseTableDataRow(line: string): boolean {
  const cells = parseTableRow(line);
  return isTableDataRow(line) && cells.length >= 2 && cells.every((cell) => cell.length > 0);
}

function isTableSeparator(line: string): boolean {
  const cells = parseTableRow(line);
  if (cells.length < 2) return false;
  return cells.every((cell) => /^:?-{3,}:?$/.test(cell.trim()));
}

function parseTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (endsWithUnescapedPipe(trimmed)) trimmed = trimmed.slice(0, -1);
  const cells: string[] = [];
  let cell = '';
  for (let index = 0; index < trimmed.length; index++) {
    const char = trimmed[index];
    if (char === '\\' && trimmed[index + 1] === '|') {
      cell += '|';
      index += 1;
      continue;
    }
    if (char === '|') {
      cells.push(cell.trim());
      cell = '';
      continue;
    }
    cell += char;
  }
  cells.push(cell.trim());
  return cells;
}

function endsWithUnescapedPipe(value: string): boolean {
  if (!value.endsWith('|')) return false;
  let backslashCount = 0;
  for (let index = value.length - 2; index >= 0 && value[index] === '\\'; index--) {
    backslashCount += 1;
  }
  return backslashCount % 2 === 0;
}
