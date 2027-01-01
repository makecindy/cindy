// @vitest-environment jsdom

import { useEffect, useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { i18n } from '@/i18n';
import type { AttachedFile } from '@/lib/fileTypes';
import { ThumbnailStrip } from '../ComposerAttachments';

const OLD_URL = 'xdt-image://source-session/legacy.png';
const NEW_URL = `cindy-media://blobs/${'c'.repeat(64)}.png`;
const OTHER_URL = `cindy-media://blobs/${'d'.repeat(64)}.png`;

function imageFile(id: string, name: string, url: string): AttachedFile {
  return { id, name, path: '', ext: '.png', size: 10, category: 'image', mimeType: 'image/png', url };
}

function lightboxImage(): HTMLImageElement {
  const img = document.body.querySelector<HTMLImageElement>('[data-lightbox-layer] img');
  if (!img) throw new Error('lightbox image not rendered');
  return img;
}

function loadImage(img: HTMLImageElement) {
  Object.defineProperty(img, 'naturalWidth', { configurable: true, value: 200 });
  Object.defineProperty(img, 'naturalHeight', { configurable: true, value: 100 });
  vi.spyOn(img, 'getBoundingClientRect').mockReturnValue({
    left: 0, top: 0, width: 200, height: 100, right: 200, bottom: 100, x: 0, y: 0, toJSON: () => ({}),
  } as DOMRect);
  fireEvent.load(img);
}

function drawStroke(from: { x: number; y: number }, to: { x: number; y: number }) {
  const surface = lightboxImage().parentElement;
  if (!surface) throw new Error('annotation surface missing');
  fireEvent.pointerDown(surface, { pointerId: 1, button: 0, clientX: from.x, clientY: from.y });
  fireEvent.pointerMove(surface, { pointerId: 1, clientX: to.x, clientY: to.y });
  fireEvent.pointerUp(surface, { pointerId: 1, button: 0, clientX: to.x, clientY: to.y });
}

function committedStrokes(): Element[] {
  return Array.from(
    document.body.querySelectorAll('[data-annotation-layer="stroke"] path:not([data-annotation-draft])'),
  );
}

function deferredGate() {
  let release!: () => void;
  let reject!: (reason?: unknown) => void;
  const gate = new Promise<void>((resolve, rejectPromise) => {
    release = resolve;
    reject = rejectPromise;
  });
  return { gate, release, reject };
}

function waitForThumb(name: string, expected: string) {
  return waitFor(() => {
    const thumb = document.querySelector<HTMLImageElement>(`img[alt="${name}"]`);
    expect(thumb?.getAttribute('src')).toContain(expected);
  });
}

async function showImage(src: string) {
  await waitFor(() => expect(lightboxImage().getAttribute('src')).toBe(src));
  loadImage(lightboxImage());
}

async function openImage(name: string, src: string) {
  fireEvent.click(screen.getByRole('button', { name: `Preview ${name}` }));
  await showImage(src);
}

async function nextImage(src: string) {
  fireEvent.click(screen.getByRole('button', { name: i18n.t('attachmentPreview.next') }));
  await showImage(src);
}

function annotate() {
  fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.media.annotate') }));
}

async function saveAnnotation(switchKey?: 'ArrowLeft' | 'ArrowRight') {
  if (switchKey) {
    await act(async () => {
      fireEvent.keyDown(document.activeElement ?? document.body, { key: switchKey });
    });
  }
  const dialog = switchKey ? await screen.findByRole('alertdialog') : null;
  await act(async () => {
    fireEvent.click((dialog ? within(dialog) : screen).getByRole('button', { name: i18n.t('chat.media.annotateSave') }));
  });
}

function Harness({
  initial,
  migrated,
  gate,
  onUpdate,
  onRemove,
}: {
  initial: AttachedFile[];
  migrated: AttachedFile[];
  gate: Promise<void>;
  onUpdate: (id: string, patch: Partial<AttachedFile>) => void;
  onRemove?: (id: string) => void;
}) {
  const [files, setFiles] = useState(initial);
  useEffect(() => {
    let active = true;
    void gate.then(
      () => {
        if (active) setFiles(migrated);
      },
      () => {},
    );
    return () => {
      active = false;
    };
  }, [gate, migrated]);
  return (
    <ConfirmDialogProvider>
      <ThumbnailStrip
        attachments={files}
        onRemove={(id) => {
          onRemove?.(id);
          setFiles(current => current.filter(file => file.id !== id));
        }}
        onUpdate={(id, patch) => {
          onUpdate(id, patch);
          setFiles(current => current.map(file => (file.id === id ? { ...file, ...patch } : file)));
        }}
      />
    </ConfirmDialogProvider>
  );
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('keeps in-progress annotations when a gated image URL migration finishes while annotating', async () => {
  const original = imageFile('legacy', 'legacy.png', OLD_URL);
  const migrated = imageFile('legacy', 'legacy.png', NEW_URL);
  const other = imageFile('other', 'other.png', OTHER_URL);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const onUpdate = vi.fn();

  render(<Harness initial={[original, other]} migrated={[migrated, other]} gate={gate} onUpdate={onUpdate} />);

  fireEvent.click(screen.getByRole('button', { name: 'Preview legacy.png' }));
  loadImage(lightboxImage());
  fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.media.annotate') }));
  drawStroke({ x: 20, y: 20 }, { x: 100, y: 50 });
  expect(committedStrokes()).toHaveLength(1);

  await act(async () => {
    release();
    await gate;
  });
  await waitFor(() => {
    const thumb = document.querySelector<HTMLImageElement>('img[alt="legacy.png"]');
    expect(thumb?.getAttribute('src')).toContain(NEW_URL);
  });

  expect(committedStrokes()).toHaveLength(1);

  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.media.annotateSave') }));
  });
  await waitFor(() => expect(onUpdate).toHaveBeenCalledOnce());
  expect(onUpdate.mock.calls[0]?.[0]).toBe('legacy');
  expect(onUpdate.mock.calls[0]?.[1]).toMatchObject({ annotationStrokes: [expect.any(Object)] });
  await waitFor(() => expect(document.querySelector('[data-lightbox-layer]')).toBeNull());

  fireEvent.click(screen.getByRole('button', { name: 'Preview legacy.png' }));
  const reopened = lightboxImage();
  expect(reopened.getAttribute('src')).toBe(NEW_URL);
  loadImage(reopened);
  expect(committedStrokes()).toHaveLength(1);
});

