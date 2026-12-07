import { describe, expect, it } from 'vitest';

import {
  boundsFillWorkArea,
  fitReplacementStartupBounds,
  manageWindowStatePreservingNormalBounds,
  normalBoundsForPersistence,
  planWindowRestore,
  shouldTreatPersistedBoundsAsMaximized,
  type PersistableWindow,
  type WorkAreaScreen,
} from '../mainWindowWorkAreaBounds';

const workArea = { x: 0, y: 19, width: 1536, height: 845 };
const display = {
  bounds: { x: 0, y: 0, width: 1536, height: 864 },
  workArea,
};
const screenApi: WorkAreaScreen = {
  getPrimaryDisplay: () => display,
  getDisplayMatching: () => display,
};

describe('shouldTreatPersistedBoundsAsMaximized', () => {
  it('treats a non-maximized work-area rectangle as maximized on Windows', () => {
    expect(
      shouldTreatPersistedBoundsAsMaximized(
        { x: 2, y: 19, width: 1537, height: 846, isMaximized: false },
        screenApi,
        'win32',
      ),
    ).toBe(true);
  });

  it('leaves a normal window, an already maximized window, and other platforms alone', () => {
    const cases = [
      {
        state: { x: 128, y: 41, width: 1280, height: 800, isMaximized: false },
        platform: 'win32' as const,
        expected: false,
      },
      {
        state: { x: 0, y: 19, width: 1536, height: 845, isMaximized: true },
        platform: 'win32' as const,
        expected: false,
      },
      {
        state: { x: 0, y: 19, width: 1536, height: 845, isFullScreen: true },
        platform: 'win32' as const,
        expected: false,
      },
      {
        state: { x: 0, y: 19, width: 1536, height: 845, isMaximized: false },
        platform: 'darwin' as const,
        expected: false,
      },
    ];
    for (const { state, platform, expected } of cases) {
      expect(shouldTreatPersistedBoundsAsMaximized(state, screenApi, platform)).toBe(expected);
    }
  });
});

describe('normalBoundsForPersistence', () => {
  const previous = { x: 128, y: 41, width: 1280, height: 800 };

  it('keeps the previous restore size while the window fills the work area', () => {
    const win = {
      isMaximized: () => false,
      isMinimized: () => false,
      isFullScreen: () => false,
      isSnapped: () => true,
      getBounds: () => ({ x: 0, y: 19, width: 1536, height: 845 }),
    };
    expect(normalBoundsForPersistence(win, previous, screenApi, 'win32')).toEqual(previous);
  });

  it('keeps the previous size when bounds fill the work area even if isSnapped is false', () => {
    const win = {
      isMaximized: () => false,
      isMinimized: () => false,
      isFullScreen: () => false,
      isSnapped: () => false,
      getBounds: () => ({ x: 0, y: 19, width: 1536, height: 846 }),
    };
    expect(normalBoundsForPersistence(win, previous, screenApi, 'win32')).toEqual(previous);
  });

  it('returns null for a normal, maximized, or non-Windows window', () => {
    expect(
      normalBoundsForPersistence(
        {
          isMaximized: () => false,
          isMinimized: () => false,
          isFullScreen: () => false,
          getBounds: () => previous,
        },
        previous,
        screenApi,
        'win32',
      ),
    ).toBeNull();
    expect(
      normalBoundsForPersistence(
        {
          isMaximized: () => true,
          isMinimized: () => false,
          isFullScreen: () => false,
          isSnapped: () => true,
          getBounds: () => ({ x: 0, y: 19, width: 1536, height: 845 }),
        },
        previous,
        screenApi,
        'win32',
      ),
    ).toBeNull();
    expect(
      normalBoundsForPersistence(
        {
          isMaximized: () => false,
          isMinimized: () => false,
          isFullScreen: () => false,
          isSnapped: () => true,
          getBounds: () => ({ x: 0, y: 19, width: 1536, height: 845 }),
        },
        previous,
        screenApi,
        'darwin',
      ),
    ).toBeNull();
  });

  it('does not invent a restore size when nothing normal was seen yet', () => {
    const current = { x: 0, y: 19, width: 1536, height: 845 };
    expect(
      normalBoundsForPersistence(
        {
          isMaximized: () => false,
          isMinimized: () => false,
          isFullScreen: () => false,
          isSnapped: () => true,
          getBounds: () => current,
        },
        null,
        screenApi,
        'win32',
      ),
    ).toEqual(current);
    expect(boundsFillWorkArea({ x: 0, y: 19, width: 1400, height: 845 }, workArea)).toBe(false);
  });

  it('leaves a half-screen snap at its own size instead of marking it maximized', () => {
    const half = { x: 0, y: 19, width: 768, height: 845 };
    const win = {
      isMaximized: () => false,
      isMinimized: () => false,
      isFullScreen: () => false,
      isSnapped: () => true,
      getBounds: () => half,
    };
    expect(normalBoundsForPersistence(win, previous, screenApi, 'win32')).toBeNull();
  });
});

