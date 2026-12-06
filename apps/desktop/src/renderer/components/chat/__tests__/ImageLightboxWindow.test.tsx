// @vitest-environment jsdom
/**
 * ImageLightbox 非模态浮窗的 DOM 行为与几何边界。
 *
 * 测试价值
 * - 生产入口与可观察结果：挂载真实 ImageLightbox / AttachmentCollectionPreview /
 *   useImagePreviewWindow 纯几何入口，断言无遮罩、无滚动锁、标题栏拖动移动整个浮窗、
 *   停靠/调整尺寸改变面板矩形、Esc 与关闭按钮仍工作、放大后图片内容仍走 pan；
 *   换图后显示新源、重操作浮窗后键盘焦点归位、Esc 只关最上层、集合方向键不抢背景；
 *   混合集合从图片切到文档后清除旧图片面板的键盘范围；激活层同时取得最高叠放层级；
 *   指针操作普通控件或阻止原生聚焦的标注控件时，键盘焦点进入对应浮窗；
 *   背景输入框的 Esc 仍关闭前景浮窗，按键连发不会连带关闭下一层。
 * - Bug／规则依据：用户 2026-11-20 报告「预览窗无法拖动且盖住主要对话区域」；
 *   #11952 review threads 指出复用浮窗换图、键盘焦点归属、多浮窗 Esc 与集合方向键
 *   的对称路径；后续 thread 指出混合集合卸载时 scopeRef 清理失效。
 * - 现有覆盖缺口：chatMediaLightboxFocus / ImageLightboxAnnotate 只覆盖焦点、标注和
 *   图片点击；没有覆盖浮窗位置、非模态背景交互、视口边界、换源、多浮窗叠放，
 *   也没有覆盖图片切到非图片查看器后共享集合键盘范围的生命周期。
 * - 最小失败输入：1280×800 视口打开一张图；标题栏 pointerdown→pointermove→pointerup；
 *   320×600 视口或超出视口的 resize 位移；rerender 换 src；背景焦点按方向键；
 *   两个浮窗同时挂载后按一次 Escape；图片→文档混合集合切换后在文档焦点按方向键。
 * - tier：unit（进程内 DOM，无真实 I/O；仅文档查看器用最小替身隔离文件 I/O）。
 * - 实测耗时：单独运行 5.12s 墙钟（Vitest：transform 1.68s / setup 31ms /
 *   collect 2.49s / tests 1.82s / environment 441ms）。略超 5s 的原因是真实 Desktop
 *   jsdom + i18n + Radix Tooltip 生产组件收集成本；19 条用例合并在同一文件，未再新增小文件。
 */

import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import { activateLightboxLayer } from '@/lib/lightboxLayer';
import { ImageLightbox } from '@/components/chat/ImageLightbox';
import {
  AttachmentCollectionContext,
  type AttachmentCollectionItem,
} from '@/components/chat/AttachmentCollectionContext';
import {
  clampPreviewRect,
  dockPreviewRect,
  resizePreviewRect,
} from '@/components/chat/imagePreviewWindow';

// Only the document viewer is stubbed: collection routing, the real image
// preview and the shared keyboard listener remain production code.
vi.mock('../TextLightbox', async () => {
  const { createElement } = await import('react');
  return {
    TextLightbox: ({ fileName }: { fileName: string }) =>
      createElement(
        'div',
        { 'data-lightbox-layer': '', role: 'dialog', 'aria-label': fileName },
        createElement('button', { type: 'button' }, 'document control'),
      ),
  };
});

const SRC = 'cindy-media://blobs/source.png';
const NEXT_SRC = 'cindy-media://blobs/next.png';

function panel(): HTMLElement {
  const node = document.body.querySelector<HTMLElement>('[data-lightbox-layer]');
  if (!node) throw new Error('image preview panel missing');
  return node;
}

function panels(): HTMLElement[] {
  return Array.from(document.body.querySelectorAll<HTMLElement>('[data-lightbox-layer]'));
}

