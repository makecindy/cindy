// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { Editor, Node } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import HardBreak from '@tiptap/extension-hard-break';
import { AllSelection, TextSelection } from '@tiptap/pm/state';

import {
  ComposerBulletList,
  ComposerListItem,
  ComposerOrderedList,
  handleComposerListEnter,
  handleComposerTextPaste,
  handleStructuredListBackspace,
  handleStructuredListBreak,
  isTopLevelBlockSelection,
  isTrailingEmptyTopLevelParagraph,
  promoteTrailingPlainListParagraph,
} from '@/components/new-chat/ComposerListNodes';
import {
  serializeEditorContent,
  serializeEditorSlice,
  transformComposerCopiedSlice,
} from '@/components/new-chat/composerContentSerialization';
import { parseChatQuoteSegments } from '@/lib/chatQuotes';
import { COMPOSER_QUOTE_NODE_TYPE } from '@/lib/composerQuoteDocument';
import { normalizeComposerDocumentJSON, plainTextToComposerDocument } from '@/lib/composerListDocument';

const TestMentionChip = Node.create({
  name: 'mentionChip',
  inline: true,
  group: 'inline',
  atom: true,
  addAttributes() {
    return {
      kind: { default: 'file' },
      label: { default: '' },
      path: { default: '' },
      titled: { default: false },
      agentText: { default: undefined },
      agentTextTruncated: { default: undefined },
      sourceLabel: { default: undefined },
      sourceDescription: { default: undefined },
    };
  },
  renderHTML({ HTMLAttributes }) {
    return ['span', HTMLAttributes];
  },
});

const TestPastedTextChip = Node.create({
  name: 'pastedTextChip',
  inline: true,
  group: 'inline',
  atom: true,
  addAttributes() {
    return {
      text: { default: '' },
      display: { default: '' },
    };
  },
  renderHTML({ HTMLAttributes }) {
    return ['span', HTMLAttributes];
  },
});

const TestQuote = Node.create({
  name: COMPOSER_QUOTE_NODE_TYPE,
  inline: true,
  group: 'inline',
  atom: true,
  addAttributes() {
    return {
      text: { default: '' },
      sourcePath: { default: null },
      startLine: { default: null },
      endLine: { default: null },
    };
  },
  renderHTML({ HTMLAttributes }) {
    return ['span', HTMLAttributes];
  },
});

const editors: Editor[] = [];

function makeEditor(content?: Record<string, unknown>): Editor {
  const editor = new Editor({
    element: document.createElement('div'),
    extensions: [
      Document,
      Paragraph,
      Text,
      ComposerListItem,
      ComposerBulletList,
      ComposerOrderedList,
      HardBreak,
      TestMentionChip,
      TestPastedTextChip,
      TestQuote,
    ],
    content: content ?? { type: 'doc', content: [{ type: 'paragraph' }] },
  });
  editors.push(editor);
  return editor;
}

function typeThroughInputRules(editor: Editor, text: string): void {
  for (const character of text) {
    const { from, to } = editor.state.selection;
    const handled =
      editor.view.someProp('handleTextInput', (handler) =>
        handler(editor.view, from, to, character, () =>
          editor.state.tr.insertText(character, from, to),
        ),
      ) === true;
    if (!handled) {
      editor.view.dispatch(editor.state.tr.insertText(character, from, to));
    }
  }
}

function selectDocumentEnd(editor: Editor): void {
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.atEnd(editor.state.doc)));
}

afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
});

