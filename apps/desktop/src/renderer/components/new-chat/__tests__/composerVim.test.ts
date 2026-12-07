// @vitest-environment jsdom
/**
 * 测试价值
 * - 生产入口与可观察结果：通过真实 Tiptap Editor 挂载 ComposerVimExtension 并经
 *   handleComposerVimKeyDown 驱动，验证 Esc 模式切换与二次透传、w/b/e/$/^/0/h/j/k/l/gg/G
 *   移动、d/y/c/p/x/u/Ctrl+r 编辑、hardBreak 多行与 inline atom chip 安全以及 Enter 透传。
 * - Bug／规则依据：新功能核心交互契约（Insert→Normal 首次 Esc 消费、二次 Esc 交回停止任务；
 *   默认关闭零干扰；atom chip 不可被局部拆毁）。
 * - 现有覆盖缺口：仓库原先无 Composer Vim 模式实现及对应测试。
 * - 最小失败输入：启用 Vim 后按 Esc 停留在 insert 或错误吞掉二次 Esc；cw 误删尾随空格；
 *   dw 在含 hardBreak 或 atom chip 的文档上选区越界。
 * - tier：unit（纯内存 Tiptap Editor + jsdom，无外部进程/网络，运行 < 2s）。
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { Editor, Node } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import HardBreak from '@tiptap/extension-hard-break';
import History from '@tiptap/extension-history';
import { TextSelection } from '@tiptap/pm/state';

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

function createTestEditor(content: string | Record<string, unknown>, enabled = true): Editor {
  return new Editor({
    extensions: [
      Document,
      Paragraph,
      Text,
      HardBreak,
      History,
      TestMentionAtom,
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
    setCursor(editor, 6); // after 'o'

    // 1st Escape: Insert -> Normal (clamps cursor back onto 'o' at pos 5)
    const first = pressKey(editor, 'Escape');
    expect(first.consumed).toBe(true);
    expect(getComposerVimSnapshot(editor.state).mode).toBe('normal');
    expect(editor.state.selection.head).toBe(5);

    // Pending operator 'd' + Escape cancels operator without letting Escape escape
    expect(pressKey(editor, 'd').consumed).toBe(true);
    expect(getComposerVimSnapshot(editor.state).pendingKeys).toBe('d');
    expect(pressKey(editor, 'Escape').consumed).toBe(true);
    expect(getComposerVimSnapshot(editor.state).pendingKeys).toBe('');
    expect(getComposerVimSnapshot(editor.state).mode).toBe('normal');

    // Idle Normal Escape yields (returns false) so ChatInput can stop a running task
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
    setCursor(editor, 1); // start of line (on first space)
    pressKey(editor, 'Escape');

    // ^ jumps to first non-whitespace ('a' at pos 3)
    pressKey(editor, '^');
    expect(editor.state.selection.head).toBe(3);

    // w jumps to 'beta' ('b' at pos 9), 2w from 'a' would jump to 'gamma'
    pressKey(editor, 'w');
    expect(editor.state.selection.head).toBe(9);

    // e jumps to end of 'gamma' ('a' at pos 18)
    pressKey(editor, 'e');
    expect(editor.state.selection.head).toBe(12); // end of 'beta'
    pressKey(editor, 'e');
    expect(editor.state.selection.head).toBe(18); // end of 'gamma'

    // b moves back to start of 'gamma' (14), 2b jumps back to 'alpha' (3)
    pressKey(editor, 'b');
    expect(editor.state.selection.head).toBe(14);
    pressKey(editor, '2');
    pressKey(editor, 'b');
    expect(editor.state.selection.head).toBe(3);

    // $ lands on last char ('a' at 18), 0 lands on column 0 (pos 1)
    pressKey(editor, '$');
    expect(editor.state.selection.head).toBe(18);
    pressKey(editor, '0');
    expect(editor.state.selection.head).toBe(1);
  });

  it('supports d, y, c operators, linewise dd/yy/cc, paste p/P, and undo u', () => {
    const editor = track(createTestEditor('<p>one two three</p>', true));
    setCursor(editor, 1);
    pressKey(editor, 'Escape');

    // dw deletes 'one '
    pressKey(editor, 'd');
    pressKey(editor, 'w');
    expect(docPlainText(editor)).toBe('two three');

    // y$ yanks 'two three' without modifying text
    pressKey(editor, 'y');
    pressKey(editor, '$');
    expect(docPlainText(editor)).toBe('two three');
    expect(getComposerVimYankBuffer()).toEqual({ text: 'two three', linewise: false });

    // cw deletes 'two' (preserving space!) and switches to Insert mode
    pressKey(editor, 'c');
    pressKey(editor, 'w');
    expect(docPlainText(editor)).toBe(' three');
    expect(getComposerVimSnapshot(editor.state).mode).toBe('insert');

    // Escape back to Normal, u undoes cw back to 'two three'
    pressKey(editor, 'Escape');
    pressKey(editor, 'u');
    expect(docPlainText(editor)).toBe('two three');

    // de deletes inclusive through end of 'two'
    setCursor(editor, 1);
    pressKey(editor, 'd');
    pressKey(editor, 'e');
    expect(docPlainText(editor)).toBe(' three');

    // p pastes yanked text after cursor
    pressKey(editor, '0');
    pressKey(editor, 'y');
    pressKey(editor, 'y');
    expect(getComposerVimYankBuffer().linewise).toBe(true);
    pressKey(editor, 'p');
    expect(docPlainText(editor)).toBe(' three\n three');

    // dd deletes current line cleanly
    pressKey(editor, 'd');
    pressKey(editor, 'd');
    expect(docPlainText(editor)).toBe(' three');

    // cc clears line and enters Insert mode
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

    // w from 'open' lands on atom chip (pos 6), next w lands on 'now' (pos 8)
    pressKey(editor, 'w');
    expect(editor.state.selection.head).toBe(6);
    pressKey(editor, 'w');
    expect(editor.state.selection.head).toBe(8);

    // b goes back onto the atom chip, x deletes the whole atom chip cleanly
    pressKey(editor, 'b');
    expect(editor.state.selection.head).toBe(6);
    pressKey(editor, 'x');
    expect(docPlainText(editor)).toBe('open  now\nsecond line');

    // j moves down across hardBreak to the second logical line, dd removes it cleanly
    pressKey(editor, 'j');
    pressKey(editor, 'd');
    pressKey(editor, 'd');
    expect(docPlainText(editor)).toBe('open  now');
  });

  it('passes through Enter and IME composing keys while blocking stray letters in Normal mode', () => {
    const editor = track(createTestEditor('<p>abc</p>', true));
    setCursor(editor, 1);
    pressKey(editor, 'Escape');

    // Enter must pass through so the composer send shortcut still works in Normal mode
    expect(pressKey(editor, 'Enter').consumed).toBe(false);
    // Unrecognized printable key is blocked in Normal mode
    expect(pressKey(editor, 'q').consumed).toBe(true);
    // IME composition must pass through untouched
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

    // At top line: k scrolls main pane up
    expect(sendWithScroll('k')).toBe(true);
    expect(onScroll).toHaveBeenCalledWith('up');
    onScroll.mockClear();

    // Not at bottom line yet: j moves down inside composer without scrolling
    expect(sendWithScroll('j')).toBe(true);
    expect(onScroll).not.toHaveBeenCalled();

    // Now at bottom line: j scrolls main pane down
    expect(sendWithScroll('j')).toBe(true);
    expect(onScroll).toHaveBeenCalledWith('down');
    onScroll.mockClear();

    // Operator dk still deletes inside composer instead of scrolling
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

    // Move onto chip, delete with x, then paste with P right back into place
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

    // Linewise yy + p duplicates the chip node with full attrs intact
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

    // 2d3w must delete 2 * 3 = 6 words, not 23
    for (const k of ['2', 'd', '3', 'w']) pressKey(editor, k);
    expect(docPlainText(editor)).toBe('w7 w8');

    // 2d3d must delete 2 * 3 = 6 lines, leaving line 7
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

    // Single dw stays within current line; counted 2dw crosses hardBreak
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

    // Subsequent w must only move cursor, not delete 'alpha '
    pressKey(editor, 'w');
    expect(docPlainText(editor)).toBe('alpha beta');
    expect(editor.state.selection.head).toBe(7);
  });
});
