import {
  AlignmentType,
  BorderStyle,
  Document,
  HeadingLevel,
  LevelFormat,
  PageBreak,
  Paragraph,
  ShadingType,
  Table,
  TableRow,
  TextRun,
  ExternalHyperlink,
  type IParagraphOptions,
  type ParagraphChild,
} from 'docx';
import { decodeHTMLStrict } from 'entities';
import { marked, type Token, type Tokens } from 'marked';

import {
  docxBodyFooter,
  docxBodySectionProperties,
  docxCoverSection,
  docxDocumentStyles,
  styledDocxBodyCell,
  styledDocxHeaderCell,
  styledDocxTable,
  columnPercents,
} from './docxStyles.js';
import {
  DEFAULT_DOCS_THEME,
  resolveDocsTheme,
  type DocsTheme,
  type DocsThemeName,
} from './themes.js';

const ORDERED_REF_PREFIX = 'cindy-docs-ordered';
const MONO_FONT = 'Courier New';

const HEADING_BY_DEPTH = [
  HeadingLevel.HEADING_1,
  HeadingLevel.HEADING_2,
  HeadingLevel.HEADING_3,
  HeadingLevel.HEADING_4,
  HeadingLevel.HEADING_5,
  HeadingLevel.HEADING_6,
] as const;

const PAGE_BREAK_RE = /^<!--\s*pagebreak\s*-->$/i;
const LINE_BREAK_RE = /^<br\s*\/?>$/i;
const LEADING_LINE_BREAK_RE = /^<br\s*\/?>[ \t]*(?:\r?\n|$)/i;

interface InlineStyle {
  bold?: boolean;
  italics?: boolean;
  strike?: boolean;
  color?: string;
}

