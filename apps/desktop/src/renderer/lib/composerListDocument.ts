import type { JSONContent } from '@tiptap/core';

type ListKind = 'bullet' | 'ordered';
type OrderedMarker = '.' | ')';

interface ListMarker {
  kind: ListKind;
  prefixLength: number;
  marker: string;
  separator: string;
  start?: number;
}

interface ComposerLine {
  content: JSONContent[];
  text: string;
}

const BULLET_RE = /^([-+*•])([ \t]+)/;
const ORDERED_RE = /^([1-9]\d{0,8})([.)])([ \t]+)/;

function inlineNodeText(node: JSONContent): string {
  if (node.type === 'text') return node.text ?? '';
  return '\uFFFC';
}

function pushLine(lines: ComposerLine[], content: JSONContent[]): void {
  lines.push({
    content,
    text: content.map(inlineNodeText).join(''),
  });
}

function splitParagraphLines(paragraph: JSONContent): ComposerLine[] {
  const lines: ComposerLine[] = [];
  let current: JSONContent[] = [];

  const appendText = (text: string, node: JSONContent) => {
    const parts = text.split('\n');
    parts.forEach((part, index) => {
      if (part) current.push({ ...node, text: part });
      if (index < parts.length - 1) {
        pushLine(lines, current);
        current = [];
      }
    });
  };

  for (const node of paragraph.content ?? []) {
    if (node.type === 'hardBreak') {
      pushLine(lines, current);
      current = [];
      continue;
    }
    if (node.type === 'text' && (node.text ?? '').includes('\n')) {
      appendText(node.text ?? '', node);
      continue;
    }
    current.push(node);
  }
  pushLine(lines, current);
  return lines;
}

function parseListMarker(text: string): ListMarker | null {
  if (/^[ \t]/.test(text)) return null;

  const bullet = text.match(BULLET_RE);
  if (bullet) {
    return {
      kind: 'bullet',
      prefixLength: bullet[0].length,
      marker: bullet[1],
      separator: bullet[2],
    };
  }

  const ordered = text.match(ORDERED_RE);
  if (ordered) {
    return {
      kind: 'ordered',
      prefixLength: ordered[0].length,
      marker: ordered[2] as OrderedMarker,
      separator: ordered[3],
      start: Number(ordered[1]),
    };
  }
  return null;
}

function stripPrefix(content: JSONContent[], prefixLength: number): JSONContent[] | null {
  const first = content[0];
  if (!first || first.type !== 'text') return null;
  const text = first.text ?? '';
  if (text.length < prefixLength) return null;
  const remaining = text.slice(prefixLength);
  const rest = remaining ? [{ ...first, text: remaining }, ...content.slice(1)] : content.slice(1);
  return rest;
}

function paragraphFromLine(line: ComposerLine, attrs?: JSONContent['attrs']): JSONContent {
  return {
    type: 'paragraph',
    ...(attrs ? { attrs } : {}),
    ...(line.content.length > 0 ? { content: line.content } : {}),
  };
}

function listFromLines(
  lines: ComposerLine[],
  marker: ListMarker,
  paragraphAttrs?: JSONContent['attrs'],
): JSONContent {
  const items = lines.map((line) => {
    const lineMarker = parseListMarker(line.text);
    const content =
      stripPrefix(line.content, lineMarker?.prefixLength ?? marker.prefixLength) ?? line.content;
    return {
      type: 'listItem',
      content: [paragraphFromLine({ content, text: '' }, paragraphAttrs)],
    };
  });
  const attrs =
    marker.kind === 'ordered'
      ? marker.separator === ' '
        ? { start: marker.start ?? 1, marker: marker.marker }
        : { start: marker.start ?? 1, marker: marker.marker, separator: marker.separator }
      : marker.marker === '-' && marker.separator === ' '
        ? undefined
        : { marker: marker.marker, separator: marker.separator };
  return {
    type: marker.kind === 'ordered' ? 'orderedList' : 'bulletList',
    ...(attrs ? { attrs } : {}),
    content: items,
  };
}

function sameListMarker(left: ListMarker, right: ListMarker): boolean {
  return (
    left.kind === right.kind && left.marker === right.marker && left.separator === right.separator
  );
}

