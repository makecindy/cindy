/**
 * markdownOutline — Markdown 文件目录大纲的纯函数提取与活动标题定位。
 *
 * 设计口径：
 * - 识别 CommonMark ATX 标题（≤3 空格缩进 + 1~6 个 `#` + 空白或行尾），保留 1-based 行号
 *   供 `PlaintextEditor.scrollToLine(line)` 精确跳转。
 * - 跳过文件开头的 YAML frontmatter（第 1 行为 `---`，匹配闭合 `---` 或 `...`）。
 * - 跳过 fenced code block（` ``` ` / `~~~`，与 `markdownFenceLines.ts` 同口径）；未闭合围栏
 *   视为延伸至文件末尾，避免代码注释 `# comment` 误入目录。
 * - 以单标题长度上限 + 线性扫描剥离行内 Markdown 语法（行内代码、转义符、图片、链接、
 *   HTML 标签、加粗/斜体/删除线），避免特制超长或未闭合语法触发二次回溯阻塞渲染；
 *   清洗后为空的标题忽略。
 */

export interface MarkdownHeading {
  /** 稳定唯一标识（行号在文档内唯一，如 `h-12`）。 */
  id: string;
  level: 1 | 2 | 3 | 4 | 5 | 6;
  text: string;
  /** 1-based 源码行号。 */
  line: number;
}

/** 宽视口自动展开常驻目录栏所需的最小标题数（避免 1-2 个标题的短文占版面）。 */
export const AUTO_SHOW_OUTLINE_MIN_HEADINGS = 3;
/** 显示手动目录切换按钮所需的最小标题数。 */
export const OUTLINE_TOGGLE_MIN_HEADINGS = 2;
/** 足以并排停靠右侧目录栏的最小容器宽度（px）。 */
export const OUTLINE_RAIL_MIN_CONTAINER_WIDTH = 720;
/** 单文档最大目录条目上限，防止极端自动生成大文档拖慢渲染。 */
export const MAX_OUTLINE_HEADINGS = 500;
/** 单条标题参与行内语法清洗的最大源字符数，避免超长单行拖慢同步渲染。 */
export const MAX_OUTLINE_HEADING_RAW_LENGTH = 2048;

