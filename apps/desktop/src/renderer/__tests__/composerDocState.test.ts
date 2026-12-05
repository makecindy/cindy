// @vitest-environment jsdom
// (Editor 构造需要 DOM。)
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

// Editor 必须逐个 destroy:EditorView 的异步回调会在 jsdom 环境拆除后触发
// `document is not defined` 未处理异常,vitest 全绿也会 exit 1(CI 实撞)。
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
    // atom chip 无文本投影,textContent 判空会把只含 chip 的草稿误当空,
    // ↑ 历史回填 replaceWith 整段覆盖丢 payload。
    const pasted = makeEditor();
    pasted.commands.insertContent({
      type: 'pastedTextChip',
      attrs: { text: 'a\nb\nc', display: '粘贴的文本(3 行)' },
    });
    expect(pasted.state.doc.textContent.trim()).toBe(''); // 前提:无文本投影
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

  // 测试价值
  // - 生产入口与可观察结果：composerDocIsMultiline / isMultilineComposerText 决定智能发送模式下 Enter 是直接发送还是换行。
  // - Bug／规则依据：单行文本和折叠粘贴 chip 应保持单行发送；多段落、硬换行、结构化列表及未闭合代码围栏起始行必须识别为多行。
  // - 现有覆盖缺口：此前 composerDocState.test.ts 只覆盖判空与 chip/列表检测，未覆盖多行判定边界。
  // - 最小失败输入：单行文本、多段落、hardBreak、bulletList、pastedTextChip、```ts 与 ```inline```。
  // - tier：unit/jsdom。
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
