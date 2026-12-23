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