const FRONTMATTER_OPEN_RE = /^---\s*$/;
const FRONTMATTER_CLOSE_RE = /^(?:---|\.\.\.)\s*$/;
const BLOCKQUOTE_PREFIX_RE = /^ {0,3}>[ \t]?/;
const LIST_MARKER_PREFIX_RE = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)/;
const ATX_HEADING_PREFIX_RE = /^ {0,3}(#{1,6})(?:[ \t]+|[ \t]*$)/;
const ESCAPABLE_PUNCT = new Set('\\`*_{}[]()#+-.!~|<>');

interface ActiveFence {
  ch: '`' | '~';
  minLen: number;
  blockquoteDepth: number;
  listContentIndent: number;
}

interface ActiveHtmlComment {
  blockquoteDepth: number;
}

function isFenceCloseLine(text: string, ch: '`' | '~', minLen: number): boolean {
  let p = 0;
  while (p < 3 && p < text.length && text[p] === ' ') p++;
  let q = p;
  while (q < text.length && text[q] === ch) q++;
  if (q - p < minLen) return false;
  while (q < text.length) {
    if (text[q] !== ' ' && text[q] !== '\t') return false;
    q++;
  }
  return true;
}

function stripLeadingColumns(text: string, maxCols: number): { consumed: number; rest: string } {
  let cols = 0;
  let idx = 0;
  while (idx < text.length && cols < maxCols) {
    const ch = text[idx];
    if (ch === ' ') {
      cols += 1;
      idx += 1;
    } else if (ch === '\t') {
      cols += 4 - (cols % 4);
      idx += 1;
    } else {
      break;
    }
  }
  return { consumed: cols, rest: text.slice(idx) };
}

function peelContainerPrefix(lineText: string): {
  rest: string;
  blockquoteDepth: number;
  listContentIndent: number;
} {
  let rest = lineText;
  let blockquoteDepth = 0;
  let listContentIndent = 0;

  while (true) {
    const bq = BLOCKQUOTE_PREFIX_RE.exec(rest);
    if (bq) {
      blockquoteDepth++;
      listContentIndent = 0;
      rest = rest.slice(bq[0].length);
      continue;
    }
    const list = LIST_MARKER_PREFIX_RE.exec(rest);
    if (list) {
      listContentIndent += list[0].length;
      rest = rest.slice(list[0].length);
      continue;
    }
    break;
  }

  return { rest, blockquoteDepth, listContentIndent };
}

function matchHtmlCommentOpen(
  rest: string,
  blockquoteDepth: number,
): { closedOnLine: boolean; comment: ActiveHtmlComment } | null {
  let p = 0;
  while (p < 3 && p < rest.length && rest[p] === ' ') p++;
  if (!rest.startsWith('<!--', p)) return null;
  // CommonMark §4.6 Type 2：以 ≤3 空格 + `<!--` 开启，包含 `-->`（含 `<!-->`/`<!--->`）即闭合。
  const closedOnLine = rest.indexOf('-->', p + 2) !== -1;
  return { closedOnLine, comment: { blockquoteDepth } };
}

function matchFenceOpen(
  rest: string,
  blockquoteDepth: number,
  listContentIndent: number,
): ActiveFence | null {
  // 线性扫描围栏字符与 info string，避免 `(.+)(.*)` 类正则在 U+2028/U+2029 下触发二次回溯。
  let p = 0;
  while (p < 3 && p < rest.length && rest[p] === ' ') p++;
  const ch = rest[p];
  if (ch !== '`' && ch !== '~') return null;
  let q = p;
  while (q < rest.length && rest[q] === ch) q++;
  const minLen = q - p;
  if (minLen < 3) return null;
  // CommonMark: 反引号围栏的 info string 不能包含反引号（否则不是围栏，而是行内代码）
  if (ch === '`' && rest.indexOf('`', q) !== -1) return null;

  return {
    ch,
    minLen,
    blockquoteDepth,
    listContentIndent,
  };
}

function isAsciiSpaceOrTab(ch: string): boolean {
  return ch === ' ' || ch === '\t';
}

function isWhitespaceChar(ch: string): boolean {
  return (
    ch === ' ' ||
    ch === '\t' ||
    ch === '\n' ||
    ch === '\r' ||
    ch === '\f' ||
    ch === '\v' ||
    ch === '\u00a0'
  );
}

function isAsciiAlpha(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isWordChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
}

function isHtmlTagNameChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 45
  );
}

/**
 * 线性裁剪标题首尾空白、截断单标题上限，并在未截断时去除 CommonMark ATX 尾部 `#` 序列。
 */
function trimAndCapRawHeading(raw: string): string {
  let start = 0;
  while (start < raw.length && isAsciiSpaceOrTab(raw[start])) {
    start++;
  }
  if (start >= raw.length) return '';

  const remaining = raw.length - start;
  const truncated = remaining > MAX_OUTLINE_HEADING_RAW_LENGTH;
  let end = truncated ? start + MAX_OUTLINE_HEADING_RAW_LENGTH : raw.length;

  while (end > start && isAsciiSpaceOrTab(raw[end - 1])) {
    end--;
  }

  if (!truncated) {
    let hashStart = end;
    while (hashStart > start && raw[hashStart - 1] === '#') {
      hashStart--;
    }
    if (
      hashStart < end &&
      (hashStart === start || isAsciiSpaceOrTab(raw[hashStart - 1]))
    ) {
      end = hashStart;
      while (end > start && isAsciiSpaceOrTab(raw[end - 1])) {
        end--;
      }
    }
  }

  return raw.slice(start, end).trim();
}

/**
 * 线性扫描行内代码（`...`）与反斜杠转义（\x），将字面量放入 stash 保护。
 *
 * 语义口径（CommonMark）：
 * - 代码跨度之外：反斜杠转义紧邻可转义标点（含 `\\` 与 `` \` ``），被消费后剩余未转义的反引号仍从当前位置重新计数。
 * - 代码跨度之内：反斜杠按字面量保留，不参与转义，因此合法闭合反引号序列始终是原始文本中位于 `openEnd` 之后的等长反引号 run。
 */
