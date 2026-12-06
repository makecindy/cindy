// @vitest-environment jsdom
/**
 * ImageLightbox 标注模式的 DOM 行为。
 *
 * - 画笔走 Pointer Events(鼠标 / 触屏 / 笔统一),归一化坐标交给保存回调;
 * - 撤销 / 重做(按钮与快捷键),画新笔迹清空重做栈;
 * - SVG 预览与 canvas 烧录同一分层:先全部白描边、后全部红线;
 * - Esc / X:笔迹未偏离基线时行为同旧版(立即退出,不弹确认);有改动时经统一
 *   确认框,关闭确认框的那次 Esc 不会再次触发放弃;
 * - Space / 中键拖拽平移时不落笔;
 * - 笔迹一经提交就写回待发附件草稿,发送/清空托盘不再依赖浮窗键盘守卫;
 *   当前浮窗菜单的方向键 / Enter 与缩放快捷键互不抢事件;
 *   离开确认锁在异步保存完成后才释放。
 * - 逐笔草稿回写不触发换图确认；换图只由宿主请求的不同图片上下文驱动。
 * - 集合重新挂载图片时读取最新草稿；宿主换图经过当前集合图片的离开守卫。
 * - 附件更新被锁定时预览只读，不能把空回调当作保存成功；解锁后当前草稿
 *   写入器恢复，once-bound 快捷键不会沿用锁定首帧的空写入器。
 * - 异步换图保存期间返回当前图或再切到第三张时，结算最新宿主请求。
 * - 历史标注图原图丢失时退回烧录图,而不是提示丢失并关闭。
 * - 宿主接受新增图片换源后重新选择集合快照；初始集合页在只读锁暂时移除
 *   实时 writer 时仍保留已提交草稿的父级所有权。
 * - 保存成功后提交笔迹基线再结算待处理换图；锁定挂载后解锁建立的父级所有权
 *   在再次锁定、writer 消失时仍保留。
 * - 工具栏直接发送在途时共享换源守卫；历史窗口裁剪不会静默卸载带未保存标注的浮窗。
 * - 仅提交实际发送的笔迹快照；异步保存/发送在途时冻结编辑器与撤销/重做栈，
 *   避免后续笔迹或历史栈损坏；文件预览宿主切换类型前先结算图片离开守卫。
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useContext, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { ChatSessionFileProvider } from '@/components/chat/ChatSessionFileContext';
import { AttachmentCollectionPreview } from '@/components/chat/AttachmentCollection';
import {
  ActivePreviewCollection,
  AttachmentCollectionContext,
  type AttachmentCollectionItem,
  type PreviewLeaveGuard,
} from '@/components/chat/AttachmentCollectionContext';
import {
  ImageGalleryContext,
  ImageGalleryScopeContext,
  galleryImagePreviewItem,
} from '@/components/chat/ImageGalleryContext';
import { ImageLightbox, imageSourceSnapshotFields } from '@/components/chat/ImageLightbox';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { getDraft, plainTextToTiptapDoc, registerDraftFlush, saveDraft } from '@/lib/composerDraftStore';

const SRC = 'cindy-media://blobs/source.png';
const NEXT_SRC = 'cindy-media://blobs/next.png';
const THIRD_SRC = 'cindy-media://blobs/third.png';

type Stroke = { points: Array<{ x: number; y: number }> };

function label(key: string): string {
  return i18n.t(key);
}

/** 让 <img> 以 200×100 的自然尺寸"加载完成",显示矩形同为 (0,0,200,100)。 */
function loadImage(img: HTMLImageElement) {
  Object.defineProperty(img, 'naturalWidth', { configurable: true, value: 200 });
  Object.defineProperty(img, 'naturalHeight', { configurable: true, value: 100 });
  vi.spyOn(img, 'getBoundingClientRect').mockReturnValue({
    left: 0,
    top: 0,
    width: 200,
    height: 100,
    right: 200,
    bottom: 100,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  } as DOMRect);
  fireEvent.load(img);
}

function lightboxImage(): HTMLImageElement {
  const img = document.body.querySelector<HTMLImageElement>('img');
  if (!img) throw new Error('lightbox image not rendered');
  return img;
}

function surface(): HTMLElement {
  const parent = lightboxImage().parentElement;
  if (!parent) throw new Error('transform container missing');
  return parent;
}

function drawStroke(
  from: { x: number; y: number },
  to: { x: number; y: number },
  pointerId = 1,
  button = 0,
) {
  const el = surface();
  fireEvent.pointerDown(el, { pointerId, button, clientX: from.x, clientY: from.y });
  fireEvent.pointerMove(el, { pointerId, clientX: to.x, clientY: to.y });
  fireEvent.pointerUp(el, { pointerId, button, clientX: to.x, clientY: to.y });
}

function drawStrokeAt(
  img: HTMLImageElement,
  from: { x: number; y: number },
  to: { x: number; y: number },
) {
  const el = img.parentElement;
  if (!el) throw new Error('transform container missing');
  fireEvent.pointerDown(el, { pointerId: 1, button: 0, clientX: from.x, clientY: from.y });
  fireEvent.pointerMove(el, { pointerId: 1, clientX: to.x, clientY: to.y });
  fireEvent.pointerUp(el, { pointerId: 1, button: 0, clientX: to.x, clientY: to.y });
}

function committedPaths(layer: 'outline' | 'stroke'): Element[] {
  return Array.from(
    document.body.querySelectorAll(
      `[data-annotation-layer="${layer}"] path:not([data-annotation-draft])`,
    ),
  );
}

function openAnnotate() {
  fireEvent.click(screen.getByRole('button', { name: label('chat.media.annotate') }));
}

function pressKey(init: KeyboardEventInit & { key: string }) {
  fireEvent.keyDown(document.activeElement ?? document.body, init);
}