describe('manageWindowStatePreservingNormalBounds', () => {
  function createWindow(initial: { x: number; y: number; width: number; height: number }) {
    let bounds = { ...initial };
    const listeners = new Map<string, Array<() => void>>();
    const win: PersistableWindow & { on(event: string, listener: () => void): void } = {
      isMaximized: () => false,
      isMinimized: () => false,
      isFullScreen: () => false,
      isSnapped: () => false,
      getBounds: () => bounds,
      on: (event, listener) => {
        const list = listeners.get(event) ?? [];
        list.push(listener);
        listeners.set(event, list);
      },
    };
    return {
      win,
      setBounds: (next: typeof bounds) => {
        bounds = next;
      },
      emit: (event: string) => {
        for (const listener of listeners.get(event) ?? []) listener();
      },
    };
  }

  it('gives the keeper the last normal size while snapped without replacing getBounds', () => {
    const window = createWindow({ x: 128, y: 41, width: 1280, height: 800 });
    const liveGetBounds = window.win.getBounds;
    const seen: Array<{ x: number; y: number; width: number; height: number }> = [];
    manageWindowStatePreservingNormalBounds(
      {
        manage: (win) => {
          const read = win.getBounds.bind(win);
          win.on?.('resize', () => seen.push(read()));
          win.on?.('close', () => seen.push(read()));
        },
      },
      window.win,
      screenApi,
      'win32',
    );

    window.win.isSnapped = () => true;
    window.setBounds({ x: 0, y: 19, width: 1536, height: 845 });
    window.emit('resize');
    window.emit('close');
    expect(seen).toEqual([
      { x: 128, y: 41, width: 1280, height: 800 },
      { x: 128, y: 41, width: 1280, height: 800 },
    ]);
    expect(window.win.getBounds).toBe(liveGetBounds);
    expect(window.win.getBounds()).toEqual({ x: 0, y: 19, width: 1536, height: 845 });
  });

  it('remembers a later normal size after the user restores and resizes', () => {
    const window = createWindow({ x: 0, y: 19, width: 1536, height: 845 });
    window.win.isSnapped = () => true;
    const seen: Array<{ width: number }> = [];
    manageWindowStatePreservingNormalBounds(
      {
        manage: (win) => {
          const read = win.getBounds.bind(win);
          win.on?.('resize', () => seen.push(read()));
        },
      },
      window.win,
      screenApi,
      'win32',
    );

    window.win.isSnapped = () => false;
    window.setBounds({ x: 40, y: 40, width: 1100, height: 720 });
    window.emit('resize');
    window.win.isSnapped = () => true;
    window.setBounds({ x: 0, y: 19, width: 1536, height: 845 });
    window.emit('resize');
    expect(seen.map((bounds) => bounds.width)).toEqual([1100, 1100]);
  });

  it('forwards prototype methods instead of spreading them off the window', () => {
    const window = createWindow({ x: 128, y: 41, width: 1280, height: 800 });
    const proto = {
      isMaximized: () => false,
      isMinimized: () => false,
      isFullScreen: () => false,
      isSnapped: () => false,
    };
    const bare = Object.create(proto) as PersistableWindow & {
      getBounds(): { x: number; y: number; width: number; height: number };
      on(event: string, listener: () => void): void;
    };
    bare.getBounds = window.win.getBounds;
    bare.on = window.win.on;
    window.win = bare;
    expect(Object.hasOwn(window.win, 'isMaximized')).toBe(false);

    const managed: PersistableWindow[] = [];
    manageWindowStatePreservingNormalBounds(
      { manage: (win) => managed.push(win) },
      window.win,
      screenApi,
      'win32',
    );

    proto.isSnapped = () => true;
    window.setBounds({ x: 0, y: 19, width: 1536, height: 845 });
    expect(() => managed[0]?.isMaximized()).not.toThrow();
    expect(managed[0]?.isMaximized()).toBe(true);
    expect(managed[0]?.getBounds()).toEqual({ x: 128, y: 41, width: 1280, height: 800 });
    expect(window.win.getBounds()).toEqual({ x: 0, y: 19, width: 1536, height: 845 });
  });

  it('persists maximize intent with the old size, then restores maximized on relaunch', () => {
    const window = createWindow({ x: 128, y: 41, width: 1280, height: 800 });
    const saved: {
      x?: number;
      y?: number;
      width?: number;
      height?: number;
      isMaximized?: boolean;
    } = {};
    manageWindowStatePreservingNormalBounds(
      {
        manage: (win) => {
          const read = win.getBounds.bind(win);
          const write = () => {
            const bounds = read();
            const normal = !win.isMaximized() && !win.isMinimized() && !win.isFullScreen();
            if (normal) Object.assign(saved, bounds);
            saved.isMaximized = win.isMaximized();
          };
          win.on?.('resize', write);
          win.on?.('close', write);
        },
      },
      window.win,
      screenApi,
      'win32',
    );

    window.emit('resize');
    window.win.isSnapped = () => true;
    window.setBounds({ x: 0, y: 19, width: 1536, height: 845 });
    window.emit('resize');
    window.emit('close');

    expect(saved).toMatchObject({
      x: 128,
      y: 41,
      width: 1280,
      height: 800,
      isMaximized: true,
    });
    expect(window.win.isMaximized()).toBe(false);
    expect(
      shouldTreatPersistedBoundsAsMaximized(
        {
          x: saved.x ?? 0,
          y: saved.y ?? 0,
          width: saved.width ?? 0,
          height: saved.height ?? 0,
          isMaximized: false,
        },
        screenApi,
        'win32',
      ),
    ).toBe(false);

    const relaunch = planWindowRestore(
      {
        x: saved.x ?? 0,
        y: saved.y ?? 0,
        width: saved.width ?? 0,
        height: saved.height ?? 0,
        isMaximized: saved.isMaximized,
      },
      screenApi,
      { platform: 'win32' },
    );
    expect(relaunch).toEqual({ restoreMaximized: true, replaceWithDefaultSize: false });
  });

  it('keeps the maximize intent when a filled window is minimized and then quit', () => {
    const window = createWindow({ x: 128, y: 41, width: 1280, height: 800 });
    const saved: { width?: number; isMaximized?: boolean } = {};
    manageWindowStatePreservingNormalBounds(
      {
        manage: (win) => {
          const read = win.getBounds.bind(win);
          const write = () => {
            const normal = !win.isMaximized() && !win.isMinimized() && !win.isFullScreen();
            if (normal) saved.width = read().width;
            saved.isMaximized = win.isMaximized();
          };
          win.on?.('resize', write);
          win.on?.('close', write);
        },
      },
      window.win,
      screenApi,
      'win32',
    );

    window.emit('resize');
    window.win.isSnapped = () => true;
    window.setBounds({ x: 0, y: 19, width: 1536, height: 845 });
    window.emit('resize');
    window.win.isMinimized = () => true;
    window.setBounds({ x: 128, y: 41, width: 1280, height: 800 });
    window.emit('close');

    expect(saved).toEqual({ width: 1280, isMaximized: true });
    expect(
      planWindowRestore(
        { x: 128, y: 41, width: 1280, height: 800, isMaximized: saved.isMaximized },
        screenApi,
        { platform: 'win32' },
      ).restoreMaximized,
    ).toBe(true);
  });

  it('does not mark a normal window maximized just because it was minimized', () => {
    const window = createWindow({ x: 128, y: 41, width: 1280, height: 800 });
    const saved: { width?: number; isMaximized?: boolean } = {};
    manageWindowStatePreservingNormalBounds(
      {
        manage: (win) => {
          const read = win.getBounds.bind(win);
          const write = () => {
            if (!win.isMaximized() && !win.isMinimized() && !win.isFullScreen()) {
              saved.width = read().width;
            }
            saved.isMaximized = win.isMaximized();
          };
          win.on?.('close', write);
        },
      },
      window.win,
      screenApi,
      'win32',
    );

    window.win.isMinimized = () => true;
    window.emit('close');
    expect(saved).toEqual({ isMaximized: false });
  });

  it('moves the saved restore rectangle onto the display the filled window was dragged to', () => {
    const displayA = {
      bounds: { x: 0, y: 0, width: 1536, height: 864 },
      workArea: { x: 0, y: 19, width: 1536, height: 845 },
    };
    const displayB = {
      bounds: { x: 1920, y: 0, width: 1536, height: 864 },
      workArea: { x: 1920, y: 19, width: 1536, height: 845 },
    };
    const twoScreens: WorkAreaScreen = {
      getPrimaryDisplay: () => displayA,
      getDisplayMatching: (rect) => (rect.x >= 1920 ? displayB : displayA),
    };
    const window = createWindow({ x: 128, y: 41, width: 1280, height: 800 });
    const saved: { x?: number; y?: number; width?: number; height?: number; isMaximized?: boolean } =
      {};
    const seen: Array<{ x: number; y: number }> = [];
    manageWindowStatePreservingNormalBounds(
      {
        manage: (win) => {
          const read = win.getBounds.bind(win);
          const write = () => {
            const bounds = read();
            seen.push({ x: bounds.x, y: bounds.y });
            const normal = !win.isMaximized() && !win.isMinimized() && !win.isFullScreen();
            if (normal) Object.assign(saved, bounds);
            saved.isMaximized = win.isMaximized();
          };
          win.on?.('resize', write);
          win.on?.('close', write);
        },
      },
      window.win,
      twoScreens,
      'win32',
    );

    window.emit('resize');
    window.win.isSnapped = () => true;
    window.setBounds({ x: 0, y: 19, width: 1536, height: 845 });
    window.emit('resize');
    window.setBounds({ x: 1920, y: 19, width: 1536, height: 845 });
    window.emit('move');
    window.emit('close');

    const onB = seen.filter((bounds) => bounds.x >= 1920 && bounds.x < 1920 + 1536);
    expect(onB.length).toBeGreaterThan(0);
    expect(saved).toMatchObject({ x: 2048, y: 41, width: 1280, height: 800, isMaximized: true });
  });

  it('keeps the restore rectangle strictly inside a shorter display', () => {
    const tall = {
      bounds: { x: 0, y: 0, width: 1536, height: 864 },
      workArea: { x: 0, y: 19, width: 1536, height: 845 },
    };
    const short = {
      bounds: { x: 1920, y: 0, width: 1280, height: 720 },
      workArea: { x: 1920, y: 40, width: 1280, height: 680 },
    };
    const screens: WorkAreaScreen = {
      getPrimaryDisplay: () => tall,
      getDisplayMatching: (rect) => (rect.x >= 1920 ? short : tall),
    };
    const window = createWindow({ x: 128, y: 41, width: 1280, height: 800 });
    const saved: { x?: number; y?: number; width?: number; height?: number; isMaximized?: boolean } =
      {};
    manageWindowStatePreservingNormalBounds(
      {
        manage: (win) => {
          const read = win.getBounds.bind(win);
          const write = () => {
            const normal = !win.isMaximized() && !win.isMinimized() && !win.isFullScreen();
            if (normal) Object.assign(saved, read());
            saved.isMaximized = win.isMaximized();
          };
          win.on?.('resize', write);
          win.on?.('close', () => {
            write();
            write();
          });
        },
      },
      window.win,
      screens,
      'win32',
    );

    window.emit('resize');
    window.win.isSnapped = () => true;
    window.setBounds(short.workArea);
    window.emit('move');
    window.emit('close');

    expect(saved.isMaximized).toBe(true);
    expect(saved.x).toBeGreaterThanOrEqual(short.workArea.x);
    expect(saved.y).toBeGreaterThanOrEqual(short.workArea.y);
    expect((saved.width ?? 0) < short.workArea.width || (saved.height ?? 0) < short.workArea.height).toBe(
      true,
    );
    expect(
      planWindowRestore(
        {
          x: saved.x ?? 0,
          y: saved.y ?? 0,
          width: saved.width ?? 0,
          height: saved.height ?? 0,
          isMaximized: true,
        },
        screens,
        { platform: 'win32' },
      ),
    ).toEqual({ restoreMaximized: true, replaceWithDefaultSize: false });
  });

  it('relocates a restore rectangle whose display has disconnected', () => {
    const surviving = {
      bounds: { x: 0, y: 0, width: 1536, height: 864 },
      workArea: { x: 0, y: 19, width: 1536, height: 845 },
    };
    const onlyScreen: WorkAreaScreen = {
      getPrimaryDisplay: () => surviving,
      getDisplayMatching: () => surviving,
    };
    const window = createWindow({ x: -1800, y: 40, width: 1280, height: 800 });
    const saved: { x?: number; y?: number; width?: number; height?: number } = {};
    manageWindowStatePreservingNormalBounds(
      {
        manage: (win) => {
          const read = win.getBounds.bind(win);
          const write = () => {
            if (!win.isMaximized() && !win.isMinimized() && !win.isFullScreen()) {
              Object.assign(saved, read());
            }
          };
          win.on?.('resize', write);
          win.on?.('close', write);
        },
      },
      window.win,
      onlyScreen,
      'win32',
    );

    window.win.isSnapped = () => true;
    window.setBounds(surviving.workArea);
    window.emit('move');
    window.emit('close');

    expect(saved.x).toBeGreaterThanOrEqual(surviving.workArea.x);
    expect(saved.y).toBeGreaterThanOrEqual(surviving.workArea.y);
    expect((saved.x ?? 0) + (saved.width ?? 0)).toBeLessThanOrEqual(
      surviving.workArea.x + surviving.workArea.width,
    );
    expect((saved.y ?? 0) + (saved.height ?? 0)).toBeLessThanOrEqual(
      surviving.workArea.y + surviving.workArea.height,
    );
  });

  it('keeps the window minimum when a short display can still hold it', () => {
    const tall = {
      bounds: { x: 0, y: 0, width: 1536, height: 864 },
      workArea: { x: 0, y: 19, width: 1536, height: 845 },
    };
    const short = {
      bounds: { x: 1920, y: 0, width: 1280, height: 680 },
      workArea: { x: 1920, y: 40, width: 1280, height: 640 },
    };
    const screens: WorkAreaScreen = {
      getPrimaryDisplay: () => tall,
      getDisplayMatching: (rect) => (rect.x >= 1920 ? short : tall),
    };
    const window = createWindow({ x: 128, y: 41, width: 1280, height: 800 });
    const saved: { x?: number; y?: number; width?: number; height?: number } = {};
    manageWindowStatePreservingNormalBounds(
      {
        manage: (win) => {
          const read = win.getBounds.bind(win);
          const write = () => {
            if (!win.isMaximized() && !win.isMinimized() && !win.isFullScreen()) {
              Object.assign(saved, read());
            }
          };
          win.on?.('resize', write);
          win.on?.('close', () => {
            write();
            write();
          });
        },
      },
      window.win,
      screens,
      'win32',
    );

    window.emit('resize');
    window.win.isSnapped = () => true;
    window.setBounds(short.workArea);
    window.emit('move');
    window.emit('close');

    expect(saved.height).toBeGreaterThanOrEqual(600);
    expect(saved.height).toBeLessThan(short.workArea.height);
    expect((saved.y ?? 0) + (saved.height ?? 0)).toBeLessThanOrEqual(
      short.workArea.y + short.workArea.height,
    );
  });

  it('shrinks a restore rectangle that is only one pixel short of the work area', () => {
    const screen = {
      bounds: { x: 0, y: 0, width: 1280, height: 720 },
      workArea: { x: 0, y: 0, width: 1280, height: 680 },
    };
    const screens: WorkAreaScreen = {
      getPrimaryDisplay: () => screen,
      getDisplayMatching: () => screen,
    };
    const window = createWindow({ x: 0, y: 0, width: 1279, height: 679 });
    const saved: { x?: number; y?: number; width?: number; height?: number; isMaximized?: boolean } =
      {};
    manageWindowStatePreservingNormalBounds(
      {
        manage: (win) => {
          const read = win.getBounds.bind(win);
          const write = () => {
            const normal = !win.isMaximized() && !win.isMinimized() && !win.isFullScreen();
            if (normal) Object.assign(saved, read());
            saved.isMaximized = win.isMaximized();
          };
          win.on?.('resize', write);
          win.on?.('close', () => {
            write();
            write();
          });
        },
      },
      window.win,
      screens,
      'win32',
    );

    window.emit('resize');
    window.win.isSnapped = () => true;
    window.setBounds(screen.workArea);
    window.emit('move');
    window.emit('close');

    expect(saved).not.toMatchObject({ width: 1279, height: 679 });
    expect(
      boundsFillWorkArea(
        {
          x: saved.x ?? 0,
          y: saved.y ?? 0,
          width: saved.width ?? 0,
          height: saved.height ?? 0,
        },
        screen.workArea,
      ),
    ).toBe(false);
  });
});