function canAppendListLine(
  current: ListMarker,
  currentLineCount: number,
  next: ListMarker,
): boolean {
  if (!sameListMarker(current, next)) return false;
  if (current.kind === 'bullet') return true;
  return next.start === (current.start ?? 1) + currentLineCount;
}

interface FenceState {
  char: '`' | '~';
  length: number;
}

function fenceOpening(text: string): FenceState | null {
  const match = text.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
  if (!match) return null;
  if (match[1][0] === '`' && match[2].includes('`')) return null;
  return { char: match[1][0] as FenceState['char'], length: match[1].length };
}

function isFenceClosing(text: string, state: FenceState): boolean {
  const escapedChar = state.char === '`' ? '`' : '~';
  const pattern = new RegExp(`^ {0,3}${escapedChar}{${state.length},}[ \\t]*$`);
  return pattern.test(text);
}

export function hasFenceMarkerNearRanges(text: string, ranges: readonly { start: number; end: number }[]): boolean {
  if (ranges.length === 0) return false;
  let lineStart = 0;
  while (lineStart <= text.length) {
    const newline = text.indexOf('\n', lineStart);
    const lineEnd = newline < 0 ? text.length : newline;
    if (fenceOpening(text.slice(lineStart, lineEnd)) || ranges.some((range) => range.start > lineStart && range.start <= lineEnd && fenceOpening(text.slice(lineStart, range.start)))) {
      const from = lineStart === 0 ? 0 : text.lastIndexOf('\n', lineStart - 2) + 1;
      const next = newline < 0 ? -1 : text.indexOf('\n', newline + 1);
      const to = next < 0 ? text.length : next + 1;
      if (ranges.some((range) => range.start < to && range.end > from)) return true;
    }
    if (newline < 0) break;
    lineStart = newline + 1;
  }
  return false;
}

export function composerListIndent(prefix: string): string {
  let width = 0;
  for (const character of prefix) width += character === '\t' ? 4 - (width % 4) : 1;
  return ' '.repeat(width);
}

function paragraphToBlocks(
  paragraph: JSONContent,
  initialFence: FenceState | null,
  listContinuations: boolean,
): { blocks: JSONContent[]; fence: FenceState | null } {
  const lines = splitParagraphLines(paragraph);
  let scannedFence: FenceState | null = initialFence;
  let hasPromotableList = false;
  for (const line of lines) {
    if (scannedFence) {
      if (isFenceClosing(line.text, scannedFence)) scannedFence = null;
      continue;
    }
    if (parseListMarker(line.text)) hasPromotableList = true;
    const opening = fenceOpening(line.text);
    if (opening) scannedFence = opening;
  }
  if (!hasPromotableList) {
    return { blocks: [paragraph], fence: scannedFence };
  }

  const blocks: JSONContent[] = [];
  let plainLines: ComposerLine[] = [];
  let listLines: ComposerLine[] = [];
  let listMarker: ListMarker | null = null;
  let continuationIndent = '';
  let fence = initialFence;

  const flushPlain = () => {
    if (plainLines.length === 0) return;
    plainLines.forEach((line) => blocks.push(paragraphFromLine(line, paragraph.attrs)));
    plainLines = [];
  };
  const flushList = () => {
    if (listLines.length === 0 || !listMarker) return;
    blocks.push(listFromLines(listLines, listMarker, paragraph.attrs));
    listLines = [];
    listMarker = null;
    continuationIndent = '';
  };

  for (const line of lines) {
    if (fence) {
      flushList();
      plainLines.push(line);
      if (isFenceClosing(line.text, fence)) fence = null;
      continue;
    }
    if (continuationIndent && line.text.startsWith(continuationIndent)) {
      const continuation = stripPrefix(line.content, continuationIndent.length);
      if (continuation) {
        listLines.at(-1)!.content.push({ type: 'hardBreak' }, ...continuation);
        continue;
      }
    }
    const opening = fenceOpening(line.text);
    if (opening) {
      flushList();
      plainLines.push(line);
      fence = opening;
      continue;
    }
    const marker = parseListMarker(line.text);
    if (!marker) {
      flushList();
      plainLines.push(line);
      continue;
    }
    const stripped = stripPrefix(line.content, marker.prefixLength);
    if (!stripped) {
      flushList();
      plainLines.push(line);
      continue;
    }
    if (listMarker && !canAppendListLine(listMarker, listLines.length, marker)) flushList();
    flushPlain();
    listMarker ??= marker;
    listLines.push(line);
    if (listContinuations) continuationIndent = composerListIndent(line.text.slice(0, marker.prefixLength));
  }
  flushList();
  flushPlain();
  return { blocks, fence };
}

