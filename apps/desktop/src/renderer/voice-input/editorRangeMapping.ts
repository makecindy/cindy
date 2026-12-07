import type { Node as PMNode } from '@tiptap/pm/model';
import { TextSelection, type Transaction } from '@tiptap/pm/state';

export type EditorTextRange = {
  from: number;
  to: number;
};

export function clampToInlinePosition(doc: PMNode, position: number): number {
  const clamped = Math.max(0, Math.min(position, doc.content.size));
  const $pos = doc.resolve(clamped);
  if ($pos.parent.isTextblock) return clamped;
  return TextSelection.near($pos, 1).from;
}

export function clampEditorTextRangeToDoc(range: EditorTextRange, doc: PMNode): EditorTextRange {
  const lower = Math.max(0, Math.min(Math.min(range.from, range.to), doc.content.size));
  const upper = Math.max(0, Math.min(Math.max(range.from, range.to), doc.content.size));
  if (lower !== upper) return { from: lower, to: upper };
  const snapped = clampToInlinePosition(doc, lower);
  return { from: snapped, to: snapped };
}

export function resolveInsertedTextRange(
  transaction: Transaction,
  replacedFrom: number,
  textLength: number,
): { start: number; end: number } {
  const start = clampToInlinePosition(
    transaction.doc,
    transaction.mapping.map(replacedFrom, -1),
  );
  return { start, end: Math.min(start + textLength, transaction.doc.content.size) };
}

export function mapEditorTextRange(
  range: EditorTextRange | null,
  transaction: Transaction,
): EditorTextRange | null {
  if (!range) return null;
  const from = transaction.mapping.map(range.from, 1);
  const to = transaction.mapping.map(range.to, -1);
  return clampEditorTextRangeToDoc(from > to ? { from, to: from } : { from, to }, transaction.doc);
}
