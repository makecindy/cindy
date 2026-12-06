/**
 * telegram/markdown.ts — agent markdown → Telegram HTML。
 * ---------------------------------------------------------------------------
 * Telegram 消息用 parse_mode='HTML' 发送(比 MarkdownV2 的转义规则稳健得多:
 * MarkdownV2 要求对 18 个标点全量转义, 漏一处整条消息 400)。支持的标签子集:
 * <b> <i> <s> <code> <pre> <a> <blockquote>。
 *
 * 与 discord/markdown.ts 同一双职责: 渲染文本 + 抽出受管图片
 * (xdt-image:// / cindy-media://)交给上层按 sendPhoto 旁路上传。
 */

import { collectXdtImageRefs } from '../xdtRefs.js';

interface Segment {
  kind: 'code' | 'text';
  content: string;
}

export function markdownToTelegramHtml(md: string): { html: string; imageUrls: string[] } {
  const imageUrls: string[] = [];
  const html = splitByCodeFence(md)
    .map((segment) =>
      segment.kind === 'code'
        ? renderFence(segment.content)
        : renderTextSegment(segment.content, imageUrls),
    )
    .join('');
  return { html, imageUrls };
}

export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * 剥掉 Telegram HTML 子集标签(400 回退纯文本编辑用)。单趟线性扫描 —
 * 不用 `/<[^>]+>/g` 正则: CodeQL 判其对 '<' 重复串多项式回溯, 且单趟
 * replace 对嵌套构造(`<<b>`)剥不干净。输出走无 parse_mode 的 text 字段,
 * 残余尖括号只是字面字符, 不会被再解释。
 */
const TELEGRAM_ENTITY_TEXT: Record<string, string> = {
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&amp;': '&',
};

export function decodeTelegramHtmlEntities(text: string): string {
  return text.replace(/&(?:lt|gt|quot|amp);/g, (entity) => TELEGRAM_ENTITY_TEXT[entity]);
}

export function stripTelegramHtmlTags(html: string): string {
  let out = '';
  let inTag = false;
  for (const ch of html) {
    if (!inTag && ch === '<') {
      inTag = true;
    } else if (inTag && ch === '>') {
      inTag = false;
    } else if (!inTag) {
      out += ch;
    }
  }
  // 先剥标签再解码，避免把原文里的转义 <tag> 当成真标签删掉；
  // 单次映射不会把 &amp;lt; 二次解码成 <。
  return decodeTelegramHtmlEntities(out);
}

function splitByCodeFence(text: string): Segment[] {
  const segments: Segment[] = [];
  const re = /```[\s\S]*?(?:```|$)/g;
  let last = 0;
  for (const match of text.matchAll(re)) {
    const index = match.index ?? 0;
    if (index > last) segments.push({ kind: 'text', content: text.slice(last, index) });
    segments.push({ kind: 'code', content: match[0] });
    last = index + match[0].length;
  }
  if (last < text.length) segments.push({ kind: 'text', content: text.slice(last) });
  return segments;
}

function renderFence(fence: string): string {
  const m = fence.match(/^```([^`\n]*)\n?([\s\S]*?)(?:```)?$/);
  const lang = (m?.[1] ?? '').trim();
  const body = m?.[2] ?? '';
  const langAttr = /^[\w+#.-]{1,32}$/.test(lang) ? ` class="language-${lang}"` : '';
  return `<pre><code${langAttr}>${escapeHtml(body.replace(/\n$/, ''))}</code></pre>`;
  // 尾换行剥掉: <pre> 自带块级边界, 保留会多出一行空白。
}

function splitTableCells(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1);
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (ch === '\\' && trimmed[i + 1] === '|') {
      current += '|';
      i += 1;
      continue;
    }
    if (ch === '|') {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

export function isGfmTableBodyLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.includes('|')) return false;
  if (trimmed.startsWith('```') || trimmed.startsWith('>')) return false;
  return splitTableCells(trimmed).length >= 2;
}

export function isGfmTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.includes('|')) return false;
  const cells = splitTableCells(trimmed);
  if (cells.length < 2) return false;
  return cells.every((cell) => /^:?-{1,128}:?$/.test(cell));
}

