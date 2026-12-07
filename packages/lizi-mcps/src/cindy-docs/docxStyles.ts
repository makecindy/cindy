import {
  AlignmentType,
  BorderStyle,
  Footer,
  HeadingLevel,
  PageNumber,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  ShadingType,
  TextRun,
  VerticalAlign,
  WidthType,
  type IBaseParagraphStyleOptions,
  type ISectionOptions,
  type IStylesOptions,
  type ITableBordersOptions,
  type ParagraphChild,
} from 'docx';

import { formatDocsDate, type DocsTheme } from './themes.js';

const PAGE_TWIPS = { top: 1134, right: 1134, bottom: 1134, left: 1134 } as const;
const COVER_PAGE_TWIPS = { top: 1440, right: 1440, bottom: 1440, left: 1440 } as const;
const COVER_TITLE_DROP_TWIPS = 3300;

function thinBorder(theme: DocsTheme): ITableBordersOptions {
  const edge = { style: BorderStyle.SINGLE, size: 4, color: theme.line, space: 0 };
  return {
    top: edge,
    bottom: edge,
    left: edge,
    right: edge,
    insideHorizontal: edge,
    insideVertical: edge,
  };
}

function headingStyle(
  size: number,
  color: string,
  before: number,
  after: number,
  outlineLevel: number,
): IBaseParagraphStyleOptions {
  return {
    paragraph: { spacing: { before, after }, outlineLevel },
    run: { size, bold: true, color, font: 'Calibri' },
  };
}

export function docxDocumentStyles(theme: DocsTheme): IStylesOptions {
  return {
    default: {
      document: {
        run: { font: 'Calibri', size: 22, color: theme.body },
        paragraph: { spacing: { after: 160, line: 276 } },
      },
      title: {
        run: { size: 56, bold: true, color: theme.title, font: 'Calibri' },
        paragraph: { spacing: { after: 240 } },
      },
      heading1: headingStyle(32, theme.title, 360, 160, 0),
      heading2: headingStyle(26, theme.accent, 280, 120, 1),
      heading3: headingStyle(24, theme.title, 240, 100, 2),
      heading4: headingStyle(22, theme.body, 200, 80, 3),
      heading5: headingStyle(22, theme.muted, 180, 80, 4),
      heading6: headingStyle(20, theme.muted, 160, 80, 5),
    },
  };
}

export function docxCoverSection(
  theme: DocsTheme,
  options: { title: string; subtitle?: string; date?: string },
): ISectionOptions {
  const date = options.date ?? formatDocsDate();
  const subtitle = options.subtitle?.trim() ?? '';
  return {
    properties: {
      page: { margin: COVER_PAGE_TWIPS },
    },
    footers: {
      default: new Footer({
        children: [
          new Paragraph({
            children: [new TextRun({ text: date, color: theme.muted, size: 18 })],
          }),
        ],
      }),
    },
    children: [
      new Paragraph({
        shading: { type: ShadingType.SOLID, fill: theme.accent, color: theme.accent },
        spacing: { after: 0, line: 240 },
        children: [new TextRun({ text: ' ', size: 16, color: theme.accent })],
      }),
      new Paragraph({
        spacing: { before: COVER_TITLE_DROP_TWIPS, after: 0 },
        children: [],
      }),
      new Paragraph({
        border: {
          bottom: { style: BorderStyle.SINGLE, size: 16, space: 8, color: theme.accent },
        },
        spacing: { after: 280 },
        children: [
          new TextRun({
            text: subtitle.length > 0 ? subtitle : ' ',
            color: theme.muted,
            size: 20,
          }),
        ],
      }),
      new Paragraph({
        heading: HeadingLevel.TITLE,
        children: [new TextRun({ text: options.title, color: theme.title })],
        spacing: { before: 200, after: 200 },
      }),
    ],
  };
}

export function docxBodySectionProperties(): ISectionOptions['properties'] {
  return {
    page: { margin: PAGE_TWIPS },
  };
}

export function docxBodyFooter(theme: DocsTheme): Footer {
  return new Footer({
    children: [
      new Paragraph({
        alignment: AlignmentType.RIGHT,
        children: [
          new TextRun({
            children: [PageNumber.CURRENT],
            color: theme.muted,
            size: 16,
          }),
        ],
      }),
    ],
  });
}

const MIN_COL_PCT = 8;
const MAX_COL_PCT = 40;

export function columnPercents(columnTextWidths: readonly number[]): number[] {
  const n = columnTextWidths.length;
  if (n === 0) return [];
  const floor = Math.min(MIN_COL_PCT, 100 / n);
  const ceil = Math.max(MAX_COL_PCT, 100 / n);
  const safe = columnTextWidths.map((w) => Math.max(1, w));
  const total = safe.reduce((a, b) => a + b, 0);
  const raw = safe.map((w) => Math.min(ceil, Math.max(floor, (w / total) * 100)));
  const sum = raw.reduce((a, b) => a + b, 0);
  return raw.map((v) => Math.round((v / sum) * 1000) / 10);
}

export function styledDocxTable(
  theme: DocsTheme,
  rows: TableRow[],
  columnPercentages?: readonly number[],
): Table {
  return new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    borders: thinBorder(theme),
    ...(columnPercentages && columnPercentages.length > 0
      ?
        { columnWidths: columnPercentages.map((pct) => Math.round((pct / 100) * 9638)) }
      : {}),
    rows,
  });
}

export function styledDocxHeaderCell(
  theme: DocsTheme,
  children: ParagraphChild[],
  alignment?: (typeof AlignmentType)[keyof typeof AlignmentType],
): TableCell {
  return new TableCell({
    shading: { type: ShadingType.CLEAR, fill: theme.accent },
    verticalAlign: VerticalAlign.CENTER,
    margins: { top: 60, bottom: 60, left: 80, right: 80 },
    children: [
      new Paragraph({
        children,
        ...(alignment ? { alignment } : {}),
      }),
    ],
  });
}

export function styledDocxBodyCell(
  theme: DocsTheme,
  zebra: boolean,
  children: ParagraphChild[],
  alignment?: (typeof AlignmentType)[keyof typeof AlignmentType],
): TableCell {
  return new TableCell({
    shading: { type: ShadingType.CLEAR, fill: zebra ? theme.zebra : theme.background },
    verticalAlign: VerticalAlign.CENTER,
    margins: { top: 50, bottom: 50, left: 80, right: 80 },
    children: [
      new Paragraph({
        children,
        ...(alignment ? { alignment } : {}),
      }),
    ],
  });
}