describe('structured list clipboard', () => {
  function numberedEditor(marker = '、') {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'orderedList',
          attrs: { start: 1, marker, separator: marker === '、' ? '' : ' ' },
          content: ['111222333', '444555666', '777888999'].map((text) => ({
            type: 'listItem',
            content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
          })),
        },
      ],
    });
    return withClipboard(editor);
  }

  function withClipboard(editor: Editor) {
    editor.view.setProps({
      transformCopied: transformComposerCopiedSlice,
      clipboardTextSerializer: (slice) => serializeEditorSlice(editor, slice),
    });
    const starts: number[] = [];
    editor.state.doc.descendants((node, pos) => {
      if (node.isText) starts.push(pos);
    });
    return { editor, starts };
  }

  function copy(editor: Editor, from: number, to: number) {
    editor.commands.setTextSelection({ from, to });
    const { dom, text } = editor.view.serializeForClipboard(editor.state.selection.content());
    return { html: dom.innerHTML, text };
  }

  function paste(editor: Editor, { html, text }: { html?: string; text: string }) {
    editor.view.setProps({
      handlePaste: (view, _event, slice) => handleComposerTextPaste(view, text, html, slice),
    });
    const event = new Event('paste') as ClipboardEvent;
    if (html) editor.view.pasteHTML(html, event);
    else editor.view.pasteText(text, event);
  }

  it('pastes the selected suffix without the source ordinal into another row', () => {
    const { editor, starts } = numberedEditor();
    const clipboard = copy(editor, starts[0] + 6, starts[0] + 9);
    expect(clipboard.text).toBe('333');
    expect(clipboard.html).not.toContain('<ol');
    editor.commands.setTextSelection(starts[1] + 9);
    paste(editor, clipboard);
    expect(serializeEditorContent(editor).text).toBe('1、111222333\n2、444555666333\n3、777888999');
  });

  it.each(['、', '.', ')'])('distinguishes a prefix from a whole row for %s', (marker) => {
    const { editor, starts } = numberedEditor(marker);
    expect(copy(editor, starts[1], starts[1] + 3).text).toBe('444');
    expect(copy(editor, starts[1], starts[1] + 9).text).toBe(
      `2${marker}${marker === '、' ? '' : ' '}444555666`,
    );
  });

  it('round-trips multiple rows into a list selection without duplicating markers', () => {
    const { editor, starts } = numberedEditor();
    const clipboard = copy(editor, starts[1], starts[2] + 9);
    expect(clipboard.text).toBe('2、444555666\n3、777888999');
    paste(editor, clipboard);
    expect(editor.state.doc.firstChild?.childCount).toBe(3);
    expect(serializeEditorContent(editor).text).toBe('1、111222333\n2、444555666\n3、777888999');
  });

  it.each([
    ['ul', 0, '- AfooB'],
    ['ul', 1, '- Afoo\n- barB'],
    ['ol', 1, '1. Afoo\n2. barB'],
  ] as const)('merges copied bullets into a %s item through row %i', (tag, last, expected) => {
    const source = makeEditor();
    source.commands.setContent('<ul><li><p>foo</p></li><li><p>bar</p></li></ul>');
    const { starts } = withClipboard(source);
    const clipboard = copy(source, starts[0], source.state.doc.resolve(starts[last]).end());
    expect(clipboard.text).toBe(last === 0 ? '- foo' : '- foo\n- bar');
    const target = makeEditor();
    target.commands.setContent(`<${tag}><li><p>AB</p></li></${tag}>`);
    target.commands.setTextSelection(withClipboard(target).starts[0] + 1);
    paste(target, clipboard);
    target.state.doc.check();
    expect(serializeEditorContent(target).text).toBe(expected);
    expect(target.state.doc.firstChild?.childCount).toBe(last + 1);
  });

  it('preserves a copied bullet subtree in an empty composer', () => {
    const source = makeEditor();
    source.commands.setContent(
      '<ul data-marker="+"><li><p>parent</p><ul><li><p>child</p></li></ul></li></ul>',
    );
    const { starts } = withClipboard(source);
    const target = makeEditor();
    paste(target, copy(source, starts[0], source.state.doc.resolve(starts[1]).end()));
    target.state.doc.check();
    expect(target.getJSON()).toEqual(source.getJSON());
  });

  it('keeps every row when the slice contains the list items without their parent', () => {
    const { editor, starts } = numberedEditor();
    editor.commands.setTextSelection({ from: starts[1], to: starts[2] + 9 });
    const slice = editor.state.doc.slice(starts[1], starts[2] + 9);
    expect(serializeEditorSlice(editor, slice)).toBe('2、444555666\n3、777888999');
  });

  it('merges copied rows at the caret and continues the destination numbering', () => {
    const { editor, starts } = numberedEditor();
    const clipboard = copy(editor, starts[1], starts[2] + 9);
    editor.commands.setTextSelection(starts[0] + 3);
    paste(editor, clipboard);
    expect(serializeEditorContent(editor).text).toBe(
      '1、111444555666\n2、777888999222333\n3、444555666\n4、777888999',
    );
  });

  it('keeps the copied row boundaries in an empty composer', () => {
    const { editor, starts } = numberedEditor();
    const target = makeEditor();
    paste(target, copy(editor, starts[1], starts[2] + 9));
    expect(target.view.dom.querySelectorAll('ol > li')).toHaveLength(2);
    expect(serializeEditorContent(target).text).toBe('2、444555666\n3、777888999');
    expect(handleStructuredListBreak(target.view)).toBe(true);
    expect(serializeEditorContent(target).text).toBe('2、444555666\n3、777888999\n4、');
  });

  it.each([
    ['empty', 2, 2, '6) child'],
    ['all', 2, 3, '6) child\n7) third'],
    ['paragraph', 2, 4, '6) child\n7) third\n4. after'],
    ['empty', 0, 3, '3. first\n   5) prior\n   6) child\n   7) third'],
  ] as const)('pastes only selected list levels into %s (%i to %i)', (dest, start, end, expected) => {
    const source = makeEditor();
    source.commands.setContent(
      '<ol start="3"><li><p>first</p><ol start="5" data-marker=")">' +
        '<li><p>prior</p></li><li><p>child</p></li><li><p>third</p></li>' +
        '</ol></li><li><p>after</p></li></ol>',
    );
    const { starts } = withClipboard(source);
    const target = dest === 'all' ? numberedEditor().editor : makeEditor();
    if (dest === 'all') {
      target.view.dispatch(target.state.tr.setSelection(new AllSelection(target.state.doc)));
    } else if (dest === 'paragraph') {
      target.commands.setContent('<p>replace</p>');
      target.commands.setTextSelection({ from: 1, to: target.state.doc.content.size - 1 });
    }
    const clipboard = copy(source, starts[start], source.state.doc.resolve(starts[end]).end());
    expect(clipboard.text).toBe(expected);
    paste(target, clipboard);
    target.state.doc.check();
    expect(serializeEditorContent(target).text).toBe(expected);
    expect(target.state.doc.firstChild?.attrs.start).toBe(start === 0 ? 3 : 6);
  });

  it('drops every unselected ancestor above a nested CJK list', () => {
    const source = makeEditor();
    source.commands.setContent(
      '<ul><li><p>outer</p><ol><li><p>parent</p><ol start="8" data-marker="、">' +
        '<li><p>子项</p></li></ol></li></ol></li></ul>',
    );
    const { starts } = withClipboard(source);
    const target = makeEditor();
    paste(target, copy(source, starts[2], source.state.doc.resolve(starts[2]).end()));
    target.state.doc.check();
    expect(target.state.doc.firstChild?.type.name).toBe('orderedList');
    expect(serializeEditorContent(target).text).toBe('8、子项');
    expect(handleStructuredListBreak(target.view)).toBe(true);
    expect(serializeEditorContent(target).text).toBe('8、子项\n9、');
  });

  it('keeps the original marker and all three rows when copying a whole list', () => {
    const { editor } = numberedEditor();
    editor.view.dispatch(editor.state.tr.setSelection(new AllSelection(editor.state.doc)));
    const { dom, text } = editor.view.serializeForClipboard(editor.state.selection.content());
    const target = makeEditor();
    paste(target, { html: dom.innerHTML, text });
    expect(text).toBe('1、111222333\n2、444555666\n3、777888999');
    expect(target.getJSON()).toEqual(editor.getJSON());
  });

  it('replaces a whole document with structured rows and Windows line breaks', () => {
    const { editor } = numberedEditor();
    editor.view.dispatch(editor.state.tr.setSelection(new AllSelection(editor.state.doc)));
    paste(editor, { text: '2. a\r\n3. b' });
    expect(editor.view.dom.querySelectorAll('ol > li')).toHaveLength(2);
    expect(serializeEditorContent(editor).text).toBe('2. a\n3. b');
  });

  it.each([undefined, '<p>A</p><p></p><p>B</p>'])(
    'preserves blank lines inside a row (HTML: %s)',
    (html) => {
      const { editor, starts } = numberedEditor();
      editor.commands.setTextSelection(starts[1] + 3);
      paste(editor, { text: 'A\r\n\r\nB', html });
      expect(editor.view.dom.querySelectorAll('br:not(.ProseMirror-trailingBreak)')).toHaveLength(2);
      expect(serializeEditorContent(editor).text).toBe(
        '1、111222333\n2、444A\n  \n  B555666\n3、777888999',
      );
      expect(copy(editor, starts[1] + 3, starts[1] + 7).text).toBe('A\n\nB');
    },
  );
});