function decodeTextReferences(text: string): string {
  const pattern = /&(?:#[0-9]{1,7}|#[xX][\da-fA-F]{1,6}|[a-zA-Z][a-zA-Z0-9]+);/g;
  return text.replace(pattern, (reference) => {
    const decoded = decodeHTMLStrict(reference);
    const code = decoded.charCodeAt(0);
    const invalidControl = code < 32 && code !== 9 && code !== 10 && code !== 13;
    if (invalidControl || code === 0xfffe || code === 0xffff) {
      return reference;
    }
    return decoded;
  });
}

function inlineRuns(
  tokens: Token[] | undefined,
  theme: DocsTheme,
  style: InlineStyle = {},
): ParagraphChild[] {
  if (!tokens || tokens.length === 0) return [];
  const out: ParagraphChild[] = [];
  for (const token of tokens) {
    switch (token.type) {
      case 'strong':
        out.push(
          ...inlineRuns((token as Tokens.Strong).tokens, theme, {
            ...style,
            bold: true,
          }),
        );
        break;
      case 'em':
        out.push(
          ...inlineRuns((token as Tokens.Em).tokens, theme, {
            ...style,
            italics: true,
          }),
        );
        break;
      case 'del':
        out.push(
          ...inlineRuns((token as Tokens.Del).tokens, theme, {
            ...style,
            strike: true,
          }),
        );
        break;
      case 'codespan':
        out.push(
          new TextRun({
            text: (token as Tokens.Codespan).text,
            font: MONO_FONT,
            shading: { type: ShadingType.CLEAR, fill: theme.surface },
            ...style,
          }),
        );
        break;
      case 'link': {
        const link = token as Tokens.Link;
        const children = inlineRuns(link.tokens, theme, style);
        out.push(
          new ExternalHyperlink({
            link: link.href,
            children:
              children.length > 0
                ? children
                : [new TextRun({ text: link.text ?? link.href, ...style })],
          }),
        );
        break;
      }
      case 'br':
        out.push(new TextRun({ text: '', break: 1 }));
        break;
      case 'image': {
        const image = token as Tokens.Image;
        const label = image.text && image.text.length > 0 ? image.text : image.href;
        out.push(new TextRun({ text: `[图片: ${label}]`, italics: true, ...style }));
        break;
      }
      case 'html': {
        const raw = (token as Tokens.HTML | Tokens.Tag).raw;
        out.push(
          LINE_BREAK_RE.test(raw)
            ? new TextRun({ text: '', break: 1 })
            : new TextRun({ text: raw, ...style }),
        );
        break;
      }
      default: {
        const nested = (token as { tokens?: Token[] }).tokens;
        if (nested && nested.length > 0) {
          out.push(...inlineRuns(nested, theme, style));
          break;
        }
        const text =
          (token as { text?: string; raw?: string }).text ?? (token as { raw?: string }).raw ?? '';
        const plain = token.type === 'text' && (token as Tokens.Text).escaped === false;
        if (text.length > 0) {
          out.push(new TextRun({ text: plain ? decodeTextReferences(text) : text, ...style }));
        }
        break;
      }
    }
  }
  return out;
}

interface BlockContext {
  theme: DocsTheme;
  nextOrderedListId: number;
  orderedLists: Array<{ reference: string; level: number; start: number }>;
}

function quoteParagraphStyle(theme: DocsTheme) {
  return {
    indent: { left: 360 },
    border: {
      left: {
        style: BorderStyle.SINGLE,
        size: 12,
        space: 8,
        color: theme.muted,
      },
    },
  } as const;
}

function listParagraphs(
  list: Tokens.List,
  depth: number,
  ctx: BlockContext,
): Array<Paragraph | Table> {
  const out: Array<Paragraph | Table> = [];
  const level = Math.min(depth, 3);
  const orderedReference = list.ordered
    ? `${ORDERED_REF_PREFIX}-${ctx.nextOrderedListId++}`
    : undefined;
  if (orderedReference) {
    const start =
      Number.isInteger(list.start) && (list.start as number) >= 0 ? (list.start as number) : 1;
    ctx.orderedLists.push({ reference: orderedReference, level, start });
  }
  for (const item of list.items) {
    const numbering: IParagraphOptions['numbering'] = orderedReference
      ? { reference: orderedReference, level, instance: 0 }
      : undefined;
    const marker = numbering ? { numbering } : { bullet: { level } };
    let markerWritten = false;
    const writeMarker = (children: ParagraphChild[]): void => {
      out.push(
        new Paragraph({
          children: item.task
            ? [new TextRun({ text: item.checked ? '☑ ' : '☐ ' }), ...children]
            : children,
          ...marker,
          spacing: { after: 60 },
        }),
      );
      markerWritten = true;
    };

    for (const child of item.tokens ?? []) {
      if (child.type === 'space') continue;
      if (child.type === 'list') {
        if (!markerWritten) writeMarker([]);
        out.push(...listParagraphs(child as Tokens.List, depth + 1, ctx));
        continue;
      }
      if (!markerWritten && (child.type === 'paragraph' || child.type === 'text')) {
        const paragraph = child as Tokens.Paragraph;
        const children = inlineRuns(paragraph.tokens, ctx.theme);
        writeMarker(
          children.length > 0
            ? children
            : [new TextRun({ text: (child as { text?: string }).text ?? '' })],
        );
        continue;
      }
      if (!markerWritten) writeMarker([]);
      out.push(...blocksFromTokens([child], ctx));
    }
    if (!markerWritten) writeMarker([]);
  }
  return out;
}

function codeParagraphs(code: Tokens.Code, theme: DocsTheme): Paragraph[] {
  const lines = code.text.split('\n');
  return lines.map(
    (line, index) =>
      new Paragraph({
        children: [
          new TextRun({
            text: line.length > 0 ? line : ' ',
            font: MONO_FONT,
            size: 20,
          }),
        ],
        shading: { type: ShadingType.CLEAR, fill: theme.surface },
        spacing: {
          before: index === 0 ? 120 : 0,
          after: index === lines.length - 1 ? 120 : 0,
        },
      }),
  );
}

function alignmentFor(
  align: 'center' | 'left' | 'right' | null,
): (typeof AlignmentType)[keyof typeof AlignmentType] | undefined {
  if (align === 'center') return AlignmentType.CENTER;
  if (align === 'right') return AlignmentType.RIGHT;
  if (align === 'left') return AlignmentType.LEFT;
  return undefined;
}

function cellDisplayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    const wide =
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe30 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6);
    width += wide ? 2 : 1;
  }
  return width;
}

function tableBlock(table: Tokens.Table, theme: DocsTheme): Table {
  const headerRow = new TableRow({
    tableHeader: true,
    children: table.header.map((cell, col) =>
      styledDocxHeaderCell(
        theme,
        inlineRuns(cell.tokens, theme, { bold: true, color: theme.accentOn }),
        alignmentFor(table.align?.[col] ?? null),
      ),
    ),
  });
  const bodyRows = table.rows.map(
    (row, rowIndex) =>
      new TableRow({
        children: row.map((cell, col) =>
          styledDocxBodyCell(
            theme,
            rowIndex % 2 === 1,
            inlineRuns(cell.tokens, theme),
            alignmentFor(table.align?.[col] ?? null),
          ),
        ),
      }),
  );
  const columnTextWidths = table.header.map((cell, col) => {
    const widths = [cellDisplayWidth(cell.text)];
    for (const row of table.rows) widths.push(cellDisplayWidth(row[col]?.text ?? ''));
    return Math.max(...widths);
  });
  return styledDocxTable(theme, [headerRow, ...bodyRows], columnPercents(columnTextWidths));
}

