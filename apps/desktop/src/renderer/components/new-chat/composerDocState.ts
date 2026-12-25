import type { Node as ProseMirrorNode } from '@tiptap/pm/model';

const ATOM_CHIP_TYPES = new Set(['mentionChip', 'pastedTextChip', 'composerQuote']);

export function docContainsAtomChip(doc: ProseMirrorNode): boolean {
  let found = false;
  doc.descendants((node) => {
    if (found) return false;
    if (ATOM_CHIP_TYPES.has(node.type.name)) found = true;
    return !found;
  });
  return found;
}

export function docContainsStructuredList(doc: ProseMirrorNode): boolean {
  let found = false;
  doc.descendants((node) => {
    if (node.type.name === 'bulletList' || node.type.name === 'orderedList') {
      found = true;
      return false;
    }
    return !found;
  });
  return found;
}

export function composerDocIsEmpty(doc: ProseMirrorNode): boolean {
  const name = doc.type.name;
  if (ATOM_CHIP_TYPES.has(name) || name === 'bulletList' || name === 'orderedList') return false;
  if (doc.isLeaf) return doc.textContent.trim().length === 0;
  for (let i = 0; i < doc.childCount; i += 1) {
    if (!composerDocIsEmpty(doc.child(i))) return false;
  }
  return true;
}

function startsUnclosedCodeFence(text: string): boolean {
  const match = text.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
  return Boolean(match && !(match[1][0] === '`' && match[2].includes('`')));
}

export function isMultilineComposerText(text: string): boolean {
  return text.includes('\n') || startsUnclosedCodeFence(text);
}

export function composerDocIsMultiline(doc: ProseMirrorNode): boolean {
  if (doc.childCount > 1) return true;
  let multiline = false;
  doc.descendants((node) => {
    if (multiline) return false;
    const name = node.type.name;
    if (
      name === 'hardBreak' ||
      name === 'codeBlock' ||
      name === 'bulletList' ||
      name === 'orderedList'
    ) {
      multiline = true;
      return false;
    }
    if (node.isText && node.text?.includes('\n')) {
      multiline = true;
      return false;
    }
    return true;
  });
  if (multiline) return true;
  const firstChild = doc.firstChild;
  if (firstChild && firstChild.type.name === 'paragraph') {
    const text = firstChild.textBetween(0, firstChild.content.size, '\n', '\uFFFC');
    if (isMultilineComposerText(text)) return true;
  }
  return false;
}

export function isSmartComposerDraftMultiline(input: {
  doc?: ProseMirrorNode | null;
  voiceBusyOnCurrentComposer: boolean;
  voiceDraftText: string;
}): boolean {
  if (input.doc && composerDocIsMultiline(input.doc)) return true;
  return input.voiceBusyOnCurrentComposer && isMultilineComposerText(input.voiceDraftText);
}
