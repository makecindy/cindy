// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const rasterizeMocks = vi.hoisted(() => ({
  domToPngBlob: vi.fn(),
  copyPngBlobToClipboard: vi.fn(),
  resolveExportBackground: vi.fn((_from?: Element | null) => '#ffffff'),
  blobToDataUrl: vi.fn(async (_blob: Blob) => 'data:image/png;base64,table-export'),
  toastError: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ children }: { children: ReactNode }) => children,
}));

vi.mock('@/lib/rasterizeToImage', () => ({
  domToPngBlob: (node: HTMLElement, opts?: { background?: string }) =>
    rasterizeMocks.domToPngBlob(node, opts),
  copyPngBlobToClipboard: (blob: Blob, plainText?: string) =>
    rasterizeMocks.copyPngBlobToClipboard(blob, plainText),
  resolveExportBackground: (from?: Element | null) =>
    rasterizeMocks.resolveExportBackground(from),
}));

vi.mock('@/lib/annotationBurnIn', () => ({
  blobToDataUrl: (blob: Blob) => rasterizeMocks.blobToDataUrl(blob),
}));

vi.mock('@/lib/toast', () => ({
  toast: { error: (...args: unknown[]) => rasterizeMocks.toastError(...args) },
}));

vi.mock('../ChatSessionFileContext', () => ({
  useChatSessionFile: () => ({ sessionId: 'session-table-1' }),
}));

vi.mock('../ImageLightbox', () => ({
  ImageLightbox: ({ src, autoAnnotate }: { src: string; autoAnnotate?: boolean }) => (
    <div data-testid="mock-image-lightbox" data-src={src} data-auto-annotate={String(Boolean(autoAnnotate))} />
  ),
}));

import {
  SHARE_DEFERRED_IMAGE_SRC_ATTR,
  SHARE_EXCLUDE_ATTR,
  SHARE_PENDING_IMAGE_ATTR,
} from '@/lib/shareConversationImage';
import { ChatLoadingImage } from '../ChatLoadingImage';
import { CopyAsImageBlock, tableToTsv } from '../CopyAsImageBlock';

class InertIntersectionObserver {
  observe() {}
  disconnect() {}
}

const originalDecodeDescriptor = Object.getOwnPropertyDescriptor(
  HTMLImageElement.prototype,
  'decode',
);
let decodeMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
  document.body.innerHTML = '';
  vi.stubGlobal('IntersectionObserver', InertIntersectionObserver);
  decodeMock = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(HTMLImageElement.prototype, 'decode', {
    configurable: true,
    writable: true,
    value: decodeMock,
  });
  rasterizeMocks.copyPngBlobToClipboard.mockResolvedValue(undefined);
  rasterizeMocks.domToPngBlob.mockResolvedValue(new Blob(['png'], { type: 'image/png' }));
});

