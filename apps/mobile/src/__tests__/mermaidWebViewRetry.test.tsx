// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

const mocks = vi.hoisted(() => ({
  cached: null as string | null,
  loadMermaidRuntime: vi.fn<() => Promise<string>>(),
  retryPress: null as (() => void) | null,
  webViewHtml: null as string | null,
  webViewMounts: 0,
  webViewOnRenderProcessGone: null as (() => void) | null,
  webViewOnContentProcessDidTerminate: null as (() => void) | null,
  webViewOnError: null as (() => void) | null,
  viewOnLayout: null as ((event: { nativeEvent: { layout: { width: number } } }) => void) | null,
  webViewOnMessages: [] as Array<(event: { nativeEvent: { data: string } }) => void>,
  previewUri: null as string | null,
}));

const MERMAID_RUNTIME_JS = 'window.mermaid={initialize(){},render:async()=>({svg:"<svg/>"})};';
const PREVIEW_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

vi.mock('react-native', async () => {
  const { useEffect } = await import('react');
  return {
    ActivityIndicator: () => null,
    AppState: { addEventListener: () => ({ remove: () => undefined }) },
    Image: (props: any) => {
      mocks.previewUri = props?.source?.uri ?? null;
      useEffect(() => () => { mocks.previewUri = null; }, []);
      return null;
    },
    Pressable: (props: any) => {
      if (props.testID === 'mermaid.runtimeRetry') {
        mocks.retryPress = props.onPress;
      }
      return props.children;
    },
    StyleSheet: { create: (v: unknown) => v, hairlineWidth: 1 },
    Text: (props: any) => props.children,
    View: (props: any) => {
      if (props.onLayout) {
        mocks.viewOnLayout = props.onLayout;
      }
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
      mocks.webViewOnRenderProcessGone = props.onRenderProcessGone ?? null;
      mocks.webViewOnContentProcessDidTerminate = props.onContentProcessDidTerminate ?? null;
      mocks.webViewOnError = props.onError ?? null;
      useEffect(() => {
        mocks.webViewMounts += 1;
        mocks.webViewOnMessages.push(props.onMessage);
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
      permAutoAccent: '#3b82f6',
      surface: '#ffffff',
      surfaceChip: '#f5f5f5',
      surfaceElevated: '#ffffff',
      textPrimary: '#111111',
      textSecondary: '#555555',
      textTertiary: '#666666',
    },
  }),
}));

