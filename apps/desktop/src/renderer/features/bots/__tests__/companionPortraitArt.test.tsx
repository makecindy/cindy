// @vitest-environment jsdom
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  resetCompanionPortraitArtForTests,
  useCompanionPortraitArt,
} from '../animated-avatar/companionPortraitArt';

describe('companion portrait art cache', () => {
  let decodeCalls = 0;
  let failDecode = true;

  beforeEach(() => {
    decodeCalls = 0;
    failDecode = true;
    resetCompanionPortraitArtForTests();

    vi.stubGlobal(
      'Image',
      class {
        width = 500;
        height = 500;
        src = '';

        async decode(): Promise<void> {
          decodeCalls += 1;
          if (failDecode) {
            failDecode = false;
            throw new Error('image decode failed');
          }
        }
      },
    );

    const canvas = {
      width: 0,
      height: 0,
      getContext: () => ({ drawImage: vi.fn() }),
      toDataURL: () => 'data:image/png;base64,recovered',
    };
    const createElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tagName: any, options?: any) => {
      if (tagName === 'canvas') return canvas as unknown as HTMLCanvasElement;
      return createElement(tagName, options);
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('retries gallery decoding after a failed mount instead of caching null forever', async () => {
    const first = renderHook(() => useCompanionPortraitArt(5));
    await waitFor(() => expect(decodeCalls).toBe(1));
    first.unmount();

    const second = renderHook(() => useCompanionPortraitArt(5));
    await waitFor(() => expect(second.result.current).toBe('data:image/png;base64,recovered'));
    expect(decodeCalls).toBe(2);
  });
});