function stashCodeAndEscapes(input: string, stash: (value: string) => string): string {
  const rawRunsByLen = new Map<number, Array<{ start: number; end: number }>>();
  for (let i = 0; i < input.length; ) {
    if (input[i] === '`') {
      let end = i + 1;
      while (end < input.length && input[end] === '`') end++;
      const len = end - i;
      let list = rawRunsByLen.get(len);
      if (!list) {
        list = [];
        rawRunsByLen.set(len, list);
      }
      list.push({ start: i, end });
      i = end;
    } else {
      i++;
    }
  }

  const nextPtrByLen = new Map<number, number>();
  let out = '';

  for (let i = 0; i < input.length; ) {
    if (input[i] === '\\' && i + 1 < input.length && ESCAPABLE_PUNCT.has(input[i + 1])) {
      out += stash(input[i + 1]);
      i += 2;
      continue;
    }

    if (input[i] === '`') {
      let openEnd = i + 1;
      while (openEnd < input.length && input[openEnd] === '`') openEnd++;
      const tickLen = openEnd - i;

      const list = rawRunsByLen.get(tickLen);
      let closeRun: { start: number; end: number } | undefined;
      if (list) {
        let ptr = nextPtrByLen.get(tickLen) ?? 0;
        while (ptr < list.length && list[ptr].start < openEnd) {
          ptr++;
        }
        if (ptr < list.length) {
          closeRun = list[ptr];
          nextPtrByLen.set(tickLen, ptr + 1);
        } else {
          nextPtrByLen.set(tickLen, ptr);
        }
      }

      if (closeRun) {
        out += stash(input.slice(openEnd, closeRun.start).trim());
        i = closeRun.end;
      } else {
        out += input.slice(i, openEnd);
        i = openEnd;
      }
      continue;
    }

    out += input[i];
    i++;
  }

  return out;
}

/**
 * 线性剥离图片 `![alt](url)` / `![alt][ref]` 或链接 `[label](url)` / `[label][ref]`。
 * 遇到未闭合 `[` / `)` 时跳过已扫区间并记录尾部无闭合，避免在大量未闭合括号上退化为 O(n²)。
 */
function stripBracketedSyntax(input: string, imagesOnly: boolean): string {
  let out = '';
  let hasMoreCloseParen = true;
  let i = 0;

  while (i < input.length) {
    const isMatchStart = imagesOnly
      ? input[i] === '!' && input[i + 1] === '['
      : input[i] === '[';
    if (!isMatchStart) {
      out += input[i];
      i++;
      continue;
    }

    const labelStart = imagesOnly ? i + 2 : i + 1;
    const closeBracket = input.indexOf(']', labelStart);
    if (closeBracket === -1) {
      out += input.slice(i);
      break;
    }

    const nextCh = input[closeBracket + 1];
    const hasNonEmptyLabel = closeBracket > labelStart;

    if (nextCh === '(' && hasMoreCloseParen) {
      const closeParen = input.indexOf(')', closeBracket + 2);
      if (closeParen !== -1) {
        if (imagesOnly || hasNonEmptyLabel) {
          out += input.slice(labelStart, closeBracket);
          i = closeParen + 1;
          continue;
        }
      } else {
        hasMoreCloseParen = false;
      }
    } else if (nextCh === '[') {
      const closeRef = input.indexOf(']', closeBracket + 2);
      if (closeRef !== -1) {
        if (imagesOnly || hasNonEmptyLabel) {
          out += input.slice(labelStart, closeBracket);
          i = closeRef + 1;
          continue;
        }
      } else {
        out += input.slice(i);
        break;
      }
    }

    // `closeBracket` 未能构成有效语法；前进到其后，确保区间内的 `[` 不重复扫同一处 `]`。
    out += input.slice(i, closeBracket + 1);
    i = closeBracket + 1;
  }

  return out;
}

/**
 * 线性剥离简单行内 HTML 标签（如 `<span>`、`</span>`、`<kbd>`、`<br/>`）。
 */
