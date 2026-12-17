import { Extension } from '@tiptap/core';
import { Plugin, TextSelection } from '@tiptap/pm/state';
import type { EditorState, Transaction } from '@tiptap/pm/state';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';

export function isBlankParagraphDoc(doc: ProseMirrorNode): boolean {
  if (doc.childCount !== 1) return false;
  const only = doc.firstChild;
  return only !== null && only.type.name === 'paragraph' && only.content.size === 0;
}

export function normalizeBlankDocSelection(state: EditorState): Transaction | null {
  if (!isBlankParagraphDoc(state.doc)) return null;
  if (state.selection.empty) return null;
  return state.tr.setSelection(TextSelection.create(state.doc, 1));
}

export interface BlankDocSelectionView {
  readonly composing: boolean;
  readonly dom: HTMLElement;
  readonly state: { readonly doc: ProseMirrorNode };
}

export function collapseBlankDocDomSelection(view: BlankDocSelectionView): boolean {
  if (view.composing) return false;
  if (view.dom.isConnected === false) return false;
  if (!isBlankParagraphDoc(view.state.doc)) return false;
  const selection = view.dom.ownerDocument?.getSelection?.() ?? null;
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return false;
  const { anchorNode, focusNode } = selection;
  if (
    !anchorNode ||
    !focusNode ||
    !view.dom.contains(anchorNode) ||
    !view.dom.contains(focusNode)
  ) {
    return false;
  }
  const paragraph = view.dom.firstChild;
  if (!paragraph) return false;
  selection.collapse(paragraph, 0);
  return true;
}

export function createEmptyDocSelectionGuardPlugin(): Plugin {
  return new Plugin({
    appendTransaction: (_transactions, _oldState, newState) => normalizeBlankDocSelection(newState),
    view: () => ({
      update: (nextView, prevState) => {
        if (prevState === nextView.state) return;
        collapseBlankDocDomSelection(nextView);
      },
    }),
  });
}

export const EmptyDocSelectionGuard = Extension.create({
  name: 'emptyDocSelectionGuard',

  addProseMirrorPlugins() {
    return [createEmptyDocSelectionGuardPlugin()];
  },
});
