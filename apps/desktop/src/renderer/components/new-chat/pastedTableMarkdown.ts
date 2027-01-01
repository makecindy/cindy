import { closeHistory } from '@tiptap/pm/history';
import { Fragment, Slice, type Node as PMNode, type Schema } from '@tiptap/pm/model';
import type { EditorState } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';

import { parseProjectDeepLinkHref, parseSessionDeepLinkHref } from '@/lib/deepLink';

import { countPasteLines, isLongPasteText } from './longPasteText';

const IGNORED_TAGS = new Set([
  'STYLE',
  'SCRIPT',
  'NOSCRIPT',
  'META',
  'LINK',
  'TITLE',
  'TEMPLATE',
]);

const EXTERNAL_NON_EMPTY_TAGS = new Set([
  'IMG',
  'PICTURE',
  'SVG',
  'VIDEO',
  'AUDIO',
  'IFRAME',
  'CANVAS',
  'OBJECT',
  'EMBED',
  'INPUT',
  'TEXTAREA',
  'SELECT',
  'BUTTON',
  'PROGRESS',
  'METER',
  'HR',
]);

const BLOCK_CELL_TAGS = new Set([
  'ADDRESS',
  'ARTICLE',
  'ASIDE',
  'BLOCKQUOTE',
  'CENTER',
  'DD',
  'DETAILS',
  'DIALOG',
  'DIR',
  'DIV',
  'DL',
  'DT',
  'FIELDSET',
  'FIGCAPTION',
  'FIGURE',
  'FOOTER',
  'FORM',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'HEADER',
  'HGROUP',
  'LEGEND',
  'LI',
  'MAIN',
  'MENU',
  'NAV',
  'OL',
  'P',
  'SEARCH',
  'SECTION',
  'SUMMARY',
  'UL',
]);

const BLOCK_DISPLAY_VALUES = new Set([
  'block',
  'flow-root',
  'flex',
  'grid',
  'list-item',
  'table',
  'table-row',
  'table-cell',
  'table-row-group',
  'table-header-group',
  'table-footer-group',
  'table-caption',
]);

const DISALLOWED_TABLE_DESCENDANT_SELECTOR =
  'img, picture, iframe, video, audio, form, object, embed, input, textarea, select, button, canvas, pre, progress, meter';
const MAX_COLSPAN = 200;
const MAX_GRID_CELLS = 50_000;

interface TableRowEntry {
  row: Element;
  sectionEndIndex: number;
}

export interface PastedTableSeparators {
  leadingNewlines: number;
  trailingNewlines: number;
}

