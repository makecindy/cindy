// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveImageQrCode } from '@cindy/maker-shared/image-qr-code';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  openURL: vi.fn(),
  setStringAsync: vi.fn(),
  alerts: [] as Array<[string, string?]>,
  toasts: [] as Array<[string, number]>,
  nodes: new Map<string, any>(),
}));

vi.mock('react-native', () => {
  const view = (name: string) => (props: any) => {
    if (props?.testID) mocks.nodes.set(props.testID, props);
    return createElement(
      'div',
      { 'data-testid': props?.testID, 'data-native-name': name, onClick: props?.onPress },
      props?.children as ReactNode,
    );
  };
  return {
    Alert: {
      alert: (title: string, message?: string) => {
        mocks.alerts.push([title, message]);
      },
    },
    Linking: {
      openURL: (...args: unknown[]) => mocks.openURL(...args),
    },
    Platform: { OS: 'ios' },
    Pressable: view('Pressable'),
    StyleSheet: {
      create: (styles: unknown) => styles,
      hairlineWidth: 1,
      absoluteFill: {},
    },
    ToastAndroid: {
      SHORT: 0,
      show: (msg: string, duration: number) => {
        mocks.toasts.push([msg, duration]);
      },
    },
    View: view('View'),
    Text: view('Text'),
  };
});

vi.mock('expo-clipboard', () => ({
  setStringAsync: (...args: unknown[]) => mocks.setStringAsync(...args),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts?.site ? `${key}:${String(opts.site)}` : key,
  }),
}));

vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 20, left: 0, right: 0 }),
}));

vi.mock('lucide-react-native', () => ({
  Copy: () => null,
  ExternalLink: () => null,
}));

vi.mock('@/components/AppText', () => ({
  Text: (props: any) => createElement('span', { 'data-testid': props?.testID }, props?.children),
}));

vi.mock('@/session/BlurBackdrop', () => ({
  BlurBackdrop: () => null,
}));

vi.mock('@/session/SheetModal', () => ({
  SheetModal: (props: any) => {
    mocks.nodes.set('SheetModal', props);
    return props.visible ? createElement('div', { 'data-testid': 'sheet-modal' }, props.children) : null;
  },
}));

vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return {
    ...tokens,
    useTheme: () => ({ colors: tokens.lightColors }),
    useThemedStyles: (make: (colors: typeof tokens.lightColors) => unknown) => make(tokens.lightColors),
  };
});

import {
  clearImageQrScanCache,
  copyMobileImageQrText,
  openMobileImageQrLink,
  scanMobileImageQr,
  scanMobileImageQrResult,
  mobileImageQrPayloads,
} from '@/session/imageQrScanner';
import { ImageQrActionSheet } from '@/session/ImageQrActionSheet';

