// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { ChatSessionFileProvider } from '../ChatSessionFileContext';
import { TextLightbox } from '../TextLightbox';

vi.mock('mermaid', () => ({ default: { initialize: vi.fn(), parse: vi.fn() } }));
vi.mock('@/components/markdown/PlaintextEditor', async () => {
  const { forwardRef, useImperativeHandle } = await import('react');
  return {
    PlaintextEditor: forwardRef(({ initialValue }: { initialValue: string }, ref) => {
      useImperativeHandle(ref, () => ({
        scrollToLine: vi.fn(),
        search: { clear: vi.fn(), findAll: vi.fn(() => 0), setActive: vi.fn() },
      }));
      return <pre>{initialValue}</pre>;
    }),
  };
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const SAMPLE_MD = [
  '# Voice Input Screenshots',
  '',
  '````carousel',
  '![Dark 1](/Users/dash/.gemini/screenshots/01-dark.png)',
  '<!-- slide -->',
  '![Light 1](/Users/dash/.gemini/screenshots/01-light.png)',
  '````',
  '',
  '<p align="center"><img src="../shared/banner.png" alt="Banner" width="600" /></p>',
].join('\n');

function setupElectronApi(content: string) {
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      platform: 'darwin',
      readTextFilePreview: vi.fn().mockResolvedValue({
        success: true,
        data: content,
        size: content.length,
      }),
      fileBrowser: {
        chatFetch: vi.fn().mockResolvedValue({
          ok: true,
          cachePath: '/tmp/cached-doc.md',
          size: content.length,
          stale: false,
        }),
        readCached: vi.fn().mockResolvedValue({
          ok: true,
          kind: 'text',
          content,
        }),
        onTransferProgress: vi.fn(() => () => {}),
      },
    },
  });
}