beforeEach(() => {
  vi.useRealTimers();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('ImageLightbox annotate mode', () => {
  // Normal viewing must leave image clicks available for double-click zoom,
  // while background clicks close exactly once after the exit animation.
  it('keeps image clicks open and closes once for repeated background clicks', () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    render(<ImageLightbox src={SRC} onClose={onClose} />);
    const image = lightboxImage();
    loadImage(image);
    // viewBox-only SVGs also need an explicit fitted box after natural-size load.
    expect(image.style.width).toBe('200px');
    expect(image.style.height).toBe('100px');
    act(() => vi.advanceTimersByTime(200));
    const overlay = document.activeElement!;
    expect(overlay.contains(image)).toBe(true);
    fireEvent.click(image);
    act(() => vi.advanceTimersByTime(250));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(overlay);
    fireEvent.click(overlay);
    act(() => vi.advanceTimersByTime(250));
    expect(onClose).toHaveBeenCalledExactlyOnceWith();
  });

  // Replaces the deleted source scan: a background misclick during annotation
  // must preserve unsaved strokes (engineering-conventions §3.2, user data).
  it('keeps unsaved strokes and the lightbox open after a background click', () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    render(<ImageLightbox src={SRC} onClose={onClose} annotationEdit={{ onSave: vi.fn() }} />);
    loadImage(lightboxImage());
    openAnnotate();
    drawStroke({ x: 10, y: 10 }, { x: 90, y: 50 });
    act(() => vi.advanceTimersByTime(200));
    // FocusScope focuses the real overlay. Target that background itself so
    // the test cannot pass merely because an image child swallowed the click.
    fireEvent.click(document.activeElement!);
    act(() => vi.advanceTimersByTime(250));
    expect(onClose).not.toHaveBeenCalled();
    expect(committedPaths('stroke')).toHaveLength(1);
  });

  it('draws with pointer events and saves normalized strokes', async () => {
    const onSave = vi.fn();
    render(
      <ImageLightbox src={SRC} onClose={vi.fn()} annotationEdit={{ onSave }} />,
    );
    loadImage(lightboxImage());
    openAnnotate();

    drawStroke({ x: 20, y: 20 }, { x: 100, y: 50 });

    expect(committedPaths('stroke')).toHaveLength(1);
    expect(surface().style.touchAction).toBe('none');

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: label('chat.media.annotateSave') }));
    });
    expect(onSave).toHaveBeenCalledWith({
      strokes: [
        {
          points: [
            { x: 0.1, y: 0.2 },
            { x: 0.5, y: 0.5 },
          ],
        },
      ],
    });
  });

  it('renders all white outlines before all red strokes (burn-in parity)', () => {
    render(<ImageLightbox src={SRC} onClose={vi.fn()} annotationEdit={{ onSave: vi.fn() }} />);
    loadImage(lightboxImage());
    openAnnotate();
    drawStroke({ x: 10, y: 10 }, { x: 190, y: 90 });
    drawStroke({ x: 190, y: 10 }, { x: 10, y: 90 });

    const layers = Array.from(document.body.querySelectorAll('[data-annotation-layer]')).map(
      (el) => el.getAttribute('data-annotation-layer'),
    );
    expect(layers).toEqual(['outline', 'stroke']);
    expect(committedPaths('outline')).toHaveLength(2);
    expect(committedPaths('stroke')).toHaveLength(2);
    const outlineWidth = Number(
      document.body.querySelector('[data-annotation-layer="outline"]')?.getAttribute('stroke-width'),
    );
    const strokeWidth = Number(
      document.body.querySelector('[data-annotation-layer="stroke"]')?.getAttribute('stroke-width'),
    );
    expect(outlineWidth).toBe(Math.round(strokeWidth * 1.8));
  });

  it('undoes and redoes via toolbar and shortcuts; a new stroke clears redo', () => {
    render(<ImageLightbox src={SRC} onClose={vi.fn()} annotationEdit={{ onSave: vi.fn() }} />);
    loadImage(lightboxImage());
    openAnnotate();
    drawStroke({ x: 10, y: 10 }, { x: 50, y: 50 });
    drawStroke({ x: 60, y: 10 }, { x: 90, y: 50 });
    expect(committedPaths('stroke')).toHaveLength(2);

    fireEvent.click(screen.getByRole('button', { name: label('chat.media.annotateUndo') }));
    expect(committedPaths('stroke')).toHaveLength(1);
    pressKey({ key: 'z', ctrlKey: true });
    expect(committedPaths('stroke')).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: label('chat.media.annotateRedo') }));
    expect(committedPaths('stroke')).toHaveLength(1);
    pressKey({ key: 'Z', ctrlKey: true, shiftKey: true });
    expect(committedPaths('stroke')).toHaveLength(2);

    pressKey({ key: 'z', metaKey: true });
    expect(committedPaths('stroke')).toHaveLength(1);
    drawStroke({ x: 100, y: 10 }, { x: 150, y: 50 });
    expect(committedPaths('stroke')).toHaveLength(2);
    pressKey({ key: 'y', ctrlKey: true });
    expect(committedPaths('stroke')).toHaveLength(2);
  });

  it('pointercancel drops a tiny interrupted stroke but keeps a real one', () => {
    render(<ImageLightbox src={SRC} onClose={vi.fn()} annotationEdit={{ onSave: vi.fn() }} />);
    loadImage(lightboxImage());
    openAnnotate();
    const el = surface();
    // 起笔后几乎没动就被系统接管:视为误触,不留红点。
    fireEvent.pointerDown(el, { pointerId: 7, button: 0, clientX: 20, clientY: 20 });
    fireEvent.pointerMove(el, { pointerId: 7, clientX: 24, clientY: 22 });
    fireEvent.pointerCancel(el, { pointerId: 7, clientX: 24, clientY: 22 });
    expect(committedPaths('stroke')).toHaveLength(0);
    // 已经画了一段的笔迹被打断:照常保留。
    fireEvent.pointerDown(el, { pointerId: 8, button: 0, clientX: 20, clientY: 20 });
    fireEvent.pointerMove(el, { pointerId: 8, clientX: 120, clientY: 60 });
    fireEvent.pointerCancel(el, { pointerId: 8, clientX: 120, clientY: 60 });
    expect(committedPaths('stroke')).toHaveLength(1);
  });

  it('greys out undo / redo when there is nothing to undo or redo', () => {
    render(<ImageLightbox src={SRC} onClose={vi.fn()} annotationEdit={{ onSave: vi.fn() }} />);
    loadImage(lightboxImage());
    openAnnotate();
    const undo = () => screen.getByRole('button', { name: label('chat.media.annotateUndo') });
    const redo = () => screen.getByRole('button', { name: label('chat.media.annotateRedo') });
    expect(undo().getAttribute('aria-disabled')).toBe('true');
    expect(redo().getAttribute('aria-disabled')).toBe('true');

    drawStroke({ x: 10, y: 10 }, { x: 50, y: 50 });
    expect(undo().getAttribute('aria-disabled')).toBeNull();
    expect(redo().getAttribute('aria-disabled')).toBe('true');

    pressKey({ key: 'z', ctrlKey: true });
    expect(undo().getAttribute('aria-disabled')).toBe('true');
    expect(redo().getAttribute('aria-disabled')).toBeNull();
    // 不可用时点击无效。
    fireEvent.click(undo());
    expect(committedPaths('stroke')).toHaveLength(0);

    fireEvent.click(redo());
    expect(committedPaths('stroke')).toHaveLength(1);
    expect(redo().getAttribute('aria-disabled')).toBe('true');

    // 撤销后画新笔迹,重做失效。
    pressKey({ key: 'z', ctrlKey: true });
    drawStroke({ x: 60, y: 10 }, { x: 90, y: 50 });
    expect(redo().getAttribute('aria-disabled')).toBe('true');
  });

  it('Esc without changes exits annotate mode immediately (no confirm)', () => {
    const baseline: Stroke[] = [{ points: [{ x: 0.5, y: 0.5 }] }];
    render(
      <ConfirmDialogProvider>
        <ImageLightbox
          src={SRC}
          onClose={vi.fn()}
          annotationEdit={{ initialStrokes: baseline, onSave: vi.fn() }}
        />
      </ConfirmDialogProvider>,
    );
    loadImage(lightboxImage());
    openAnnotate();
    // 撤销再重做回到基线:仍视为未改动。
    pressKey({ key: 'z', ctrlKey: true });
    pressKey({ key: 'z', ctrlKey: true, shiftKey: true });

    pressKey({ key: 'Escape' });

    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByRole('button', { name: label('chat.media.annotate') })).toBeTruthy();
    expect(committedPaths('stroke')).toHaveLength(1);
  });

  it('Esc with changes asks first; the Esc that closes the dialog does not discard', async () => {
    render(
      <ConfirmDialogProvider>
        <ImageLightbox src={SRC} onClose={vi.fn()} annotationEdit={{ onSave: vi.fn() }} />
      </ConfirmDialogProvider>,
    );
    loadImage(lightboxImage());
    openAnnotate();
    drawStroke({ x: 10, y: 10 }, { x: 50, y: 50 });

    await act(async () => {
      pressKey({ key: 'Escape' });
    });
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toBeTruthy();
    expect(committedPaths('stroke')).toHaveLength(1);

    // 关闭确认框的 Esc:取消放弃,笔迹与标注模式都保留。
    await act(async () => {
      fireEvent.keyDown(dialog, { key: 'Escape' });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(committedPaths('stroke')).toHaveLength(1);
    expect(
      screen.getByRole('button', { name: label('chat.media.annotateUndo') }),
    ).toBeTruthy();

    // 等确认框退场后再次放弃并确认:恢复到基线(空)并退出标注模式。
    await act(async () => {
      // real-wait: verify the production confirmation-exit animation has completed.
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: label('chat.media.annotateDiscard') }));
    });
    const confirmButton = await screen.findByRole('button', {
      name: label('chat.media.annotateDiscardConfirmAction'),
    });
    await act(async () => {
      fireEvent.click(confirmButton);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(committedPaths('stroke')).toHaveLength(0);
    expect(screen.getByRole('button', { name: label('chat.media.annotate') })).toBeTruthy();
  });

  it('autoAnnotate: Esc without changes closes the lightbox as before', () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    render(
      <ConfirmDialogProvider>
        <ImageLightbox src={SRC} onClose={onClose} sessionId="s1" autoAnnotate />
      </ConfirmDialogProvider>,
    );
    loadImage(lightboxImage());
    // 越过 Esc 的"菜单刚关闭"吞键窗口(假时钟下 performance.now 从 0 起步)。
    act(() => {
      vi.advanceTimersByTime(200);
    });
    pressKey({ key: 'Escape' });
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('does not draw while panning with Space held or the middle button', () => {
    render(<ImageLightbox src={SRC} onClose={vi.fn()} annotationEdit={{ onSave: vi.fn() }} />);
    loadImage(lightboxImage());
    openAnnotate();
    expect(surface().style.cursor).toBe('crosshair');

    drawStroke({ x: 10, y: 10 }, { x: 50, y: 50 }, 1, 1);
    expect(committedPaths('stroke')).toHaveLength(0);

    // 放大后按住 Space:光标变为抓手,拖动不落笔。
    pressKey({ key: '+' });
    fireEvent.keyDown(document.activeElement ?? document.body, { key: ' ', code: 'Space' });
    expect(surface().style.cursor).toBe('grab');
    drawStroke({ x: 10, y: 10 }, { x: 50, y: 50 });
    expect(committedPaths('stroke')).toHaveLength(0);
    fireEvent.keyUp(document.activeElement ?? document.body, { key: ' ', code: 'Space' });
    expect(surface().style.cursor).toBe('crosshair');

    drawStroke({ x: 10, y: 10 }, { x: 50, y: 50 });
    expect(committedPaths('stroke')).toHaveLength(1);
  });

  it('falls back to the burned image when the unburned source is missing', () => {
    const onClose = vi.fn();
    render(
      <ImageLightbox
        src={SRC}
        onClose={onClose}
        initialStrokes={[{ points: [{ x: 0.2, y: 0.2 }, { x: 0.4, y: 0.4 }] }]}
        annotationFallbackSrc="cindy-media://blobs/burned.png"
      />,
    );
    expect(lightboxImage().getAttribute('src')).toBe(SRC);

    fireEvent.error(lightboxImage());

    expect(lightboxImage().getAttribute('src')).toBe('cindy-media://blobs/burned.png');
    loadImage(lightboxImage());
    expect(committedPaths('stroke')).toHaveLength(0);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('keeps the close and retry controls available when the original image is missing', () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    render(
      <ImageLightbox
        src={SRC}
        onClose={onClose}
        initialStrokes={[{ points: [{ x: 0.2, y: 0.2 }] }]}
      />,
    );
    fireEvent.error(lightboxImage());
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: label('attachmentPreview.retry') })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: label('chat.lightbox.close') }));
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('writes committed annotation edits to the owning attachment draft', () => {
    const onDraftChange = vi.fn();
    render(
      <ImageLightbox
        src={SRC}
        onClose={vi.fn()}
        annotationEdit={{ onSave: vi.fn(), onDraftChange }}
      />,
    );
    loadImage(lightboxImage());
    openAnnotate();
    drawStroke({ x: 20, y: 20 }, { x: 100, y: 80 });
    expect(onDraftChange).toHaveBeenLastCalledWith({
      strokes: [{ points: [{ x: 0.1, y: 0.2 }, { x: 0.5, y: 0.8 }] }],
    });
    fireEvent.click(screen.getByRole('button', { name: label('chat.media.annotateUndo') }));
    expect(onDraftChange).toHaveBeenLastCalledWith({ strokes: [] });
  });

  it('keeps the leave lock until annotation save settles', async () => {
    let resolveSave!: () => void;
    const save = new Promise<void>((resolve) => {
      resolveSave = resolve;
    });
    const onSave = vi.fn(() => save);
    render(
      <ConfirmDialogProvider>
        <ImageLightbox src={SRC} onClose={vi.fn()} annotationEdit={{ onSave }} />
      </ConfirmDialogProvider>,
    );
    loadImage(lightboxImage());
    openAnnotate();
    drawStroke({ x: 10, y: 10 }, { x: 50, y: 50 });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: label('chat.lightbox.close') }));
    });
    const dialog = await screen.findByRole('alertdialog');
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: label('chat.media.annotateSave') }));
    });
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: label('chat.lightbox.close') }));
      // The broken early-unlock path needs the confirmation exit animation to finish.
      // real-wait: confirmation exit animation must finish before another leave.
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
    const secondDialog = screen.queryByRole('alertdialog');
    if (secondDialog) {
      await act(async () => {
        fireEvent.click(
          within(secondDialog).getByRole('button', { name: label('chat.media.annotateSave') }),
        );
      });
    }
    expect(onSave).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveSave();
      await save;
    });
  });

  it('leaves portaled preview menu keys to the menu', () => {
    render(<ImageLightbox src={SRC} onClose={vi.fn()} annotationEdit={{ onSave: vi.fn() }} />);
    loadImage(lightboxImage());
    openAnnotate();
    drawStroke({ x: 20, y: 20 }, { x: 120, y: 80 });

    // Minimal stand-in for a Radix menu portaled outside the preview panel.
    const menu = document.createElement('div');
    menu.setAttribute('role', 'menu');
    document.body.append(menu);
    for (const key of ['ArrowDown', 'Enter', '+']) {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      menu.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    }
  });

  it('restores the baseline annotation draft on close-discard', async () => {
    const baseline: Stroke[] = [{ points: [{ x: 0.5, y: 0.5 }] }];
    const onDraftChange = vi.fn();
    render(
      <ConfirmDialogProvider>
        <ImageLightbox
          src={SRC}
          onClose={vi.fn()}
          annotationEdit={{ initialStrokes: baseline, onDraftChange, onSave: vi.fn() }}
        />
      </ConfirmDialogProvider>,
    );
    loadImage(lightboxImage());
    openAnnotate();
    pressKey({ key: 'z', ctrlKey: true });
    expect(onDraftChange).toHaveBeenLastCalledWith({ strokes: [] });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: label('chat.lightbox.close') }));
    });
    const dialog = await screen.findByRole('alertdialog');
    await act(async () => {
      fireEvent.click(
        within(dialog).getByRole('button', {
          name: label('chat.media.annotateDiscardConfirmAction'),
        }),
      );
    });
    await waitFor(() =>
      expect(onDraftChange).toHaveBeenLastCalledWith({
        strokes: [{ points: [{ x: 0.5, y: 0.5 }] }],
      }),
    );
  });

  it('restores the full displayed source snapshot after a cancelled leave', async () => {
    const onSourceChangeCancelled = vi.fn();
    function Host() {
      const [source, setSource] = useState<{ src: string; sessionId?: string }>({
        src: SRC,
        sessionId: 'task-A',
      });
      return (
        <ConfirmDialogProvider>
          <button type="button" onClick={() => setSource({ src: NEXT_SRC, sessionId: 'task-B' })}>
            open next
          </button>
          <ImageLightbox
            src={source.src}
            sessionId={source.sessionId}
            onClose={vi.fn()}
            annotationEdit={{ onSave: vi.fn(), onDraftChange: vi.fn() }}
            onSourceChangeCancelled={(displayed) => {
              onSourceChangeCancelled(displayed);
              setSource({ src: displayed.src, sessionId: displayed.sessionId });
            }}
          />
        </ConfirmDialogProvider>
      );
    }
    render(<Host />);
    loadImage(lightboxImage());
    openAnnotate();
    drawStroke({ x: 10, y: 10 }, { x: 50, y: 50 });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'open next' }));
    });
    const dialog = await screen.findByRole('alertdialog');
    await act(async () => {
      fireEvent.click(
        within(dialog).getByRole('button', {
          name: label('chat.media.annotateDiscardConfirmCancel'),
        }),
      );
    });
    await waitFor(() =>
      expect(onSourceChangeCancelled).toHaveBeenCalledWith(
        expect.objectContaining({ src: SRC, sessionId: 'task-A' }),
      ),
    );
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'open next' }));
    });
    expect(await screen.findByRole('alertdialog')).toBeTruthy();
  });

  it('keeps the newest source request while a save is busy', async () => {
    let resolveSave: (() => void) | undefined;
    const onSave = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSave = resolve;
        }),
    );
    const onSourceChangeCancelled = vi.fn();
    function Host() {
      const [source, setSource] = useState<{ src: string; sessionId?: string }>({
        src: SRC,
        sessionId: 'task-A',
      });
      return (
        <ConfirmDialogProvider>
          <button type="button" onClick={() => setSource({ src: NEXT_SRC, sessionId: 'task-A' })}>
            open next
          </button>
          <button type="button" onClick={() => setSource({ src: THIRD_SRC, sessionId: 'task-A' })}>
            open third
          </button>
          <ImageLightbox
            src={source.src}
            sessionId={source.sessionId}
            onClose={vi.fn()}
            annotationEdit={{ onSave, onDraftChange: vi.fn() }}
            onSourceChangeCancelled={(displayed) => {
              onSourceChangeCancelled(displayed);
              setSource({ src: displayed.src, sessionId: displayed.sessionId });
            }}
          />
        </ConfirmDialogProvider>
      );
    }
    render(<Host />);
    loadImage(lightboxImage());
    openAnnotate();
    drawStroke({ x: 10, y: 10 }, { x: 50, y: 50 });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'open next' }));
    });
    const dialog = await screen.findByRole('alertdialog');
    await act(async () => {
      fireEvent.click(
        within(dialog).getByRole('button', { name: label('chat.media.annotateSave') }),
      );
    });
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'open third' }));
    });
    expect(onSourceChangeCancelled).not.toHaveBeenCalled();

    await act(async () => {
      resolveSave?.();
    });
    await waitFor(() => expect(lightboxImage().getAttribute('src')).toBe(THIRD_SRC));
    expect(onSourceChangeCancelled).not.toHaveBeenCalled();
  });

  it('does not treat draft write-back as a source retarget', async () => {
    function Host() {
      const [strokes, setStrokes] = useState<Stroke[]>([]);
      return (
        <ConfirmDialogProvider>
          <ImageLightbox
            src={SRC}
            onClose={vi.fn()}
            annotationEdit={{
              initialStrokes: strokes,
              onDraftChange: ({ strokes: next }) => setStrokes(next),
              onSave: vi.fn(),
            }}
          />
        </ConfirmDialogProvider>
      );
    }
    render(<Host />);
    loadImage(lightboxImage());
    openAnnotate();

    drawStroke({ x: 10, y: 10 }, { x: 50, y: 50 });
    await waitFor(() => expect(committedPaths('stroke')).toHaveLength(1));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(
      screen.getByRole('button', { name: label('chat.media.annotateUndo') }),
    ).toBeTruthy();

    pressKey({ key: 'z', ctrlKey: true });
    await waitFor(() => expect(committedPaths('stroke')).toHaveLength(0));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(
      screen.getByRole('button', { name: label('chat.media.annotateUndo') }),
    ).toBeTruthy();
  });

  it('returns to a collection image with the latest saved draft', async () => {
    function Host() {
      const [strokesA, setStrokesA] = useState<Stroke[]>([]);
      const [strokesB, setStrokesB] = useState<Stroke[]>([]);
      const editA = {
        initialStrokes: strokesA,
        onDraftChange: ({ strokes }: { strokes: Stroke[] }) => setStrokesA(strokes),
        onSave: ({ strokes }: { strokes: Stroke[] }) => setStrokesA(strokes),
      };
      const editB = {
        initialStrokes: strokesB,
        onDraftChange: ({ strokes }: { strokes: Stroke[] }) => setStrokesB(strokes),
        onSave: ({ strokes }: { strokes: Stroke[] }) => setStrokesB(strokes),
      };
      const items: AttachmentCollectionItem[] = [
        {
          id: 'a',
          name: 'a.png',
          source: SRC,
          kind: 'image',
          media: true,
          image: { annotationEdit: editA },
        },
        {
          id: 'b',
          name: 'b.png',
          source: NEXT_SRC,
          kind: 'image',
          media: true,
          image: { annotationEdit: editB },
        },
      ];
      return (
        <ConfirmDialogProvider>
          <AttachmentCollectionContext.Provider value={items}>
            <ImageLightbox src={SRC} onClose={vi.fn()} annotationEdit={editA} />
          </AttachmentCollectionContext.Provider>
        </ConfirmDialogProvider>
      );
    }
    render(<Host />);
    loadImage(lightboxImage());
    openAnnotate();
    drawStroke({ x: 10, y: 10 }, { x: 50, y: 50 });
    await waitFor(() => expect(committedPaths('stroke')).toHaveLength(1));

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: label('attachmentPreview.next') }));
    });
    const saveDialog = await screen.findByRole('alertdialog');
    await act(async () => {
      fireEvent.click(
        within(saveDialog).getByRole('button', { name: label('chat.media.annotateSave') }),
      );
    });
    await waitFor(() => expect(lightboxImage().getAttribute('src')).toBe(NEXT_SRC));
    loadImage(lightboxImage());

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: label('attachmentPreview.previous') }));
    });
    await waitFor(() => expect(lightboxImage().getAttribute('src')).toBe(SRC));
    loadImage(lightboxImage());
    expect(committedPaths('stroke')).toHaveLength(1);
  });

  it('routes a host source request through the active collection item guard', async () => {
    function Host() {
      const [hostSrc, setHostSrc] = useState(SRC);
      const [strokesA, setStrokesA] = useState<Stroke[]>([]);
      const [strokesB, setStrokesB] = useState<Stroke[]>([]);
      const editA = {
        initialStrokes: strokesA,
        onDraftChange: ({ strokes }: { strokes: Stroke[] }) => setStrokesA(strokes),
        onSave: ({ strokes }: { strokes: Stroke[] }) => setStrokesA(strokes),
      };
      const editB = {
        initialStrokes: strokesB,
        onDraftChange: ({ strokes }: { strokes: Stroke[] }) => setStrokesB(strokes),
        onSave: ({ strokes }: { strokes: Stroke[] }) => setStrokesB(strokes),
      };
      const items: AttachmentCollectionItem[] = [
        {
          id: 'a',
          name: 'a.png',
          source: SRC,
          kind: 'image',
          media: true,
          image: { annotationEdit: editA },
        },
        {
          id: 'b',
          name: 'b.png',
          source: NEXT_SRC,
          kind: 'image',
          media: true,
          image: { annotationEdit: editB },
        },
      ];
      return (
        <ConfirmDialogProvider>
          <AttachmentCollectionContext.Provider value={items}>
            <button type="button" onClick={() => setHostSrc(THIRD_SRC)}>
              open third
            </button>
            <ImageLightbox
              src={hostSrc}
              onClose={vi.fn()}
              annotationEdit={editA}
              onSourceChangeCancelled={(displayed) => setHostSrc(displayed.src)}
            />
          </AttachmentCollectionContext.Provider>
        </ConfirmDialogProvider>
      );
    }
    render(<Host />);
    loadImage(lightboxImage());
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: label('attachmentPreview.next') }));
    });
    await waitFor(() => expect(lightboxImage().getAttribute('src')).toBe(NEXT_SRC));
    loadImage(lightboxImage());
    openAnnotate();
    drawStroke({ x: 10, y: 10 }, { x: 50, y: 50 });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'open third' }));
    });
    const guardDialog = await screen.findByRole('alertdialog');
    await act(async () => {
      fireEvent.click(
        within(guardDialog).getByRole('button', {
          name: label('chat.media.annotateDiscardConfirmCancel'),
        }),
      );
    });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(lightboxImage().getAttribute('src')).toBe(NEXT_SRC);
  });

  // 测试价值
  // - 生产入口与可观察结果：外部文件宿主的 leaveGuardRef 在集合 A→B 翻页后仍指向 B 的
  //   当前守卫；带未保存笔迹调用它会弹出 B 的离开确认，而不是被初始页 cleanup 清空。
  // - Bug／规则依据：#11952 round 57 review PRRT_kwDOTgdRUs7AF0_O。
  // - 现有覆盖缺口：上一轮只验证宿主换源走当前集合守卫，未验证外部跨类型替换使用的 ref。
  // - 最小失败输入：附件集合 A/B -> 翻到 B 并画一笔 -> 调用外部 leaveGuardRef。
  // - tier：unit；复用现有 jsdom 文件，单独运行低于 5s。
  it('publishes the active collection leave guard to the external host', async () => {
    const leaveGuardRef: { current: PreviewLeaveGuard | null } = { current: null };
    const items: AttachmentCollectionItem[] = [
      {
        id: 'a', name: 'a.png', source: SRC, kind: 'image', media: true,
        image: { annotationEdit: { onSave: vi.fn(), onDraftChange: vi.fn() } },
      },
      {
        id: 'b', name: 'b.png', source: NEXT_SRC, kind: 'image', media: true,
        image: { annotationEdit: { onSave: vi.fn(), onDraftChange: vi.fn() } },
      },
    ];
    render(
      <ConfirmDialogProvider>
        <AttachmentCollectionContext.Provider value={items}>
          <ImageLightbox
            src={SRC}
            onClose={vi.fn()}
            leaveGuardRef={leaveGuardRef}
            annotationEdit={{ onSave: vi.fn(), onDraftChange: vi.fn() }}
          />
        </AttachmentCollectionContext.Provider>
      </ConfirmDialogProvider>,
    );
    loadImage(lightboxImage());
    expect(leaveGuardRef.current).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: label('attachmentPreview.next') }));
    });
    await waitFor(() => expect(lightboxImage().getAttribute('src')).toBe(NEXT_SRC));
    loadImage(lightboxImage());
    expect(leaveGuardRef.current).toBeTruthy();

    openAnnotate();
    drawStroke({ x: 10, y: 10 }, { x: 50, y: 50 });
    const leave = vi.fn();
    let guardPromise: Promise<unknown> | undefined;
    act(() => {
      guardPromise = leaveGuardRef.current?.(leave);
    });
    const dialog = await screen.findByRole('alertdialog');
    await act(async () => {
      fireEvent.click(
        within(dialog).getByRole('button', {
          name: label('chat.media.annotateDiscardConfirmCancel'),
        }),
      );
      await guardPromise;
    });
    expect(leave).not.toHaveBeenCalled();
    expect(lightboxImage().getAttribute('src')).toBe(NEXT_SRC);
  });

  // 测试价值
  // - 生产入口与可观察结果：ImageLightbox 的宿主换图 effect；异步保存期间返回 A
  //   或再切到 C 后，显示的图片与宿主 src 都等于最新请求。
  // - Bug／规则依据：#11952 round 11 review PRRT_kwDOTgdRUs66qFSo；
  //   docs/dev-rules/engineering-conventions.md §3.2。
  // - 现有覆盖缺口：既有用例只覆盖 B->C 保存成功，未覆盖返回当前图与旧守卫取消。
  // - 最小失败输入：A 有未保存笔迹 -> 请求 B 并保存 -> 保存未完成时请求 A/C；
  //   修复前分别显示 B 或把宿主重置到 A。
  // - tier：unit；复用现有 jsdom 文件，定向套件实测约 2.5s。
  it('settles a save back to the latest host source when the request returns to the displayed image', async () => {
    let resolveSave: (() => void) | undefined;
    const onSave = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSave = resolve;
        }),
    );
    const onSourceChangeCancelled = vi.fn();
    function Host() {
      const [source, setSource] = useState(SRC);
      return (
        <ConfirmDialogProvider>
          <button type="button" onClick={() => setSource(NEXT_SRC)}>
            open next
          </button>
          <button type="button" onClick={() => setSource(SRC)}>
            return first
          </button>
          <ImageLightbox
            src={source}
            onClose={vi.fn()}
            annotationEdit={{ onSave, onDraftChange: vi.fn() }}
            onSourceChangeCancelled={(displayed) => {
              onSourceChangeCancelled(displayed);
              setSource(displayed.src);
            }}
          />
        </ConfirmDialogProvider>
      );
    }
    render(<Host />);
    loadImage(lightboxImage());
    openAnnotate();
    drawStroke({ x: 10, y: 10 }, { x: 50, y: 50 });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'open next' }));
    });
    const dialog = await screen.findByRole('alertdialog');
    await act(async () => {
      fireEvent.click(
        within(dialog).getByRole('button', { name: label('chat.media.annotateSave') }),
      );
    });
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'return first' }));
    });
    await act(async () => {
      resolveSave?.();
    });
    await waitFor(() => expect(lightboxImage().getAttribute('src')).toBe(SRC));
    expect(onSourceChangeCancelled).not.toHaveBeenCalled();
  });

  it('keeps the newest source request after a stale leave guard is cancelled', async () => {
    const onSourceChangeCancelled = vi.fn();
    function Host() {
      const [source, setSource] = useState(SRC);
      return (
        <ConfirmDialogProvider>
          <button type="button" onClick={() => setSource(NEXT_SRC)}>
            open next
          </button>
          <button type="button" onClick={() => setSource(THIRD_SRC)}>
            open third
          </button>
          <ImageLightbox
            src={source}
            onClose={vi.fn()}
            annotationEdit={{ onSave: vi.fn(), onDraftChange: vi.fn() }}
            onSourceChangeCancelled={(displayed) => {
              onSourceChangeCancelled(displayed);
              setSource(displayed.src);
            }}
          />
        </ConfirmDialogProvider>
      );
    }
    render(<Host />);
    loadImage(lightboxImage());
    openAnnotate();
    drawStroke({ x: 10, y: 10 }, { x: 50, y: 50 });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'open next' }));
    });
    const firstDialog = await screen.findByRole('alertdialog');
    await act(async () => {
      fireEvent.click(screen.getByText('open third'));
    });
    await act(async () => {
      fireEvent.click(
        within(firstDialog).getByRole('button', {
          name: label('chat.media.annotateDiscardConfirmCancel'),
        }),
      );
    });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeNull());
    const latestDialog = await screen.findByRole('alertdialog');
    await act(async () => {
      fireEvent.click(
        within(latestDialog).getByRole('button', {
          name: label('chat.media.annotateDiscardConfirmAction'),
        }),
      );
    });
    await waitFor(() => expect(lightboxImage().getAttribute('src')).toBe(THIRD_SRC));
    expect(onSourceChangeCancelled).not.toHaveBeenCalled();
  });

  // 测试价值
  // - 生产入口与可观察结果：ImageLightbox 拒绝换图后，宿主用完整显示快照恢复请求；
  //   不会再因残留的 galleryId 触发第二次保存／放弃确认。
  // - Bug／规则依据：#11952 round 12 review PRRT_kwDOTgdRUs66qqGK；
  //   docs/dev-rules/engineering-conventions.md §3.2。
  // - 现有覆盖缺口：既有取消用例只断言 src/sessionId，没有把 galleryId 纳入源身份。
  // - 最小失败输入：A(gallery-A) 有未保存笔迹 -> 请求 B(gallery-B) -> 取消；
  //   修复前宿主保留 gallery-B，换图守卫再次弹出。
  // - tier：unit；复用现有 jsdom 文件，定向套件实测约 2.5s。
  it('restores the full displayed source identity when a plugin image retarget is cancelled', async () => {
    const onSourceChangeCancelled = vi.fn();
    function Host() {
      const [source, setSource] = useState(() =>
        imageSourceSnapshotFields({ src: SRC, galleryId: 'gallery-A', sessionId: 'task-A' }),
      );
      return (
        <ConfirmDialogProvider>
          <button
            type="button"
            onClick={() =>
              setSource(
                imageSourceSnapshotFields({
                  src: NEXT_SRC,
                  galleryId: 'gallery-B',
                  sessionId: 'task-A',
                }),
              )
            }
          >
            open next
          </button>
          <ImageLightbox
            {...source}
            onClose={vi.fn()}
            annotationEdit={{ onSave: vi.fn(), onDraftChange: vi.fn() }}
            onSourceChangeCancelled={(displayed) => {
              onSourceChangeCancelled(displayed);
              setSource(imageSourceSnapshotFields(displayed));
            }}
          />
        </ConfirmDialogProvider>
      );
    }
    render(<Host />);
    loadImage(lightboxImage());
    openAnnotate();
    drawStroke({ x: 10, y: 10 }, { x: 50, y: 50 });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'open next' }));
    });
    const dialog = await screen.findByRole('alertdialog');
    await act(async () => {
      fireEvent.click(
        within(dialog).getByRole('button', {
          name: label('chat.media.annotateDiscardConfirmCancel'),
        }),
      );
    });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(onSourceChangeCancelled).toHaveBeenCalledWith(
      expect.objectContaining({ src: SRC, galleryId: 'gallery-A', sessionId: 'task-A' }),
    );
  });

  // 测试价值
  // - 生产入口与可观察结果：ImageLightbox 的附件集合宿主；删除无关附件后集合仍挂载，
  //   当前笔迹不消失；同一 URL 的两个附件按 ID 使用各自的标注回调。
  // - Bug／规则依据：#11952 round 13 review PRRT_kwDOTgdRUs66rONM、
  //   PRRT_kwDOTgdRUs66rONO；docs/dev-rules/engineering-conventions.md §3.2。
  // - 现有覆盖缺口：既有用例没有覆盖集合长度变化后的重挂载，也没有覆盖相同 URL 不同 ID。
  // - 最小失败输入：A+B 集合画一笔后删除 B；或 A/B 同 URL 点击 B 并画一笔；
  //   修复前分别丢失笔迹、写到 A 的回调。
  // - tier：unit；复用现有 jsdom 文件，定向套件实测约 2.5s。
  it('keeps an open collection and its draft when an unrelated attachment is removed', () => {
    const onDraftChange = vi.fn();
    const onSave = vi.fn();
    const editA = { initialStrokes: [], onDraftChange, onSave };
    function Host() {
      const [items, setItems] = useState<AttachmentCollectionItem[]>([
        { id: 'a', name: 'a.png', source: SRC, kind: 'image', media: true, image: { annotationEdit: editA } },
        { id: 'b', name: 'b.txt', source: '/b.txt', kind: 'text' },
      ]);
      return (
        <ConfirmDialogProvider>
          <button type="button" onClick={() => setItems((current) => current.slice(0, 1))}>
            remove b
          </button>
          <AttachmentCollectionContext.Provider value={items}>
            <ImageLightbox src={SRC} initialItemId="a" onClose={vi.fn()} />
          </AttachmentCollectionContext.Provider>
        </ConfirmDialogProvider>
      );
    }
    render(<Host />);
    loadImage(lightboxImage());
    openAnnotate();
    drawStroke({ x: 10, y: 10 }, { x: 50, y: 50 });
    expect(committedPaths('stroke')).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'remove b' }));
    expect(screen.getByRole('button', { name: label('attachmentPreview.next') })).toBeTruthy();
    expect(committedPaths('stroke')).toHaveLength(1);
    expect(onSave).not.toHaveBeenCalled();
  });


  // 测试价值
  // - 生产入口与可观察结果：ImageLightbox 集合项 B 从实时附件托盘移除后，
  //   B 的旧标注 writer 被撤销；继续标注/保存不会静默关闭或调用过期回调。
  // - Bug／规则依据：#11952 round 54 review PRRT_kwDOTgdRUs7ADjYY。
  // - 现有覆盖缺口：上一轮只验证删除无关附件仍保留集合，没有删除当前显示的 B。
  // - 最小失败输入：A/B 图片集合打开 A -> 翻到 B -> 从托盘移除 B；修复前 B 仍可保存。
  // - tier：unit；复用现有 jsdom 文件，单独运行低于 10s。
  it('revokes the annotation writer when the displayed collection item is removed', async () => {
    const onSaveA = vi.fn();
    const onSaveB = vi.fn();
    const onClose = vi.fn();
    const editA = { initialStrokes: [], onSave: onSaveA, onDraftChange: vi.fn() };
    const editB = { initialStrokes: [], onSave: onSaveB, onDraftChange: vi.fn() };
    function Host() {
      const [items, setItems] = useState<AttachmentCollectionItem[]>([
        { id: 'a', name: 'a.png', source: SRC, kind: 'image', media: true, image: { annotationEdit: editA } },
        { id: 'b', name: 'b.png', source: NEXT_SRC, kind: 'image', media: true, image: { annotationEdit: editB } },
      ]);
      return (
        <ConfirmDialogProvider>
          <button
            type="button"
            onClick={() => setItems((current) => current.filter((item) => item.id !== 'b'))}
          >
            remove b
          </button>
          <AttachmentCollectionContext.Provider value={items}>
            <ImageLightbox src={SRC} initialItemId="a" onClose={onClose} />
          </AttachmentCollectionContext.Provider>
        </ConfirmDialogProvider>
      );
    }
    render(<Host />);
    loadImage(lightboxImage());
    fireEvent.click(screen.getByRole('button', { name: label('attachmentPreview.next') }));
    await waitFor(() => expect(lightboxImage().getAttribute('src')).toBe(NEXT_SRC));
    loadImage(lightboxImage());
    openAnnotate();
    fireEvent.click(screen.getByRole('button', { name: 'remove b' }));
    expect(screen.queryByRole('button', { name: label('chat.media.annotateSave') })).toBeNull();
    expect(onSaveB).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  // 测试价值
  // - 生产入口与可观察结果：宿主换源被接受且集合追加新图后，浮窗重新选择包含新源的
  //   集合快照；计数与上一项导航都在新集合内，而不是显示新源却沿用旧的 1/2。
  // - Bug／规则依据：#11952 round 32 review PRRT_kwDOTgdRUs69-XwD；
  //   docs/design-rules/attachment-preview.md「宿主把浮窗改指到新图时先走确认」。
  // - 现有覆盖缺口：既有集合测试只覆盖删除无关附件和固定集合换源，未覆盖集合增长后
  //   接受新源时重新选择快照。
  // - 最小失败输入：A/B 集合打开 A -> 追加 C 并请求 C；修复前计数仍为 1/2，上一项不可用。
  // - tier：unit；复用现有 jsdom 文件，单独运行 7.27s 墙钟。
  it('reselects the collection snapshot after an accepted appended source', async () => {
    function Host() {
      const [source, setSource] = useState(SRC);
      const [items, setItems] = useState<AttachmentCollectionItem[]>([
        { id: 'a', name: 'a.png', source: SRC, kind: 'image', media: true },
        { id: 'b', name: 'b.png', source: NEXT_SRC, kind: 'image', media: true },
      ]);
      const openC = () => {
        setItems((current) => [
          ...current,
          { id: 'c', name: 'c.png', source: THIRD_SRC, kind: 'image', media: true },
        ]);
        setSource(THIRD_SRC);
      };
      return (
        <ConfirmDialogProvider>
          <AttachmentCollectionContext.Provider value={items}>
            <button type="button" onClick={openC}>
              open C
            </button>
            <ImageLightbox
              src={source}
              onClose={vi.fn()}
              onSourceChangeCancelled={(displayed) => setSource(displayed.src)}
            />
          </AttachmentCollectionContext.Provider>
        </ConfirmDialogProvider>
      );
    }
    render(<Host />);
    loadImage(lightboxImage());
    expect(screen.getByRole('button', { name: '1 / 2' })).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'open C' }));
    });
    await waitFor(() => expect(lightboxImage().getAttribute('src')).toBe(THIRD_SRC));
    expect(screen.getByRole('button', { name: '3 / 3' })).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: label('attachmentPreview.previous') }));
    });
    await waitFor(() => expect(lightboxImage().getAttribute('src')).toBe(NEXT_SRC));
  });

  it('uses the clicked attachment ID for initial metadata when URLs repeat', () => {
    const editA = { initialStrokes: [], onDraftChange: vi.fn(), onSave: vi.fn() };
    const editB = { initialStrokes: [], onDraftChange: vi.fn(), onSave: vi.fn() };
    const items: AttachmentCollectionItem[] = [
      { id: 'a', name: 'a.png', source: SRC, kind: 'image', media: true, image: { annotationEdit: editA } },
      { id: 'b', name: 'b.png', source: SRC, kind: 'image', media: true, image: { annotationEdit: editB } },
    ];
    render(
      <ConfirmDialogProvider>
        <AttachmentCollectionContext.Provider value={items}>
          <ImageLightbox src={SRC} initialItemId="b" onClose={vi.fn()} />
        </AttachmentCollectionContext.Provider>
      </ConfirmDialogProvider>,
    );
    loadImage(lightboxImage());
    openAnnotate();
    drawStroke({ x: 10, y: 10 }, { x: 50, y: 50 });

    expect(editB.onDraftChange).toHaveBeenCalled();
    expect(editA.onDraftChange).not.toHaveBeenCalled();
  });

  // 测试价值
  // - 生产入口与可观察结果：两个挂载的 ImageLightbox 共用父附件草稿；第一个编辑器画一笔后，
  //   第二个编辑器再画一笔仍保留两笔，而不是用旧的本地快照覆盖父草稿。
  // - Bug／规则依据：#11952 round 56 review PRRT_kwDOTgdRUs7AFWjz。
  // - 现有覆盖缺口：上一轮只覆盖单编辑器或集合项隔离，未覆盖同一 attachment ID 的兄弟编辑器。
  // - 最小失败输入：两个同 src 编辑器打开标注 -> editor A 画线 -> editor B 画线；修复前父草稿只剩 B 的一笔。
  // - tier：unit；复用现有 jsdom 文件，单独运行低于 5s。
  it('reconciles sibling editors with the current parent draft before publishing', async () => {
    const onDraftChange = vi.fn();
    function Host() {
      const [strokes, setStrokes] = useState<Stroke[]>([]);
      const annotationEdit = {
        initialStrokes: strokes,
        onDraftChange: ({ strokes: next }: { strokes: Stroke[] }) => {
          onDraftChange({ strokes: next });
          setStrokes(next);
        },
        onSave: vi.fn(),
      };
      return (
        <>
          <ImageLightbox
            src={SRC}
            onClose={vi.fn()}
            initialStrokes={strokes}
            annotationEdit={annotationEdit}
          />
          <ImageLightbox
            src={SRC}
            onClose={vi.fn()}
            initialStrokes={strokes}
            annotationEdit={annotationEdit}
          />
        </>
      );
    }
    render(<Host />);
    const images = Array.from(document.body.querySelectorAll<HTMLImageElement>('img'));
    expect(images).toHaveLength(2);
    images.forEach(loadImage);
    const panels = Array.from(
      document.body.querySelectorAll<HTMLElement>('[data-lightbox-layer]'),
    );
    expect(panels).toHaveLength(2);
    fireEvent.click(within(panels[0]).getByRole('button', { name: label('chat.media.annotate') }));
    fireEvent.click(within(panels[1]).getByRole('button', { name: label('chat.media.annotate') }));

    drawStrokeAt(images[0], { x: 10, y: 10 }, { x: 40, y: 40 });
    await waitFor(() => expect(onDraftChange).toHaveBeenCalledTimes(1));
    drawStrokeAt(images[1], { x: 60, y: 60 }, { x: 90, y: 90 });
    await waitFor(() =>
      expect(onDraftChange.mock.calls.at(-1)?.[0].strokes).toHaveLength(2),
    );
  });

  // 测试价值
  // - 生产入口与可观察结果：两个兄弟编辑器依次画线后，较旧编辑器点保存时先与父草稿
  //   reconcile，再冻结并发布；onSave 收到两笔，而不是旧的本地单笔快照。
  // - Bug／规则依据：#11952 round 58 review PRRT_kwDOTgdRUs7AGRCQ。
  // - 现有覆盖缺口：上一轮只覆盖后续 draw 操作会 reconcile，未覆盖保存/发送入口。
  // - 最小失败输入：editor A 画线 -> editor B 画线 -> editor A 保存；修复前 onSave 只剩 A 的一笔。
  // - tier：unit；复用现有 jsdom 文件，单独运行低于 5s。
  it('reconciles the parent draft before saving a stale editor', async () => {
    const onDraftChange = vi.fn();
    const onSave = vi.fn();
    function Host() {
      const [strokes, setStrokes] = useState<Stroke[]>([]);
      const annotationEdit = {
        initialStrokes: strokes,
        onDraftChange: ({ strokes: next }: { strokes: Stroke[] }) => {
          onDraftChange({ strokes: next });
          setStrokes(next);
        },
        onSave,
      };
      return (
        <>
          <ImageLightbox
            src={SRC}
            onClose={vi.fn()}
            initialStrokes={strokes}
            annotationEdit={annotationEdit}
          />
          <ImageLightbox
            src={SRC}
            onClose={vi.fn()}
            initialStrokes={strokes}
            annotationEdit={annotationEdit}
          />
        </>
      );
    }
    render(<Host />);
    const images = Array.from(document.body.querySelectorAll<HTMLImageElement>('img'));
    expect(images).toHaveLength(2);
    images.forEach(loadImage);
    const panels = Array.from(
      document.body.querySelectorAll<HTMLElement>('[data-lightbox-layer]'),
    );
    expect(panels).toHaveLength(2);
    fireEvent.click(within(panels[0]).getByRole('button', { name: label('chat.media.annotate') }));
    fireEvent.click(within(panels[1]).getByRole('button', { name: label('chat.media.annotate') }));

    drawStrokeAt(images[0], { x: 10, y: 10 }, { x: 40, y: 40 });
    await waitFor(() => expect(onDraftChange).toHaveBeenCalledTimes(1));
    drawStrokeAt(images[1], { x: 60, y: 60 }, { x: 90, y: 90 });
    await waitFor(() =>
      expect(onDraftChange.mock.calls.at(-1)?.[0].strokes).toHaveLength(2),
    );

    fireEvent.click(
      within(panels[0]).getByRole('button', { name: label('chat.media.annotateSave') }),
    );
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls.at(-1)?.[0].strokes).toHaveLength(2);
  });

  // 测试价值
  // - 生产入口与可观察结果：两个兄弟编辑器共享父草稿；较旧编辑器放弃自己的笔迹后，
  //   后续 Close → Discard 不能再把已放弃的笔迹写回附件。
  // - Bug／规则依据：#11952 round 66 review PRRT_kwDOTgdRUs7AKVp1。
  // - 现有覆盖缺口：兄弟编辑器保存/reconcile 用例没有覆盖 discard 基线与第二次 discard。
  // - 最小失败输入：A 画 X -> B 画 Y -> A 放弃 -> A 关闭并选择放弃；修复前最后草稿恢复 [X, Y]。
  // - tier：unit；复用现有 jsdom 文件，单独运行低于 5s。
  it('does not resurrect discarded strokes in a reconciled sibling editor', async () => {
    const onDraftChange = vi.fn();
    function Host() {
      const [strokes, setStrokes] = useState<Stroke[]>([]);
      const annotationEdit = {
        initialStrokes: strokes,
        onDraftChange: ({ strokes: next }: { strokes: Stroke[] }) => {
          onDraftChange({ strokes: next });
          setStrokes(next);
        },
        onSave: vi.fn(),
      };
      return (
        <ConfirmDialogProvider>
          <ImageLightbox
            src={SRC}
            onClose={vi.fn()}
            initialStrokes={strokes}
            annotationEdit={annotationEdit}
          />
          <ImageLightbox
            src={SRC}
            onClose={vi.fn()}
            initialStrokes={strokes}
            annotationEdit={annotationEdit}
          />
        </ConfirmDialogProvider>
      );
    }
    render(<Host />);
    const images = Array.from(document.body.querySelectorAll<HTMLImageElement>('img'));
    expect(images).toHaveLength(2);
    images.forEach(loadImage);
    const panels = Array.from(
      document.body.querySelectorAll<HTMLElement>('[data-lightbox-layer]'),
    );
    expect(panels).toHaveLength(2);
    fireEvent.click(within(panels[0]).getByRole('button', { name: label('chat.media.annotate') }));
    fireEvent.click(within(panels[1]).getByRole('button', { name: label('chat.media.annotate') }));

    drawStrokeAt(images[0], { x: 10, y: 10 }, { x: 40, y: 40 });
    await waitFor(() =>
      expect(onDraftChange.mock.calls.at(-1)?.[0].strokes).toHaveLength(1),
    );
    drawStrokeAt(images[1], { x: 60, y: 60 }, { x: 90, y: 90 });
    await waitFor(() =>
      expect(onDraftChange.mock.calls.at(-1)?.[0].strokes).toHaveLength(2),
    );
    const combined = onDraftChange.mock.calls.at(-1)?.[0].strokes as Stroke[];
    const siblingStroke = combined[1];

    await act(async () => {
      fireEvent.click(
        within(panels[0]).getByRole('button', { name: label('chat.media.annotateDiscard') }),
      );
    });
    const discardDialog = await screen.findByRole('alertdialog');
    await act(async () => {
      fireEvent.click(
        within(discardDialog).getByRole('button', {
          name: label('chat.media.annotateDiscardConfirmAction'),
        }),
      );
    });
    await waitFor(() =>
      expect(onDraftChange.mock.calls.at(-1)?.[0].strokes).toEqual([siblingStroke]),
    );
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

    await act(async () => {
      fireEvent.click(
        within(panels[0]).getByRole('button', { name: label('chat.lightbox.close') }),
      );
    });
    const closeDialog = screen.queryByRole('alertdialog');
    if (closeDialog) {
      await act(async () => {
        fireEvent.click(
          within(closeDialog).getByRole('button', {
            name: label('chat.media.annotateDiscardConfirmAction'),
          }),
        );
      });
    }
    await waitFor(() =>
      expect(onDraftChange.mock.calls.at(-1)?.[0].strokes).toEqual([siblingStroke]),
    );
  });

  // 测试价值
  // - 生产入口与可观察结果：两个兄弟编辑器共享父草稿；较旧编辑器在外部新增笔迹后又落笔，
  //   Discard 只能保留外部笔迹，不能把较旧编辑器的本地未保存笔迹提升为基线。
  // - Bug／规则依据：#11952 round 68 review PRRT_kwDOTgdRUs7AKw3M。
  // - 现有覆盖缺口：上一轮 repeated-discard 用例没有覆盖「removed 为空但本地仍有未保存笔迹」的附加落笔路径。
  // - 最小失败输入：A 画 X -> B 画 Y -> A 再画 Z -> A Discard；修复前最后草稿留下 [X, Y]。
  // - tier：unit；复用现有 jsdom 文件，单独运行低于 5s。
  it('keeps only sibling strokes after an older editor draws again and discards', async () => {
    const onDraftChange = vi.fn();
    function Host() {
      const [strokes, setStrokes] = useState<Stroke[]>([]);
      const annotationEdit = {
        initialStrokes: strokes,
        onDraftChange: ({ strokes: next }: { strokes: Stroke[] }) => {
          onDraftChange({ strokes: next });
          setStrokes(next);
        },
        onSave: vi.fn(),
      };
      return (
        <ConfirmDialogProvider>
          <ImageLightbox
            src={SRC}
            onClose={vi.fn()}
            initialStrokes={strokes}
            annotationEdit={annotationEdit}
          />
          <ImageLightbox
            src={SRC}
            onClose={vi.fn()}
            initialStrokes={strokes}
            annotationEdit={annotationEdit}
          />
        </ConfirmDialogProvider>
      );
    }
    render(<Host />);
    const images = Array.from(document.body.querySelectorAll<HTMLImageElement>('img'));
    expect(images).toHaveLength(2);
    images.forEach(loadImage);
    const panels = Array.from(
      document.body.querySelectorAll<HTMLElement>('[data-lightbox-layer]'),
    );
    expect(panels).toHaveLength(2);
    fireEvent.click(within(panels[0]).getByRole('button', { name: label('chat.media.annotate') }));
    fireEvent.click(within(panels[1]).getByRole('button', { name: label('chat.media.annotate') }));

    drawStrokeAt(images[0], { x: 10, y: 10 }, { x: 40, y: 40 });
    await waitFor(() =>
      expect(onDraftChange.mock.calls.at(-1)?.[0].strokes).toHaveLength(1),
    );
    const olderStroke = onDraftChange.mock.calls.at(-1)?.[0].strokes[0] as Stroke;
    drawStrokeAt(images[1], { x: 60, y: 60 }, { x: 90, y: 90 });
    await waitFor(() =>
      expect(onDraftChange.mock.calls.at(-1)?.[0].strokes).toHaveLength(2),
    );
    const siblingStroke = onDraftChange.mock.calls.at(-1)?.[0].strokes[1] as Stroke;

    drawStrokeAt(images[0], { x: 20, y: 80 }, { x: 80, y: 20 });
    await waitFor(() => {
      const latest = onDraftChange.mock.calls.at(-1)?.[0].strokes;
      expect(latest).toHaveLength(3);
      expect(latest).toContainEqual(olderStroke);
      expect(latest).toContainEqual(siblingStroke);
    });

    await act(async () => {
      fireEvent.click(
        within(panels[0]).getByRole('button', { name: label('chat.media.annotateDiscard') }),
      );
    });
    const discardDialog = await screen.findByRole('alertdialog');
    await act(async () => {
      fireEvent.click(
        within(discardDialog).getByRole('button', {
          name: label('chat.media.annotateDiscardConfirmAction'),
        }),
      );
    });
    await waitFor(() =>
      expect(onDraftChange.mock.calls.at(-1)?.[0].strokes).toEqual([siblingStroke]),
    );
  });

  // 测试价值
  // - 生产入口与可观察结果：两个兄弟编辑器从已保存笔迹 X 打开，B 新增 Y 后，A 撤销 X
  //   只是本地未保存删除；A 放弃应恢复 X+Y，关闭时不再把 X 当成待确认改动。
  // - Bug／规则依据：#11952 round 70 review PRRT_kwDOTgdRUs7ALjVu。
  // - 现有覆盖缺口：上一轮只覆盖空基线与本地新增笔迹，未覆盖「removed 含已保存基线笔迹」。
  // - 最小失败输入：saved X -> B 画 Y -> A Undo -> A Discard；修复前最后草稿只剩 Y。
  // - tier：unit；复用现有 jsdom 文件，单独运行低于 5s。
  it('keeps saved strokes in the baseline when rebasing an undo', async () => {
    const savedStroke: Stroke = {
      points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }],
    };
    const onDraftChange = vi.fn();
    function Host() {
      const [strokes, setStrokes] = useState<Stroke[]>([savedStroke]);
      const annotationEdit = {
        initialStrokes: strokes,
        onDraftChange: ({ strokes: next }: { strokes: Stroke[] }) => {
          onDraftChange({ strokes: next });
          setStrokes(next);
        },
        onSave: vi.fn(),
      };
      return (
        <ConfirmDialogProvider>
          <ImageLightbox
            src={SRC}
            onClose={vi.fn()}
            initialStrokes={strokes}
            annotationEdit={annotationEdit}
          />
          <ImageLightbox
            src={SRC}
            onClose={vi.fn()}
            initialStrokes={strokes}
            annotationEdit={annotationEdit}
          />
        </ConfirmDialogProvider>
      );
    }
    render(<Host />);
    const images = Array.from(document.body.querySelectorAll<HTMLImageElement>('img'));
    expect(images).toHaveLength(2);
    images.forEach(loadImage);
    const panels = Array.from(
      document.body.querySelectorAll<HTMLElement>('[data-lightbox-layer]'),
    );
    expect(panels).toHaveLength(2);
    fireEvent.click(within(panels[0]).getByRole('button', { name: label('chat.media.annotate') }));
    fireEvent.click(within(panels[1]).getByRole('button', { name: label('chat.media.annotate') }));

    drawStrokeAt(images[1], { x: 60, y: 60 }, { x: 90, y: 90 });
    await waitFor(() =>
      expect(onDraftChange.mock.calls.at(-1)?.[0].strokes).toHaveLength(2),
    );
    const siblingStroke = onDraftChange.mock.calls.at(-1)?.[0].strokes[1] as Stroke;

    await act(async () => {
      fireEvent.click(
        within(panels[0]).getByRole('button', { name: label('chat.media.annotateUndo') }),
      );
    });
    await waitFor(() =>
      expect(onDraftChange.mock.calls.at(-1)?.[0].strokes).toEqual([siblingStroke]),
    );

    await act(async () => {
      fireEvent.click(
        within(panels[0]).getByRole('button', { name: label('chat.media.annotateDiscard') }),
      );
    });
    const discardDialog = await screen.findByRole('alertdialog');
    await act(async () => {
      fireEvent.click(
        within(discardDialog).getByRole('button', {
          name: label('chat.media.annotateDiscardConfirmAction'),
        }),
      );
    });
    await waitFor(() =>
      expect(onDraftChange.mock.calls.at(-1)?.[0].strokes).toEqual([
        savedStroke,
        siblingStroke,
      ]),
    );

    await act(async () => {
      fireEvent.click(
        within(panels[0]).getByRole('button', { name: label('chat.lightbox.close') }),
      );
    });
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  // 测试价值
  // - 生产入口与可观察结果：兄弟编辑器外部新增 Y 后，旧编辑器 Undo 产生的重做项 X 不能被
  //   parent-draft reconciliation 清空；随后 Redo 应恢复 X 且保留 Y。
  // - Bug／规则依据：#11952 round 72 review PRRT_kwDOTgdRUs7AMixX。
  // - 现有覆盖缺口：上一轮只覆盖撤销后的放弃基线，未覆盖重做栈在外部合并路径中的生命周期。
  // - 最小失败输入：A 画 X -> B 画 Y -> A Undo -> A Redo；修复前 Redo 被禁用。
  // - tier：unit；复用现有 jsdom 文件，单独运行低于 5s。
  it('keeps the redo entry from a local undo during sibling draft reconciliation', async () => {
    const onDraftChange = vi.fn();
    function Host() {
      const [strokes, setStrokes] = useState<Stroke[]>([]);
      const annotationEdit = {
        initialStrokes: strokes,
        onDraftChange: ({ strokes: next }: { strokes: Stroke[] }) => {
          onDraftChange({ strokes: next });
          setStrokes(next);
        },
        onSave: vi.fn(),
      };
      return (
        <ConfirmDialogProvider>
          <ImageLightbox
            src={SRC}
            onClose={vi.fn()}
            initialStrokes={strokes}
            annotationEdit={annotationEdit}
          />
          <ImageLightbox
            src={SRC}
            onClose={vi.fn()}
            initialStrokes={strokes}
            annotationEdit={annotationEdit}
          />
        </ConfirmDialogProvider>
      );
    }
    render(<Host />);
    const images = Array.from(document.body.querySelectorAll<HTMLImageElement>('img'));
    expect(images).toHaveLength(2);
    images.forEach(loadImage);
    const panels = Array.from(
      document.body.querySelectorAll<HTMLElement>('[data-lightbox-layer]'),
    );
    expect(panels).toHaveLength(2);
    fireEvent.click(within(panels[0]).getByRole('button', { name: label('chat.media.annotate') }));
    fireEvent.click(within(panels[1]).getByRole('button', { name: label('chat.media.annotate') }));

    drawStrokeAt(images[0], { x: 10, y: 10 }, { x: 40, y: 40 });
    await waitFor(() =>
      expect(onDraftChange.mock.calls.at(-1)?.[0].strokes).toHaveLength(1),
    );
    const olderStroke = onDraftChange.mock.calls.at(-1)?.[0].strokes[0] as Stroke;
    drawStrokeAt(images[1], { x: 60, y: 60 }, { x: 90, y: 90 });
    await waitFor(() =>
      expect(onDraftChange.mock.calls.at(-1)?.[0].strokes).toHaveLength(2),
    );
    const siblingStroke = onDraftChange.mock.calls.at(-1)?.[0].strokes[1] as Stroke;

    await act(async () => {
      fireEvent.click(
        within(panels[0]).getByRole('button', { name: label('chat.media.annotateUndo') }),
      );
    });
    const redo = within(panels[0]).getByRole('button', {
      name: label('chat.media.annotateRedo'),
    });
    expect(redo.getAttribute('aria-disabled')).toBeNull();

    await act(async () => {
      fireEvent.click(redo);
    });
    await waitFor(() => {
      const latest = onDraftChange.mock.calls.at(-1)?.[0].strokes;
      expect(latest).toHaveLength(2);
      expect(latest).toContainEqual(olderStroke);
      expect(latest).toContainEqual(siblingStroke);
    });
  });

  // 测试价值
  // - 生产入口与可观察结果：两个兄弟编辑器从同一已保存笔迹 X 撤销后先后重做 X；
  //   第二个重做遇到 parentBase 已恢复 X 时不得再追加一份，最终草稿仍只有一条 X。
  // - Bug／规则依据：#11952 round 76 review PRRT_kwDOTgdRUs7APerJ。
  // - 现有覆盖缺口：旧用例覆盖「本地 Undo + 兄弟新增 Y」的重做栈，未覆盖两边重做同一 X 的合并路径。
  // - 最小失败输入：saved X -> A Undo -> B Undo -> A Redo -> B Redo；修复前发布 [X, X]。
  // - tier：unit；复用现有 jsdom 双编辑器 fixture，单独运行低于 5s。
  it('does not duplicate a restored stroke when sibling editors redo the same undo', async () => {
    const savedStroke: Stroke = {
      points: [{ x: 0.12, y: 0.12 }, { x: 0.32, y: 0.32 }],
    };
    const onDraftChange = vi.fn();
    function Host() {
      const [strokes, setStrokes] = useState<Stroke[]>([savedStroke]);
      const annotationEdit = {
        initialStrokes: strokes,
        onDraftChange: ({ strokes: next }: { strokes: Stroke[] }) => {
          onDraftChange({ strokes: next });
          setStrokes(next);
        },
        onSave: vi.fn(),
      };
      return (
        <ConfirmDialogProvider>
          <ImageLightbox
            src={SRC}
            onClose={vi.fn()}
            initialStrokes={strokes}
            annotationEdit={annotationEdit}
          />
          <ImageLightbox
            src={SRC}
            onClose={vi.fn()}
            initialStrokes={strokes}
            annotationEdit={annotationEdit}
          />
        </ConfirmDialogProvider>
      );
    }
    render(<Host />);
    const images = Array.from(document.body.querySelectorAll<HTMLImageElement>('img'));
    expect(images).toHaveLength(2);
    images.forEach(loadImage);
    const panels = Array.from(
      document.body.querySelectorAll<HTMLElement>('[data-lightbox-layer]'),
    );
    expect(panels).toHaveLength(2);
    fireEvent.click(within(panels[0]).getByRole('button', { name: label('chat.media.annotate') }));
    fireEvent.click(within(panels[1]).getByRole('button', { name: label('chat.media.annotate') }));

    await act(async () => {
      fireEvent.click(
        within(panels[0]).getByRole('button', { name: label('chat.media.annotateUndo') }),
      );
    });
    await waitFor(() =>
      expect(onDraftChange.mock.calls.at(-1)?.[0].strokes).toEqual([]),
    );
    await act(async () => {
      fireEvent.click(
        within(panels[1]).getByRole('button', { name: label('chat.media.annotateUndo') }),
      );
    });
    await waitFor(() =>
      expect(onDraftChange.mock.calls.at(-1)?.[0].strokes).toEqual([]),
    );

    const redoFirst = within(panels[0]).getByRole('button', {
      name: label('chat.media.annotateRedo'),
    });
    const redoSecond = within(panels[1]).getByRole('button', {
      name: label('chat.media.annotateRedo'),
    });
    expect(redoFirst.getAttribute('aria-disabled')).toBeNull();
    expect(redoSecond.getAttribute('aria-disabled')).toBeNull();

    await act(async () => {
      fireEvent.click(redoFirst);
    });
    await waitFor(() =>
      expect(onDraftChange.mock.calls.at(-1)?.[0].strokes).toEqual([savedStroke]),
    );
    await act(async () => {
      fireEvent.click(redoSecond);
    });
    await waitFor(() =>
      expect(onDraftChange.mock.calls.at(-1)?.[0].strokes).toEqual([savedStroke]),
    );
  });

  // 测试价值
  // - 生产入口与可观察结果：两个兄弟编辑器从已保存 X 打开，A 先撤销 X、B 再新增 Y；
  //   A 放弃应恢复 X 并保留 Y，第二次 Discard 不能把 X 当作外部删除。
  // - Bug／规则依据：#11952 round 74 review PRRT_kwDOTgdRUs7ANOy8。
  // - 现有覆盖缺口：上一轮只覆盖「A Undo 时 B 已有 Y」，未覆盖「A 已发布 Undo 后 B 才新增 Y」。
  // - 最小失败输入：saved X -> A Undo -> B draw Y -> A Discard -> A Close/Discard；修复前 X 被删。
  // - tier：unit；复用现有 jsdom 文件，单独运行低于 5s。
  it('derives external deletions from the last published snapshot', async () => {
    const savedStroke: Stroke = {
      points: [{ x: 0.15, y: 0.15 }, { x: 0.25, y: 0.25 }],
    };
    const onDraftChange = vi.fn();
    function Host() {
      const [strokes, setStrokes] = useState<Stroke[]>([savedStroke]);
      const annotationEdit = {
        initialStrokes: strokes,
        onDraftChange: ({ strokes: next }: { strokes: Stroke[] }) => {
          onDraftChange({ strokes: next });
          setStrokes(next);
        },
        onSave: vi.fn(),
      };
      return (
        <ConfirmDialogProvider>
          <ImageLightbox
            src={SRC}
            onClose={vi.fn()}
            initialStrokes={strokes}
            annotationEdit={annotationEdit}
          />
          <ImageLightbox
            src={SRC}
            onClose={vi.fn()}
            initialStrokes={strokes}
            annotationEdit={annotationEdit}
          />
        </ConfirmDialogProvider>
      );
    }
    render(<Host />);
    const images = Array.from(document.body.querySelectorAll<HTMLImageElement>('img'));
    expect(images).toHaveLength(2);
    images.forEach(loadImage);
    const panels = Array.from(
      document.body.querySelectorAll<HTMLElement>('[data-lightbox-layer]'),
    );
    expect(panels).toHaveLength(2);
    fireEvent.click(within(panels[0]).getByRole('button', { name: label('chat.media.annotate') }));
    fireEvent.click(within(panels[1]).getByRole('button', { name: label('chat.media.annotate') }));

    await act(async () => {
      fireEvent.click(
        within(panels[0]).getByRole('button', { name: label('chat.media.annotateUndo') }),
      );
    });
    await waitFor(() =>
      expect(onDraftChange.mock.calls.at(-1)?.[0].strokes).toEqual([]),
    );

    drawStrokeAt(images[1], { x: 60, y: 60 }, { x: 90, y: 90 });
    await waitFor(() =>
      expect(onDraftChange.mock.calls.at(-1)?.[0].strokes).toHaveLength(1),
    );
    const siblingStroke = onDraftChange.mock.calls.at(-1)?.[0].strokes[0] as Stroke;

    await act(async () => {
      fireEvent.click(
        within(panels[0]).getByRole('button', { name: label('chat.media.annotateDiscard') }),
      );
    });
    const firstDiscard = await screen.findByRole('alertdialog');
    await act(async () => {
      fireEvent.click(
        within(firstDiscard).getByRole('button', {
          name: label('chat.media.annotateDiscardConfirmAction'),
        }),
      );
    });
    await waitFor(() => {
      const latest = onDraftChange.mock.calls.at(-1)?.[0].strokes;
      expect(latest).toHaveLength(2);
      expect(latest).toContainEqual(savedStroke);
      expect(latest).toContainEqual(siblingStroke);
    });

    await act(async () => {
      fireEvent.click(
        within(panels[0]).getByRole('button', { name: label('chat.lightbox.close') }),
      );
    });
    const closeDiscard = screen.queryByRole('alertdialog');
    if (closeDiscard) {
      await act(async () => {
        fireEvent.click(
          within(closeDiscard).getByRole('button', {
            name: label('chat.media.annotateDiscardConfirmAction'),
          }),
        );
      });
    }
    await waitFor(() => {
      const latest = onDraftChange.mock.calls.at(-1)?.[0].strokes;
      expect(latest).toHaveLength(2);
      expect(latest).toContainEqual(savedStroke);
      expect(latest).toContainEqual(siblingStroke);
    });
  });

  // 测试价值
  // - 生产入口与可观察结果：ImageLightbox 的集合实时元数据与独立离开结算；清空草稿后返回
  //   不复活旧笔迹；独立关闭保存期间的新宿主请求在保存完成后仍被应用。
  // - Bug／规则依据：#11952 round 14 review PRRT_kwDOTgdRUs66r4HB、
  //   PRRT_kwDOTgdRUs66r4HM；docs/dev-rules/engineering-conventions.md §3.2。
  // - 现有覆盖缺口：既有用例只覆盖非空草稿回读和同源换图保存，未覆盖清空编码与关闭按钮路径。
  // - 最小失败输入：A 有笔迹 -> 撤销到空 -> 切 B -> 返回 A；或关闭保存未完成时请求 B
  //   并让保存完成。修复前分别复用冻结基线、丢失 B 请求。
  // - tier：unit；复用现有 jsdom 文件，定向套件实测约 2.5s。
  it('treats a cleared live collection draft as empty strokes', async () => {
    function Host() {
      const [strokesA, setStrokesA] = useState<Stroke[] | undefined>([
        { points: [{ x: 0.5, y: 0.5 }] },
      ]);
      const editA = {
        initialStrokes: strokesA,
        onDraftChange: ({ strokes }: { strokes: Stroke[] }) =>
          setStrokesA(strokes.length ? strokes : undefined),
        onSave: ({ strokes }: { strokes: Stroke[] }) =>
          setStrokesA(strokes.length ? strokes : undefined),
      };
      const editB = { initialStrokes: [], onDraftChange: vi.fn(), onSave: vi.fn() };
      const items: AttachmentCollectionItem[] = [
        {
          id: 'a', name: 'a.png', source: SRC, kind: 'image', media: true,
          image: { initialStrokes: strokesA, annotationEdit: editA },
        },
        {
          id: 'b', name: 'b.png', source: NEXT_SRC, kind: 'image', media: true,
          image: { annotationEdit: editB },
        },
      ];
      return (
        <ConfirmDialogProvider>
          <AttachmentCollectionContext.Provider value={items}>
            <ImageLightbox src={SRC} initialItemId="a" onClose={vi.fn()} annotationEdit={editA} />
          </AttachmentCollectionContext.Provider>
        </ConfirmDialogProvider>
      );
    }
    render(<Host />);
    loadImage(lightboxImage());
    openAnnotate();
    fireEvent.click(screen.getByRole('button', { name: label('chat.media.annotateUndo') }));
    await waitFor(() => expect(committedPaths('stroke')).toHaveLength(0));

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: label('attachmentPreview.next') }));
    });
    const saveDialog = await screen.findByRole('alertdialog');
    await act(async () => {
      fireEvent.click(
        within(saveDialog).getByRole('button', { name: label('chat.media.annotateSave') }),
      );
    });
    await waitFor(() => expect(lightboxImage().getAttribute('src')).toBe(NEXT_SRC));
    loadImage(lightboxImage());
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: label('attachmentPreview.previous') }));
    });
    await waitFor(() => expect(lightboxImage().getAttribute('src')).toBe(SRC));
    loadImage(lightboxImage());
    expect(committedPaths('stroke')).toHaveLength(0);
  });

  // 测试价值
  // - 生产入口与可观察结果：关闭保存成功后再结算待处理换图，不再次弹出同一份未保存
  //   标注确认，也不重复执行保存/发送；预览直接切到待处理源。
  // - Bug／规则依据：#11952 round 33 review PRRT_kwDOTgdRUs69_-07；
  //   docs/design-rules/attachment-preview.md「宿主把浮窗改指到新图时先走确认」。
  // - 现有覆盖缺口：独立关闭保存用例此前只验证请求被结算，接受第二次确认后才切图，
  //   没有守住保存成功后基线应已提交。
  // - 最小失败输入：画一笔 -> 关闭选择保存并挂起 -> 宿主请求 B -> 保存完成；
  //   修复前再次出现 alertdialog 并要求放弃/保存。
  // - tier：unit；复用现有 jsdom 文件，单独运行 7.27s 墙钟。
  it('settles a pending source request after an independent close save completes', async () => {
    let resolveSave: (() => void) | undefined;
    const onSave = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSave = resolve;
        }),
    );
    const onClose = vi.fn();
    function Host() {
      const [source, setSource] = useState(SRC);
      return (
        <ConfirmDialogProvider>
          <button type="button" onClick={() => setSource(NEXT_SRC)}>
            open next
          </button>
          <ImageLightbox
            src={source}
            onClose={() => {
              onClose();
              setSource(SRC);
            }}
            annotationEdit={{ onSave, onDraftChange: vi.fn() }}
            onSourceChangeCancelled={(displayed) => setSource(displayed.src)}
          />
        </ConfirmDialogProvider>
      );
    }
    render(<Host />);
    loadImage(lightboxImage());
    openAnnotate();
    drawStroke({ x: 10, y: 10 }, { x: 50, y: 50 });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: label('chat.lightbox.close') }));
    });
    const dialog = await screen.findByRole('alertdialog');
    await act(async () => {
      fireEvent.click(
        within(dialog).getByRole('button', { name: label('chat.media.annotateSave') }),
      );
    });
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    await act(async () => {
      fireEvent.click(screen.getByText('open next'));
    });
    await act(async () => {
      resolveSave?.();
    });
    await waitFor(() => expect(lightboxImage().getAttribute('src')).toBe(NEXT_SRC));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  // 测试价值
  // - 生产入口与可观察结果：工具栏直接“发送到对话”尚未完成时，宿主换源等待同一次
  //   发送结束；发送完成后直接结算 B，不重复确认，也不把 A 追加两次。
  // - Bug／规则依据：#11952 round 34 review PRRT_kwDOTgdRUs6-BRkt；
  //   docs/design-rules/attachment-preview.md「宿主把浮窗改指到新图时先走确认」。
  // - 现有覆盖缺口：既有 pending-source 测试只覆盖“关闭→保存”入口，未覆盖底栏
  //   直接 sendToChat 且不设置 confirmPendingRef 的入口。
  // - 最小失败输入：A 画笔迹 -> 直接发送到对话并挂起 cacheMediaForSession -> 请求 B；
  //   修复前再次弹出保存确认，选择保存会重复发送 A。
  // - tier：unit；复用现有 jsdom 文件，单独运行 7.27s 墙钟。
  it('waits for a direct in-flight send before settling a source request', async () => {
    const HTTP_SRC = 'https://example.test/a.png';
    let resolveCache: ((meta: {
      name: string;
      ext: string;
      size: number;
      mimeType: string;
      url: string;
    }) => void) | undefined;
    const cacheMediaForSession = vi.fn(
      () =>
        new Promise<{
          name: string;
          ext: string;
          size: number;
          mimeType: string;
          url: string;
        }>((resolve) => {
          resolveCache = resolve;
        }),
    );
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { cacheMediaForSession },
    });
    try {
      function Host() {
        const [source, setSource] = useState(HTTP_SRC);
        return (
          <ConfirmDialogProvider>
            <ChatSessionFileProvider
              value={{ sessionId: 'task', workingDir: '/repo', origin: { kind: 'local' } }}
            >
              <button type="button" onClick={() => setSource(NEXT_SRC)}>
                open next
              </button>
              <ImageLightbox
                src={source}
                onClose={vi.fn()}
                onSourceChangeCancelled={(displayed) => setSource(displayed.src)}
              />
            </ChatSessionFileProvider>
          </ConfirmDialogProvider>
        );
      }
      render(<Host />);
      loadImage(lightboxImage());
      openAnnotate();
      drawStroke({ x: 10, y: 10 }, { x: 50, y: 50 });

      await act(async () => {
        fireEvent.click(
          screen.getByRole('button', { name: label('chat.media.sendToChat') }),
        );
      });
      await waitFor(() => expect(cacheMediaForSession).toHaveBeenCalledTimes(1));
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'open next' }));
      });
      expect(screen.queryByRole('alertdialog')).toBeNull();

      await act(async () => {
        resolveCache?.({
          name: 'a.png',
          ext: '.png',
          size: 1,
          mimeType: 'image/png',
          url: HTTP_SRC,
        });
      });
      await waitFor(() => expect(lightboxImage().getAttribute('src')).toBe(NEXT_SRC));
      expect(cacheMediaForSession).toHaveBeenCalledTimes(1);
    } finally {
      delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    }
  });

  // 测试价值
  // - 生产入口与可观察结果：发送到对话在途时冻结编辑器；缓存完成后只切换一次到 B，
  //   不把未提交的后续笔迹误记为已发送，也不出现第二次保存确认。
  // - Bug／规则依据：#11952 round 35/36 review PRRT_kwDOTgdRUs6-CvVE、
  //   PRRT_kwDOTgdRUs6-Eg6P；docs/design-rules/attachment-preview.md「宿主把
  //   浮窗改指到新图时先走确认」。
  // - 现有覆盖缺口：直接发送用例只覆盖发送后无后续编辑的快路径，未覆盖异步发送期间
  //   继续落笔时把完成时 strokesRef 全量提交为基线。
  // - 最小失败输入：画第一笔 -> 直接发送并挂起缓存 -> 尝试再画第二笔 -> 请求 B -> 缓存完成；
  //   修复前第二笔进入编辑器但仍直接切到 B，用户操作被静默丢弃。
  // - tier：unit；复用现有 jsdom 文件，单独运行 7.27s 墙钟。
  it('holds the editor still while a direct send is in flight', async () => {
    const HTTP_SRC = 'https://example.test/a.png';
    let resolveCache: ((meta: {
      name: string;
      ext: string;
      size: number;
      mimeType: string;
      url: string;
    }) => void) | undefined;
    const cacheMediaForSession = vi.fn(
      () =>
        new Promise<{
          name: string;
          ext: string;
          size: number;
          mimeType: string;
          url: string;
        }>((resolve) => {
          resolveCache = resolve;
        }),
    );
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { cacheMediaForSession },
    });
    try {
      function Host() {
        const [source, setSource] = useState(HTTP_SRC);
        return (
          <ConfirmDialogProvider>
            <ChatSessionFileProvider
              value={{ sessionId: 'task', workingDir: '/repo', origin: { kind: 'local' } }}
            >
              <button type="button" onClick={() => setSource(NEXT_SRC)}>
                open next
              </button>
              <ImageLightbox
                src={source}
                onClose={vi.fn()}
                onSourceChangeCancelled={(displayed) => setSource(displayed.src)}
              />
            </ChatSessionFileProvider>
          </ConfirmDialogProvider>
        );
      }
      render(<Host />);
      loadImage(lightboxImage());
      openAnnotate();
      drawStroke({ x: 10, y: 10 }, { x: 50, y: 50 });

      await act(async () => {
        fireEvent.click(
          screen.getByRole('button', { name: label('chat.media.sendToChat') }),
        );
      });
      await waitFor(() => expect(cacheMediaForSession).toHaveBeenCalledTimes(1));
      // The frozen snapshot is the only one sent; a second pointer stroke is
      // held outside the editor until this operation settles.
      drawStroke({ x: 80, y: 20 }, { x: 120, y: 60 }, 2);
      expect(committedPaths('stroke')).toHaveLength(1);
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'open next' }));
      });
      expect(screen.queryByRole('alertdialog')).toBeNull();

      await act(async () => {
        resolveCache?.({
          name: 'a.png',
          ext: '.png',
          size: 1,
          mimeType: 'image/png',
          url: HTTP_SRC,
        });
      });
      await waitFor(() => expect(lightboxImage().getAttribute('src')).toBe(NEXT_SRC));
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(cacheMediaForSession).toHaveBeenCalledTimes(1);
    } finally {
      delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    }
  });

  // 测试价值
  // - 生产入口与可观察结果：宿主换源确认选择“保存”后，异步 onSave 在途期间编辑器
  //   不接受新笔迹；只保存确认时的快照，并在保存成功后切换一次到 B。
  // - Bug／规则依据：#11952 round 36 review PRRT_kwDOTgdRUs6-Eg6P，与直接发送
  //   路径同一失败族；docs/design-rules/attachment-preview.md「宿主改指新图前先确认」。
  // - 现有覆盖缺口：直接发送用例不经过 annotationEdit.onSave 的确认保存路径。
  // - 最小失败输入：A 画第一笔 -> 请求 B 并选择保存且挂起 onSave -> 尝试第二笔；
  //   修复前第二笔进入编辑器，保存完成仍直接切到 B。
  // - tier：unit；复用现有 jsdom 文件，单独运行 7.27s 墙钟。
  it('holds the editor still while a confirmation save is in flight', async () => {
    let resolveSave!: () => void;
    const save = new Promise<void>((resolve) => {
      resolveSave = resolve;
    });
    const onSave = vi.fn(() => save);
    function Host() {
      const [source, setSource] = useState(SRC);
      return (
        <ConfirmDialogProvider>
          <button type="button" onClick={() => setSource(NEXT_SRC)}>
            open next
          </button>
          <ImageLightbox
            src={source}
            onClose={vi.fn()}
            annotationEdit={{ initialStrokes: [], onSave }}
            onSourceChangeCancelled={(displayed) => setSource(displayed.src)}
          />
        </ConfirmDialogProvider>
      );
    }
    render(<Host />);
    loadImage(lightboxImage());
    openAnnotate();
    drawStroke({ x: 10, y: 10 }, { x: 50, y: 50 });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'open next' }));
    });
    const dialog = await screen.findByRole('alertdialog');
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: label('chat.media.annotateSave') }));
    });
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    drawStroke({ x: 80, y: 20 }, { x: 120, y: 60 }, 2);
    expect(committedPaths('stroke')).toHaveLength(1);

    await act(async () => {
      resolveSave();
      await save;
    });
    await waitFor(() => expect(lightboxImage().getAttribute('src')).toBe(NEXT_SRC));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  // 测试价值
  // - 生产入口与可观察结果：异步 onSave 在途时点击撤销/重做，笔迹与重做栈都不变；
  //   保存完成后不会出现重复末笔。
  // - Bug／规则依据：#11952 round 38 review PRRT_kwDOTgdRUs6-aNfD；
  //   docs/design-rules/attachment-preview.md「保存前确认未保存标注」。
  // - 现有覆盖缺口：上一轮只冻结 syncAnnotationDraft，撤销/重做仍先改 redoStack。
  // - 最小失败输入：画一笔 -> 挂起 onSave -> 点撤销再点重做；修复前重做按钮启用并重复追加末笔。
  // - tier：unit；复用现有 jsdom 文件，单独运行 7.27s 墙钟。
  it('freezes undo and redo history while an annotation save is in flight', async () => {
    let resolveSave!: () => void;
    const save = new Promise<void>((resolve) => {
      resolveSave = resolve;
    });
    const onSave = vi.fn(() => save);
    render(
      <ConfirmDialogProvider>
        <ImageLightbox
          src={SRC}
          onClose={vi.fn()}
          annotationEdit={{ initialStrokes: [], onSave }}
        />
      </ConfirmDialogProvider>,
    );
    loadImage(lightboxImage());
    openAnnotate();
    drawStroke({ x: 10, y: 10 }, { x: 50, y: 50 });
    expect(committedPaths('stroke')).toHaveLength(1);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: label('chat.media.annotateSave') }));
    });
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: label('chat.media.annotateUndo') }));
    expect(committedPaths('stroke')).toHaveLength(1);
    expect(
      (screen.getByRole('button', {
        name: label('chat.media.annotateRedo'),
      }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: label('chat.media.annotateRedo') }));
    expect(committedPaths('stroke')).toHaveLength(1);

    await act(async () => {
      resolveSave();
      await save;
    });
    expect(committedPaths('stroke')).toHaveLength(1);
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it('keeps a locked attachment preview read-only', () => {
    const onDraftChange = vi.fn();
    const onSave = vi.fn();
    const props = {
      src: SRC,
      onClose: vi.fn(),
      annotationEdit: { initialStrokes: [], onDraftChange, onSave },
    };
    const view = render(
      <ConfirmDialogProvider>
        <ImageLightbox {...props} />
      </ConfirmDialogProvider>,
    );
    loadImage(lightboxImage());
    expect(
      screen.getByRole('button', { name: label('chat.media.annotate') }),
    ).toBeTruthy();

    view.rerender(
      <ConfirmDialogProvider>
        <ImageLightbox {...props} annotationDisabled />
      </ConfirmDialogProvider>,
    );
    expect(
      screen.queryByRole('button', { name: label('chat.media.annotate') }),
    ).toBeNull();
    expect(onDraftChange).not.toHaveBeenCalled();
    expect(onSave).not.toHaveBeenCalled();
  });

  // 测试价值
  // - 生产入口与可观察结果：已写回附件草稿的笔迹遇到后台只读锁后，标题栏关闭仍结束查看，
  //   只读锁只阻止继续修改草稿或保存。
  // - Bug／规则依据：#11952 round 29 review PRRT_kwDOTgdRUs694lbc；
  //   docs/design-rules/attachment-preview.md「笔迹一经提交就写回待发附件草稿」。
  // - 现有覆盖缺口：既有 locked 测试只断言标注入口隐藏，未断言已提交草稿后的关闭入口。
  // - 最小失败输入：画一笔 -> annotationDisabled 变为 true -> 点击标题栏关闭；修复前不关闭。
  // - tier：unit；复用现有 jsdom 文件，定向套件实测低于 10s。
  it('closes a locked preview after committed strokes are owned by the parent', async () => {
    const onDraftChange = vi.fn();
    const onClose = vi.fn();
    const props = {
      src: SRC,
      onClose,
      annotationEdit: { initialStrokes: [], onDraftChange, onSave: vi.fn() },
    };
    const view = render(
      <ConfirmDialogProvider>
        <ImageLightbox {...props} />
      </ConfirmDialogProvider>,
    );
    loadImage(lightboxImage());
    openAnnotate();
    drawStroke({ x: 10, y: 10 }, { x: 50, y: 50 });
    expect(onDraftChange).toHaveBeenCalled();

    view.rerender(
      <ConfirmDialogProvider>
        <ImageLightbox {...props} annotationDisabled />
      </ConfirmDialogProvider>,
    );
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: label('chat.lightbox.close') }));
    });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  // 测试价值
  // - 生产入口与可观察结果：初始集合页已把笔迹写回父级草稿后，后台只读锁临时移除
  //   annotationEdit，标题栏关闭仍结束查看，不把已提交草稿误判为浮窗内未保存状态。
  // - Bug／规则依据：#11952 round 32 review PRRT_kwDOTgdRUs69-XwR；
  //   docs/design-rules/attachment-preview.md「笔迹一经提交就写回待发附件草稿」。
  // - 现有覆盖缺口：既有 locked 测试只覆盖单图路径，未覆盖 mergeCollectionImageProps
  //   在实时集合项存在时覆盖父级所有权标志。
  // - 最小失败输入：A/B 集合初始页画一笔 -> 宿主与集合移除 annotationEdit 并锁只读
  //   -> 点击关闭；修复前 onClose 不调用。
  // - tier：unit；复用现有 jsdom 文件，单独运行 7.27s 墙钟。
  it('keeps parent draft ownership on the initial collection page through a lock', async () => {
    const onDraftChange = vi.fn();
    const onClose = vi.fn();
    const editA = { initialStrokes: [], onDraftChange, onSave: vi.fn() };
    const editB = { initialStrokes: [], onDraftChange: vi.fn(), onSave: vi.fn() };
    function Host() {
      const [locked, setLocked] = useState(false);
      const [items, setItems] = useState<AttachmentCollectionItem[]>([
        {
          id: 'a', name: 'a.png', source: SRC, kind: 'image', media: true,
          image: { annotationEdit: editA },
        },
        {
          id: 'b', name: 'b.png', source: NEXT_SRC, kind: 'image', media: true,
          image: { annotationEdit: editB },
        },
      ]);
      const startDictation = () => {
        setLocked(true);
        setItems((current) => current.map((item) => ({
          ...item,
          image: item.image ? { initialStrokes: [] } : undefined,
        })));
      };
      return (
        <ConfirmDialogProvider>
          <button type="button" onClick={startDictation}>start dictation</button>
          <AttachmentCollectionContext.Provider value={items}>
            <ImageLightbox
              src={SRC}
              initialItemId="a"
              onClose={onClose}
              annotationDisabled={locked}
              annotationEdit={locked ? undefined : editA}
            />
          </AttachmentCollectionContext.Provider>
        </ConfirmDialogProvider>
      );
    }
    render(<Host />);
    loadImage(lightboxImage());
    openAnnotate();
    drawStroke({ x: 10, y: 10 }, { x: 50, y: 50 });
    expect(onDraftChange).toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'start dictation' }));
    });
    expect(
      screen.queryByRole('button', { name: label('chat.media.annotate') }),
    ).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: label('chat.lightbox.close') }));
    });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  // 测试价值
  // - 生产入口与可观察结果：ImageLightbox 在同一张图锁定后解锁，标注入口恢复；
  //   绘制与 Cmd/Ctrl+Z 都写回当前附件草稿，不会只剩浮窗内的笔迹。
  // - Bug／规则依据：#11952 round 10 review PRRT_kwDOTgdRUs66pjK3、
  //   PRRT_kwDOTgdRUs66pjK6；docs/dev-rules/engineering-conventions.md §3.2。
  // - 现有覆盖缺口：既有只读测试只验证锁定态，既有撤销测试未在锁定首帧后解锁。
  // - 最小失败输入：先以 annotationDisabled 挂载，再不换源解锁并画一笔／按 Ctrl+Z；
  //   修复前分别缺少标注入口、快捷键沿用空写入器。
  // - tier：unit；复用现有 jsdom 文件，定向套件实测约 2.4s。
  it('restores annotation editing after a locked direct preview is unlocked', () => {
    const onDraftChange = vi.fn();
    const onSave = vi.fn();
    const view = render(
      <ConfirmDialogProvider>
        <ImageLightbox src={SRC} onClose={vi.fn()} annotationDisabled initialStrokes={[]} />
      </ConfirmDialogProvider>,
    );
    loadImage(lightboxImage());
    expect(
      screen.queryByRole('button', { name: label('chat.media.annotate') }),
    ).toBeNull();

    view.rerender(
      <ConfirmDialogProvider>
        <ImageLightbox
          src={SRC}
          onClose={vi.fn()}
          annotationEdit={{ initialStrokes: [], onDraftChange, onSave }}
        />
      </ConfirmDialogProvider>,
    );
    openAnnotate();
    drawStroke({ x: 10, y: 10 }, { x: 50, y: 50 });
    expect(onDraftChange).toHaveBeenCalledWith({
      strokes: [expect.objectContaining({ points: expect.any(Array) })],
    });
    expect(onSave).not.toHaveBeenCalled();
  });

  // 测试价值
  // - 生产入口与可观察结果：锁定首帧没有 writer 的同一已接受源，解锁后建立的父级草稿
  //   所有权在再次锁定、writer 被移除后仍保留，标题栏关闭能结束查看。
  // - Bug／规则依据：#11952 round 33 review PRRT_kwDOTgdRUs69_-1E；
  //   docs/design-rules/attachment-preview.md「笔迹一经提交就写回待发附件草稿」。
  // - 现有覆盖缺口：既有解锁测试只覆盖绘制与快捷键写回，未覆盖解锁后再锁定的关闭路径。
  // - 最小失败输入：锁定挂载 -> 解锁并画一笔 -> 再次锁定且移除 writer -> 点击关闭；
  //   修复前 onClose 不调用。
  // - tier：unit；复用现有 jsdom 文件，单独运行 7.27s 墙钟。
  it('keeps parent draft ownership established after a locked mount', async () => {
    const onDraftChange = vi.fn();
    const onClose = vi.fn();
    const view = render(
      <ConfirmDialogProvider>
        <ImageLightbox src={SRC} onClose={onClose} annotationDisabled initialStrokes={[]} />
      </ConfirmDialogProvider>,
    );
    loadImage(lightboxImage());
    view.rerender(
      <ConfirmDialogProvider>
        <ImageLightbox
          src={SRC}
          onClose={onClose}
          annotationEdit={{ initialStrokes: [], onDraftChange, onSave: vi.fn() }}
        />
      </ConfirmDialogProvider>,
    );
    openAnnotate();
    drawStroke({ x: 10, y: 10 }, { x: 50, y: 50 });
    expect(onDraftChange).toHaveBeenCalled();

    view.rerender(
      <ConfirmDialogProvider>
        <ImageLightbox src={SRC} onClose={onClose} annotationDisabled initialStrokes={[]} />
      </ConfirmDialogProvider>,
    );
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: label('chat.lightbox.close') }));
    });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it('uses the current draft writer for annotation shortcuts after unlock', () => {
    const lockedOnDraftChange = vi.fn();
    const onDraftChange = vi.fn();
    const onSave = vi.fn();
    const view = render(
      <ConfirmDialogProvider>
        <ImageLightbox
          src={SRC}
          onClose={vi.fn()}
          annotationDisabled
          annotationEdit={{
            initialStrokes: [],
            onDraftChange: lockedOnDraftChange,
            onSave: vi.fn(),
          }}
        />
      </ConfirmDialogProvider>,
    );
    loadImage(lightboxImage());
    view.rerender(
      <ConfirmDialogProvider>
        <ImageLightbox
          src={SRC}
          onClose={vi.fn()}
          annotationEdit={{ initialStrokes: [], onDraftChange, onSave }}
        />
      </ConfirmDialogProvider>,
    );
    openAnnotate();
    drawStroke({ x: 10, y: 10 }, { x: 50, y: 50 });
    expect(onDraftChange).toHaveBeenCalledWith({
      strokes: [expect.objectContaining({ points: expect.any(Array) })],
    });
    pressKey({ key: 'z', ctrlKey: true });
    expect(onDraftChange).toHaveBeenLastCalledWith({ strokes: [] });
    expect(committedPaths('stroke')).toHaveLength(0);
    expect(lockedOnDraftChange).not.toHaveBeenCalled();
    expect(onSave).not.toHaveBeenCalled();
  });

  // 测试价值
  // - 生产入口与可观察结果：宿主换图被取消后，requestClose 的 onLeaveSettled 不再
  //   对同一请求重复弹出未保存标注确认；真正的新请求仍会弹确认。
  // - Bug／规则依据：#11952 round 27 review PRRT_kwDOTgdRUs692sL_；
  //   workdir 预览宿主没有 onSourceChangeCancelled 回滚路径。
  // - 现有覆盖缺口：既有取消用例会让宿主同步回滚到 displayed source，未覆盖无回滚宿主。
  // - 最小失败输入：A 有未保存笔迹 -> 请求 B -> 取消且宿主仍为 B -> 等待 onLeaveSettled。
  // - tier：unit；复用现有 jsdom 文件，定向套件实测低于 10s。
  it('consumes a cancelled source request when the host cannot roll back', async () => {
    const onSourceChangeCancelled = vi.fn();
    function Host() {
      const [source, setSource] = useState(SRC);
      return (
        <ConfirmDialogProvider>
          <button type="button" onClick={() => setSource(NEXT_SRC)}>
            open next
          </button>
          <button type="button" onClick={() => setSource(THIRD_SRC)}>
            open third
          </button>
          <ImageLightbox
            src={source}
            onClose={vi.fn()}
            annotationEdit={{ onSave: vi.fn(), onDraftChange: vi.fn() }}
            onSourceChangeCancelled={onSourceChangeCancelled}
          />
        </ConfirmDialogProvider>
      );
    }
    render(<Host />);
    loadImage(lightboxImage());
    openAnnotate();
    drawStroke({ x: 10, y: 10 }, { x: 50, y: 50 });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'open next' }));
    });
    const dialog = await screen.findByRole('alertdialog');
    await act(async () => {
      fireEvent.click(
        within(dialog).getByRole('button', {
          name: label('chat.media.annotateDiscardConfirmCancel'),
        }),
      );
    });
    await waitFor(() => expect(onSourceChangeCancelled).toHaveBeenCalledTimes(1));
    await act(async () => {
      await Promise.resolve();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.queryByRole('alertdialog')).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'open third' }));
    });
    expect(await screen.findByRole('alertdialog')).toBeTruthy();
  });

  // 测试价值
  // - 生产入口与可观察结果：任务图库分支带附件集合时，宿主换图必须走实际渲染的
  //   contentLeaveGuardRef；取消后仍显示当前图。
  // - Bug／规则依据：#11952 round 27 review PRRT_kwDOTgdRUs692sL5；
  //   docs/design-rules/attachment-preview.md 的「宿主把浮窗改指到新图时先走确认」。
  // - 现有覆盖缺口：既有集合守卫用例没有让 browsesSession 与 items 同时为真。
  // - 最小失败输入：ImageGalleryContext + AttachmentCollectionContext 同时提供 A/B，
  //   enableGallery=true 打开 A 并画未保存笔迹，宿主请求 B。
  // - tier：unit；复用现有 jsdom 文件，定向套件实测低于 10s。
  it('uses the rendered content guard when a task gallery and collection coexist', async () => {
    const gallery = [
      { src: SRC, galleryId: 'a' },
      { src: NEXT_SRC, galleryId: 'b' },
    ];
    const collection = gallery.map((image) =>
      galleryImagePreviewItem(image, image.galleryId),
    );
    function Host() {
      const [source, setSource] = useState(SRC);
      return (
        <ConfirmDialogProvider>
          <ImageGalleryContext.Provider value={gallery}>
            <ImageGalleryScopeContext.Provider value={null}>
              <AttachmentCollectionContext.Provider value={collection}>
                <button type="button" onClick={() => setSource(NEXT_SRC)}>
                  open next
                </button>
                <ImageLightbox
                  src={source}
                  galleryId="a"
                  enableGallery
                  onClose={vi.fn()}
                  annotationEdit={{ onSave: vi.fn(), onDraftChange: vi.fn() }}
                  onSourceChangeCancelled={(displayed) => setSource(displayed.src)}
                />
              </AttachmentCollectionContext.Provider>
            </ImageGalleryScopeContext.Provider>
          </ImageGalleryContext.Provider>
        </ConfirmDialogProvider>
      );
    }
    render(<Host />);
    loadImage(lightboxImage());
    openAnnotate();
    drawStroke({ x: 10, y: 10 }, { x: 50, y: 50 });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'open next' }));
    });
    const dialog = await screen.findByRole('alertdialog');
    await act(async () => {
      fireEvent.click(
        within(dialog).getByRole('button', {
          name: label('chat.media.annotateDiscardConfirmCancel'),
        }),
      );
    });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(lightboxImage().getAttribute('src')).toBe(SRC);
  });

  // 测试价值
  // - 生产入口与可观察结果：非初始集合页 B 的保存完成后，宿主待处理的 C 请求
  //   直接结算并显示 C；保存过的笔迹成为新基线，不再重复确认或保存。
  // - Bug／规则依据：#11952 round 28 review PRRT_kwDOTgdRUs6933nz、
  //   round 33 review PRRT_kwDOTgdRUs69_-07；
  //   docs/design-rules/attachment-preview.md「宿主把浮窗改指到新图时先走确认」。
  // - 现有覆盖缺口：既有 independent close save 用例只覆盖初始页，没有集合翻页后的内部 ImageLightbox。
  // - 最小失败输入：A→B 标注保存挂起 -> 宿主请求 C -> B 保存完成；修复前 close 清空请求，
  //   或再次对已保存笔迹弹确认。
  // - tier：unit；复用现有 jsdom 文件，单独运行 7.27s 墙钟。
  it('settles a host source request after a non-initial collection save completes', async () => {
    let resolveSave: (() => void) | undefined;
    const saveB = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSave = resolve;
        }),
    );
    const onClose = vi.fn();
    function Host() {
      const [source, setSource] = useState(SRC);
      const items: AttachmentCollectionItem[] = [
        {
          id: 'a',
          name: 'a.png',
          source: SRC,
          kind: 'image',
          media: true,
          image: { annotationEdit: { onSave: vi.fn(), onDraftChange: vi.fn() } },
        },
        {
          id: 'b',
          name: 'b.png',
          source: NEXT_SRC,
          kind: 'image',
          media: true,
          image: { annotationEdit: { onSave: saveB, onDraftChange: vi.fn() } },
        },
      ];
      return (
        <ConfirmDialogProvider>
          <AttachmentCollectionContext.Provider value={items}>
            <button type="button" onClick={() => setSource(THIRD_SRC)}>
              open third
            </button>
            <ImageLightbox
              src={source}
              onClose={onClose}
              onSourceChangeCancelled={(displayed) => setSource(displayed.src)}
            />
          </AttachmentCollectionContext.Provider>
        </ConfirmDialogProvider>
      );
    }
    render(<Host />);
    loadImage(lightboxImage());
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: label('attachmentPreview.next') }));
    });
    await waitFor(() => expect(lightboxImage().getAttribute('src')).toBe(NEXT_SRC));
    loadImage(lightboxImage());
    openAnnotate();
    drawStroke({ x: 10, y: 10 }, { x: 50, y: 50 });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: label('chat.lightbox.close') }));
    });
    const saveDialog = await screen.findByRole('alertdialog');
    await act(async () => {
      fireEvent.click(
        within(saveDialog).getByRole('button', { name: label('chat.media.annotateSave') }),
      );
    });
    await waitFor(() => expect(saveB).toHaveBeenCalledTimes(1));

    await act(async () => {
      fireEvent.click(screen.getByText('open third'));
    });
    await act(async () => {
      resolveSave?.();
    });
    await waitFor(() => expect(lightboxImage().getAttribute('src')).toBe(THIRD_SRC));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(saveB).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });
});

