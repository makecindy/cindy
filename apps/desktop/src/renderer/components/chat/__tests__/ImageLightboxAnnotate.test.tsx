// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { ChatSessionFileProvider } from '@/components/chat/ChatSessionFileContext';
import { AttachmentCollectionPreview } from '@/components/chat/AttachmentCollection';
import {
  galleryImagePreviewItem,
  ImageGalleryContext,
  type GalleryImage,
} from '@/components/chat/ImageGalleryContext';
import { LargeImageDetail, visibleDetails } from '@/components/chat/LargeImageDetail';
import { ImageLightbox } from '@/components/chat/ImageLightbox';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { toast } from '@/lib/toast';
import { NEW_MAKER_DRAFT_KEY } from '@/features/cc-agent/newMakerDraftKeys';
import {
  makeProjectDraftRightSidebarSessionId,
  setDraftRightSidebarComposerKey,
} from '@/features/cc-agent/newMakerDraftRightSidebar';
import {
  clearDraft,
  getDraft,
  hasPendingDraftAttachments,
  moveDraftToSession,
  plainTextToTiptapDoc,
  saveDraft,
  setComposerDraftOwner,
} from '@/lib/composerDraftStore';

const SRC = 'cindy-media://blobs/source.png';

type Stroke = { points: Array<{ x: number; y: number }> };

