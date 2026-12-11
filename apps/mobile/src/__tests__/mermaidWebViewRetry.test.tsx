// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  cached: null as string | null,
  loadMermaidRuntime: vi.fn<() => Promise<string>>(),
  retryPress: null as (() => void) | null,
  webViewHtml: null as string | null,
  webViewMounts: 0,
}));

vi.mock('react-native', async () => {
  const { useEffect } = await import('react');
  return {
    ActivityIndicator: () => null,
    AppState: { addEventListener: () => ({ remove: () => undefined }) },
    Image: () => null,
    Pressable: (props: any) => {
      if (props.testID === 'mermaid.runtimeRetry') {
        mocks.retryPress = props.onPress;
      }
      return props.children;
    },
    StyleSheet: { create: (v: unknown) => v, hairlineWidth: 1 },
    Text: (props: any) => props.children,
    View: (props: any) => {
      useEffect(() => undefined, []);
      return props.children;
    },
  };
});

vi.mock('react-native-webview', async () => {
  const { forwardRef, useEffect } = await import('react');
  return {
    WebView: forwardRef((props: any, _ref) => {
      mocks.webViewHtml = props.source?.html ?? null;
      useEffect(() => {
        mocks.webViewMounts += 1;
      }, []);
      return null;
    }),
  };
});

vi.mock('expo-file-system', () => ({ Directory: class {}, File: class {}, Paths: {} }));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/components/AppText', () => ({ Text: (props: any) => props.children }));
vi.mock('@/session/webviewRuntimeAssets', () => ({
  getCachedMermaidRuntime: () => mocks.cached,
  loadMermaidRuntime: () => mocks.loadMermaidRuntime(),
}));
vi.mock('@/theme', () => ({
  useThemedStyles: () => ({}),
  useTheme: () => ({
    mode: 'light',
    colors: {
      border: '#dddddd',
      surface: '#ffffff',
      surfaceChip: '#f5f5f5',
      textPrimary: '#111111',
      textSecondary: '#555555',
      textTertiary: '#666666',
    },
  }),
}));

import { MermaidDiagramWebView } from '@/session/mermaidWebView';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe('MermaidDiagramWebView runtime retry recovery', () => {
  let root: Root;

  beforeEach(() => {
    mocks.cached = null;
    mocks.loadMermaidRuntime.mockReset();
    mocks.retryPress = null;
    mocks.webViewHtml = null;
    mocks.webViewMounts = 0;
    root = createRoot(document.createElement('div'));
  });

  afterEach(() => {
    act(() => root.unmount());
  });

  it('shows a retry button when runtime loading fails and recovers into the WebView on retry', async () => {
    mocks.loadMermaidRuntime
      .mockRejectedValueOnce(new Error('transient read error'))
      .mockResolvedValueOnce('window.mermaid={initialize(){},render:async()=>({svg:"<svg/>"})};');

    await act(async () => {
      root.render(createElement(MermaidDiagramWebView, { source: 'flowchart LR; A-->B', fill: true }));
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(mocks.webViewMounts).toBe(0);
    expect(mocks.retryPress).toBeTypeOf('function');

    await act(async () => {
      mocks.retryPress?.();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(mocks.loadMermaidRuntime).toHaveBeenCalledTimes(2);
    expect(mocks.webViewMounts).toBe(1);
    expect(mocks.webViewHtml).toContain('window.mermaid=');
  });
});