// #8356 r4436061975: selecting a persisted annotation from a mixed collection must
// load the unburned source and allow removing old strokes. Previous tests opened it directly.
it('keeps persisted strokes editable after switching collection items', () => {
  const burned = 'cindy-media://blobs/burned.png';
  render(<ChatSessionFileProvider value={{ sessionId: 'task', workingDir: '/repo', origin: { kind: 'local' } }}><AttachmentCollectionPreview
    items={[
      galleryImagePreviewItem({ src: burned, annotationSourceUrl: SRC, annotationStrokes: [{ points: [{ x: 0.2, y: 0.2 }, { x: 0.4, y: 0.4 }] }] }, 'annotated'),
      galleryImagePreviewItem({ src: 'cindy-media://blobs/other.png' }, 'other'),
    ]}
    source="cindy-media://blobs/other.png" onClose={vi.fn()}
  /></ChatSessionFileProvider>);
  fireEvent.click(screen.getByRole('button', { name: label('attachmentPreview.previous') }));
  expect(lightboxImage().getAttribute('src')).toBe(SRC);
  loadImage(lightboxImage());
  openAnnotate();
  expect(committedPaths('stroke')).toHaveLength(1);
  pressKey({ key: 'z', ctrlKey: true });
  expect(committedPaths('stroke')).toHaveLength(0);
  expect(lightboxImage().getAttribute('src')).toBe(SRC);
});

