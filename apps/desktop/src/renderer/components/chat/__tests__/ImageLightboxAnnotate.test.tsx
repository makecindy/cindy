// @vitest-environment jsdom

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

it.each(['chat cache', 'draft writer'] as const)(
  'honors Close over retargeting while a confirmation save uses the %s',
  async (saveMethod) => {
    const original = 'https://example.test/leave-save-original.png';
    const next = 'https://example.test/leave-save-next.png';
    let finishSave: (() => void) | undefined;
    const persist = vi.fn(() => new Promise<{
      name: string;
      ext: string;
      size: number;
      mimeType: string;
      url: string;
    }>((resolve) => {
      finishSave = () => resolve({
        name: 'leave-save-original.png',
        ext: '.png',
        size: 1,
        mimeType: 'image/png',
        url: original,
      });
    }));
    const annotationEdit = saveMethod === 'draft writer'
      ? { onSave: async () => { await persist(); } }
      : undefined;
    const onClose = vi.fn();
    const restoreSource = vi.fn();
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { cacheMediaForSession: persist },
    });
    function Host() {
      const [source, setSource] = useState<string | null>(original);
      return (
        <ConfirmDialogProvider>
          <button type="button" onClick={() => setSource(next)}>Open next image</button>
          <ChatSessionFileProvider value={{ sessionId: 'leave-save-task', workingDir: '/repo', origin: { kind: 'local' } }}>
            {source && (
              <ImageLightbox
                src={source}
                onClose={() => { onClose(); setSource(null); }}
                annotationEdit={annotationEdit}
                onSourceChangeCancelled={(displayed) => {
                  restoreSource(displayed.src);
                  setSource(displayed.src);
                }}
              />
            )}
          </ChatSessionFileProvider>
        </ConfirmDialogProvider>
      );
    }
    try {
      render(<Host />);
      loadImage(lightboxImage());
      openAnnotate();
      drawStroke({ x: 10, y: 10 }, { x: 50, y: 50 });
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Open next image' }));
      });
      const dialog = await screen.findByRole('alertdialog');
      await act(async () => {
        fireEvent.click(within(dialog).getByRole('button', { name: label('chat.media.annotateSave') }));
      });
      await waitFor(() => expect(persist).toHaveBeenCalledOnce());
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: label('chat.lightbox.close') }));
      });
      expect(onClose).not.toHaveBeenCalled();
      expect(lightboxImage().getAttribute('src')).toBe(original);
      await act(async () => finishSave?.());
      await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
      expect(restoreSource).toHaveBeenCalledWith(original);
      expect(document.querySelector('[data-preview-window-mode]')).toBeNull();
      expect(persist).toHaveBeenCalledOnce();
    } finally {
      delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    }
  },
);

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
