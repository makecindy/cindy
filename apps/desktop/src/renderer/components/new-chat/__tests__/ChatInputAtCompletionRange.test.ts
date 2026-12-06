import { describe, expect, it } from 'vitest';
import { Schema, type Node as PMNode } from '@tiptap/pm/model';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import type { Editor } from '@tiptap/core';

import {
  getDirectoryDrilldownReplacement,
  mentionNeedsTrailingSeparator,
  resolveAtResourceCompletionRange,
} from '../composerAtCompletionRange';
import { serializeEditorContent } from '../composerContentSerialization';
import { MENTION_TOKEN_SPLIT, parseMentionToken } from '@/lib/mentionRefFormat';

// 测试价值
// - 生产入口与可观察结果：ChatInput 调用的范围和下钻辅助函数决定保留哪些草稿字符、光标停在哪里以及提及文本如何序列化。
// - Bug／规则依据：#9588 当前 PR 的精确候选后缀、标点与目录路径回归；engineering-conventions.md §3.2 性能预算。
// - 现有覆盖缺口：ChatInput 集成矩阵会重复加载完整输入框；现用 ProseMirror 文档直接执行同一生产函数并检查序列化输出。
// - 最小失败输入：`@fo|obar, please` 选择 `foobar` 后逗号必须留在 mention token 外。
// - tier：unit；内存 ProseMirror schema，无 DOM、IPC 或真实等待。
// - 实测耗时：单文件 Vitest 0.98 秒（11 项断言用例，收集 0.77 秒）。

const schema = new Schema({
  nodes: {
    doc: { content: 'paragraph+' },
    paragraph: { content: 'inline*' },
    text: { group: 'inline' },
    mentionChip: {
      group: 'inline',
      inline: true,
      atom: true,
      attrs: { kind: { default: 'file' }, label: { default: '' }, path: { default: '' } },
    },
  },
});

const paragraph = (...children: PMNode[]) => schema.nodes.paragraph.create(null, children);
const text = (value: string) => schema.text(value);
const documentWith = (value: string) => schema.nodes.doc.create(null, paragraph(text(value)));
const cursor = (doc: PMNode, position: number) => TextSelection.create(doc, position);

describe('ChatInput typed @ completion range', () => {
  it.each([
    {
      draft: '@Al' + 'pha Folder/Widget rest',
      query: 'Al',
      names: ['Alpha Folder/Widget'],
      expectedTail: 'rest',
    },
    {
      draft: '@fo' + 'obar, please',
      query: 'fo',
      names: ['foobar'],
      expectedTail: ', please',
    },
    {
      draft: '@fo' + 'rest',
      query: 'fo',
      names: ['foobar'],
      expectedTail: 'rest',
    },
    {
      draft: '@my' + ' notes for later',
      query: 'my',
      names: ['my window', 'cindy://desktop-window/1/2?app=my%20notes'],
      expectedTail: ' notes for later',
    },
  ])(
    'consumes only an exact candidate suffix at an allowed boundary',
    ({ draft, query, names, expectedTail }) => {
      const doc = documentWith(draft);
      const from = 1;
      const selection = cursor(doc, from + 1 + query.length);
      const range = resolveAtResourceCompletionRange(doc, selection, from, query, names);

      expect(range).not.toBeNull();
      const replaced = EditorState.create({ schema, doc, selection }).tr.replaceWith(
        range!.from,
        range!.to,
        schema.nodes.mentionChip.create({ kind: 'file', label: names[0], path: names[0] }),
      ).doc;
      expect(replaced.textContent).toBe(expectedTail);
    },
  );

  it('leaves text when the caret or candidate does not own it', () => {
    const doc = documentWith('@foorest');
    const cursorEnd = 1 + 1 + 2;
    expect(
      resolveAtResourceCompletionRange(doc, cursor(doc, cursorEnd), 1, 'fo', ['foobar']),
    ).toEqual({ from: 1, to: cursorEnd });
    expect(
      resolveAtResourceCompletionRange(doc, cursor(doc, cursorEnd + 1), 1, 'fo', ['foobar']),
    ).toBeNull();
    expect(
      resolveAtResourceCompletionRange(doc, TextSelection.create(doc, 3, 4), 1, 'fo', ['foobar']),
    ).toBeNull();
  });

  it.each([
    {
      draft: '@folder/item.txt',
      query: 'folder/',
      cursorTo: 8,
      expected: '@folder/item.txt',
      expectedTo: 9,
      selectionOffset: null,
    },
    {
      draft: '@folder\\item.txt',
      query: 'folder/',
      cursorTo: 8,
      expected: '@folder/item.txt',
      expectedTo: 9,
      selectionOffset: null,
    },
    {
      draft: '@foword',
      query: 'folder/',
      cursorTo: 4,
      expected: '@folder/ word',
      expectedTo: 4,
      selectionOffset: '@folder/'.length,
    },
    {
      draft: '@fo, please',
      query: 'folder/',
      cursorTo: 4,
      expected: '@folder/, please',
      expectedTo: 4,
      selectionOffset: null,
    },
  ])(
    'reuses existing directory separators and preserves the next draft',
    ({ draft, query, cursorTo, expected, expectedTo, selectionOffset }) => {
      const doc = documentWith(draft);
      const replacement = getDirectoryDrilldownReplacement(doc, cursorTo, query);
      const result = EditorState.create({ schema, doc }).tr.replaceWith(
        1,
        replacement.to,
        schema.text(replacement.text),
      ).doc;
      expect(result.textContent).toBe(expected);
      expect(replacement.to).toBe(expectedTo);
      expect(replacement.selectionOffset).toBe(selectionOffset);
    },
  );

  it('keeps punctuation outside the serialized mention and resolves its path', () => {
    const draft = '@foobar, please';
    const doc = documentWith(draft);
    const range = resolveAtResourceCompletionRange(doc, cursor(doc, 4), 1, 'fo', ['foobar']);
    expect(range).toEqual({ from: 1, to: 8 });
    expect(mentionNeedsTrailingSeparator(doc, range!.to)).toBe(false);

    const selected = EditorState.create({ schema, doc }).tr.replaceWith(
      range!.from,
      range!.to,
      schema.nodes.mentionChip.create({ kind: 'file', label: 'foobar', path: 'foobar' }),
    ).doc;
    const serialized = serializeEditorContent({ state: { doc: selected } } as Editor).text;
    const tokens = serialized.split(MENTION_TOKEN_SPLIT);
    expect(serialized).toBe('@"foobar", please');
    expect(tokens).toEqual(['', '@"foobar"', ', please']);
    expect(parseMentionToken(tokens[1] ?? '').ref).toBe('foobar');
  });

  it('adds a separator only when preserved draft text starts with a word', () => {
    expect(mentionNeedsTrailingSeparator(documentWith('@fo, please'), 4)).toBe(false);
    expect(mentionNeedsTrailingSeparator(documentWith('@fo please'), 4)).toBe(false);
    expect(mentionNeedsTrailingSeparator(documentWith('@foword'), 4)).toBe(true);
  });
});