function label(key: string): string {
  return i18n.t(key);
}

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
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('ImageLightbox annotate mode', () => {
  it('opens a loaded ordinary thumbnail directly without a size request or detail preview', () => {
    const readImagePreviewSize = vi.fn();
    vi.stubGlobal('electronAPI', { ...window.electronAPI, readImagePreviewSize });
    const src = 'cindy-media://blobs/' + 'c'.repeat(64) + '.png';
    render(<ImageLightbox src={src} composerThumbnailSize={{ width: 200, height: 100 }} onClose={vi.fn()} />);
    expect(lightboxImage().getAttribute('src')).toBe(src);
    loadImage(lightboxImage());
    expect(readImagePreviewSize).not.toHaveBeenCalled();
    expect(lightboxImage().style.width).toBe('200px');
  });

  it.each([
    [4096, 4095, ''],
    [4096, 4096, '?composer-preview=fit'],
    [4096, 4097, '?composer-preview=fit'],
    [4000, 7500, '?composer-preview=fit'],
  ] as const)('opens the correct source for a %ix%i image after probing its dimensions', async (width, height, query) => {
    const readImagePreviewSize = vi.fn(async () => ({ width, height }));
    vi.stubGlobal('electronAPI', { ...window.electronAPI, readImagePreviewSize });
    const src = 'cindy-media://blobs/' + 'b'.repeat(64) + '.jpg';
    render(<ImageLightbox src={src} onClose={vi.fn()} />);
    await waitFor(() => expect(lightboxImage().getAttribute('src')).toBe(src + query));
  });

  it('opens the image menu when the hit falls in a detail cutout', async () => {
    const readImagePreviewSize = vi.fn(async () => ({ width: 4096, height: 4096 }));
    vi.stubGlobal('electronAPI', { ...window.electronAPI, readImagePreviewSize });
    const src = 'cindy-media://blobs/' + 'b'.repeat(64) + '.png';
    render(<ImageLightbox src={src} onClose={vi.fn()} />);
    await waitFor(() => expect(lightboxImage().getAttribute('src')).toBe(src + '?composer-preview=fit'));
    loadImage(lightboxImage());
    fireEvent.contextMenu(lightboxImage().parentElement!, { clientX: 50, clientY: 80 });
    expect(await screen.findByText(label('chat.media.copyImage'))).toBeTruthy();
  });

  it('never mounts the original while probing a huge image and saves marks in original coordinates', async () => {
    const read = Promise.withResolvers<{ width: number; height: number }>();
    const readImagePreviewSize = vi.fn(() => read.promise);
    vi.stubGlobal('electronAPI', { ...window.electronAPI, readImagePreviewSize });
    const src = 'cindy-media://blobs/' + 'd'.repeat(64) + '.jpg';
    const onSave = vi.fn();
    render(<ImageLightbox src={src} annotationEdit={{ onSave }} onClose={vi.fn()} />);
    expect(lightboxImage().getAttribute('src')).toBeNull();
    const imageSize = { width: 16000, height: 8000 };
    await act(async () => read.resolve(imageSize));
    expect(lightboxImage().getAttribute('src')).toBe(src + '?composer-preview=fit');
    loadImage(lightboxImage());
    openAnnotate();
    drawStroke({ x: 20, y: 20 }, { x: 100, y: 50 });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: label('chat.media.annotateSave') }));
    });
    expect(onSave).toHaveBeenCalledWith({
      imageSize,
      strokes: [{ points: [{ x: 0.1, y: 0.2 }, { x: 0.5, y: 0.5 }] }],
    });
  });

  function detailView() {
    vi.useFakeTimers();
    const image = document.createElement('img');
    const overlay = document.createElement('div');
    const size = { width: 12884, height: 23635 };
    const viewport = { width: 1280, height: 800 };
    const source = 'cindy-media://blobs/' + 'e'.repeat(64) + '.jpg';
    const read = vi.spyOn(image, 'getBoundingClientRect').mockReturnValue({ ...size, left: -1024, top: -4096 } as DOMRect);
    vi.spyOn(overlay, 'getBoundingClientRect').mockReturnValue({ ...viewport, left: 0, top: 0 } as DOMRect);
    const props = {
      source, size, viewport, image: { current: image }, overlay: { current: overlay },
      scale: 4, translate: { x: 0, y: 0 }, dragging: false,
    };
    return { image, props, read };
  }

  it('waits until zoom settles and drops pending work when dragging or closing', () => {
    const { props, read } = detailView();
    const view = render(<LargeImageDetail {...props} />);
    act(() => vi.advanceTimersByTime(120));
    view.rerender(<LargeImageDetail {...props} scale={6} />);
    act(() => vi.advanceTimersByTime(149));
    expect(read).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(view.container.querySelector('img')?.getAttribute('src')).toBe(props.source + '?composer-preview=detail-0-2-8-3-2');
    view.rerender(<LargeImageDetail {...props} dragging />);
    expect(view.container.querySelector('img')).toBeNull();
    view.rerender(<LargeImageDetail {...props} />);
    view.unmount();
    act(() => vi.advanceTimersByTime(200));
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('measures the final zoom after a slow transform and drops superseded measurements', async () => {
    const { props, image, read } = detailView();
    const container = document.createElement('div');
    container.append(image);
    const first = Promise.withResolvers<void>();
    const next = Promise.withResolvers<void>();
    Object.defineProperty(container, 'getAnimations', {
      value: vi.fn()
        .mockReturnValueOnce([{ transitionProperty: 'transform', finished: first.promise }])
        .mockReturnValueOnce([{ transitionProperty: 'transform', finished: next.promise }]),
    });
    const view = render(<LargeImageDetail {...props} />);
    act(() => vi.advanceTimersByTime(150));
    expect(read).not.toHaveBeenCalled();
    view.rerender(<LargeImageDetail {...props} scale={6} />);
    act(() => vi.advanceTimersByTime(150));
    await act(async () => first.resolve());
    expect(read).not.toHaveBeenCalled();
    await act(async () => next.resolve());
    expect(read).toHaveBeenCalledTimes(1);
    expect(view.container.querySelector('img')?.src).toContain('detail-0-2-8-3-2');
  });

  it('does not clip the opaque JPEG base when the detail loads', () => {
    const { image, props } = detailView();
    const view = render(<LargeImageDetail {...props} />);
    act(() => vi.advanceTimersByTime(150));
    fireEvent.load(view.container.querySelector('img')!);
    expect(image.style.clipPath).toBeFalsy();
    expect(view.container.querySelector('img')?.style.visibility).toBe('visible');
  });

  it.each(['png', 'webp'])('cuts out the base only after each %s tile loads and restores it on drag and close', extension => {
    const { image, props } = detailView();
    props.source = props.source.replace('.jpg', '.' + extension);
    const viewport = { width: 3840, height: 800 };
    vi.mocked(props.overlay.current.getBoundingClientRect).mockReturnValue({ ...viewport, left: 0, top: 0 } as DOMRect);
    const view = render(<LargeImageDetail {...props} viewport={viewport} />);
    act(() => vi.advanceTimersByTime(150));
    const tile = view.container.querySelector('img')!;
    expect(tile.style.visibility).toBe('hidden');
    expect(image.style.clipPath).toBeFalsy();
    fireEvent.load(tile);
    expect(tile.style.visibility).toBe('visible');
    expect(image.style.clipPath).toContain('polygon(evenodd,');
    expect(image.style.clipPath.split(', ')).toHaveLength(12);
    const second = view.container.querySelectorAll('img')[1];
    expect(second.style.visibility).toBe('hidden');
    fireEvent.load(second);
    expect(image.style.clipPath.split(', ')).toHaveLength(18);
    view.rerender(<LargeImageDetail {...props} dragging />);
    expect(image.style.clipPath).toBeFalsy();
    view.rerender(<LargeImageDetail {...props} />);
    act(() => vi.advanceTimersByTime(150));
    fireEvent.load(view.container.querySelector('img')!);
    expect(image.style.clipPath).toBeTruthy();
    view.unmount();
    expect(image.style.clipPath).toBeFalsy();
  });

  it('retries a failed tile after returning to the same view without looping while idle', () => {
    const { image, props } = detailView();
    const view = render(<LargeImageDetail {...props} />);
    act(() => vi.advanceTimersByTime(150));
    const first = view.container.querySelector('img')!;
    fireEvent.error(first);
    expect(image.style.clipPath).toBeFalsy();
    view.rerender(<LargeImageDetail {...props} size={{ ...props.size }} translate={{ ...props.translate }} />);
    act(() => vi.advanceTimersByTime(60000));
    expect(view.container.querySelector('img')).toBeNull();
    view.rerender(<LargeImageDetail {...props} scale={1} />);
    view.rerender(<LargeImageDetail {...props} />);
    act(() => vi.advanceTimersByTime(150));
    const retry = view.container.querySelector('img')!;
    expect(retry.src).toBe(first.src);
    fireEvent.error(retry);
    view.rerender(<LargeImageDetail {...props} translate={{ x: 1, y: 0 }} />);
    act(() => vi.advanceTimersByTime(150));
    const recovered = view.container.querySelector('img')!;
    expect(recovered.src).toBe(first.src);
    fireEvent.load(recovered);
    expect(recovered.style.visibility).toBe('visible');
  });

  it('leaves original-sized animated and HDR images unobscured', () => {
    const { image, props, read } = detailView();
    Object.defineProperties(image, {
      naturalWidth: { value: props.size.width }, naturalHeight: { value: props.size.height },
    });
    const view = render(<LargeImageDetail {...props} />);
    act(() => vi.advanceTimersByTime(150));
    expect(read).not.toHaveBeenCalled();
    expect(view.container.querySelector('img')).toBeNull();
    expect(image.style.clipPath).toBeFalsy();
  });

  it('only requests higher resolution for the on-screen area and bounds the tile count', () => {
    const size = { width: 12884, height: 23635 };
    const viewport = { left: 0, top: 0, width: 1280, height: 800 };
    const image = { ...size, left: -1024, top: -4096 };
    expect(visibleDetails(size, image, viewport, 1)).toEqual([{ level: 0, x: 2, y: 8, columns: 3, rows: 2 }]);
    expect(visibleDetails(size, viewport, viewport, 1)).toEqual([]);
    expect(visibleDetails(size, { ...image, top: 850 }, viewport, 2)).toEqual([]);
    const wide = visibleDetails(size, image, { ...viewport, width: 4500 }, 2);
    expect(wide).toHaveLength(3);
    expect(wide.every(tile => tile.columns <= 4 && tile.level === 0)).toBe(true);
    expect(visibleDetails(size, image, { ...size, left: -1024, top: -4096 }, 1).length).toBeLessThanOrEqual(16);
  });

  it('covers every visible 4K pixel at native resolution in non-overlapping bounded requests', () => {
    const size = { width: 4096, height: 4096 };
    const image = { ...size, left: -128, top: -968 };
    const viewport = { left: 0, top: 0, width: 3840, height: 2160 };
    const tiles = visibleDetails(size, image, viewport, 1);
    expect(tiles).toHaveLength(4);
    const covered: string[] = [];
    for (const tile of tiles) {
      expect(tile.level).toBe(0);
      expect(tile.columns).toBeLessThanOrEqual(4);
      expect(tile.rows).toBeLessThanOrEqual(4);
      for (let x = 0; x < tile.columns; x++) {
        for (let y = 0; y < tile.rows; y++) covered.push([tile.x + x, tile.y + y].join(','));
      }
    }
    expect(covered).toHaveLength(48);
    for (let x = 0; x < 8; x++) {
      for (let y = 1; y <= 6; y++) expect(covered).toContain([x, y].join(','));
    }
  });

  it('keeps image clicks open and closes once for repeated background clicks', () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    render(<ImageLightbox src={SRC} onClose={onClose} />);
    const image = lightboxImage();
    loadImage(image);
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

  it('keeps unsaved strokes and the lightbox open after a background click', () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    render(<ImageLightbox src={SRC} onClose={onClose} annotationEdit={{ onSave: vi.fn() }} />);
    loadImage(lightboxImage());
    openAnnotate();
    drawStroke({ x: 10, y: 10 }, { x: 90, y: 50 });
    act(() => vi.advanceTimersByTime(200));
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
      imageSize: { width: 200, height: 100 },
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

  it('switches tools from the keyboard, then edits, crops and saves the picked shape', async () => {
    const onSave = vi.fn();
    render(<ImageLightbox src={SRC} onClose={vi.fn()} annotationEdit={{ onSave }} />);
    loadImage(lightboxImage());
    openAnnotate();
    pressKey({ key: 'r' });
    expect(
      screen.getByRole('button', { name: label('regionScreenshot.tools.rect') }).getAttribute('aria-pressed'),
    ).toBe('true');
    drawStroke({ x: 20, y: 20 }, { x: 80, y: 60 });
    pressKey({ key: '4' });
    pressKey({ key: ']' });
    fireEvent.click(screen.getByRole('button', { name: label('chat.media.annotateFill') }));
    pressKey({ key: 'ArrowRight', shiftKey: true });
    await act(async () => pressKey({ key: 'Enter', ctrlKey: true }));
    expect(onSave).toHaveBeenCalledExactlyOnceWith({
      imageSize: { width: 200, height: 100 },
      strokes: [
        {
          kind: 'rect',
          ink: 'blue',
          size: 2,
          filled: true,
          points: [{ x: 0.15, y: 0.2 }, { x: 0.45, y: 0.6 }],
        },
      ],
    });
  });

  it('types a label without triggering tool shortcuts and saves text that is still being typed', async () => {
    const onSave = vi.fn();
    render(<ImageLightbox src={SRC} onClose={vi.fn()} annotationEdit={{ onSave }} />);
    loadImage(lightboxImage());
    openAnnotate();
    pressKey({ key: 't' });
    drawStroke({ x: 40, y: 40 }, { x: 40, y: 40 });
    const input = screen.getByRole('textbox', { name: label('regionScreenshot.tools.text') });
    fireEvent.keyDown(input, { key: 'r' });
    fireEvent.change(input, { target: { value: 'rename' } });
    expect(
      screen.getByRole('button', { name: label('regionScreenshot.tools.text') }).getAttribute('aria-pressed'),
    ).toBe('true');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: label('chat.media.annotateSave') }));
    });
    expect(onSave.mock.calls[0]![0].strokes).toEqual([
      expect.objectContaining({ kind: 'text', text: 'rename' }),
    ]);
  });

  it('opens with the tool and style used last time', () => {
    const open = () => {
      render(<ImageLightbox src={SRC} onClose={vi.fn()} annotationEdit={{ onSave: vi.fn() }} />);
      loadImage(lightboxImage());
      openAnnotate();
    };
    open();
    pressKey({ key: 'e' });
    pressKey({ key: '3' });
    cleanup();
    open();
    const pressed = (key: string) =>
      screen.getByRole('button', { name: label(key) }).getAttribute('aria-pressed');
    expect(pressed('regionScreenshot.tools.ellipse')).toBe('true');
    expect(pressed('regionScreenshot.tools.pen')).toBe('false');
    expect(pressed('regionScreenshot.colors.green')).toBe('true');
  });

  it('hides marks for a look at the original, yet still saves them', async () => {
    const onSave = vi.fn();
    render(<ImageLightbox src={SRC} onClose={vi.fn()} annotationEdit={{ onSave }} />);
    loadImage(lightboxImage());
    openAnnotate();
    drawStroke({ x: 20, y: 20 }, { x: 100, y: 50 });
    pressKey({ key: 'h' });
    fireEvent.keyUp(document.activeElement ?? document.body, { key: 'h' });
    expect(committedPaths('stroke')).toHaveLength(0);
    expect(screen.getByRole('button', { name: label('chat.media.annotateShow') })).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: label('chat.media.annotateSave') }));
    });
    expect(onSave.mock.calls[0]![0].strokes).toHaveLength(1);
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
    fireEvent.pointerDown(el, { pointerId: 7, button: 0, clientX: 20, clientY: 20 });
    fireEvent.pointerMove(el, { pointerId: 7, clientX: 24, clientY: 22 });
    fireEvent.pointerCancel(el, { pointerId: 7, clientX: 24, clientY: 22 });
    expect(committedPaths('stroke')).toHaveLength(0);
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
    fireEvent.click(undo());
    expect(committedPaths('stroke')).toHaveLength(0);

    fireEvent.click(redo());
    expect(committedPaths('stroke')).toHaveLength(1);
    expect(redo().getAttribute('aria-disabled')).toBe('true');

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

    await act(async () => {
      fireEvent.keyDown(dialog, { key: 'Escape' });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(committedPaths('stroke')).toHaveLength(1);
    expect(
      screen.getByRole('button', { name: label('chat.media.annotateUndo') }),
    ).toBeTruthy();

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
});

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