export function isGfmTableStart(lines: readonly string[], index: number): boolean {
  const header = lines[index];
  const separator = lines[index + 1];
  if (header === undefined || separator === undefined) return false;
  if (!isGfmTableBodyLine(header) || !isGfmTableSeparatorLine(separator)) return false;
  return splitTableCells(header).length === splitTableCells(separator).length;
}

function cleanTableCellText(raw: string): string {
  let out = raw.replace(/<br\s*\/?>/gi, ' / ');
  out = out.replace(/!?\[([^\]]{1,512})\]\((?:<(https?:\/\/[^>\s]{1,2048})>|(https?:\/\/[^)\s]{1,2048}))\)/g, '$1');
  out = out.replace(/`([^`]+)`/g, '$1');
  out = out.replace(/\*\*([^*]+)\*\*/g, '$1');
  out = out.replace(/__([^_]+)__/g, '$1');
  out = out.replace(/~~([^~]+)~~/g, '$1');
  return out.replace(/[ \t]+/g, ' ').trim();
}

function charDisplayWidth(codePoint: number): number {
  if (
    (codePoint >= 0x0300 && codePoint <= 0x036f) ||
    codePoint === 0x200d ||
    (codePoint >= 0xfe00 && codePoint <= 0xfe0f)
  ) {
    return 0;
  }
  if (
    codePoint >= 0x1100 &&
    (codePoint <= 0x115f ||
      codePoint === 0x2329 ||
      codePoint === 0x232a ||
      (codePoint >= 0x2e80 && codePoint <= 0xa4cf && codePoint !== 0x303f) ||
      (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
      (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
      (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
      (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
      (codePoint >= 0xff00 && codePoint <= 0xff60) ||
      (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
      (codePoint >= 0x1f300 && codePoint <= 0x1f9ff) ||
      (codePoint >= 0x20000 && codePoint <= 0x3fffd))
  ) {
    return 2;
  }
  return 1;
}

function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined) width += charDisplayWidth(cp);
  }
  return width;
}

function parseTableAlignments(separatorLine: string): Array<'left' | 'right' | 'center'> {
  return splitTableCells(separatorLine).map((cell) => {
    const starts = cell.startsWith(':');
    const ends = cell.endsWith(':');
    if (starts && ends) return 'center';
    if (ends) return 'right';
    return 'left';
  });
}

function padCell(text: string, targetWidth: number, align: 'left' | 'right' | 'center'): string {
  const pad = Math.max(0, targetWidth - displayWidth(text));
  if (pad === 0) return text;
  if (align === 'right') return `${' '.repeat(pad)}${text}`;
  if (align === 'center') {
    const left = Math.floor(pad / 2);
    return `${' '.repeat(left)}${text}${' '.repeat(pad - left)}`;
  }
  return `${text}${' '.repeat(pad)}`;
}

function renderGfmTableAsPre(tableLines: readonly string[]): string {
  const headerCells = splitTableCells(tableLines[0] ?? '').map(cleanTableCellText);
  const alignments = parseTableAlignments(tableLines[1] ?? '');
  const bodyRows = tableLines.slice(2).map((line) => splitTableCells(line).map(cleanTableCellText));
  const colCount = Math.max(
    headerCells.length,
    alignments.length,
    ...bodyRows.map((row) => row.length),
  );
  if (colCount === 0) return `<pre>${escapeHtml(tableLines.join('\n'))}</pre>`;

  const normalizeRow = (cells: readonly string[]): string[] =>
    Array.from({ length: colCount }, (_, idx) => cells[idx] ?? '');

  const normHeader = normalizeRow(headerCells);
  const normBody = bodyRows.map(normalizeRow);
  const widths = Array.from({ length: colCount }, (_, col) => {
    let max = Math.max(1, displayWidth(normHeader[col] ?? ''));
    for (const row of normBody) {
      max = Math.max(max, displayWidth(row[col] ?? ''));
    }
    return max;
  });

  const formatRow = (row: readonly string[]): string =>
    row.map((cell, col) => padCell(cell, widths[col]!, alignments[col] ?? 'left')).join(' | ');

  const divider = widths.map((w) => '-'.repeat(w)).join('-+-');
  const renderedLines = [formatRow(normHeader), divider, ...normBody.map(formatRow)];
  return `<pre>${escapeHtml(renderedLines.join('\n'))}</pre>`;
}

function renderTextSegment(segment: string, imageUrls: string[]): string {
  const lines = segment.split('\n');
  const rendered: string[] = [];
  for (let i = 0; i < lines.length; ) {
    if (isGfmTableStart(lines, i)) {
      let end = i + 2;
      while (end < lines.length && isGfmTableBodyLine(lines[end]!)) {
        end += 1;
      }
      const tableLines = lines.slice(i, end).map((rawLine) => {
        const { text: withoutImages } = extractImageTokens(rawLine, (url) => imageUrls.push(url));
        return withoutImages;
      });
      rendered.push(renderGfmTableAsPre(tableLines));
      i = end;
      continue;
    }
    const line = lines[i]!;
    const { text: withoutImages, found } = extractImageTokens(line, (url) => imageUrls.push(url));
    if (found) {
      const cleaned = withoutImages.replace(/[ \t]{2,}/g, ' ').trim();
      if (cleaned.length === 0) {
        i += 1;
        continue; // 纯图片行整行移除
      }
      rendered.push(renderInline(cleaned));
      i += 1;
      continue;
    }
    rendered.push(renderLine(line));
    i += 1;
  }
  return rendered.join('\n');
}

/** 行级形态: 标题→粗体行, 引用→blockquote, 列表符号保留(Telegram 无列表标签)。 */
function renderLine(line: string): string {
  // [ \t] 有界量词(CodeQL polynomial-redos): \s+ 与后随 .* 都能吃空白,
  // 歧义边界在长空白串上被判多项式回溯; 行内已无 \n, 8 格之外不算标题。
  const heading = line.match(/^(#{1,6})[ \t]{1,8}(.*)$/);
  if (heading) return `<b>${renderInline(heading[2])}</b>`;
  const quote = line.match(/^>\s?(.*)$/);
  if (quote) return `<blockquote>${renderInline(quote[1])}</blockquote>`;
  // 有界量词(CodeQL polynomial-redos): agent 输出的分隔线不会超过这个宽度。
  if (/^[ \t]{0,64}(?:[-*_][ \t]{0,64}){3,64}$/.test(line) && line.trim().length >= 3) {
    return '———';
  }
  return renderInline(line);
}

/**
 * 行内标记: 先按行内 code 切段(code 内不再解析其它标记), 非 code 段依次
 * 处理链接 / 粗体 / 斜体 / 删除线。纯线性替换, 不追求嵌套完备 —— 与 IM 消息
 * 的实际形态匹配(agent 输出以段落 + code + 链接为主)。
 */
function renderInline(text: string): string {
  return text
    .split(/(`[^`]*`)/)
    .map((part) => {
      if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
        return `<code>${escapeHtml(part.slice(1, -1))}</code>`;
      }
      let out = escapeHtml(part);
      out = out.replace(
        /(!?)\[([^\]]{0,512})\]\((?:&lt;(https?:\/\/(?:(?!&[lg]t;)\S){1,2048})&gt;|(https?:\/\/[^)\s]{1,2048}))\)/gi,
        (match, image: string, label: string, angled?: string, bare?: string) => {
          const url = angled ?? bare;
          if (!url || (!image && !label)) return match;
          return `<a href="${url.replace(/"/g, '&quot;')}">${label || url}</a>`;
        },
      );
      out = out.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
      out = out.replace(/__([^_]+)__/g, '<b>$1</b>');
      out = out.replace(/(^|[^*\w])\*([^*\n]+)\*(?=[^*\w]|$)/g, '$1<i>$2</i>');
      out = out.replace(/~~([^~]+)~~/g, '<s>$1</s>');
      return out;
    })
    .join('');
}

function extractImageTokens(
  line: string,
  onUrl: (url: string) => void,
): { text: string; found: boolean } {
  const images = collectXdtImageRefs(line);
  if (images.length === 0) return { text: line, found: false };
  let text = '';
  let cursor = 0;
  for (const { start, end, url } of images) {
    text += line.slice(cursor, start);
    cursor = end;
    onUrl(url);
  }
  return { text: text + line.slice(cursor), found: true };
}
