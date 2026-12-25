// @vitest-environment jsdom
import { Editor } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import { afterEach, describe, expect, it } from 'vitest';

import {
  composerDocIsEmpty,
  composerDocIsMultiline,
  docContainsAtomChip,
  docContainsStructuredList,
  isMultilineComposerText,
  isSmartComposerDraftMultiline,
} from '@/components/new-chat/composerDocState';
import HardBreak from '@tiptap/extension-hard-break';
import { ComposerBulletList, ComposerListItem } from '@/components/new-chat/ComposerListNodes';
import { ComposerQuoteNode } from '@/components/new-chat/ComposerQuoteNode';
import { MentionChipNode } from '@/components/new-chat/MentionChipNode';
import { PastedTextChipNode } from '@/components/new-chat/PastedTextChipNode';

const editors: Editor[] = [];
afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
});

function makeEditor(): Editor {
  const editor = new Editor({
    extensions: [
      Document,
      Paragraph,
      Text,
      HardBreak,
      ComposerListItem,
      ComposerBulletList,
      MentionChipNode,
      PastedTextChipNode,
      ComposerQuoteNode,
    ],
    content: { type: 'doc', content: [{ type: 'paragraph', content: [] }] },
  });
  editors.push(editor);
  return editor;
}

describe('composerDocState', () => {
  it('treats a truly empty / whitespace-only doc as empty', () => {
    const editor = makeEditor();
    expect(composerDocIsEmpty(editor.state.doc)).toBe(true);
    editor.commands.insertContent('   ');
    expect(composerDocIsEmpty(editor.state.doc)).toBe(true);
    expect(docContainsAtomChip(editor.state.doc)).toBe(false);
  });

  it('treats a doc with text as non-empty', () => {
    const editor = makeEditor();
    editor.commands.insertContent('draft');
    expect(composerDocIsEmpty(editor.state.doc)).toBe(false);
  });

  it('ignores leading whitespace blocks but still detects content after a hard break', () => {
    const editor = makeEditor();
    editor.commands.setContent({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: '\u3000' }] },
        { type: 'paragraph', content: [{ type: 'hardBreak' }, { type: 'text', text: '\t ' }] },
      ],
    });
    expect(composerDocIsEmpty(editor.state.doc)).toBe(true);
    editor.view.dispatch(editor.state.tr.insertText('字', editor.state.doc.content.size - 1));
    expect(composerDocIsEmpty(editor.state.doc)).toBe(false);
  });

  it('treats an empty structured list item as non-empty content', () => {
    const editor = makeEditor();
    editor.commands.setContent({
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [{ type: 'listItem', content: [{ type: 'paragraph' }] }],
        },
      ],
    });
    expect(docContainsStructuredList(editor.state.doc)).toBe(true);
    expect(composerDocIsEmpty(editor.state.doc)).toBe(false);
  });

  it('treats a chip-only doc as non-empty (review P2)', () => {
    const pasted = makeEditor();
    pasted.commands.insertContent({
      type: 'pastedTextChip',
      attrs: { text: 'a\nb\nc', display: '粘贴的文本(3 行)' },
    });
    expect(pasted.state.doc.textContent.trim()).toBe('');
    expect(docContainsAtomChip(pasted.state.doc)).toBe(true);
    expect(composerDocIsEmpty(pasted.state.doc)).toBe(false);

    const mention = makeEditor();
    mention.commands.insertContent({
      type: 'mentionChip',
      attrs: { kind: 'file', label: 'main.ts', path: 'src/main.ts' },
    });
    expect(docContainsAtomChip(mention.state.doc)).toBe(true);
    expect(composerDocIsEmpty(mention.state.doc)).toBe(false);

    const quote = makeEditor();
    quote.commands.setContent({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'composerQuote',
              attrs: {
                text: 'quoted',
                sourcePath: null,
                startLine: null,
                endLine: null,
              },
            },
          ],
        },
      ],
    });
    expect(docContainsAtomChip(quote.state.doc)).toBe(true);
    expect(composerDocIsEmpty(quote.state.doc)).toBe(false);
  });

  it('classifies single-line vs multiline and structured composer states', () => {
    const single = makeEditor();
    single.commands.insertContent('hello world');
    expect(composerDocIsMultiline(single.state.doc)).toBe(false);

    const foldedChip = makeEditor();
    foldedChip.commands.setContent({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'pastedTextChip', attrs: { text: 'line1\nline2', display: '粘贴的文本(2 行)' } },
            { type: 'text', text: ' 帮我看看' },
          ],
        },
      ],
    });
    expect(composerDocIsMultiline(foldedChip.state.doc)).toBe(false);

    const mentionLine = makeEditor();
    mentionLine.commands.setContent({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'mentionChip', attrs: { kind: 'file', label: 'main.ts', path: 'src/main.ts' } },
            { type: 'text', text: ' ```ts' },
          ],
        },
      ],
    });
    expect(composerDocIsMultiline(mentionLine.state.doc)).toBe(false);

    const multiParagraph = makeEditor();
    multiParagraph.commands.setContent('<p>line 1</p><p>line 2</p>');
    expect(composerDocIsMultiline(multiParagraph.state.doc)).toBe(true);

    const hardBreak = makeEditor();
    hardBreak.commands.setContent({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text: 'line 1' }, { type: 'hardBreak' }, { type: 'text', text: 'line 2' }],
        },
      ],
    });
    expect(composerDocIsMultiline(hardBreak.state.doc)).toBe(true);

    const bulletList = makeEditor();
    bulletList.commands.setContent({
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'item 1' }] }] }],
        },
      ],
    });
    expect(composerDocIsMultiline(bulletList.state.doc)).toBe(true);

    const fenceOpen = makeEditor();
    fenceOpen.commands.insertContent('```ts');
    expect(composerDocIsMultiline(fenceOpen.state.doc)).toBe(true);

    const inlineFence = makeEditor();
    inlineFence.commands.insertContent('```inline```');
    expect(composerDocIsMultiline(inlineFence.state.doc)).toBe(false);

    expect(isMultilineComposerText('single line')).toBe(false);
    expect(isMultilineComposerText('line 1\nline 2')).toBe(true);
    expect(isMultilineComposerText('~~~python')).toBe(true);
    expect(isMultilineComposerText('```code```')).toBe(false);

    expect(
      isSmartComposerDraftMultiline({
        doc: single.state.doc,
        voiceBusyOnCurrentComposer: true,
        voiceDraftText: 'voice 1\nvoice 2',
      }),
    ).toBe(true);
    expect(
      isSmartComposerDraftMultiline({
        doc: single.state.doc,
        voiceBusyOnCurrentComposer: false,
        voiceDraftText: 'voice 1\nvoice 2',
      }),
    ).toBe(false);
    expect(
      isSmartComposerDraftMultiline({
        doc: multiParagraph.state.doc,
        voiceBusyOnCurrentComposer: false,
        voiceDraftText: '',
      }),
    ).toBe(true);
  });
});
