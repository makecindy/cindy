// @vitest-environment jsdom
import { act, createElement, useEffect, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ contentHeight: 0, clamp: 110, oneLineWorkerReports: false }));

vi.mock('react-native', async () => {
  const { createElement: el } = await import('react');
  type Props = {
    children?: ReactNode; onPress?: () => void; testID?: string; style?: unknown;
    accessibilityState?: { expanded?: boolean }; accessibilityLabel?: string;
    onLayout?: (event: { nativeEvent: { layout: { width: number; height: number } } }) => void;
  };
  const flatten = (style: unknown): Record<string, unknown> => Array.isArray(style)
    ? Object.assign({}, ...style.map(flatten)) : typeof style === 'function' ? flatten(style({ pressed: false }))
      : (style as Record<string, unknown>) ?? {};
  const View = ({ children, testID, onLayout, style, accessibilityLabel }: Props) => {
    useEffect(() => { onLayout?.({ nativeEvent: { layout: { width: 300, height: Math.min(h.contentHeight, h.clamp) } } }); });
    const flat = flatten(style);
    return el('div', { 'data-testid': testID, 'aria-label': accessibilityLabel,
      'data-max-height': flat.maxHeight, 'data-bg': flat.backgroundColor }, children);
  };
  const Pressable = ({ children, onPress, testID, accessibilityState, accessibilityLabel }: Props) =>
    el('button', { onClick: onPress, 'data-testid': testID, 'aria-expanded': accessibilityState?.expanded,
      'aria-label': accessibilityLabel }, children);
  const ScrollView = ({ children, testID, style, onContentSizeChange }: Props & {
    onContentSizeChange?: (width: number, height: number) => void;
  }) => {
    useEffect(() => { onContentSizeChange?.(300, h.contentHeight); }, [onContentSizeChange]);
    return el('div', { 'data-testid': testID, 'data-max-height': flatten(style).maxHeight }, children);
  };
  return { View, ScrollView, Text: ({ children }: Props) => el('span', {}, children), Pressable,
    StyleSheet: { create: (s: unknown) => s, hairlineWidth: 1, flatten } };
});
vi.mock('@/components/AppText', async () => ({ Text: (await import('react-native')).Text }));
vi.mock('lucide-react-native', () => ({
  ArrowUpRight: () => null, Bot: () => null, ChevronDown: () => null, Crown: () => null, Forward: () => null,
  TriangleAlert: ({ color }: { color: string }) => <span data-testid="warning" data-color={color} />, Zap: () => null,
}));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, useTheme: () => ({ colors: tokens.lightColors, oneLineWorkerReports: h.oneLineWorkerReports }),
    useThemedStyles: (make: (colors: typeof tokens.lightColors) => unknown) => make(tokens.lightColors) };
});
vi.mock('@/theme/wallpaper', () => ({ useWallpaper: () => ({ selected: null }) }));
vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string, opts?: { count?: number }) => opts?.count ? `${key}:${opts.count}` : key }),
}));

import { lightColors } from '@/theme/tokens';
import { AgentMessageView } from '@/session/AgentMessageView';
import type { MessageSender, MessageSenderDisplay } from '@cindy/maker-shared/message-sender';

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  h.oneLineWorkerReports = false;
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));

let keySeq = 0;
function render(sender: MessageSender, display: MessageSenderDisplay, blockKey: string, onOpen?: () => void) {
  act(() => root.render(createElement(AgentMessageView, {
    sender, display, blockKey, bodyLineHeight: 22, onOpen,
    renderBody: (text: string) => createElement('p', {}, text),
  })));
}
function show(sender: MessageSender, display: MessageSenderDisplay, onOpen?: () => void) {
  render(sender, display, `k-${keySeq += 1}`, onOpen);
}
const q = (id: string) => host.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;

