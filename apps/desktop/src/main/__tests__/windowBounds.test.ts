import { describe, expect, it } from 'vitest';

import {
  isPointInWindowBounds,
  isPointInsideAnyWindow,
  resolveSessionDragPreviewBounds,
  resolveWindowBoundsBeside,
  resolveWindowBoundsNearPoint,
} from '../windowBounds';

const bounds = { x: 10, y: 20, width: 100, height: 80 };

describe('window bounds', () => {
  it('uses a half-open rectangle', () => {
    expect(isPointInWindowBounds({ x: 10, y: 20 }, bounds)).toBe(true);
    expect(isPointInWindowBounds({ x: 109, y: 99 }, bounds)).toBe(true);
    expect(isPointInWindowBounds({ x: 110, y: 99 }, bounds)).toBe(false);
    expect(isPointInWindowBounds({ x: 109, y: 100 }, bounds)).toBe(false);
  });

  it('recognizes any app window as an in-app drop target', () => {
    expect(
      isPointInsideAnyWindow({ x: 250, y: 150 }, [
        bounds,
        { x: 200, y: 100, width: 80, height: 80 },
      ]),
    ).toBe(true);
    expect(isPointInsideAnyWindow({ x: 500, y: 500 }, [bounds])).toBe(false);
  });

  it('places a detached task window with its title bar near the release point', () => {
    expect(
      resolveWindowBoundsNearPoint(
        { x: 1800, y: 200 },
        { width: 1200, height: 800 },
        { x: 1440, y: 0, width: 1920, height: 1080 },
      ),
    ).toEqual({ x: 1720, y: 176, width: 1200, height: 800 });
  });

  it('clamps detached windows to the target display work area', () => {
    expect(
      resolveWindowBoundsNearPoint(
        { x: 3300, y: 1000 },
        { width: 1200, height: 800 },
        { x: 1440, y: 0, width: 1920, height: 1080 },
      ),
    ).toEqual({ x: 2160, y: 280, width: 1200, height: 800 });
  });

  it('shrinks oversized detached windows to remain fully visible', () => {
    expect(
      resolveWindowBoundsNearPoint(
        { x: -1200, y: 200 },
        { width: 1600, height: 1000 },
        { x: -1440, y: 0, width: 1440, height: 900 },
      ),
    ).toEqual({ x: -1440, y: 0, width: 1440, height: 900 });
  });

  it.each([
    ['right', { x: 100, y: 60, width: 520, height: 760 }, { x: 632, y: 60 }],
    ['left', { x: 1900, y: 60, width: 520, height: 760 }, { x: 528, y: 60 }],
    ['below', { x: 1000, y: 40, width: 520, height: 300 }, { x: 1200, y: 352 }],
    ['above', { x: 1000, y: 1100, width: 520, height: 300 }, { x: 1200, y: 228 }],
  ])('opens %s of the neighboring window without covering it', (_side, neighbor, position) => {
    expect(
      resolveWindowBoundsBeside(neighbor, { width: 1360, height: 860 }, { x: 0, y: 25, width: 2560, height: 1415 }),
    ).toEqual({ ...position, width: 1360, height: 860 });
  });

  it('stays on screen and leaves the top of the neighboring window visible when there is no room', () => {
    expect(
      resolveWindowBoundsBeside(
        { x: 595, y: 112, width: 520, height: 760 },
        { width: 1360, height: 860 },
        { x: 0, y: 33, width: 1710, height: 1079 },
      ),
    ).toEqual({ x: 350, y: 252, width: 1360, height: 860 });
  });

  it('covers as little of the neighboring window as possible when it only partly fits beside it', () => {
    expect(
      resolveWindowBoundsBeside(
        { x: 100, y: 112, width: 520, height: 760 },
        { width: 1360, height: 860 },
        { x: 0, y: 33, width: 1710, height: 1079 },
      ),
    ).toEqual({ x: 350, y: 252, width: 1360, height: 860 });
  });

  it('shrinks to a neighboring display that is smaller than the requested size', () => {
    expect(
      resolveWindowBoundsBeside(
        { x: -1200, y: 100, width: 520, height: 600 },
        { width: 1600, height: 1000 },
        { x: -1440, y: 0, width: 1440, height: 900 },
      ),
    ).toEqual({ x: -1440, y: 0, width: 1440, height: 900 });
  });

  it('places the transient drag preview below the cursor and clamps it to the display', () => {
    expect(
      resolveSessionDragPreviewBounds(
        { x: 1800, y: 200 },
        { x: 1440, y: 0, width: 1920, height: 1080 },
      ),
    ).toEqual({ x: 1808, y: 208, width: 320, height: 68 });
    expect(
      resolveSessionDragPreviewBounds(
        { x: 3350, y: 1060 },
        { x: 1440, y: 0, width: 1920, height: 1080 },
      ),
    ).toEqual({ x: 3040, y: 1012, width: 320, height: 68 });
  });
});
