// @vitest-environment jsdom
import { createElement } from 'react';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ThumbnailStrip } from '../components/new-chat/ComposerAttachments';
import type { AttachedFile } from '../lib/fileTypes';

vi.mock('@/components/chat/ImageLightbox', async () => {
  const { useContext, useState } = await import('react');
  const { AttachmentCollectionContext } = await import(
    '../components/chat/AttachmentCollectionContext'
  );
  const { TextLightbox } = await import('../components/chat/TextLightbox');
  return {
    ImageLightbox: ({ src, onClose }: { src: string; onClose: () => void }) => {
      const items = useContext(AttachmentCollectionContext);
      const [index, setIndex] = useState(0);
      const item = items?.[index];
      const host = createElement(
        'div',
        { 'data-testid': 'collection-host', role: 'dialog', 'aria-label': 'image preview' },
        item && item.kind !== 'image'
          ? createElement(TextLightbox, {
              filePath: item.source,
              fileName: item.name,
              onClose,
            })
          : createElement('img', { src, alt: 'preview image' }),
        createElement(
          'button',
          { onClick: () => setIndex((current) => Math.min(current + 1, (items?.length ?? 1) - 1)) },
          'Switch to next item',
        ),
        createElement('button', { onClick: onClose }, 'Close preview'),
      );
      return host;
    },
  };
});
vi.mock('../components/chat/TextLightbox', () => ({
  TextLightbox: ({ filePath, fileName, onClose }: {
    filePath: string; fileName: string; onClose: () => void;
  }) => createElement('div', { role: 'dialog', 'aria-label': fileName },
    createElement('output', null, filePath),
    createElement('button', { onClick: onClose }, 'Close preview')),
  formatBytes: vi.fn(() => 'fixture size'),
}));
vi.mock('@/components/chat/TextLightbox', () => ({
  TextLightbox: ({ filePath, fileName, onClose }: {
    filePath: string; fileName: string; onClose: () => void;
  }) => createElement('div', { role: 'dialog', 'aria-label': fileName },
    createElement('output', null, filePath),
    createElement('button', { onClick: onClose }, 'Close preview')),
  formatBytes: vi.fn(() => 'fixture size'),
}));
vi.mock('@/components/chat/ImageHoverPreview', () => ({ ImageHoverPreview: () => null }));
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

it('opens the clicked image in ImageLightbox with its original source', () => {
  render(createElement(ThumbnailStrip, {
    attachments: [image, text], onRemove: vi.fn(), onUpdate: vi.fn(),
  }));
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Preview shot.png' }));
  const preview = screen.getByRole('dialog', { name: 'image preview' });
  expect(within(preview).getByAltText('preview image').getAttribute('src')).toBe(image.url);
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

it('keeps the collection host mounted when a mixed collection switches to a document', () => {
  render(createElement(ThumbnailStrip, {
    attachments: [image, text], onRemove: vi.fn(), onUpdate: vi.fn(),
  }));
  fireEvent.click(screen.getByRole('button', { name: 'Preview shot.png' }));
  const host = screen.getByTestId('collection-host');
  fireEvent.click(within(host).getByRole('button', { name: 'Switch to next item' }));

  expect(screen.getByTestId('collection-host')).toBe(host);
  expect(screen.getByRole('dialog', { name: text.name })).toBeTruthy();
});