describe('AgentMessageView', () => {
  it('shows a short report whole with no expand control', () => {
    h.contentHeight = 40;
    show({ kind: 'worker', role: 'qa' }, { text: 'All green.' });
    expect(host.textContent).toContain('qa');
    expect(host.textContent).toContain('All green.');
    expect(q('message.agentMessage.toggle')).toBeNull();
    expect(q('message.agentMessage.more')).toBeNull();
    expect(q('message.agentMessage.open')).toBeNull();
  });

  it('opens a short failed report from its sender in one-line mode and keeps Lead messages visible', () => {
    h.oneLineWorkerReports = true;
    h.contentHeight = 40;
    show({ kind: 'worker', role: 'qa', auto: true }, { text: 'Quota exceeded.', autoReport: 'failed' });
    expect(host.textContent).toBe('qa');
    expect(q('message.agentMessage.auto.failed')).toBeTruthy();
    expect(q('warning')?.dataset.color).toBe(lightColors.statusError);
    expect(q('message.agentMessage.rail')).toBeNull();
    act(() => q('message.agentMessage.toggle')!.click());
    expect(host.textContent).toContain('Quota exceeded.');
    expect(q('message.agentMessage.rail')?.dataset.bg).toBe(lightColors.statusError);
    act(() => q('message.agentMessage.toggle')!.click());
    expect(host.textContent).toBe('qa');
    show({ kind: 'lead' }, { text: 'Go ahead.' });
    expect(host.textContent).toContain('Go ahead.');
    expect(q('message.agentMessage.toggle')).toBeNull();
  });

  it('expands a merged report without the five-line limit', () => {
    h.oneLineWorkerReports = true;
    h.contentHeight = 200;
    show({ kind: 'workers', count: 2 }, { text: 'both reports' });
    expect(host.textContent).toBe('interaction.collab.sender.workers:2');
    act(() => q('message.agentMessage.toggle')!.click());
    expect(host.textContent).toContain('both reports');
    expect(q('message.agentMessage.body')?.dataset.maxHeight).toBeUndefined();
    act(() => q('message.agentMessage.toggle')!.click());
    expect(q('message.agentMessage.more')).toBeNull();
    expect(q('message.agentMessage.body.folded')).toBeNull();
  });

  it('folds a report taller than five lines and expands it from the sender row or the arrow', () => {
    h.contentHeight = 200;
    show({ kind: 'worker', role: 'qa', sessionId: 'w-1' }, { text: 'long' }, () => undefined);
    expect(q('message.agentMessage.body.folded')?.dataset.maxHeight).toBe('110');
    expect(q('message.agentMessage.toggle')?.getAttribute('aria-expanded')).toBe('false');
    act(() => q('message.agentMessage.more')!.click());
    expect(q('message.agentMessage.body')?.dataset.maxHeight).toBeUndefined();
    expect(q('message.agentMessage.more')).toBeNull();
    act(() => q('message.agentMessage.toggle')!.click());
    expect(q('message.agentMessage.body.folded')).toBeTruthy();
    expect(q('message.agentMessage.open')).toBeTruthy();
  });

  it('measures again when a recycled row shows another long report of the same height', () => {
    h.contentHeight = 200;
    render({ kind: 'worker', role: 'qa' }, { text: 'first' }, 'recycled-a');
    act(() => q('message.agentMessage.more')!.click());
    expect(q('message.agentMessage.body')).toBeTruthy();
    render({ kind: 'worker', role: 'qa' }, { text: 'second' }, 'recycled-b');
    expect(q('message.agentMessage.body.folded')?.dataset.maxHeight).toBe('110');
    expect(q('message.agentMessage.toggle')?.getAttribute('aria-expanded')).toBe('false');
  });

  it.each([
    ['done', lightColors.border],
    ['failed', lightColors.statusError],
  ] as const)('marks a %s automatic report', (outcome, rail) => {
    h.contentHeight = 40;
    show({ kind: 'worker', auto: true }, { text: 'r', autoReport: outcome });
    expect(q(`message.agentMessage.auto.${outcome}`)?.getAttribute('aria-label'))
      .toBe(`interaction.collab.sender.${outcome === 'done' ? 'autoDone' : 'autoFailed'}`);
    expect(q('message.agentMessage.rail')?.dataset.bg).toBe(rail);
  });

  it('names merged reports by count', () => {
    h.contentHeight = 40;
    show({ kind: 'workers', count: 3 }, { text: 'r' });
    expect(host.textContent).toContain('interaction.collab.sender.workers:3');
  });
});