function canMergeLists(left: JSONContent, right: JSONContent): boolean {
  if (left.type !== right.type) return false;
  if (left.type === 'bulletList') {
    return (
      (left.attrs?.marker ?? '-') === (right.attrs?.marker ?? '-') &&
      (left.attrs?.separator ?? ' ') === (right.attrs?.separator ?? ' ')
    );
  }
  const leftStart = Number(left.attrs?.start);
  const rightStart = Number(right.attrs?.start);
  return (
    left.attrs?.marker === right.attrs?.marker &&
    (left.attrs?.separator ?? (left.attrs?.marker === '、' ? '' : ' ')) ===
      (right.attrs?.separator ?? (right.attrs?.marker === '、' ? '' : ' ')) &&
    Number.isInteger(leftStart) &&
    Number.isInteger(rightStart) &&
    leftStart + (left.content?.length ?? 0) === rightStart
  );
}

function mergeLists(left: JSONContent, right: JSONContent): JSONContent {
  return {
    ...left,
    content: [...(left.content ?? []), ...(right.content ?? [])],
  };
}

export function normalizeComposerDocumentJSON(document: JSONContent, { listContinuations = false } = {}): JSONContent {
  if (document.type !== 'doc' || !Array.isArray(document.content)) return document;

  const normalized: JSONContent[] = [];
  let fence: FenceState | null = null;
  for (const node of stripHostCapabilityChips(document).content!) {
    const result: { blocks: JSONContent[]; fence: FenceState | null } =
      node.type === 'paragraph' ? paragraphToBlocks(node, fence, listContinuations) : { blocks: [node], fence };
    fence = result.fence;
    for (const block of result.blocks) {
      const previous = normalized.at(-1);
      if (previous && canMergeLists(previous, block)) {
        normalized[normalized.length - 1] = mergeLists(previous, block);
      } else {
        normalized.push(block);
      }
    }
  }
  return { ...document, content: normalized };
}

export function stripHostCapabilityChips(document: JSONContent): JSONContent {
  if (!document || typeof document !== 'object' || !Array.isArray(document.content)) {
    return document;
  }
  const nextContent = document.content
    .map((node) => {
      if (node?.type === 'mentionChip' && node.attrs?.kind === 'plugin-capability') {
        return null;
      }
      return stripHostCapabilityChips(node);
    })
    .filter((node): node is JSONContent => node !== null);
  return { ...document, content: nextContent };
}

export interface ComposerRestoreInsertion {
  document: JSONContent;
  insertedBlocks: JSONContent[];
  nextInsertAt: number;
}

function emptyComposerParagraph(): JSONContent {
  return { type: 'paragraph' };
}

export function insertComposerDocumentForRestore(
  failedSendDocument: JSONContent,
  currentDraftDocument: JSONContent,
  insertAt = 0,
): ComposerRestoreInsertion {
  const normalizedFailed = normalizeComposerDocumentJSON(failedSendDocument);
  const normalizedCurrent = normalizeComposerDocumentJSON(currentDraftDocument);
  const insertedBlocks =
    normalizedFailed.type === 'doc' && Array.isArray(normalizedFailed.content)
      ? [...normalizedFailed.content, emptyComposerParagraph()]
      : [];
  const normalizedCurrentBlocks =
    normalizedCurrent.type === 'doc' && Array.isArray(normalizedCurrent.content)
      ? normalizedCurrent.content
      : [];
  const currentBlocks =
    normalizedCurrentBlocks.length > 0 ? normalizedCurrentBlocks : [emptyComposerParagraph()];
  const boundedInsertAt = Math.max(0, Math.min(insertAt, currentBlocks.length));

  return {
    document: {
      type: 'doc',
      content: [
        ...currentBlocks.slice(0, boundedInsertAt),
        ...insertedBlocks,
        ...currentBlocks.slice(boundedInsertAt),
      ],
    },
    insertedBlocks,
    nextInsertAt: boundedInsertAt + insertedBlocks.length,
  };
}