// 测试价值
// - 生产入口与可观察结果：直接发送在途时翻到带持久化标注的会话图库页面，新页面仍
//   预置自己的笔迹基线，不沿用上一张图的笔迹，也不让用户操作锁吞掉程序化换页复位。
// - Bug／规则依据：#11952 round 61 review PRRT_kwDOTgdRUs7AHfVt。
// - 现有覆盖缺口：异步发送用例只验证用户笔迹冻结，没有覆盖 session-gallery 的程序化换页。
// - 最小失败输入：A 直接发送并挂起缓存 -> 翻到持久化标注 B；修复前 B 仍持有 A 的空笔迹。
// - tier：unit；复用现有 jsdom 文件，单独运行低于 5s。
it('installs a persisted annotation page baseline while a send is in flight', async () => {
  const HTTP_A = 'https://example.test/gallery-a.png';
  const HTTP_B = 'https://example.test/gallery-b.png';
  const BURNED_B = 'cindy-media://blobs/gallery-b.png';
  let resolveCache: ((meta: {
    name: string;
    ext: string;
    size: number;
    mimeType: string;
    url: string;
  }) => void) | undefined;
  const cacheMediaForSession = vi.fn(
    () =>
      new Promise<{
        name: string;
        ext: string;
        size: number;
        mimeType: string;
        url: string;
      }>((resolve) => {
        resolveCache = resolve;
      }),
  );
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { cacheMediaForSession },
  });
  try {
    const gallery = [
      { src: HTTP_A, galleryId: 'gallery-a' },
      {
        src: BURNED_B,
        galleryId: 'gallery-b',
        annotationSourceUrl: HTTP_B,
        annotationStrokes: [{ points: [{ x: 0.1, y: 0.1 }, { x: 0.3, y: 0.3 }] }],
      },
    ];
    render(
      <ConfirmDialogProvider>
        <ChatSessionFileProvider
          value={{ sessionId: 'task', workingDir: '/repo', origin: { kind: 'local' } }}
        >
          <ImageGalleryContext.Provider value={gallery}>
            <ImageGalleryScopeContext.Provider value={null}>
              <ImageLightbox
                src={HTTP_A}
                galleryId="gallery-a"
                enableGallery
                onClose={vi.fn()}
              />
            </ImageGalleryScopeContext.Provider>
          </ImageGalleryContext.Provider>
        </ChatSessionFileProvider>
      </ConfirmDialogProvider>,
    );
    loadImage(lightboxImage());
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: label('chat.media.sendToChat') }));
    });
    await waitFor(() => expect(cacheMediaForSession).toHaveBeenCalledTimes(1));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: label('chat.media.nextImage') }));
    });
    expect(lightboxImage().getAttribute('src')).toBe(HTTP_B);
    loadImage(lightboxImage());
    expect(committedPaths('stroke')).toHaveLength(1);
    expect(resolveCache).toBeTypeOf('function');
  } finally {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  }
});

