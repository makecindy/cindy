import type { Fragment, Node as PMNode } from '@tiptap/pm/model';
import { composerDocumentContainsList, plainTextToComposerDocument } from '@/lib/composerListDocument';

export function botGroupListDoc(text: string) {
  if (!/^[1-9*+•-]/m.test(text)) return null;
  const doc = plainTextToComposerDocument(text);
  return composerDocumentContainsList(doc) ? doc : null;
}

type TextSpan = {
  start: number;
  end: number;
  from: number;
  to: number;
  chip?: PMNode;
  prefixThrough?: number;
};

type TextProjection = { text: string; spans: TextSpan[]; end: number };

function projectText(content: Fragment): TextProjection {
  const spans: TextSpan[] = [];
  let text = '';
  let paragraphEnd: number | undefined;
  const append = (value: string, from: number, to: number, chip?: PMNode): TextSpan => {
    const start = text.length;
    text += value;
    const span = { start, end: text.length, from, to, chip };
    spans.push(span);
    return span;
  };
  const visit = (node: PMNode, pos: number, prefix = '', indent = '', firstInItem = false) => {
    if (node.type.name === 'paragraph') {
      const start = pos + 1;
      if (paragraphEnd !== undefined) append('\n', paragraphEnd, start);
      if (prefix) {
        const span = append(prefix, start, start);
        if (firstInItem) span.prefixThrough = start + node.content.size;
      }
      node.forEach((child, offset) => {
        const from = start + offset;
        const chip = child.type.name === 'pastedTextChip' ? child : undefined;
        const body = chip ? chip.attrs.text : child.isText ? child.text! : '\n';
        append(body, from, from + child.nodeSize, chip);
      });
      paragraphEnd = start + node.content.size;
      return;
    }
    const ordered = node.type.name === 'orderedList';
    node.forEach((item, offset, index) => {
      const marker = ordered ? `${node.attrs.start + index}${node.attrs.marker}` : node.attrs.marker;
      const itemPrefix = `${indent}${marker}${node.attrs.separator}`;
      const itemIndent = ' '.repeat(itemPrefix.length);
      item.forEach((block, childOffset, childIndex) =>
        visit(block, pos + 2 + offset + childOffset, childIndex === 0 ? itemPrefix : itemIndent, itemIndent, childIndex === 0));
    });
  };
  content.forEach((node, pos) => visit(node, pos));
  return { text, spans, end: paragraphEnd ?? 1 };
}

const projections = new WeakMap<PMNode, TextProjection>();

function projection(doc: PMNode) {
  let projected = projections.get(doc);
  if (!projected) {
    projected = projectText(doc.content);
    projections.set(doc, projected);
  }
  return projected;
}

export function botGroupEditorText(doc: PMNode): string {
  return projection(doc).text;
}

export function botGroupTextOffset(doc: PMNode, pos: number): number {
  const { spans, text } = projection(doc);
  for (const { start, end, from, to, chip } of spans) {
    if (pos < from) return start;
    if (pos < to) return chip ? start : Math.min(end, start + pos - from);
  }
  return text.length;
}

export function locateBotGroupTextPosition(doc: PMNode, offset: number) {
  const { spans, end: docEnd } = projection(doc);
  for (const { start, end, from, to, chip } of spans) {
    if (offset > end) continue;
    if (offset <= start) return { pos: from };
    if (offset === end) return { pos: to };
    if (chip) return { pos: from, insideChip: { text: chip.attrs.text as string, offset: offset - start, size: chip.nodeSize } };
    return { pos: Math.min(to, from + offset - start) };
  }
  return { pos: docEnd };
}

export function botGroupClipboardText(doc: PMNode, from: number, to: number): string {
  if (from === to) return '';
  const { text, spans } = projection(doc);
  let start = botGroupTextOffset(doc, from);
  const end = botGroupTextOffset(doc, to);
  let copied = '';
  for (const span of spans) {
    if (span.from > to) break;
    if (span.from < from || span.prefixThrough === undefined) continue;
    if (span.from < to && span.prefixThrough <= to) {
      if (span.from === from) start = span.start;
    } else {
      copied += text.slice(start, span.start);
      start = span.end;
    }
  }
  return copied + text.slice(start, end);
}

export function botGroupUnchangedChips(doc: PMNode, start: number, end: number, delta: number) {
  return projection(doc).spans.flatMap(span => span.chip && (span.end <= start || span.start >= end)
    ? [{ node: span.chip, start: span.start < start ? span.start : span.start + delta, length: span.end - span.start }]
    : []);
}
