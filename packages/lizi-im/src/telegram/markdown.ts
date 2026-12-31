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
  return decodeTelegramHtmlEntities(out);
}

function splitByCodeFence(text: string): Segment[] {
  const segments: Segment[] = [];
  const re = /```[\s\S]*?(?:```|$)/g;
  let last = 0;
  for (const match of text.matchAll(re)) {
    const index = match.index ?? 0;
    if (match[0].length >= 6 && !match[0].includes('\n') && match[0].endsWith('```')) continue;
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
  return renderCodeBlock((m?.[2] ?? '').replace(/\n$/, ''), lang);
}

export function renderCodeBlock(code: string, lang: string): string {
  const langAttr = /^[\w+#.-]{1,32}$/.test(lang) ? ` class="language-${lang}"` : '';
  return `<pre><code${langAttr}>${escapeHtml(code)}</code></pre>`;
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
        continue;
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

function renderLine(line: string): string {
  const heading = line.match(/^(#{1,6})[ \t]{1,8}(.*)$/);
  if (heading) return `<b>${renderInline(heading[2])}</b>`;
  const quote = line.match(/^>\s?(.*)$/);
  if (quote) return `<blockquote>${renderInline(quote[1])}</blockquote>`;
  if (/^[ \t]{0,64}(?:[-*_][ \t]{0,64}){3,64}$/.test(line) && line.trim().length >= 3) {
    return '———';
  }
  return renderInline(line);
}

function renderInline(text: string): string {
  const codeSpan = /(?<!`)(`+)(?!`)([\s\S]*?)(?<!`)\1(?!`)/g;
  let rendered = '';
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = codeSpan.exec(text))) {
    const index = match.index;
    let before = index;
    while (before > 0 && text[before - 1] === '\\') before -= 1;
    if ((index - before) % 2 !== 0) {
      codeSpan.lastIndex = index + match[1].length;
      continue;
    }
    rendered += renderInlineText(text.slice(last, index));
    rendered += `<code>${escapeHtml(match[2] ?? '')}</code>`;
    last = index + match[0].length;
  }
  return rendered + renderInlineText(text.slice(last));
}

function applyInlineEmphasis(text: string): string {
  return text
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/__([^_]+)__/g, '<b>$1</b>')
    .replace(/(^|[^*\w])\*([^*\n]+)\*(?=[^*\w]|$)/g, '$1<i>$2</i>')
    .replace(/~~([^~]+)~~/g, '<s>$1</s>');
}

function bareDestinationEnd(text: string, afterScheme: number): number {
  let depth = 0;
  const limit = Math.min(text.length - 1, afterScheme + 2048);
  for (let i = afterScheme; i <= limit; i++) {
    const ch = text[i]!;
    if (/\s/.test(ch)) break;
    if (ch === '\\' && /[()\\]/.test(text[i + 1] ?? '')) {
      i++;
      continue;
    }
    if (ch === '(') depth++;
    if (ch === ')') {
      if (depth === 0) return i > afterScheme ? i : -1;
      depth--;
    }
  }
  return -1;
}

function renderInlineText(text: string): string {
  const links: string[] = [];
  const escaped = escapeHtml(text);
  const link = /(!?)\[([^\]]{0,512})\]\((?:&lt;(https?:\/\/(?:(?!&[lg]t;)\S){1,2048})&gt;\)|(https?:\/\/))/gi;
  let out = '';
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = link.exec(escaped))) {
    const [, image, label, angled, scheme] = match;
    if (!image && !label) continue;
    let url = angled;
    if (scheme) {
      const end = bareDestinationEnd(escaped, link.lastIndex);
      if (end < 0) continue;
      url = escaped.slice(link.lastIndex - scheme.length, end).replace(/\\([()\\])/g, '$1');
      link.lastIndex = end + 1;
    }
    out += escaped.slice(cursor, match.index) + `<a:${links.length}>`;
    cursor = link.lastIndex;
    const renderedLabel = label ? applyInlineEmphasis(label) : url;
    links.push(`<a href="${url.replace(/"/g, '&quot;')}">${renderedLabel}</a>`);
  }
  out = applyInlineEmphasis(out + escaped.slice(cursor));
  return out.replace(/<a:(\d+)>/g, (_, index: string) => links[Number(index)] ?? '');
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
