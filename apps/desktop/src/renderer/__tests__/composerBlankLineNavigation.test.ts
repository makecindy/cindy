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

function pressKey(key: 'ArrowUp' | 'ArrowDown', options: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', {
    key, code: key, bubbles: true, cancelable: true, ...options,
  });
  editor.view.dom.dispatchEvent(event);
  return event.defaultPrevented;
}

function pressUp(options: KeyboardEventInit = {}) {
  return pressKey('ArrowUp', options);
}

function pressDown(options: KeyboardEventInit = {}) {
  return pressKey('ArrowDown', options);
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

  it.each([
    ['<p>abcde</p><p></p><p>vwxyz</p>', 14, 8, 5, 1, 6, 10, 15],
    ['<p>abcde<br><br>vwxyz</p>', 12, 7, 5, 1, 6, 8, 13],
  ] as const)(
    'preserves the preferred horizontal column across a blank line in %s',
    (content, startPos, blankPos, upperPos, upperStart, upperEnd, lowerStart, lowerEnd) => {
      const view = mount(content, startPos);
      const mockLayout = () => {
        vi.spyOn(view, 'coordsAtPos').mockImplementation((pos) => {
          if (pos >= upperStart && pos <= upperEnd) {
            const left = (pos - upperStart) * 10;
            return { top: 0, bottom: 20, left, right: left };
          }
          if (pos >= lowerStart && pos <= lowerEnd) {
            const left = (pos - lowerStart) * 10;
            return { top: 40, bottom: 60, left, right: left };
          }
          return { top: 20, bottom: 40, left: 0, right: 0 };
        });
        vi.spyOn(view, 'posAtCoords').mockImplementation(({ left, top }) => {
          if (top < 20) {
            return { pos: upperStart + Math.round(left / 10), inside: 0 };
          }
          if (top >= 40) {
            return { pos: lowerStart + Math.round(left / 10), inside: 0 };
          }
          return { pos: blankPos, inside: 0 };
        });
      };
      mockLayout();

      // Up into blank line then Down returns to the original column.
      expect(pressUp()).toBe(true);
      expect(view.state.selection.head).toBe(blankPos);
      expect(pressDown()).toBe(true);
      expect(view.state.selection.head).toBe(startPos);

      // Up twice preserves the original column into the upper line.
      expect(pressUp()).toBe(true);
      expect(view.state.selection.head).toBe(blankPos);
      expect(pressUp()).toBe(true);
      expect(view.state.selection.head).toBe(upperPos);
    },
  );

  it('carries the preferred column across consecutive blank lines and clears on edits', () => {
    const view = mount('<p>abcde<br><br><br>vwxyz</p>', 13);
    vi.spyOn(view, 'coordsAtPos').mockImplementation((pos) => {
      if (pos >= 1 && pos <= 6) {
        const left = (pos - 1) * 10;
        return { top: 0, bottom: 20, left, right: left };
      }
      if (pos >= 9 && pos <= 14) {
        const left = (pos - 9) * 10;
        return { top: 60, bottom: 80, left, right: left };
      }
      const top = pos === 7 ? 20 : 40;
      return { top, bottom: top + 20, left: 0, right: 0 };
    });
    vi.spyOn(view, 'posAtCoords').mockImplementation(({ left, top }) => {
      if (top < 20) return { pos: 1 + Math.round(left / 10), inside: 0 };
      if (top >= 60) return { pos: 9 + Math.round(left / 10), inside: 0 };
      return { pos: top < 40 ? 7 : 8, inside: 0 };
    });

    expect(pressUp()).toBe(true);
    expect(view.state.selection.head).toBe(8);
    expect(pressUp()).toBe(true);
    expect(view.state.selection.head).toBe(7);
    expect(pressDown()).toBe(true);
    expect(view.state.selection.head).toBe(8);
    expect(pressDown()).toBe(true);
    expect(view.state.selection.head).toBe(13);

    expect(pressUp()).toBe(true);
    expect(pressUp()).toBe(true);
    expect(pressUp()).toBe(true);
    expect(view.state.selection.head).toBe(5);

    // Moving away or pressing ArrowDown without an active blank-line goal stays native.
    expect(pressDown()).toBe(false);
    editor.commands.setTextSelection(13);
    expect(pressUp()).toBe(true);
    expect(view.state.selection.head).toBe(8);
    editor.commands.setTextSelection(7);
    expect(pressDown()).toBe(false);
  });
});
