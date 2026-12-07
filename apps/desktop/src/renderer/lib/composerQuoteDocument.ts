import type { JSONContent } from '@tiptap/core';
import type { AgentInputReference } from '../../shared/agentInputQueue';
import { parseChatQuoteSegments, type ChatQuote, type ChatQuoteSegment } from '@/lib/chatQuotes';
import { LONG_PASTE_MAX_CHARS } from '@/components/new-chat/longPasteText';
import type { PastedTextRange, SlashCommandRange } from '@/lib/imageRef';
import { normalizeComposerDocumentJSON } from './composerListDocument';

export const COMPOSER_QUOTE_NODE_TYPE = 'composerQuote';

export interface ComposerQuoteAttrs {
  text: string;
  sourcePath: string | null;
  startLine: number | null;
  endLine: number | null;
}

export interface ComposerSerializedBlock {
  kind: 'text' | 'quote';
  text: string;
  agentReferences?: AgentInputReference[];
  pastedTextRanges?: PastedTextRange[];
  slashCommandRanges?: SlashCommandRange[];
}

export interface ComposerHistoryEntry {
  content: string;
  quotesEncoded?: boolean;
}

function trimRangeToText(
  range: { start: number; end: number },
  leadingTrim: number,
  textLength: number,
): { start: number; end: number } | null {
  const start = Math.max(0, range.start - leadingTrim);
  const end = Math.min(textLength, range.end - leadingTrim);
  return start < end ? { start, end } : null;
}

export function composerQuoteAttrsToChatQuote(attrs: ComposerQuoteAttrs): ChatQuote {
  return {
    text: attrs.text,
    ...(attrs.sourcePath ? { sourcePath: attrs.sourcePath } : {}),
    ...(typeof attrs.startLine === 'number' ? { startLine: attrs.startLine } : {}),
    ...(typeof attrs.endLine === 'number' ? { endLine: attrs.endLine } : {}),
  };
}

function quoteNode(quote: ChatQuote): JSONContent {
  return {
    type: COMPOSER_QUOTE_NODE_TYPE,
    attrs: {
      text: quote.text,
      sourcePath: quote.sourcePath ?? null,
      startLine: quote.startLine ?? null,
      endLine: quote.endLine ?? null,
    },
  };
}

function paragraph(content: JSONContent[] = []): JSONContent {
  return content.length > 0 ? { type: 'paragraph', content } : { type: 'paragraph' };
}

function isPureLineBreakText(text: string): boolean {
  if (!text) return false;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== '\n') return false;
  }
  return true;
}

const LIST_ROW_MARKER_RE = /^(?:[-+*•][ \t]+|[1-9]\d{0,8}[.)][ \t]+|[1-9]\d{0,8}、[ \t]*)/;

function normalizeTopLevelQuoteNodes(document: JSONContent | null | undefined): JSONContent[] {
  const source =
    document?.type === 'doc' && Array.isArray(document.content) ? document.content : [];
  const normalized: JSONContent[] = [];
  let pendingQuotes: JSONContent[] = [];

  const flushPendingQuotes = () => {
    if (pendingQuotes.length === 0) return;
    normalized.push(paragraph(pendingQuotes));
    pendingQuotes = [];
  };

  for (const node of source) {
    if (node.type === COMPOSER_QUOTE_NODE_TYPE) {
      pendingQuotes.push(node);
      continue;
    }
    if (node.type === 'paragraph' && pendingQuotes.length > 0) {
      normalized.push(paragraph([...pendingQuotes, ...(node.content ?? [])]));
      pendingQuotes = [];
      continue;
    }
    flushPendingQuotes();
    normalized.push(node);
  }
  flushPendingQuotes();
  return normalized;
}

export function appendQuoteToComposerDocument(
  document: JSONContent | null | undefined,
  quote: ChatQuote,
): JSONContent {
  const content = normalizeTopLevelQuoteNodes(document);
  const last = content.at(-1);
  if (last?.type === 'paragraph') {
    content[content.length - 1] = paragraph([...(last.content ?? []), quoteNode(quote)]);
  } else {
    content.push(paragraph([quoteNode(quote)]));
  }
  return { type: 'doc', content };
}

export function prependLegacyQuotesToComposerDocument(
  document: JSONContent | null | undefined,
  quotes: readonly ChatQuote[],
): JSONContent | null {
  const body = normalizeTopLevelQuoteNodes(document);
  if (quotes.length === 0) {
    if (!document) return null;
    return { type: 'doc', content: body.length > 0 ? body : [paragraph()] };
  }
  const leadingQuotes = quotes.map(quoteNode);
  if (body[0]?.type === 'paragraph') {
    body[0] = paragraph([...leadingQuotes, ...(body[0].content ?? [])]);
  } else {
    body.unshift(paragraph(leadingQuotes));
  }
  return { type: 'doc', content: body };
}