it('keeps a single attachment preview mounted while its URL migrates', async () => {
  const original = imageFile('legacy', 'legacy.png', OLD_URL);
  const migrated = imageFile('legacy', 'legacy.png', NEW_URL);
  const { gate, release } = deferredGate();
  const onUpdate = vi.fn();

  render(<Harness initial={[original]} migrated={[migrated]} gate={gate} onUpdate={onUpdate} />);

  fireEvent.click(screen.getByRole('button', { name: 'Preview legacy.png' }));
  loadImage(lightboxImage());
  fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.media.annotate') }));
  drawStroke({ x: 20, y: 20 }, { x: 100, y: 50 });
  expect(committedStrokes()).toHaveLength(1);

  await act(async () => {
    release();
    await gate;
  });
  await waitForThumb('legacy.png', NEW_URL);
  expect(committedStrokes()).toHaveLength(1);

  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.media.annotateSave') }));
  });
  await waitFor(() => expect(onUpdate).toHaveBeenCalledOnce());
  expect(onUpdate.mock.calls[0]?.[0]).toBe('legacy');
  await waitFor(() => expect(document.querySelector('[data-lightbox-layer]')).toBeNull());

  fireEvent.click(screen.getByRole('button', { name: 'Preview legacy.png' }));
  const reopened = lightboxImage();
  expect(reopened.getAttribute('src')).toBe(NEW_URL);
  loadImage(reopened);
  expect(committedStrokes()).toHaveLength(1);
});

