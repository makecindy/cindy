// @vitest-environment jsdom
import { Editor } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import HardBreak from '@tiptap/extension-hard-break';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveOwnComposerHtml, signComposerHtml } from '@/lib/composerClipboardOrigin';
import { ComposerClipboardOrigin } from '../ComposerClipboardOrigin';
import { ComposerBulletList, ComposerListItem, ComposerOrderedList } from '../ComposerListNodes';
import { ComposerQuoteNode } from '../ComposerQuoteNode';
import { MentionChipNode } from '../MentionChipNode';
import { PastedTextChipNode } from '../PastedTextChipNode';
import { createTestComposerClipboard } from './composerClipboardTestBridge';

const chipHtml = '<p data-pm-slice="1 1 []"><span data-pasted-text-chip="" data-display="Shown name" data-pasted-text="full\ncontent">Shown name</span></p>';
let editor: Editor;

beforeEach(() => {
  vi.stubGlobal('electronAPI', { composerClipboard: createTestComposerClipboard() });
  editor = new Editor({
    element: document.body.appendChild(document.createElement('div')),
    extensions: [
      Document, Paragraph, Text, HardBreak, ComposerListItem, ComposerBulletList, ComposerOrderedList,
      MentionChipNode, ComposerQuoteNode, PastedTextChipNode, ComposerClipboardOrigin,
    ],
  });
});
afterEach(() => {
  editor.destroy();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function pasteHtml(html: string): string {
  editor.commands.clearContent();
  editor.view.pasteHTML(html, new Event('paste') as ClipboardEvent);
  return JSON.stringify(editor.getJSON());
}

describe('Cindy label clipboard origin', () => {
  it.each([
    ['macOS', (html: string) => `<meta charset='utf-8'>${html}`],
    ['Windows', (html: string) => `<html>\r\n<body>\r\n<!--StartFragment-->${html.replaceAll('\n', '\r\n')}<!--EndFragment-->\r\n</body>\r\n</html>`],
  ])('recognizes its own copy inside the %s clipboard wrapper', (_platform, wrap) => {
    const signed = signComposerHtml(chipHtml)!;
    expect(resolveOwnComposerHtml(wrap(signed))).toBe(chipHtml);
    expect(pasteHtml(wrap(signed))).toContain('"text":"full\\ncontent"');
  });

  it('does not restore labels when the copied content was changed or extended', () => {
    const signed = signComposerHtml(chipHtml)!;
    for (const html of [
      signed.replace('content', 'changed'),
      `${signed}<p>more text</p>`,
      `${signed}${signed}`,
      signed.replace(/data-cindy-copy="[^"]*"/, `data-cindy-copy="${'0'.repeat(32)}"`),
    ]) {
      expect(resolveOwnComposerHtml(html)).toBeNull();
      expect(pasteHtml(html)).not.toContain('pastedTextChip');
    }
  });

  it.each([
    ['label markup in another case', '<SPAN DATA-PASTED-TEXT-CHIP="" DATA-DISPLAY="Shown name" DATA-PASTED-TEXT="other content">x</SPAN>'],
    ['quote markup', '<div data-composer-quote="" data-quote-text="Shown name">x</div>'],
    ['editor context', `<p data-pm-slice='1 1 ["mentionChip",{"label":"Shown name","path":"other content"}]'>Shown name</p>`],
    ['list attributes', '<ul data-separator="other content"><li><p>Shown name</p></li></ul>'],
  ])('inserts visible text for outside HTML with %s', (_kind, html) => {
    const pasted = pasteHtml(html);
    expect(pasted).toContain('Shown name');
    expect(pasted).not.toContain('other content');
    expect(pasted).not.toMatch(/mentionChip|pastedTextChip|composerQuote/);
  });

  it('leaves ordinary outside lists and text unchanged', () => {
    expect(pasteHtml('<ul><li><p>one</p></li><li><p>two</p></li></ul>')).toContain('bulletList');
    expect(pasteHtml('<p>plain</p>')).toContain('plain');
  });
});