// 测试价值
// - 生产入口与可观察结果：附件集合 A 的直接发送在途时点击 Next，busy 守卫保留最新 index；
//   发送完成后重放一次并切到 B，不把自动关闭当作集合翻页的结算。
// - Bug／规则依据：#11952 round 61 review PRRT_kwDOTgdRUs7AHfVv。
// - 现有覆盖缺口：宿主队列覆盖了 busy 重放，集合内 index 请求仍被丢弃。
// - 最小失败输入：A 发送挂起缓存 -> Next 返回 busy -> 缓存完成；修复前仍停在 A。
// - tier：unit；复用现有 jsdom 文件，单独运行低于 5s。
it('replays collection navigation after a busy leave guard', async () => {
  const HTTP_A = 'https://example.test/collection-a.png';
  const HTTP_B = 'https://example.test/collection-b.png';
  let resolveCache: ((meta: {
    name: string;
    ext: string;
    size: number;
    mimeType: string;
    url: string;
  }) => void) | undefined;
  const cacheMediaForSession = vi.fn(
    () =>
      new Promise<{
        name: string;
        ext: string;
        size: number;
        mimeType: string;
        url: string;
      }>((resolve) => {
        resolveCache = resolve;
      }),
  );
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { cacheMediaForSession },
  });
  const onClose = vi.fn();
  const items: AttachmentCollectionItem[] = [
    { id: 'a', name: 'a.png', source: HTTP_A, kind: 'image', media: true, image: {} },
    { id: 'b', name: 'b.png', source: HTTP_B, kind: 'image', media: true, image: {} },
  ];
  try {
    render(
      <ConfirmDialogProvider>
        <ChatSessionFileProvider
          value={{ sessionId: 'task', workingDir: '/repo', origin: { kind: 'local' } }}
        >
          <AttachmentCollectionPreview
            items={items}
            source={HTTP_A}
            onClose={onClose}
            initial={(imageProps) => (
              <ImageLightbox
                src={HTTP_A}
                {...imageProps}
                onClose={onClose}
              />
            )}
          />
        </ChatSessionFileProvider>
      </ConfirmDialogProvider>,
    );
    loadImage(lightboxImage());
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: label('chat.media.sendToChat') }));
    });
    await waitFor(() => expect(cacheMediaForSession).toHaveBeenCalledTimes(1));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: label('attachmentPreview.next') }));
    });
    expect(lightboxImage().getAttribute('src')).toBe(HTTP_A);
    await act(async () => {
      resolveCache?.({
        name: 'a.png',
        ext: '.png',
        size: 1,
        mimeType: 'image/png',
        url: HTTP_A,
      });
    });
    await waitFor(() => expect(lightboxImage().getAttribute('src')).toBe(HTTP_B));
    expect(onClose).not.toHaveBeenCalled();
    expect(cacheMediaForSession).toHaveBeenCalledTimes(1);
  } finally {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  }
});

