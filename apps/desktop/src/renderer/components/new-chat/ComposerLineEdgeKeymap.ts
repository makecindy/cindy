import { Extension } from '@tiptap/core';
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
