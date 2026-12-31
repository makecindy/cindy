// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';

import { retryRemoteCardImage } from '../remoteCardMedia';
import { rewriteToRemoteMedia } from '../../../shared/remoteMediaUrl';

const image = `cindy-media://blobs/${'a'.repeat(64)}.png`;

function mount(src: string) {
  const img = document.createElement('img');
  img.setAttribute('src', src);
  Object.defineProperty(img, 'complete', { value: false });
  document.body.append(img);
  const reload = vi.spyOn(img, 'setAttribute');
  retryRemoteCardImage(img);
  return { img, reload };
}

describe('remote card image retry', () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.replaceChildren();
  });

  it('reloads a picture three times while the task computer is unreachable, then stops', () => {
    vi.useFakeTimers();
    const { img, reload } = mount(rewriteToRemoteMedia(image, 'host'));
    for (let failure = 0; failure < 5; failure += 1) {
      img.dispatchEvent(new Event('error'));
      vi.runAllTimers();
    }
    expect(reload).toHaveBeenCalledTimes(3);
  });

  it('asks for a new address each time, so the browser really requests the picture again', () => {
    vi.useFakeTimers();
    const first = rewriteToRemoteMedia(image, 'host');
    const { img } = mount(first);
    const seen = [first];
    for (let failure = 0; failure < 3; failure += 1) {
      img.dispatchEvent(new Event('error'));
      vi.runAllTimers();
      seen.push(img.getAttribute('src') ?? '');
    }
    expect(new Set(seen).size).toBe(4);
  });

  it('leaves local pictures and pictures removed from the card alone', () => {
    vi.useFakeTimers();
    const local = mount(image);
    const removed = mount(rewriteToRemoteMedia(image, 'host'));
    local.img.dispatchEvent(new Event('error'));
    removed.img.dispatchEvent(new Event('error'));
    removed.img.remove();
    vi.runAllTimers();
    expect(local.reload).not.toHaveBeenCalled();
    expect(removed.reload).not.toHaveBeenCalled();
  });
});