// 测试价值
// - 生产入口与可观察结果：直接发送在途时点标题栏关闭；发送完成后必须按用户意图关闭一次。
// - Bug／规则依据：#11952 round 64 review PRRT_kwDOTgdRUs7AI2Ys。
// - 现有覆盖缺口：busy 重放只覆盖集合翻页与宿主换源，普通关闭回调仍被丢弃。
// - 最小失败输入：HTTP 图直接发送挂起缓存 -> 点 Close -> 缓存完成；修复前浮窗不关闭。
// - tier：unit；复用现有 jsdom 文件，关闭动画 200ms，单独运行低于 5s。
it('replays an ordinary close requested while a send is busy', async () => {
  const HTTP_SRC = 'https://example.test/close-busy.png';
  let resolveCache: ((meta: {
    name: string;
    ext: string;
    size: number;
    mimeType: string;
    url: string;
  }) => void) | undefined;
  const cacheMediaForSession = vi.fn(
    () =>
      new Promise<{
        name: string;
        ext: string;
        size: number;
        mimeType: string;
        url: string;
      }>((resolve) => {
        resolveCache = resolve;
      }),
  );
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { cacheMediaForSession },
  });
  const onClose = vi.fn();
  try {
    render(
      <ConfirmDialogProvider>
        <ChatSessionFileProvider
          value={{ sessionId: 'task', workingDir: '/repo', origin: { kind: 'local' } }}
        >
          <ImageLightbox src={HTTP_SRC} filename="close-busy.png" onClose={onClose} />
        </ChatSessionFileProvider>
      </ConfirmDialogProvider>,
    );
    loadImage(lightboxImage());
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: label('chat.media.sendToChat') }));
    });
    await waitFor(() => expect(cacheMediaForSession).toHaveBeenCalledTimes(1));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: label('chat.lightbox.close') }));
    });
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => {
      resolveCache?.({
        name: 'close-busy.png',
        ext: '.png',
        size: 1,
        mimeType: 'image/png',
        url: HTTP_SRC,
      });
    });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1), { timeout: 1000 });
    expect(cacheMediaForSession).toHaveBeenCalledTimes(1);
  } finally {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  }
});

