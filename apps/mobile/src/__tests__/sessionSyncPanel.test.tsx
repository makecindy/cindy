// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionSyncPanel } from '@/session/SessionSyncPanel';
import { spacing } from '@/theme/tokens';

vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  return {
    ActivityIndicator: () => createElement('i', { 'data-icon': 'spinner' }),
    Platform: { OS: 'ios', select: (values: Record<string, unknown>) => values.ios ?? values.default },
    StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
    View: ({ children, style, testID }: { children?: ReactNode; style?: unknown; testID?: string }) =>
      createElement('div', { 'data-testid': testID, 'data-style': JSON.stringify([style].flat()) }, children),
  };
});
vi.mock('lucide-react-native', async () => {
  const { createElement } = await import('react');
  return { RefreshCw: () => createElement('i', { 'data-icon': 'refresh' }) };
});
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/AppText', async () => {
  const { createElement } = await import('react');
  return { Text: ({ children }: { children?: ReactNode }) => createElement('span', null, children) };
});
vi.mock('@/theme', () => ({
  useTheme: () => ({ colors: {} }),
  useThemedStyles: <T,>(make: (colors: object) => T) => make({}),
}));

function ActionButton({ children, disabled, onPress, testID }: {
  children: ReactNode; disabled: boolean; onPress: () => void; testID: string;
}) {
  return createElement('button', { 'data-testid': testID, disabled, onClick: onPress }, children);
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
});

async function render(props: { loading?: boolean; onSync?: () => void; topInset?: number }) {
  await act(async () => root.render(
    <SessionSyncPanel ActionButton={ActionButton} loading={false} topInset={0} {...props} />,
  ));
  const panel = host.querySelector('[data-testid="session.unsyncedState"]')!;
  const styles = JSON.parse(panel.getAttribute('data-style')!) as object[];
  return {
    paddingTop: (Object.assign({}, ...styles) as { paddingTop?: number }).paddingTop,
    button: host.querySelector('button'),
    icon: host.querySelector('[data-icon]')?.getAttribute('data-icon'),
    title: host.querySelector('span')?.textContent,
  };
}

describe('unsynced task panel', () => {
  it.each([0, 64, 180])('starts below a task header of height %i', async topInset => {
    expect((await render({ topInset })).paddingTop).toBe(topInset + spacing.lg);
  });

  it('offers resync when idle', async () => {
    const onSync = vi.fn();
    const view = await render({ onSync });
    expect(view.title).toBe('session.screen.awaitingSync');
    expect(view.icon).toBe('refresh');
    await act(async () => view.button!.click());
    expect(onSync).toHaveBeenCalledOnce();
  });

  it('disables resync and shows progress while loading', async () => {
    const onSync = vi.fn();
    const view = await render({ loading: true, onSync, topInset: 64 });
    expect(view.title).toBe('session.screen.syncingSession');
    expect(view.icon).toBe('spinner');
    expect(view.button!.disabled).toBe(true);
    await act(async () => view.button!.click());
    expect(onSync).not.toHaveBeenCalled();
    expect(view.paddingTop).toBe(64 + spacing.lg);
  });

  it.each([false, true])('has no button without a resync action (loading: %s)', async loading => {
    const view = await render({ loading, topInset: 64 });
    expect(view.button).toBeNull();
    expect(view.title).toBe(loading ? 'session.screen.syncingSession' : 'session.screen.awaitingSync');
  });
});
