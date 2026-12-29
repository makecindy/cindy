import { Extension } from '@tiptap/core';
import type { EditorView } from '@tiptap/pm/view';
import { TextSelection, type EditorState } from '@tiptap/pm/state';

export type CaretLineEdge = 'start' | 'end';

export function caretLineEdgePosition(state: EditorState, edge: CaretLineEdge): number | null {
  const { $head } = state.selection;
  if (!$head.parent.isTextblock) return null;
  const contentStart = $head.start();
  let lineStart = contentStart;
  let lineEnd = $head.end();
  let foundLineEnd = false;
  $head.parent.forEach((child, offset) => {
    if (child.type.name !== 'hardBreak') return;
    const breakPos = contentStart + offset;
    if (breakPos < $head.pos) {
      lineStart = breakPos + child.nodeSize;
    } else if (!foundLineEnd) {
      lineEnd = breakPos;
      foundLineEnd = true;
    }
  });
  return edge === 'start' ? lineStart : lineEnd;
}

export function moveToPreviousBlankLine(view: EditorView, event: KeyboardEvent): boolean {
  if (
    event.key !== 'ArrowUp' || event.defaultPrevented || event.isComposing || view.composing ||
    event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !view.editable
  ) return false;

  const { state } = view;
  const { doc, selection } = state;
  if (!(selection instanceof TextSelection) || !selection.empty) return false;
  const { $head } = selection;
  if ($head.parent.type.name !== 'paragraph') return false;

  const start = caretLineEdgePosition(state, 'start');
  if (start === null) return false;
  let target: number;
  if (start > $head.start()) {
    target = start - 1;
    if (target !== $head.start() && doc.resolve(target).nodeBefore?.type.name !== 'hardBreak') {
      return false;
    }
  } else {
    const before = $head.before();
    const previous = doc.resolve(before).nodeBefore;
    if (previous?.type.name !== 'paragraph') return false;
    if (previous.content.size && previous.lastChild?.type.name !== 'hardBreak') return false;
    target = before - 1;
  }

  if ($head.pos !== start) {
    const first = view.coordsAtPos(start, 1);
    const caret = view.coordsAtPos($head.pos, 1);
    if (caret.top >= first.bottom || caret.bottom <= first.top) return false;
  }

  event.preventDefault();
  view.dispatch(state.tr.setSelection(TextSelection.create(doc, target)).setMeta('addToHistory', false));
  return true;
}

export interface ComposerLineEdgeKeymapOptions {
  enabled: boolean;
}

export const ComposerLineEdgeKeymap = Extension.create<ComposerLineEdgeKeymapOptions>({
  name: 'composerLineEdgeKeymap',
  priority: 1000,

  addOptions() {
    return { enabled: false };
  },

  addKeyboardShortcuts(): Record<string, () => boolean> {
    if (!this.options.enabled) return {};
    const moveTo = (edge: CaretLineEdge) => () => {
      const { state, view } = this.editor;
      const position = caretLineEdgePosition(state, edge);
      if (position === null) return false;
      view.dispatch(
        state.tr.setSelection(TextSelection.create(state.doc, position)).scrollIntoView(),
      );
      return true;
    };
    return {
      'Ctrl-a': moveTo('start'),
      'Ctrl-e': moveTo('end'),
    };
  },
});
