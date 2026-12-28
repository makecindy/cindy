import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { SentInlineAtomBody } from '@/session/SentInlineAtomBody';
import { ReadingScaleContext } from '@/theme/ReadingScaleContext';
import type { ReadingScale } from '@/theme/tokens';

const native = vi.hoisted(() => ({
  view: vi.fn((props: { children: React.ReactNode; style?: unknown }) => props.children),
  quote: vi.fn(() => null),
  reference: vi.fn((props: { label: string; onPress?: () => void }) => props.label),
}));
vi.mock('react-native', () => ({ View: native.view, StyleSheet: { create: (styles: unknown) => styles } }));
vi.mock('@/components/AppText', () => ({ Text: 'Text' }));
vi.mock('lucide-react-native', () => ({ FileText: 'FileText' }));
vi.mock('@/session/InlineQuoteChip', () => ({ InlineQuoteChip: native.quote }));
vi.mock('@/session/InlineReferenceChip', () => ({ InlineReferenceChip: native.reference }));
vi.mock('@/theme', () => ({
  useTheme: () => ({ colors: { textSecondary: '#333' } }), useThemedStyles: () => ({}),
  lineHeight: { bodyLarge: 20 }, spacing: { xs: 4 }, iconSize: { sm: 16 }, iconStroke: { regular: 2 },
}));

function renderSentBody(props: React.ComponentProps<typeof SentInlineAtomBody>, size: ReadingScale = 'md') {
  native.view.mockClear();
  native.quote.mockClear();
  native.reference.mockClear();
  return renderToStaticMarkup(React.createElement(ReadingScaleContext.Provider, { value: size },
    React.createElement(SentInlineAtomBody, props)));
}