describe('composer structured list input rules', () => {
  it.each([
    {
      typed: '- ',
      listType: 'bulletList',
      attrs: {},
    },
    {
      typed: '• ',
      listType: 'bulletList',
      attrs: { marker: '•', separator: ' ' },
    },
    {
      typed: '1. ',
      listType: 'orderedList',
      attrs: { start: 1, marker: '.' },
    },
    {
      typed: '3) ',
      listType: 'orderedList',
      attrs: { start: 3, marker: ')' },
    },
    {
      typed: '10000000. ',
      listType: 'orderedList',
      attrs: { start: 10000000, marker: '.' },
    },
    {
      typed: '2、',
      listType: 'orderedList',
      attrs: { start: 2, marker: '、' },
    },
  ])('turns $typed into a $listType node', ({ typed, listType, attrs }) => {
    const editor = makeEditor();

    typeThroughInputRules(editor, typed);

    const list = editor.state.doc.firstChild;
    expect(list?.type.name).toBe(listType);
    expect(list?.attrs).toMatchObject(attrs);
    expect(list?.firstChild?.type.name).toBe('listItem');
    expect(list?.firstChild?.firstChild?.type.name).toBe('paragraph');
  });

  it('does not promote an indented marker to a top-level list', () => {
    const editor = makeEditor();

    typeThroughInputRules(editor, '  - ');

    expect(editor.state.doc.firstChild?.type.name).toBe('paragraph');
    expect(editor.state.doc.firstChild?.textContent).toBe('  - ');
  });

  it.each(['0. ', '0001. ', '123、', '324325、'])('keeps %s as plain text', (typed) => {
    const editor = makeEditor();

    typeThroughInputRules(editor, typed);

    expect(editor.state.doc.firstChild?.type.name).toBe('paragraph');
    expect(editor.state.doc.firstChild?.textContent).toBe(typed);
  });

  it('does not join an explicitly non-contiguous ordered marker with the preceding list', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'orderedList',
          attrs: { start: 1, marker: '.' },
          content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'first' }] }] }],
        },
        { type: 'paragraph' },
      ],
    });
    selectDocumentEnd(editor);

    typeThroughInputRules(editor, '3. ');

    expect(editor.state.doc.childCount).toBe(2);
    expect(editor.state.doc.firstChild?.type.name).toBe('orderedList');
    expect(editor.state.doc.firstChild?.childCount).toBe(1);
    expect(editor.state.doc.lastChild?.type.name).toBe('orderedList');
    expect(editor.state.doc.lastChild?.attrs.start).toBe(3);
  });

  it('reserves enough marker width for long ordered-list numbers', () => {
    const editor = makeEditor();

    typeThroughInputRules(editor, '123456. ');

    expect(editor.view.dom.querySelector('ol')?.getAttribute('data-marker-digits')).toBe('6');
  });

  it.each([
    {
      typed: '- ',
      listType: 'bulletList',
      attrs: {},
    },
    {
      typed: '1. ',
      listType: 'orderedList',
      attrs: { start: 1, marker: '.' },
    },
  ])(
    'turns $typed after a hard break into the same structured $listType',
    ({ typed, listType, attrs }) => {
      const editor = makeEditor({
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [{ type: 'text', text: 'intro' }, { type: 'hardBreak' }],
          },
        ],
      });
      selectDocumentEnd(editor);

      typeThroughInputRules(editor, typed);

      expect(editor.getJSON().content).toEqual([
        {
          type: 'paragraph',
          content: [{ type: 'text', text: 'intro' }],
        },
        {
          type: listType,
          ...(listType === 'bulletList'
            ? { attrs: { marker: '-', separator: ' ', ...attrs } }
            : listType === 'orderedList'
              ? { attrs: { separator: ' ', ...attrs } }
              : Object.keys(attrs).length > 0
                ? { attrs }
                : {}),
          content: [
            {
              type: 'listItem',
              content: [{ type: 'paragraph' }],
            },
          ],
        },
      ]);
    },
  );

  it.each([
    { afterIntro: false, existingItemText: '', followingText: '后面的正文' },
    { afterIntro: true, existingItemText: '第一项', followingText: '后面的正文' },
    { afterIntro: true, existingItemText: '', followingText: '' },
  ])('keeps the following line outside a list (afterIntro=$afterIntro, text=$followingText)', ({
    afterIntro,
    existingItemText,
    followingText,
  }) => {
    const intro = '说明';
    const firstItem = '第一项';
    const editor = makeEditor({
      type: 'doc',
      content: [{
        type: 'paragraph',
        content: [
          ...(afterIntro ? [{ type: 'text', text: intro }, { type: 'hardBreak' }] : []),
          ...(existingItemText ? [{ type: 'text', text: existingItemText }] : []),
          { type: 'hardBreak' },
          ...(followingText ? [{ type: 'text', text: followingText }] : []),
        ],
      }],
    });
    editor.commands.setTextSelection(afterIntro ? 2 + intro.length : 1);
    typeThroughInputRules(editor, '1、');
    if (existingItemText) {
      editor.commands.setTextSelection(editor.state.selection.from + existingItemText.length);
    } else {
      typeThroughInputRules(editor, firstItem);
    }
    const newline = () => handleComposerListEnter(
      editor.view,
      new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true }),
      'enter',
    );
    expect(newline()).toBe(true);
    typeThroughInputRules(editor, '第二项');
    expect(newline()).toBe(true);
    expect(newline()).toBe(true);

    const { doc, selection } = editor.state;
    const listIndex = afterIntro ? 1 : 0;
    expect(doc.child(listIndex).type.name).toBe('orderedList');
    expect(doc.child(listIndex).childCount).toBe(2);
    expect(doc.child(listIndex).firstChild?.textContent).toBe(firstItem);
    expect(selection.$from.depth).toBe(1);
    expect(selection.$from.parent.textContent).toBe('');
    expect(doc.lastChild?.type.name).toBe('paragraph');
    expect(doc.lastChild?.textContent).toBe(followingText);
    expect(doc.childCount).toBe(listIndex + 3);
  });

  it('continues structured lists on plain Enter in smart mode when multiline is active', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'first' }] }],
            },
          ],
        },
      ],
    });
    selectDocumentEnd(editor);

    const enter = new KeyboardEvent('keydown', { key: 'Enter' });
    expect(handleComposerListEnter(editor.view, enter, 'smart', false)).toBe(false);
    expect(handleComposerListEnter(editor.view, enter, 'smart', true)).toBe(true);
    expect(editor.state.doc.firstChild?.type.name).toBe('bulletList');
    expect(editor.state.doc.firstChild?.childCount).toBe(2);
  });

  it('turns a marker after an empty hard-break paragraph following a list into structure', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'orderedList',
          attrs: { start: 1, marker: '.' },
          content: [
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'item' }] }],
            },
          ],
        },
        {
          type: 'paragraph',
          content: [{ type: 'hardBreak' }],
        },
      ],
    });
    selectDocumentEnd(editor);

    typeThroughInputRules(editor, '1. 12e21ed');

    const list = editor.state.doc.lastChild;
    expect(list?.type.name).toBe('orderedList');
    expect(list?.attrs).toMatchObject({ start: 1, marker: '.' });
    expect(list?.lastChild?.textContent).toBe('12e21ed');
  });

  it('keeps markers literal after a hard break inside a fenced code block', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text: '```' }, { type: 'hardBreak' }],
        },
      ],
    });
    selectDocumentEnd(editor);

    typeThroughInputRules(editor, '1. ');

    expect(editor.state.doc.firstChild?.type.name).toBe('paragraph');
    expect(editor.state.doc.firstChild?.textContent).toBe('```1. ');
  });

  it('keeps hard-break markers literal after a preceding open fence', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: '```' }] },
        { type: 'paragraph', content: [{ type: 'hardBreak' }] },
      ],
    });
    selectDocumentEnd(editor);

    typeThroughInputRules(editor, '1. ');

    expect(editor.state.doc.lastChild?.type.name).toBe('paragraph');
    expect(editor.state.doc.lastChild?.textContent).toBe('1. ');
  });

  it('keeps ordinary list markers literal after a preceding open fence', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: '```' }] },
        { type: 'paragraph' },
      ],
    });
    selectDocumentEnd(editor);

    typeThroughInputRules(editor, '1. ');

    expect(editor.state.doc.lastChild?.type.name).toBe('paragraph');
    expect(editor.state.doc.lastChild?.textContent).toBe('1. ');
  });
});

