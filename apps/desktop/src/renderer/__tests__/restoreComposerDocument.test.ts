// @vitest-environment jsdom
import { Editor, Extension, Mark, Node, type JSONContent } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import History from '@tiptap/extension-history';
import { undoDepth, redoDepth } from '@tiptap/pm/history';
import { AllSelection, Plugin, PluginKey } from '@tiptap/pm/state';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CjkPunctDecoration } from '../components/new-chat/CjkPunctDecoration';
import { ComposerListIndentDecoration } from '../components/new-chat/ComposerListIndentDecoration';
import {
  ComposerVimExtension,
  getComposerVimSnapshot,
  handleComposerVimKeyDown,
  setComposerVimEnabled,
} from '../components/new-chat/composerVim';
import { restoreComposerDocument } from '../components/new-chat/restoreComposerDocument';

const TestMark = Mark.create({ name: 'testMark', renderHTML: () => ['strong', 0] });
const TestFileChip = Node.create({
  name: 'mentionChip',
  group: 'inline',
  inline: true,
  atom: true,
  addAttributes() {
    return {
      kind: { default: 'file' },
      label: { default: '' },
      path: { default: '' },
    };
  },
  parseHTML() {
    return [{ tag: 'span[data-test-file-chip]' }];
  },
  renderHTML({ HTMLAttributes }) {
    return ['span', { 'data-test-file-chip': '1', ...HTMLAttributes }, HTMLAttributes.label];
  },
});
const testRosterKey = new PluginKey<string[]>('testRoster');
const TestRosterExtension = Extension.create({
  name: 'testRoster',
  addProseMirrorPlugins() {
    return [
      new Plugin<string[]>({
        key: testRosterKey,
        state: {
          init: () => [],
          apply(tr, prev) {
            const next = tr.getMeta(testRosterKey) as string[] | undefined;
            return next ?? prev;
          },
        },
      }),
    ];
  },
});

const editors: Editor[] = [];
afterEach(() => { for (const editor of editors.splice(0)) editor.destroy(); });
function create(content = '<p></p>') {
  const editor = new Editor({ extensions: [Document, Paragraph, Text, History, TestMark], content, parseOptions: { preserveWhitespace: 'full' } });
  editors.push(editor);
  return editor;
}
function createRich(content: string | JSONContent = '<p></p>', vimEnabled = false) {
  const editor = new Editor({
    extensions: [
      Document,
      Paragraph,
      Text,
      History,
      TestMark,
      TestFileChip,
      TestRosterExtension,
      ComposerVimExtension.configure({ enabled: vimEnabled }),
    ],
    content,
    parseOptions: { preserveWhitespace: 'full' },
  });
  editors.push(editor);
  return editor;
}
function pressVimKey(editor: Editor, key: string, init: Partial<KeyboardEventInit> = {}) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  return handleComposerVimKeyDown(editor.view, event, { editor });
}
const taskADraft: JSONContent = {
  type: 'doc',
  content: [{
    type: 'paragraph',
    content: [
      { type: 'text', text: 'Task A private note ' },
      { type: 'mentionChip', attrs: { kind: 'file', label: 'contract.docx', path: 'docs/contract.docx' } },
    ],
  }],
};
const taskBDraft: JSONContent = {
  type: 'doc',
  content: [{
    type: 'paragraph',
    content: [
      { type: 'text', text: 'Fix login page ' },
      { type: 'mentionChip', attrs: { kind: 'file', label: 'login.tsx', path: 'src/login.tsx' } },
    ],
  }],
};
describe('empty composer task switch', () => {
  it.each([undefined, { type: 'doc', content: [{ type: 'paragraph' }] }])('skips untouched empty replacement %j', (draft) => {
    const editor = create();
    const transaction = vi.fn(); editor.on('transaction', transaction);
    for (let i = 0; i < 6; i++) restoreComposerDocument(editor, draft);
    expect(transaction).not.toHaveBeenCalled();
    expect(undoDepth(editor.state)).toBe(0);
  });
  it.each(['<p>text</p>', '<p> </p>', '<p></p><p></p>'])('resets noncanonical content %s', (content) => {
    const editor = create(content);
    const transaction = vi.fn(); editor.on('transaction', transaction);
    restoreComposerDocument(editor);
    expect(transaction).toHaveBeenCalled();
    expect(editor.state.doc.eq(editor.schema.topNodeType.createAndFill()!)).toBe(true);
  });
  it.each(['undo', 'redo'] as const)('retains the reset when %s history exists', (kind) => {
    const editor = create();
    editor.commands.insertContent('text');
    if (kind === 'redo') editor.commands.undo();
    else editor.commands.clearContent();
    expect((kind === 'undo' ? undoDepth : redoDepth)(editor.state)).toBeGreaterThan(0);
    expect(editor.state.doc.textContent).toBe('');
    const transaction = vi.fn(); editor.on('transaction', transaction);
    restoreComposerDocument(editor);
    expect(transaction).toHaveBeenCalled();
  });
  it.each(['selection', 'marks', 'composing'])('retains the reset for %s state', (kind) => {
    const editor = create();
    if (kind === 'selection') editor.view.dispatch(editor.state.tr.setSelection(new AllSelection(editor.state.doc)));
    if (kind === 'marks') editor.view.dispatch(editor.state.tr.addStoredMark(editor.schema.marks.testMark.create()));
    if (kind === 'composing') vi.spyOn(editor.view, 'composing', 'get').mockReturnValue(true);
    const transaction = vi.fn(); editor.on('transaction', transaction);
    restoreComposerDocument(editor);
    expect(transaction).toHaveBeenCalled();
  });
  it('restores nonempty and noncanonical target drafts', () => {
    for (const content of [
      { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'draft' }] }] },
      { type: 'doc', content: [{ type: 'paragraph' }, { type: 'paragraph' }] },
    ]) {
      const editor = create();
      restoreComposerDocument(editor, content);
      expect(editor.state.doc.eq(editor.schema.nodeFromJSON(content))).toBe(true);
    }
  });
  it('retains the reset for voice and other explicit transition state', () => {
    const editor = create();
    const transaction = vi.fn(); editor.on('transaction', transaction);
    restoreComposerDocument(editor, undefined, true);
    expect(transaction).toHaveBeenCalled();
  });
});

