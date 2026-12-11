import type { JSONContent } from '@tiptap/core';
import type { Fragment, Node as PMNode } from '@tiptap/pm/model';
import type { Transaction } from '@tiptap/pm/state';
import { composerDocumentContainsList, composerListIndent, normalizeComposerDocumentJSON } from '@/lib/composerListDocument';

export function botGroupInlineText(text: string): JSONContent[] {
  return text.split('\n').flatMap((line, index) => [
    ...(index ? [{ type: 'hardBreak' }] : []),
    ...(line ? [{ type: 'text', text: line }] : []),
  ]);
}

export function normalizeBotGroupEditorDoc(content: JSONContent[]) {
  return normalizeComposerDocumentJSON({
    type: 'doc', content: [{ type: 'paragraph', content }],
  }, { listContinuations: true });
}

export function botGroupListDoc(text: string) {
  if (!/^[1-9*+•-]/m.test(text)) return null;
  const doc = normalizeBotGroupEditorDoc(botGroupInlineText(text));
  return composerDocumentContainsList(doc) ? doc : null;
}

type TextSpan = {
  start: number;
  end: number;
  from: number;
  to: number;
  chip?: PMNode;
  indent?: string;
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
        if (child.isText) {
          append(child.text!, from, from + child.nodeSize);
        } else {
          const body: string = chip ? chip.attrs.text : '\n';
          const span = append(indent ? body.replace(/\n/g, `\n${indent}`) : body, from, from + child.nodeSize, chip);
          if (indent && span.end - span.start !== body.length) span.indent = indent;
        }
      });
      paragraphEnd = start + node.content.size;
      return;
    }
    const ordered = node.type.name === 'orderedList';
    node.forEach((item, offset, index) => {
      const marker = ordered ? `${node.attrs.start + index}${node.attrs.marker}` : node.attrs.marker;
      const itemPrefix = `${indent}${marker}${node.attrs.separator}`;
      const itemIndent = composerListIndent(itemPrefix);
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

function rawChipOffset(text: string, offset: number, indent: string) {
  if (!indent) return offset;
  for (let at = text.indexOf('\n'); at !== -1 && at < offset; at = text.indexOf('\n', at + 1)) {
    offset = Math.max(at + 1, offset - indent.length);
  }
  return offset;
}

export function locateBotGroupTextPosition(doc: PMNode, offset: number) {
  const { spans, end: docEnd } = projection(doc);
  for (const { start, end, from, to, chip, indent } of spans) {
    if (offset > end) continue;
    if (offset <= start) return { pos: from };
    if (offset === end) return { pos: to };
    if (chip) {
      const text = chip.attrs.text as string;
      return {
        pos: from,
        insideChip: { text, offset: rawChipOffset(text, offset - start, indent ?? ''), size: chip.nodeSize },
      };
    }
    return { pos: Math.min(to, from + offset - start) };
  }
  return { pos: docEnd };
}

export function mapBotGroupTextRange(transactions: readonly Transaction[], doc: PMNode, start: number, end: number) {
  const before = transactions[0]!.before;
  const { spans } = projection(before);
  const firstChip = spans.find(span => span.chip && span.start <= start && start < span.end);
  const lastChip = spans.find(span => span.chip && span.start < end && end <= span.end);
  const originalFrom = firstChip?.from ?? locateBotGroupTextPosition(before, start).pos;
  let from = originalFrom;
  let to = lastChip?.to ?? locateBotGroupTextPosition(before, end).pos;
  for (const { mapping } of transactions) {
    for (const step of mapping.maps) {
      let changed = false;
      step.forEach((oldFrom, oldTo) => {
        if (oldFrom < to && oldTo > from) changed = true;
      });
      if (changed) return undefined;
      from = step.map(from, 1);
      to = step.map(to, -1);
    }
  }
  const shift = from - originalFrom;
  for (const span of spans) {
    if (span.start >= end) break;
    if (span.chip && span.end > start && doc.nodeAt(span.from + shift) !== span.chip) return undefined;
  }
  if (firstChip?.chip) {
    const mapped = projection(doc).spans.find(span => span.from === from && span.chip === firstChip.chip);
    if (!mapped) return undefined;
    const offset = start - firstChip.start;
    if (mapped.indent === firstChip.indent) return mapped.start + offset;
    const text = firstChip.chip.attrs.text as string;
    const raw = rawChipOffset(text, offset, firstChip.indent ?? '');
    let projected = raw;
    if (mapped.indent) {
      for (let at = text.indexOf('\n'); at !== -1 && at < raw; at = text.indexOf('\n', at + 1)) {
        projected += mapped.indent.length;
      }
    }
    return mapped.start + projected;
  }
  return botGroupTextOffset(doc, from);
}

export function botGroupClipboardText(doc: PMNode, from: number, to: number): string {
  if (from === to) return '';
  const { text, spans } = projection(doc);
  let start = botGroupTextOffset(doc, from);
  const end = botGroupTextOffset(doc, to);
  let copied = '';
  let completeItem = false;
  for (const span of spans) {
    if (span.from > to) break;
    if (span.prefixThrough !== undefined) {
      completeItem = from <= span.from && span.from < to && span.prefixThrough <= to;
      if (span.from < from) continue;
      if (completeItem) {
        if (span.from === from) start = span.start;
      } else {
        copied += text.slice(start, span.start);
        start = span.end;
      }
    } else if (!completeItem && span.indent && span.end > start && span.start < end) {
      copied += text.slice(start, span.start) + (span.chip ? span.chip.attrs.text : '\n');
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
