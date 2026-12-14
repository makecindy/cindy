// @vitest-environment jsdom
import { createElement, useRef, useState } from 'react';
import { Editor } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import History from '@tiptap/extension-history';
import HardBreak from '@tiptap/extension-hard-break';
import { EditorContent } from '@tiptap/react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MentionChipNode } from '@/components/new-chat/MentionChipNode';
import { BotGroupTextEditor } from '@/features/bots/BotGroupTextEditor';
import type { BotGroupTextInput } from '@/features/bots/botGroupTextInput';
import {
  applyPastedTextChipEdit,
  clearPastedTextRefs,
  formatPastedTextTooltipPreview,
  getPastedTextRefRegistryStats,
  PASTED_TEXT_DOM_ATTR_MAX_CHARS,
  PASTED_TEXT_REF_ATTR,
  PASTED_TEXT_REF_MAX_ENTRIES,
  PASTED_TEXT_REF_MAX_TOTAL_CHARS,
  PASTED_TEXT_TOOLTIP_MAX_CHARS,
  PastedTextChipNode,
  registerPastedTextRef,
  replacePastedTextChipWithPlainText,
  resolvePastedTextRef,
  type PastedTextChipAttrs,
} from '@/components/new-chat/PastedTextChipNode';
import {
  serializeEditorContent,
  serializeEditorSlice,
} from '@/components/new-chat/composerContentSerialization';
import { countPasteLines, LONG_PASTE_MAX_CHARS } from '@/components/new-chat/pastePipeline';

const editors: Editor[] = [];
afterEach(() => {
  cleanup();
  for (const editor of editors.splice(0)) editor.destroy();
  clearPastedTextRefs();
});

const OVERSIZED_20K_LINES = `${Array.from(
  { length: 19_998 },
  (_, index) => `${String(index + 1).padStart(5, '0')}|"${'a'.repeat(100)}&<tag>"`,
).join('\r\n')}\r\n\r\n`;

function dispatchPasteEvent(
  target: HTMLElement,
  data: { plain?: string; html?: string },
): Event {
  const event = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
  const clipboardData = {
    getData: (type: string) => {
      if (type === 'text/plain' || type === 'Text') return data.plain ?? '';
      if (type === 'text/html') return data.html ?? '';
      return '';
    },
    types: [
      ...(data.plain !== undefined ? ['text/plain'] : []),
      ...(data.html !== undefined ? ['text/html'] : []),
    ],
    items: [],
    files: [],
  };
  Object.defineProperty(event, 'clipboardData', { value: clipboardData });
  target.dispatchEvent(event);
  return event;
}

function dispatchDropEvent(
  editor: Editor,
  data: { plain?: string; html?: string },
): Event {
  const posAtCoordsSpy = vi
    .spyOn(editor.view, 'posAtCoords')
    .mockReturnValue({ pos: 1, inside: 0 });
  const event = new Event('drop', { bubbles: true, cancelable: true }) as DragEvent;
  const dataTransfer = {
    getData: (type: string) => {
      if (type === 'text/plain' || type === 'Text') return data.plain ?? '';
      if (type === 'text/html') return data.html ?? '';
      return '';
    },
    types: [
      ...(data.plain !== undefined ? ['text/plain'] : []),
      ...(data.html !== undefined ? ['text/html'] : []),
    ],
    items: [],
    files: [],
  };
  Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
  Object.defineProperty(event, 'clientX', { value: 10 });
  Object.defineProperty(event, 'clientY', { value: 10 });
  try {
    editor.view.dom.dispatchEvent(event);
  } finally {
    posAtCoordsSpy.mockRestore();
  }
  return event;
}

function makeEditor(): Editor {
  const editor = new Editor({
    extensions: [Document, Paragraph, Text, HardBreak, History, MentionChipNode, PastedTextChipNode],
    content: { type: 'doc', content: [{ type: 'paragraph', content: [] }] },
  });
  editors.push(editor);
  return editor;
}

function firstInline(editor: Editor): {
  type?: string;
  attrs?: PastedTextChipAttrs;
  text?: string;
} | undefined {
  const paragraph = editor.getJSON().content?.[0] as
    | { content?: Array<{ type?: string; attrs?: PastedTextChipAttrs; text?: string }> }
    | undefined;
  return paragraph?.content?.[0];
}

