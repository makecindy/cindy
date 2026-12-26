// @vitest-environment jsdom
import React, { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import Studio from '../recap/Studio';

type CapturedWebViewProps = {
  source: { html: string; baseUrl?: string };
  onShouldStartLoadWithRequest: (req: { url: string }) => boolean;
  onMessage: (event: { nativeEvent: { data: string } }) => void;
};

const state = vi.hoisted(() => ({
  webViewProps: null as CapturedWebViewProps | null,
  injected: [] as string[],
  shareAsync: vi.fn(),
  createAsset: vi.fn(),
}));

vi.mock('react-native', () => ({
  ActivityIndicator: () => null,
  AppState: { addEventListener: () => ({ remove: () => {} }) },
  Modal: ({ children }: { children: ReactNode }) => children,
  Platform: { OS: 'android', Version: 36 },
  Pressable: ({
    children,
    testID,
    disabled,
    onPress,
  }: {
    children: ReactNode;
    testID?: string;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button data-testid={testID} disabled={disabled} onClick={onPress}>
      {children}
    </button>
  ),
  StyleSheet: { absoluteFill: {}, create: (styles: unknown) => styles },
  View: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('react-native-safe-area-context', () => ({
  SafeAreaView: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('lucide-react-native', () => ({
  X: () => null,
  Share2: () => null,
  Image: () => null,
  Download: () => null,
}));
vi.mock('react-native-reanimated', () => ({ useReducedMotion: () => false }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-CN' } }),
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock('@/theme', () => ({
  useTheme: () => ({
    colors: {
      surface: '#fff',
      surfaceChip: '#eee',
      textPrimary: '#111',
      textSecondary: '#666',
      cta: '#000',
      ctaText: '#fff',
    },
  }),
}));
vi.mock('@/session/webviewRuntimeAssets', () => ({
  loadRecapRuntime: async () => 'window.loadRecap = async () => {};',
}));
vi.mock('expo-file-system', () => ({
  FileMode: { WriteOnly: 1 },
  Paths: { cache: 'file:///cache' },
  File: class {
    uri: string;
    size = 4;
    constructor(parent: string, name: string) {
      this.uri = `${parent}/${name}`;
    }
    create() {}
    delete() {}
    open() {
      return {
        writeBytesSync() {},
        close() {},
      };
    }
  },
}));
vi.mock('expo-sharing', () => ({ shareAsync: state.shareAsync }));
vi.mock('expo-media-library', () => ({ Asset: { create: state.createAsset } }));
vi.mock('react-native-webview', () => ({
  WebView: React.forwardRef(function MockWebView(props: CapturedWebViewProps, ref) {
    state.webViewProps = props;
    React.useImperativeHandle(ref, () => ({
      injectJavaScript: (code: string) => {
        state.injected.push(code);
      },
    }));
    return null;
  }),
}));

afterEach(() => {
  state.webViewProps = null;
  state.injected = [];
  state.shareAsync.mockReset();
  state.createAsset.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mountStudio() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <Studio
        history={{
          todayKey: '2026-12-24',
          days: [{ day: '2026-12-24', tokens: 100 }],
          activeComputersByYear: { '2026': 1 },
          providersByYear: {},
          modelDaily: [],
        }}
        year={2026}
        partial={false}
        single={false}
        close={() => {}}
      />,
    );
  });
  await act(async () => {
    state.webViewProps?.onMessage({ nativeEvent: { data: JSON.stringify({ type: 'ready' }) } });
  });
  return { host, root };
}

it('loads recap WebView on a secure origin and restricts navigation to that exact origin', async () => {
  const { host, root } = await mountStudio();
  try {
    expect(state.webViewProps?.source.baseUrl).toBe('https://xdt-maker-mobile.local');
    const allow = state.webViewProps!.onShouldStartLoadWithRequest;
    expect(allow({ url: 'about:blank' })).toBe(true);
    expect(allow({ url: 'https://xdt-maker-mobile.local' })).toBe(true);
    expect(allow({ url: 'https://xdt-maker-mobile.local/' })).toBe(true);
    expect(allow({ url: 'http://xdt-maker-mobile.local/' })).toBe(false);
    expect(allow({ url: 'https://xdt-maker-mobile.local.evil/' })).toBe(false);
    expect(allow({ url: 'https://example.com/' })).toBe(false);
    expect(allow({ url: 'file:///etc/passwd' })).toBe(false);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it('logs sanitized WebView export failure codes and shows the failure message', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { host, root } = await mountStudio();
  try {
    const save = host.querySelector('[data-testid="recap.save"]') as HTMLButtonElement;
    await act(async () => save.click());
    await act(async () => {
      state.webViewProps?.onMessage({
        nativeEvent: {
          data: JSON.stringify({
            type: 'error',
            id: 1,
            stage: 'encode',
            code: 'insecure-context',
          }),
        },
      });
    });
    expect(warn).toHaveBeenCalledWith(
      '[recap-export]',
      JSON.stringify({ kind: 'save', stage: 'encode', code: 'insecure-context' }),
    );
    expect(host.textContent).toContain('devices.recap.failed');
    const retrySave = host.querySelector('[data-testid="recap.save"]') as HTMLButtonElement;
    await act(async () => retrySave.click());
    await act(async () => {
      state.webViewProps?.onMessage({
        nativeEvent: {
          data: JSON.stringify({
            type: 'error',
            id: 2,
            stage: 'arbitrary-secret',
            code: 'raw stack trace',
          }),
        },
      });
    });
    expect(warn).toHaveBeenCalledWith(
      '[recap-export]',
      JSON.stringify({ kind: 'save', stage: 'unknown', code: 'unknown' }),
    );
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it('logs media-library stage when saving to gallery fails', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  state.createAsset.mockRejectedValueOnce(new Error('sensitive path /data/user/0/...'));
  const { host, root } = await mountStudio();
  try {
    const save = host.querySelector('[data-testid="recap.save"]') as HTMLButtonElement;
    await act(async () => save.click());
    await act(async () => {
      state.webViewProps?.onMessage({
        nativeEvent: {
          data: JSON.stringify({ type: 'start', id: 1, year: 2026, size: 4, mime: 'video/mp4' }),
        },
      });
      state.webViewProps?.onMessage({
        nativeEvent: {
          data: JSON.stringify({ type: 'chunk', id: 1, chunk: 'AQIDBA==' }),
        },
      });
      state.webViewProps?.onMessage({
        nativeEvent: {
          data: JSON.stringify({ type: 'end', id: 1 }),
        },
      });
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(warn).toHaveBeenCalledWith(
      '[recap-export]',
      JSON.stringify({ kind: 'save', stage: 'media-library', code: 'unknown' }),
    );
    expect(host.textContent).toContain('devices.recap.failed');
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