describe('cross-task undo/redo isolation', () => {
  it.each([undefined, { type: 'doc', content: [{ type: 'paragraph' }] }])(
    'clears previous task undo history when switching to empty target draft %j',
    (emptyTarget) => {
      const editor = createRich('<p></p>', true);
      editor.commands.insertContent(taskADraft.content!);
      expect(undoDepth(editor.state)).toBeGreaterThan(0);

      const onUpdate = vi.fn();
      editor.on('update', onUpdate);
      restoreComposerDocument(editor, emptyTarget);
      expect(onUpdate).toHaveBeenCalledTimes(1);
      expect(undoDepth(editor.state)).toBe(0);
      expect(redoDepth(editor.state)).toBe(0);

      onUpdate.mockClear();
      expect(editor.commands.undo()).toBe(false);
      pressVimKey(editor, 'Escape');
      pressVimKey(editor, 'u');
      expect(onUpdate).not.toHaveBeenCalled();
      expect(editor.state.doc.eq(editor.schema.topNodeType.createAndFill()!)).toBe(true);
      expect(JSON.stringify(editor.getJSON())).not.toContain('contract.docx');
    },
  );

  it('clears previous task undo history when switching to a task with an existing draft', () => {
    const editor = createRich('<p></p>', true);
    editor.commands.insertContent(taskADraft.content!);
    expect(undoDepth(editor.state)).toBeGreaterThan(0);

    const onUpdate = vi.fn();
    editor.on('update', onUpdate);
    restoreComposerDocument(editor, taskBDraft);
    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(undoDepth(editor.state)).toBe(0);
    expect(redoDepth(editor.state)).toBe(0);

    onUpdate.mockClear();
    expect(editor.commands.undo()).toBe(false);
    pressVimKey(editor, 'Escape');
    pressVimKey(editor, 'u');
    expect(onUpdate).not.toHaveBeenCalled();
    expect(editor.state.doc.eq(editor.schema.nodeFromJSON(taskBDraft))).toBe(true);
    expect(JSON.stringify(editor.getJSON())).not.toContain('Task A private note');
    expect(JSON.stringify(editor.getJSON())).not.toContain('contract.docx');
  });

  it('keeps undo and redo bounded to new edits inside the target task', () => {
    const editor = createRich('<p></p>', true);
    editor.commands.insertContent(taskADraft.content!);
    restoreComposerDocument(editor, taskBDraft);

    editor.commands.focus('end');
    editor.commands.insertContent(' and signup');
    expect(editor.getText()).toContain('Fix login page');
    expect(editor.getText()).toContain('and signup');
    expect(undoDepth(editor.state)).toBeGreaterThan(0);

    expect(editor.commands.undo()).toBe(true);
    expect(editor.state.doc.eq(editor.schema.nodeFromJSON(taskBDraft))).toBe(true);
    expect(editor.commands.undo()).toBe(false);
    pressVimKey(editor, 'Escape');
    pressVimKey(editor, 'u');
    expect(editor.state.doc.eq(editor.schema.nodeFromJSON(taskBDraft))).toBe(true);
    expect(JSON.stringify(editor.getJSON())).not.toContain('Task A private note');

    expect(editor.commands.redo()).toBe(true);
    expect(editor.getText()).toContain('and signup');

    pressVimKey(editor, 'u');
    expect(editor.state.doc.eq(editor.schema.nodeFromJSON(taskBDraft))).toBe(true);
    pressVimKey(editor, 'r', { ctrlKey: true });
    expect(editor.getText()).toContain('and signup');
  });

  it('clears redo history from an undone previous task draft', () => {
    const editor = createRich();
    editor.commands.insertContent(taskADraft.content!);
    expect(editor.commands.undo()).toBe(true);
    expect(redoDepth(editor.state)).toBeGreaterThan(0);

    restoreComposerDocument(editor);
    expect(undoDepth(editor.state)).toBe(0);
    expect(redoDepth(editor.state)).toBe(0);
    expect(editor.commands.redo()).toBe(false);
    expect(editor.state.doc.eq(editor.schema.topNodeType.createAndFill()!)).toBe(true);
  });

  it('preserves live Vim enabled state and other plugin state across history reset', () => {
    const editor = createRich('<p></p>', false);
    setComposerVimEnabled(editor.view, true);
    editor.view.dispatch(editor.state.tr.setMeta(testRosterKey, ['deploy', 'review']));
    editor.commands.insertContent(taskADraft.content!);

    const onUpdate = vi.fn();
    editor.on('update', onUpdate);
    restoreComposerDocument(editor, taskBDraft);

    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(undoDepth(editor.state)).toBe(0);
    expect(redoDepth(editor.state)).toBe(0);
    expect(getComposerVimSnapshot(editor.state).enabled).toBe(true);
    expect(testRosterKey.getState(editor.state)).toEqual(['deploy', 'review']);
  });

  it('resumes CJK punctuation and list indent decorations when switching drafts right after compositionend', () => {
    vi.useFakeTimers();
    try {
      const editor = new Editor({
        extensions: [
          Document,
          Paragraph,
          Text,
          History,
          CjkPunctDecoration,
          ComposerListIndentDecoration,
        ],
        content: '<p>旧草稿</p>',
        parseOptions: { preserveWhitespace: 'full' },
      });
      editors.push(editor);

      editor.view.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      editor.view.dispatch(
        editor.state.tr.insertText('中', editor.state.doc.content.size - 1).setMeta('composition', 1),
      );
      editor.view.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));

      restoreComposerDocument(editor, {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: '1. 《新草稿》' }] }],
      });
      expect(undoDepth(editor.state)).toBe(0);
      expect(redoDepth(editor.state)).toBe(0);
      expect(editor.commands.undo()).toBe(false);

      vi.runOnlyPendingTimers();
      expect(editor.view.dom.querySelector('.composer-list-block-indent')?.textContent).toBe(
        '1. 《新草稿》',
      );
      expect(editor.view.dom.querySelectorAll('span[style*="font-family"]').length).toBeGreaterThan(
        0,
      );

      editor.commands.focus('end');
      editor.commands.insertContent('，继续编辑');
      expect(editor.view.dom.querySelector('.composer-list-block-indent')?.textContent).toBe(
        '1. 《新草稿》，继续编辑',
      );
      expect(editor.view.dom.querySelectorAll('span[style*="font-family"]').length).toBeGreaterThan(
        2,
      );
    } finally {
      vi.useRealTimers();
    }
  });
});
