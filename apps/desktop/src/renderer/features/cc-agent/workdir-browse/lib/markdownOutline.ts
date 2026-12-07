/**
 * markdownOutline — Markdown 文件目录大纲的纯函数提取与活动标题定位。
 *
 * 设计口径：
 * - 识别 CommonMark ATX 标题（≤3 空格缩进 + 1~6 个 `#` + 空白或行尾），保留 1-based 行号
 *   供 `PlaintextEditor.scrollToLine(line)` 精确跳转。
 * - 跳过文件开头的 YAML frontmatter（第 1 行为 `---`，匹配闭合 `---` 或 `...`）。
 * - 跳过 fenced code block（` ``` ` / `~~~`，与 `markdownFenceLines.ts` 同口径）；未闭合围栏
 *   视为延伸至文件末尾，避免代码注释 `# comment` 误入目录。
 * - 剥离行内 Markdown 语法（图片、链接、行内代码、加粗/斜体/删除线、转义符、HTML 标签）
 *   得到干净可读的目录文案；清洗后为空的标题忽略。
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

const FRONTMATTER_OPEN_RE = /^---\s*$/;
const FRONTMATTER_CLOSE_RE = /^(?:---|\.\.\.)\s*$/;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const ATX_HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t]+(.*)|[ \t]*)$/;
const TRAILING_HASHES_RE = /(?:^|[ \t]+)#+[ \t]*$/;

function buildFenceCloseRe(opener: string): RegExp {
  const ch = opener[0] === '`' ? '`' : '~';
  return new RegExp(`^ {0,3}${ch}{${opener.length},}[ \\t]*$`);
}

/**
 * 清理标题行中的行内 Markdown 装饰，保留人可读文本。
 * 例：`## [API 规范](https://example.com) — \`v2\` **Beta**` → `API 规范 — v2 Beta`
 */
export function stripInlineMarkdown(raw: string): string {
  let text = raw.replace(TRAILING_HASHES_RE, '').trim();
  if (!text) return '';

  // 1) 行内代码与反斜杠转义先保护起来，避免后续强调/链接规则误伤字面量符号。
  const literals: string[] = [];
  const stash = (value: string) => {
    const idx = literals.push(value) - 1;
    return `\u0000LIT${idx}\u0000`;
  };

  text = text.replace(/(`+)([\s\S]*?)\1/g, (_match, _ticks: string, inner: string) =>
    stash(inner.trim()),
  );
  text = text.replace(/\\([\\`*_{}[\]()#+\-.!~|<>])/g, (_match, ch: string) => stash(ch));

  // 2) 图片 ![alt](url) / ![alt][ref] → alt；链接 [label](url) / [label][ref] → label
  text = text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/!\[([^\]]*)\]\[[^\]]*\]/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1');

  // 3) 剥离简单行内 HTML 标签（如 <span>、<kbd>、<a>）
  text = text.replace(/<\/?[A-Za-z][A-Za-z0-9-]*(?:\s+[^<>]*)?\/?>/g, '');

  // 4) 多轮剥离成对强调标记（支持嵌套如 ***bold italic***）
  for (let pass = 0; pass < 2; pass++) {
    text = text
      .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, '$2')
      .replace(/~~(?=\S)([\s\S]*?\S)~~/g, '$1')
      .replace(/(^|[^\w])(\*|_)(?=\S)([^]*?\S)\2(?=[^\w]|$)/g, '$1$3');
  }

  // 5) 还原保护字面量并折叠多余空白
  text = text.replace(/\u0000LIT(\d+)\u0000/g, (_m, idx: string) => literals[Number(idx)] ?? '');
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

  let activeFenceCloseRe: RegExp | null = null;

  for (; i < lines.length; i++) {
    const lineText = lines[i];

    if (activeFenceCloseRe) {
      if (activeFenceCloseRe.test(lineText)) {
        activeFenceCloseRe = null;
      }
      continue;
    }

    const fenceOpen = FENCE_OPEN_RE.exec(lineText);
    if (fenceOpen) {
      const opener = fenceOpen[1];
      const info = fenceOpen[2] ?? '';
      // CommonMark: 反引号围栏的 info string 不能包含反引号（否则不是围栏，而是行内代码）
      if (opener[0] !== '`' || !info.includes('`')) {
        activeFenceCloseRe = buildFenceCloseRe(opener);
        continue;
      }
    }

    const headingMatch = ATX_HEADING_RE.exec(lineText);
    if (!headingMatch) continue;

    const rawBody = headingMatch[2] ?? '';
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