function blocksFromTokens(
  tokens: Token[],
  ctx: BlockContext,
  inQuote = false,
): Array<Paragraph | Table> {
  const quoteStyle = inQuote ? quoteParagraphStyle(ctx.theme) : {};
  const out: Array<Paragraph | Table> = [];
  for (const token of tokens) {
    switch (token.type) {
      case 'heading': {
        const heading = token as Tokens.Heading;
        const level = HEADING_BY_DEPTH[Math.min(Math.max(heading.depth, 1), 6) - 1]!;
        out.push(
          new Paragraph({
            heading: level,
            children: inlineRuns(heading.tokens, ctx.theme),
            spacing: { before: 240, after: 120 },
            ...quoteStyle,
          }),
        );
        break;
      }
      case 'paragraph':
      case 'text': {
        const paragraph = token as Tokens.Paragraph;
        const children = inlineRuns(paragraph.tokens, ctx.theme);
        out.push(
          new Paragraph({
            children:
              children.length > 0
                ? children
                : [
                    new TextRun({
                      text: (token as { text?: string }).text ?? '',
                    }),
                  ],
            spacing: { after: 120 },
            ...quoteStyle,
          }),
        );
        break;
      }
      case 'list': {
        out.push(...listParagraphs(token as Tokens.List, 0, ctx));
        break;
      }
      case 'code':
        out.push(...codeParagraphs(token as Tokens.Code, ctx.theme));
        break;
      case 'table':
        out.push(tableBlock(token as Tokens.Table, ctx.theme));
        out.push(new Paragraph({ children: [], spacing: { after: 120 } }));
        break;
      case 'blockquote':
        out.push(...blocksFromTokens((token as Tokens.Blockquote).tokens ?? [], ctx, true));
        break;
      case 'hr':
        out.push(
          new Paragraph({
            children: [],
            border: {
              bottom: {
                style: BorderStyle.SINGLE,
                size: 6,
                space: 1,
                color: ctx.theme.line,
              },
            },
            spacing: { before: 120, after: 120 },
          }),
        );
        break;
      case 'html': {
        let raw = ((token as Tokens.HTML).raw ?? '').trim();
        let strippedLineBreak = false;
        while (LEADING_LINE_BREAK_RE.test(raw)) {
          out.push(new Paragraph({ children: [], ...quoteStyle }));
          raw = raw.replace(LEADING_LINE_BREAK_RE, '').trimStart();
          strippedLineBreak = true;
        }
        if (raw.length === 0) {
          break;
        }
        if (PAGE_BREAK_RE.test(raw)) {
          out.push(new Paragraph({ children: [new PageBreak()] }));
        } else if (strippedLineBreak) {
          out.push(...blocksFromTokens(marked.lexer(raw), ctx, inQuote));
        } else {
          out.push(new Paragraph({ children: [new TextRun({ text: raw })] }));
        }
        break;
      }
      case 'space':
        break;
      default: {
        const text = (token as { text?: string }).text ?? '';
        if (text.trim().length > 0) {
          out.push(new Paragraph({ children: [new TextRun({ text })], ...quoteStyle }));
        }
        break;
      }
    }
  }
  return out;
}

export interface MarkdownToDocxOptions {
  title?: string;
  subtitle?: string;
  cover?: boolean;
  theme?: DocsThemeName;
}

export function buildMarkdownDocument(
  markdown: string,
  options: MarkdownToDocxOptions,
): Document {
  const theme = resolveDocsTheme(options.theme ?? DEFAULT_DOCS_THEME);
  const title = options.title?.trim() ?? '';
  const useCover = Boolean(title) && (options.cover ?? true);
  const tokens = marked.lexer(markdown ?? '');
  const ctx: BlockContext = { theme, nextOrderedListId: 0, orderedLists: [] };
  const body = blocksFromTokens(tokens, ctx);

  const children: Array<Paragraph | Table> = [];
  if (title.length > 0 && !useCover) {
    children.push(
      new Paragraph({
        heading: HeadingLevel.TITLE,
        children: [new TextRun({ text: title, color: theme.title })],
        spacing: { after: 240 },
      }),
    );
  }
  children.push(...body);
  if (children.length === 0) {
    children.push(new Paragraph({ children: [] }));
  }

  const bodySection = {
    properties: docxBodySectionProperties(),
    footers: { default: docxBodyFooter(theme) },
    children,
  };

  return new Document({
    ...(title.length > 0 ? { title } : {}),
    background: { color: theme.background },
    styles: docxDocumentStyles(theme),
    numbering: {
      config: ctx.orderedLists.map(({ reference, level: startLevel, start }) => ({
        reference,
        levels: [0, 1, 2, 3].map((level) => ({
          level,
          format: LevelFormat.DECIMAL,
          text: `%${level + 1}.`,
          alignment: AlignmentType.START,
          ...(level === startLevel ? { start } : {}),
          style: {
            paragraph: { indent: { left: 720 * (level + 1), hanging: 360 } },
          },
        })),
      })),
    },
    sections: useCover
      ? [
          docxCoverSection(theme, {
            title,
            ...(options.subtitle ? { subtitle: options.subtitle } : {}),
          }),
          bodySection,
        ]
      : [bodySection],
  });
}
