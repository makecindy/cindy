// @vitest-environment jsdom
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { Editor, Node } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import HardBreak from '@tiptap/extension-hard-break';
import History from '@tiptap/extension-history';
import { TextSelection } from '@tiptap/pm/state';

import {
  ComposerBulletList,
  ComposerListItem,
  ComposerOrderedList,
  handleComposerListTab,
} from '../ComposerListNodes';
import {
  serializeEditorSlice,
  transformComposerCopiedSlice,
} from '../composerContentSerialization';
import {
  ComposerVimExtension,
  _resetComposerVimPasteFallbackLogForTests,
  _resetComposerVimYankBufferForTests,
  getComposerVimSnapshot,
  getComposerVimVisualRange,
  getComposerVimYankBuffer,
  handleComposerVimKeyDown,
  setComposerVimEnabled,
} from '../composerVim';
import { clearComposerVimPending } from '@/lib/vimModePreference';

const TestMentionAtom = Node.create({
  name: 'testMention',
  group: 'inline',
  inline: true,
  atom: true,
  addAttributes() {
    return {
      label: { default: '@file' },
      path: { default: '/src/file.ts' },
    };
  },
  parseHTML() {
    return [{ tag: 'span[data-test-mention]' }];
  },
  renderHTML({ HTMLAttributes }) {
    return ['span', { 'data-test-mention': '1', ...HTMLAttributes }, HTMLAttributes.label];
  },
  renderText({ node }) {
    return String(node.attrs.label ?? '@file');
  },
});

const LIST_EXTENSIONS = [ComposerListItem, ComposerBulletList, ComposerOrderedList];

function listItem(text: string) {
  return { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] };
}

function mentionParagraph() {
  return {
    type: 'paragraph',
    content: [
      { type: 'text', text: 'see ' },
      { type: 'testMention', attrs: { label: '@app.ts', path: '/src/app.ts' } },
      { type: 'text', text: ' end' },
    ],
  };
}

function createTestEditor(
  content: string | Record<string, unknown>,
  enabled = true,
  extraExtensions: (typeof TestMentionAtom)[] = [],
  shouldConsumeKey?: (key: string) => boolean,
): Editor {
  return new Editor({
    extensions: [
      Document,
      Paragraph,
      Text,
      HardBreak,
      History,
      TestMentionAtom,
      ...extraExtensions,
      ComposerVimExtension.configure({ enabled, shouldConsumeKey }),
    ],
    content,
  });
}

function pressKey(
  editor: Editor,
  key: string,
  init: Partial<KeyboardEventInit> = {},
): { consumed: boolean; defaultPrevented: boolean } {
  const event = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  const consumed = handleComposerVimKeyDown(editor.view, event, { editor });
  return { consumed, defaultPrevented: event.defaultPrevented };
}

function setCursor(editor: Editor, pos: number): void {
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, pos)));
}

function docPlainText(editor: Editor): string {
  return editor.state.doc.textBetween(0, editor.state.doc.content.size, '\n', (node) =>
    node.type.name === 'hardBreak'
      ? '\n'
      : node.type.name === 'testMention'
        ? String(node.attrs.label)
        : '',
  );
}