afterEach(() => {
  cleanup();
  if (originalDecodeDescriptor) {
    Object.defineProperty(HTMLImageElement.prototype, 'decode', originalDecodeDescriptor);
  } else {
    delete (HTMLImageElement.prototype as { decode?: unknown }).decode;
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('CopyAsImageBlock deferred image export', () => {
  it('restores and waits to decode deferred raster, SVG, and blob images in an export clone while keeping live DOM deferred', async () => {
    const sources = [
      { alt: 'png-cell', src: 'data:image/png;base64,inline-png' },
      { alt: 'svg-b64-cell', src: 'data:image/svg+xml;base64,PHN2Zy8+' },
      { alt: 'svg-utf8-cell', src: 'data:image/svg+xml;charset=utf-8,%3Csvg%2F%3E' },
      { alt: 'blob-cell', src: 'blob:table-image' },
    ];
    const pendingDecodes: Array<() => void> = [];
    decodeMock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          pendingDecodes.push(resolve);
        }),
    );

    let capturedSnapshot: {
      isLiveNode: boolean;
      connected: boolean;
      insideMarkdownStage: boolean;
      placeholderCount: number;
      excludedCount: number;
      images: Array<{
        alt: string | null;
        src: string | null;
        display: string;
        loading: string | null;
        hasPendingAttr: boolean;
        hasDeferredAttr: boolean;
      }>;
    } | null = null;

    const { container } = render(
      <div className="msg-markdown">
        <CopyAsImageBlock extractPlainText={tableToTsv}>
          <table>
            <tbody>
              {sources.map(({ alt, src }) => (
                <tr key={alt}>
                  <td>{alt}</td>
                  <td>
                    <ChatLoadingImage src={src} alt={alt} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </CopyAsImageBlock>
      </div>,
    );

    const liveContentNode = container.querySelector('table')?.parentElement as HTMLElement;
    rasterizeMocks.domToPngBlob.mockImplementationOnce(async (target: HTMLElement) => {
      capturedSnapshot = {
        isLiveNode: target === liveContentNode,
        connected: target.isConnected,
        insideMarkdownStage: Boolean(target.closest('[data-share-export].msg-markdown')),
        placeholderCount: target.querySelectorAll('[role="status"]').length,
        excludedCount: target.querySelectorAll(`[${SHARE_EXCLUDE_ATTR}]`).length,
        images: Array.from(target.querySelectorAll('img')).map((img) => ({
          alt: img.getAttribute('alt'),
          src: img.getAttribute('src'),
          display: img.style.display,
          loading: img.getAttribute('loading'),
          hasPendingAttr: img.hasAttribute(SHARE_PENDING_IMAGE_ATTR),
          hasDeferredAttr: img.hasAttribute(SHARE_DEFERRED_IMAGE_SRC_ATTR),
        })),
      };
      return new Blob(['exported-table'], { type: 'image/png' });
    });

    for (const { alt } of sources) {
      const liveImg = screen.getByAltText(alt);
      expect(liveImg.hasAttribute('src')).toBe(false);
      expect(liveImg.style.display).toBe('none');
    }
    expect(container.querySelectorAll('[role="status"]')).toHaveLength(sources.length);

    fireEvent.click(screen.getByRole('button', { name: 'chat.markdownRenderer.copy' }));

    await waitFor(() => expect(decodeMock).toHaveBeenCalledTimes(sources.length));
    expect(rasterizeMocks.domToPngBlob).not.toHaveBeenCalled();

    await act(async () => {
      for (const resolve of pendingDecodes) resolve();
    });

    await waitFor(() => expect(rasterizeMocks.copyPngBlobToClipboard).toHaveBeenCalledTimes(1));

    expect(capturedSnapshot).toEqual({
      isLiveNode: false,
      connected: true,
      insideMarkdownStage: true,
      placeholderCount: 0,
      excludedCount: 0,
      images: sources.map(({ alt, src }) => ({
        alt,
        src,
        display: '',
        loading: 'eager',
        hasPendingAttr: false,
        hasDeferredAttr: false,
      })),
    });

    expect(document.querySelector('[data-share-export-host]')).toBeNull();
    for (const { alt } of sources) {
      const liveImg = screen.getByAltText(alt);
      expect(liveImg.hasAttribute('src')).toBe(false);
      expect(liveImg.style.display).toBe('none');
    }
    expect(container.querySelectorAll('[role="status"]')).toHaveLength(sources.length);
  });

  it('restores deferred images in an export clone when opening annotation from a table', async () => {
    const inlineSrc = 'data:image/png;base64,annotate-cell';
    let clonedSrc: string | null = null;
    let clonedDisplay: string | null = null;
    let clonedPlaceholderCount = -1;

    rasterizeMocks.domToPngBlob.mockImplementationOnce(async (target: HTMLElement) => {
      const img = target.querySelector('img');
      clonedSrc = img?.getAttribute('src') ?? null;
      clonedDisplay = img?.style.display ?? null;
      clonedPlaceholderCount = target.querySelectorAll('[role="status"]').length;
      return new Blob(['annotated-table'], { type: 'image/png' });
    });

    render(
      <CopyAsImageBlock extractPlainText={tableToTsv}>
        <table>
          <tbody>
            <tr>
              <td>Row</td>
              <td>
                <ChatLoadingImage src={inlineSrc} alt="annotate-img" />
              </td>
            </tr>
          </tbody>
        </table>
      </CopyAsImageBlock>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'chat.markdownRenderer.annotateImage' }));

    const lightbox = await screen.findByTestId('mock-image-lightbox');
    expect(lightbox.getAttribute('data-src')).toBe('data:image/png;base64,table-export');
    expect(lightbox.getAttribute('data-auto-annotate')).toBe('true');
    expect(clonedSrc).toBe(inlineSrc);
    expect(clonedDisplay).toBe('');
    expect(clonedPlaceholderCount).toBe(0);
    expect(document.querySelector('[data-share-export-host]')).toBeNull();

    const liveImg = screen.getByAltText('annotate-img');
    expect(liveImg.hasAttribute('src')).toBe(false);
    expect(liveImg.style.display).toBe('none');
  });

  it('waits for incomplete cloned images to finish loading before rasterizing', async () => {
    const inlineSrc = 'data:image/png;base64,slow-load';
    delete (HTMLImageElement.prototype as { decode?: unknown }).decode;
    const completeSpy = vi.spyOn(HTMLImageElement.prototype, 'complete', 'get').mockReturnValue(false);

    render(
      <CopyAsImageBlock extractPlainText={tableToTsv}>
        <table>
          <tbody>
            <tr>
              <td>
                <ChatLoadingImage src={inlineSrc} alt="slow-img" />
              </td>
            </tr>
          </tbody>
        </table>
      </CopyAsImageBlock>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'chat.markdownRenderer.copy' }));

    const clonedImg = await waitFor(() => {
      const el = document.querySelector<HTMLImageElement>('[data-share-export-host] img');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(clonedImg.getAttribute('src')).toBe(inlineSrc);
    expect(rasterizeMocks.domToPngBlob).not.toHaveBeenCalled();

    completeSpy.mockReturnValue(true);
    await act(async () => {
      clonedImg.dispatchEvent(new Event('load'));
    });

    await waitFor(() => expect(rasterizeMocks.domToPngBlob).toHaveBeenCalledTimes(1));
    expect(document.querySelector('[data-share-export-host]')).toBeNull();
  });

  it('rejects non-image data URLs and unsafe schemes in the table export clone', async () => {
    let snapshot: Array<{ alt: string | null; src: string | null; display: string }> = [];
    rasterizeMocks.domToPngBlob.mockImplementationOnce(async (target: HTMLElement) => {
      snapshot = Array.from(target.querySelectorAll('img')).map((img) => ({
        alt: img.getAttribute('alt'),
        src: img.getAttribute('src'),
        display: img.style.display,
      }));
      return new Blob(['safe-table'], { type: 'image/png' });
    });

    render(
      <CopyAsImageBlock extractPlainText={tableToTsv}>
        <table>
          <tbody>
            <tr>
              <td>
                <ChatLoadingImage src="data:image/png;base64,safe-png" alt="safe" />
                <ChatLoadingImage src="data:text/html,<script>alert(1)</script>" alt="html" />
                <ChatLoadingImage src="javascript:alert(1)" alt="js" />
              </td>
            </tr>
          </tbody>
        </table>
      </CopyAsImageBlock>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'chat.markdownRenderer.copy' }));

    await waitFor(() => expect(rasterizeMocks.copyPngBlobToClipboard).toHaveBeenCalledTimes(1));
    expect(snapshot).toEqual([
      { alt: 'safe', src: 'data:image/png;base64,safe-png', display: '' },
      { alt: 'html', src: null, display: 'none' },
      { alt: 'js', src: null, display: 'none' },
    ]);
    expect(document.querySelector('[data-share-export-host]')).toBeNull();
  });

  it('rasterizes directly on the live node when no pending or deferred images are present', async () => {
    const { container } = render(
      <CopyAsImageBlock extractPlainText={tableToTsv}>
        <table>
          <tbody>
            <tr>
              <td>Plain</td>
              <td>Cell</td>
            </tr>
          </tbody>
        </table>
      </CopyAsImageBlock>,
    );

    const liveContentNode = container.querySelector('table')?.parentElement as HTMLElement;
    let passedTarget: HTMLElement | null = null;
    let hostDuringRasterize: Element | null = null;
    rasterizeMocks.domToPngBlob.mockImplementationOnce(async (target: HTMLElement) => {
      passedTarget = target;
      hostDuringRasterize = document.querySelector('[data-share-export-host]');
      return new Blob(['plain-table'], { type: 'image/png' });
    });

    fireEvent.click(screen.getByRole('button', { name: 'chat.markdownRenderer.copy' }));

    await waitFor(() => expect(rasterizeMocks.copyPngBlobToClipboard).toHaveBeenCalledTimes(1));
    expect(passedTarget).toBe(liveContentNode);
    expect(hostDuringRasterize).toBeNull();
  });

  it('cleans up the offscreen export host even if rasterization fails', async () => {
    rasterizeMocks.domToPngBlob.mockRejectedValueOnce(new Error('encode failed'));

    render(
      <CopyAsImageBlock extractPlainText={tableToTsv}>
        <table>
          <tbody>
            <tr>
              <td>
                <ChatLoadingImage src="data:image/png;base64,fail-cell" alt="fail-img" />
              </td>
            </tr>
          </tbody>
        </table>
      </CopyAsImageBlock>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'chat.markdownRenderer.copy' }));

    await waitFor(() => expect(rasterizeMocks.toastError).toHaveBeenCalledTimes(1));
    expect(document.querySelector('[data-share-export-host]')).toBeNull();
    expect(screen.getByAltText('fail-img').hasAttribute('src')).toBe(false);
  });
});
