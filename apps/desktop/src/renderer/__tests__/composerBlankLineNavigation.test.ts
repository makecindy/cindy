// @vitest-environment jsdom
import { Editor } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import HardBreak from '@tiptap/extension-hard-break';
import Paragraph from '@tiptap/extension-paragraph';
import Placeholder from '@tiptap/extension-placeholder';
import Text from '@tiptap/extension-text';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CjkPunctDecoration } from '@/components/new-chat/CjkPunctDecoration';
import { ComposerListIndentDecoration } from '@/components/new-chat/ComposerListIndentDecoration';
import { moveToPreviousBlankLine } from '@/components/new-chat/ComposerLineEdgeKeymap';
import { EmptyDocSelectionGuard } from '@/components/new-chat/EmptyDocSelectionGuard';

let editor: Editor;

function mount(content: string, position: number, intercept = true) {
  editor = new Editor({
    element: document.body.appendChild(document.createElement('div')),
    extensions: [
      Document, Paragraph, Text, HardBreak, Placeholder, EmptyDocSelectionGuard,
      CjkPunctDecoration, ComposerListIndentDecoration,
    ],
    content,
    editorProps: {
      handleKeyDown: intercept ? moveToPreviousBlankLine : undefined,
      handleScrollToSelection: () => true,
    },
  });
  editor.commands.setTextSelection(position);
  editor.view.focus();
  return editor.view;
}

afterEach(() => {
  editor?.destroy();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

function pressUp(options: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', {
    key: 'ArrowUp', code: 'ArrowUp', bubbles: true, cancelable: true, ...options,
  });
  editor.view.dom.dispatchEvent(event);
  return event.defaultPrevented;
}

describe('composer navigation into a blank line', () => {
  it('reproduces the one-time focus reset when only the DOM selection moves', () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const view = mount('<p><br>中文</p>', 2, false);
    const paragraph = view.dom.querySelector('p')!;
    const selectFirstLine = () => {
      document.getSelection()!.collapse(paragraph, 0);
      document.dispatchEvent(new Event('selectionchange'));
    };
    selectFirstLine();
    expect(view.state.selection.head).toBe(2);
    selectFirstLine();
    expect(view.state.selection.head).toBe(1);
  });

  it.each([
    ['<p><br>第一行留空</p>', 2, 1],
    ['<p>甲<br><br>乙</p>', 4, 3],
    ['<p></p><p>中文</p>', 3, 1],
    ['<p>甲<br></p><p>乙</p>', 5, 3],
    ['<p><br><br></p>', 3, 2],
  ] as const)('moves once on the first ArrowUp in %s', async (content, from, target) => {
    const view = mount(content, from);
    const doc = view.state.doc;
    const changes: number[] = [];
    editor.on('selectionUpdate', () => { changes.push(view.state.selection.head); });
    expect(pressUp()).toBe(true);
    document.dispatchEvent(new Event('selectionchange'));
    await Promise.resolve();
    expect(view.state.doc).toBe(doc);
    expect(view.state.selection.head).toBe(target);
    expect(changes).toEqual([target]);
    const native = document.getSelection()!;
    expect(view.posAtDOM(native.focusNode!, native.focusOffset)).toBe(target);
  });

  it('moves one line at a time across consecutive blank lines', () => {
    const view = mount('<p><br><br><br>中文</p>', 4);
    for (const target of [3, 2, 1]) {
      expect(pressUp()).toBe(true);
      expect(view.state.selection.head).toBe(target);
    }
    expect(pressUp()).toBe(false);
  });

  it('leaves soft wraps to the browser until the caret reaches the first visual row', () => {
    const view = mount('<p><br>中文</p>', 4);
    const coords = vi.spyOn(view, 'coordsAtPos').mockImplementation(pos => {
      const top = pos === 2 ? 20 : 40;
      return { top, bottom: top + 20, left: 0, right: 0 };
    });
    expect(pressUp()).toBe(false);
    coords.mockReturnValue({ top: 20, bottom: 40, left: 0, right: 0 });
    expect(pressUp()).toBe(true);
    expect(view.state.selection.head).toBe(1);
  });

  it('preserves modifiers, composition, range selections and navigation into text', () => {
    mount('<p><br>中文</p>', 2);
    for (const option of ['shiftKey', 'altKey', 'ctrlKey', 'metaKey', 'isComposing']) {
      expect(pressUp({ [option]: true })).toBe(false);
    }
    editor.commands.setTextSelection({ from: 2, to: 3 });
    expect(pressUp()).toBe(false);
    editor.commands.setContent('<p>文字<br>中文</p>');
    editor.commands.setTextSelection(4);
    expect(pressUp()).toBe(false);
  });
});
