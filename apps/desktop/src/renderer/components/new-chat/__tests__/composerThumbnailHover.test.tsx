// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import type { AttachedFile } from '@/lib/fileTypes';
import { ThumbnailStrip } from '../ComposerAttachments';

const SRC = 'cindy-media://blobs/hover.png';
const FILE: AttachedFile = {
  id: 'hover',
  name: 'hover.png',
  path: '',
  ext: '.png',
  size: 10,
  category: 'image',
  mimeType: 'image/png',
  url: SRC,
};

function floatingPreview(): Element | null {
  return (
    [...document.body.querySelectorAll(`img[src="${SRC}"]`)].find(
      (img) => !img.closest('button') && !img.closest('[data-lightbox-layer]'),
    ) ?? null
  );
}

afterEach(cleanup);

it('lays out edge text in source pixels on both small preview surfaces', () => {
  const url = `cindy-media://blobs/${'a'.repeat(64)}.png`;
  const file: AttachedFile = {
    ...FILE, url, annotationImageSize: { width: 8192, height: 7934 },
    annotationStrokes: [{ kind: 'text', points: [{ x: 0.75, y: 0.95 }], text: 'TestAnnotationText' }],
  };
  render(<ThumbnailStrip attachments={[file]} onRemove={vi.fn()} onUpdate={vi.fn()} />);
  fireEvent.pointerOver(screen.getByRole('button', { name: 'Preview hover.png' }));
  const images = screen.getAllByAltText(FILE.name);
  expect(images).toHaveLength(2);
  for (const img of images) {
    expect(img.getAttribute('src')).toBe(url + '?composer-preview=thumb');
    Object.defineProperties(img, { naturalWidth: { value: 448 }, naturalHeight: { value: 434 } });
    fireEvent.load(img);
    const overlay = img.parentElement!.querySelector('svg');
    expect(overlay?.getAttribute('viewBox')).toBe('0 0 8192 7934');
    expect(overlay?.querySelectorAll('[data-annotation-layer="stroke"] tspan')).toHaveLength(1);
  }
});

it('uses original geometry for legacy marked drafts until annotations are removed', () => {
  const url = `cindy-media://blobs/${'b'.repeat(64)}.png`;
  const file = { ...FILE, url };
  const marked = { ...file, annotationStrokes: [{ points: [{ x: 0.5, y: 0.5 }] }] };
  const props = { onRemove: vi.fn(), onUpdate: vi.fn() };
  const view = render(<ThumbnailStrip {...props} attachments={[marked]} />);
  expect(screen.getByAltText(FILE.name).getAttribute('src')).toBe(url);
  view.rerender(<ThumbnailStrip {...props} attachments={[file]} />);
  expect(screen.getByAltText(FILE.name).getAttribute('src')).toBe(url + '?composer-preview=thumb');
});