describe('production sent atom body', () => {
  it('routes text through its caller renderer and keeps atom payloads behind their chips', () => {
    const renderText = vi.fn((text: string) => React.createElement('markdown', null, text));
    const open = vi.fn();
    const html = renderSentBody({ tokens: [
      { kind: 'text', text: '**bold**' }, { kind: 'quote', quote: { text: 'Quote' } },
      { kind: 'pasted', text: 'Private payload', display: 'Pasted text' }, { kind: 'slash', text: '/help' },
    ], renderText, onOpenPayload: open });
    expect(renderText).toHaveBeenCalledWith('**bold**', 0);
    expect(html).toContain('<markdown>**bold**</markdown>');
    expect(native.quote).toHaveBeenCalledOnce();
    expect(native.reference.mock.calls.map(([props]) => props.label)).toEqual(['Pasted text', '/help']);
    expect(html).not.toContain('Private payload');
    native.reference.mock.calls[0][0].onPress?.();
    expect(open).toHaveBeenCalledWith({ kind: 'text', title: 'Pasted text', body: 'Private payload' });
  });

  it('clamps structured long content as a whole without allowing hidden payload interaction', () => {
    const props: React.ComponentProps<typeof SentInlineAtomBody> = {
      tokens: [{ kind: 'pasted', text: 'Hidden payload', display: 'Pasted text' }],
      interactiveAtoms: false, maxVisibleLines: 3, onOpenPayload: vi.fn(),
    };
    for (const [size, maxHeight] of [['md', 68], ['xl', 83]] as const) {
      renderSentBody(props, size);
      expect(native.view.mock.lastCall?.[0].style).toContainEqual({ maxHeight, overflow: 'hidden' });
      expect(native.reference.mock.lastCall?.[0].onPress).toBeUndefined();
    }
    const source = readFileSync(resolve(process.cwd(), 'src/session/MessageRenderer.tsx'), 'utf8');
    const ast = ts.createSourceFile('renderer.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    let initializer: ts.Expression | undefined;
    function visit(node: ts.Node) {
      if (ts.isVariableDeclaration(node) && node.name.getText(ast) === 'collapseMeasureEnabled') initializer = node.initializer;
      ts.forEachChild(node, visit);
    }
    visit(ast);
    if (!initializer) throw new Error('Missing production long-message measurement gate');
    const measure = new Function('isUser', 'hookSource', 'item', 'displayBubbleBody', 'collapseThreshold', 'mayExceedVisualLineThreshold', 'rendersSentInlineBody', 'return (' + initializer.getText(ast) + ');');
    expect(measure(true, undefined, { message: { kind: 'user' } }, 'Pasted text\n'.repeat(20), 3, () => true, true)).toBe(true);
    expect(measure(true, undefined, { message: { kind: 'user', systemCardType: 'notice' } }, 'Pasted text\n'.repeat(20), 3, () => true, true)).toBe(false);
  });
});
import { formatQuoteForSend, parseChatQuoteSegments } from '@cindy/maker-shared/chat-quotes';
import {
  buildSentInlineTokens,
  buildVisibleSentInlineTokens,
  sentInlineTokensDisplayText,
} from '@/session/sentMessageAtoms';

describe('sent message atoms', () => {
  it('splits exact pasted-text and slash ranges without guessing', () => {
    const text = '/compact before first\nsecond after';
    expect(buildSentInlineTokens(
      text,
      [{ start: 16, end: 28, display: 'Pasted text (2 lines)' }],
      [{ start: 0, end: 8 }],
    )).toEqual([
      { kind: 'slash', text: '/compact' },
      { kind: 'text', text: ' before ' },
      { kind: 'pasted', text: 'first\nsecond', display: 'Pasted text (2 lines)' },
      { kind: 'text', text: ' after' },
    ]);
  });

  it('preserves quote/text order while projecting atom ranges around quote blocks', () => {
    const quoteA = formatQuoteForSend({ text: 'quoted A' });
    const quoteB = formatQuoteForSend({ text: 'quoted B', sourcePath: 'src/b.ts' });
    const source = `${quoteA}\n\n/help before\n\n${quoteB}\n\nlong\ntext after`;
    const pasteStart = source.indexOf('long\ntext');
    const slashStart = source.indexOf('/help');
    const tokens = buildVisibleSentInlineTokens(
      source,
      parseChatQuoteSegments(source),
      [{ start: pasteStart, end: pasteStart + 9, display: 'Pasted text (2 lines)' }],
      [{ start: slashStart, end: slashStart + 5 }],
    );

    expect(tokens).toEqual([
      { kind: 'quote', quote: { text: 'quoted A' } },
      { kind: 'slash', text: '/help' },
      { kind: 'text', text: ' before' },
      { kind: 'quote', quote: { text: 'quoted B', sourcePath: 'src/b.ts' } },
      { kind: 'pasted', text: 'long\ntext', display: 'Pasted text (2 lines)' },
      { kind: 'text', text: ' after' },
    ]);
    expect(sentInlineTokensDisplayText(tokens)).toBe(
      'quoted A\n/help before\nquoted B\nPasted text (2 lines) after',
    );
  });

  it('keeps sent ranges on repeated body text after a mixed-ending quote', () => {
    const body = '/help payload';
    const quoteText = [body, '', body].join('\n');
    const quote = formatQuoteForSend({ text: quoteText }).replace('\n', '\r\n');
    const separator = '\r\n\n';
    const content = [quote, body, quote, body].join(separator);
    const bodyStarts = [quote.length + separator.length, content.length - body.length];
    const pastes = bodyStarts.map(start => ({ start: start + 6, end: start + body.length, display: 'Pasted text' }));
    const commands = bodyStarts.map(start => ({ start, end: start + 5 }));

    const tokens = [
      { kind: 'quote', quote: { text: quoteText } },
      { kind: 'slash', text: '/help' },
      { kind: 'text', text: ' ' },
      { kind: 'pasted', text: 'payload', display: 'Pasted text' },
    ];
    expect(buildVisibleSentInlineTokens(content, parseChatQuoteSegments(content), pastes, commands))
      .toEqual([...tokens, ...tokens]);
  });

  it('projects pasted payloads to the same visible chip labels used by the message stream', () => {
    const text = 'before private payload after';
    const start = text.indexOf('private payload');

    expect(sentInlineTokensDisplayText(buildVisibleSentInlineTokens(
      text,
      [{ kind: 'text', text }],
      [{ start, end: start + 'private payload'.length, display: 'Pasted text (1 line)' }],
    ))).toBe('before Pasted text (1 line) after');
  });

  it('projects Pi runtime /skill: chips to the human slash label', () => {
    expect(sentInlineTokensDisplayText(buildSentInlineTokens(
      '/skill:git follow-up',
      [],
      [{ start: 0, end: 10 }],
    ))).toBe('/git follow-up');
  });
});