describe('scanMobileImageQr', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    clearImageQrScanCache();
    mocks.openURL.mockReset().mockResolvedValue(true);
    mocks.setStringAsync.mockReset().mockResolvedValue(true);
    mocks.alerts.length = 0;
    mocks.toasts.length = 0;
    mocks.nodes.clear();
  });

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    container?.remove();
    container = null;
  });

  it('uses the original barcode value before display text and handles missing or blank raw data', () => {
    expect(mobileImageQrPayloads([
      { raw: 'weixin://scan/abc', data: 'scan/abc' }, { raw: ' ', data: 'fallback' },
      { data: 'iOS' }, { raw: 123, data: 'display' },
    ])).toEqual(['weixin://scan/abc', 'fallback', 'iOS', 'display']);
  });

  it('does not share results between different remote files with the same name', async () => {
    const scanUrl = vi.fn(async (uri: string) => [uri]);
    const scan = (uri: string) => scanMobileImageQr({ candidates: ['image.png', uri], cacheIdentity: 'image.png' },
      { supported: () => true, scanUrl });
    expect((await scan('file:///first.png'))?.text).toBe('file:///first.png');
    expect((await scan('file:///second.png'))?.text).toBe('file:///second.png');
    expect((await scan('file:///first.png'))?.text).toBe('file:///first.png');
    expect(scanUrl).toHaveBeenCalledTimes(2);
  });

  describe.each(['screenshot:123.png', 'xdt-file://open?path=%2Fshared%2Fimage.png', '/shared/image.png'])(
    'when different images share %s',
    (cacheIdentity) => {
      it.each(['candidate', 'resolved original'])('caches each %s only by its concrete URI', async (source) => {
        const first = 'file:///cache/a.png';
        const second = 'file:///cache/b.png';
        const scanUrl = vi.fn(async (uri: string) => [uri === first ? 'https://first.test' : 'https://second.test']);
        const scan = (uri: string) => scanMobileImageQr({
          candidates: source === 'candidate' ? [cacheIdentity, uri] : [cacheIdentity],
          cacheIdentity,
          accountScope: 'same-account',
          resolveOriginal: source === 'candidate' ? undefined : async () => uri,
        }, { supported: () => true, scanUrl });
        expect((await scan(first))?.openLink?.site).toBe('first.test');
        expect((await scan(second))?.openLink?.site).toBe('second.test');
        expect((await scan(first))?.openLink?.site).toBe('first.test');
        expect(scanUrl.mock.calls).toEqual([[first], [second]]);
      });
    },
  );

  it('keeps original results separate when a common thumbnail has no code', async () => {
    const thumb = 'file:///thumb.png';
    const scanUrl = vi.fn(async (uri: string) => uri === thumb ? [] : [uri]);
    const scan = (uri: string) => scanMobileImageQr({
      candidates: [thumb],
      cacheIdentity: 'https://example.test/shared.png',
      resolveOriginal: async () => uri,
    }, { supported: () => true, scanUrl });
    for (const uri of ['file:///a.png', 'file:///b.png', 'file:///a.png']) {
      expect((await scan(uri))?.text).toBe(uri);
    }
    expect(scanUrl.mock.calls).toEqual([[thumb], ['file:///a.png'], ['file:///b.png']]);
  });

  it('only caches a disk key after the resolved file was scanned and reuses that file directly', async () => {
    const uri = 'file:///cache/original.png';
    const scanUrl = vi.fn().mockResolvedValue(['original']);
    const resolveOriginal = vi.fn().mockResolvedValueOnce(null).mockResolvedValue(uri);
    const deps = { supported: () => true, scanUrl };
    const scan = () => scanMobileImageQrResult({
      candidates: ['xdt-file://open?path=%2Fimage.png'], diskCacheKey: 'device:revision', resolveOriginal,
    }, deps);
    expect((await scan()).attempted).toBe(false);
    expect((await scan()).resolution?.text).toBe('original');
    expect((await scan()).resolution?.text).toBe('original');
    expect((await scanMobileImageQr({ candidates: [uri] }, deps))?.text).toBe('original');
    expect(resolveOriginal).toHaveBeenCalledTimes(2);
    expect(scanUrl).toHaveBeenCalledTimes(1);
  });

  it('keeps explicit disk identities but avoids retaining large data image keys', async () => {
    const scanUrl = vi.fn(async () => ['text']);
    const deps = { supported: () => true, scanUrl, stageDataUri: async () => ({ uri: 'file:///staged', cleanup: async () => {} }) };
    const data = 'data:image/png;base64,' + 'A'.repeat(65536);
    for (const uri of ['file:///a', 'file:///b']) {
      await scanMobileImageQr({ candidates: [data] }, deps);
      await scanMobileImageQr({ candidates: [uri], diskCacheKey: 'stable-key' }, deps);
    }
    expect(scanUrl).toHaveBeenCalledTimes(3);
  });

  it('retries a failed original and revalidates its URI without repeating completed scans', async () => {
    const scanUrl = vi.fn(async (uri: string) => uri === 'file:///replacement' ? ['replacement'] : []);
    const resolveOriginal = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue('file:///original');
    const scan = () => scanMobileImageQrResult({ candidates: ['file:///thumbnail'], resolveOriginal }, { supported: () => true, scanUrl });
    expect((await scan()).attempted).toBe(false);
    expect(await scan()).toEqual({ attempted: true, resolution: null });
    expect(await scan()).toEqual({ attempted: true, resolution: null });
    expect(resolveOriginal).toHaveBeenCalledTimes(3);
    expect(scanUrl.mock.calls).toEqual([['file:///thumbnail'], ['file:///original']]);
    resolveOriginal.mockResolvedValue('file:///replacement');
    expect((await scan()).resolution?.text).toBe('replacement');
    expect(scanUrl).toHaveBeenLastCalledWith('file:///replacement');
  });

  it('scans local file:// URI and caches result per accountScope', async () => {
    const scanUrl = vi.fn().mockResolvedValue(['https://cindy.app/welcome']);
    const first = await scanMobileImageQr(
      {
        candidates: ['file:///tmp/qr-1.png'],
        accountScope: 'acc-1',
      },
      { supported: () => true, scanUrl },
    );
    expect(first?.openLink).toEqual({
      url: 'https://cindy.app/welcome',
      site: 'cindy.app',
      web: true,
    });
    expect(scanUrl).toHaveBeenCalledTimes(1);

    const cached = await scanMobileImageQr(
      {
        candidates: ['file:///tmp/qr-1.png'],
        accountScope: 'acc-1',
      },
      { supported: () => true, scanUrl },
    );
    expect(cached).toEqual(first);
    expect(scanUrl).toHaveBeenCalledTimes(1);

    await scanMobileImageQr(
      {
        candidates: ['file:///tmp/qr-1.png'],
        accountScope: 'acc-2',
      },
      { supported: () => true, scanUrl },
    );
    expect(scanUrl).toHaveBeenCalledTimes(2);
  });

  it('prefers expo-image disk cache for https URLs and falls back to remote URL on failure', async () => {
    const scanUrl = vi
      .fn()
      .mockRejectedValueOnce(new Error('stale cache file'))
      .mockResolvedValueOnce(['weixin://dl/business/?t=xyz']);
    const result = await scanMobileImageQr(
      {
        candidates: ['https://cdn.cindy.app/img.png'],
        diskCacheKey: 'room-1:img-1',
        accountScope: 'acc-1',
      },
      {
        supported: () => true,
        getDiskCachePath: vi.fn().mockResolvedValue('file:///cache/img-1.png'),
        scanUrl,
      },
    );
    expect(scanUrl).toHaveBeenNthCalledWith(1, 'file:///cache/img-1.png');
    expect(scanUrl).toHaveBeenNthCalledWith(2, 'https://cdn.cindy.app/img.png');
    expect(result?.openLink).toEqual({
      url: 'weixin://dl/business/?t=xyz',
      site: 'weixin',
      web: false,
    });
  });

  it('stages base64 data:image URIs to temporary file and always cleans up', async () => {
    const cleanup = vi.fn().mockResolvedValue(undefined);
    const stageDataUri = vi.fn().mockResolvedValue({
      uri: 'file:///cache/staged-qr.png',
      cleanup,
    });
    const scanUrl = vi.fn().mockResolvedValue(['javascript:alert(1)']);
    const result = await scanMobileImageQr(
      {
        candidates: ['data:image/png;base64,iVBORw0KGgo='],
        accountScope: 'acc-1',
      },
      { supported: () => true, stageDataUri, scanUrl },
    );
    expect(stageDataUri).toHaveBeenCalledTimes(1);
    expect(scanUrl).toHaveBeenCalledWith('file:///cache/staged-qr.png');
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(result?.openLink).toBeNull();
    expect(result?.copyKind).toBe('text');
  });

  it('falls back to resolveOriginal when thumbnail has no recognizable QR code', async () => {
    const scanUrl = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(['https://github.com/makecindy/cindy']);
    const resolveOriginal = vi.fn().mockResolvedValue('file:///cache/original-hd.png');
    const result = await scanMobileImageQr(
      {
        candidates: ['file:///cache/thumb-small.png'],
        cacheIdentity: 'cindy-media://blobs/123',
        accountScope: 'acc-1',
        resolveOriginal,
      },
      { supported: () => true, scanUrl },
    );
    expect(resolveOriginal).toHaveBeenCalledTimes(1);
    expect(result?.openLink?.site).toBe('github.com');
  });

  it('opens valid links via Linking and copies text via Clipboard', async () => {
    const qr = resolveImageQrCode('https://cindy.app/login', 'mobile')!;
    expect(await openMobileImageQrLink(qr)).toBe(true);
    expect(mocks.openURL).toHaveBeenCalledWith('https://cindy.app/login');
    expect(await copyMobileImageQrText(qr)).toBe(true);
    expect(mocks.setStringAsync).toHaveBeenCalledWith('https://cindy.app/login');

    const unsafeQr = resolveImageQrCode('javascript:alert(1)', 'mobile')!;
    mocks.openURL.mockClear();
    expect(await openMobileImageQrLink(unsafeQr)).toBe(false);
    expect(mocks.openURL).not.toHaveBeenCalled();
  });

  it('renders ImageQrActionSheet actions and triggers open after sheet dismissal', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const onClose = vi.fn();
    const qr = resolveImageQrCode('alipays://platformapi/startapp?appId=1000', 'mobile')!;

    act(() => {
      root!.render(createElement(ImageQrActionSheet, { qr, visible: true, onClose }));
    });

    expect(mocks.nodes.has('imageQr.actions.open')).toBe(true);
    expect(mocks.nodes.has('imageQr.actions.copy')).toBe(true);

    act(() => {
      mocks.nodes.get('imageQr.actions.open').onPress();
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => {
      mocks.nodes.get('SheetModal').onClosed();
    });
    expect(mocks.openURL).toHaveBeenCalledWith('alipays://platformapi/startapp?appId=1000');
  });
});