export function quoteSegmentsToComposerDocument(
  segments: readonly ChatQuoteSegment[],
): JSONContent | null {
  const content: JSONContent[] = [];
  let inlineContent: JSONContent[] = [];
  let hasContent = false;
  let quoteJustEnded = false;

  const finishParagraph = () => {
    content.push(paragraph(inlineContent));
    inlineContent = [];
  };

  for (const segment of segments) {
    if (segment.kind === 'quote') {
      inlineContent.push(quoteNode(segment.quote));
      hasContent = true;
      quoteJustEnded = true;
      continue;
    }
    if (!segment.text) continue;
    hasContent = true;
    if (isPureLineBreakText(segment.text)) {
      inlineContent.push(
        ...Array.from({ length: segment.text.length }, () => ({ type: 'hardBreak' })),
      );
      continue;
    }
    const lines = segment.text.split('\n');
    lines.forEach((line, index) => {
      if (quoteJustEnded && line && LIST_ROW_MARKER_RE.test(line) && inlineContent.length > 0) {
        finishParagraph();
      }
      if (line) inlineContent.push({ type: 'text', text: line });
      if (index < lines.length - 1) finishParagraph();
      if (line) quoteJustEnded = false;
    });
  }
  if (!hasContent) return null;
  finishParagraph();
  return { type: 'doc', content };
}

export function composerHistoryEntryToDocument(entry: ComposerHistoryEntry): JSONContent {
  if (entry.quotesEncoded === true) {
    const quotedDocument = quoteSegmentsToComposerDocument(parseChatQuoteSegments(entry.content));
    if (quotedDocument) return normalizeComposerDocumentJSON(quotedDocument);
  }
  return normalizeComposerDocumentJSON({
    type: 'doc',
    content: [paragraph(entry.content ? [{ type: 'text', text: entry.content }] : [])],
  });
}

export function serializeComposerContentBlocks(blocks: readonly ComposerSerializedBlock[]): string {
  return serializeComposerContentBlocksWithRanges(blocks).text;
}

export function serializeComposerContentBlocksWithRanges(
  blocks: readonly ComposerSerializedBlock[],
  options: { preserveTrailingWhitespace?: boolean } = {},
): {
  text: string;
  agentReferences: AgentInputReference[];
  pastedTextRanges: PastedTextRange[];
  slashCommandRanges: SlashCommandRange[];
} {
  let serialized = '';
  const agentReferences: AgentInputReference[] = [];
  const pastedTextRanges: PastedTextRange[] = [];
  const slashCommandRanges: SlashCommandRange[] = [];
  let previousKind: ComposerSerializedBlock['kind'] | null = null;
  let suppressNextSeparator = false;

  blocks.forEach((block, index) => {
    const previous = blocks[index - 1];
    const next = blocks[index + 1];
    const pureLineBreakIsland =
      block.kind === 'text' &&
      isPureLineBreakText(block.text) &&
      previous?.kind === 'quote' &&
      next?.kind === 'quote';
    if (pureLineBreakIsland) {
      serialized += `\n\n${block.text}`;
      suppressNextSeparator = true;
      previousKind = block.kind;
      return;
    }

    const separator =
      previousKind === null || suppressNextSeparator
        ? ''
        : previousKind === 'quote' || block.kind === 'quote'
          ? '\n\n'
          : '\n';
    serialized += separator;
    const blockStart = serialized.length;
    serialized += block.text;
    for (const reference of block.agentReferences ?? []) {
      agentReferences.push({
        ...reference,
        start: blockStart + reference.start,
        end: blockStart + reference.end,
      });
    }
    for (const range of block.pastedTextRanges ?? []) {
      pastedTextRanges.push({
        start: blockStart + range.start,
        end: blockStart + range.end,
        display: range.display,
      });
    }
    for (const range of block.slashCommandRanges ?? []) {
      slashCommandRanges.push({
        start: blockStart + range.start,
        end: blockStart + range.end,
      });
    }
    suppressNextSeparator = false;
    previousKind = block.kind;
  });

  let leadingTrim = serialized.length - serialized.trimStart().length;
  let end = options.preserveTrailingWhitespace
    ? serialized.length
    : serialized.trimEnd().length;
  // Oversized pastes use the chip as a container for the original payload.
  // Trim whitespace outside those ranges as usual.
  for (const range of pastedTextRanges) {
    if (range.end - range.start <= LONG_PASTE_MAX_CHARS) continue;
    leadingTrim = Math.min(leadingTrim, range.start);
    end = Math.max(end, range.end);
  }
  const text = serialized.slice(leadingTrim, end);
  return {
    text,
    agentReferences: agentReferences
      .map((reference) => {
        const trimmed = trimRangeToText(reference, leadingTrim, text.length);
        return trimmed ? { ...reference, ...trimmed } : null;
      })
      .filter((reference): reference is AgentInputReference => reference !== null),
    pastedTextRanges: pastedTextRanges
      .map((range) => {
        const trimmed = trimRangeToText(range, leadingTrim, text.length);
        return trimmed ? { ...range, ...trimmed } : null;
      })
      .filter((range): range is PastedTextRange => range !== null),
    slashCommandRanges: slashCommandRanges
      .map((range) => trimRangeToText(range, leadingTrim, text.length))
      .filter((range): range is SlashCommandRange => range !== null),
  };
}
