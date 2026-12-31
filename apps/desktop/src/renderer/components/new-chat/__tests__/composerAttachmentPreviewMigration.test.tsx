// @vitest-environment jsdom

import { useEffect, useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
