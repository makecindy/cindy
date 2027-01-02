// @vitest-environment jsdom

import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ImageLightbox } from '@/components/chat/ImageLightbox';

const SRC = 'cindy-media://blobs/source.png';
const OVERLAY = { width: 1000, height: 800 };
const TALL_FOOTER_HEIGHT = 188;
const EXPECTED_BOTTOM_INSET = 116;

function mountLightbox(caption?: string) {
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.tagName === 'FOOTER' ? TALL_FOOTER_HEIGHT : 0;
  });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const size = this.hasAttribute('data-lightbox-layer') ? OVERLAY : { width: 200, height: 100 };
    return { ...size, left: 0, top: 0, right: size.width, bottom: size.height, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
  });
  render(<ImageLightbox src={SRC} caption={caption} onClose={vi.fn()} />);
  const image = document.body.querySelector<HTMLImageElement>('img')!;
  Object.defineProperty(image, 'naturalWidth', { configurable: true, value: 200 });
  Object.defineProperty(image, 'naturalHeight', { configurable: true, value: 100 });
  fireEvent.load(image);
  return image;
}

function transformOf(image: HTMLImageElement): string {
  return image.parentElement!.style.transform;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('ImageLightbox double-click zoom center', () => {
  it('zooms around the visible image area when a tall caption reserves bottom space', () => {
    const image = mountLightbox('long caption');
    act(() => {
      fireEvent.doubleClick(image.parentElement!, { clientX: 600, clientY: 300 });
    });
    const centerY = (OVERLAY.height - EXPECTED_BOTTOM_INSET) / 2;
    expect(transformOf(image)).toBe(`translate(${-100}px, ${centerY - 300}px) scale(2)`);
  });

  it('keeps the geometric center when there is no caption', () => {
    const image = mountLightbox();
    act(() => {
      fireEvent.doubleClick(image.parentElement!, { clientX: 600, clientY: 300 });
    });
    expect(transformOf(image)).toBe('translate(-100px, 100px) scale(2)');
  });
});
