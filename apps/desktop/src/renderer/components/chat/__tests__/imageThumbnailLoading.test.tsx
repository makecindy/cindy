// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ImageGalleryContext } from '@/components/chat/ImageGalleryContext';
import { ImageLightbox } from '@/components/chat/ImageLightbox';
import { Tooltip } from '@/components/ui/tooltip';
import { FileBodyView } from '@/features/cc-agent/workdir-browse/FileBodyView';
import { MediaPreviewTabBody } from '@/features/right-sidebar/plugins/media-preview/MediaPreviewTabBody';
import type { TabKindHostContext } from '@/features/right-sidebar/types';
import { i18n } from '@/i18n';
import { rewriteToRemoteMedia, toRemoteMediaPreviewUrl, toRequestedRemoteMediaUrl } from '../../../../shared/remoteMediaUrl';

const REMOTE = rewriteToRemoteMedia('xdt-file://local/?path=%2Fwork%2Fscene.png', 'studio');
const NEXT = rewriteToRemoteMedia('xdt-file://local/?path=%2Fwork%2Fnext.png', 'studio');
const BLOB = 'cindy-media://blobs/' + 'a'.repeat(64) + '.png';
const BURNED = 'cindy-media://blobs/' + 'b'.repeat(64) + '.png';

const thumbnail = () => document.querySelector<HTMLImageElement>('img[data-image-thumbnail]');
const fullImage = () => document.querySelector<HTMLImageElement>('img:not([data-image-thumbnail])')!;

function setNatural(image: HTMLImageElement, width: number, height: number) {
  Object.defineProperty(image, 'naturalWidth', { configurable: true, value: width });
  Object.defineProperty(image, 'naturalHeight', { configurable: true, value: height });
}

function load(image: HTMLImageElement, width: number, height: number) {
  setNatural(image, width, height);
  fireEvent.load(image);
}

