// @vitest-environment jsdom
import { Activity, createElement, type ReactNode } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { parseBotGroupAttachmentLinkHref } from '@cindy/maker-shared/botGroupChat';
import { parseSettingsNavigationUrl } from '@cindy/maker-shared/settings-navigation';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { classifyChatPathLinkTarget } from '@/session/chatPathCandidate';
import { GroupExternalLinkSpan } from '@/session/GroupExternalLinkSpan';
import { groupExternalLinkDisplay } from '@/session/groupExternalLinkDisplay';
import { isCindyDeepLinkUrl, parseSessionDeepLinkUrl } from '@/session/sessionLinks';
import { executeRenderer, rendererFunction, rendererSource } from './fixtures/messageRendererComponents';

const mocks = vi.hoisted(() => ({ open: vi.fn((_url: string): Promise<void> => Promise.resolve()) }));
vi.mock('react-native', () => ({ Linking: { openURL: mocks.open } }));
vi.mock('@/components/AppText', () => ({ Text: ({ onPress, onLongPress, children }: { onPress?: () => void; onLongPress?: () => void; children: string }) =>
  createElement('button', { onClick: onPress, onContextMenu: onLongPress }, children),
}));
beforeEach(() => vi.useFakeTimers());
afterEach(() => { cleanup(); vi.useRealTimers(); vi.clearAllMocks(); });

const NativeSpan = ({ children, onPress, onLongPress, style }: { children?: ReactNode; onPress?: () => void; onLongPress?: () => void; style?: unknown }) =>
  createElement('span', { 'data-testid': 'native-span', 'data-style': JSON.stringify(style), onClick: onPress, onContextMenu: onLongPress }, children);
const inlineRenderer = executeRenderer<(inline: unknown, index: number, styles: unknown, ctx: unknown) => ReactNode>(
  rendererFunction('renderInline').getText(rendererSource) + '; return renderInline;', {
    GroupExternalLinkSpan, Linking: { openURL: mocks.open }, groupExternalLinkDisplay,
    parseSettingsNavigationUrl, parseSessionDeepLinkUrl, isCindyDeepLinkUrl, classifyChatPathLinkTarget, parseBotGroupAttachmentLinkHref,
    MarkdownSelectableSpan: NativeSpan, UITextView: NativeSpan, Text: NativeSpan, MessageBodyText: NativeSpan,
    clickableInlineStyle: (_styles: unknown, _press: unknown, baseStyle: unknown) => baseStyle,
  });

const url = 'https://example.com/a';
const groupLink = (groupExternalLinks: 'interactive' | 'static' = 'interactive') => inlineRenderer(
  { type: 'link', url, text: 'example.com' }, 0, {}, { groupExternalLinks, SpanText: NativeSpan, baseStyle: { fontSize: 16 } },
);
const span = () => screen.getByTestId('native-span');
const pendingOpen = () => {
  let settle!: () => void;
  mocks.open.mockImplementationOnce(() => new Promise<void>((resolve) => { settle = resolve; }));
  return () => settle();
};

it('opens a group external link once while the first open is still pending', async () => {
  const settle = pendingOpen();
  render(groupLink());
  fireEvent.click(span());
  fireEvent.click(span());
  expect(mocks.open).toHaveBeenCalledTimes(1);
  settle();
  await vi.advanceTimersByTimeAsync(0);
  fireEvent.click(span());
  expect(mocks.open.mock.calls.map(call => call[0])).toEqual([url, url]);
});

it('keeps a rejected open silent and lets the next tap retry', async () => {
  mocks.open.mockRejectedValueOnce(new Error('no handler'));
  render(groupLink());
  fireEvent.click(span());
  await vi.advanceTimersByTimeAsync(0);
  fireEvent.click(span());
  expect(mocks.open).toHaveBeenCalledTimes(2);
});

it('releases the guard when the span is hidden before an open settles', () => {
  mocks.open.mockImplementationOnce(() => new Promise<void>(() => {}));
  const tree = (mode: 'visible' | 'hidden') => createElement(Activity, { mode, children: groupLink() });
  const view = render(tree('visible'));
  fireEvent.click(span());
  expect(mocks.open).toHaveBeenCalledTimes(1);
  view.rerender(tree('hidden'));
  view.rerender(tree('visible'));
  fireEvent.click(span());
  expect(mocks.open).toHaveBeenCalledTimes(2);
});

it('leaves static group links inert', () => {
  render(groupLink('static'));
  fireEvent.click(span());
  expect(mocks.open).not.toHaveBeenCalled();
});

it('keeps a group body link tap inside the span and forwards its long press', () => {
  const onLongPress = vi.fn();
  const parentPress = vi.fn();
  mocks.open.mockImplementationOnce(() => new Promise<void>(() => {}));
  render(createElement('div', { onClick: parentPress },
    createElement('span', { 'data-testid': 'plain' }),
    createElement(GroupExternalLinkSpan, { url, stopPropagation: true, onLongPress, children: 'example.com' })));
  const link = screen.getByRole('button', { name: 'example.com' });
  fireEvent.click(screen.getByTestId('plain'));
  expect(parentPress).toHaveBeenCalledTimes(1);
  fireEvent.click(link);
  fireEvent.click(link);
  fireEvent.contextMenu(link);
  expect(mocks.open).toHaveBeenCalledTimes(1);
  expect(parentPress).toHaveBeenCalledTimes(1);
  expect(onLongPress).toHaveBeenCalledTimes(1);
});
