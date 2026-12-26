// @vitest-environment jsdom

import { Editor } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import { describe, expect, it, vi } from 'vitest';
import { editorTyping } from '../composerTyping';

describe('editorTyping', () => {
  it.each(['a', 'abc'])('reports typing over selected text "%s" but ignores deletion', selected => {
    const editor = new Editor({ extensions: [Document, Paragraph, Text], content: selected + 'z' });
    document.body.append(editor.view.dom);
    const typed = vi.fn();
    const stop = editorTyping(editor).listen(typed);
    try {
      editor.view.focus();
      editor.commands.setTextSelection({ from: 1, to: selected.length + 1 });
      editor.view.dispatch(editor.state.tr.insertText('x'));
      expect(editor.getText()).toBe('xz');
      expect(typed).toHaveBeenCalledOnce();
      editor.commands.setTextSelection({ from: 1, to: 2 });
      editor.view.dispatch(editor.state.tr.deleteSelection());
      expect(editor.getText()).toBe('z');
      expect(typed).toHaveBeenCalledOnce();
    } finally {
      stop();
      editor.view.dom.remove();
      editor.destroy();
    }
  });

  it('ignores caret layout errors when the editor has no DOM layout', () => {
    const editor = {
      isDestroyed: false,
      isFocused: true,
      state: { selection: { head: 0 } },
      view: { coordsAtPos: vi.fn(() => { throw new TypeError('layout unavailable'); }) },
    } as unknown as Editor;

    expect(editorTyping(editor).caretLeft()).toBeNull();
  });
});
