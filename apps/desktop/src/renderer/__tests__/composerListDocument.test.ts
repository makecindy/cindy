import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import type { JSONContent } from '@tiptap/core';

import {
  insertComposerDocumentForRestore,
  normalizeComposerDocumentJSON,
  plainTextToComposerDocument,
  stripHostCapabilityChips,
} from '@/lib/composerListDocument';
import { matchListPrefix } from '@/lib/composerListContinuation';

const bulletListDocument = (text: string) => ({
  type: 'doc',
  content: [
    {
      type: 'bulletList',
      content: [
        {
          type: 'listItem',
          content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
        },
      ],
    },
  ],
});

describe('composer list document normalization', () => {
  it('promotes plain ordered rows into one structured list', () => {
    expect(plainTextToComposerDocument('1. first\n2. second')).toEqual({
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
  });

  it('restores a generated seven-digit ordered continuation as one list', () => {
    const document = plainTextToComposerDocument('999999. first\n1000000. second');
    expect(document.content?.[0]).toMatchObject({
      type: 'orderedList',
      attrs: { start: 999999, marker: '.' },
    });
    expect(document.content?.[0]?.content).toHaveLength(2);
  });

  it('restores a generated eight-digit ordered continuation as one list', () => {
    const document = plainTextToComposerDocument('9999999. first\n10000000. second');
    expect(document.content?.[0]).toMatchObject({
      type: 'orderedList',
      attrs: { start: 9999999, marker: '.' },
    });
    expect(document.content?.[0]?.content).toHaveLength(2);
  });

  it('keeps surrounding paragraphs and task bodies intact', () => {
    expect(plainTextToComposerDocument('intro\n- [ ] todo\n- [x] done\noutro')).toEqual({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'intro' }] },
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: '[ ] todo' }] }],
            },
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: '[x] done' }] }],
            },
          ],
        },
        { type: 'paragraph', content: [{ type: 'text', text: 'outro' }] },
      ],
    });
  });

  it('does not consume indented rows as top-level lists', () => {
    expect(plainTextToComposerDocument('1. parent\n  - child')).toEqual({
      type: 'doc',
      content: [
        {
          type: 'orderedList',
          attrs: { start: 1, marker: '.' },
          content: [
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'parent' }] }],
            },
          ],
        },
        { type: 'paragraph', content: [{ type: 'text', text: '  - child' }] },
      ],
    });
  });

  it('strips each ordered marker at its own width and ignores decimal text', () => {
    expect(plainTextToComposerDocument('9. nine\n10. ten').content?.[0]?.content).toEqual([
      {
        type: 'listItem',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'nine' }] }],
      },
      {
        type: 'listItem',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'ten' }] }],
      },
    ]);
    expect(plainTextToComposerDocument('3.14159')).toEqual({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: '3.14159' }] }],
    });
  });

  it('keeps non-contiguous ordered rows as separate lists', () => {
    expect(
      normalizeComposerDocumentJSON({
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: '1. first' },
              { type: 'hardBreak' },
              { type: 'text', text: '3. third' },
            ],
          },
        ],
      }),
    ).toEqual({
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
          type: 'orderedList',
          attrs: { start: 3, marker: '.' },
          content: [
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'third' }] }],
            },
          ],
        },
      ],
    });
  });

  // CJK ordinals are not Markdown list syntax: they stay literal for pasted
  // text, draft restore and detached voice text alike. Only the typed input
  // rule (ComposerListNodes) turns them into a list.
  it('keeps CJK ordinal rows literal instead of building a list', () => {
    expect(plainTextToComposerDocument('2、项目\n3、 项目')).toEqual({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: '2、项目' }] },
        { type: 'paragraph', content: [{ type: 'text', text: '3、 项目' }] },
      ],
    });
    expect(plainTextToComposerDocument('324325、123423、235233')).toEqual({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: '324325、123423、235233' }] },
      ],
    });
  });

  it('preserves accepted unordered marker syntax and spacing', () => {
    expect(plainTextToComposerDocument('+   item\n• next')).toEqual({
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
        {
          type: 'bulletList',
          attrs: { marker: '•', separator: ' ' },
          content: [
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'next' }] }],
            },
          ],
        },
      ],
    });
  });

  it('preserves non-default ordered marker spacing', () => {
    expect(plainTextToComposerDocument('1.   item\n2.\tsecond')).toEqual({
      type: 'doc',
      content: [
        {
          type: 'orderedList',
          attrs: { start: 1, marker: '.', separator: '   ' },
          content: [
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'item' }] }],
            },
          ],
        },
        {
          type: 'orderedList',
          attrs: { start: 2, marker: '.', separator: '\t' },
          content: [
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'second' }] }],
            },
          ],
        },
      ],
    });
  });

  it('does not promote marker-shaped lines inside fenced code', () => {
    expect(plainTextToComposerDocument('before\n```js\n1. literal\n```\n2. real')).toEqual({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'before' }] },
        { type: 'paragraph', content: [{ type: 'text', text: '```js' }] },
        { type: 'paragraph', content: [{ type: 'text', text: '1. literal' }] },
        { type: 'paragraph', content: [{ type: 'text', text: '```' }] },
        {
          type: 'orderedList',
          attrs: { start: 2, marker: '.' },
          content: [
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'real' }] }],
            },
          ],
        },
      ],
    });
  });

  it('keeps multiline paragraphs intact while inside a fenced code block', () => {
    const document = {
      type: 'doc' as const,
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: '```' }] },
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: '1. literal' },
            { type: 'hardBreak' },
            { type: 'text', text: '2. literal' },
          ],
        },
        { type: 'paragraph', content: [{ type: 'text', text: '```' }] },
      ],
    };

    const normalized = normalizeComposerDocumentJSON(document);
    expect(normalized.content?.[1]).toEqual(document.content[1]);
  });

  it('leaves existing structured content unchanged', () => {
    const document = {
      type: 'doc' as const,
      content: [
        {
          type: 'orderedList',
          attrs: { start: 3, marker: ')' },
          content: [
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'existing' }] }],
            },
          ],
        },
      ],
    };
    expect(normalizeComposerDocumentJSON(document)).toEqual(document);
  });

  it('restores a failed send before text entered while it was waiting', () => {
    expect(
      insertComposerDocumentForRestore(
        {
          type: 'doc',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'failed send' }] }],
        },
        {
          type: 'doc',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'new draft' }] }],
        },
      ).document,
    ).toEqual({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'failed send' }] },
        { type: 'paragraph' },
        { type: 'paragraph', content: [{ type: 'text', text: 'new draft' }] },
      ],
    });
  });

  it('inserts consecutive failed sends at a stable FIFO cursor', () => {
    const current = {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'C' }] }],
    };
    const first = insertComposerDocumentForRestore(
      {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'A' }] }],
      },
      current,
    );
    const second = insertComposerDocumentForRestore(
      {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'B' }] }],
      },
      first.document,
      first.nextInsertAt,
    );

    expect(second.document.content).toEqual([
      { type: 'paragraph', content: [{ type: 'text', text: 'A' }] },
      { type: 'paragraph' },
      { type: 'paragraph', content: [{ type: 'text', text: 'B' }] },
      { type: 'paragraph' },
      { type: 'paragraph', content: [{ type: 'text', text: 'C' }] },
    ]);
  });

  it('keeps compatible lists separate across a recovery boundary', () => {
    expect(
      insertComposerDocumentForRestore(
        {
          type: 'doc',
          content: [
            {
              type: 'bulletList',
              content: [
                {
                  type: 'listItem',
                  content: [
                    { type: 'paragraph', content: [{ type: 'text', text: 'failed item' }] },
                  ],
                },
              ],
            },
          ],
        },
        {
          type: 'doc',
          content: [
            {
              type: 'bulletList',
              content: [
                {
                  type: 'listItem',
                  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'new item' }] }],
                },
              ],
            },
          ],
        },
      ).document,
    ).toEqual({
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'failed item' }] }],
            },
          ],
        },
        { type: 'paragraph' },
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'new item' }] }],
            },
          ],
        },
      ],
    });
  });

  it('keeps consecutive compatible list recoveries in FIFO order', () => {
    const first = insertComposerDocumentForRestore(
      bulletListDocument('A'),
      bulletListDocument('C'),
    );
    const second = insertComposerDocumentForRestore(
      bulletListDocument('B'),
      first.document,
      first.nextInsertAt,
    );

    expect(second.document.content).toEqual([
      bulletListDocument('A').content[0],
      { type: 'paragraph' },
      bulletListDocument('B').content[0],
      { type: 'paragraph' },
      bulletListDocument('C').content[0],
    ]);
  });
});

