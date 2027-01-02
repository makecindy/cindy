import type { MobileMarkdownInline, MobileMarkdownTableRow } from '@/session/messageMarkdown';

export interface MobileMarkdownTableColumnWidthInput {
  header: readonly MobileMarkdownInline[][];
  rows: readonly MobileMarkdownTableRow[];
  availableWidth?: number;
  minWidth: number;
  maxWidth?: number;
  linkText?: (link: Extract<MobileMarkdownInline, { type: 'link' }>) => string;
}

const DEFAULT_MAX_COLUMN_WIDTH = 220;
const CELL_HORIZONTAL_PADDING = 20;
const TEXT_UNIT_WIDTH = 7.4;
const DEFAULT_IMAGE_INLINE_WIDTH = 150;

export function buildMobileMarkdownTableColumnWidths({
  header,
  rows,
  availableWidth,
  minWidth,
  maxWidth = DEFAULT_MAX_COLUMN_WIDTH,
  linkText,
}: MobileMarkdownTableColumnWidthInput): number[] {
  const columnCount = Math.max(
    header.length,
    ...rows.map((row) => row.cells.length),
  );
  if (columnCount <= 0) return [];
  const normalizedMaxWidth = Math.max(minWidth, maxWidth);
  const widths = Array.from({ length: columnCount }, (_, columnIndex) => {
    const contentWidth = Math.max(
      estimateInlineWidth(header[columnIndex] ?? [], linkText),
      ...rows.map((row) => estimateInlineWidth(row.cells[columnIndex] ?? [], linkText)),
    );
    return clampWidth(
      Math.ceil(contentWidth + CELL_HORIZONTAL_PADDING),
      minWidth,
      normalizedMaxWidth,
    );
  });
  return expandColumnWidthsToAvailableSpace(widths, availableWidth);
}

export function expandColumnWidthsToAvailableSpace(
  widths: readonly number[],
  availableWidth: number | undefined,
): number[] {
  if (availableWidth === undefined || !Number.isFinite(availableWidth) || availableWidth <= 0) {
    return [...widths];
  }
  const remaining = Math.max(0, Math.floor(availableWidth) - sum(widths));
  if (remaining <= 0) return [...widths];
  const share = Math.floor(remaining / widths.length);
  const remainder = remaining % widths.length;
  return widths.map((width, index) => width + share + (index < remainder ? 1 : 0));
}

function estimateInlineWidth(inlines: readonly MobileMarkdownInline[], linkText: MobileMarkdownTableColumnWidthInput['linkText']): number {
  let widest = 0;
  let current = 0;
  for (const inline of inlines) {
    if (inline.type === 'break') {
      widest = Math.max(widest, current);
      current = 0;
      continue;
    }
    if (inline.type === 'image') {
      current += inline.width ?? DEFAULT_IMAGE_INLINE_WIDTH;
      widest = Math.max(widest, current);
      continue;
    }
    const text = inline.type === 'link' && linkText ? linkText(inline) : inline.text;
    const lines = text.split('\n');
    for (let index = 0; index < lines.length; index += 1) {
      if (index > 0) {
        widest = Math.max(widest, current);
        current = 0;
      }
      current += estimateTextWidth(lines[index]!);
      widest = Math.max(widest, current);
    }
  }
  return widest;
}

function estimateTextWidth(text: string): number {
  let units = 0;
  for (const char of Array.from(text)) {
    if (/\s/.test(char)) {
      units += 0.5;
    } else if (isWideGlyph(char)) {
      units += 1.9;
    } else {
      units += 1;
    }
  }
  return units * TEXT_UNIT_WIDTH;
}

function isWideGlyph(char: string): boolean {
  return /[\u1100-\u11ff\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/u.test(char);
}

function clampWidth(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}