describe('composer structured list keyboard commands', () => {
  it('splits a non-empty item and exits from the empty continuation item', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'orderedList',
          attrs: { start: 1, marker: '.' },
          content: [
            {
              type: 'listItem',
              content: [
                {
                  type: 'paragraph',
                  content: [{ type: 'text', text: 'first' }],
                },
              ],
            },
          ],
        },
      ],
    });
    selectDocumentEnd(editor);

    expect(handleStructuredListBreak(editor.view)).toBe(true);
    expect(editor.state.doc.firstChild?.childCount).toBe(2);
    expect(editor.state.selection.$from.parent.type.name).toBe('paragraph');
    expect(editor.state.selection.$from.parent.content.size).toBe(0);

    expect(handleStructuredListBreak(editor.view)).toBe(true);
    expect(editor.getJSON().content).toEqual([
      {
        type: 'orderedList',
        attrs: { start: 1, marker: '.', separator: ' ' },
        content: [
          {
            type: 'listItem',
            content: [
              {
                type: 'paragraph',
                content: [{ type: 'text', text: 'first' }],
              },
            ],
          },
        ],
      },
      { type: 'paragraph' },
    ]);
  });

  it('lifts an empty list item on Backspace', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [{ type: 'paragraph' }],
            },
          ],
        },
      ],
    });
    selectDocumentEnd(editor);

    expect(handleStructuredListBackspace(editor.view)).toBe(true);
    expect(editor.getJSON().content).toEqual([{ type: 'paragraph' }]);
  });

  it('does not lift a non-empty item from a later empty paragraph', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                {
                  type: 'paragraph',
                  content: [{ type: 'text', text: 'kept content' }],
                },
                { type: 'paragraph' },
              ],
            },
          ],
        },
      ],
    });
    selectDocumentEnd(editor);

    expect(handleStructuredListBackspace(editor.view)).toBe(false);
    expect(editor.state.doc.firstChild?.type.name).toBe('bulletList');
  });

  it('continues task syntax as an unchecked item and exits from an empty task', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                {
                  type: 'paragraph',
                  content: [{ type: 'text', text: '[x] completed' }],
                },
              ],
            },
          ],
        },
      ],
    });
    selectDocumentEnd(editor);

    expect(handleStructuredListBreak(editor.view)).toBe(true);
    const list = editor.state.doc.firstChild;
    expect(list?.childCount).toBe(2);
    expect(list?.lastChild?.textContent).toBe('[ ] ');
    expect(serializeEditorContent(editor).text).toBe('- [x] completed\n- [ ]');

    expect(handleStructuredListBreak(editor.view)).toBe(true);
    expect(editor.getJSON().content).toEqual([
      {
        type: 'bulletList',
        attrs: { marker: '-', separator: ' ' },
        content: [
          {
            type: 'listItem',
            content: [
              {
                type: 'paragraph',
                content: [{ type: 'text', text: '[x] completed' }],
              },
            ],
          },
        ],
      },
      { type: 'paragraph' },
    ]);
  });

  it('removes an empty task prefix before lifting on Backspace', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                {
                  type: 'paragraph',
                  content: [{ type: 'text', text: '[ ] ' }],
                },
              ],
            },
          ],
        },
      ],
    });
    selectDocumentEnd(editor);

    expect(handleStructuredListBackspace(editor.view)).toBe(true);
    expect(editor.getJSON().content).toEqual([{ type: 'paragraph' }]);
  });

  it('treats a whitespace-only CJK marker item as empty on break', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'orderedList',
          attrs: { start: 1, marker: '、', separator: '' },
          content: [
            {
              type: 'listItem',
              content: [
                {
                  type: 'paragraph',
                  content: [{ type: 'text', text: ' ' }],
                },
              ],
            },
          ],
        },
      ],
    });
    selectDocumentEnd(editor);

    expect(handleStructuredListBreak(editor.view)).toBe(true);
    expect(editor.getJSON().content).toEqual([{ type: 'paragraph' }]);
  });

  it('does not add a task prefix when splitting before the task marker', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                {
                  type: 'paragraph',
                  content: [{ type: 'text', text: '[x] hello' }],
                },
              ],
            },
          ],
        },
      ],
    });
    editor.commands.setTextSelection(3);

    expect(handleStructuredListBreak(editor.view)).toBe(true);
    expect(editor.getJSON().content).toEqual([
      {
        type: 'bulletList',
        attrs: { marker: '-', separator: ' ' },
        content: [
          { type: 'listItem', content: [{ type: 'paragraph' }] },
          {
            type: 'listItem',
            content: [{ type: 'paragraph', content: [{ type: 'text', text: '[x] hello' }] }],
          },
        ],
      },
    ]);
  });

  it('does not lift earlier content when the current paragraph only has a task prefix', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                {
                  type: 'paragraph',
                  content: [{ type: 'text', text: 'kept' }],
                },
                {
                  type: 'paragraph',
                  content: [{ type: 'text', text: '[ ] ' }],
                },
              ],
            },
          ],
        },
      ],
    });
    selectDocumentEnd(editor);

    expect(handleStructuredListBreak(editor.view)).toBe(false);
    expect(handleStructuredListBackspace(editor.view)).toBe(false);
    expect(editor.getJSON().content).toEqual([
      {
        type: 'bulletList',
        attrs: { marker: '-', separator: ' ' },
        content: [
          {
            type: 'listItem',
            content: [
              { type: 'paragraph', content: [{ type: 'text', text: 'kept' }] },
              { type: 'paragraph', content: [{ type: 'text', text: '[ ] ' }] },
            ],
          },
        ],
      },
    ]);
  });

  it('returns from an empty paragraph after a list to the final item on Backspace', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'orderedList',
          attrs: { start: 1, marker: '.' },
          content: [
            {
              type: 'listItem',
              content: [
                {
                  type: 'paragraph',
                  content: [{ type: 'text', text: 'first' }],
                },
              ],
            },
            {
              type: 'listItem',
              content: [
                {
                  type: 'paragraph',
                  content: [{ type: 'text', text: 'second' }],
                },
              ],
            },
          ],
        },
        { type: 'paragraph' },
      ],
    });
    selectDocumentEnd(editor);

    expect(handleStructuredListBackspace(editor.view)).toBe(true);
    expect(editor.state.doc.childCount).toBe(1);
    expect(editor.state.doc.firstChild?.childCount).toBe(2);
    expect(editor.state.selection.$from.parent.textContent).toBe('second');
    expect(editor.state.selection.$from.parentOffset).toBe('second'.length);
  });
});

