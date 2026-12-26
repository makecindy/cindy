// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { RemoteMediaPlayerWebView } from '@/session/mediaPlayerWebView';

type Captured = {
  allowsFullscreenVideo?: boolean;
  allowsInlineMediaPlayback?: boolean;
  source: { html: string; baseUrl: string };
  onRenderProcessGone: () => void;
};

const stub = vi.hoisted(() => ({
  os: 'android',
  web: null as Captured | null,
  send: vi.fn(),
  stop: vi.fn(),
}));

vi.mock('react-native', () => ({
  AppState: { addEventListener: () => ({ remove() {} }) },
  Platform: { get OS() { return stub.os; } },
  View: ({ children }: { children: unknown }) => children,
}));
vi.mock('react-native-webview', async () => {
  const { forwardRef, useImperativeHandle } = await import('react');
  return {
    WebView: forwardRef((props: Captured, ref) => {
      stub.web = props;
      useImperativeHandle(ref, () => ({ postMessage: stub.send, stopLoading: stub.stop }));
      return null;
    }),
  };
});
vi.mock('@/theme', () => ({ useTheme: () => ({ colors: { surface: '#fff', surfaceChip: '#eee' } }) }));
vi.mock('@/session/mobileMessageWebViewMetrics', () => ({ registerMobileMessageWebView: () => () => {} }));
vi.mock('@/debug/mobileDebugLog', () => ({ mobileDebugLog: vi.fn() }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
const media = 'https://media.example.invalid/fixture';

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  stub.os = 'android';
  stub.web = null;
  stub.send.mockClear();
  stub.stop.mockClear();
});

function render(props: Parameters<typeof RemoteMediaPlayerWebView>[0]) {
  root ??= createRoot(document.createElement('div'));
  act(() => root!.render(createElement(RemoteMediaPlayerWebView, props)));
  return stub.web!;
}

it.each([
  ['android', 'video', true],
  ['android', 'audio', undefined],
  ['ios', 'video', undefined],
  ['ios', 'audio', undefined],
  ['web', 'video', undefined],
] as const)('passes a fullscreen opt-in only for Android video (%s %s)', (os, kind, expected) => {
  stub.os = os;
  const web = render({ kind, url: media });
  expect(web.allowsFullscreenVideo).toBe(expected);
  expect(web.allowsInlineMediaPlayback).toBe(true);
  expect(web.source.html).toContain(kind === 'video' ? '<video controls playsinline' : '<audio controls');
});

it('keeps the same media source when pausing a hidden Android video and after one renderer retry', () => {
  const onStatusChange = vi.fn();
  const props = { kind: 'video' as const, url: media, visible: true, onStatusChange };
  const first = render(props);
  expect(first.allowsFullscreenVideo).toBe(true);
  expect(first.source.html).toContain(media);
  const hidden = render({ ...props, visible: false });
  expect(hidden.source).toBe(first.source);
  expect(stub.send).toHaveBeenLastCalledWith(expect.stringContaining('"command":"pause"'));

  act(() => hidden.onRenderProcessGone());
  const retry = stub.web!;
  expect(retry).not.toBe(hidden);
  expect(retry.source).toBe(first.source);
  expect(retry.allowsFullscreenVideo).toBe(true);
  expect(onStatusChange).not.toHaveBeenCalled();

  act(() => retry.onRenderProcessGone());
  expect(onStatusChange).toHaveBeenCalledExactlyOnceWith({ type: 'xdt-media-player/status', state: 'error' });
});