export function plainTextToComposerDocument(text: string): JSONContent {
  const content = text
    .split('\n')
    .map((line) =>
      line.length > 0
        ? { type: 'paragraph', content: [{ type: 'text', text: line }] }
        : { type: 'paragraph' },
    );
  return normalizeComposerDocumentJSON({ type: 'doc', content });
}

export function tiptapDocHasContent(node: JSONContent | null | undefined): boolean {
  if (!node) return false;
  if (
    node.type === 'mentionChip' ||
    node.type === 'pastedTextChip' ||
    node.type === 'composerQuote'
  ) {
    return true;
  }
  if (node.type === 'bulletList' || node.type === 'orderedList') return true;
  if (typeof node.text === 'string' && node.text.trim().length > 0) return true;
  if (Array.isArray(node.content)) {
    return node.content.some(tiptapDocHasContent);
  }
  return false;
}

export function composerDocumentContainsList(document: JSONContent): boolean {
  return (
    document.type === 'doc' &&
    (document.content ?? []).some(
      (node) => node.type === 'bulletList' || node.type === 'orderedList',
    )
  );
}

function serializeInlineContent(nodes: readonly JSONContent[] | undefined): string {
  if (!nodes || nodes.length === 0) return '';
  let out = '';
  for (const node of nodes) {
    if (node.type === 'text') {
      out += node.text ?? '';
    } else if (node.type === 'hardBreak') {
      out += '\n';
    } else if (node.type === 'mentionChip') {
      const attrs = node.attrs as { label?: unknown; raw?: unknown } | undefined;
      if (typeof attrs?.raw === 'string' && attrs.raw.length > 0) out += attrs.raw;
      else if (typeof attrs?.label === 'string' && attrs.label.length > 0) out += attrs.label;
    } else if (node.type === 'pastedTextChip') {
      const attrs = node.attrs as { content?: unknown; text?: unknown } | undefined;
      if (typeof attrs?.content === 'string') out += attrs.content;
      else if (typeof attrs?.text === 'string') out += attrs.text;
    } else if (node.type === 'composerQuote') {
      const attrs = node.attrs as { text?: unknown } | undefined;
      if (typeof attrs?.text === 'string') out += attrs.text;
    } else if (Array.isArray(node.content)) {
      out += serializeInlineContent(node.content);
    }
  }
  return out;
}

export function composerDocumentToPlainText(document: JSONContent | null | undefined): string {
  if (!document || document.type !== 'doc' || !Array.isArray(document.content)) return '';
  const lines: string[] = [];
  for (const block of document.content) {
    if (block.type === 'paragraph' || block.type === 'heading') {
      lines.push(serializeInlineContent(block.content));
    } else if (block.type === 'bulletList') {
      const marker = typeof block.attrs?.marker === 'string' ? block.attrs.marker : '-';
      const sep = typeof block.attrs?.separator === 'string' ? block.attrs.separator : ' ';
      for (const item of block.content ?? []) {
        const text = (item.content ?? [])
          .map((child) => serializeInlineContent(child.content))
          .join('\n');
        lines.push(`${marker}${sep}${text}`);
      }
    } else if (block.type === 'orderedList') {
      const start = typeof block.attrs?.start === 'number' ? block.attrs.start : 1;
      const marker = typeof block.attrs?.marker === 'string' ? block.attrs.marker : '.';
      const sep = typeof block.attrs?.separator === 'string' ? block.attrs.separator : ' ';
      (block.content ?? []).forEach((item, index) => {
        const text = (item.content ?? [])
          .map((child) => serializeInlineContent(child.content))
          .join('\n');
        lines.push(`${start + index}${marker}${sep}${text}`);
      });
    } else if (block.type === 'codeBlock') {
      lines.push(serializeInlineContent(block.content));
    } else {
      const text = serializeInlineContent(block.content);
      if (text) lines.push(text);
    }
  }
  return lines.join('\n');
}