describe('stripHostCapabilityChips', () => {
  const hostCapabilityChip = () => ({
    type: 'mentionChip',
    attrs: {
      kind: 'plugin-capability',
      label: 'iOS Simulator',
      path: 'ios-simulator',
      pluginId: 'cindy-ios-simulator',
      sourceLabel: 'iOS Simulator',
    },
  });

  it('removes host capability chips while preserving surrounding text', () => {
    const doc = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            hostCapabilityChip(),
            { type: 'text', text: ' ' },
            { type: 'text', text: '打开模拟器' },
          ],
        },
      ],
    };

    expect(stripHostCapabilityChips(doc)).toEqual({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: ' ' },
            { type: 'text', text: '打开模拟器' },
          ],
        },
      ],
    });
    expect(normalizeComposerDocumentJSON(doc)).toEqual(stripHostCapabilityChips(doc));
  });

  it('leaves non-capability chips (slash / session / plugin-resource) untouched', () => {
    const doc = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'mentionChip', attrs: { kind: 'slash', label: '/plan', path: '/plan' } },
            { type: 'text', text: '继续' },
          ],
        },
      ],
    };

    expect(stripHostCapabilityChips(doc)).toEqual(doc);
  });

  it('recursively strips chips nested inside lists', () => {
    const doc = {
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
                  content: [hostCapabilityChip(), { type: 'text', text: '第一条' }],
                },
              ],
            },
          ],
        },
      ],
    };

    expect(stripHostCapabilityChips(doc)).toEqual({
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
                  content: [{ type: 'text', text: '第一条' }],
                },
              ],
            },
          ],
        },
      ],
    });
  });

});

