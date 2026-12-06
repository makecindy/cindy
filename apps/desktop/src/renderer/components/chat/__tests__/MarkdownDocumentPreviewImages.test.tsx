// @vitest-environment jsdom
/**
 * Integration tests for Desktop Markdown document preview image viewing:
 * - Exercises real TextLightbox + real MarkdownRenderer + MarkdownCarouselBlock
 *   + ImageLightbox (without mocking MarkdownRenderer).
 * - Value: catches regressions in local/relative/HTML/carousel image rendering,
 *   remote session cindy-remote-media:// rewriting, document-level gallery
 *   navigation, and Escape layer ordering (ImageLightbox closes before TextLightbox).
 */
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

    // Carousel starts on slide 1/2 (Dark 1) and renders normalized ../ HTML image too.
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

    // Switch carousel to slide 2/2 (Light 1).
    fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.media.nextImage') }));
    expect(document.querySelector('[data-markdown-carousel-counter]')?.textContent).toBe('2 / 2');
    expect(screen.getByAltText('Light 1').getAttribute('src')).toBe(
      `xdt-file://local/?path=${encodeURIComponent('/Users/dash/.gemini/screenshots/01-light.png')}`,
    );

    // Click Light 1 → opens ImageLightbox stacked above TextLightbox with all 3 document images.
    fireEvent.click(screen.getByRole('button', { name: 'Light 1' }));
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });

    const layers = document.querySelectorAll('[data-lightbox-layer]');
    expect(layers.length).toBeGreaterThanOrEqual(2);
    // Gallery has 3 images (Dark 1, Light 1, Banner), opened at 2 / 3.
    expect(screen.getByText('2 / 3')).toBeTruthy();

    // First Escape closes ImageLightbox ONLY; TextLightbox stays open.
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(document.querySelector('[data-text-lightbox-overlay]')).not.toBeNull();

    // Second Escape closes TextLightbox.
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(onClose).toHaveBeenCalledOnce();
  });

  // 测试价值
  // - 生产入口与可观察结果：真实 TextLightbox + MarkdownRenderer + ImageLightbox；
  //   点击「查找」或「更多 → 源码」时，同文档未保存标注预览会阻止阅读态 Markdown 子树被卸载。
  // - Bug／规则依据：#11952 round 49 review PRRT_kwDOTgdRUs7ABIW8。
  // - 现有覆盖缺口：现有用例只验证图片打开与 Escape 层级，没有覆盖阅读态 → 源码态的宿主替换。
  // - 最小失败输入：打开文档内嵌图片后置 data-preview-annotation-unsaved="true"，再触发两个切源入口。
  // - tier：unit；复用现有 jsdom 文件，单独运行低于 5s。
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


  // 测试价值
  // - 生产入口与可观察结果：真实 TextLightbox 的关闭按钮和遮罩；同文档未保存标注预览
  //   存在时不调用 onClose，文稿继续打开且预览获得焦点。
  // - Bug／规则依据：#11952 round 51 review PRRT_kwDOTgdRUs7ACjUE。
  // - 现有覆盖缺口：上一轮只保护阅读态 → 源码态，没覆盖文稿宿主整体卸载。
  // - 最小失败输入：同文档 data-preview-host + 未保存标记 -> 关闭按钮／遮罩。
  // - tier：unit；复用现有 jsdom 文件，单独运行低于 5s。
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

  // 测试价值
  // - 生产入口与可观察结果：真实 MarkdownRenderer + ImageLightbox；图库翻到下一张后
  //   从背景重新点击初始图片，浮窗回到该图片而不是停留在翻页后的项。
  // - Bug／规则依据：#11952 round 51 review PRRT_kwDOTgdRUs7ACjUL。
  // - 现有覆盖缺口：既有测试只验证首次打开和 Escape 层级，没有覆盖同源重新打开。
  // - 最小失败输入：打开 A -> 图库下一张 -> 背景再次点击 A；修复前仍显示下一张。
  // - tier：unit；复用现有 jsdom 文件，单独运行低于 5s。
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