describe('TextLightbox Markdown document image preview', () => {
  it('renders carousel slides and HTML local images, switches slides, and opens document gallery with layered Escape', async () => {
    vi.useFakeTimers();
    setupElectronApi(SAMPLE_MD);
    const onClose = vi.fn();

    render(<TextLightbox filePath="/repo/docs/guide.md" onClose={onClose} />);
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });

    expect(document.querySelector('[data-markdown-carousel-counter]')?.textContent).toBe('1 / 2');
    const imgsBefore = Array.from(document.querySelectorAll('img')).map((el) => ({
      alt: el.getAttribute('alt'),
      src: el.getAttribute('src'),
    }));
    expect(imgsBefore).toEqual([
      {
        alt: 'Dark 1',
        src: `xdt-file://local/?path=${encodeURIComponent('/Users/dash/.gemini/screenshots/01-dark.png')}`,
      },
      {
        alt: 'Banner',
        src: `xdt-file://local/?path=${encodeURIComponent('/repo/shared/banner.png')}`,
      },
    ]);

    fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.media.nextImage') }));
    expect(document.querySelector('[data-markdown-carousel-counter]')?.textContent).toBe('2 / 2');
    expect(screen.getByAltText('Light 1').getAttribute('src')).toBe(
      `xdt-file://local/?path=${encodeURIComponent('/Users/dash/.gemini/screenshots/01-light.png')}`,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Light 1' }));
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });

    const layers = document.querySelectorAll('[data-lightbox-layer]');
    expect(layers.length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('2 / 3')).toBeTruthy();

    fireEvent.keyDown(document.body, { key: 'Escape' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(document.querySelector('[data-text-lightbox-overlay]')).not.toBeNull();

    fireEvent.keyDown(document.body, { key: 'Escape' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('keeps an unsaved annotated image host mounted before leaving Markdown view', async () => {
    vi.useFakeTimers();
    setupElectronApi(SAMPLE_MD);
    render(<TextLightbox filePath="/repo/docs/guide.md" onClose={vi.fn()} />);
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.media.nextImage') }));
    fireEvent.click(screen.getByRole('button', { name: 'Light 1' }));
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    const imagePreview = document.querySelector('[data-preview-window-mode]') as HTMLElement;
    expect(imagePreview.dataset.previewHost).toBe('/repo/docs/guide.md');
    imagePreview.dataset.previewAnnotationUnsaved = 'true';

    fireEvent.click(screen.getByRole('button', { name: i18n.t('attachmentPreview.find') }));
    expect(document.querySelector('[data-text-lightbox-search-root]')).not.toBeNull();
    expect(document.querySelector('pre')?.textContent).not.toBe(SAMPLE_MD);
    expect(document.activeElement).toBe(imagePreview);

    const textHeaderMore = document.querySelector(
      `[data-text-lightbox-card] button[aria-label="${i18n.t('attachmentPreview.more')}"]`,
    ) as HTMLElement;
    fireEvent.keyDown(textHeaderMore, { key: 'Enter' });
    fireEvent.click(screen.getByText(i18n.t('attachmentPreview.source')));
    expect(document.querySelector('[data-text-lightbox-search-root]')).not.toBeNull();
    expect(document.querySelector('pre')?.textContent).not.toBe(SAMPLE_MD);
    expect(document.activeElement).toBe(imagePreview);
  });


  it.each(['close button', 'scrim'])('keeps the document host open before an unsaved image preview closes via %s', async (entry) => {
    vi.useFakeTimers();
    setupElectronApi(SAMPLE_MD);
    const onClose = vi.fn();
    render(<TextLightbox filePath="/repo/docs/guide.md" onClose={onClose} />);
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.media.nextImage') }));
    fireEvent.click(screen.getByRole('button', { name: 'Light 1' }));
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    const imagePreview = document.querySelector('[data-preview-window-mode]') as HTMLElement;
    imagePreview.dataset.previewAnnotationUnsaved = 'true';
    const target = entry === 'close button'
      ? document.querySelector(`[data-text-lightbox-card] button[aria-label="${i18n.t('chat.lightbox.close')}"]`)
      : document.querySelector('[data-preview-scrim]');
    fireEvent.click(target as HTMLElement);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(document.querySelector('[data-text-lightbox-overlay]')).not.toBeNull();
    expect(document.activeElement).toBe(imagePreview);
  });

  it('resets the gallery to the clicked image when the same source is reopened', async () => {
    vi.useFakeTimers();
    setupElectronApi(SAMPLE_MD);
    render(<TextLightbox filePath="/repo/docs/guide.md" onClose={vi.fn()} />);
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.media.nextImage') }));
    fireEvent.click(screen.getByRole('button', { name: 'Light 1' }));
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    const imagePreview = document.querySelector('[data-preview-window-mode]') as HTMLElement;
    expect(screen.getByText('2 / 3')).toBeTruthy();
    fireEvent.click(
      imagePreview.querySelector(`button[aria-label="${i18n.t('chat.media.nextImage')}"]`) as HTMLElement,
    );
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    expect(screen.getByText('3 / 3')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Light 1' }));
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    expect(screen.getByText('2 / 3')).toBeTruthy();
  });

  it('rewrites Markdown document images to cindy-remote-media:// in remote device sessions', async () => {
    vi.useFakeTimers();
    setupElectronApi(SAMPLE_MD);

    render(
      <ChatSessionFileProvider
        value={{
          sessionId: 'sess-remote',
          workingDir: '/remote/repo',
          origin: { kind: 'device', deviceId: 'dev-42' },
          localConfirmed: false,
        }}
      >
        <TextLightbox filePath="/remote/repo/docs/guide.md" onClose={vi.fn()} />
      </ChatSessionFileProvider>,
    );
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });

    const srcs = Array.from(document.querySelectorAll('img')).map((el) => el.getAttribute('src'));
    expect(srcs).toHaveLength(2);
    for (const src of srcs) {
      expect(src).toMatch(/^cindy-remote-media:\/\/m\//);
    }
  });
});
