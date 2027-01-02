import type { Editor, JSONContent } from '@tiptap/core';
import { history, undoDepth, redoDepth } from '@tiptap/pm/history';
import { Selection } from '@tiptap/pm/state';

const historyPluginKey = history().spec.key;

function resetComposerHistory(editor: Editor): void {
  if (editor.isDestroyed) return;
  const { state } = editor;
  if (undoDepth(state) === 0 && redoDepth(state) === 0) return;
  const historyPlugin = historyPluginKey?.get(state);
  if (!historyPlugin) return;
  const { plugins } = state;
  const withoutHistory = state.reconfigure({
    plugins: plugins.filter((plugin) => plugin !== historyPlugin),
  });
  editor.view.updateState(withoutHistory.reconfigure({ plugins }));
}

export function restoreComposerDocument(
  editor: Editor,
  content?: JSONContent | null,
  forceReset = false,
): void {
  const { state } = editor;
  const empty = state.schema.topNodeType.createAndFill();
  if (!forceReset && !editor.view.composing && empty && state.doc.eq(empty) &&
    state.selection.eq(Selection.atStart(state.doc)) && !state.storedMarks?.length &&
    undoDepth(state) === 0 && redoDepth(state) === 0) {
    if (!content) return;
    try {
      if (state.schema.nodeFromJSON(content).eq(empty)) return;
    } catch {
    }
  }
  if (content) editor.commands.setContent(content);
  else editor.commands.clearContent();
  resetComposerHistory(editor);
}