it('uses the larger hover tier after a large thumbnail loads and retains original geometry on legacy drafts', async () => {
  const url = 'cindy-media://blobs/' + 'e'.repeat(64) + '.jpg';
  const file = { ...FILE, url, annotationStrokes: [{ points: [{ x: 0.5, y: 0.5 }] }] };
  const readImagePreviewSize = vi.fn(async () => ({ width: 12884, height: 23635 }));
  vi.stubGlobal('electronAPI', { ...window.electronAPI, readImagePreviewSize });
  try {
    render(<ThumbnailStrip attachments={[file]} onRemove={vi.fn()} onUpdate={vi.fn()} />);
    const img = await screen.findByAltText(FILE.name);
    expect(img.getAttribute('src')).toBe(url + '?composer-preview=thumb');
    Object.defineProperties(img, { naturalWidth: { value: 140 }, naturalHeight: { value: 256 } });
    fireEvent.load(img);
    expect(img.parentElement?.querySelector('svg')?.getAttribute('viewBox')).toBe('0 0 12884 23635');
    fireEvent.pointerOver(screen.getByRole('button', { name: 'Preview hover.png' }));
    expect(screen.getAllByAltText(FILE.name).map(node => node.getAttribute('src'))).toEqual([
      url + '?composer-preview=thumb', url + '?composer-preview=1',
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('does not leave the hover preview floating after the opened image is closed', async () => {
  render(
    <ConfirmDialogProvider>
      <ThumbnailStrip attachments={[FILE]} onRemove={vi.fn()} onUpdate={vi.fn()} />
    </ConfirmDialogProvider>,
  );
  const thumbnail = screen.getByRole('button', { name: 'Preview hover.png' });

  fireEvent.pointerOver(thumbnail, { relatedTarget: document.body });
  expect(floatingPreview()).not.toBeNull();
  fireEvent.click(thumbnail);
  expect(floatingPreview()).toBeNull();

  const close = await screen.findByRole('button', { name: i18n.t('chat.lightbox.close') });
  fireEvent.pointerOver(close, { relatedTarget: document.body });
  expect(floatingPreview()).toBeNull();
  fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
  await vi.waitFor(() => expect(document.querySelector('[data-lightbox-layer]')).toBeNull());
  expect(floatingPreview()).toBeNull();

  fireEvent.pointerOver(thumbnail, { relatedTarget: document.body });
  expect(floatingPreview()).not.toBeNull();
  fireEvent.pointerOut(thumbnail, { relatedTarget: document.body });
  expect(floatingPreview()).toBeNull();
});

it('disables the preview of an attachment that points at a transfer address until its address is loadable', () => {
  const url = 'cindy-oss-attach://m/pending';
  const props = { onRemove: vi.fn(), onUpdate: vi.fn() };
  const view = render(
    <ConfirmDialogProvider><ThumbnailStrip {...props} attachments={[{ ...FILE, url, path: url }]} /></ConfirmDialogProvider>,
  );
  const unavailable = i18n.t('chat.imageMissing.unavailable');
  const thumbnail = screen.getByRole<HTMLButtonElement>('button', { name: `hover.png, ${unavailable}` });
  expect(thumbnail.disabled).toBe(true);
  expect(screen.queryByRole('button', { name: 'Preview hover.png' })).toBeNull();
  fireEvent.pointerOver(thumbnail, { relatedTarget: document.body });
  fireEvent.click(thumbnail);
  expect(document.querySelector('img')).toBeNull();
  expect(document.querySelector('[data-lightbox-layer]')).toBeNull();
  expect(thumbnail.querySelector('[aria-busy]')?.getAttribute('aria-busy')).toBe('false');
  fireEvent.click(screen.getByRole('button', { name: 'Remove hover.png' }));
  expect(props.onRemove).toHaveBeenCalledWith(FILE.id);

  view.rerender(<ConfirmDialogProvider><ThumbnailStrip {...props} attachments={[FILE]} /></ConfirmDialogProvider>);
  const loaded = screen.getByRole<HTMLButtonElement>('button', { name: 'Preview hover.png' });
  expect(loaded.disabled).toBe(false);
  expect(loaded.querySelector('img')?.getAttribute('src')).toContain(SRC);
  fireEvent.click(loaded);
  expect(document.querySelector('[data-lightbox-layer]')).not.toBeNull();
});

it('skips a transfer address when stepping between attachments', async () => {
  const transfer = { ...FILE, id: 'transfer', name: 'transfer.png', url: 'cindy-oss-attach://m/pending', path: 'cindy-oss-attach://m/pending' };
  const last = { ...FILE, id: 'last', name: 'last.png', url: 'cindy-media://blobs/last.png' };
  render(
    <ConfirmDialogProvider>
      <ThumbnailStrip onRemove={vi.fn()} onUpdate={vi.fn()} attachments={[FILE, transfer, last]} />
    </ConfirmDialogProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Preview hover.png' }));
  await screen.findByRole('button', { name: i18n.t('chat.lightbox.close') });
  fireEvent.keyDown(document.activeElement ?? document.body, { key: 'ArrowRight' });
  await vi.waitFor(() => expect(
    document.querySelector('[data-lightbox-layer]')?.querySelector(`img[src="${last.url}"]`),
  ).not.toBeNull());
  expect(document.querySelector(`img[src="${transfer.url}"]`)).toBeNull();
});