describe('composer live plain-list promotion', () => {
  it('recognizes only the trailing empty top-level paragraph as a list-paste boundary', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'before' }] },
        { type: 'paragraph' },
      ],
    });

    editor.commands.setTextSelection(2);
    expect(isTrailingEmptyTopLevelParagraph(editor.view)).toBe(false);

    selectDocumentEnd(editor);
    expect(isTrailingEmptyTopLevelParagraph(editor.view)).toBe(true);
  });

  it('recognizes a whole top-level paragraph selection for structured paste', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'replace me' }] }],
    });
    editor.commands.setTextSelection({ from: 1, to: 11 });

    expect(isTopLevelBlockSelection(editor.view)).toBe(true);
  });

  it('promotes a trailing pasted row beside an existing structured list', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'orderedList',
          attrs: { start: 1, marker: '.' },
          content: [
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'first' }] }],
            },
          ],
        },
        {
          type: 'paragraph',
          content: [{ type: 'text', text: '1. 12e21ed' }],
        },
      ],
    });
    selectDocumentEnd(editor);

    expect(promoteTrailingPlainListParagraph(editor.view)).toBe(true);

    const list = editor.state.doc.lastChild;
    expect(list?.type.name).toBe('orderedList');
    expect(list?.lastChild?.textContent).toBe('12e21ed');
    expect(editor.state.doc.textContent).not.toContain('1. 12e21ed');
  });

  it('leaves decimal text as a paragraph', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'parent' }] },
        {
          type: 'paragraph',
          content: [{ type: 'text', text: '3.14159' }],
        },
      ],
    });
    selectDocumentEnd(editor);

    expect(promoteTrailingPlainListParagraph(editor.view)).toBe(false);
    expect(editor.state.doc.lastChild?.type.name).toBe('paragraph');
  });

  it('leaves a CJK ordinal row literal when it lands outside input rules', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text: '3、 项目' }],
        },
      ],
    });
    selectDocumentEnd(editor);

    expect(promoteTrailingPlainListParagraph(editor.view)).toBe(false);
    expect(editor.state.doc.firstChild?.type.name).toBe('paragraph');
  });

  it('does not promote a multiline paragraph as one list item', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: '1. first' },
            { type: 'hardBreak' },
            { type: 'text', text: '2. second' },
          ],
        },
      ],
    });
    selectDocumentEnd(editor);

    expect(promoteTrailingPlainListParagraph(editor.view)).toBe(false);
    expect(editor.state.doc.firstChild?.type.name).toBe('paragraph');
  });

  it('recognizes a whole-document selection as a top-level block selection', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'first' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'second' }] },
      ],
    });
    editor.view.dispatch(editor.state.tr.setSelection(new AllSelection(editor.state.doc)));

    expect(isTopLevelBlockSelection(editor.view)).toBe(true);
  });

  it('promotes a trailing bullet-glyph row inserted outside input rules', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text: '• item' }],
        },
      ],
    });
    selectDocumentEnd(editor);

    expect(promoteTrailingPlainListParagraph(editor.view)).toBe(true);
    expect(editor.state.doc.firstChild?.type.name).toBe('bulletList');
    expect(editor.state.doc.firstChild?.firstChild?.textContent).toBe('item');
  });

  it('does not promote a marker inside an unclosed fenced block', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: '```' }] },
        { type: 'paragraph', content: [{ type: 'text', text: '1. literal' }] },
      ],
    });
    selectDocumentEnd(editor);

    expect(promoteTrailingPlainListParagraph(editor.view)).toBe(false);
    expect(editor.state.doc.lastChild?.type.name).toBe('paragraph');
  });
});