function normalizeCellWhitespace(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/[\t\f\v\u00A0]+/g, ' ')
    .split('\n')
    .map((line) => line.replace(/ {2,}/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join(' ');
}

function escapeMarkdownTableCell(text: string): string {
  return text.replace(/(\\+)\|?|\|/g, (match, slashes = '') =>
    match.endsWith('|') ? `${slashes}${slashes}\\|` : match,
  );
}

function escapeMarkdownLinkMatch(match: string): string {
  if (match.endsWith('|')) return match;
  if (match.startsWith('\\')) return match + match;
  return `\\${match}`;
}

function escapeMarkdownLinkBoundary(parts: string[]): void {
  const lastIndex = parts.findLastIndex((part) => part.length > 0);
  const lastPart = parts[lastIndex];
  const lastChar = lastPart?.at(-1);
  if (lastChar !== '!' && lastChar !== '\\') return;

  let offset = lastPart.length - (lastChar === '!' ? 2 : 1);
  let backslashes = 0;
  for (let index = lastIndex; index >= 0; index -= 1) {
    while (parts[index][offset] === '\\') {
      backslashes += 1;
      offset -= 1;
    }
    if (offset >= 0) break;
    offset = (parts[index - 1]?.length ?? 0) - 1;
  }
  if (lastChar === '\\') {
    parts.push('\\'.repeat(backslashes));
  } else if (backslashes % 2 === 0) {
    parts[lastIndex] = `${lastPart.slice(0, -1)}\\!`;
  }
}

function collectCellParts(node: Node, parts: string[]): void {
  if (node.nodeType === Node.TEXT_NODE) {
    parts.push(node.textContent ?? '');
    return;
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return;

  const element = node as Element;
  const tag = element.tagName.toUpperCase();
  if (IGNORED_TAGS.has(tag)) return;
  if (element.hasAttribute('data-cindy-message-addition')) return;
  if (element.classList.contains('katex-mathml')) return;

  if (tag === 'MATH' || element.classList.contains('katex')) {
    const tex = element.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim();
    if (tex) {
      parts.push(tex);
      return;
    }
    for (const child of Array.from(element.childNodes)) {
      collectCellParts(child, parts);
    }
    return;
  }

  if (tag === 'BR' || tag === 'HR') {
    parts.push('\n');
    return;
  }

  if (tag === 'A') {
    const linkParts: string[] = [];
    for (const child of Array.from(element.childNodes)) {
      collectCellParts(child, linkParts);
    }
    const href = element.getAttribute('href')?.trim() ?? '';
    if (href && (parseSessionDeepLinkHref(href) || parseProjectDeepLinkHref(href))) {
      const label = normalizeCellWhitespace(linkParts.join(''));
      if (!label || label === href) {
        parts.push(href);
      } else {
        parts.push(`[${label.replace(/([[\]\\])/g, '\\$1')}](${href})`);
      }
      return;
    }
    if (/^https?:\/\//i.test(href) && URL.canParse(href)) {
      const rawLabel = linkParts.join('');
      const label = normalizeCellWhitespace(rawLabel);
      if (label) {
        const url = new URL(href).href.replace(
          /\\+\|?|&(?=(?:#\d+|#x[\da-f]+|[a-z][\da-z]*);)/gi,
          escapeMarkdownLinkMatch,
        );
        const destination = /[()]/.test(url) ? `<${url}>` : url;
        const escapedLabel = label.replace(/\\+\|?|[[\]`*_~<>&]/g, escapeMarkdownLinkMatch);
        const before = /^\s/.test(rawLabel) ? ' ' : '';
        const after = /\s$/.test(rawLabel) ? ' ' : '';
        if (!before) escapeMarkdownLinkBoundary(parts);
        parts.push(`${before}[${escapedLabel}](${destination})${after}`);
        return;
      }
    }
    parts.push(...linkParts);
    return;
  }

  if (BLOCK_CELL_TAGS.has(tag) || hasBlockDisplayStyle(element)) {
    parts.push('\n');
    for (const child of Array.from(element.childNodes)) {
      collectCellParts(child, parts);
    }
    parts.push('\n');
    return;
  }

  for (const child of Array.from(element.childNodes)) {
    collectCellParts(child, parts);
  }
}

function extractTableCellText(cell: Element): string {
  const parts: string[] = [];
  for (const child of Array.from(cell.childNodes)) {
    collectCellParts(child, parts);
  }
  return escapeMarkdownTableCell(normalizeCellWhitespace(parts.join('')));
}

function hasBlockDisplayStyle(element: Element): boolean {
  const styleAttr = element.getAttribute('style');
  if (!styleAttr) return false;
  const cleaned = styleAttr.replace(/\/\*[\s\S]*?\*\//g, '');
  let displayValue = '';
  for (const part of cleaned.split(';')) {
    const colonIndex = part.indexOf(':');
    if (colonIndex === -1) continue;
    if (part.slice(0, colonIndex).trim().toLowerCase() !== 'display') continue;
    displayValue = part
      .slice(colonIndex + 1)
      .replace(/!important\s*$/i, '')
      .trim()
      .toLowerCase();
  }
  return BLOCK_DISPLAY_VALUES.has(displayValue);
}

function isHidingStyleDeclaration(declarationBlock: string): boolean {
  const cleaned = declarationBlock.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const part of cleaned.split(';')) {
    const colonIndex = part.indexOf(':');
    if (colonIndex === -1) continue;
    const prop = part.slice(0, colonIndex).trim().toLowerCase();
    const value = part
      .slice(colonIndex + 1)
      .replace(/!important\s*$/i, '')
      .trim()
      .toLowerCase();
    if (!value) continue;
    if (prop === 'display' && value === 'none') return true;
    if (prop === 'visibility' && (value === 'hidden' || value === 'collapse')) return true;
    if (prop === 'opacity' && /^0+(?:\.0+)?%?$/.test(value)) return true;
    if (
      prop === 'font-size' &&
      /^0+(?:\.0+)?(?:px|em|rem|pt|pc|in|cm|mm|ex|ch|vw|vh|vmin|vmax|%)?$/.test(value)
    ) {
      return true;
    }
    if (prop === 'content-visibility' && value === 'hidden') return true;
    if (
      prop === 'clip' &&
      /^rect\(\s*0+(?:\.0+)?[a-z%]*\s*,?\s*0+(?:\.0+)?[a-z%]*\s*,?\s*0+(?:\.0+)?[a-z%]*\s*,?\s*0+(?:\.0+)?[a-z%]*\s*\)$/.test(
        value,
      )
    ) {
      return true;
    }
    if (prop === 'clip-path' && /^inset\(\s*(?:50|100)%\s*\)$/.test(value)) return true;
  }
  return false;
}

const NON_SELECTOR_AT_RULE_RE =
  /^@(?:(?:-[a-z]+-)?keyframes|font-face|page|property|counter-style|font-feature-values)\b/i;

function isPrintOnlyMediaRule(header: string): boolean {
  const match = /^@media\b([\s\S]*)$/i.exec(header);
  if (!match) return false;
  const queries = match[1]
    .split(',')
    .map((query) => query.trim())
    .filter((query) => query.length > 0);
  if (queries.length === 0) return false;
  return queries.every((query) => /^(?:only\s+)?print(?:\s+and\b|$)/i.test(query));
}

interface StyleHiddenRules {
  selectors: string[];
  hasOpaqueHiddenRule: boolean;
}

function splitRuleHeader(raw: string): { prefix: string; header: string } {
  let quote: '"' | "'" | null = null;
  let bracketDepth = 0;
  let parenDepth = 0;
  let lastTopLevelSemi = -1;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === '(') parenDepth += 1;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === ';' && bracketDepth === 0 && parenDepth === 0) lastTopLevelSemi = i;
  }
  if (lastTopLevelSemi === -1) {
    return { prefix: '', header: raw.trim() };
  }
  return {
    prefix: raw.slice(0, lastTopLevelSemi),
    header: raw.slice(lastTopLevelSemi + 1).trim(),
  };
}

function findTopLevelOpenBrace(css: string, startIndex: number): number {
  let quote: '"' | "'" | null = null;
  for (let i = startIndex; i < css.length; i += 1) {
    const ch = css[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '{') return i;
  }
  return -1;
}

function findMatchingBrace(css: string, openIndex: number): number {
  let quote: '"' | "'" | null = null;
  let braceDepth = 1;
  let cursor = openIndex + 1;
  while (cursor < css.length && braceDepth > 0) {
    const ch = css[cursor];
    if (quote) {
      if (ch === '\\') cursor += 2;
      else {
        if (ch === quote) quote = null;
        cursor += 1;
      }
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '{') braceDepth += 1;
    else if (ch === '}') braceDepth -= 1;
    cursor += 1;
  }
  return cursor;
}

function hasNestedHidingDeclaration(css: string, depth: number): boolean {
  if (depth > 16) return isHidingStyleDeclaration(css);
  let index = 0;
  const directDeclarations: string[] = [];
  while (index < css.length) {
    const open = findTopLevelOpenBrace(css, index);
    if (open === -1) {
      const tail = css.slice(index).trim();
      if (tail) directDeclarations.push(tail);
      break;
    }
    const { prefix, header } = splitRuleHeader(css.slice(index, open));
    if (prefix.trim()) directDeclarations.push(prefix);
    const closeEnd = findMatchingBrace(css, open);
    const body = css.slice(open + 1, closeEnd - 1);
    index = closeEnd;
    if (
      header.startsWith('@') &&
      (isPrintOnlyMediaRule(header) || NON_SELECTOR_AT_RULE_RE.test(header))
    ) {
      continue;
    }
    if (hasNestedHidingDeclaration(body, depth + 1)) return true;
  }
  return isHidingStyleDeclaration(directDeclarations.join(';'));
}

function collectHiddenSelectorsFromCssBlock(
  css: string,
  rules: StyleHiddenRules,
  depth = 0,
): void {
  if (rules.hasOpaqueHiddenRule) return;
  if (depth > 16) {
    if (isHidingStyleDeclaration(css)) rules.hasOpaqueHiddenRule = true;
    return;
  }
  let index = 0;
  while (index < css.length) {
    const open = findTopLevelOpenBrace(css, index);
    if (open === -1) break;
    const { header } = splitRuleHeader(css.slice(index, open));
    const closeEnd = findMatchingBrace(css, open);
    const body = css.slice(open + 1, closeEnd - 1);
    index = closeEnd;
    if (!header) continue;
    if (header.startsWith('@')) {
      if (isPrintOnlyMediaRule(header) || NON_SELECTOR_AT_RULE_RE.test(header)) continue;
      collectHiddenSelectorsFromCssBlock(body, rules, depth + 1);
      if (rules.hasOpaqueHiddenRule) return;
      continue;
    }
    if (findTopLevelOpenBrace(body, 0) !== -1) {
      if (hasNestedHidingDeclaration(body, depth + 1)) {
        rules.hasOpaqueHiddenRule = true;
        return;
      }
      continue;
    }
    if (isHidingStyleDeclaration(body)) {
      rules.selectors.push(header);
    }
  }
}

function collectHiddenRulesFromStyles(doc: Document): StyleHiddenRules {
  const rules: StyleHiddenRules = { selectors: [], hasOpaqueHiddenRule: false };
  for (const styleEl of Array.from(doc.querySelectorAll('style'))) {
    const css = (styleEl.textContent ?? '')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|<!--|-->/g, (token) =>
        token === '<!--' || token === '-->' ? '' : token,
      );
    collectHiddenSelectorsFromCssBlock(css, rules);
    if (rules.hasOpaqueHiddenRule) break;
  }
  return rules;
}

function isHiddenElement(element: Element, hiddenSelectors: readonly string[]): boolean {
  if (element.hasAttribute('hidden')) return true;
  const tag = element.tagName.toUpperCase();
  if ((tag === 'DIALOG' || tag === 'DETAILS') && !element.hasAttribute('open')) return true;
  const styleAttr = element.getAttribute('style');
  if (styleAttr && isHidingStyleDeclaration(styleAttr)) return true;
  for (const selector of hiddenSelectors) {
    try {
      if (element.matches(selector)) return true;
    } catch {
      return true;
    }
  }
  return false;
}

function hasHiddenTableContent(doc: Document, table: Element): boolean {
  const rules = collectHiddenRulesFromStyles(doc);
  if (rules.hasOpaqueHiddenRule) return true;
  for (let current: Element | null = table; current; current = current.parentElement) {
    if (isHiddenElement(current, rules.selectors)) return true;
  }
  for (const descendant of Array.from(table.querySelectorAll('*'))) {
    if (IGNORED_TAGS.has(descendant.tagName.toUpperCase())) continue;
    if (isHiddenElement(descendant, rules.selectors)) return true;
  }
  return false;
}

function hasDisallowedTableDescendant(table: Element): boolean {
  if (table.querySelector(DISALLOWED_TABLE_DESCENDANT_SELECTOR) !== null) return true;
  for (const svg of Array.from(table.querySelectorAll('svg'))) {
    const katexRoot = svg.closest('.katex');
    const tex = katexRoot
      ?.querySelector('annotation[encoding="application/x-tex"]')
      ?.textContent?.trim();
    if (!tex) return true;
  }
  for (const math of Array.from(table.querySelectorAll('math'))) {
    const tex = math
      .querySelector('annotation[encoding="application/x-tex"]')
      ?.textContent?.trim();
    if (!tex) return true;
  }
  return false;
}

function hasContentOutsideTable(node: Node, table: Element): boolean {
  if (node === table) return false;
  if (node.nodeType === Node.TEXT_NODE) {
    return (node.textContent ?? '').replace(/\u00A0/g, ' ').trim().length > 0;
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return false;

  const element = node as Element;
  const tag = element.tagName.toUpperCase();
  if (IGNORED_TAGS.has(tag)) return false;
  if (!element.contains(table) && EXTERNAL_NON_EMPTY_TAGS.has(tag)) return true;

  for (const child of Array.from(element.childNodes)) {
    if (hasContentOutsideTable(child, table)) return true;
  }
  return false;
}

function collectTableRows(table: Element): TableRowEntry[] {
  const headGroups: Element[][] = [];
  const bodyGroups: Element[][] = [];
  const footGroups: Element[][] = [];
  let looseRows: Element[] = [];

  const flushLooseRows = () => {
    if (looseRows.length > 0) {
      bodyGroups.push(looseRows);
      looseRows = [];
    }
  };

  for (const child of Array.from(table.children)) {
    const tag = child.tagName.toUpperCase();
    if (tag === 'TR') {
      looseRows.push(child);
      continue;
    }
    flushLooseRows();
    if (tag === 'THEAD' || tag === 'TBODY' || tag === 'TFOOT') {
      const sectionRows = Array.from(child.children).filter(
        (el) => el.tagName.toUpperCase() === 'TR',
      );
      if (sectionRows.length === 0) continue;
      if (tag === 'THEAD') headGroups.push(sectionRows);
      else if (tag === 'TBODY') bodyGroups.push(sectionRows);
      else footGroups.push(sectionRows);
    }
  }
  flushLooseRows();

  const entries: TableRowEntry[] = [];
  for (const group of [...headGroups, ...bodyGroups, ...footGroups]) {
    const sectionEndIndex = entries.length + group.length;
    for (const row of group) {
      entries.push({ row, sectionEndIndex });
    }
  }
  return entries;
}

function parseSpanAttr(cell: Element, name: 'colspan' | 'rowspan'): number | null {
  const raw = cell.getAttribute(name);
  if (raw === null) return 1;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return 1;
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value)) return null;
  return value;
}

function formatMarkdownRow(cells: readonly string[]): string {
  return `| ${cells.join(' | ')} |`;
}

export function pastedTableToMarkdown(html: string, _plainText?: string): string | null {
  if (!html || !/<table\b/i.test(html)) return null;
  if (typeof DOMParser === 'undefined') return null;

  const doc = new DOMParser().parseFromString(html, 'text/html');
  const body = doc.body;
  if (!body) return null;

  const tables = body.querySelectorAll('table');
  if (tables.length !== 1) return null;

  const table = tables[0];
  const role = table.getAttribute('role')?.trim().toLowerCase();
  if (role === 'presentation' || role === 'none') return null;
  if (hasHiddenTableContent(doc, table)) return null;
  if (hasDisallowedTableDescendant(table)) return null;

  for (const caption of Array.from(table.querySelectorAll('caption'))) {
    if (normalizeCellWhitespace(caption.textContent ?? '').length > 0) return null;
  }

  if (hasContentOutsideTable(body, table)) return null;

  const rowEntries = collectTableRows(table);
  if (rowEntries.length === 0) return null;

  const grid: Array<Array<string | undefined>> = Array.from(
    { length: rowEntries.length },
    () => [],
  );
  let cellCount = 0;
  let occupiedCells = 0;

  for (let r = 0; r < rowEntries.length; r += 1) {
    const { row, sectionEndIndex } = rowEntries[r];
    const rowCells = Array.from(row.children).filter((el) => {
      const tag = el.tagName.toUpperCase();
      return tag === 'TD' || tag === 'TH';
    });

    let c = 0;
    for (const cell of rowCells) {
      while (grid[r][c] !== undefined) c += 1;

      const parsedColSpan = parseSpanAttr(cell, 'colspan');
      const parsedRowSpan = parseSpanAttr(cell, 'rowspan');
      if (parsedColSpan === null || parsedRowSpan === null) return null;

      const colSpan = parsedColSpan === 0 ? 1 : parsedColSpan;
      if (colSpan > MAX_COLSPAN) return null;

      const remainingInSection = Math.max(1, sectionEndIndex - r);
      const rowSpan =
        parsedRowSpan === 0 ? remainingInSection : Math.min(parsedRowSpan, remainingInSection);

      occupiedCells += colSpan * rowSpan;
      if (occupiedCells > MAX_GRID_CELLS) return null;

      const text = extractTableCellText(cell);
      cellCount += 1;

      for (let dr = 0; dr < rowSpan; dr += 1) {
        for (let dc = 0; dc < colSpan; dc += 1) {
          if (grid[r + dr][c + dc] === undefined) {
            grid[r + dr][c + dc] = dr === 0 && dc === 0 ? text : '';
          }
        }
      }

      c += colSpan;
    }
  }

  const colCount = grid.reduce((max, row) => Math.max(max, row.length), 0);
  if (cellCount < 2 || colCount < 2) return null;
  if (grid.length * colCount > MAX_GRID_CELLS) return null;

  let hasNonEmptyText = false;
  const normalizedRows = grid.map((row) => {
    const padded = new Array<string>(colCount);
    for (let col = 0; col < colCount; col += 1) {
      const value = row[col] ?? '';
      if (value.length > 0) hasNonEmptyText = true;
      padded[col] = value;
    }
    return padded;
  });

  if (!hasNonEmptyText) return null;

  const headerLine = formatMarkdownRow(normalizedRows[0]);
  const separatorLine = formatMarkdownRow(Array.from({ length: colCount }, () => '---'));
  const bodyLines = normalizedRows.slice(1).map(formatMarkdownRow);

  return [headerLine, separatorLine, ...bodyLines].join('\n');
}

function leafTextForSeparator(node: PMNode): string {
  return node.type.name === 'hardBreak' ? '\n' : '\uFFFC';
}

function textBeforePosition(doc: PMNode, pos: number): string {
  if (pos <= 0) return '';
  const parts: string[] = [];
  doc.forEach((block, blockOffset) => {
    if (blockOffset > pos) return;
    if (blockOffset === pos) {
      parts.push('');
      return;
    }
    const blockStart = blockOffset + 1;
    const blockEnd = blockOffset + block.nodeSize - 1;
    const sliceEnd = Math.min(pos, blockEnd);
    parts.push(
      block.textBetween(0, Math.max(0, sliceEnd - blockStart), '\n', leafTextForSeparator),
    );
  });
  return parts.join('\n');
}

function textAfterPosition(doc: PMNode, pos: number): string {
  if (pos >= doc.content.size) return '';
  const parts: string[] = [];
  doc.forEach((block, blockOffset) => {
    const blockEnd = blockOffset + block.nodeSize;
    if (blockEnd < pos) return;
    if (blockEnd === pos) {
      parts.push('');
      return;
    }
    const blockStart = blockOffset + 1;
    const innerEnd = blockEnd - 1;
    const sliceStart = Math.max(pos, blockStart);
    parts.push(
      block.textBetween(
        Math.max(0, sliceStart - blockStart),
        Math.max(0, innerEnd - blockStart),
        '\n',
        leafTextForSeparator,
      ),
    );
  });
  return parts.join('\n');
}

export function getPastedTableSeparators(state: EditorState): PastedTableSeparators {
  const before = textBeforePosition(state.doc, state.selection.from);
  const after = textAfterPosition(state.doc, state.selection.to);

  const currentLineHasOnlySpaces = /(?:^|\n)[ \t]+$/.test(before);
  let leadingNewlines = 0;
  if (before.trim().length === 0) {
    leadingNewlines = currentLineHasOnlySpaces ? 1 : 0;
  } else if (/\n[ \t]*\n$/.test(before)) {
    leadingNewlines = 0;
  } else if (/\n[ \t]*$/.test(before)) {
    leadingNewlines = 1;
  } else {
    leadingNewlines = 2;
  }

  let trailingNewlines = 0;
  if (after.trim().length > 0) {
    if (/^[ \t]*\n[ \t]*\n/.test(after)) trailingNewlines = 0;
    else if (/^[ \t]*\n/.test(after)) trailingNewlines = 1;
    else trailingNewlines = 2;
  }

  return { leadingNewlines, trailingNewlines };
}

function pushHardBreaks(nodes: PMNode[], schema: Schema, count: number): void {
  const hardBreak = schema.nodes.hardBreak;
  if (!hardBreak) return;
  for (let i = 0; i < count; i += 1) {
    nodes.push(hardBreak.create());
  }
}

export function dispatchPastedTablePaste(
  view: EditorView,
  markdownTable: string,
  formatChipLabel: (lines: number) => string,
): void {
  const { state } = view;
  const { schema } = state;
  const { leadingNewlines, trailingNewlines } = getPastedTableSeparators(state);
  const nodes: PMNode[] = [];

  pushHardBreaks(nodes, schema, leadingNewlines);

  if (isLongPasteText(markdownTable) && schema.nodes.pastedTextChip) {
    const display = formatChipLabel(countPasteLines(markdownTable));
    nodes.push(schema.nodes.pastedTextChip.create({ text: markdownTable, display }));
  } else {
    markdownTable.split('\n').forEach((line, index) => {
      if (index > 0 && schema.nodes.hardBreak) {
        nodes.push(schema.nodes.hardBreak.create());
      }
      if (line) {
        nodes.push(schema.text(line));
      }
    });
  }

  pushHardBreaks(nodes, schema, trailingNewlines);

  const tr = state.tr
    .replaceSelection(new Slice(Fragment.from(nodes), 0, 0))
    .setMeta('uiEvent', 'paste')
    .scrollIntoView();
  view.dispatch(closeHistory(tr));
}
