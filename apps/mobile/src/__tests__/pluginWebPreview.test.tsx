// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { PluginWebPreview } from '@/plugins/PluginWebPreview';

const retry = vi.fn();
const served = vi.hoisted(() => ({ enabled: false, progress: undefined as undefined | { loaded: number; total: number; bytesPerSecond: number | null }, url: 'http://127.0.0.1:9988/__cindy/' + '1'.repeat(48) }));
vi.mock('react-native-webview', () => ({
  WebView: ({ onMessage }: { onMessage(e: { nativeEvent: { data: string } }): void }) =>
    <div>{['ready','reload','close'].map(action => <button key={action}
      onClick={() => onMessage({ nativeEvent: { data: 'preview:' + action } })}>{action}</button>)}</div>,
}));
vi.mock('@/plugins/pluginPreviewTransfer', () => ({ createPreviewTransfer: () => async () => ({ bytes: new TextEncoder().encode('{}') }) }));
vi.mock('@/plugins/pluginLocalPreview', () => ({ preparePluginLocalPreview: async () => ({ url: served.url }) }));
vi.mock('@/session/useHtmlSnapshot', async () => {
  const { useEffect } = await import('react');
  return { useHtmlSnapshot: (url: string, enabled: boolean, prepare: (url: string, signal: AbortSignal) => Promise<unknown>) => {
    useEffect(() => {
      if (!enabled || !served.enabled) return;
      const controller = new AbortController();
      void prepare(url, controller.signal);
      return () => controller.abort();
    }, [url, enabled, prepare]);
    return { retry, onReady: vi.fn(), progress: served.progress, preview: served.enabled ? { url: served.url } : undefined };
  }};
});
vi.mock('@/session/HtmlFileReader', () => ({
  HtmlSnapshotReader: ({ onReady, onError }: { onReady(): void; onError(): void }) =>
    <img alt="Game" onLoad={onReady} onError={onError} />,
}));
vi.mock('@/session/HtmlPreviewLoading', () => ({ HtmlPreviewLoading: () => null }));
vi.mock('@/session/NativePreviewModal', () => ({ NativePreviewModal: ({ children }: { children: ReactNode }) => <section>{children}</section> }));
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  View: ({ children, onTouchStart }: { children: ReactNode; onTouchStart?(): void }) =>
    <div onTouchStart={onTouchStart}>{children}</div>,
  Pressable: ({ accessibilityLabel, children, onPress }: { accessibilityLabel: string; children: ReactNode; onPress(): void }) =>
    <button aria-label={accessibilityLabel} onClick={onPress}>{children}</button>,
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
}));
vi.mock('react-native-safe-area-context', () => ({
  SafeAreaProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  useSafeAreaInsets: () => ({ top: 54, right: 0, bottom: 34, left: 0 }),
}));
vi.mock('react-i18next', () => ({ initReactI18next: { type: '3rdParty', init: () => undefined }, useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: { children: ReactNode }) => <span>{children}</span> }));
vi.mock('@/components/MobilePrimitives', () => ({ MainWindowActionButton: () => null }));
vi.mock('lucide-react-native', () => ({ X: () => <>×</>, RotateCw: () => null }));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, useTheme: () => ({ colors: tokens.lightColors }) };
});

afterEach(() => {
  cleanup();
  served.enabled = false;
  served.progress = undefined;
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.clearAllMocks();
});

function openPreview(cover?: ReactNode) {
  const onClose = vi.fn();
  const url = 'http://127.0.0.1:8792/_m/index.html?cindyView=immersive';
  render(<PluginWebPreview intent={{ kind: 'preview', id: '1', pluginId: 'taptap-play', ghostName: 'Play', url }}
    cover={cover} deviceId="device" read={vi.fn()} onClose={onClose} />);
  return onClose;
}

it.each(['touch', 'idle'])('keeps one-tap close and reload available after %s in a game', state => {
  vi.useFakeTimers();
  const onClose = openPreview();
  const game = screen.getByAltText('Game');
  fireEvent.load(game);
  if (state === 'touch') fireEvent.touchStart(game);
  else act(() => vi.advanceTimersByTime(15_000));
  const close = screen.getByRole('button', { name: 'plugins.returnToPlugin' });
  expect(close.textContent).toBe('×');
  fireEvent.click(close);
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(retry).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'files.preview.htmlReload' }));
  expect(retry).toHaveBeenCalledTimes(1);
});

it.each(['loading', 'failed', 'reconnecting'])('allows closing while %s', state => {
  const onClose = openPreview(state === 'reconnecting' ? <div>Reconnecting</div> : null);
  if (state === 'failed') fireEvent.error(screen.getByAltText('Game'));
  if (state === 'reconnecting') expect(screen.queryByRole('button', { name: 'files.preview.htmlReload' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'plugins.returnToPlugin' }));
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('hands the controls to the App only after startup and returns to the original card', async () => {
  served.enabled = true;
  served.progress = { loaded: 1024 * 1024, total: 4 * 1024 * 1024, bytesPerSecond: 512 * 1024 };
  vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
    ok: true, url, headers: new Headers(),
    json: async () => ({ version: 1, feed: '<head></head>__STUDIO_CONFIG__' }),
  })));
  const onClose = openPreview();
  const ready = await screen.findByText('ready');
  expect(screen.getByRole('button', { name: 'plugins.returnToPlugin' })).toBeTruthy();
  expect(screen.getByText('25% · 512.0 KB/s · 1.0 MB / 4.0 MB')).toBeTruthy();
  fireEvent.click(ready);
  expect(screen.queryByText(/25%/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'plugins.returnToPlugin' })).toBeNull();
  fireEvent.click(screen.getByText('reload'));
  expect(retry).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByText('close'));
  expect(onClose).toHaveBeenCalledOnce();
});