describe('ImageLightbox gallery image switching', () => {
  const burned = 'cindy-media://blobs/burned.png';
  const other = 'cindy-media://blobs/other.png';
  const stroke: Stroke = { points: [{ x: 0.2, y: 0.2 }, { x: 0.8, y: 0.6 }] };

  it('keeps annotation controls and strokes when switching between an original and its adjacent annotated image', () => {
    const gallery: GalleryImage[] = [
      { src: SRC, name: 'orig.png' },
      { src: burned, name: 'annotated.png', annotationSourceUrl: SRC, annotationStrokes: [stroke] },
    ];
    render(
      <ImageGalleryContext.Provider value={gallery}>
        <ImageLightbox src={SRC} sessionId="task-277" enableGallery onClose={vi.fn()} />
      </ImageGalleryContext.Provider>,
    );
    loadImage(lightboxImage());
    expect(screen.getByRole('button', { name: label('chat.media.annotate') })).toBeTruthy();
    expect(committedPaths('stroke')).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: label('chat.media.nextImage') }));
    expect(lightboxImage().getAttribute('src')).toBe(SRC);
    expect(committedPaths('stroke')).toHaveLength(1);
    expect(screen.getByRole('button', { name: label('chat.media.annotate') })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: label('chat.media.prevImage') }));
    expect(lightboxImage().getAttribute('src')).toBe(SRC);
    expect(committedPaths('stroke')).toHaveLength(0);
    expect(screen.getByRole('button', { name: label('chat.media.annotate') })).toBeTruthy();
  });

  it('hides the annotate button until a different image loads instead of reusing the previous size', () => {
    const gallery: GalleryImage[] = [
      { src: SRC, name: 'orig.png' },
      { src: other, name: 'other.png' },
    ];
    render(
      <ImageGalleryContext.Provider value={gallery}>
        <ImageLightbox src={SRC} sessionId="task-277" enableGallery onClose={vi.fn()} />
      </ImageGalleryContext.Provider>,
    );
    loadImage(lightboxImage());
    expect(screen.getByRole('button', { name: label('chat.media.annotate') })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: label('chat.media.nextImage') }));
    expect(lightboxImage().getAttribute('src')).toBe(other);
    expect(screen.queryByRole('button', { name: label('chat.media.annotate') })).toBeNull();

    loadImage(lightboxImage());
    expect(screen.getByRole('button', { name: label('chat.media.annotate') })).toBeTruthy();
  });
});