function previewImage(): HTMLImageElement {
  const node = document.body.querySelector<HTMLImageElement>('img[alt=""]');
  if (!node) throw new Error('preview image missing');
  return node;
}

function dragHandle(): HTMLElement {
  const node = document.body.querySelector<HTMLElement>('[data-preview-drag-handle]');
  if (!node) throw new Error('preview drag handle missing');
  return node;
}

function imageSurface(): HTMLElement {
  const image = document.body.querySelector<HTMLImageElement>('img[alt=""]');
  const surface = image?.parentElement;
  if (!surface) throw new Error('image transform container missing');
  return surface;
}

function renderLightbox(onClose = vi.fn()) {
  const view = render(
    <>
      <div data-scroll-container="" style={{ overflowY: 'auto' }}>
        背景消息：请对照图片与这段文字。
      </div>
      <ImageLightbox src={SRC} onClose={onClose} />
    </>,
  );
  return { ...view, onClose };
}

function flushFrame(): Promise<void> {
  return act(async () => {
    await new Promise<void>((resolve) => {
      if (typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(() => resolve());
      } else {
        setTimeout(resolve, 0);
      }
    });
    await Promise.resolve();
  });
}

function pointerGesture(
  start: { x: number; y: number },
  end: { x: number; y: number },
  target: HTMLElement | Window = window,
) {
  fireEvent.pointerDown(target === window ? dragHandle() : target, {
    pointerId: 3,
    button: 0,
    buttons: 1,
    clientX: start.x,
    clientY: start.y,
  });
  fireEvent.pointerMove(window, {
    pointerId: 3,
    buttons: 1,
    clientX: end.x,
    clientY: end.y,
  });
  fireEvent.pointerUp(window, {
    pointerId: 3,
    buttons: 0,
    clientX: end.x,
    clientY: end.y,
  });
}

const viewportDescriptors = {
  width: Object.getOwnPropertyDescriptor(window, 'innerWidth'),
  height: Object.getOwnPropertyDescriptor(window, 'innerHeight'),
};

beforeEach(() => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 });
  Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 800 });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  if (viewportDescriptors.width) Object.defineProperty(window, 'innerWidth', viewportDescriptors.width);
  if (viewportDescriptors.height) Object.defineProperty(window, 'innerHeight', viewportDescriptors.height);
});