function stripHtmlTags(input: string): string {
  let out = '';
  let i = 0;

  while (i < input.length) {
    if (input[i] !== '<') {
      out += input[i];
      i++;
      continue;
    }

    if (input.startsWith('<!--', i)) {
      const close = input.indexOf('-->', i + 2);
      if (close !== -1) {
        i = close + 3;
        continue;
      }
      out += input.slice(i);
      break;
    }

    let p = i + 1;
    if (p < input.length && input[p] === '/') p++;
    if (p >= input.length || !isAsciiAlpha(input[p])) {
      out += '<';
      i++;
      continue;
    }
    p++;
    while (p < input.length && isHtmlTagNameChar(input[p])) p++;

    if (p < input.length && input[p] === '>') {
      i = p + 1;
      continue;
    }
    if (p + 1 < input.length && input[p] === '/' && input[p + 1] === '>') {
      i = p + 2;
      continue;
    }
    if (p < input.length && isWhitespaceChar(input[p])) {
      let q = p + 1;
      while (q < input.length && input[q] !== '<' && input[q] !== '>') {
        q++;
      }
      if (q < input.length && input[q] === '>') {
        i = q + 1;
        continue;
      }
      out += input.slice(i, q);
      i = q;
      continue;
    }

    out += input.slice(i, p);
    i = p;
  }

  return out;
}

/**
 * 线性剥离成对强调标记（`**`、`__`、`~~`、`*`、`_`）。
 * 若首个开标记之后不存在合法闭标记，则后续开标记亦无闭标记，直接原样输出剩余文本。
 */
function stripDelimitedPairs(
  input: string,
  marker: string,
  requireWordBoundary: boolean,
): string {
  const m = marker.length;
  let out = '';
  let i = 0;

  while (i < input.length) {
    if (
      input.startsWith(marker, i) &&
      i + m < input.length &&
      !isWhitespaceChar(input[i + m]) &&
      (!requireWordBoundary || i === 0 || !isWordChar(input[i - 1]))
    ) {
      const contentStart = i + m;
      let closeIdx = -1;
      let searchFrom = contentStart + 1;

      while (searchFrom <= input.length - m) {
        const candidate = input.indexOf(marker, searchFrom);
        if (candidate === -1) break;
        if (
          !isWhitespaceChar(input[candidate - 1]) &&
          (!requireWordBoundary ||
            candidate + m === input.length ||
            !isWordChar(input[candidate + m]))
        ) {
          closeIdx = candidate;
          break;
        }
        searchFrom = candidate + 1;
      }

      if (closeIdx !== -1) {
        out += input.slice(contentStart, closeIdx);
        i = closeIdx + m;
        continue;
      }

      out += input.slice(i);
      break;
    }

    out += input[i];
    i++;
  }

  return out;
}

/**
 * 清理标题行中的行内 Markdown 装饰，保留人可读文本。
 * 例：`## [API 规范](https://example.com) — \`v2\` **Beta**` → `API 规范 — v2 Beta`
 */
