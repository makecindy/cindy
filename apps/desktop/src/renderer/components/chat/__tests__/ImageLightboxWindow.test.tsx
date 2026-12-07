// @vitest-environment jsdom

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
