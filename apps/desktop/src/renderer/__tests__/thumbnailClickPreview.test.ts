// @vitest-environment jsdom
import { createElement } from 'react';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ThumbnailStrip } from '../components/new-chat/ComposerAttachments';
import { ImageHoverPreview } from '../components/chat/ImageHoverPreview';
import type { AttachedFile } from '../lib/fileTypes';

vi.mock('@/components/chat/ImageLightbox', () => ({
  ImageLightbox: ({ src, onClose }: { src: string; onClose: () => void }) =>
    createElement('div', { role: 'dialog', 'aria-label': 'image preview' },
      createElement('img', { src, alt: 'preview image' }),
      createElement('button', { onClick: onClose }, 'Close preview')),
}));
vi.mock('@/components/chat/TextLightbox', () => ({
  TextLightbox: ({ filePath, fileName, onClose }: {
    filePath: string; fileName: string; onClose: () => void;
  }) => createElement('div', { role: 'dialog', 'aria-label': fileName },
    createElement('output', null, filePath),
    createElement('button', { onClick: onClose }, 'Close preview')),
  formatBytes: vi.fn(() => 'fixture size'),
}));
vi.mock('@/components/chat/ImageHoverPreview', () => ({ ImageHoverPreview: vi.fn(() => null) }));
vi.mock('../components/new-chat/AttachmentTypeThumb', () => ({ AttachmentTypeThumb: () => null }));
vi.mock('@/hooks/useStableTranslation', () => ({
  useStableTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('@/lib/remoteFileOpen', () => ({ openRemoteChatFile: vi.fn() }));

const image: AttachedFile = {
  id: 'image', name: 'shot.png', path: 'clipboard://shot.png', ext: '.png',
  size: 20, category: 'image', mimeType: 'image/png', url: 'cindy-media://blobs/shot.png',
};
const text: AttachedFile = {
  id: 'text', name: 'notes.txt', path: resolve('preview-fixture', 'notes.txt'), ext: '.txt',
  size: 10, category: 'text', mimeType: 'text/plain',
};

afterEach(cleanup);

it('makes an importing image removable but not previewable until its original is ready', () => {
  const onRemove = vi.fn();
  const view = render(createElement(ThumbnailStrip, {
    attachments: [], pendingImages: [{ id: image.id, name: image.name }], onRemove, onUpdate: vi.fn(),
  }));
  expect(view.container.querySelector('[aria-busy=true]')).not.toBeNull();
  expect(screen.queryByRole('img')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Preview shot.png' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Remove shot.png' }));
  expect(onRemove).toHaveBeenCalledWith(image.id);
  view.rerender(createElement(ThumbnailStrip, { attachments: [image], onRemove, onUpdate: vi.fn() }));
  const img = screen.getByAltText(image.name);
  expect(img.getAttribute('decoding')).toBe('async');
  expect(view.container.querySelector('[aria-busy=true]')).not.toBeNull();
  fireEvent.load(img);
  expect(view.container.querySelector('[aria-busy=true]')).toBeNull();
});

it('skips unchanged previews on composer updates and refreshes replaced images and actions', () => {
  const props = { attachments: [image], onRemove: vi.fn(), onUpdate: vi.fn() };
  const view = render(createElement(ThumbnailStrip, props));
  vi.mocked(ImageHoverPreview).mockClear();
  view.rerender(createElement(ThumbnailStrip, props));
  expect(ImageHoverPreview).not.toHaveBeenCalled();

  const replacement = { ...image, url: 'cindy-media://blobs/replaced.png' };
  const next = { ...props, attachments: [replacement] };
  view.rerender(createElement(ThumbnailStrip, next));
  expect(screen.getByAltText(image.name).getAttribute('src')).toBe(replacement.url);
  const onRemove = vi.fn();
  view.rerender(createElement(ThumbnailStrip, { ...next, onRemove }));
  fireEvent.click(screen.getByRole('button', { name: 'Remove shot.png' }));
  expect(onRemove).toHaveBeenCalledWith(image.id);
  expect(props.onRemove).not.toHaveBeenCalled();
});

it('opens the clicked image in ImageLightbox with its original source', () => {
  const url = `cindy-media://blobs/${'a'.repeat(64)}.png`;
  render(createElement(ThumbnailStrip, {
    attachments: [{ ...image, url }, text], onRemove: vi.fn(), onUpdate: vi.fn(),
  }));
  const previewUrl = screen.getByAltText(image.name).getAttribute('src');
  expect(previewUrl).toBe(`${url}?composer-preview=thumb`);
  expect(vi.mocked(ImageHoverPreview).mock.calls.at(-1)?.[0].src).toBe(previewUrl);
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Preview shot.png' }));
  const preview = screen.getByRole('dialog', { name: 'image preview' });
  expect(within(preview).getByAltText('preview image').getAttribute('src')).toBe(url);
  expect(screen.queryByRole('dialog', { name: text.name })).toBeNull();
  fireEvent.click(within(preview).getByRole('button', { name: 'Close preview' }));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('opens the clicked text file in TextLightbox with the matching path and name', async () => {
  render(createElement(ThumbnailStrip, {
    attachments: [image, text], onRemove: vi.fn(), onUpdate: vi.fn(),
  }));
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Preview notes.txt' }));
  const preview = await screen.findByRole('dialog', { name: text.name });
  expect(within(preview).getByRole('status').textContent).toBe(text.path);
  expect(screen.queryByRole('dialog', { name: 'image preview' })).toBeNull();
  fireEvent.click(within(preview).getByRole('button', { name: 'Close preview' }));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('removes image and text attachments without bubbling or opening a preview', async () => {
  const onRemove = vi.fn();
  const onTrayClick = vi.fn();
  render(createElement('div', { onClick: onTrayClick },
    createElement(ThumbnailStrip, { attachments: [image, text], onRemove, onUpdate: vi.fn() })));
  for (const file of [image, text]) {
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: `Remove ${file.name}` }));
    });
    expect(onRemove).toHaveBeenLastCalledWith(file.id);
    expect(onTrayClick).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  }
  expect(onRemove).toHaveBeenCalledTimes(2);
});