describe('composer structured list serialization', () => {
  it('uses the full parent marker width for nested list indentation', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'orderedList',
          attrs: { start: 10, marker: '.' },
          content: [
            {
              type: 'listItem',
              content: [
                {
                  type: 'paragraph',
                  content: [{ type: 'text', text: 'parent' }],
                },
                {
                  type: 'bulletList',
                  content: [
                    {
                      type: 'listItem',
                      content: [
                        {
                          type: 'paragraph',
                          content: [{ type: 'text', text: 'child' }],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });

    expect(serializeEditorContent(editor).text).toBe('10. parent\n    - child');
  });

  it('preserves the optional space after CJK ordered markers', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'orderedList',
          attrs: { start: 2, marker: '、' },
          content: [
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: '项目' }] }],
            },
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: ' 项目' }] }],
            },
          ],
        },
      ],
    });

    expect(serializeEditorContent(editor).text).toBe('2、项目\n3、 项目');
  });

  it('keeps list markers when copying a selected structured fragment', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'orderedList',
          attrs: { start: 1, marker: '.' },
          content: [
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'first' }] }],
            },
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'second' }] }],
            },
          ],
        },
      ],
    });

    const slice = editor.state.doc.slice(0, editor.state.doc.content.size);
    expect(serializeEditorSlice(editor, slice)).toBe('1. first\n2. second');
  });

  it('keeps the original ordinal when copying from the middle of an ordered list', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'orderedList',
          attrs: { start: 1, marker: '.' },
          content: [
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'first' }] }],
            },
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'second' }] }],
            },
          ],
        },
      ],
    });
    let secondTextPosition = 0;
    editor.state.doc.descendants((node, position) => {
      if (node.isText && node.text === 'second') secondTextPosition = position;
    });
    editor.commands.setTextSelection(secondTextPosition + 1);
    const slice = editor.state.doc.slice(secondTextPosition, editor.state.doc.content.size);

    expect(serializeEditorSlice(editor, slice)).toBe('2. second');
  });

  it('preserves non-default bullet markers and spacing when sending', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          attrs: { marker: '+', separator: '   ' },
          content: [
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'item' }] }],
            },
          ],
        },
      ],
    });

    expect(serializeEditorContent(editor).text).toBe('+   item');
  });

  it('preserves non-default ordered marker spacing when sending', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'orderedList',
          attrs: { start: 1, marker: '.', separator: '\t' },
          content: [
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'item' }] }],
            },
          ],
        },
      ],
    });

    expect(serializeEditorContent(editor).text).toBe('1.\titem');
  });

  it('expands tab separators when indenting nested list content', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          attrs: { marker: '-', separator: '\t' },
          content: [
            {
              type: 'listItem',
              content: [
                { type: 'paragraph', content: [{ type: 'text', text: 'parent' }] },
                {
                  type: 'bulletList',
                  content: [
                    {
                      type: 'listItem',
                      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'child' }] }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });

    expect(serializeEditorContent(editor).text).toBe('-\tparent\n    - child');
  });

  it('indents hard-break continuation lines inside a list item', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                {
                  type: 'paragraph',
                  content: [
                    { type: 'text', text: 'first' },
                    { type: 'hardBreak' },
                    { type: 'text', text: 'second' },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });

    expect(serializeEditorContent(editor).text).toBe('- first\n  second');
  });

  it('indents multiline pasted-text chips inside a list item', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                {
                  type: 'paragraph',
                  content: [
                    { type: 'text', text: 'prefix ' },
                    {
                      type: 'pastedTextChip',
                      attrs: { text: 'first\nsecond', display: 'Pasted text (2 lines)' },
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });

    const serialized = serializeEditorContent(editor);
    expect(serialized.text).toBe('- prefix first\n  second');
    expect(serialized.pastedTextRanges).toEqual([
      {
        start: '- prefix '.length,
        end: serialized.text.length,
        display: 'Pasted text (2 lines)',
      },
    ]);
  });

  it('keeps a dragged quote inside its list item', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                {
                  type: 'paragraph',
                  content: [
                    { type: 'text', text: 'before' },
                    { type: COMPOSER_QUOTE_NODE_TYPE, attrs: { text: 'quoted' } },
                    { type: 'text', text: 'after' },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });

    const serialized = serializeEditorContent(editor).text;
    expect(serialized).toBe(
      '- before\n  > <!-- cindy-composer-quote -->\n  > quoted\n  after',
    );
    expect(parseChatQuoteSegments(serialized)).toEqual([
      { kind: 'text', text: '- before' },
      { kind: 'quote', quote: { text: 'quoted' } },
      { kind: 'text', text: '  after' },
    ]);
  });

  it('keeps a restored nested list quote under its literal list row', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'parent' }] },
        { type: 'paragraph', content: [{ type: 'text', text: '  - child' }] },
        {
          type: 'paragraph',
          content: [{ type: COMPOSER_QUOTE_NODE_TYPE, attrs: { text: 'quoted' } }],
        },
      ],
    });

    const serialized = serializeEditorContent(editor).text;
    expect(serialized).toBe(
      'parent\n  - child\n    > <!-- cindy-composer-quote -->\n    > quoted',
    );
    expect(parseChatQuoteSegments(serialized)).toEqual([
      { kind: 'text', text: 'parent\n  - child' },
      { kind: 'quote', quote: { text: 'quoted' } },
    ]);
  });

  it('indents a restored quote after a no-space CJK list marker', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'parent' }] },
        { type: 'paragraph', content: [{ type: 'text', text: '  2、项目' }] },
        {
          type: 'paragraph',
          content: [{ type: COMPOSER_QUOTE_NODE_TYPE, attrs: { text: 'quoted' } }],
        },
      ],
    });

    expect(serializeEditorContent(editor).text).toBe(
      'parent\n  2、项目\n    > <!-- cindy-composer-quote -->\n    > quoted',
    );
  });

  it('keeps an inline restored quote under its literal list row', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'parent' }] },
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: '  - child' },
            { type: COMPOSER_QUOTE_NODE_TYPE, attrs: { text: 'quoted' } },
          ],
        },
      ],
    });

    expect(serializeEditorContent(editor).text).toBe(
      'parent\n  - child\n    > <!-- cindy-composer-quote -->\n    > quoted',
    );
  });

  it('keeps quote-like reply text separate from a list quote chip', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                {
                  type: 'paragraph',
                  content: [
                    { type: COMPOSER_QUOTE_NODE_TYPE, attrs: { text: 'quoted' } },
                    { type: 'text', text: '> reply' },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });

    const serialized = serializeEditorContent(editor).text;
    expect(parseChatQuoteSegments(serialized)).toEqual([
      { kind: 'text', text: '- ' },
      { kind: 'quote', quote: { text: 'quoted' } },
      { kind: 'text', text: '  > reply' },
    ]);
  });

  it('keeps a bare quote marker separate from a list quote chip', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                {
                  type: 'paragraph',
                  content: [
                    { type: COMPOSER_QUOTE_NODE_TYPE, attrs: { text: 'quoted' } },
                    { type: 'text', text: '>' },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });

    expect(parseChatQuoteSegments(serializeEditorContent(editor).text)).toEqual([
      { kind: 'text', text: '- ' },
      { kind: 'quote', quote: { text: 'quoted' } },
      { kind: 'text', text: '  >' },
    ]);
  });

  it('keeps a pasted quote-like chip separate from a list quote chip', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                {
                  type: 'paragraph',
                  content: [
                    { type: COMPOSER_QUOTE_NODE_TYPE, attrs: { text: 'quoted' } },
                    {
                      type: 'pastedTextChip',
                      attrs: { text: '> pasted reply', display: '> pasted reply' },
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });

    expect(parseChatQuoteSegments(serializeEditorContent(editor).text)).toEqual([
      { kind: 'text', text: '- ' },
      { kind: 'quote', quote: { text: 'quoted' } },
      { kind: 'text', text: '  > pasted reply' },
    ]);
  });

  it('reuses a hard-break continuation line for a list quote chip', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                {
                  type: 'paragraph',
                  content: [
                    { type: 'text', text: 'before' },
                    { type: 'hardBreak' },
                    { type: COMPOSER_QUOTE_NODE_TYPE, attrs: { text: 'quoted' } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });

    const serialized = serializeEditorContent(editor).text;
    expect(serialized).toBe(
      '- before\n  > <!-- cindy-composer-quote -->\n  > quoted',
    );
    expect(parseChatQuoteSegments(serialized)).toEqual([
      { kind: 'text', text: '- before' },
      { kind: 'quote', quote: { text: 'quoted' } },
    ]);
  });

  it('does not duplicate an indented break after a list quote chip', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                {
                  type: 'paragraph',
                  content: [
                    { type: COMPOSER_QUOTE_NODE_TYPE, attrs: { text: 'quoted' } },
                    { type: 'hardBreak' },
                    { type: 'text', text: 'after' },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });

    const serialized = serializeEditorContent(editor).text;
    expect(serialized).not.toContain('\n  \n  ');
    expect(parseChatQuoteSegments(serialized)).toEqual([
      { kind: 'text', text: '- ' },
      { kind: 'quote', quote: { text: 'quoted' } },
      { kind: 'text', text: '  after' },
    ]);
  });

  it('preserves indentation on an empty nested list item', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                { type: 'paragraph', content: [{ type: 'text', text: 'parent' }] },
                {
                  type: 'bulletList',
                  content: [{ type: 'listItem', content: [{ type: 'paragraph' }] }],
                },
              ],
            },
          ],
        },
      ],
    });

    expect(serializeEditorContent(editor).text).toBe('- parent\n  - ');
  });

  it('does not duplicate restored continuation indentation after a list quote', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                {
                  type: 'paragraph',
                  content: [
                    { type: COMPOSER_QUOTE_NODE_TYPE, attrs: { text: 'quoted' } },
                    { type: 'text', text: '  after' },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });

    expect(serializeEditorContent(editor).text).toBe(
      '- \n  > <!-- cindy-composer-quote -->\n  > quoted\n  after',
    );
  });

  it('keeps adjacent list quote chips as separate quote segments', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                {
                  type: 'paragraph',
                  content: [
                    { type: COMPOSER_QUOTE_NODE_TYPE, attrs: { text: 'first' } },
                    { type: COMPOSER_QUOTE_NODE_TYPE, attrs: { text: 'second' } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });

    const serialized = serializeEditorContent(editor).text;
    expect(parseChatQuoteSegments(serialized)).toEqual([
      { kind: 'text', text: '- ' },
      { kind: 'quote', quote: { text: 'first' } },
      { kind: 'quote', quote: { text: 'second' } },
    ]);
  });

  it('preserves an empty structured list item separator at the end of serialized text', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'orderedList',
          attrs: { start: 2, marker: '.' },
          content: [{ type: 'listItem', content: [{ type: 'paragraph' }] }],
        },
      ],
    });

    expect(serializeEditorContent(editor).text).toBe('2. ');
  });

  it('preserves the trailing separator for a generated nine-digit marker', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'orderedList',
          attrs: { start: 99999999, marker: '.' },
          content: [{ type: 'listItem', content: [{ type: 'paragraph' }] }],
        },
      ],
    });

    expect(serializeEditorContent(editor).text).toBe('99999999. ');
  });

  it('keeps partial inline boundaries when copying one ordered-list item', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'orderedList',
          attrs: { start: 1, marker: '.' },
          content: [
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'first' }] }],
            },
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'second' }] }],
            },
          ],
        },
      ],
    });
    let secondTextPosition = 0;
    editor.state.doc.descendants((node, position) => {
      if (node.isText && node.text === 'second') secondTextPosition = position;
    });
    editor.commands.setTextSelection({
      from: secondTextPosition + 1,
      to: secondTextPosition + 4,
    });
    const slice = editor.state.doc.slice(
      editor.state.selection.from,
      editor.state.selection.to,
    );

    expect(serializeEditorSlice(editor, slice)).toBe('eco');
  });

  it('keeps the visible ordinal when copying an empty ordered-list item', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'orderedList',
          attrs: { start: 1, marker: '.' },
          content: [
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'first' }] }],
            },
            {
              type: 'listItem',
              content: [{ type: 'paragraph' }],
            },
          ],
        },
      ],
    });
    let emptyParagraphPosition = 0;
    editor.state.doc.descendants((node, position) => {
      if (node.type.name === 'paragraph' && node.content.size === 0) {
        emptyParagraphPosition = position;
      }
    });
    editor.commands.setTextSelection(emptyParagraphPosition + 1);
    const slice = editor.state.doc.slice(
      emptyParagraphPosition,
      emptyParagraphPosition + 1,
    );

    expect(serializeEditorSlice(editor, slice)).toBe('2. ');
  });

  it('adjusts the nested ordered list that contains the copied selection start', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'orderedList',
          attrs: { start: 1, marker: '.' },
          content: [
            {
              type: 'listItem',
              content: [
                { type: 'paragraph', content: [{ type: 'text', text: 'outer-first' }] },
                {
                  type: 'orderedList',
                  attrs: { start: 5, marker: '.' },
                  content: [
                    {
                      type: 'listItem',
                      content: [
                        { type: 'paragraph', content: [{ type: 'text', text: 'nested-first' }] },
                      ],
                    },
                    {
                      type: 'listItem',
                      content: [
                        { type: 'paragraph', content: [{ type: 'text', text: 'nested-second' }] },
                      ],
                    },
                  ],
                },
              ],
            },
            {
              type: 'listItem',
              content: [
                { type: 'paragraph', content: [{ type: 'text', text: 'outer-second' }] },
              ],
            },
          ],
        },
      ],
    });
    let nestedSecondPosition = 0;
    let outerSecondPosition = 0;
    editor.state.doc.descendants((node, position) => {
      if (node.isText && node.text === 'nested-second') nestedSecondPosition = position;
      if (node.isText && node.text === 'outer-second') outerSecondPosition = position;
    });
    editor.commands.setTextSelection({
      from: nestedSecondPosition,
      to: outerSecondPosition + 'outer-second'.length,
    });
    const slice = editor.state.doc.slice(
      editor.state.selection.from,
      editor.state.selection.to,
    );

    const copied = serializeEditorSlice(editor, slice);
    expect(copied).toContain('6. nested-second');
    expect(copied).not.toContain('1. nested-second');
    expect(serializeEditorSlice(editor, editor.state.selection.content())).toBe(
      '6. nested-second\n2. outer-second',
    );
    editor.commands.setTextSelection({ from: nestedSecondPosition, to: nestedSecondPosition + 6 });
    expect(serializeEditorSlice(editor, editor.state.selection.content())).toBe('nested');
  });

  it('preserves nested markers and projects atom ranges into wire offsets', () => {
    const href = 'cindy://session/session-a?message=message-a';
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                {
                  type: 'paragraph',
                  content: [{ type: 'text', text: 'parent' }],
                },
                {
                  type: 'orderedList',
                  attrs: { start: 3, marker: ')' },
                  content: [
                    {
                      type: 'listItem',
                      content: [
                        {
                          type: 'paragraph',
                          content: [
                            { type: 'text', text: 'open ' },
                            {
                              type: 'mentionChip',
                              attrs: {
                                kind: 'session',
                                label: 'message',
                                path: href,
                                titled: false,
                              },
                            },
                            { type: 'text', text: ' then ' },
                            {
                              type: 'pastedTextChip',
                              attrs: {
                                text: 'pasted text',
                                display: 'Pasted text (1 line)',
                              },
                            },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
            {
              type: 'listItem',
              content: [
                {
                  type: 'paragraph',
                  content: [
                    { type: 'text', text: 'read ' },
                    {
                      type: 'mentionChip',
                      attrs: {
                        kind: 'file',
                        label: 'guide.md',
                        path: 'docs/guide.md',
                      },
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });

    const serialized = serializeEditorContent(editor);
    expect(serialized.text).toBe(
      `- parent\n  3) open ${href} then pasted text\n- read @docs/guide.md`,
    );
    expect(serialized.mentions).toEqual([
      { type: 'file', name: 'guide.md', path: 'docs/guide.md' },
    ]);

    const referenceStart = serialized.text.indexOf(href);
    expect(serialized.agentReferences).toEqual([
      {
        kind: 'message',
        start: referenceStart,
        end: referenceStart + href.length,
        href,
        sessionId: 'session-a',
        messageClientId: 'message-a',
      },
    ]);
    expect(
      serialized.text.slice(serialized.agentReferences[0].start, serialized.agentReferences[0].end),
    ).toBe(href);

    const pastedStart = serialized.text.indexOf('pasted text');
    expect(serialized.pastedTextRanges).toEqual([
      {
        start: pastedStart,
        end: pastedStart + 'pasted text'.length,
        display: 'Pasted text (1 line)',
      },
    ]);
  });

  it('serializes browser-tab and desktop-window chips as structured non-file references', () => {
    const tabHref = 'cindy://browser-tab/tab-1?url=https%3A%2F%2Fexample.com%2Fdocs';
    const windowHref = 'cindy://desktop-window/11/22?app=Code.exe';
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'mentionChip',
              attrs: { kind: 'browser-tab', label: 'Docs', path: tabHref },
            },
            { type: 'text', text: ' and ' },
            {
              type: 'mentionChip',
              attrs: { kind: 'desktop-window', label: 'Editor', path: windowHref },
            },
          ],
        },
      ],
    });

    const serialized = serializeEditorContent(editor);
    expect(serialized.text).toBe(`[Docs](${tabHref}) and [Editor](${windowHref})`);
    expect(serialized.mentions).toEqual([]);
    expect(serialized.agentReferences).toEqual([
      {
        kind: 'browser-tab',
        start: 0,
        end: `[Docs](${tabHref})`.length,
        href: tabHref,
        tabId: 'tab-1',
        url: 'https://example.com/docs',
        title: 'Docs',
      },
      {
        kind: 'desktop-window',
        start: `[Docs](${tabHref}) and `.length,
        end: serialized.text.length,
        href: windowHref,
        windowId: 22,
        pid: 11,
        appName: 'Code.exe',
        title: 'Editor',
      },
    ]);
  });

  it('serializes Plugin business resources as opaque structured references', () => {
    const href = 'cindy://plugin-resource/issues/search_issues/ISSUE-1';
    const editor = makeEditor({
      type: 'doc',
      content: [{
        type: 'paragraph',
        content: [{
          type: 'mentionChip',
          attrs: {
            kind: 'plugin-resource',
            label: 'Fix login',
            path: href,
            sourceLabel: 'Issue Tracker',
            sourceDescription: 'Open issue',
          },
        }],
      }],
    });

    const serialized = serializeEditorContent(editor);
    expect(serialized.text).toBe(`[Fix login](${href})`);
    expect(serialized.mentions).toEqual([]);
    expect(serialized.agentReferences).toEqual([{
      kind: 'plugin-resource',
      start: 0,
      end: serialized.text.length,
      href,
      ghostId: 'issues',
      tool: 'search_issues',
      resourceId: 'ISSUE-1',
      pluginName: 'Issue Tracker',
      label: 'Fix login',
      description: 'Open issue',
    }]);
  });

  it('serializes a Bot mention as a structured delegation target, not a filesystem mention', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [{
        type: 'paragraph',
        content: [{
          type: 'mentionChip',
          attrs: {
            kind: 'bot',
            label: 'Dash Bot',
            path: 'bot-dash-1',
          },
        }],
      }],
    });

    const serialized = serializeEditorContent(editor);
    const href = 'cindy://bot/bot-dash-1';
    expect(serialized.text).toBe(`[Dash Bot](${href})`);
    expect(serialized.mentions).toEqual([]);
    expect(serialized.agentReferences).toEqual([{
      kind: 'bot',
      start: 0,
      end: serialized.text.length,
      href,
      botId: 'bot-dash-1',
      name: 'Dash Bot',
    }]);
  });

  it('serializes a teammate Todo chip as a structured reference carrying its id', () => {
    const href = 'cindy://bot-todo/bot-1/todo-7';
    const editor = makeEditor({
      type: 'doc',
      content: [{
        type: 'paragraph',
        content: [
          { type: 'mentionChip', attrs: { kind: 'todo', label: '回 [MagicLizi] 的邮件', path: href } },
          { type: 'text', text: ' 按周四回' },
        ],
      }],
    });

    const serialized = serializeEditorContent(editor);
    const wire = `[回 \\[MagicLizi\\] 的邮件](${href})`;
    expect(serialized.text).toBe(`${wire} 按周四回`);
    expect(serialized.mentions).toEqual([]);
    expect(serialized.agentReferences).toEqual([{
      kind: 'todo',
      start: 0,
      end: wire.length,
      href,
      botId: 'bot-1',
      todoId: 'todo-7',
      title: '回 [MagicLizi] 的邮件',
    }]);
  });
});