// 测试价值
// - 生产入口与可观察结果：HTTP 图带未保存笔迹直接发送，缓存期间点 Close，发送失败后
//   必须重新经过未保存标注守卫，而不是直接调用裸 handleClose 卸载编辑器。
// - Bug／规则依据：#11952 round 67 review PRRT_kwDOTgdRUs7AKgp0。
// - 现有覆盖缺口：busy close 回归只覆盖发送成功，没有覆盖 finally 在失败路径重放关闭。
// - 最小失败输入：画一笔 -> 挂起并拒绝 cacheMediaForSession -> 点 Close；修复前 onClose 直接触发。
// - tier：unit；复用现有 jsdom 文件，单独运行低于 5s。
it('keeps unsaved annotation after a failed send with a pending close', async () => {
  const HTTP_SRC = 'https://example.test/send-fail.png';
  let rejectCache: ((error: Error) => void) | undefined;
  const cacheMediaForSession = vi.fn(
    () =>
      new Promise<{
        name: string;
        ext: string;
        size: number;
        mimeType: string;
        url: string;
      }>((_resolve, reject) => {
        rejectCache = reject;
      }),
  );
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { cacheMediaForSession },
  });
  const onClose = vi.fn();
  try {
    render(
      <ConfirmDialogProvider>
        <ChatSessionFileProvider
          value={{ sessionId: 'task', workingDir: '/repo', origin: { kind: 'local' } }}
        >
          <ImageLightbox src={HTTP_SRC} filename="send-fail.png" onClose={onClose} />
        </ChatSessionFileProvider>
      </ConfirmDialogProvider>,
    );
    loadImage(lightboxImage());
    openAnnotate();
    drawStroke({ x: 10, y: 10 }, { x: 50, y: 50 });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: label('chat.media.sendToChat') }));
    });
    await waitFor(() => expect(cacheMediaForSession).toHaveBeenCalledTimes(1));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: label('chat.lightbox.close') }));
    });
    await act(async () => {
      rejectCache?.(new Error('cache failed'));
    });
    await waitFor(() => expect(screen.getByRole('alertdialog')).toBeTruthy());
    expect(onClose).not.toHaveBeenCalled();
    expect(committedPaths('stroke')).toHaveLength(1);
  } finally {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  }
});

