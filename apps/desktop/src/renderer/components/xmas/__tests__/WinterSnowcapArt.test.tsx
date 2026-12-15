// @vitest-environment jsdom

import { act, render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  atlas: {},
  loadSnowAtlas: vi.fn(),
  makeSnowPainter: vi.fn(),
  painter: vi.fn(),
  resizeCallback: null as ResizeObserverCallback | null,
}));

vi.mock('../winterSnowcapEngine', () => ({
  SNOW_TOTAL_SECONDS: 60,
  loadSnowAtlas: mocks.loadSnowAtlas,
  makeSnowPainter: mocks.makeSnowPainter,
}));

vi.mock('../winterReducedMotion', () => ({
  winterReducedMotion: () => ({
    matches: true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }),
}));

vi.mock('../winterWindowShown', () => ({
  watchWinterWindowShown: () => ({ shown: () => true, dispose: vi.fn() }),
}));

vi.mock('../winterSnowTap', () => ({
  SNOW_TAP_MS: 8500,
  makeSnowTapPainter: () => vi.fn(),
  pressSnow: vi.fn(() => ({ u: 0, at: 0, initial: 0, target: 1 })),
  sameScoop: vi.fn(() => false),
}));

vi.mock('../winterSnowPuff', () => ({ snowPuff: vi.fn() }));

vi.mock('../winterCatCarry', () => ({ WINTER_CAT_IMPACT: 'winter-cat-impact' }));

import { WinterSnowcapArt } from '../WinterSnowcapArt';

describe('WinterSnowcapArt', () => {
  beforeEach(() => {
    mocks.loadSnowAtlas.mockReset();
    mocks.makeSnowPainter.mockReset();
    mocks.painter.mockReset();
    mocks.resizeCallback = null;
    mocks.makeSnowPainter.mockReturnValue(mocks.painter);
    mocks.loadSnowAtlas.mockReturnValue(new Promise(resolve => { resolve(mocks.atlas); }));
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: ResizeObserverCallback) { mocks.resizeCallback = callback; }
      observe() {}
      disconnect() {}
    });
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => ({
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      getImageData: vi.fn(() => new ImageData(100, 20)),
    } as unknown as CanvasRenderingContext2D));
    vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue({
      width: 100, height: 20, top: 0, right: 100, bottom: 20, left: 0, x: 0, y: 0, toJSON: () => {},
    });
  });

  it('draws the first static frame when the atlas resolves after sizing', async () => {
    const view = render(<WinterSnowcapArt typing={null} />);
    act(() => mocks.resizeCallback?.([], {} as ResizeObserver));

    await act(async () => {});

    expect(mocks.makeSnowPainter).toHaveBeenCalledWith(mocks.atlas);
    expect(mocks.painter).toHaveBeenCalled();
    view.unmount();
  });
});