it('migrates an image without opening or retaining a preview when none was open', async () => {
  const original = imageFile('legacy', 'legacy.png', OLD_URL);
  const migrated = imageFile('legacy', 'legacy.png', NEW_URL);
  const other = imageFile('other', 'other.png', OTHER_URL);
  const { gate, release } = deferredGate();
  const onUpdate = vi.fn();

  render(<Harness initial={[original, other]} migrated={[migrated, other]} gate={gate} onUpdate={onUpdate} />);

  await act(async () => {
    release();
    await gate;
  });
  await waitForThumb('legacy.png', NEW_URL);
  expect(document.querySelector('[data-lightbox-layer]')).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Preview legacy.png' }));
  expect(lightboxImage().getAttribute('src')).toBe(NEW_URL);
});

it('keeps the editor and image when conversion fails', async () => {
  const original = imageFile('legacy', 'legacy.png', OLD_URL);
  const migrated = imageFile('legacy', 'legacy.png', NEW_URL);
  const other = imageFile('other', 'other.png', OTHER_URL);
  const { gate, reject } = deferredGate();
  const onUpdate = vi.fn();

  render(<Harness initial={[original, other]} migrated={[migrated, other]} gate={gate} onUpdate={onUpdate} />);

  fireEvent.click(screen.getByRole('button', { name: 'Preview legacy.png' }));
  loadImage(lightboxImage());
  fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.media.annotate') }));
  drawStroke({ x: 20, y: 20 }, { x: 100, y: 50 });

  await act(async () => {
    reject(new Error('cache failed'));
    await Promise.resolve();
  });
  await waitForThumb('legacy.png', OLD_URL);
  expect(committedStrokes()).toHaveLength(1);
  expect(document.querySelector('[data-lightbox-layer]')).not.toBeNull();
});

it('closes the preview when the migrating attachment is removed during conversion', async () => {
  const original = imageFile('legacy', 'legacy.png', OLD_URL);
  const migrated = imageFile('legacy', 'legacy.png', NEW_URL);
  const other = imageFile('other', 'other.png', OTHER_URL);
  const { gate, release } = deferredGate();
  const onUpdate = vi.fn();
  const onRemove = vi.fn();

  render(<Harness initial={[original, other]} migrated={[other]} gate={gate} onUpdate={onUpdate} onRemove={onRemove} />);

  fireEvent.click(screen.getByRole('button', { name: 'Preview legacy.png' }));
  loadImage(lightboxImage());
  fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.media.annotate') }));
  drawStroke({ x: 20, y: 20 }, { x: 100, y: 50 });
  expect(committedStrokes()).toHaveLength(1);

  fireEvent.click(screen.getByRole('button', { name: 'Remove legacy.png' }));
  expect(onRemove).toHaveBeenCalledExactlyOnceWith('legacy');
  expect(document.querySelector('[data-lightbox-layer]')).toBeNull();

  await act(async () => {
    release();
    await gate;
  });
  await waitFor(() => expect(screen.queryByAltText('legacy.png')).toBeNull());
  expect(screen.getByAltText('other.png')).toBeTruthy();
  expect(committedStrokes()).toHaveLength(0);
});

it('keeps left and right attachment switching working across migration', async () => {
  const original = imageFile('legacy', 'legacy.png', OLD_URL);
  const migrated = imageFile('legacy', 'legacy.png', NEW_URL);
  const other = imageFile('other', 'other.png', OTHER_URL);
  const { gate, release } = deferredGate();
  const onUpdate = vi.fn();

  render(<Harness initial={[original, other]} migrated={[migrated, other]} gate={gate} onUpdate={onUpdate} />);

  fireEvent.click(screen.getByRole('button', { name: 'Preview legacy.png' }));
  loadImage(lightboxImage());
  fireEvent.click(screen.getByRole('button', { name: i18n.t('attachmentPreview.next') }));
  await waitFor(() => expect(lightboxImage().getAttribute('src')).toBe(OTHER_URL));
  fireEvent.click(screen.getByRole('button', { name: i18n.t('attachmentPreview.previous') }));
  await waitFor(() => expect(lightboxImage().getAttribute('src')).toBe(OLD_URL));

  await act(async () => {
    release();
    await gate;
  });
  await waitForThumb('legacy.png', NEW_URL);
  fireEvent.click(screen.getByRole('button', { name: i18n.t('attachmentPreview.next') }));
  await waitFor(() => expect(lightboxImage().getAttribute('src')).toBe(OTHER_URL));
  fireEvent.click(screen.getByRole('button', { name: i18n.t('attachmentPreview.previous') }));
  await waitFor(() => expect(lightboxImage().getAttribute('src')).toBe(OLD_URL));
});