describe('fitReplacementStartupBounds', () => {
  it('shrinks the default startup size onto a short work area without going under the minimum', () => {
    const workArea = { x: 0, y: 40, width: 1280, height: 680 };
    const fitted = fitReplacementStartupBounds(
      { x: 0, y: 40 },
      { width: 1280, height: 800 },
      workArea,
    );

    expect(fitted.height).toBeGreaterThanOrEqual(600);
    expect(fitted.height).toBeLessThan(workArea.height);
    expect(fitted.y + fitted.height).toBeLessThanOrEqual(workArea.y + workArea.height);
    expect(fitted.x).toBeGreaterThanOrEqual(workArea.x);
    expect(fitted.width).toBeLessThanOrEqual(workArea.width);
  });

  it('does not recreate the work area when the default size already equals it', () => {
    const workArea = { x: 100, y: 20, width: 1280, height: 800 };
    const fitted = fitReplacementStartupBounds(
      { x: 100, y: 20 },
      { width: 1280, height: 800 },
      workArea,
    );

    expect(fitted.x).toBeGreaterThanOrEqual(workArea.x);
    expect(fitted.y).toBeGreaterThanOrEqual(workArea.y);
    expect(fitted.x + fitted.width).toBeLessThanOrEqual(workArea.x + workArea.width);
    expect(fitted.y + fitted.height).toBeLessThanOrEqual(workArea.y + workArea.height);
    expect(fitted.width === workArea.width && fitted.height === workArea.height).toBe(false);
  });
});