describe('properties from fix history', () => {
  const sep = fc.constantFrom(' ', '  ', '\t');
  const body = fc.constantFrom('', 'a', '中文 x', 'b  c', '`x`', '[ ] task');
  const line = fc.oneof(
    fc.tuple(fc.constantFrom('-', '+', '*', '•'), sep, body).map(([m, s, b]) => `${m}${s}${b}`),
    fc.tuple(fc.oneof(fc.integer({ min: 1, max: 12 }), fc.integer({ min: 1, max: 999_999_999 })), fc.constantFrom('.', ')'), sep, body)
      .map(([n, m, s, b]) => `${n}${m}${s}${b}`),
    fc.tuple(fc.integer({ min: 1, max: 300 }), fc.constantFrom('', ' ', '中文')).map(([n, b]) => `${n}、${b}`),
    fc.constantFrom('', 'plain', '中文 段落', '```', '```ts', '~~~', '  - nested', '   1. nested', '1.5 is a number', '-x', '\u200b', '#1 item', '> quote'),
  );
  const sendable = (lines: string[]) => {
    const text = lines.join('\n');
    return text.trimStart() === text && (text.trimEnd() === text || /^(?:[-+*•]|[1-9]\d{0,8}[.)])[ \t]+$/.test(lines.at(-1)!));
  };
  const hardBreakDoc = (lines: string[]) => {
    const content: Record<string, unknown>[] = [];
    lines.forEach((l, i) => {
      if (i > 0) content.push({ type: 'hardBreak' });
      if (l) content.push({ type: 'text', text: l });
    });
    return { type: 'doc', content: [{ type: 'paragraph', ...(content.length ? { content } : {}) }] };
  };

  it('pasted or restored text round-trips byte-for-byte through the structured editor', () => {
    const editor = makeEditor();
    fc.assert(
      fc.property(fc.array(line, { minLength: 1, maxLength: 6 }), fc.boolean(), (lines, asDraft) => {
        fc.pre(sendable(lines));
        const text = lines.join('\n');
        editor.commands.setContent(asDraft ? normalizeComposerDocumentJSON(hardBreakDoc(lines)) : plainTextToComposerDocument(text));
        expect(serializeEditorContent(editor).text).toBe(text);
      }),
      { seed: 0x3d01, numRuns: 250 },
    );
  });

  it('Enter on an item that renders nothing exits the list like an empty item', () => {
    const editor = makeEditor();
    const invisible = fc
      .array(fc.constantFrom(' ', '\t', '\u00a0', '\u200b', '\u200c', '\u200d', '\u2060', '\ufeff', '\u00ad'), { minLength: 1, maxLength: 4 })
      .map((c) => c.join(''));
    fc.assert(
      fc.property(fc.constantFrom('bulletList', 'orderedList'), invisible, (listType, text) => {
        editor.commands.setContent({
          type: 'doc',
          content: [{ type: listType, content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] }] }],
        });
        selectDocumentEnd(editor);
        expect(handleStructuredListBreak(editor.view)).toBe(true);
        expect(editor.getJSON().content).toEqual([{ type: 'paragraph' }]);
      }),
      { seed: 0x3d02, numRuns: 60 },
    );
  });

  it('typing N、 builds a list exactly for ordinals 1–99', () => {
    const editor = makeEditor();
    fc.assert(
      fc.property(fc.oneof(fc.integer({ min: 1, max: 120 }), fc.integer({ min: 1, max: 999_999_999 })), (n) => {
        editor.commands.setContent({ type: 'doc', content: [{ type: 'paragraph' }] });
        typeThroughInputRules(editor, `${n}、`);
        expect([n, editor.state.doc.firstChild?.type.name]).toEqual([n, n <= 99 ? 'orderedList' : 'paragraph']);
      }),
      { seed: 0x3d03, numRuns: 60 },
    );
  });
});