const A_URL = 'cindy-media://blobs/gallery-a.png';
const B_URL = 'cindy-media://blobs/gallery-b.png';
const C_URL = 'cindy-media://blobs/gallery-c.png';
const D_URL = 'cindy-media://blobs/gallery-d.png';

function galleryHarness(initial: AttachedFile[], migrated = initial) {
  const onUpdate = vi.fn();
  const { gate, release } = deferredGate();
  render(<Harness initial={initial} migrated={migrated} gate={gate} onUpdate={onUpdate} />);
  return { onUpdate, gate, release };
}

it('keeps a saved second-image annotation and adds another stroke after returning', async () => {
  const a = imageFile('a', 'a.png', A_URL);
  const b = imageFile('b', 'b.png', B_URL);
  const { onUpdate } = galleryHarness([a, b]);
  await openImage('a.png', A_URL);
  await nextImage(B_URL);
  annotate();
  drawStroke({ x: 20, y: 20 }, { x: 100, y: 50 });
  await saveAnnotation('ArrowLeft');
  await showImage(A_URL);
  await nextImage(B_URL);
  annotate();
  expect(committedStrokes()).toHaveLength(1);
  drawStroke({ x: 150, y: 60 }, { x: 180, y: 80 });
  expect(committedStrokes()).toHaveLength(2);
  await saveAnnotation();
  await waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(2));
  expect(onUpdate.mock.calls[1]?.[0]).toBe('b');
  const strokes = onUpdate.mock.calls[1]?.[1].annotationStrokes as Array<{ points: Array<{ x: number }> }>;
  expect(strokes).toHaveLength(2);
  expect(strokes[0]?.points[0]?.x).toBeCloseTo(0.1, 5);
});

it('keeps an unsaved stroke when an external annotation update and URL migration arrive', async () => {
  const a = imageFile('a', 'a.png', A_URL);
  const b = imageFile('b', 'b.png', B_URL);
  const external = { ...b, url: C_URL, annotationStrokes: [
    { points: [{ x: 0.4, y: 0.4 }, { x: 0.5, y: 0.5 }] },
    { points: [{ x: 0.6, y: 0.6 }, { x: 0.7, y: 0.7 }] },
  ] };
  const { onUpdate, gate, release } = galleryHarness([a, b], [a, external]);
  await openImage('a.png', A_URL);
  await nextImage(B_URL);
  annotate();
  drawStroke({ x: 20, y: 20 }, { x: 100, y: 50 });
  await act(async () => {
    release();
    await gate;
  });
  await waitForThumb('b.png', C_URL);
  expect(lightboxImage().getAttribute('src')).toBe(B_URL);
  expect(committedStrokes()).toHaveLength(1);
  await saveAnnotation();
  await waitFor(() => expect(onUpdate).toHaveBeenCalledOnce());
  expect(onUpdate.mock.calls[0]?.[0]).toBe('b');
  expect(onUpdate.mock.calls[0]?.[1].annotationStrokes).toHaveLength(1);
});

it('keeps the current image when the list is reordered, added to, or loses that image', async () => {
  const a = imageFile('a', 'a.png', A_URL);
  const b = imageFile('b', 'b.png', B_URL);
  const c = imageFile('c', 'c.png', C_URL);
  const d = imageFile('d', 'd.png', D_URL);
  const { onUpdate, gate, release } = galleryHarness([a, b, c], [c, d, a]);
  await openImage('a.png', A_URL);
  await nextImage(B_URL);
  await act(async () => {
    release();
    await gate;
  });
  await waitForThumb('d.png', D_URL);
  expect(lightboxImage().getAttribute('src')).toBe(B_URL);
  annotate();
  drawStroke({ x: 20, y: 20 }, { x: 100, y: 50 });
  await saveAnnotation();
  await waitFor(() => expect(onUpdate).toHaveBeenCalledOnce());
  expect(onUpdate.mock.calls[0]?.[0]).toBe('b');
});
