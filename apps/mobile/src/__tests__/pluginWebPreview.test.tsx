// @vitest-environment jsdom
import { useImperativeHandle, type ReactNode, type Ref } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { PluginWebPreview } from '@/plugins/PluginWebPreview';

const retry = vi.fn();
const served = vi.hoisted(() => ({ enabled: false, progress: undefined as undefined | { loaded: number; total: number; bytesPerSecond: number | null; download?: { received: number; total: number; active: number } }, url: 'http://127.0.0.1:9988/__cindy/' + '1'.repeat(48) }));
const surface = vi.hoisted(() => ({ available: true, inject: vi.fn(), mounts: vi.fn() }));
vi.mock('react-native-webview', async () => {
  const { useEffect } = await import('react');
  return { WebView: ({ ref, source, onMessage, onContentProcessDidTerminate }: {
    ref: Ref<unknown>; source: { html: string };
    onMessage(e: { nativeEvent: { data: string } }): void; onContentProcessDidTerminate(): void;
  }) => {
    useImperativeHandle(ref, () => ({ injectJavaScript: surface.inject }));
    useEffect(() => { surface.mounts(); }, []);
    return <div data-testid="player" data-html={source.html}>
      {['ready','reload','close','minimize'].map(action => <button key={action}
        onClick={() => onMessage({ nativeEvent: { data: 'preview:' + action } })}>{action}</button>)}
      <button onClick={onContentProcessDidTerminate}>crash</button>
    </div>;
  } };
});
vi.mock('@/session/NativeMcpAppSurface', () => {
  const Host = ({ surfaceId, children }: { surfaceId: string; children: ReactNode }) => <div data-host={surfaceId}>{children}</div>;
  const Slot = ({ surfaceId }: { surfaceId: string }) => <div data-slot={surfaceId} />;
  return {
    get NativeMcpAppHost() { return surface.available ? Host : null; },
    get NativeMcpAppSlot() { return surface.available ? Slot : null; },
  };
});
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
vi.mock('@/session/NativePreviewModal', () => ({ NativePreviewModal: ({ children, visible = true }: { children: ReactNode; visible?: boolean }) =>
  visible ? <section>{children}</section> : null }));
const appState = vi.hoisted(() => ({
  currentState: 'active',
  listeners: new Set<(state: string) => void>(),
  set(state: string) { this.currentState = state; this.listeners.forEach(listener => listener(state)); },
}));
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  AppState: {
    get currentState() { return appState.currentState; },
    addEventListener: (_: string, listener: (state: string) => void) => {
      appState.listeners.add(listener);
      return { remove: () => appState.listeners.delete(listener) };
    },
  },
  useWindowDimensions: () => ({ width: 390, height: 844 }),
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
  surface.available = true;
  appState.currentState = 'active';
  served.progress = undefined;
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.clearAllMocks();
});

function serveShell() {
  served.enabled = true;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
    ok: true, url, headers: new Headers(),
    json: async () => ({ version: 1, feed: '<head></head>__STUDIO_CONFIG__' }),
  })));
}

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
  serveShell();
  served.progress = { loaded: 1024 * 1024, total: 4 * 1024 * 1024, bytesPerSecond: 512 * 1024 };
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

it('hands the download figures to the game page once it is on screen', async () => {
  serveShell();
  served.progress = { loaded: 1, total: 0, bytesPerSecond: 81920, download: { received: 4096, total: 8192, active: 2 } };
  openPreview();
  const ready = await screen.findByText('ready');
  expect(surface.inject).not.toHaveBeenCalled();
  fireEvent.click(ready);
  const progress = vi.fn();
  new Function('window', surface.inject.mock.calls.at(-1)![0])({ xdLocalEdition: { remoteFiles: { progress } } });
  expect(progress).toHaveBeenCalledExactlyOnceWith({ received: 4096, total: 8192, active: 2, bytesPerSecond: 81920 });
  expect(() => new Function('window', surface.inject.mock.calls.at(-1)![0])({})).not.toThrow();
});

function minimizable() {
  const onMinimize = vi.fn(), onClose = vi.fn(), read = vi.fn();
  const intent = { kind: 'preview' as const, id: '1', pluginId: 'taptap-play', ghostName: 'Play',
    url: 'http://127.0.0.1:8792/_m/index.html?cindyView=immersive' };
  const element = (minimized: boolean) => <PluginWebPreview intent={intent} deviceId="device" read={read}
    onClose={onClose} minimized={minimized} onMinimize={onMinimize} />;
  const view = render(element(false));
  return { onMinimize, onClose, show: (minimized: boolean) => view.rerender(element(minimized)) };
}

it('keeps the same game page while minimized, pauses it, and resumes it', async () => {
  serveShell();
  const { onMinimize, onClose, show } = minimizable();
  fireEvent.click(await screen.findByText('ready'));
  const player = screen.getByTestId('player');
  expect(player.dataset.html).toContain('plugins.minimizePlay');
  expect(document.querySelector('section [data-slot]')?.getAttribute('data-slot'))
    .toBe(document.querySelector('[data-host]')?.getAttribute('data-host'));
  fireEvent.click(screen.getByText('minimize'));
  expect(onMinimize).toHaveBeenCalledOnce();
  show(true);
  expect(document.querySelector('section')).toBeNull();
  expect(screen.getByTestId('player')).toBe(player);
  expect(surface.inject).toHaveBeenLastCalledWith(expect.stringContaining('setNativeCovered?.(true)'));
  show(false);
  expect(document.querySelector('section [data-slot]')).toBeTruthy();
  expect(screen.getByTestId('player')).toBe(player);
  expect(surface.inject).toHaveBeenLastCalledWith(expect.stringContaining('setNativeCovered?.(false)'));
  expect(surface.mounts).toHaveBeenCalledOnce();
  expect(onClose).not.toHaveBeenCalled();
});

it('reloads a minimized game whose page the system reclaimed', async () => {
  serveShell();
  const { show } = minimizable();
  fireEvent.click(await screen.findByText('ready'));
  show(true);
  fireEvent.click(screen.getByText('crash'));
  expect(retry).toHaveBeenCalledOnce();
  expect(screen.getByTestId('player')).toBeTruthy();
});

it('waits for the app to be active before reloading a game reclaimed in the background', async () => {
  serveShell();
  const { show } = minimizable();
  fireEvent.click(await screen.findByText('ready'));
  show(true);
  act(() => appState.set('background'));
  fireEvent.click(screen.getByText('crash'));
  expect(retry).not.toHaveBeenCalled();
  act(() => appState.set('active'));
  expect(retry).toHaveBeenCalledOnce();
  act(() => appState.set('background'));
  act(() => appState.set('active'));
  expect(retry).toHaveBeenCalledOnce();
});

it('does not offer minimizing when the phone cannot keep the page alive', async () => {
  serveShell();
  surface.available = false;
  const { onMinimize } = minimizable();
  fireEvent.click(await screen.findByText('ready'));
  expect(screen.getByTestId('player').dataset.html).not.toContain('plugins.minimizePlay');
  fireEvent.click(screen.getByText('minimize'));
  expect(onMinimize).not.toHaveBeenCalled();
});