/*
 * 测试价值（修复历史 → 性质）
 * - 生产入口与可观察结果：plainTextToComposerDocument / normalizeComposerDocumentJSON /
 *   stripHostCapabilityChips / insertComposerDocumentForRestore，以及 Enter 接续入口
 *   matchListPrefix；用户看到的是粘贴、恢复草稿与失败重发后输入框里的列表结构。
 * - Bug 依据：2026-07-28 一串列表修复（056af4b1ccc / d100d3ce86b / ac52ef8e90a 逐位放宽
 *   序号位数，e86d764ef70 补 `+` 圆点——都是「文档能建成列表、Enter 接续却不认」的不一致；
 *   0a0e7afe65a / 4cbf5db2f96 围栏内不成列表），2ada3b4508f / ac5e077c683（顿号序号不由
 *   粘贴/恢复文本建成列表），3c6730db83f / f833468e5fc（剥离 Host capability 芯片），
 *   e0ca17d6181（失败发送按 FIFO 恢复）。
 * - 现有覆盖缺口：上方用例逐个钉 7/8 位序号、单个围栏；修复一再出现在下一个位数、下一种
 *   标记或嵌套深度上，这里对整个标记空间与任意嵌套生成输入。
 * - 最小失败输入：`123456789. x`（9 位序号）、`+ x`、` ``` ` 内的 `- x`、`1、x`。
 * - tier：unit（node 环境纯 JSON）。实测耗时：整文件约 0.5 秒。
 */