export function stripInlineMarkdown(raw: string): string {
  let text = trimAndCapRawHeading(raw);
  if (!text) return '';

  // 1) 行内代码与反斜杠转义先保护起来，避免后续强调/链接规则误伤字面量符号。
  const literals: string[] = [];
  const stash = (value: string) => {
    const idx = literals.push(value) - 1;
    return `\uE000LIT${idx}\uE001`;
  };

  text = stashCodeAndEscapes(text, stash);

  // 2) 图片 ![alt](url) / ![alt][ref] → alt；链接 [label](url) / [label][ref] → label
  text = stripBracketedSyntax(text, true);
  text = stripBracketedSyntax(text, false);

  // 3) 剥离简单行内 HTML 标签（如 <span>、<kbd>、<a>）
  text = stripHtmlTags(text);

  // 4) 多轮剥离成对强调标记（支持嵌套如 ***bold italic***）
  for (let pass = 0; pass < 2; pass++) {
    text = stripDelimitedPairs(text, '**', false);
    text = stripDelimitedPairs(text, '__', false);
    text = stripDelimitedPairs(text, '~~', false);
    text = stripDelimitedPairs(text, '*', true);
    text = stripDelimitedPairs(text, '_', true);
  }

  // 5) 还原保护字面量并折叠多余空白
  text = text.replace(/\uE000LIT(\d+)\uE001/g, (_m, idx: string) => literals[Number(idx)] ?? '');
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * 从 Markdown 源码提取 ATX 标题列表。
 */
export function extractMarkdownHeadings(source: string): MarkdownHeading[] {
  if (!source) return [];
  const lines = source.split(/\r?\n/);
  const headings: MarkdownHeading[] = [];

  let i = 0;
  // 跳过开头的 YAML frontmatter（仅当存在闭合分隔线时生效）
  if (lines.length > 1 && FRONTMATTER_OPEN_RE.test(lines[0])) {
    for (let j = 1; j < lines.length; j++) {
      if (FRONTMATTER_CLOSE_RE.test(lines[j])) {
        i = j + 1;
        break;
      }
    }
  }

  let activeFence: ActiveFence | null = null;
  let activeHtmlComment: ActiveHtmlComment | null = null;

  for (; i < lines.length; i++) {
    const lineText = lines[i];

    if (activeFence) {
      let rest = lineText;
      let bqMatched = 0;
      while (bqMatched < activeFence.blockquoteDepth) {
        const bq = BLOCKQUOTE_PREFIX_RE.exec(rest);
        if (!bq) break;
        bqMatched++;
        rest = rest.slice(bq[0].length);
      }

      if (bqMatched < activeFence.blockquoteDepth) {
        // 离开引用块即结束其中未闭合的围栏，当前行继续按普通行解析。
        activeFence = null;
      } else if (activeFence.listContentIndent > 0) {
        if (rest.trim().length === 0) {
          continue;
        }
        const { consumed, rest: afterIndent } = stripLeadingColumns(
          rest,
          activeFence.listContentIndent,
        );
        if (consumed < activeFence.listContentIndent) {
          const isUnindentedCloser = isFenceCloseLine(rest, activeFence.ch, activeFence.minLen);
          activeFence = null;
          if (isUnindentedCloser) continue;
        } else {
          if (isFenceCloseLine(afterIndent, activeFence.ch, activeFence.minLen)) {
            activeFence = null;
          }
          continue;
        }
      } else {
        if (isFenceCloseLine(rest, activeFence.ch, activeFence.minLen)) {
          activeFence = null;
        }
        continue;
      }
    }

    if (activeHtmlComment) {
      let rest = lineText;
      let bqMatched = 0;
      while (bqMatched < activeHtmlComment.blockquoteDepth) {
        const bq = BLOCKQUOTE_PREFIX_RE.exec(rest);
        if (!bq) break;
        bqMatched++;
        rest = rest.slice(bq[0].length);
      }

      if (bqMatched < activeHtmlComment.blockquoteDepth) {
        activeHtmlComment = null;
      } else {
        if (rest.includes('-->')) {
          activeHtmlComment = null;
        }
        continue;
      }
    }

    const { rest, blockquoteDepth, listContentIndent } = peelContainerPrefix(lineText);

    const htmlCommentOpen = matchHtmlCommentOpen(rest, blockquoteDepth);
    if (htmlCommentOpen) {
      if (!htmlCommentOpen.closedOnLine) {
        activeHtmlComment = htmlCommentOpen.comment;
      }
      continue;
    }

    const openedFence = matchFenceOpen(rest, blockquoteDepth, listContentIndent);
    if (openedFence) {
      activeFence = openedFence;
      continue;
    }

    const headingMatch = ATX_HEADING_PREFIX_RE.exec(lineText);
    if (!headingMatch) continue;

    const bodyStart = headingMatch[0].length;
    if (bodyStart >= lineText.length) continue;

    const rawBody =
      lineText.length - bodyStart > MAX_OUTLINE_HEADING_RAW_LENGTH
        ? lineText.slice(bodyStart, bodyStart + MAX_OUTLINE_HEADING_RAW_LENGTH + 1)
        : lineText.slice(bodyStart);
    const text = stripInlineMarkdown(rawBody);
    if (!text) continue;

    const level = headingMatch[1].length as 1 | 2 | 3 | 4 | 5 | 6;
    const line = i + 1;
    headings.push({ id: `h-${line}`, level, text, line });

    if (headings.length >= MAX_OUTLINE_HEADINGS) {
      break;
    }
  }

  return headings;
}

/**
 * 按当前视口顶部的 1-based 行号，找出所属的当前标题行号。
 * - `headings` 须按 `line` 严格递增（`extractMarkdownHeadings` 的输出满足此前提）。
 * - 视口位于首个标题之前或 `topLine` 为空时，落到首个标题。
 */
export function findActiveHeadingLine(
  headings: readonly MarkdownHeading[],
  topLine: number | null,
): number | null {
  if (headings.length === 0) return null;
  if (topLine === null || topLine < headings[0].line) {
    return headings[0].line;
  }

  let lo = 0;
  let hi = headings.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (headings[mid].line <= topLine) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return headings[lo].line;
}