describe('ImageLightbox send to chat', () => {
  const builtInSkillIntent = { name: 'cindy-plugin-creator', commandName: 'cindy-plugin-creator' };
  const recoveredKey = 'remote-create-draft-f34d8b9e-74d4-46fc-8ee0-cade6cc07135';
  const projectSidebarId = makeProjectDraftRightSidebarSessionId('/repo');
  const taskId = 'task-send-to-chat';
  const sentMedia = {
    url: 'cindy-media://blobs/sent.png', name: 'chart.png', ext: '.png', mimeType: 'image/png', size: 8,
  };

  afterEach(() => {
    setComposerDraftOwner(null);
    for (const key of [NEW_MAKER_DRAFT_KEY, recoveredKey, projectSidebarId, taskId]) clearDraft(key);
    setDraftRightSidebarComposerKey(null);
    vi.unstubAllGlobals();
  });

  it.each([
    ['the new-task composer from its project sidebar', projectSidebarId, NEW_MAKER_DRAFT_KEY],
    ['a recovered new-task draft from its project sidebar', projectSidebarId, recoveredKey],
    ['the composer of an existing task', taskId, taskId],
  ])('adds the image to %s and keeps the rest of the draft', async (_target, sessionId, composerKey) => {
    if (sessionId !== composerKey) setDraftRightSidebarComposerKey(composerKey);
    const cacheMediaForSession = vi.fn(async () => sentMedia);
    vi.stubGlobal('electronAPI', { cacheMediaForSession });
    const text = plainTextToTiptapDoc('/cindy-plugin-creator Use this chart');
    saveDraft(composerKey, { text, attachments: [], builtInSkillIntent });
    const onClose = vi.fn();
    render(<ImageLightbox src={SRC} sessionId={sessionId} onClose={onClose} />);
    loadImage(lightboxImage());
    fireEvent.click(screen.getByRole('button', { name: label('chat.media.sendToChat') }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(cacheMediaForSession).toHaveBeenCalledExactlyOnceWith({ url: SRC, sessionId: composerKey });
    expect(getDraft(composerKey)).toMatchObject({
      text,
      builtInSkillIntent,
      attachments: [{ name: 'chart.png', url: 'cindy-media://blobs/sent.png' }],
    });
    expect(hasPendingDraftAttachments(composerKey)).toBe(false);
  });

  it.each([
    ['drops the image when the account changes', () => setComposerDraftOwner('next-account'), 0],
    ['drops the image when the draft is cleared', () => clearDraft(NEW_MAKER_DRAFT_KEY), 0],
    ['adds the image to the task the draft moved to', () => moveDraftToSession(NEW_MAKER_DRAFT_KEY, taskId, null), 1],
  ])('%s while the image is being stored', async (_result, changeDraft, count) => {
    setDraftRightSidebarComposerKey(NEW_MAKER_DRAFT_KEY);
    const { promise, resolve: finishStoring } = Promise.withResolvers<typeof sentMedia>();
    const cacheMediaForSession = vi.fn(() => promise);
    vi.stubGlobal('electronAPI', { cacheMediaForSession });
    const added = vi.spyOn(toast, 'success');
    render(<ImageLightbox src={SRC} sessionId={projectSidebarId} onClose={vi.fn()} />);
    loadImage(lightboxImage());
    fireEvent.click(screen.getByRole('button', { name: label('chat.media.sendToChat') }));
    await waitFor(() => expect(cacheMediaForSession).toHaveBeenCalled());
    changeDraft();
    await act(async () => finishStoring(sentMedia));
    expect(getDraft(NEW_MAKER_DRAFT_KEY)).toBeUndefined();
    expect(getDraft(taskId)?.attachments ?? []).toHaveLength(count);
    expect(added).toHaveBeenCalledTimes(count);
    expect([NEW_MAKER_DRAFT_KEY, taskId].some((key) => hasPendingDraftAttachments(key))).toBe(false);
  });

  it('leaves the draft alone and stops waiting when the image cannot be stored', async () => {
    vi.stubGlobal('electronAPI', { cacheMediaForSession: vi.fn(async () => { throw new Error('disk full'); }) });
    const failed = vi.spyOn(toast, 'error');
    render(<ImageLightbox src={SRC} sessionId={taskId} onClose={vi.fn()} />);
    loadImage(lightboxImage());
    fireEvent.click(screen.getByRole('button', { name: label('chat.media.sendToChat') }));
    await waitFor(() => expect(failed).toHaveBeenCalled());
    expect(getDraft(taskId)).toBeUndefined();
    expect(hasPendingDraftAttachments(taskId)).toBe(false);
  });

  it('redraws an SVG and stores it under the new-task composer draft', async () => {
    setDraftRightSidebarComposerKey(NEW_MAKER_DRAFT_KEY);
    const cacheImageFromBuffer = vi.fn(async () => ({ url: 'cindy-media://blobs/redrawn.png' }));
    vi.stubGlobal('electronAPI', { cacheImageFromBuffer });
    vi.stubGlobal('Image', class { naturalWidth = 200; naturalHeight = 100; decode = async () => {}; });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() } as never);
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((done) => done(
      Object.assign(new Blob(['png']), { arrayBuffer: async () => new ArrayBuffer(3) }),
    ));
    const onClose = vi.fn();
    render(<ImageLightbox src="data:image/svg+xml;base64,PHN2Zy8+" sessionId={projectSidebarId} onClose={onClose} />);
    loadImage(lightboxImage());
    fireEvent.click(screen.getByRole('button', { name: label('chat.media.sendToChat') }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(cacheImageFromBuffer).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ sessionId: NEW_MAKER_DRAFT_KEY, mimeType: 'image/png' }),
    );
    expect(getDraft(NEW_MAKER_DRAFT_KEY)?.attachments).toMatchObject([{ url: 'cindy-media://blobs/redrawn.png' }]);
  });

  it('ignores repeated send clicks while the first send is still in flight', async () => {
    const pending: Array<(media: typeof sentMedia) => void> = [];
    const cacheMediaForSession = vi.fn(
      () => new Promise<typeof sentMedia>((resolve) => { pending.push(resolve); }),
    );
    vi.stubGlobal('electronAPI', { cacheMediaForSession });
    const added = vi.spyOn(toast, 'success');
    render(<ImageLightbox src={SRC} sessionId={taskId} onClose={vi.fn()} />);
    loadImage(lightboxImage());
    const sendBtn = screen.getByRole('button', { name: label('chat.media.sendToChat') });
    fireEvent.click(sendBtn);
    expect(sendBtn).toHaveProperty('disabled', true);
    fireEvent.click(sendBtn);
    await waitFor(() => expect(pending.length).toBeGreaterThanOrEqual(1));
    await act(async () => {
      for (const resolve of pending) resolve(sentMedia);
    });
    expect(cacheMediaForSession).toHaveBeenCalledTimes(1);
    expect(getDraft(taskId)?.attachments).toHaveLength(1);
    expect(added).toHaveBeenCalledTimes(1);
  });

  it('ignores a second send request during the close fade', async () => {
    vi.useFakeTimers();
    const cacheMediaForSession = vi.fn(async () => sentMedia);
    vi.stubGlobal('electronAPI', { cacheMediaForSession });
    const added = vi.spyOn(toast, 'success');
    const onClose = vi.fn();
    render(<ImageLightbox src={SRC} sessionId={taskId} onClose={onClose} />);
    loadImage(lightboxImage());
    const sendBtn = screen.getByRole('button', { name: label('chat.media.sendToChat') });
    await act(async () => {
      fireEvent.click(sendBtn);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(added).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => {
      vi.advanceTimersByTime(100);
      fireEvent.click(sendBtn);
      pressKey({ key: 'Enter', ctrlKey: true });
      await Promise.resolve();
      await Promise.resolve();
    });
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(cacheMediaForSession).toHaveBeenCalledTimes(1);
    expect(getDraft(taskId)?.attachments).toHaveLength(1);
    expect(added).toHaveBeenCalledTimes(1);
  });

  it('unlocks send after a failure so a retry adds the image', async () => {
    const cacheMediaForSession = vi.fn()
      .mockRejectedValueOnce(new Error('disk full'))
      .mockResolvedValueOnce(sentMedia);
    vi.stubGlobal('electronAPI', { cacheMediaForSession });
    const failed = vi.spyOn(toast, 'error');
    const added = vi.spyOn(toast, 'success');
    render(<ImageLightbox src={SRC} sessionId={taskId} onClose={vi.fn()} />);
    loadImage(lightboxImage());
    const sendBtn = screen.getByRole('button', { name: label('chat.media.sendToChat') });
    fireEvent.click(sendBtn);
    await waitFor(() => expect(failed).toHaveBeenCalledTimes(1));
    expect(sendBtn).toHaveProperty('disabled', false);
    expect(getDraft(taskId)).toBeUndefined();
    fireEvent.click(sendBtn);
    await waitFor(() => expect(added).toHaveBeenCalledTimes(1));
    expect(cacheMediaForSession).toHaveBeenCalledTimes(2);
    expect(getDraft(taskId)?.attachments).toHaveLength(1);
  });
});