describe('properties from fix history', () => {
  const sep = fc.constantFrom(' ', '  ', '\t', ' \t');
  const body = fc.constantFrom('x', '中文 内容', 'a  b', '`code`', '[ ] task', '1.5');
  const bulletLine = fc
    .tuple(fc.constantFrom('-', '+', '*', '•'), sep, body)
    .map(([m, s, b]) => `${m}${s}${b}`);
  const ordinal = fc.oneof(fc.integer({ min: 1, max: 20 }), fc.integer({ min: 1, max: 999_999_999 }));
  const orderedLine = fc
    .tuple(ordinal, fc.constantFrom('.', ')'), sep, body)
    .map(([n, m, s, b]) => `${n}${m}${s}${b}`);
  const cjkLine = fc.tuple(fc.integer({ min: 1, max: 999_999_999 }), fc.constantFrom('', ' ', '中文')).map(([n, b]) => `${n}、${b}`);
  const plainLine = fc.constantFrom('', 'plain', '中文 段落', '  - nested', '1.5 is a number', '-x', '> quote', '\u200b');
  const line = fc.oneof(bulletLine, orderedLine, cjkLine, plainLine);
  const listTypes = new Set(['bulletList', 'orderedList']);
  const opts = (seed: number, numRuns = 200) => ({ seed, numRuns });

  const asHardBreakParagraph = (lines: string[]): JSONContent => {
    const content: JSONContent[] = [];
    lines.forEach((l, i) => {
      if (i > 0) content.push({ type: 'hardBreak' });
      if (l) content.push({ type: 'text', text: l });
    });
    return { type: 'doc', content: [{ type: 'paragraph', ...(content.length ? { content } : {}) }] };
  };

  it('normalization is idempotent for pasted text and hard-break drafts', () => {
    fc.assert(
      fc.property(fc.array(line, { minLength: 1, maxLength: 8 }), (lines) => {
        const pasted = plainTextToComposerDocument(lines.join('\n'));
        expect(normalizeComposerDocumentJSON(pasted)).toEqual(pasted);
        const draft = normalizeComposerDocumentJSON(asHardBreakParagraph(lines));
        expect(normalizeComposerDocumentJSON(draft)).toEqual(draft);
      }),
      opts(0x2b01),
    );
  });

  // Every row the document normalizer turns into a list item must be a row the Enter
  // continuation also recognizes, with the same marker width — otherwise a restored
  // draft looks like a list but Enter stops continuing it (056af4b1ccc, d100d3ce86b,
  // ac52ef8e90a: 7/8/9-digit ordinals; e86d764ef70: `+` bullets).
  it('every promoted list row is also an Enter-continuable row with the same prefix width', () => {
    fc.assert(
      fc.property(fc.oneof(bulletLine, orderedLine), (row) => {
        // Task rows legitimately continue with the longer `- [ ] ` prefix.
        fc.pre(!/^[-+*•][ \t]+\[[ xX]\]/.test(row));
        const doc = plainTextToComposerDocument(row);
        const list = doc.content?.[0];
        expect(list && listTypes.has(list.type ?? '')).toBe(true);
        const itemText = list!.content![0].content![0].content?.[0]?.text ?? '';
        const match = matchListPrefix(row);
        expect([row, match?.prefixLength]).toEqual([row, row.length - itemText.length]);
      }),
      opts(0x2b02, 300),
    );
  });

  // 2ada3b4508f / ac5e077c683: the CJK ordinal is not Markdown; pasted, restored or
  // dictated text never becomes a 、 list, whatever the number.
  it('CJK ordinal rows in text never become lists', () => {
    fc.assert(
      fc.property(fc.array(fc.oneof(cjkLine, line), { minLength: 1, maxLength: 6 }), (lines) => {
        for (const doc of [plainTextToComposerDocument(lines.join('\n')), normalizeComposerDocumentJSON(asHardBreakParagraph(lines))]) {
          for (const block of doc.content ?? []) {
            if (block.type === 'orderedList') expect(block.attrs?.marker).not.toBe('、');
          }
        }
      }),
      opts(0x2b03),
    );
  });

  // 0a0e7afe65a / 4cbf5db2f96 / d100d3ce86b: marker-shaped rows inside a fenced block stay
  // literal — whether the draft stores each row as its own paragraph or groups rows with
  // hard breaks — paragraphs wholly inside the fence keep their exact structure, and the
  // row after the closing fence is promoted again.
  it('fenced blocks keep marker-shaped rows literal under any paragraph grouping', () => {
    const fence = fc.constantFrom('```', '```ts', '~~~', '````');
    const hardBreakParagraph = (rows: string[]): JSONContent => (asHardBreakParagraph(rows).content as JSONContent[])[0];
    fc.assert(
      fc.property(
        fence,
        fc.array(fc.oneof(bulletLine, orderedLine, plainLine), { minLength: 1, maxLength: 5 }),
        bulletLine,
        fc.array(fc.boolean(), { minLength: 8, maxLength: 8 }),
        (open, inner, after, cuts) => {
          const close = open.startsWith('~') ? '~~~' : open.replace(/[a-z]+$/, '');
          const rows = [open, ...inner.filter((l) => !/^ {0,3}(`{3,}|~{3,})/.test(l)), close, after];
          // Group rows into paragraphs: a cut after row i starts a new paragraph.
          const groups: string[][] = [[]];
          rows.forEach((row, i) => {
            groups.at(-1)!.push(row);
            if (i < rows.length - 1 && (cuts[i] ?? true)) groups.push([]);
          });
          const document: JSONContent = { type: 'doc', content: groups.map(hardBreakParagraph) };
          const normalized = normalizeComposerDocumentJSON(document).content ?? [];
          const lists = normalized.filter((b) => listTypes.has(b.type ?? ''));
          expect([rows, lists.length]).toEqual([rows, 1]);
          expect(normalized.at(-1)?.type).toBe('bulletList');
          // Groups that lie strictly between the opening and closing fence rows are untouched.
          let row = 0;
          groups.forEach((group, gi) => {
            const first = row;
            row += group.length;
            if (first > 0 && row < rows.length - 1) expect(normalized).toContainEqual(document.content![gi]);
          });
        },
      ),
      opts(0x2b04),
    );
  });

  // 3c6730db83f / f833468e5fc: retired routing chips vanish at any depth, nothing else does.
  it('host capability chips are stripped at any depth and everything else survives', () => {
    const leaf = fc.oneof(
      fc.constant<JSONContent>({ type: 'mentionChip', attrs: { kind: 'plugin-capability', label: 'cap' } }),
      fc.constantFrom('file', 'session', 'plugin-resource', 'slash').map((kind) => ({ type: 'mentionChip', attrs: { kind, label: kind } }) as JSONContent),
      fc.string({ minLength: 1, maxLength: 4 }).map((text) => ({ type: 'text', text }) as JSONContent),
    );
    const { node } = fc.letrec<{ node: JSONContent }>((tie) => ({
      node: fc.oneof(
        { depthSize: 'small' },
        leaf,
        fc.tuple(fc.constantFrom('paragraph', 'listItem', 'bulletList', 'orderedList'), fc.array(tie('node'), { maxLength: 4 }))
          .map(([type, content]) => ({ type, content }) as JSONContent),
      ),
    }));
    const isCap = (n: JSONContent) => n.type === 'mentionChip' && n.attrs?.kind === 'plugin-capability';
    const withoutCaps = (n: JSONContent): JSONContent =>
      Array.isArray(n.content) ? { ...n, content: n.content.filter((c) => !isCap(c)).map(withoutCaps) } : n;
    fc.assert(
      fc.property(fc.array(node, { maxLength: 5 }), (content) => {
        const doc = { type: 'doc', content };
        const stripped = stripHostCapabilityChips(doc);
        expect(stripped).toEqual(withoutCaps(doc));
        expect(stripHostCapabilityChips(stripped)).toEqual(stripped);
      }),
      opts(0x2b05),
    );
  });

  // e0ca17d6181: consecutive failed optimistic sends come back in FIFO order at a stable
  // cursor, each sealed by an empty paragraph, without disturbing the newer draft.
  it('sequential failed-send restores keep FIFO order around the current draft', () => {
    const para = (t: string): JSONContent => ({ type: 'paragraph', content: [{ type: 'text', text: t }] });
    fc.assert(
      fc.property(
        fc.array(fc.array(fc.constantFrom('a', 'b', 'c'), { minLength: 1, maxLength: 3 }), { minLength: 1, maxLength: 4 }),
        fc.array(fc.constantFrom('x', 'y'), { maxLength: 3 }),
        fc.nat({ max: 4 }),
        (failed, draft, at) => {
          let document: JSONContent = { type: 'doc', content: draft.map(para) };
          let cursor = at;
          failed.forEach((texts, i) => {
            const r = insertComposerDocumentForRestore({ type: 'doc', content: texts.map((t) => para(`${i}${t}`)) }, document, cursor);
            document = r.document;
            cursor = r.nextInsertAt;
          });
          const current = draft.length > 0 ? draft.map(para) : [{ type: 'paragraph' }];
          const k = Math.min(at, current.length);
          const restored = failed.flatMap((texts, i) => [...texts.map((t) => para(`${i}${t}`)), { type: 'paragraph' }]);
          expect(document.content).toEqual([...current.slice(0, k), ...restored, ...current.slice(k)]);
        },
      ),
      opts(0x2b06),
    );
  });
});
