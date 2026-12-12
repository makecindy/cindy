// @vitest-environment jsdom
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { Editor, Node } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import HardBreak from '@tiptap/extension-hard-break';
import History from '@tiptap/extension-history';
import { TextSelection } from '@tiptap/pm/state';

import { ComposerBulletList, ComposerListItem, ComposerOrderedList } from '../ComposerListNodes';
import {
  ComposerVimExtension,
  _resetComposerVimYankBufferForTests,
  getComposerVimSnapshot,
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
      ComposerVimExtension.configure({ enabled }),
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
  editor.view.dispatch(
    editor.state.tr.setSelection(TextSelection.create(editor.state.doc, pos)),
  );
}

function docPlainText(editor: Editor): string {
  return editor.state.doc.textBetween(0, editor.state.doc.content.size, '\n', (node) =>
    node.type.name === 'hardBreak' ? '\n' : node.type.name === 'testMention' ? String(node.attrs.label) : '',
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

  it('passes through Enter and IME composing keys while blocking stray letters in Normal mode', () => {
    const editor = track(createTestEditor('<p>abc</p>', true));
    setCursor(editor, 1);
    pressKey(editor, 'Escape');

    expect(pressKey(editor, 'Enter').consumed).toBe(false);
    expect(pressKey(editor, 'q').consumed).toBe(true);
    expect(pressKey(editor, 'w', { isComposing: true }).consumed).toBe(false);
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
      content: [{ type: 'bulletList', content: [listItem('alpha'), nestedItem, listItem('alpha')] }],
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
});
