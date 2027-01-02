import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { startLocalStallWork, startStallWork } from '@/debug/stallWork';
import { DirectLinkTransport } from '@/device-link/DirectLinkTransport';

const webView = vi.hoisted(() => ({
  onMessage: undefined as ((event: { nativeEvent: { data: string } }) => void) | undefined,
}));
vi.mock('react-native', () => ({ View: ({ children }: { children: unknown }) => children }));
vi.mock('react-native-webview', () => ({
  WebView: ({ onMessage }: typeof webView) => {
    webView.onMessage = onMessage;
    return null;
  },
}));
vi.mock('@cindy/device-link', () => ({ DIRECT_LINK_RUNTIME_SOURCE: '', MAX_FRAME_BYTES: 16 }));
vi.mock('@/platform/appForegroundState', () => ({ getEffectiveAppState: () => 'active' }));
vi.mock('@/device-link/transportAppState', () => ({ observeTransportAppState: vi.fn() }));

it('attributes direct reply parsing without dispatch time', () => {
  let now = 0;
  const reply = { type: 'reply', id: 'synthetic', ok: true };
  const raw = JSON.stringify(reply);
  const receive = vi.fn(() => { now += 7_000; });
  const bridge = { receive, attach: vi.fn(() => () => {}), runtime: { create: vi.fn() } };
  const local = startLocalStallWork(() => now);
  const automaticClock = vi.fn(() => now);
  const automatic = startStallWork(automaticClock);
  const parse = JSON.parse;
  const clockedParse = vi.spyOn(JSON, 'parse').mockImplementation((value, reviver) => {
    if (value === raw) now += 4_000;
    return parse(value, reviver);
  });
  try {
    renderToStaticMarkup(<DirectLinkTransport bridge={bridge} enabled={false} owner="synthetic" />);
    expect(webView.onMessage).toBeUndefined();
    renderToStaticMarkup(<DirectLinkTransport bridge={bridge} enabled owner="synthetic" />);
    expect(webView.onMessage).toBeTypeOf('function');
    webView.onMessage?.({ nativeEvent: { data: raw.repeat(10) } });
    expect(clockedParse).not.toHaveBeenCalled();
    webView.onMessage?.({ nativeEvent: { data: raw } });
    expect(receive).toHaveBeenCalledExactlyOnceWith(reply);
    expect(automaticClock).not.toHaveBeenCalled();
    expect(local.takePhase(true)).toEqual({ phase: 'direct_parse', phaseMs: 4_000 });
  } finally {
    clockedParse.mockRestore();
    local.stop();
    automatic.stop();
  }
});
