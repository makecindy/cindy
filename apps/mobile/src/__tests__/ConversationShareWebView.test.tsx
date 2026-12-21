// @vitest-environment jsdom
import { act, createElement, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ConversationShareWebView,
  type ConversationShareWebViewHandle,
} from '@/session/ConversationShareWebView';

type WebViewProps = {
  onContentProcessDidTerminate?: () => void;
  onLoadEnd?: () => void;
  onMessage?: (event: { nativeEvent: { data: string } }) => void;
  onRenderProcessGone?: () => void;
  onShouldStartLoadWithRequest?: (request: { url: string }) => boolean;
};

const state = vi.hoisted(() => ({
  inject: vi.fn<(script: string) => void>(),
  props: {} as WebViewProps,
}));

vi.mock('react-native', () => ({
  Image: { resolveAssetSource: () => null },
  StyleSheet: { create: (value: unknown) => value },
  View: ({ children }: { children?: unknown }) => children,
}));

vi.mock('react-native-webview', async () => {
  const { forwardRef, useImperativeHandle } = await import('react');
  return {
    WebView: forwardRef((props: WebViewProps, ref) => {
      state.props = props;
      useImperativeHandle(ref, () => ({ injectJavaScript: state.inject }));
      return null;
    }),
  };
});

vi.mock('expo-file-system', () => ({
  Directory: class {
    exists = false;
  },
  File: class {},
  Paths: { cache: '/cache' },
}));

function extractExportId(script: string): string {
  const match = script.match(/"(conversation-share-\d+)"/);
  if (!match) {
    throw new Error(`Missing export id in script: ${script}`);
  }
  return match[1]!;
}

let root: Root | undefined;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers();
  state.inject.mockReset();
  state.props = {};
});

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = undefined;
  vi.useRealTimers();
});

describe('ConversationShareWebView process termination handling', () => {
  it('resolves exportPng after ready and export messages', async () => {
    const ref = createRef<ConversationShareWebViewHandle>();
    root = createRoot(document.createElement('div'));
    act(() => {
      root!.render(createElement(ConversationShareWebView, { html: '<html></html>', ref }));
    });

    const pending = ref.current!.exportPng({ scale: 2 });
    act(() => {
      state.props.onMessage?.({ nativeEvent: { data: JSON.stringify({ type: 'conversation-share-ready' }) } });
    });
    await act(async () => {});

    expect(state.inject).toHaveBeenCalledTimes(1);
    const id = extractExportId(state.inject.mock.calls[0]![0]);

    act(() => {
      state.props.onMessage?.({
        nativeEvent: {
          data: JSON.stringify({ type: 'conversation-share-export', id, ok: true, base64: 'iVBORw0KGgo=' }),
        },
      });
    });

    await expect(pending).resolves.toBe('iVBORw0KGgo=');
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['onRenderProcessGone', 'conversation share webview render process gone'],
    ['onContentProcessDidTerminate', 'conversation share webview content process terminated'],
  ] as const)('rejects queued ready waiters immediately on %s and clears timers', async (handler, expectedMessage) => {
    const ref = createRef<ConversationShareWebViewHandle>();
    root = createRoot(document.createElement('div'));
    act(() => {
      root!.render(createElement(ConversationShareWebView, { html: '<html></html>', ref }));
    });

    const pending = ref.current!.exportPng();
    expect(vi.getTimerCount()).toBe(1);

    act(() => {
      state.props[handler]?.();
    });

    await expect(pending).rejects.toThrow(expectedMessage);
    expect(vi.getTimerCount()).toBe(0);
    expect(state.inject).not.toHaveBeenCalled();
  });

  it.each([
    ['onRenderProcessGone', 'conversation share webview render process gone'],
    ['onContentProcessDidTerminate', 'conversation share webview content process terminated'],
  ] as const)(
    'resets readiness and rejects in-flight exports on %s, then waits for fresh ready before injecting again',
    async (handler, expectedMessage) => {
      const ref = createRef<ConversationShareWebViewHandle>();
      root = createRoot(document.createElement('div'));
      act(() => {
        root!.render(createElement(ConversationShareWebView, { html: '<html></html>', ref }));
      });

      act(() => {
        state.props.onLoadEnd?.();
        state.props.onMessage?.({ nativeEvent: { data: JSON.stringify({ type: 'conversation-share-ready' }) } });
      });
      expect(state.props.onShouldStartLoadWithRequest?.({ url: 'about:blank' })).toBe(false);

      const firstExport = ref.current!.exportPng();
      await act(async () => {});
      expect(state.inject).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(1);

      act(() => {
        state.props[handler]?.();
      });

      await expect(firstExport).rejects.toThrow(expectedMessage);
      expect(vi.getTimerCount()).toBe(0);
      expect(state.props.onShouldStartLoadWithRequest?.({ url: 'about:blank' })).toBe(true);

      const secondExport = ref.current!.exportPng();
      await act(async () => {});
      expect(state.inject).toHaveBeenCalledTimes(1);

      act(() => {
        state.props.onMessage?.({ nativeEvent: { data: JSON.stringify({ type: 'conversation-share-ready' }) } });
      });
      await act(async () => {});
      expect(state.inject).toHaveBeenCalledTimes(2);

      const secondId = extractExportId(state.inject.mock.calls[1]![0]);
      act(() => {
        state.props.onMessage?.({
          nativeEvent: {
            data: JSON.stringify({ type: 'conversation-share-export', id: secondId, ok: true, base64: 'YWJj' }),
          },
        });
      });

      await expect(secondExport).resolves.toBe('YWJj');
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('rejects without injecting when render process terminates right after ready resolves', async () => {
    const ref = createRef<ConversationShareWebViewHandle>();
    root = createRoot(document.createElement('div'));
    act(() => {
      root!.render(createElement(ConversationShareWebView, { html: '<html></html>', ref }));
    });

    const pending = ref.current!.exportPng();
    act(() => {
      state.props.onMessage?.({ nativeEvent: { data: JSON.stringify({ type: 'conversation-share-ready' }) } });
      state.props.onRenderProcessGone?.();
    });

    await expect(pending).rejects.toThrow('conversation share webview not ready');
    expect(state.inject).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
