// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MobileBoundaryNotice } from '@/session/MobileBoundaryNotice';
import { i18n } from '@/i18n';

vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  type Props = { children?: ReactNode; style?: unknown; numberOfLines?: number; onPress?: () => void; accessibilityLabel?: string; accessibilityState?: { expanded?: boolean }; selectable?: boolean };
  const view = (tag: string) => ({ children, style, numberOfLines, onPress, accessibilityLabel, accessibilityState, selectable }: Props) =>
    createElement(tag, { 'data-style': JSON.stringify(Object.assign({}, ...[style].flat().filter(Boolean))), 'data-lines': numberOfLines, onClick: onPress, 'aria-label': accessibilityLabel, 'aria-expanded': accessibilityState?.expanded, 'data-selectable': selectable }, children);
  return { View: view('div'), Pressable: view('button'), Text: view('span'), StyleSheet: { create: (s: unknown) => s, hairlineWidth: 1 } };
});
vi.mock('@/components/AppText', async () => ({ Text: (await import('react-native')).Text }));
vi.mock('lucide-react-native', () => ({ ChevronDown: () => null, ChevronRight: () => null, Info: () => null, Layers: () => null, MonitorUp: () => null, RefreshCw: () => null, Target: () => null }));
vi.mock('@legendapp/list/react-native', async () => ({ useRecyclingState: (await import('react')).useState }));
vi.mock('@/theme', async () => {
  const { lightColors } = await import('@/theme/tokens');
  return { useTheme: () => ({ colors: lightColors }), useThemedStyles: (make: (colors: typeof lightColors) => unknown) => make(lightColors) };
});

let root: Root;
let host: HTMLDivElement;
beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  await i18n.changeLanguage('zh-CN');
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('MobileBoundaryNotice', () => {
  it.each([
    ['complete', '已完整带上对话记录'],
    ['condensed', '已压缩较早的对话，原记录仍保留'],
  ] as const)('shows the %s handoff notice without requiring a tap', (handoffCoverage, caption) => {
    act(() => root.render(<MobileBoundaryNotice type="context-rebuild" data={{ handoffCoverage }} />));
    expect(host.textContent).toContain(caption);
    expect(host.querySelector('button')).toBeNull();
  });
  it.each(['goal-complete', 'context-rebuild'] as const)('keeps %s details selectable and available on demand', (type) => {
    const detail = '完整原因或交接正文\n第二行也必须保留';
    act(() => root.render(<MobileBoundaryNotice type={type} data={{ reason: detail, handoff: detail, turnsUsed: 3, elapsedMs: 65000 }} />));
    const button = host.querySelector('button')!;
    expect(button).not.toBeNull();
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(host.textContent).not.toContain(detail);
    act(() => button.click());
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(host.querySelector('[data-selectable="true"]')?.textContent).toBe(detail);
    act(() => button.click());
    expect(host.textContent).not.toContain(detail);
  });

  it('marks a task that moved between computers, with a model it could not keep beneath', () => {
    act(() => root.render(<MobileBoundaryNotice type="task-move" data={{ from: 'Laptop', to: 'Studio', model: { from: 'opus', to: 'sonnet' } }} />));
    expect(host.textContent).toContain(i18n.t('message.systemCard.taskMove.moved', { from: 'Laptop', to: 'Studio' }));
    expect(host.textContent).toContain(i18n.t('message.systemCard.taskMove.modelChanged', { from: 'opus', to: 'sonnet' }));
    expect(host.querySelector('button')).toBeNull();
  });

  it('lays a long runtime notice out as a wrapping card aligned to its first line', () => {
    const text = 'The local helper is unavailable, so some tools may not work in this task. '.repeat(4).trim();
    act(() => root.render(<MobileBoundaryNotice type="runtime-notice" data={{ text }} />));
    const styleOf = (element: Element) => JSON.parse(element.getAttribute('data-style')!);
    const card = host.querySelector(`[aria-label="${text}"]`)!;
    const [leading, , trailing] = [...card.parentElement!.children];
    expect(styleOf(card)).toMatchObject({ alignItems: 'flex-start', borderRadius: 8, flexShrink: 1 });
    expect(styleOf(leading!).minWidth).toBeGreaterThan(0);
    expect(styleOf(trailing!).minWidth).toBeGreaterThan(0);
    expect(card.querySelector('span')!.hasAttribute('data-lines')).toBe(false);
    expect(card.textContent).toBe(text);
    expect(host.querySelector('button')).toBeNull();
  });

  it('keeps single-line notices as capsules', () => {
    act(() => root.render(<MobileBoundaryNotice type="goal-resumed" />));
    const card = host.querySelector('[aria-label]')!;
    expect(JSON.parse(card.getAttribute('data-style')!)).toMatchObject({ alignItems: 'center', borderRadius: 9999 });
    expect(card.querySelector('span')!.getAttribute('data-lines')).toBe('1');
  });

  it.each(['compact', 'goal-complete', 'goal-resumed', 'context-rebuild', 'task-move'] as const)('does not offer an empty expander for %s', (type) => {
    act(() => root.render(<MobileBoundaryNotice type={type} />));
    expect(host.querySelector('button')).toBeNull();
    expect(host.textContent).not.toBe('');
  });
});