import { MermaidDiagramWebView } from '@/session/mermaidWebView';
import { DiagramDocumentPreview } from '@/session/DiagramDocumentPreview';
import { clearMermaidWebViewHtmlCache } from '@/session/mermaidWebViewHtml';
import { RichContentContext } from '@/session/richContentContext';
import { RichContentRuntime } from '@/session/richContentRuntime';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe('MermaidDiagramWebView runtime retry recovery', () => {
  let root: Root;

  beforeEach(() => {
    mocks.cached = null;
    mocks.loadMermaidRuntime.mockReset();
    mocks.retryPress = null;
    mocks.webViewHtml = null;
    mocks.webViewMounts = 0;
    mocks.webViewOnRenderProcessGone = null;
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

  it('keeps a mounted Mermaid preview intact after shared runtime and HTML serialization caches are cleared', async () => {
    mocks.cached = MERMAID_RUNTIME_JS;
    await act(async () => {
      root.render(createElement(MermaidDiagramWebView, { source: 'flowchart LR; A-->B', height: 220 }));
    });
    expect(mocks.webViewMounts).toBe(1);
    const initialHtml = mocks.webViewHtml;
    expect(initialHtml).toContain('window.mermaid=');

    mocks.cached = null;
    clearMermaidWebViewHtmlCache();

    await act(async () => {
      root.render(createElement(MermaidDiagramWebView, { source: 'flowchart LR; A-->B', height: 260 }));
    });

    expect(mocks.webViewMounts).toBe(1);
    expect(mocks.loadMermaidRuntime).not.toHaveBeenCalled();
    expect(mocks.webViewHtml).toBe(initialHtml);

    await act(async () => {
      root.render(createElement(MermaidDiagramWebView, { source: 'flowchart LR; A-->C', height: 260 }));
    });

    expect(mocks.loadMermaidRuntime).not.toHaveBeenCalled();
    expect(mocks.webViewHtml).toContain('window.mermaid=');
    expect(mocks.webViewHtml).toContain('A--\\u003eC');
  });

  it('completes an in-flight Mermaid runtime load even when shared caches are cleared mid-flight', async () => {
    let resolveLoad!: (value: string) => void;
    mocks.loadMermaidRuntime.mockReturnValueOnce(new Promise<string>((resolve) => {
      resolveLoad = resolve;
    }));

    await act(async () => {
      root.render(createElement(MermaidDiagramWebView, { source: 'flowchart LR; A-->B', fill: true }));
    });
    expect(mocks.webViewMounts).toBe(0);

    mocks.cached = null;
    clearMermaidWebViewHtmlCache();

    await act(async () => {
      resolveLoad(MERMAID_RUNTIME_JS);
      await Promise.resolve();
    });

    expect(mocks.loadMermaidRuntime).toHaveBeenCalledTimes(1);
    expect(mocks.webViewMounts).toBe(1);
    expect(mocks.webViewHtml).toContain('window.mermaid=');
  });

  it.each(['android', 'ios'] as const)('restores the active Mermaid file preview on %s only by explicit retry', async platform => {
    mocks.cached = MERMAID_RUNTIME_JS;
    const renderFile = (source: string) => act(async () => {
      root.render(createElement(DiagramDocumentPreview, { name: 'diagram.mmd', source }));
    });
    const failure = () => platform === 'android'
      ? mocks.webViewOnRenderProcessGone
      : mocks.webViewOnContentProcessDidTerminate;
    await renderFile('graph TD; Same-->First');
    const first = failure();
    expect(first).toBeTypeOf('function');
    await renderFile('graph TD; Other-->Page');
    await renderFile('graph TD; Same-->First');
    const latest = failure();
    mocks.retryPress = null;
    await act(async () => { first?.(); });
    expect(mocks.retryPress).toBeNull();
    const beforeFailure = mocks.webViewMounts;
    await act(async () => { latest?.(); });
    expect(mocks.retryPress).toBeTypeOf('function');
    expect(mocks.webViewMounts).toBe(beforeFailure);
    await act(async () => { mocks.retryPress?.(); });
    expect(mocks.webViewMounts).toBe(beforeFailure + 1);
    expect(mocks.webViewHtml).toContain('Same--\\u003eFirst');
    expect(mocks.loadMermaidRuntime).not.toHaveBeenCalled();
  });

  it.each(['android', 'ios'] as const)('keeps %s renderer failure with its own mounted diagram', async platform => {
    mocks.cached = MERMAID_RUNTIME_JS;
    const snapshot = vi.fn();
    const renderDiagram = (source: string, active = true) => act(async () => {
      root.render(createElement(MermaidDiagramWebView, { source, active, fill: true, onSnapshot: snapshot }));
    });
    const failure = () => platform === 'android'
      ? mocks.webViewOnRenderProcessGone
      : mocks.webViewOnContentProcessDidTerminate;
    await renderDiagram('graph TD; A-->B');
    const old = failure();
    expect(old).toBeTypeOf('function');
    await renderDiagram('graph TD; A-->C');
    const current = failure();
    const staleError = mocks.webViewOnError;
    const staleMessage = mocks.webViewOnMessages.at(-1);
    await act(async () => { old?.(); });
    expect(mocks.retryPress).toBeNull();
    expect(snapshot).not.toHaveBeenCalled();
    await act(async () => {
      current?.();
      current?.();
      staleError?.();
      staleMessage?.({ nativeEvent: { data: JSON.stringify({ type: 'mermaid-export', id: 'inline-preview', ok: true, base64: PREVIEW_BASE64, width: 1, height: 1 }) } });
    });
    expect(snapshot).toHaveBeenCalledExactlyOnceWith('graph TD; A-->C', null);
    expect(mocks.retryPress).toBeTypeOf('function');
    const mountsBeforeRetry = mocks.webViewMounts;
    await act(async () => { mocks.retryPress?.(); });
    expect(mocks.webViewMounts).toBe(mountsBeforeRetry + 1);
    mocks.retryPress = null;
    await act(async () => { current?.(); });
    expect(mocks.retryPress).toBeNull();
    expect(snapshot).toHaveBeenCalledTimes(1);
    const beforeHiding = failure();
    await renderDiagram('graph TD; A-->C', false);
    await renderDiagram('graph TD; A-->C');
    await act(async () => { beforeHiding?.(); });
    expect(mocks.retryPress).toBeNull();
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(mocks.loadMermaidRuntime).not.toHaveBeenCalled();
  });

  it('resets renderer failure on source update or reactivation when reusing a loaded Mermaid runtime', async () => {
    mocks.cached = MERMAID_RUNTIME_JS;
    await act(async () => {
      root.render(createElement(MermaidDiagramWebView, { source: 'flowchart LR; A-->B', active: true, height: 220 }));
    });
    expect(mocks.webViewMounts).toBe(1);

    mocks.cached = null;
    clearMermaidWebViewHtmlCache();

    await act(async () => {
      mocks.webViewOnRenderProcessGone?.();
    });
    expect(mocks.retryPress).toBeTypeOf('function');

    await act(async () => {
      root.render(createElement(MermaidDiagramWebView, { source: 'flowchart LR; A-->D', active: true, height: 220 }));
    });
    expect(mocks.webViewMounts).toBe(2);
    expect(mocks.loadMermaidRuntime).not.toHaveBeenCalled();
    expect(mocks.webViewHtml).toContain('window.mermaid=');
    expect(mocks.webViewHtml).toContain('A--\\u003eD');

    mocks.retryPress = null;
    await act(async () => {
      mocks.webViewOnRenderProcessGone?.();
    });
    expect(mocks.retryPress).toBeTypeOf('function');

    await act(async () => {
      root.render(createElement(MermaidDiagramWebView, { source: 'flowchart LR; A-->D', active: false, height: 220 }));
    });
    await act(async () => {
      root.render(createElement(MermaidDiagramWebView, { source: 'flowchart LR; A-->D', active: true, height: 220 }));
    });
    expect(mocks.webViewMounts).toBe(3);
    expect(mocks.loadMermaidRuntime).not.toHaveBeenCalled();
  });
});

describe('MermaidDiagramWebView preview cache key', () => {
  let root: Root;
  let runtime: RichContentRuntime;
  let setSpy: MockInstance<(key: string, value: string) => boolean>;

  const previewMessageData = () => JSON.stringify({
    type: 'mermaid-export',
    id: 'inline-preview',
    ok: true,
    base64: PREVIEW_BASE64,
    width: 120,
    height: 90,
  });

  beforeEach(() => {
    vi.useFakeTimers();
    mocks.cached = MERMAID_RUNTIME_JS;
    mocks.loadMermaidRuntime.mockReset();
    mocks.retryPress = null;
    mocks.webViewHtml = null;
    mocks.webViewMounts = 0;
    mocks.viewOnLayout = null;
    mocks.webViewOnMessages = [];
    mocks.previewUri = null;
    runtime = new RichContentRuntime();
    setSpy = vi.spyOn(runtime, 'set');
    root = createRoot(document.createElement('div'));
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.useRealTimers();
  });

  it('keeps one WebView mount and one cached preview across container width changes', async () => {
    const previewDataUri = `data:image/png;base64,${PREVIEW_BASE64}`;
    await act(async () => {
      root.render(createElement(
        RichContentContext.Provider,
        { value: runtime },
        createElement(MermaidDiagramWebView, {
          source: 'flowchart LR; A-->B',
          cachePreview: true,
          testID: 'mermaid.cache',
        }),
      ));
    });
    expect(mocks.viewOnLayout).toBeTypeOf('function');
    expect(mocks.webViewMounts).toBe(0);

    await act(async () => {
      mocks.viewOnLayout?.({ nativeEvent: { layout: { width: 800 } } });
    });
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(mocks.webViewMounts).toBe(1);

    await act(async () => {
      mocks.webViewOnMessages[0]?.({ nativeEvent: { data: previewMessageData() } });
    });
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(mocks.previewUri).toBe(previewDataUri);
    expect(mocks.webViewMounts).toBe(1);

    await act(async () => {
      mocks.viewOnLayout?.({ nativeEvent: { layout: { width: 600 } } });
    });
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    await act(async () => {
      mocks.webViewOnMessages[1]?.({ nativeEvent: { data: previewMessageData() } });
    });

    expect(mocks.webViewMounts).toBe(1);
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(mocks.previewUri).toBe(previewDataUri);
  });
});