describe('ComposerVimExtension & handleComposerVimKeyDown', () => {
  let activeEditors: Editor[] = [];

  function track(editor: Editor): Editor {
    activeEditors.push(editor);
    return editor;
  }

  beforeEach(() => {
    _resetComposerVimYankBufferForTests();
    _resetComposerVimPasteFallbackLogForTests();
  });

  afterEach(() => {
    for (const ed of activeEditors) {
      if (!ed.isDestroyed) ed.destroy();
    }
    activeEditors = [];
  });

  it('does nothing when disabled and resets to insert when toggled off', () => {
    const editor = track(createTestEditor('<p>hello world</p>', false));
    setCursor(editor, 6);

    expect(pressKey(editor, 'Escape').consumed).toBe(false);
    expect(getComposerVimSnapshot(editor.state).mode).toBe('insert');

    setComposerVimEnabled(editor.view, true);
    expect(pressKey(editor, 'Escape').consumed).toBe(true);
    expect(getComposerVimSnapshot(editor.state).mode).toBe('normal');
    expect(editor.view.dom.getAttribute('data-vim-mode')).toBe('normal');

    setComposerVimEnabled(editor.view, false);
    expect(getComposerVimSnapshot(editor.state).mode).toBe('insert');
    expect(editor.view.dom.getAttribute('data-vim-mode')).toBeNull();
  });

  it('consumes 1st Escape to enter Normal, clears pending operator, and yields idle Normal Escape', () => {
    const editor = track(createTestEditor('<p>hello</p>', true));
    setCursor(editor, 6);

    const first = pressKey(editor, 'Escape');
    expect(first.consumed).toBe(true);
    expect(getComposerVimSnapshot(editor.state).mode).toBe('normal');
    expect(editor.state.selection.head).toBe(5);

    expect(pressKey(editor, 'd').consumed).toBe(true);
    expect(getComposerVimSnapshot(editor.state).pendingKeys).toBe('d');
    expect(pressKey(editor, 'Escape').consumed).toBe(true);
    expect(getComposerVimSnapshot(editor.state).pendingKeys).toBe('');
    expect(getComposerVimSnapshot(editor.state).mode).toBe('normal');

    const second = pressKey(editor, 'Escape');
    expect(second.consumed).toBe(false);
  });

  it('supports w, b, e, ^, $, 0 and numeric counts across words and indentation', () => {
    const editor = track(
      createTestEditor(
        {
          type: 'doc',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: '  alpha beta gamma' }] }],
        },
        true,
      ),
    );
    setCursor(editor, 1);
    pressKey(editor, 'Escape');

    pressKey(editor, '^');
    expect(editor.state.selection.head).toBe(3);

    pressKey(editor, 'w');
    expect(editor.state.selection.head).toBe(9);

    pressKey(editor, 'e');
    expect(editor.state.selection.head).toBe(12);
    pressKey(editor, 'e');
    expect(editor.state.selection.head).toBe(18);

    pressKey(editor, 'b');
    expect(editor.state.selection.head).toBe(14);
    pressKey(editor, '2');
    pressKey(editor, 'b');
    expect(editor.state.selection.head).toBe(3);

    pressKey(editor, '$');
    expect(editor.state.selection.head).toBe(18);
    pressKey(editor, '0');
    expect(editor.state.selection.head).toBe(1);
  });

  it('supports d, y, c operators, linewise dd/yy/cc, paste p/P, and undo u', () => {
    const editor = track(createTestEditor('<p>one two three</p>', true));
    setCursor(editor, 1);
    pressKey(editor, 'Escape');

    pressKey(editor, 'd');
    pressKey(editor, 'w');
    expect(docPlainText(editor)).toBe('two three');

    pressKey(editor, 'y');
    pressKey(editor, '$');
    expect(docPlainText(editor)).toBe('two three');
    expect(getComposerVimYankBuffer()).toEqual({ text: 'two three', linewise: false });

    pressKey(editor, 'c');
    pressKey(editor, 'w');
    expect(docPlainText(editor)).toBe(' three');
    expect(getComposerVimSnapshot(editor.state).mode).toBe('insert');

    pressKey(editor, 'Escape');
    pressKey(editor, 'u');
    expect(docPlainText(editor)).toBe('two three');

    setCursor(editor, 1);
    pressKey(editor, 'd');
    pressKey(editor, 'e');
    expect(docPlainText(editor)).toBe(' three');

    pressKey(editor, '0');
    pressKey(editor, 'y');
    pressKey(editor, 'y');
    expect(getComposerVimYankBuffer().linewise).toBe(true);
    pressKey(editor, 'p');
    expect(docPlainText(editor)).toBe(' three\n three');

    pressKey(editor, 'd');
    pressKey(editor, 'd');
    expect(docPlainText(editor)).toBe(' three');

    pressKey(editor, 'c');
    pressKey(editor, 'c');
    expect(docPlainText(editor)).toBe('');
    expect(getComposerVimSnapshot(editor.state).mode).toBe('insert');
  });

  it('navigates across hardBreak logical lines and treats inline atom chips as single units', () => {
    const editor = track(
      createTestEditor(
        {
          type: 'doc',
          content: [
            {
              type: 'paragraph',
              content: [
                { type: 'text', text: 'open ' },
                { type: 'testMention', attrs: { label: '@app.ts' } },
                { type: 'text', text: ' now' },
                { type: 'hardBreak' },
                { type: 'text', text: 'second line' },
              ],
            },
          ],
        },
        true,
      ),
    );
    setCursor(editor, 1);
    pressKey(editor, 'Escape');

    pressKey(editor, 'w');
    expect(editor.state.selection.head).toBe(6);
    pressKey(editor, 'w');
    expect(editor.state.selection.head).toBe(8);

    pressKey(editor, 'b');
    expect(editor.state.selection.head).toBe(6);
    pressKey(editor, 'x');
    expect(docPlainText(editor)).toBe('open  now\nsecond line');

    pressKey(editor, 'j');
    pressKey(editor, 'd');
    pressKey(editor, 'd');
    expect(docPlainText(editor)).toBe('open  now');
  });

  it('passes through Enter and routes IME composing keys through Normal mode commands', () => {
    const editor = track(createTestEditor('<p>abc</p>', true));
    setCursor(editor, 1);
    pressKey(editor, 'Escape');

    expect(pressKey(editor, 'Enter').consumed).toBe(false);
    expect(pressKey(editor, 'q').consumed).toBe(true);
    const ime = pressKey(editor, 'w', { isComposing: true });
    expect(ime.consumed).toBe(true);
    expect(ime.defaultPrevented).toBe(true);
    expect(editor.state.selection.head).toBe(3);
  });

  it('enters Visual mode with v, highlights the inclusive selection, and exits with v or Escape', () => {
    const editor = track(createTestEditor('<p>alpha beta gamma</p>', true));
    setCursor(editor, 1);
    pressKey(editor, 'Escape');

    expect(pressKey(editor, 'v').consumed).toBe(true);
    expect(getComposerVimSnapshot(editor.state).mode).toBe('visual');
    expect(editor.view.dom.getAttribute('data-vim-mode')).toBe('visual');

    pressKey(editor, 'w');
    expect(editor.state.selection.head).toBe(7);
    const highlighted = Array.from(editor.view.dom.querySelectorAll('.vim-visual-selection'))
      .map((el) => el.textContent)
      .join('');
    expect(highlighted).toBe('alpha b');

    pressKey(editor, 'v');
    expect(getComposerVimSnapshot(editor.state).mode).toBe('normal');
    expect(editor.view.dom.querySelector('.vim-visual-selection')).toBeNull();

    pressKey(editor, 'v');
    pressKey(editor, 'Escape');
    expect(getComposerVimSnapshot(editor.state).mode).toBe('normal');
  });

  it('supports d, y, c, o and counts in Visual mode', () => {
    const deleteEditor = track(createTestEditor('<p>alpha beta gamma</p>', true));
    setCursor(deleteEditor, 1);
    pressKey(deleteEditor, 'Escape');
    pressKey(deleteEditor, 'v');
    pressKey(deleteEditor, 'e');
    expect(deleteEditor.state.selection.head).toBe(5);
    pressKey(deleteEditor, 'd');
    expect(docPlainText(deleteEditor)).toBe(' beta gamma');
    expect(getComposerVimSnapshot(deleteEditor.state).mode).toBe('normal');

    const countEditor = track(createTestEditor('<p>alpha beta gamma</p>', true));
    setCursor(countEditor, 1);
    pressKey(countEditor, 'Escape');
    pressKey(countEditor, 'v');
    pressKey(countEditor, '2');
    pressKey(countEditor, 'l');
    expect(countEditor.state.selection.head).toBe(3);
    pressKey(countEditor, 'd');
    expect(docPlainText(countEditor)).toBe('ha beta gamma');

    const yankEditor = track(createTestEditor('<p>alpha beta</p>', true));
    setCursor(yankEditor, 1);
    pressKey(yankEditor, 'Escape');
    pressKey(yankEditor, 'v');
    pressKey(yankEditor, 'e');
    pressKey(yankEditor, 'y');
    expect(getComposerVimYankBuffer().text).toBe('alpha');
    expect(getComposerVimSnapshot(yankEditor.state).mode).toBe('normal');
    expect(yankEditor.state.selection.head).toBe(1);

    const changeEditor = track(createTestEditor('<p>alpha beta</p>', true));
    setCursor(changeEditor, 1);
    pressKey(changeEditor, 'Escape');
    pressKey(changeEditor, 'v');
    pressKey(changeEditor, 'e');
    pressKey(changeEditor, 'c');
    expect(docPlainText(changeEditor)).toBe(' beta');
    expect(getComposerVimSnapshot(changeEditor.state).mode).toBe('insert');

    const swapEditor = track(createTestEditor('<p>abc</p>', true));
    setCursor(swapEditor, 1);
    pressKey(swapEditor, 'Escape');
    pressKey(swapEditor, 'v');
    pressKey(swapEditor, 'l');
    expect(swapEditor.state.selection.head).toBe(2);
    pressKey(swapEditor, 'o');
    expect(swapEditor.state.selection.head).toBe(1);
    const swapped = Array.from(swapEditor.view.dom.querySelectorAll('.vim-visual-selection'))
      .map((el) => el.textContent)
      .join('');
    expect(swapped).toBe('ab');
  });

  it('runs Normal mode commands on CJK text while the IME is composing', () => {
    const multiline = track(createTestEditor('<p>你好<br>世界</p>', true));
    setCursor(multiline, 5);
    pressKey(multiline, 'Escape');
    expect(multiline.state.selection.head).toBe(4);

    const k = pressKey(multiline, 'Process', { code: 'KeyK', isComposing: true });
    expect(k.consumed).toBe(true);
    expect(k.defaultPrevented).toBe(true);
    expect(multiline.state.selection.head).toBe(1);

    const a = pressKey(multiline, 'Process', { code: 'KeyA', isComposing: true });
    expect(a.consumed).toBe(true);
    expect(getComposerVimSnapshot(multiline.state).mode).toBe('insert');
    expect(multiline.state.selection.head).toBe(2);

    const singleLine = track(createTestEditor('<p>你好世界</p>', true));
    setCursor(singleLine, 4);
    pressKey(singleLine, 'Escape');
    expect(singleLine.state.selection.head).toBe(3);

    const h = pressKey(singleLine, 'Process', { code: 'KeyH', isComposing: true });
    expect(h.consumed).toBe(true);
    expect(singleLine.state.selection.head).toBe(2);
  });

  it('handles IME keyCode 229 keydowns without isComposing and shift-mapped motions', () => {
    const editor = track(createTestEditor('<p>你好世界</p>', true));
    setCursor(editor, 2);
    pressKey(editor, 'Escape');
    expect(editor.state.selection.head).toBe(1);

    const moveRight = new KeyboardEvent('keydown', {
      key: 'Process',
      code: 'KeyL',
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(moveRight, 'keyCode', { value: 229 });
    editor.view.dom.dispatchEvent(moveRight);
    expect(moveRight.defaultPrevented).toBe(true);
    expect(editor.state.selection.head).toBe(2);

    const toLineEnd = new KeyboardEvent('keydown', {
      key: 'Process',
      code: 'Digit4',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(toLineEnd, 'keyCode', { value: 229 });
    editor.view.dom.dispatchEvent(toLineEnd);
    expect(toLineEnd.defaultPrevented).toBe(true);
    expect(editor.state.selection.head).toBe(4);
  });

  it('keeps an IME v out of Visual and ignores its non-cancelable preedit text', async () => {
    const editor = track(createTestEditor('<p>中文</p>'));
    setCursor(editor, 3);
    pressKey(editor, 'Escape');
    const dom = editor.view.dom;
    const key = new KeyboardEvent('keydown', {
      key: 'v', code: 'KeyV', bubbles: true, cancelable: true,
    });
    Object.defineProperty(key, 'keyCode', { value: 229 });
    dom.dispatchEvent(key);
    expect(key.defaultPrevented).toBe(true);
    expect(getComposerVimSnapshot(editor.state).mode).toBe('normal');
    expect(pressKey(editor, 'v', { isComposing: true }).consumed).toBe(true);
    expect(getComposerVimSnapshot(editor.state).mode).toBe('normal');

    dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    dom.dispatchEvent(new CompositionEvent('compositionupdate', { data: 'v', bubbles: true }));
    dom.dispatchEvent(new InputEvent('beforeinput', {
      inputType: 'insertCompositionText', data: 'v', isComposing: true, bubbles: true,
    }));
    const cursor = dom.querySelector('.vim-normal-cursor');
    expect(cursor).not.toBeNull();
    cursor?.before('v');
    await Promise.resolve();
    expect(docPlainText(editor)).toBe('中文');
    expect(dom.textContent).toBe('中文');
    expect(editor.view.composing).toBe(false);
    expect(editor.state.selection.head).toBe(2);
    expect(pressKey(editor, 'v').consumed).toBe(true);
    expect(getComposerVimSnapshot(editor.state).mode).toBe('visual');
    expect(pressKey(editor, 'Process', { code: 'KeyV', isComposing: true }).consumed).toBe(true);
    expect(getComposerVimSnapshot(editor.state).mode).toBe('visual');
  });

  it('discards preedit from the command that enters Insert and accepts the next composition', async () => {
    const editor = track(createTestEditor('<p>中文</p>'));
    setCursor(editor, 3);
    pressKey(editor, 'Escape');
    const dom = editor.view.dom;
    dom.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Process', code: 'KeyI', bubbles: true, cancelable: true,
    }));
    expect(getComposerVimSnapshot(editor.state).mode).toBe('insert');
    dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    expect(editor.view.composing).toBe(false);
    dom.querySelector('p')!.textContent = '中i文';
    await Promise.resolve();
    expect(docPlainText(editor)).toBe('中文');
    dom.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyI', bubbles: true }));
    dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    expect(editor.view.composing).toBe(true);
    dom.querySelector('p')!.textContent = '中拼文';
    await Promise.resolve();
    dom.dispatchEvent(new CompositionEvent('compositionend', { data: '拼', bubbles: true }));
    expect(docPlainText(editor)).toBe('中拼文');
    expect(editor.view.composing).toBe(false);
  });

  it('leaves Chinese input in Insert to the IME, including the letter v', () => {
    const editor = track(createTestEditor('<p>中文</p>'));
    const dom = editor.view.dom;
    dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    expect(editor.view.composing).toBe(true);
    const key = new KeyboardEvent('keydown', {
      key: 'v', code: 'KeyV', isComposing: true, bubbles: true, cancelable: true,
    });
    dom.dispatchEvent(key);
    expect(key.defaultPrevented).toBe(false);
    expect(getComposerVimSnapshot(editor.state).mode).toBe('insert');
    dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    expect(editor.view.composing).toBe(false);
  });

  it('extends and deletes a Visual selection with Chinese IME composing events after plain v', () => {
    const editor = track(createTestEditor('<p>你好世界</p>', true));
    setCursor(editor, 1);
    pressKey(editor, 'Escape');

    const dispatchImeKey = (code: string, key = 'Process') => {
      const event = new KeyboardEvent('keydown', {
        key,
        code,
        isComposing: true,
        bubbles: true,
        cancelable: true,
      });
      editor.view.dom.dispatchEvent(event);
      return event;
    };

    expect(dispatchImeKey('KeyV').defaultPrevented).toBe(true);
    expect(getComposerVimSnapshot(editor.state).mode).toBe('normal');
    expect(pressKey(editor, 'v').defaultPrevented).toBe(true);
    expect(getComposerVimSnapshot(editor.state).mode).toBe('visual');

    const extend = dispatchImeKey('KeyL');
    expect(extend.defaultPrevented).toBe(true);
    expect(editor.state.selection.head).toBe(2);
    const highlighted = Array.from(editor.view.dom.querySelectorAll('.vim-visual-selection'))
      .map((el) => el.textContent)
      .join('');
    expect(highlighted).toBe('你好');

    const remove = dispatchImeKey('KeyD');
    expect(remove.defaultPrevented).toBe(true);
    expect(docPlainText(editor)).toBe('世界');
    expect(getComposerVimSnapshot(editor.state).mode).toBe('normal');
  });

  it('highlights and edits Visual selections across hard breaks, CJK units, and atom chips', () => {
    const crossLine = track(createTestEditor('<p>你好<br>世界</p>', true));
    setCursor(crossLine, 5);
    pressKey(crossLine, 'Escape');
    pressKey(crossLine, 'v');
    pressKey(crossLine, 'k');
    expect(crossLine.state.selection.head).toBe(1);
    const highlighted = Array.from(crossLine.view.dom.querySelectorAll('.vim-visual-selection'))
      .map((el) => el.textContent)
      .join('');
    expect(highlighted).toBe('你好世');
    pressKey(crossLine, 'd');
    expect(docPlainText(crossLine)).toBe('界');
    expect(getComposerVimSnapshot(crossLine.state).mode).toBe('normal');

    const atomEditor = track(
      createTestEditor({ type: 'doc', content: [mentionParagraph()] }, true),
    );
    setCursor(atomEditor, 1);
    pressKey(atomEditor, 'Escape');
    pressKey(atomEditor, 'v');
    pressKey(atomEditor, 'w');
    expect(atomEditor.state.selection.head).toBe(5);
    expect(atomEditor.view.dom.querySelector('.vim-visual-selection')).not.toBeNull();
    pressKey(atomEditor, 'd');
    expect(docPlainText(atomEditor)).toBe(' end');
  });

  it('captures IME keydowns on the editor DOM before composition can swallow them', () => {
    const editor = track(createTestEditor('<p>你好世界</p>', true));
    setCursor(editor, 4);
    pressKey(editor, 'Escape');
    expect(editor.state.selection.head).toBe(3);

    const h = new KeyboardEvent('keydown', {
      key: 'Process',
      code: 'KeyH',
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    editor.view.dom.dispatchEvent(h);
    expect(h.defaultPrevented).toBe(true);
    expect(editor.state.selection.head).toBe(2);

    const a = new KeyboardEvent('keydown', {
      key: 'Process',
      code: 'KeyA',
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    editor.view.dom.dispatchEvent(a);
    expect(a.defaultPrevented).toBe(true);
    expect(getComposerVimSnapshot(editor.state).mode).toBe('insert');
    expect(editor.state.selection.head).toBe(3);

    pressKey(editor, 'Escape');
    const strayInput = new InputEvent('beforeinput', {
      inputType: 'insertCompositionText',
      bubbles: true,
      cancelable: true,
    });
    editor.view.dom.dispatchEvent(strayInput);
    expect(strayInput.defaultPrevented).toBe(true);
    expect(docPlainText(editor)).toBe('你好世界');
  });

  it('does not route captured IME commands while the editor is read-only', () => {
    const editor = track(createTestEditor('<p>abc</p>', true));
    setCursor(editor, 2);
    pressKey(editor, 'Escape');
    editor.view.setProps({ editable: () => false });

    const event = new KeyboardEvent('keydown', {
      key: 'Process',
      code: 'KeyH',
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    editor.view.dom.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(false);
    expect(editor.state.selection.head).toBe(1);
    expect(docPlainText(editor)).toBe('abc');
  });

  it('lets the composer consume a captured IME key before Vim runs it', () => {
    const seen: string[] = [];
    let guarded = true;
    const editor = track(
      new Editor({
        extensions: [
          Document,
          Paragraph,
          Text,
          HardBreak,
          History,
          TestMentionAtom,
          ComposerVimExtension.configure({
            enabled: true,
            shouldConsumeKey: (key) => {
              seen.push(key);
              if (!guarded) return false;
              guarded = false;
              return true;
            },
          }),
        ],
        content: '<p>abc</p>',
      }),
    );
    setCursor(editor, 1);
    pressKey(editor, 'Escape');

    const dispatchImeKey = (code: string) => {
      const event = new KeyboardEvent('keydown', {
        key: 'Process',
        code,
        isComposing: true,
        bubbles: true,
        cancelable: true,
      });
      editor.view.dom.dispatchEvent(event);
      return event;
    };

    const first = dispatchImeKey('KeyX');
    expect(first.defaultPrevented).toBe(true);
    expect(seen).toEqual(['x']);
    expect(docPlainText(editor)).toBe('abc');
    expect(getComposerVimSnapshot(editor.state).mode).toBe('normal');

    const second = dispatchImeKey('KeyX');
    expect(second.defaultPrevented).toBe(true);
    expect(docPlainText(editor)).toBe('bc');
  });

  it('exposes the Visual range to native copy and cut', () => {
    const editor = track(createTestEditor('<p>alpha beta</p>', true));
    setCursor(editor, 1);
    pressKey(editor, 'Escape');
    pressKey(editor, 'v');
    pressKey(editor, 'e');

    const dispatchClipboard = (type: 'copy' | 'cut') => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      const data: Record<string, string> = {};
      Object.defineProperty(event, 'clipboardData', {
        value: {
          clearData: () => {
            for (const key of Object.keys(data)) delete data[key];
          },
          setData: (mime: string, value: string) => {
            data[mime] = value;
          },
        },
      });
      editor.view.dom.dispatchEvent(event);
      return { event, data };
    };

    const copied = dispatchClipboard('copy');
    expect(copied.event.defaultPrevented).toBe(true);
    expect(copied.data['text/html']).toBe('alpha');
    expect(copied.data['text/plain']).toBe('alpha');
    expect(docPlainText(editor)).toBe('alpha beta');
    expect(getComposerVimYankBuffer().text).toBe('');
    expect(getComposerVimSnapshot(editor.state).mode).toBe('visual');

    const cut = dispatchClipboard('cut');
    expect(cut.event.defaultPrevented).toBe(true);
    expect(cut.data['text/html']).toBe('alpha');
    expect(cut.data['text/plain']).toBe('alpha');
    expect(docPlainText(editor)).toBe(' beta');
    expect(getComposerVimYankBuffer().text).toBe('');
    expect(getComposerVimSnapshot(editor.state).mode).toBe('normal');
  });

  it('serializes a Visual copy from a non-first ordered list item with its original ordinal', () => {
    const editor = track(
      new Editor({
        extensions: [
          Document,
          Paragraph,
          Text,
          HardBreak,
          History,
          TestMentionAtom,
          ...LIST_EXTENSIONS,
          ComposerVimExtension.configure({ enabled: true }),
        ],
        content: {
          type: 'doc',
          content: [
            {
              type: 'orderedList',
              attrs: { start: 3, marker: '.' },
              content: [listItem('alpha'), listItem('beta')],
            },
            { type: 'paragraph', content: [{ type: 'text', text: 'tail' }] },
          ],
        },
        editorProps: {
          transformCopied: (slice, view) =>
            transformComposerCopiedSlice(slice, view, getComposerVimVisualRange(view.state)),
          clipboardTextSerializer: (slice) =>
            serializeEditorSlice(editor, slice, getComposerVimVisualRange(editor.state)),
        },
      }),
    );
    let betaPos = 0;
    editor.state.doc.descendants((node, pos) => {
      if (node.isText && node.text === 'beta') betaPos = pos;
    });
    setCursor(editor, betaPos);
    pressKey(editor, 'Escape');
    pressKey(editor, 'v');
    pressKey(editor, 'G');
    pressKey(editor, '$');
    expect(getComposerVimVisualRange(editor.state)).not.toBeNull();

    const event = new Event('copy', { bubbles: true, cancelable: true });
    const data: Record<string, string> = {};
    Object.defineProperty(event, 'clipboardData', {
      value: {
        clearData: () => {},
        setData: (mime: string, value: string) => {
          data[mime] = value;
        },
      },
    });
    editor.view.dom.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    expect(data['text/plain']).toContain('4. beta');
    expect(data['text/plain']).not.toContain('3. beta');
  });

  it('replaces the Visual range through the native paste pipeline', () => {
    const editor = track(createTestEditor('<p>alpha beta</p>', true));
    setCursor(editor, 1);
    pressKey(editor, 'Escape');
    pressKey(editor, 'v');
    pressKey(editor, 'e');
    expect(getComposerVimVisualRange(editor.state)).toEqual({ from: 1, to: 6 });

    const event = new Event('paste', { bubbles: true, cancelable: true });
    const data: Record<string, string> = { 'text/plain': 'X' };
    Object.defineProperty(event, 'clipboardData', {
      value: {
        getData: (mime: string) => data[mime] ?? '',
        items: [],
      },
    });
    editor.view.dom.dispatchEvent(event);

    expect(docPlainText(editor)).toBe('X beta');
    expect(getComposerVimSnapshot(editor.state).mode).toBe('normal');
  });

  it('applies the Visual range before forwarding Enter shortcuts', () => {
    const editor = track(createTestEditor('<p>alpha beta</p>', true));
    const enterVisual = (init: Partial<KeyboardEventInit>) => {
      setCursor(editor, 1);
      pressKey(editor, 'Escape');
      pressKey(editor, 'v');
      pressKey(editor, 'e');
      expect(getComposerVimVisualRange(editor.state)).toEqual({ from: 1, to: 6 });

      const result = pressKey(editor, 'Enter', init);
      expect(result.consumed).toBe(false);
      expect(result.defaultPrevented).toBe(false);
      expect(editor.state.selection.from).toBe(1);
      expect(editor.state.selection.to).toBe(6);
      expect(getComposerVimSnapshot(editor.state).mode).toBe('normal');
      expect(docPlainText(editor)).toBe('alpha beta');
    };

    enterVisual({});
    enterVisual({ altKey: true });
  });

  it('consumes Visual Tab when dismissing a prompt preview before list indentation', () => {
    const dismiss = vi.fn((key: string) => key === 'Tab');
    const editor = track(
      createTestEditor('<ul><li>one</li><li>two</li></ul>', true, LIST_EXTENSIONS, dismiss),
    );
    setCursor(editor, editor.state.doc.content.size - 4);
    pressKey(editor, 'Escape');
    pressKey(editor, 'v');
    const range = getComposerVimVisualRange(editor.state);
    expect(range).not.toBeNull();
    const onKeyDown = vi.fn();
    editor.view.dom.addEventListener('keydown', onKeyDown);
    const event = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    editor.view.dom.dispatchEvent(event);

    expect(dismiss).toHaveBeenCalledWith('Tab');
    expect(event.defaultPrevented).toBe(true);
    expect(onKeyDown).not.toHaveBeenCalled();
    expect(getComposerVimVisualRange(editor.state)).toEqual(range);
  });

  it('applies the Visual range before the list Tab handler', () => {
    const editor = track(
      createTestEditor(
        {
          type: 'doc',
          content: [
            {
              type: 'bulletList',
              content: [listItem('one'), listItem('two'), listItem('three')],
            },
          ],
        },
        true,
        LIST_EXTENSIONS,
      ),
    );
    const textPos: Record<string, number> = {};
    editor.state.doc.descendants((node, pos) => {
      if (node.isText && node.text) textPos[node.text] = pos;
    });
    setCursor(editor, textPos.two + 1);
    pressKey(editor, 'Escape');
    pressKey(editor, 'v');
    pressKey(editor, 'j');
    pressKey(editor, '$');
    const rangeEnd = textPos.three + 'three'.length;
    expect(getComposerVimVisualRange(editor.state)).toEqual({ from: textPos.two, to: rangeEnd });

    const event = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    editor.view.dom.dispatchEvent(event);

    expect(getComposerVimSnapshot(editor.state).mode).toBe('normal');
    expect(editor.state.selection.from).toBe(textPos.two);
    expect(editor.state.selection.to).toBe(rangeEnd);
    expect(handleComposerListTab(editor.view, event)).toBe(true);
    expect(editor.getJSON()).toMatchObject({
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                { type: 'paragraph', content: [{ type: 'text', text: 'one' }] },
                { type: 'bulletList', content: [listItem('two'), listItem('three')] },
              ],
            },
          ],
        },
      ],
    });
  });

  it('applies the Visual range before native modified delete shortcuts', () => {
    const editor = track(createTestEditor('<p>alpha beta</p>', true));
    setCursor(editor, 8);
    pressKey(editor, 'Escape');
    pressKey(editor, 'v');
    pressKey(editor, 'e');
    expect(getComposerVimVisualRange(editor.state)).toEqual({ from: 7, to: 11 });

    const nativeDeletion = new InputEvent('beforeinput', {
      inputType: 'deleteWordBackward',
      bubbles: true,
      cancelable: true,
    });
    editor.view.dom.dispatchEvent(nativeDeletion);
    expect(nativeDeletion.defaultPrevented).toBe(true);

    const result = pressKey(editor, 'Backspace', { metaKey: true });
    expect(result.consumed).toBe(false);
    expect(result.defaultPrevented).toBe(false);
    expect(editor.state.selection.from).toBe(7);
    expect(editor.state.selection.to).toBe(11);
    expect(getComposerVimSnapshot(editor.state).mode).toBe('normal');
    expect(docPlainText(editor)).toBe('alpha beta');
  });

  it('honors a native selection over the stale Visual anchor', () => {
    const editor = track(createTestEditor('<p>alpha beta</p>', true));
    setCursor(editor, 8);
    pressKey(editor, 'Escape');
    pressKey(editor, 'v');
    pressKey(editor, 'e');
    expect(getComposerVimVisualRange(editor.state)).toEqual({ from: 7, to: 11 });

    editor.commands.selectAll();
    expect(getComposerVimVisualRange(editor.state)).toEqual({
      from: 0,
      to: editor.state.doc.content.size,
    });

    const dispatchClipboard = (type: 'copy' | 'cut' | 'paste', data: Record<string, string>) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', {
        value: {
          clearData: () => {},
          setData: (mime: string, value: string) => {
            data[mime] = value;
          },
          getData: (mime: string) => data[mime] ?? '',
          items: [],
        },
      });
      editor.view.dom.dispatchEvent(event);
      return event;
    };

    const copied: Record<string, string> = {};
    dispatchClipboard('copy', copied);
    expect(copied['text/plain']).toBe('alpha beta');

    dispatchClipboard('paste', { 'text/plain': 'X' });
    expect(docPlainText(editor)).toBe('X');
    expect(getComposerVimSnapshot(editor.state).mode).toBe('normal');

    setCursor(editor, 1);
    pressKey(editor, 'Escape');
    pressKey(editor, 'v');
    editor.commands.selectAll();
    const cut: Record<string, string> = {};
    dispatchClipboard('cut', cut);
    expect(cut['text/plain']).toBe('X');
    expect(docPlainText(editor)).toBe('');
    expect(getComposerVimSnapshot(editor.state).mode).toBe('normal');
  });

  it('maps the Visual anchor through document-changing transactions', () => {
    const editor = track(createTestEditor('<p>abc</p>', true));
    setCursor(editor, 4);
    pressKey(editor, 'Escape');
    pressKey(editor, 'v');
    editor.view.dispatch(editor.state.tr.delete(1, 4));

    expect(() => pressKey(editor, 'o')).not.toThrow();
    expect(editor.state.selection.head).toBeLessThanOrEqual(editor.state.doc.content.size);
    expect(getComposerVimSnapshot(editor.state).mode).toBe('visual');
  });

  it('delegates boundary j/k to main pane scroll while preserving multi-line movement and dj', () => {
    const onScroll = vi.fn();
    const editor = track(
      createTestEditor(
        {
          type: 'doc',
          content: [
            {
              type: 'paragraph',
              content: [
                { type: 'text', text: 'line one' },
                { type: 'hardBreak' },
                { type: 'text', text: 'line two' },
              ],
            },
          ],
        },
        true,
      ),
    );
    setCursor(editor, 1);
    pressKey(editor, 'Escape');

    const sendWithScroll = (key: string) => {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      return handleComposerVimKeyDown(editor.view, event, {
        editor,
        onBoundaryVerticalScroll: onScroll,
      });
    };

    expect(sendWithScroll('k')).toBe(true);
    expect(onScroll).toHaveBeenCalledWith('up');
    onScroll.mockClear();

    expect(sendWithScroll('j')).toBe(true);
    expect(onScroll).not.toHaveBeenCalled();

    expect(sendWithScroll('j')).toBe(true);
    expect(onScroll).toHaveBeenCalledWith('down');
    onScroll.mockClear();

    sendWithScroll('d');
    sendWithScroll('k');
    expect(onScroll).not.toHaveBeenCalled();
    expect(docPlainText(editor)).toBe('');
  });

  it('preserves inline atom chip nodes and attributes across x/dd and p', () => {
    const editor = track(
      createTestEditor(
        {
          type: 'doc',
          content: [
            {
              type: 'paragraph',
              content: [
                { type: 'text', text: 'see ' },
                { type: 'testMention', attrs: { label: '@app.ts', path: '/src/app.ts' } },
                { type: 'text', text: ' end' },
              ],
            },
          ],
        },
        true,
      ),
    );
    setCursor(editor, 1);
    pressKey(editor, 'Escape');

    pressKey(editor, 'w');
    pressKey(editor, 'x');
    expect(getComposerVimYankBuffer().text).toBe('@app.ts');
    expect(docPlainText(editor)).toBe('see  end');

    pressKey(editor, 'P');
    const mentionsAfterCharPaste: Array<Record<string, unknown>> = [];
    editor.state.doc.descendants((node) => {
      if (node.type.name === 'testMention') mentionsAfterCharPaste.push(node.attrs);
    });
    expect(mentionsAfterCharPaste).toEqual([{ label: '@app.ts', path: '/src/app.ts' }]);

    pressKey(editor, 'y');
    pressKey(editor, 'y');
    pressKey(editor, 'p');
    const mentionsAfterLinePaste: Array<Record<string, unknown>> = [];
    editor.state.doc.descendants((node) => {
      if (node.type.name === 'testMention') mentionsAfterLinePaste.push(node.attrs);
    });
    expect(mentionsAfterLinePaste).toEqual([
      { label: '@app.ts', path: '/src/app.ts' },
      { label: '@app.ts', path: '/src/app.ts' },
    ]);
  });

  it('multiplies operator and motion counts (2d3w / 2d3d) and allows counted dw across lines', () => {
    const editor = track(createTestEditor('<p>w1 w2 w3 w4 w5 w6 w7 w8</p>', true));
    setCursor(editor, 1);
    pressKey(editor, 'Escape');

    for (const k of ['2', 'd', '3', 'w']) pressKey(editor, k);
    expect(docPlainText(editor)).toBe('w7 w8');

    const linesEditor = track(
      createTestEditor(
        {
          type: 'doc',
          content: [
            {
              type: 'paragraph',
              content: [
                { type: 'text', text: 'L1' },
                { type: 'hardBreak' },
                { type: 'text', text: 'L2' },
                { type: 'hardBreak' },
                { type: 'text', text: 'L3' },
                { type: 'hardBreak' },
                { type: 'text', text: 'L4' },
                { type: 'hardBreak' },
                { type: 'text', text: 'L5' },
                { type: 'hardBreak' },
                { type: 'text', text: 'L6' },
                { type: 'hardBreak' },
                { type: 'text', text: 'L7' },
              ],
            },
          ],
        },
        true,
      ),
    );
    setCursor(linesEditor, 1);
    pressKey(linesEditor, 'Escape');
    for (const k of ['2', 'd', '3', 'd']) pressKey(linesEditor, k);
    expect(docPlainText(linesEditor)).toBe('L7');

    const crossEditor = track(
      createTestEditor(
        {
          type: 'doc',
          content: [
            {
              type: 'paragraph',
              content: [
                { type: 'text', text: 'one' },
                { type: 'hardBreak' },
                { type: 'text', text: 'two three' },
              ],
            },
          ],
        },
        true,
      ),
    );
    setCursor(crossEditor, 1);
    pressKey(crossEditor, 'Escape');
    pressKey(crossEditor, 'd');
    pressKey(crossEditor, 'w');
    expect(docPlainText(crossEditor)).toBe('\ntwo three');

    pressKey(crossEditor, 'u');
    expect(docPlainText(crossEditor)).toBe('one\ntwo three');
    pressKey(crossEditor, '2');
    pressKey(crossEditor, 'd');
    pressKey(crossEditor, 'w');
    expect(docPlainText(crossEditor)).toBe('three');
  });

  it('clears pending operator when global Vim action invokes clearComposerVimPending', () => {
    const editor = track(createTestEditor('<p>alpha beta</p>', true));
    setCursor(editor, 1);
    pressKey(editor, 'Escape');

    pressKey(editor, 'd');
    expect(getComposerVimSnapshot(editor.state).pendingKeys).toBe('d');

    clearComposerVimPending();
    expect(getComposerVimSnapshot(editor.state).pendingKeys).toBe('');

    pressKey(editor, 'w');
    expect(docPlainText(editor)).toBe('alpha beta');
    expect(editor.state.selection.head).toBe(7);
  });

  it('pastes a yanked list item as a sibling item after the cursor item', () => {
    const editor = track(
      createTestEditor(
        {
          type: 'doc',
          content: [{ type: 'bulletList', content: [listItem('alpha'), listItem('beta')] }],
        },
        true,
        LIST_EXTENSIONS,
      ),
    );
    setCursor(editor, 3);
    pressKey(editor, 'Escape');
    for (const key of ['y', 'y', 'p']) pressKey(editor, key);

    expect(editor.getJSON()).toMatchObject({
      type: 'doc',
      content: [
        { type: 'bulletList', content: [listItem('alpha'), listItem('alpha'), listItem('beta')] },
      ],
    });
    const $head = editor.state.doc.resolve(editor.state.selection.head);
    expect($head.parent.textContent).toBe('alpha');
    expect($head.parentOffset).toBe(0);
  });

  it('pastes a yanked list item before the cursor item with P', () => {
    const editor = track(
      createTestEditor(
        {
          type: 'doc',
          content: [{ type: 'bulletList', content: [listItem('alpha'), listItem('beta')] }],
        },
        true,
        LIST_EXTENSIONS,
      ),
    );
    setCursor(editor, 3);
    pressKey(editor, 'Escape');
    for (const key of ['y', 'y']) pressKey(editor, key);
    setCursor(editor, 12);
    pressKey(editor, 'P');

    expect(editor.getJSON()).toMatchObject({
      type: 'doc',
      content: [
        { type: 'bulletList', content: [listItem('alpha'), listItem('alpha'), listItem('beta')] },
      ],
    });
    const $head = editor.state.doc.resolve(editor.state.selection.head);
    expect($head.parent.textContent).toBe('alpha');
    expect($head.parentOffset).toBe(0);
    expect($head.index($head.depth - 2)).toBe(1);
  });

  it('pastes a yanked list item as a new list after a plain paragraph and keeps list attributes', () => {
    const editor = track(
      createTestEditor(
        {
          type: 'doc',
          content: [
            {
              type: 'orderedList',
              attrs: { start: 3, marker: ')' },
              content: [listItem('alpha'), listItem('beta')],
            },
            { type: 'paragraph', content: [{ type: 'text', text: 'tail' }] },
          ],
        },
        true,
        LIST_EXTENSIONS,
      ),
    );
    setCursor(editor, 3);
    pressKey(editor, 'Escape');
    for (const key of ['y', 'y']) pressKey(editor, key);
    setCursor(editor, editor.state.doc.content.size - 1);
    pressKey(editor, 'p');

    expect(editor.getJSON()).toMatchObject({
      type: 'doc',
      content: [
        {
          type: 'orderedList',
          attrs: { start: 3, marker: ')' },
          content: [listItem('alpha'), listItem('beta')],
        },
        { type: 'paragraph', content: [{ type: 'text', text: 'tail' }] },
        {
          type: 'orderedList',
          attrs: { start: 3, marker: ')' },
          content: [listItem('alpha')],
        },
      ],
    });
  });

  it('keeps the original ordinal when a yanked ordered list item is pasted as a new list', () => {
    const editor = track(
      createTestEditor(
        {
          type: 'doc',
          content: [
            {
              type: 'orderedList',
              attrs: { start: 3, marker: ')' },
              content: [listItem('alpha'), listItem('beta')],
            },
            { type: 'paragraph', content: [{ type: 'text', text: 'tail' }] },
          ],
        },
        true,
        LIST_EXTENSIONS,
      ),
    );
    setCursor(editor, 12);
    pressKey(editor, 'Escape');
    for (const key of ['y', 'y']) pressKey(editor, key);
    setCursor(editor, editor.state.doc.content.size - 1);
    pressKey(editor, 'p');

    expect(editor.getJSON()).toMatchObject({
      type: 'doc',
      content: [
        {
          type: 'orderedList',
          attrs: { start: 3, marker: ')' },
          content: [listItem('alpha'), listItem('beta')],
        },
        { type: 'paragraph', content: [{ type: 'text', text: 'tail' }] },
        {
          type: 'orderedList',
          attrs: { start: 4, marker: ')' },
          content: [listItem('beta')],
        },
      ],
    });
  });

  it('keeps the nested list of the cursor item when pasting a sibling after it', () => {
    const nestedItem = {
      type: 'listItem',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'beta' }] },
        { type: 'bulletList', content: [listItem('beta1')] },
      ],
    };
    const editor = track(
      createTestEditor(
        {
          type: 'doc',
          content: [{ type: 'bulletList', content: [listItem('alpha'), nestedItem] }],
        },
        true,
        LIST_EXTENSIONS,
      ),
    );
    setCursor(editor, 3);
    pressKey(editor, 'Escape');
    for (const key of ['y', 'y']) pressKey(editor, key);
    setCursor(editor, 12);
    pressKey(editor, 'p');

    expect(editor.getJSON()).toMatchObject({
      type: 'doc',
      content: [
        { type: 'bulletList', content: [listItem('alpha'), nestedItem, listItem('alpha')] },
      ],
    });
  });

  it('restores an atom chip pasted into another editor with its own schema', () => {
    const source = track(createTestEditor({ type: 'doc', content: [mentionParagraph()] }, true));
    const target = track(createTestEditor('<p>other</p>', true));
    expect(source.schema).not.toBe(target.schema);

    setCursor(source, 1);
    pressKey(source, 'Escape');
    pressKey(source, 'w');
    pressKey(source, 'x');
    setCursor(target, 1);
    pressKey(target, 'Escape');
    pressKey(target, 'P');

    const chips: Array<Record<string, unknown>> = [];
    target.state.doc.descendants((node) => {
      if (node.type.name === 'testMention') chips.push(node.attrs);
    });
    expect(chips).toEqual([{ label: '@app.ts', path: '/src/app.ts' }]);
    expect(docPlainText(target)).toBe('@app.tsother');
  });

  it('falls back to plain text when the destination editor lacks the yanked node type', () => {
    const source = track(createTestEditor({ type: 'doc', content: [mentionParagraph()] }, true));
    const target = track(
      new Editor({
        extensions: [
          Document,
          Paragraph,
          Text,
          HardBreak,
          History,
          ComposerVimExtension.configure({ enabled: true }),
        ],
        content: '<p>other</p>',
      }),
    );

    setCursor(source, 1);
    pressKey(source, 'Escape');
    pressKey(source, 'w');
    pressKey(source, 'x');
    setCursor(target, 1);
    pressKey(target, 'Escape');
    pressKey(target, 'P');

    expect(target.getJSON()).toMatchObject({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: '@app.tsother' }] }],
    });
  });

  it('records one throttled controlled diagnostic without content when a paste falls back', () => {
    const logToMain = vi.fn();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    Object.defineProperty(window, 'electronAPI', {
      value: { logToMain },
      configurable: true,
      writable: true,
    });

    try {
      const source = track(createTestEditor({ type: 'doc', content: [mentionParagraph()] }, true));
      const target = track(
        new Editor({
          extensions: [
            Document,
            Paragraph,
            Text,
            HardBreak,
            History,
            ComposerVimExtension.configure({ enabled: true }),
          ],
          content: '<p>other</p>',
        }),
      );

      setCursor(source, 1);
      pressKey(source, 'Escape');
      pressKey(source, 'w');
      pressKey(source, 'x');
      setCursor(target, 1);
      pressKey(target, 'Escape');
      pressKey(target, 'P');
      pressKey(target, 'P');

      expect(logToMain).toHaveBeenCalledTimes(1);
      const [level, scope, message] = logToMain.mock.calls[0] as [string, string, string];
      expect(level).toBe('warn');
      expect(scope).toBe('composer-vim');
      expect(message).toContain('composer-vim-paste');
      expect(message).toContain('clone-nodes');
      expect(message).toContain('SCHEMA_CLONE_FAILED');
      expect(message).not.toContain('@app.ts');
      expect(message).not.toContain('/src/app.ts');
    } finally {
      warnSpy.mockRestore();
      delete (window as { electronAPI?: unknown }).electronAPI;
    }
  });
});