describe('ImageLightbox non-modal window', () => {
  it('opens as a right-docked non-modal panel without a scrim or background scroll lock', () => {
    renderLightbox();
    const node = panel();
    expect(document.body.querySelector('[data-preview-scrim]')).toBeNull();
    expect(node.getAttribute('aria-modal')).toBe('false');
    expect(node.getAttribute('data-preview-window-mode')).toBe('right');
    expect(Number.parseFloat(node.style.left)).toBeGreaterThan(1280 * 0.45);
    const scroller = document.body.querySelector<HTMLElement>('[data-scroll-container]');
    expect(scroller?.style.overflowY).toBe('auto');
    expect(screen.getByText(/背景消息/).textContent).toContain('对照图片');
    expect(screen.getByRole('button', { name: i18n.t('chat.lightbox.close') })).toBeTruthy();
  });

  it('drags the whole panel from the header while panned image content stays independent', async () => {
    const { onClose } = renderLightbox();
    const node = panel();
    const initialLeft = node.style.left;

    // Zoom first: the existing content drag must remain a transform translate, not a window move.
    fireEvent.keyDown(node, { key: '+' });
    const surface = imageSurface();
    expect(surface.style.transform).toContain('scale(');
    expect(surface.style.transform).not.toContain('scale(1)');
    const beforePan = surface.style.transform;
    fireEvent.mouseDown(surface, { button: 0, clientX: 300, clientY: 300 });
    fireEvent.mouseMove(window, { clientX: 340, clientY: 330 });
    fireEvent.mouseUp(window);
    expect(surface.style.transform).not.toBe(beforePan);
    expect(surface.style.transform).toContain('translate(');

    pointerGesture({ x: 200, y: 60 }, { x: 80, y: 140 });
    await flushFrame();

    expect(panel().style.left).not.toBe(initialLeft);
    expect(document.body.querySelector('[data-lightbox-layer]')).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('docks left and resizes within the viewport', async () => {
    renderLightbox();
    fireEvent.click(screen.getByRole('button', { name: 'Dock preview left' }));
    const node = panel();
    expect(node.getAttribute('data-preview-window-mode')).toBe('left');
    expect(Number.parseFloat(node.style.left)).toBeLessThanOrEqual(20);

    const beforeWidth = Number.parseFloat(node.style.width);
    const beforeHeight = Number.parseFloat(node.style.height);
    const resize = document.body.querySelector<HTMLElement>('[data-preview-resize-handle="se"]');
    expect(resize).not.toBeNull();
    pointerGesture({ x: 400, y: 700 }, { x: 320, y: 640 }, resize!);
    await flushFrame();
    const after = panel();
    expect(Number.parseFloat(after.style.width)).toBeLessThan(beforeWidth);
    expect(Number.parseFloat(after.style.height)).toBeLessThan(beforeHeight);
    expect(after.getAttribute('data-preview-window-mode')).toBe('free');
    expect(Number.parseFloat(after.style.left)).toBeGreaterThanOrEqual(0);
    expect(Number.parseFloat(after.style.left) + Number.parseFloat(after.style.width)).toBeLessThanOrEqual(1280);
  });

  it('does not close on a background click but still closes with Esc', async () => {
    const { onClose } = renderLightbox();
    fireEvent.click(document.body);
    expect(onClose).not.toHaveBeenCalled();
    expect(panel()).not.toBeNull();

    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1), { timeout: 1000 });
  });

  // 测试价值
  // - 生产入口与可观察结果：焦点在背景 ChatInput 可编辑控件时，一次 Esc 仍由前景
  //   图片浮窗消费并关闭；其它快捷键不抢背景输入。
  // - Bug／规则依据：#11952 round 37 review PRRT_kwDOTgdRUs6-XeXm；
  //   docs/design-rules/attachment-preview.md「背景焦点仍可操作对话」与「Esc 关闭浮窗」。
  // - 现有覆盖缺口：既有 Esc 测试只从 document 或浮窗内部触发，未覆盖可编辑目标
  //   被顶层 editable 过滤提前 return 的路径。
  // - 最小失败输入：打开图片 + 聚焦 textarea + 按一次 Esc；修复前 onClose 不调用。
  // - tier：unit；合并进现有 jsdom 文件，单独运行沿用 5.12s 收集预算。
  it('closes the preview with Escape from a background editable control', async () => {
    const onClose = vi.fn();
    render(
      <>
        <textarea aria-label="background composer" />
        <ImageLightbox src={SRC} onClose={onClose} />
      </>,
    );
    const composer = screen.getByRole('textbox', { name: 'background composer' });
    composer.focus();
    fireEvent.keyDown(composer, { key: 'Escape' });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1), { timeout: 1000 });
  });

  // 测试价值
  // - 生产入口与可观察结果：两个图片浮窗同时存在时，按住一次 Esc 的后续 repeat
  //   keydown 不会在前一层退场后继续关闭下一层。
  // - Bug／规则依据：#11952 round 37 review PRRT_kwDOTgdRUs6-XeXw；
  //   docs/design-rules/attachment-preview.md「Esc 只由最上层消费」。
  // - 现有覆盖缺口：既有「closes only the foreground preview」只派发一次 keydown，
  //   defaultPrevented 能隔离同一事件但挡不住后续按键连发。
  // - 最小失败输入：两层浮窗 + Escape 后一层卸载 + repeat:true 的第二次 keydown；
  //   修复前第二层 onClose 也会执行。
  // - tier：unit；合并进现有 jsdom 文件，单独运行沿用 5.12s 收集预算。
  it('ignores repeated Escape events after the foreground preview closes', async () => {
    const firstClose = vi.fn();
    const secondClose = vi.fn();
    function Layers() {
      const [showFirst, setShowFirst] = React.useState(true);
      return (
        <>
          {showFirst ? (
            <ImageLightbox
              src={SRC}
              onClose={() => {
                setShowFirst(false);
                firstClose();
              }}
            />
          ) : null}
          <ImageLightbox src={NEXT_SRC} onClose={secondClose} />
        </>
      );
    }
    render(<Layers />);
    const [first] = panels();
    const firstSurface = imageSurface();
    fireEvent.mouseDown(firstSurface, { button: 0, clientX: 200, clientY: 200 });
    expect(first.hasAttribute('data-preview-active')).toBe(true);
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(firstClose).toHaveBeenCalledTimes(1), { timeout: 1000 });
    fireEvent.keyDown(document, { key: 'Escape', repeat: true });
    await act(async () => {
      // real-wait: one preview close animation must finish before asserting the repeat was ignored.
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
    expect(secondClose).not.toHaveBeenCalled();
  });

  it('closes with the header close button', async () => {
    const { onClose } = renderLightbox();
    fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.lightbox.close') }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1), { timeout: 1000 });
  });

  it('keeps dock and resize geometry inside a 320px viewport', () => {
    const viewport = { width: 320, height: 600 };
    const right = dockPreviewRect('right', viewport);
    expect(right.x).toBeGreaterThanOrEqual(0);
    expect(right.x + right.width).toBeLessThanOrEqual(viewport.width);
    expect(right.y + right.height).toBeLessThanOrEqual(viewport.height);

    const enlarged = resizePreviewRect(right, 'se', 1000, 1000, viewport);
    expect(enlarged.x + enlarged.width).toBeLessThanOrEqual(viewport.width);
    expect(enlarged.y + enlarged.height).toBeLessThanOrEqual(viewport.height);

    const clamped = clampPreviewRect({ x: -100, y: -100, width: 1000, height: 1000 }, viewport);
    expect(clamped.x).toBeGreaterThanOrEqual(0);
    expect(clamped.y).toBeGreaterThanOrEqual(40);
    expect(clamped.x + clamped.width).toBeLessThanOrEqual(viewport.width);
  });

  it('switches the reused preview when the host opens another image', async () => {
    const onClose = vi.fn();
    const view = render(
      <>
        <div data-scroll-container="" style={{ overflowY: 'auto' }}>背景消息</div>
        <ImageLightbox src={SRC} onClose={onClose} />
      </>,
    );
    expect(previewImage().getAttribute('src')).toBe(SRC);
    view.rerender(
      <>
        <div data-scroll-container="" style={{ overflowY: 'auto' }}>背景消息</div>
        <ImageLightbox src={NEXT_SRC} onClose={onClose} />
      </>,
    );
    await waitFor(() => expect(previewImage().getAttribute('src')).toBe(NEXT_SRC));
    expect(onClose).not.toHaveBeenCalled();
  });

  it('returns keyboard focus to the preview on image and titlebar gestures', () => {
    render(
      <>
        <input aria-label="background input" />
        <ImageLightbox src={SRC} onClose={vi.fn()} />
      </>,
    );
    const input = screen.getByRole('textbox', { name: 'background input' });
    const node = panel();

    input.focus();
    fireEvent.mouseDown(imageSurface(), { button: 0, clientX: 200, clientY: 200 });
    expect(document.activeElement).toBe(node);

    input.focus();
    fireEvent.pointerDown(dragHandle(), {
      pointerId: 9,
      button: 0,
      buttons: 1,
      clientX: 200,
      clientY: 60,
    });
    fireEvent.pointerUp(window, { pointerId: 9, buttons: 0, clientX: 200, clientY: 60 });
    expect(document.activeElement).toBe(panel());
  });

  // 测试价值
  // - 生产入口与可观察结果：背景输入框持有焦点时，真实 ImageLightbox 的普通底栏、
  //   标题栏交互按钮与 keepPointerFocus 标注按钮 pointerdown 后，键盘焦点进入对应浮窗；
  //   焦点已在浮窗内时不抢走当前控件焦点。
  // - Bug／规则依据：#11952 round 31 review PRRT_kwDOTgdRUs698_9e；
  //   docs/design-rules/attachment-preview.md「重新操作图片或标题栏把键盘焦点交还浮窗」。
  // - 现有覆盖缺口：手势与底栏激活测试只验证 data-preview-active，未覆盖
  //   PreviewButton 阻止原生聚焦后快捷键仍落到背景输入框的路径。
  // - 最小失败输入：背景 input 聚焦 -> pointerdown keepPointerFocus 撤销类按钮；
  //   修复前 activeElement 仍是背景 input。
  // - tier：unit；复用现有 jsdom 文件，定向套件实测低于 10s。
  it('brings keyboard focus into the preview when pointer-only controls are used', () => {
    render(
      <>
        <input aria-label="background input" />
        <ImageLightbox src={SRC} onClose={vi.fn()} autoAnnotate />
      </>,
    );
    const input = screen.getByRole('textbox', { name: 'background input' });
    const node = panel();
    const zoomIn = within(node).getByRole('button', {
      name: i18n.t('chat.mermaidLightbox.zoomIn'),
    });
    const dockLeft = within(node).getByRole('button', { name: 'Dock preview left' });
    const discardAnnotation = within(node).getByRole('button', {
      name: i18n.t('chat.media.annotateDiscard'),
    });

    for (const control of [zoomIn, dockLeft, discardAnnotation]) {
      input.focus();
      expect(document.activeElement).toBe(input);
      fireEvent.pointerDown(control, {
        pointerId: 19,
        button: 0,
        buttons: 1,
        clientX: 240,
        clientY: 700,
      });
      fireEvent.mouseDown(control, { button: 0 });
      expect(node.contains(document.activeElement)).toBe(true);
      expect(node.hasAttribute('data-preview-active')).toBe(true);
    }

    zoomIn.focus();
    fireEvent.pointerDown(discardAnnotation, {
      pointerId: 20,
      button: 0,
      buttons: 1,
      clientX: 240,
      clientY: 700,
    });
    fireEvent.mouseDown(discardAnnotation, { button: 0 });
    expect(document.activeElement).toBe(zoomIn);
  });

  it('closes only the foreground preview on Escape', async () => {
    const backgroundClose = vi.fn();
    const foregroundClose = vi.fn();
    render(
      <>
        <ImageLightbox src={SRC} onClose={backgroundClose} />
        <ImageLightbox src={NEXT_SRC} onClose={foregroundClose} />
      </>,
    );
    expect(panels()).toHaveLength(2);
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(foregroundClose).toHaveBeenCalledTimes(1), { timeout: 1000 });
    expect(backgroundClose).not.toHaveBeenCalled();
  });

  // 测试价值
  // - 生产入口与可观察结果：两个浮窗并存时，焦点或指针进入旧浮窗底栏会同步把
  //   data-preview-active 切回该层，快捷键与 Esc 作用于用户正在操作的浮窗。
  // - Bug／规则依据：#11952 round 29 review PRRT_kwDOTgdRUs694lbg；
  //   docs/design-rules/attachment-preview.md「Esc 只由最上层消费」。
  // - 现有覆盖缺口：既有激活测试只覆盖挂载与图片/标题栏手势，未覆盖底栏按钮和 Tab 焦点。
  // - 最小失败输入：B 为前景 -> Tab/点击 A 底栏缩放按钮；修复前 active 仍留在 B。
  // - tier：unit；复用现有 jsdom 文件，定向套件实测低于 10s。
  it('activates an older preview when focus or pointer enters its footer', () => {
    render(
      <>
        <ImageLightbox src={SRC} onClose={vi.fn()} />
        <ImageLightbox src={NEXT_SRC} onClose={vi.fn()} />
      </>,
    );
    const [older, newer] = panels();
    activateLightboxLayer(newer);
    expect(newer.hasAttribute('data-preview-active')).toBe(true);
    const footerButton = within(older).getByRole('button', {
      name: i18n.t('chat.mermaidLightbox.zoomOut'),
    });

    fireEvent.focus(footerButton);
    expect(older.hasAttribute('data-preview-active')).toBe(true);
    expect(newer.hasAttribute('data-preview-active')).toBe(false);

    activateLightboxLayer(newer);
    fireEvent.pointerDown(footerButton, {
      pointerId: 13,
      button: 0,
      buttons: 1,
      clientX: 240,
      clientY: 700,
    });
    expect(older.hasAttribute('data-preview-active')).toBe(true);
    expect(newer.hasAttribute('data-preview-active')).toBe(false);
  });

  // 测试价值
  // - 生产入口与可观察结果：拖动标题栏与调整尺寸手柄捕获指针；pointerup 落进 iframe
  //   后 lostpointercapture 收尾，后续 pointermove 不再移动/缩放浮窗。
  // - Bug／规则依据：#11952 round 15 review PRRT_kwDOTgdRUs66s5l5；
  //   docs/dev-rules/engineering-conventions.md §3.2。
  // - 现有覆盖缺口：既有用例只在父窗口派发 pointerup，没有覆盖 iframe 释放与失捕获路径。
  // - 最小失败输入：pointerdown 捕获指针 -> pointermove 改变矩形 -> lostpointercapture
  //   -> 再 pointermove；修复前手势不清空、矩形继续变化。
  // - tier：unit；复用现有 jsdom 文件，定向套件实测低于 10s。
  it.each(['header', 'resize'])('captures %s pointers and ends on lostpointercapture', async (kind) => {
    for (const method of ['setPointerCapture', 'releasePointerCapture', 'hasPointerCapture']) {
      if (!(method in HTMLElement.prototype)) {
        Object.defineProperty(HTMLElement.prototype, method, {
          configurable: true,
          writable: true,
          value: () => undefined,
        });
      }
    }
    const setPointerCapture = vi
      .spyOn(HTMLElement.prototype, 'setPointerCapture')
      .mockImplementation(() => undefined);
    vi.spyOn(HTMLElement.prototype, 'hasPointerCapture').mockImplementation(() => true);
    const releasePointerCapture = vi
      .spyOn(HTMLElement.prototype, 'releasePointerCapture')
      .mockImplementation(() => undefined);
    renderLightbox();
    const handle =
      kind === 'header'
        ? dragHandle()
        : document.querySelector<HTMLElement>('[data-preview-resize-handle]')!;
    expect(handle).toBeTruthy();
    fireEvent.pointerDown(handle, {
      pointerId: 7,
      button: 0,
      buttons: 1,
      clientX: 200,
      clientY: 60,
    });
    expect(setPointerCapture).toHaveBeenCalledWith(7);
    fireEvent.pointerMove(window, {
      pointerId: 7,
      buttons: 1,
      clientX: 160,
      clientY: 100,
    });
    await flushFrame();
    const stableRect = {
      left: panel().style.left,
      top: panel().style.top,
      width: panel().style.width,
      height: panel().style.height,
    };
    const lost = new Event('lostpointercapture');
    Object.defineProperty(lost, 'pointerId', { value: 7 });
    await act(async () => {
      fireEvent(window, lost);
    });
    expect(releasePointerCapture).toHaveBeenCalledWith(7);
    fireEvent.pointerMove(window, {
      pointerId: 7,
      buttons: 0,
      clientX: 40,
      clientY: 20,
    });
    await flushFrame();
    expect({
      left: panel().style.left,
      top: panel().style.top,
      width: panel().style.width,
      height: panel().style.height,
    }).toEqual(stableRect);
    setPointerCapture.mockRestore();
  });

  // 测试价值
  // - 生产入口与可观察结果：放大后的图片内容平移捕获指针；松手落在 iframe 后
  //   lostpointercapture 收尾，后续无按键移动不再改变图片 transform。
  // - Bug／规则依据：#11952 round 27 review PRRT_kwDOTgdRUs693GW0；
  //   docs/design-rules/attachment-preview.md「图片区放大后仍平移图片内容」。
  // - 现有覆盖缺口：标题栏与 resize 手柄已覆盖捕获，但图片内容 pan 仍走 mouse 事件。
  // - 最小失败输入：放大 -> pointerdown 捕获 -> pointermove -> lostpointercapture ->
  //   buttons=0 的 pointermove；修复前手势不清空、transform 继续变化。
  // - tier：unit；复用现有 jsdom 文件，定向套件实测低于 10s。
  it('captures image pan pointers and ends on lostpointercapture', async () => {
    for (const method of ['setPointerCapture', 'releasePointerCapture', 'hasPointerCapture']) {
      if (!(method in HTMLElement.prototype)) {
        Object.defineProperty(HTMLElement.prototype, method, {
          configurable: true,
          writable: true,
          value: () => undefined,
        });
      }
    }
    const setPointerCapture = vi
      .spyOn(HTMLElement.prototype, 'setPointerCapture')
      .mockImplementation(() => undefined);
    vi.spyOn(HTMLElement.prototype, 'hasPointerCapture').mockImplementation(() => true);
    const releasePointerCapture = vi
      .spyOn(HTMLElement.prototype, 'releasePointerCapture')
      .mockImplementation(() => undefined);
    renderLightbox();
    fireEvent.keyDown(panel(), { key: '+' });
    const surface = imageSurface();
    fireEvent.pointerDown(surface, {
      pointerId: 11,
      button: 0,
      buttons: 1,
      clientX: 300,
      clientY: 300,
    });
    expect(setPointerCapture).toHaveBeenCalledWith(11);
    fireEvent.pointerMove(window, {
      pointerId: 11,
      buttons: 1,
      clientX: 340,
      clientY: 330,
    });
    const stableTransform = surface.style.transform;
    expect(stableTransform).toContain('translate(');
    const lost = new Event('lostpointercapture');
    Object.defineProperty(lost, 'pointerId', { value: 11 });
    await act(async () => {
      fireEvent(window, lost);
    });
    expect(releasePointerCapture).toHaveBeenCalledWith(11);
    fireEvent.pointerMove(window, {
      pointerId: 11,
      buttons: 0,
      clientX: 500,
      clientY: 500,
    });
    expect(surface.style.transform).toBe(stableTransform);
    setPointerCapture.mockRestore();
  });

  it('keeps collection arrow keys inside the non-modal preview focus scope', async () => {
    const items: AttachmentCollectionItem[] = [
      { id: 'first', name: 'first.png', source: SRC, kind: 'image', media: true },
      { id: 'second', name: 'second.png', source: NEXT_SRC, kind: 'image', media: true },
    ];
    render(
      <AttachmentCollectionContext.Provider value={items}>
        <button type="button">background control</button>
        <ImageLightbox src={SRC} onClose={vi.fn()} />
      </AttachmentCollectionContext.Provider>,
    );
    expect(previewImage().getAttribute('src')).toBe(SRC);

    const background = screen.getByRole('button', { name: 'background control' });
    background.focus();
    fireEvent.keyDown(background, { key: 'ArrowRight' });
    expect(previewImage().getAttribute('src')).toBe(SRC);

    const node = panels().at(-1)!;
    node.focus();
    fireEvent.keyDown(node, { key: 'ArrowRight' });
    await waitFor(() => expect(previewImage().getAttribute('src')).toBe(NEXT_SRC));
  });

  it('clears the image keyboard scope after a mixed collection switches to a document', async () => {
    const items: AttachmentCollectionItem[] = [
      { id: 'first', name: 'first.png', source: SRC, kind: 'image', media: true },
      { id: 'second', name: 'second.txt', source: '/second.txt', kind: 'text' },
    ];
    render(
      <AttachmentCollectionContext.Provider value={items}>
        <ImageLightbox src={SRC} onClose={vi.fn()} />
      </AttachmentCollectionContext.Provider>,
    );
    const imagePanel = panels().at(-1)!;
    imagePanel.focus();
    fireEvent.keyDown(imagePanel, { key: 'ArrowRight' });
    await screen.findByRole('dialog', { name: 'second.txt' });

    const documentControl = screen.getByRole('button', { name: 'document control' });
    documentControl.focus();
    fireEvent.keyDown(documentControl, { key: 'ArrowLeft' });
    await waitFor(() => expect(previewImage().getAttribute('src')).toBe(SRC));
  });

  it('lets a reactivated older preview own shortcuts and Escape', async () => {
    const firstClose = vi.fn();
    const secondClose = vi.fn();
    render(
      <>
        <ImageLightbox src={SRC} onClose={firstClose} />
        <ImageLightbox src={NEXT_SRC} onClose={secondClose} />
      </>,
    );
    const [first, second] = panels();
    const firstSurface = first.querySelector<HTMLElement>('img[alt=""]')?.parentElement;
    const secondSurface = second.querySelector<HTMLElement>('img[alt=""]')?.parentElement;
    expect(firstSurface && secondSurface).toBeTruthy();

    fireEvent.mouseDown(firstSurface!, { button: 0, clientX: 200, clientY: 200 });
    expect(first.hasAttribute('data-preview-active')).toBe(true);
    expect(Number(first.style.zIndex)).toBeGreaterThan(Number(second.style.zIndex));
    const secondTransform = secondSurface!.style.transform;
    fireEvent.keyDown(first, { key: '+' });
    expect(firstSurface!.style.transform).not.toBe(secondSurface!.style.transform);
    expect(secondSurface!.style.transform).toBe(secondTransform);

    fireEvent.keyDown(first, { key: 'Escape' });
    await waitFor(() => expect(firstClose).toHaveBeenCalledTimes(1), { timeout: 1000 });
    expect(secondClose).not.toHaveBeenCalled();
  });

  it('does not close a newer preview from an older close animation', async () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    const view = render(<ImageLightbox src={SRC} onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.lightbox.close') }));
    view.rerender(<ImageLightbox src={NEXT_SRC} onClose={onClose} />);
    expect(previewImage().getAttribute('src')).toBe(NEXT_SRC);
    await act(async () => {
      vi.advanceTimersByTime(250);
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('lets a newer mounted layer supersede an activated older preview', async () => {
    vi.useFakeTimers();
    const firstClose = vi.fn();
    const secondClose = vi.fn();
    render(
      <>
        <ImageLightbox src={SRC} onClose={firstClose} />
        <ImageLightbox src={NEXT_SRC} onClose={secondClose} />
      </>,
    );
    const [first] = panels();
    const firstSurface = first.querySelector<HTMLElement>('img[alt=""]')?.parentElement;
    expect(firstSurface).toBeTruthy();
    fireEvent.mouseDown(firstSurface!, { button: 0, clientX: 200, clientY: 200 });
    expect(first.hasAttribute('data-preview-active')).toBe(true);

    const newer = document.createElement('div');
    newer.setAttribute('data-lightbox-layer', '');
    document.body.append(newer);
    try {
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(Number(newer.style.zIndex)).toBeGreaterThan(Number(first.style.zIndex));
      await act(async () => {
        vi.advanceTimersByTime(250);
      });
      expect(firstClose).not.toHaveBeenCalled();
      expect(secondClose).not.toHaveBeenCalled();
    } finally {
      newer.remove();
    }
  });
});