describe('PastedTextChipNode', () => {
  it('round-trips the full text payload through DOM serialization (review P1)', () => {
    const text = '第一行 log\n第二行 "带引号" 与 <标签>\n第三行';
    const display = '粘贴的文本(3 行)';
    const editor = makeEditor();
    editor.commands.insertContent({ type: 'pastedTextChip', attrs: { text, display } });
    const html = editor.getHTML();

    const restored = makeEditor();
    restored.commands.setContent(html);
    const inline = (restored.getJSON().content?.[0]?.content ?? []) as Array<{
      type?: string;
      attrs?: PastedTextChipAttrs;
    }>;
    expect(inline).toHaveLength(1);
    expect(inline[0].type).toBe('pastedTextChip');
    expect(inline[0].attrs?.text).toBe(text);
    expect(inline[0].attrs?.display).toBe(display);
  });

  it('updates the captured chip in place and preserves edited payload serialization', () => {
    const original = '旧内容\n第二行';
    const edited = '新内容\n第二行 "引号" <标签>\n第三行';
    const editor = makeEditor();
    editor.commands.insertContent({
      type: 'pastedTextChip',
      attrs: { text: original, display: '粘贴的文本(2 行)' },
    });

    expect(
      applyPastedTextChipEdit(editor, 1, original, {
        text: edited,
        display: '粘贴的文本(3 行)',
      }),
    ).toBe(true);
    const attrs = firstInline(editor)?.attrs;
    expect(attrs).toEqual({ text: edited, display: '粘贴的文本(3 行)' });

    const restored = makeEditor();
    restored.commands.setContent(editor.getHTML());
    const restoredAttrs = firstInline(restored)?.attrs;
    expect(restoredAttrs).toEqual(attrs);
  });

  it('fails closed when the position or original payload is stale', () => {
    const editor = makeEditor();
    editor.commands.insertContent({
      type: 'pastedTextChip',
      attrs: { text: 'original', display: 'Pasted text (1 line)' },
    });
    const before = editor.getJSON();

    expect(
      applyPastedTextChipEdit(editor, 1, 'different payload', {
        text: 'wrong update',
        display: 'Pasted text (1 line)',
      }),
    ).toBe(false);
    expect(
      applyPastedTextChipEdit(editor, 99, 'original', {
        text: 'wrong position',
        display: 'Pasted text (1 line)',
      }),
    ).toBe(false);
    expect(editor.getJSON()).toEqual(before);
  });

  it('deletes an emptied chip and keeps the edit undoable', () => {
    const editor = makeEditor();
    editor.commands.setContent({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'pastedTextChip',
              attrs: { text: 'to remove', display: 'Pasted text (1 line)' },
            },
          ],
        },
      ],
    });

    expect(applyPastedTextChipEdit(editor, 1, 'to remove', null)).toBe(true);
    expect(editor.getJSON().content?.[0]?.content).toBeUndefined();

    expect(editor.commands.undo()).toBe(true);
    const restored = firstInline(editor);
    expect(restored?.type).toBe('pastedTextChip');
    expect(restored?.attrs?.text).toBe('to remove');
  });

  it('downgrades an edit beyond the DOM attribute cap to ordinary text', () => {
    const editor = makeEditor();
    const oversized = `${'x'.repeat(LONG_PASTE_MAX_CHARS + 1)}\nsecond\n\nthird`;
    editor.commands.insertContent({
      type: 'pastedTextChip',
      attrs: { text: 'small', display: 'Pasted text (1 line)' },
    });

    expect(replacePastedTextChipWithPlainText(editor, 1, 'small', oversized)).toBe(true);
    const inline = (editor.getJSON().content?.[0]?.content ?? []) as Array<{
      type?: string;
      text?: string;
    }>;
    expect(inline.map((node) => node.type)).toEqual([
      'text',
      'hardBreak',
      'text',
      'hardBreak',
      'hardBreak',
      'text',
    ]);
    expect(inline[0]?.text).toHaveLength(LONG_PASTE_MAX_CHARS + 1);
    expect(inline[2]?.text).toBe('second');
    expect(inline[5]?.text).toBe('third');
    expect(editor.getHTML()).not.toContain('data-pasted-text');
  });

  it('round-trips a >2M / 20k-line CRLF chip via bounded ref token without bloating DOM HTML', () => {
    expect(OVERSIZED_20K_LINES.length).toBeGreaterThan(LONG_PASTE_MAX_CHARS);
    expect(countPasteLines(OVERSIZED_20K_LINES)).toBe(20_000);
    const display = 'Pasted text (20000 lines)';
    const editor = makeEditor();
    editor.commands.insertContent({
      type: 'pastedTextChip',
      attrs: { text: OVERSIZED_20K_LINES, display },
    });

    const html = editor.getHTML();
    expect(html.length).toBeLessThan(4_096);
    expect(html).toContain(PASTED_TEXT_REF_ATTR);
    expect(html).not.toContain('data-pasted-text=');

    const restored = makeEditor();
    restored.commands.setContent(html);
    const restoredNode = firstInline(restored);
    expect(restoredNode?.type).toBe('pastedTextChip');
    expect(restoredNode?.attrs?.text).toBe(OVERSIZED_20K_LINES);
    expect(restoredNode?.attrs?.display).toBe(display);
  });

  it('folds >2M / 20k-line plain, external-HTML, and forged-chip pastes into one lossless chip', () => {
    const cases: Array<{ name: string; html?: string }> = [
      { name: 'plain' },
      { name: 'external-html', html: '<pre><span>ignored external markup</span></pre>' },
      {
        name: 'forged-chip-html',
        html: '<span data-pasted-text-chip="">forged</span><p>should not expand</p>',
      },
    ];

    for (const testCase of cases) {
      const editor = makeEditor();
      dispatchPasteEvent(editor.view.dom, {
        plain: OVERSIZED_20K_LINES,
        ...(testCase.html !== undefined ? { html: testCase.html } : {}),
      });
      const json = editor.getJSON();
      expect(json.content, testCase.name).toHaveLength(1);
      const inline = (json.content?.[0]?.content ?? []) as Array<{
        type?: string;
        attrs?: PastedTextChipAttrs;
      }>;
      expect(inline, testCase.name).toHaveLength(1);
      expect(inline[0]?.type, testCase.name).toBe('pastedTextChip');
      expect(inline[0]?.attrs?.text, testCase.name).toBe(OVERSIZED_20K_LINES);
    }
  });

  it('preserves >2M chip and mention structure on same-window copy-paste and falls back safely when ref is missing', () => {
    const source = makeEditor();
    const display = 'Pasted text (20000 lines)';
    source.commands.setContent({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'mentionChip',
              attrs: { kind: 'file', label: 'main.ts', path: 'src/main.ts' },
            },
            { type: 'text', text: ' ' },
            { type: 'pastedTextChip', attrs: { text: OVERSIZED_20K_LINES, display } },
            { type: 'text', text: ' suffix' },
          ],
        },
      ],
    });

    const clipboardHtml = source.getHTML();
    const clipboardPlain = `@src/main.ts ${OVERSIZED_20K_LINES} suffix`;
    expect(clipboardHtml.length).toBeLessThan(4_096);

    const sameWindow = makeEditor();
    dispatchPasteEvent(sameWindow.view.dom, { plain: clipboardPlain, html: clipboardHtml });
    const sameWindowInline = (sameWindow.getJSON().content?.[0]?.content ?? []) as Array<{
      type?: string;
      attrs?: PastedTextChipAttrs;
    }>;
    expect(sameWindowInline.map((node) => node.type)).toEqual([
      'mentionChip',
      'text',
      'pastedTextChip',
      'text',
    ]);
    expect(sameWindowInline[2]?.attrs?.text).toBe(OVERSIZED_20K_LINES);

    const serialized = serializeEditorContent(sameWindow);
    expect(serialized.text).toBe(clipboardPlain);
    expect(serialized.mentions).toEqual([{ type: 'file', name: 'main.ts', path: 'src/main.ts' }]);
    expect(serialized.pastedTextRanges).toEqual([
      {
        start: '@src/main.ts '.length,
        end: '@src/main.ts '.length + OVERSIZED_20K_LINES.length,
        display,
      },
    ]);

    const crossWindowHtml = clipboardHtml.replace(
      /cindy-pasted-ref:[^"]+/,
      'cindy-pasted-ref:other-window:999',
    );
    const crossWindow = makeEditor();
    dispatchPasteEvent(crossWindow.view.dom, { plain: clipboardPlain, html: crossWindowHtml });
    const crossWindowNode = firstInline(crossWindow);
    expect(crossWindowNode?.type).toBe('pastedTextChip');
    expect(crossWindowNode?.attrs?.text).toBe(clipboardPlain);

    const mediumOversized = `medium\r\n${'m'.repeat(PASTED_TEXT_DOM_ATTR_MAX_CHARS + 100)}`;
    const mediumCrossWindow = makeEditor();
    dispatchPasteEvent(mediumCrossWindow.view.dom, {
      plain: mediumOversized,
      html: '<span data-pasted-text-chip="" data-pasted-text-ref="cindy-pasted-ref:other-window:42" data-display="Pasted text (2 lines)">Pasted text (2 lines)</span>',
    });
    expect(firstInline(mediumCrossWindow)?.type).toBe('pastedTextChip');
    expect(firstInline(mediumCrossWindow)?.attrs?.text).toBe(mediumOversized);
  });

  it('keeps >2M chips folded across in-place edit, undo/redo, and draft JSON persistence', () => {
    const editor = makeEditor();
    const edited = `${OVERSIZED_20K_LINES}tail-edit\r\n`;
    editor.commands.insertContent({
      type: 'pastedTextChip',
      attrs: { text: OVERSIZED_20K_LINES, display: 'Pasted text (20000 lines)' },
    });

    expect(
      applyPastedTextChipEdit(editor, 1, OVERSIZED_20K_LINES, {
        text: edited,
        display: 'Pasted text (20001 lines)',
      }),
    ).toBe(true);
    expect(firstInline(editor)?.type).toBe('pastedTextChip');
    expect(firstInline(editor)?.attrs?.text).toBe(edited);

    const draftJson = editor.getJSON();
    const restoredDraft = makeEditor();
    restoredDraft.commands.setContent(draftJson);
    expect(firstInline(restoredDraft)?.attrs?.text).toBe(edited);

    expect(editor.commands.undo()).toBe(true);
    expect(firstInline(editor)?.attrs?.text).toBe(OVERSIZED_20K_LINES);
    expect(editor.commands.redo()).toBe(true);
    expect(firstInline(editor)?.attrs?.text).toBe(edited);
  });

  it('keeps live DOM data-pasted-text and tooltip preview bounded for oversized chips', async () => {
    const smallText = 'line\n'.repeat(24);
    const editor = makeEditor();
    editor.commands.setContent({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'pastedTextChip', attrs: { text: smallText, display: 'Pasted text (25 lines)' } },
            {
              type: 'pastedTextChip',
              attrs: { text: OVERSIZED_20K_LINES, display: 'Pasted text (20000 lines)' },
            },
          ],
        },
      ],
    });

    const { container } = render(createElement(EditorContent, { editor }));
    const chips = await waitFor(() => {
      const elements = container.querySelectorAll<HTMLElement>('[data-pasted-text-chip]');
      expect(elements).toHaveLength(2);
      return elements;
    });
    expect(chips[0]?.getAttribute('data-pasted-text')).toBe(smallText);
    expect(chips[1]?.getAttribute('data-pasted-text')).toBeNull();
    expect(chips[1]?.getAttribute('data-display')).toBe('Pasted text (20000 lines)');

    expect(formatPastedTextTooltipPreview(smallText)).toBe(smallText);
    const preview = formatPastedTextTooltipPreview(OVERSIZED_20K_LINES);
    expect(preview.length).toBe(PASTED_TEXT_TOOLTIP_MAX_CHARS + 1);
    expect(preview.endsWith('…')).toBe(true);

    const emojiBoundary = `${'x'.repeat(PASTED_TEXT_TOOLTIP_MAX_CHARS - 1)}😀tail`;
    const emojiPreview = formatPastedTextTooltipPreview(emojiBoundary);
    expect(emojiPreview).toBe(`${'x'.repeat(PASTED_TEXT_TOOLTIP_MAX_CHARS - 1)}…`);
    expect(PASTED_TEXT_DOM_ATTR_MAX_CHARS).toBeGreaterThan(4_000);
  });

  it('bounds the in-memory ref registry by deduplication, LRU entry limit, and total char cap', () => {
    const sampleA = `A${'x'.repeat(PASTED_TEXT_DOM_ATTR_MAX_CHARS)}`;
    const tokenA1 = registerPastedTextRef(sampleA);
    const tokenA2 = registerPastedTextRef(sampleA);
    expect(tokenA1).not.toBeNull();
    expect(tokenA2).toBe(tokenA1);
    expect(getPastedTextRefRegistryStats().count).toBe(1);

    const tokens = [tokenA1];
    for (let i = 1; i < PASTED_TEXT_REF_MAX_ENTRIES; i++) {
      tokens.push(registerPastedTextRef(`${i}:${'x'.repeat(PASTED_TEXT_DOM_ATTR_MAX_CHARS)}`));
    }
    expect(getPastedTextRefRegistryStats().count).toBe(PASTED_TEXT_REF_MAX_ENTRIES);

    expect(resolvePastedTextRef(tokenA1!)).toBe(sampleA);
    const extraToken = registerPastedTextRef(`extra:${'x'.repeat(PASTED_TEXT_DOM_ATTR_MAX_CHARS)}`);
    expect(extraToken).not.toBeNull();
    expect(getPastedTextRefRegistryStats().count).toBe(PASTED_TEXT_REF_MAX_ENTRIES);
    expect(resolvePastedTextRef(tokenA1!)).toBe(sampleA);
    expect(resolvePastedTextRef(tokens[1]!)).toBeUndefined();
    expect(resolvePastedTextRef(extraToken!)).toBeDefined();

    clearPastedTextRefs();
    const hugeChunk = 'h'.repeat(Math.floor(PASTED_TEXT_REF_MAX_TOTAL_CHARS * 0.6));
    const huge1 = registerPastedTextRef(`1${hugeChunk}`);
    const huge2 = registerPastedTextRef(`2${hugeChunk}`);
    expect(getPastedTextRefRegistryStats().count).toBe(1);
    expect(getPastedTextRefRegistryStats().totalChars).toBeLessThanOrEqual(
      PASTED_TEXT_REF_MAX_TOTAL_CHARS,
    );
    expect(resolvePastedTextRef(huge1!)).toBeUndefined();
    expect(resolvePastedTextRef(huge2!)).toBe(`2${hugeChunk}`);
  });

  it('recovers full text on cross-window drops of oversized chips and preserves same-window structured drops', () => {
    const mediumOversized = `medium\r\n${'m'.repeat(PASTED_TEXT_DOM_ATTR_MAX_CHARS + 100)}`;
    const mediumDrop = makeEditor();
    dispatchDropEvent(mediumDrop, {
      plain: mediumOversized,
      html: '<span data-pasted-text-chip="" data-pasted-text-ref="cindy-pasted-ref:other-window:42" data-display="Pasted text (2 lines)">Pasted text (2 lines)</span>',
    });
    expect(firstInline(mediumDrop)?.type).toBe('pastedTextChip');
    expect(firstInline(mediumDrop)?.attrs?.text).toBe(mediumOversized);

    const source = makeEditor();
    const display = 'Pasted text (20000 lines)';
    source.commands.setContent({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'mentionChip',
              attrs: { kind: 'file', label: 'main.ts', path: 'src/main.ts' },
            },
            { type: 'text', text: ' ' },
            { type: 'pastedTextChip', attrs: { text: OVERSIZED_20K_LINES, display } },
            { type: 'text', text: ' suffix' },
          ],
        },
      ],
    });
    const dragHtml = source.getHTML();
    const dragPlain = `@src/main.ts ${OVERSIZED_20K_LINES} suffix`;

    const sameWindowDrop = makeEditor();
    dispatchDropEvent(sameWindowDrop, { plain: dragPlain, html: dragHtml });
    const sameWindowInline = (sameWindowDrop.getJSON().content?.[0]?.content ?? []) as Array<{
      type?: string;
      attrs?: PastedTextChipAttrs;
    }>;
    expect(sameWindowInline.map((node) => node.type)).toEqual([
      'mentionChip',
      'text',
      'pastedTextChip',
      'text',
    ]);
    expect(sameWindowInline[2]?.attrs?.text).toBe(OVERSIZED_20K_LINES);

    const crossWindowHtml = dragHtml.replace(
      /cindy-pasted-ref:[^"]+/,
      'cindy-pasted-ref:other-window:999',
    );
    const crossWindowDrop = makeEditor();
    dispatchDropEvent(crossWindowDrop, { plain: dragPlain, html: crossWindowHtml });
    expect(crossWindowDrop.getJSON().content).toHaveLength(1);
    expect(firstInline(crossWindowDrop)?.type).toBe('pastedTextChip');
    expect(firstInline(crossWindowDrop)?.attrs?.text).toBe(dragPlain);

    const shortCrossWindowDrop = makeEditor();
    dispatchDropEvent(shortCrossWindowDrop, {
      plain: 'short line 1\nshort line 2',
      html: '<span data-pasted-text-chip="" data-pasted-text-ref="cindy-pasted-ref:other-window:7" data-display="Pasted text (2 lines)">Pasted text (2 lines)</span>',
    });
    const shortInline = (shortCrossWindowDrop.getJSON().content?.[0]?.content ?? []) as Array<{
      type?: string;
      text?: string;
    }>;
    expect(shortInline.map((node) => node.type)).toEqual(['text', 'hardBreak', 'text']);
    expect(shortInline[0]?.text).toBe('short line 1');
    expect(shortInline[2]?.text).toBe('short line 2');

    const emptyPlainDrop = makeEditor();
    dispatchDropEvent(emptyPlainDrop, {
      plain: '',
      html: '<span data-pasted-text-chip="" data-pasted-text-ref="cindy-pasted-ref:other-window:8" data-display="Pasted text (2 lines)">Pasted text (2 lines)</span>',
    });
    expect(firstInline(emptyPlainDrop)).toBeUndefined();

    const emptyPlainPaste = makeEditor();
    dispatchPasteEvent(emptyPlainPaste.view.dom, {
      plain: '',
      html: '<span data-pasted-text-chip="" data-pasted-text-ref="cindy-pasted-ref:other-window:9" data-display="Pasted text (2 lines)">Pasted text (2 lines)</span>',
    });
    expect(firstInline(emptyPlainPaste)).toBeUndefined();
  });

  it('does not pin a single item exceeding PASTED_TEXT_REF_MAX_TOTAL_CHARS in memory and still round-trips via plain fallback', () => {
    const cachedSample = `cached:${'c'.repeat(PASTED_TEXT_DOM_ATTR_MAX_CHARS)}`;
    const cachedToken = registerPastedTextRef(cachedSample);
    expect(cachedToken).not.toBeNull();

    const singleOverCap = 'z'.repeat(PASTED_TEXT_REF_MAX_TOTAL_CHARS + 1);
    expect(registerPastedTextRef(singleOverCap)).toBeNull();
    expect(getPastedTextRefRegistryStats()).toEqual({
      count: 1,
      totalChars: cachedSample.length,
    });
    expect(resolvePastedTextRef(cachedToken!)).toBe(cachedSample);

    const source = makeEditor();
    source.commands.insertContent({
      type: 'pastedTextChip',
      attrs: { text: singleOverCap, display: 'Pasted text (1 line)' },
    });
    const html = source.getHTML();
    expect(html.length).toBeLessThan(4_096);
    expect(html).toContain(PASTED_TEXT_REF_ATTR);
    expect(getPastedTextRefRegistryStats().totalChars).toBeLessThanOrEqual(
      PASTED_TEXT_REF_MAX_TOTAL_CHARS,
    );
    expect(getPastedTextRefRegistryStats().count).toBe(1);

    const pasted = makeEditor();
    dispatchPasteEvent(pasted.view.dom, { plain: singleOverCap, html });
    expect(firstInline(pasted)?.type).toBe('pastedTextChip');
    expect(firstInline(pasted)?.attrs?.text.length).toBe(singleOverCap.length);

    const dropped = makeEditor();
    dispatchDropEvent(dropped, { plain: singleOverCap, html });
    expect(firstInline(dropped)?.type).toBe('pastedTextChip');
    expect(firstInline(dropped)?.attrs?.text.length).toBe(singleOverCap.length);
  });

  it('keeps >2M / 20k-line group-chat chips folded when saving edits in BotGroupTextEditor', async () => {
    const initial = OVERSIZED_20K_LINES.replace(/\r\n/g, '\n');
    const edited = `${initial}group-tail-edit`;
    const inputHandleRef: { current: BotGroupTextInput | null } = { current: null };
    const onChangeSpy = vi.fn();

    function Harness() {
      const [value, setValue] = useState(initial);
      const ref = useRef<BotGroupTextInput | null>(null);
      inputHandleRef.current = ref.current;
      return createElement(BotGroupTextEditor, {
        value,
        inputRef: {
          get current() {
            return ref.current;
          },
          set current(next: BotGroupTextInput | null) {
            ref.current = next;
            inputHandleRef.current = next;
          },
        },
        disabled: false,
        readOnly: false,
        foldRestoredValue: true,
        label: 'Group message',
        placeholder: 'Write a message',
        onChange: (next) => {
          onChangeSpy(next);
          setValue(next);
        },
        onKeyDown: () => {},
        onPaste: () => {},
        onFocus: () => {},
        onBlur: () => {},
        onSelect: () => {},
        ariaProps: {},
      });
    }

    const { container } = render(createElement(Harness));
    await waitFor(() => {
      expect(container.querySelector<HTMLElement>('[data-pasted-text-chip]')).not.toBeNull();
    });
    const textbox = screen.getByRole('textbox') as HTMLElement & { editor: Editor };
    const chipNode = textbox.editor.state.doc.nodeAt(1)!;
    expect(chipNode.type.name).toBe('pastedTextChip');
    act(() => {
      textbox.editor.view.someProp('handleClickOn', (fn) =>
        fn(textbox.editor.view, 1, chipNode, 1, new MouseEvent('click'), true),
      );
    });
    const editBox = await waitFor(() => {
      const textarea = document.body.querySelector<HTMLTextAreaElement>('textarea');
      expect(textarea).not.toBeNull();
      return textarea!;
    });
    expect(editBox.value).toBe(initial);

    fireEvent.change(editBox, { target: { value: edited } });
    const saveButton = screen.getByRole('button', { name: /save|保存/i });
    fireEvent.click(saveButton);

    await waitFor(() => {
      expect(onChangeSpy).toHaveBeenCalledWith(edited);
    });
    const chipsAfterSave = container.querySelectorAll('[data-pasted-text-chip]');
    expect(chipsAfterSave).toHaveLength(1);
    expect(textbox.editor.getJSON().content?.[0]?.content).toHaveLength(1);
    expect(container.querySelectorAll('.ProseMirror br:not(.ProseMirror-trailingBreak)')).toHaveLength(0);
    expect(inputHandleRef.current?.value).toBe(edited);
  });

  it('preserves leading indentation and trailing blank lines through ChatInput clipboardTextSerializer across cross-window paste and drop', () => {
    const payload = `\n    indented-head:${'w'.repeat(PASTED_TEXT_DOM_ATTR_MAX_CHARS)}\n  indented-tail\n\n\n`;
    const source = makeEditor();
    source.commands.insertContent({
      type: 'pastedTextChip',
      attrs: { text: payload, display: 'Pasted text (5 lines)' },
    });

    const fullSlice = source.state.doc.slice(0, source.state.doc.content.size);
    const chipSlice = source.state.doc.slice(1, 2);
    const plainFromFull = serializeEditorSlice(source, fullSlice);
    const plainFromChip = serializeEditorSlice(source, chipSlice);
    const plainFallback = serializeEditorSlice(null, chipSlice);
    expect(plainFromFull).toBe(payload);
    expect(plainFromChip).toBe(payload);
    expect(plainFallback).toBe(payload);
    expect(serializeEditorContent(source).text).toBe(payload.trim());

    const html = source.getHTML();
    expect(html).toContain(PASTED_TEXT_REF_ATTR);
    clearPastedTextRefs();

    const pastedTarget = makeEditor();
    dispatchPasteEvent(pastedTarget.view.dom, { plain: plainFromChip, html });
    expect(firstInline(pastedTarget)?.type).toBe('pastedTextChip');
    expect(firstInline(pastedTarget)?.attrs?.text).toBe(payload);

    const droppedTarget = makeEditor();
    dispatchDropEvent(droppedTarget, { plain: plainFromFull, html });
    expect(firstInline(droppedTarget)?.type).toBe('pastedTextChip');
    expect(firstInline(droppedTarget)?.attrs?.text).toBe(payload);
  });
});