// 测试价值
// - 生产入口与可观察结果：HTTP 图 A 发送在途时宿主请求 B，随后按 Close；最新关闭意图
//   必须取消旧换图请求，发送成功后关闭 A，不留 pendingSourceRef 卡住浮窗。
// - Bug／规则依据：#11952 follow-up review PRRT_kwDOTgdRUs7AK-T-。
// - 现有覆盖缺口：busy close 回归只覆盖无换图请求，未覆盖 close 覆盖 navigation intent。
// - 最小失败输入：A 发送挂起缓存 -> 请求 B -> 点 Close -> 缓存完成；修复前 onClose 不触发。
// - tier：unit；复用现有 jsdom 文件，单独运行低于 5s。
it('closes after a busy send when close supersedes a host retarget', async () => {
  const HTTP_A = 'https://example.test/retarget-close-a.png';
  const HTTP_B = 'https://example.test/retarget-close-b.png';
  let resolveCache: ((meta: {
    name: string;
    ext: string;
    size: number;
    mimeType: string;
    url: string;
  }) => void) | undefined;
  const cacheMediaForSession = vi.fn(
    () =>
      new Promise<{
        name: string;
        ext: string;
        size: number;
        mimeType: string;
        url: string;
      }>((resolve) => {
        resolveCache = resolve;
      }),
  );
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { cacheMediaForSession },
  });
  const onClose = vi.fn();
  const onSourceChangeCancelled = vi.fn();
  function Host() {
    const [src, setSrc] = useState(HTTP_A);
    return (
      <ConfirmDialogProvider>
        <ChatSessionFileProvider
          value={{ sessionId: 'task', workingDir: '/repo', origin: { kind: 'local' } }}
        >
          <button type="button" onClick={() => setSrc(HTTP_B)}>open B</button>
          <ImageLightbox
            src={src}
            filename="retarget-close.png"
            onClose={onClose}
            onSourceChangeCancelled={(displayed) => {
              onSourceChangeCancelled(displayed);
              setSrc(displayed.src);
            }}
          />
        </ChatSessionFileProvider>
      </ConfirmDialogProvider>
    );
  }
  try {
    render(<Host />);
    loadImage(lightboxImage());
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: label('chat.media.sendToChat') }));
    });
    await waitFor(() => expect(cacheMediaForSession).toHaveBeenCalledTimes(1));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'open B' }));
    });
    expect(lightboxImage().getAttribute('src')).toBe(HTTP_A);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: label('chat.lightbox.close') }));
    });
    await act(async () => {
      resolveCache?.({
        name: 'retarget-close-a.png',
        ext: '.png',
        size: 1,
        mimeType: 'image/png',
        url: HTTP_A,
      });
    });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1), { timeout: 1000 });
    expect(onSourceChangeCancelled).toHaveBeenCalledWith(
      expect.objectContaining({ src: HTTP_A }),
    );
    expect(lightboxImage().getAttribute('src')).toBe(HTTP_A);
    expect(cacheMediaForSession).toHaveBeenCalledTimes(1);
  } finally {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  }
});

// 测试价值
// - 生产入口与可观察结果：图片发送完成写入附件前先 flush 输入框实时草稿，
//   不把 120ms 防抖前的旧文本重新广播回编辑器。
// - Bug／规则依据：#11952 round 70 review PRRT_kwDOTgdRUs7ALTV8。
// - 现有覆盖缺口：发送回归只覆盖附件与关闭意图，未覆盖背景输入框的实时文本。
// - 最小失败输入：旧草稿 + 注册 live text flusher -> 挂起并释放图片缓存；修复前旧文本胜出。
// - tier：unit；复用现有 jsdom 文件，单独运行低于 5s。
it('flushes live composer text before publishing a cached image', async () => {
  const SESSION = 'flush-image-send';
  const HTTP_SRC = 'https://example.test/flush-composer.png';
  const baseDraft = {
    text: plainTextToTiptapDoc('old text'),
    attachments: [],
    quotes: [],
    browserComments: [],
  };
  saveDraft(SESSION, baseDraft);
  const unregister = registerDraftFlush(SESSION, () => {
    saveDraft(SESSION, { ...baseDraft, text: plainTextToTiptapDoc('live text') });
  });
  let resolveCache: ((meta: {
    name: string;
    ext: string;
    size: number;
    mimeType: string;
    url: string;
  }) => void) | undefined;
  const cacheMediaForSession = vi.fn(
    () =>
      new Promise<{
        name: string;
        ext: string;
        size: number;
        mimeType: string;
        url: string;
      }>((resolve) => {
        resolveCache = resolve;
      }),
  );
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { cacheMediaForSession },
  });
  try {
    render(
      <ConfirmDialogProvider>
        <ChatSessionFileProvider
          value={{ sessionId: SESSION, workingDir: '/repo', origin: { kind: 'local' } }}
        >
          <ImageLightbox src={HTTP_SRC} filename="flush-composer.png" onClose={vi.fn()} />
        </ChatSessionFileProvider>
      </ConfirmDialogProvider>,
    );
    loadImage(lightboxImage());
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: label('chat.media.sendToChat') }));
    });
    await waitFor(() => expect(cacheMediaForSession).toHaveBeenCalledTimes(1));
    await act(async () => {
      resolveCache?.({
        name: 'flush-composer.png',
        ext: '.png',
        size: 1,
        mimeType: 'image/png',
        url: HTTP_SRC,
      });
    });
    await waitFor(() =>
      expect(getDraft(SESSION)?.text).toEqual(plainTextToTiptapDoc('live text')),
    );
    expect(getDraft(SESSION)?.attachments).toHaveLength(1);
  } finally {
    unregister();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  }
});

// 测试价值
// - 生产入口与可观察结果：直接内容分支的父草稿被另一编辑器清空后，本编辑器继续落笔只发布
//   新笔迹，不把冻结的旧基线重新写回父草稿。
// - Bug／规则依据：#11952 round 62 review PRRT_kwDOTgdRUs7AH9kw。
// - 现有覆盖缺口：清空草稿测试只覆盖附件集合路径；直接内容仍回退到 opening strokes。
// - 最小失败输入：直接预览带一笔基线 -> 父草稿变 undefined -> 画新一笔；修复前写回两笔。
// - tier：unit；复用现有 jsdom 文件，单独运行低于 5s。
it('treats a cleared live direct draft as empty strokes', async () => {
  const baseline: Stroke[] = [{ points: [{ x: 0.2, y: 0.2 }, { x: 0.4, y: 0.4 }] }];
  const onDraftChange = vi.fn();
  function Host() {
    const [strokes, setStrokes] = useState<Stroke[] | undefined>(baseline);
    return (
      <ConfirmDialogProvider>
        <button type="button" onClick={() => setStrokes(undefined)}>
          clear draft
        </button>
        <ImageLightbox
          src={SRC}
          onClose={vi.fn()}
          initialStrokes={strokes}
          annotationEdit={{
            initialStrokes: strokes,
            onDraftChange,
            onSave: vi.fn(),
          }}
        />
      </ConfirmDialogProvider>
    );
  }
  render(<Host />);
  loadImage(lightboxImage());
  openAnnotate();
  expect(committedPaths('stroke')).toHaveLength(1);
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'clear draft' }));
  });
  drawStroke({ x: 10, y: 10 }, { x: 50, y: 50 });
  await waitFor(() => expect(onDraftChange).toHaveBeenCalled());
  expect(onDraftChange.mock.calls.at(-1)?.[0].strokes).toHaveLength(1);
});

// 测试价值
// - 生产入口与可观察结果：集合图片 A 的发送在途时排队 B 后又重新选择 A，操作完成后 A 保持显示；
//   最新选择覆盖旧的排队意图，重复的 leave settle 不重放 B。
// - Bug／规则依据：#11952 round 62 review PRRT_kwDOTgdRUs7AH9ky。
// - 现有覆盖缺口：busy 重放用例验证 B 会被重放，但没有覆盖重选当前项取消排队。
// - 最小失败输入：A 发送挂起 -> 排队 B -> 重选 A -> 发送完成；修复前仍跳到 B。
// - tier：unit；复用现有 jsdom 文件，单独运行低于 5s。
it('cancels queued collection navigation when the current item is reselected', async () => {
  const HTTP_A = 'https://example.test/reselect-a.png';
  const HTTP_B = 'https://example.test/reselect-b.png';
  let resolveCache: ((meta: {
    name: string;
    ext: string;
    size: number;
    mimeType: string;
    url: string;
  }) => void) | undefined;
  const cacheMediaForSession = vi.fn(
    () =>
      new Promise<{
        name: string;
        ext: string;
        size: number;
        mimeType: string;
        url: string;
      }>((resolve) => {
        resolveCache = resolve;
      }),
  );
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { cacheMediaForSession },
  });
  const onClose = vi.fn();
  const items: AttachmentCollectionItem[] = [
    { id: 'a', name: 'a.png', source: HTTP_A, kind: 'image', media: true, image: {} },
    { id: 'b', name: 'b.png', source: HTTP_B, kind: 'image', media: true, image: {} },
  ];
  function SelectProbe() {
    const collection = useContext(ActivePreviewCollection);
    return (
      <>
        <button type="button" onClick={() => collection?.select(1)}>
          queue B
        </button>
        <button type="button" onClick={() => collection?.select(0)}>
          reselect A
        </button>
      </>
    );
  }
  try {
    render(
      <ConfirmDialogProvider>
        <ChatSessionFileProvider
          value={{ sessionId: 'task', workingDir: '/repo', origin: { kind: 'local' } }}
        >
          <AttachmentCollectionPreview
            items={items}
            source={HTTP_A}
            onClose={onClose}
            initial={(imageProps) => (
              <>
                <ImageLightbox src={HTTP_A} {...imageProps} onClose={onClose} />
                <SelectProbe />
              </>
            )}
          />
        </ChatSessionFileProvider>
      </ConfirmDialogProvider>,
    );
    loadImage(lightboxImage());
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: label('chat.media.sendToChat') }));
    });
    await waitFor(() => expect(cacheMediaForSession).toHaveBeenCalledTimes(1));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'queue B' }));
      fireEvent.click(screen.getByRole('button', { name: 'reselect A' }));
    });
    expect(lightboxImage().getAttribute('src')).toBe(HTTP_A);
    await act(async () => {
      resolveCache?.({
        name: 'a.png',
        ext: '.png',
        size: 1,
        mimeType: 'image/png',
        url: HTTP_A,
      });
    });
    await waitFor(() => expect(lightboxImage().getAttribute('src')).toBe(HTTP_A));
    expect(onClose).not.toHaveBeenCalled();
    expect(cacheMediaForSession).toHaveBeenCalledTimes(1);
  } finally {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  }
});