function holdDecode(image: HTMLImageElement) {
  const decoded = Promise.withResolvers<void>();
  Object.defineProperty(image, 'decode', { configurable: true, value: () => decoded.promise });
  return decoded;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('ImageLightbox while the full image loads', () => {
  it('shows the chat thumbnail at the final size until the full image is decoded', async () => {
    render(<ImageLightbox src={REMOTE} onClose={vi.fn()} />);
    expect(fullImage().getAttribute('src')).toBe(toRequestedRemoteMediaUrl(REMOTE));
    expect(thumbnail()?.getAttribute('src')).toBe(toRemoteMediaPreviewUrl(REMOTE));
    expect(thumbnail()?.style.visibility).toBe('hidden');

    load(thumbnail()!, 1024, 640);
    expect(thumbnail()?.style.visibility).toBe('visible');
    expect(fullImage().style.visibility).toBe('hidden');
    const { width, height } = fullImage().parentElement!.style;

    const decoded = holdDecode(fullImage());
    load(fullImage(), 2400, 1500);
    expect(thumbnail()?.style.visibility).toBe('visible');

    await act(async () => decoded.resolve());
    expect(thumbnail()).toBeNull();
    expect(fullImage().style.visibility).toBe('');
    expect(parseFloat(width)).toBeCloseTo(parseFloat(fullImage().style.width));
    expect(parseFloat(height)).toBeCloseTo(parseFloat(fullImage().style.height));
  });

  it('does not enlarge the thumbnail of an image that is smaller than the thumbnail limit', () => {
    render(<ImageLightbox src={REMOTE} onClose={vi.fn()} />);
    load(thumbnail()!, 300, 200);
    expect(fullImage().parentElement?.style.width).toBe('300px');
    expect(fullImage().parentElement?.style.height).toBe('200px');
  });

  it('never shows the thumbnail larger than the thumbnail itself when the original size is unknown', () => {
    vi.stubGlobal('innerWidth', 3000);
    vi.stubGlobal('innerHeight', 2000);
    render(<ImageLightbox src={REMOTE} onClose={vi.fn()} />);
    load(thumbnail()!, 1024, 640);
    expect(fullImage().parentElement?.style.width).toBe('1024px');
    expect(fullImage().parentElement?.style.height).toBe('640px');
  });

  it('keeps the thumbnail behind the retry message when the full image fails', () => {
    render(<ImageLightbox src={REMOTE} onClose={vi.fn()} />);
    load(thumbnail()!, 1024, 640);
    fireEvent.error(fullImage());
    expect(screen.getByRole('button', { name: i18n.t('attachmentPreview.retry') })).toBeTruthy();
    expect(thumbnail()?.style.visibility).toBe('visible');
  });

  it('shows each image’s own thumbnail when moving through the gallery', () => {
    render(
      <ImageGalleryContext.Provider value={[{ src: REMOTE }, { src: NEXT }]}>
        <ImageLightbox src={REMOTE} enableGallery onClose={vi.fn()} />
      </ImageGalleryContext.Provider>,
    );
    load(fullImage(), 2400, 1500);
    expect(thumbnail()).toBeNull();
    setNatural(fullImage(), 0, 0);
    fireEvent.keyDown(document.body, { key: 'ArrowRight' });
    expect(fullImage().getAttribute('src')).toBe(toRequestedRemoteMediaUrl(NEXT));
    expect(thumbnail()?.getAttribute('src')).toBe(toRemoteMediaPreviewUrl(NEXT));
  });

  it('does not request a thumbnail when the full image is already available', () => {
    vi.spyOn(HTMLImageElement.prototype, 'complete', 'get').mockReturnValue(true);
    vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(2400);
    render(<ImageLightbox src={REMOTE} onClose={vi.fn()} />);
    expect(thumbnail()).toBeNull();
  });

  it.each([
    ['the annotated thumbnail', [{ points: [{ x: 0.1, y: 0.1 }, { x: 0.5, y: 0.5 }] }], BURNED],
    ['the uncropped source', [{ kind: 'crop' as const, points: [{ x: 0.1, y: 0.1 }, { x: 0.5, y: 0.5 }] }], BLOB],
  ])('uses %s for an annotated image', (_name, strokes, source) => {
    render(
      <ImageLightbox src={BLOB} initialStrokes={strokes} annotationFallbackSrc={BURNED} onClose={vi.fn()} />,
    );
    expect(thumbnail()?.getAttribute('src')).toBe(source + '?composer-preview=1');
  });
});

it('shows the thumbnail in the sidebar viewer until the full image is decoded', async () => {
  const state = { kind: 'image' as const, src: REMOTE, name: 'scene.png' };
  render(<MediaPreviewTabBody state={state} ctx={{} as TabKindHostContext} />, { wrapper: Tooltip.Provider });
  load(thumbnail()!, 1024, 640);
  expect(thumbnail()?.style.visibility).toBe('visible');
  expect(fullImage().style.visibility).toBe('hidden');
  const decoded = holdDecode(fullImage());
  load(fullImage(), 2400, 1500);
  await act(async () => decoded.resolve());
  expect(thumbnail()).toBeNull();
  expect(fullImage().style.visibility).toBe('');
});

it('keeps the thumbnail in the sidebar viewer when the full image fails, and retries', () => {
  const state = { kind: 'image' as const, src: REMOTE, name: 'scene.png' };
  render(<MediaPreviewTabBody state={state} ctx={{} as TabKindHostContext} />, { wrapper: Tooltip.Provider });
  load(thumbnail()!, 1024, 640);
  fireEvent.error(fullImage());
  expect(screen.getByRole('img', { name: 'scene.png' }).getAttribute('src')).toBe(toRemoteMediaPreviewUrl(REMOTE));
  fireEvent.click(screen.getByRole('button', { name: i18n.t('attachmentPreview.retry') }));
  expect(thumbnail()?.style.visibility).toBe('visible');
  expect(fullImage().style.visibility).toBe('hidden');
});

it('shows the cover of a remote video in the sidebar viewer before it plays', () => {
  const src = rewriteToRemoteMedia('xdt-file://local/?path=%2Fwork%2Fclip.mp4', 'studio');
  render(
    <MediaPreviewTabBody state={{ kind: 'video', src, name: 'clip.mp4' }} ctx={{} as TabKindHostContext} />,
    { wrapper: Tooltip.Provider },
  );
  expect(document.querySelector('video')?.getAttribute('poster')).toBe(`${src}?video-cover=1`);
});

describe('file browser while a remote file downloads', () => {
  const open = (relPath: string, origin: { deviceId?: string; remoteHostId?: string }) => render(
    <FileBodyView
      visible
      workdir="/work"
      relPath={relPath}
      content={{ kind: 'fetching', requestId: 'r', received: 1, total: 4 }}
      {...origin}
    />,
    { wrapper: Tooltip.Provider },
  );

  it.each([
    ['scene.png', '?preview=1024'],
    ['clip.mp4', '?video-cover=1'],
  ])('shows a small picture of %s above the progress once it arrives', (name, suffix) => {
    open(name, { deviceId: 'studio' });
    const cover = document.querySelector('img')!;
    expect(cover.getAttribute('src')).toBe(
      rewriteToRemoteMedia(`xdt-file://local/?path=%2Fwork%2F${name}`, 'studio') + suffix,
    );
    expect(cover.parentElement?.classList.contains('hidden')).toBe(true);
    fireEvent.load(cover);
    expect(cover.parentElement?.classList.contains('hidden')).toBe(false);
  });

  it.each([
    ['notes.txt', { deviceId: 'studio' }],
    ['scene.png', { remoteHostId: 'host' }],
  ])('shows only the progress for %s from %o', (name, origin) => {
    open(name, origin);
    expect(document.querySelector('img')).toBeNull();
  });
});
