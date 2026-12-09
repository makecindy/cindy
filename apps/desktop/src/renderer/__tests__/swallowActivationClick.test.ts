import { describe, expect, it, vi } from 'vitest';

import {
  createSwallowActivationState,
  installSwallowActivationClick,
  type SwallowEventKind,
} from '../lib/swallowActivationClick';

describe('createSwallowActivationState', () => {
  it('blur → focus → down within the activation window swallows the whole gesture', () => {
    const state = createSwallowActivationState();

    expect(state.handle({ kind: 'blur', nowMs: 0 })).toBe(false);
    expect(state.handle({ kind: 'focus', nowMs: 1_000 })).toBe(false);

    expect(state.handle({ kind: 'pointerdown', nowMs: 1_010 })).toBe(true);
    expect(state.handle({ kind: 'mousedown', nowMs: 1_011 })).toBe(true);
    expect(state.handle({ kind: 'pointerup', nowMs: 1_050 })).toBe(true);
    expect(state.handle({ kind: 'mouseup', nowMs: 1_051 })).toBe(true);
    expect(state.handle({ kind: 'click', nowMs: 1_052 })).toBe(true);

    expect(state.handle({ kind: 'pointerdown', nowMs: 2_000 })).toBe(false);
    expect(state.handle({ kind: 'click', nowMs: 2_050 })).toBe(false);
  });

  it('focus without a prior blur does not arm the swallow', () => {
    const state = createSwallowActivationState();

    expect(state.handle({ kind: 'focus', nowMs: 0 })).toBe(false);
    expect(state.handle({ kind: 'pointerdown', nowMs: 10 })).toBe(false);
    expect(state.handle({ kind: 'mousedown', nowMs: 11 })).toBe(false);
    expect(state.handle({ kind: 'click', nowMs: 30 })).toBe(false);
  });

  it('down > 120ms after focus does not swallow (Alt+Tab then leisurely click)', () => {
    const state = createSwallowActivationState();

    state.handle({ kind: 'blur', nowMs: 0 });
    state.handle({ kind: 'focus', nowMs: 1_000 });

    expect(state.handle({ kind: 'pointerdown', nowMs: 1_300 })).toBe(false);
    expect(state.handle({ kind: 'mousedown', nowMs: 1_301 })).toBe(false);
    expect(state.handle({ kind: 'click', nowMs: 1_320 })).toBe(false);
  });

  it('keyboard refocus (Alt+Tab) then a click at 150ms is NOT swallowed', () => {
    const state = createSwallowActivationState();

    state.handle({ kind: 'blur', nowMs: 0 });
    state.handle({ kind: 'focus', nowMs: 1_000 });

    expect(state.handle({ kind: 'pointerdown', nowMs: 1_150 })).toBe(false);
    expect(state.handle({ kind: 'mousedown', nowMs: 1_151 })).toBe(false);
    expect(state.handle({ kind: 'click', nowMs: 1_170 })).toBe(false);
  });

  it('long-press activation still swallows the release + click after the hold', () => {
    const state = createSwallowActivationState();

    state.handle({ kind: 'blur', nowMs: 0 });
    state.handle({ kind: 'focus', nowMs: 100 });

    expect(state.handle({ kind: 'pointerdown', nowMs: 110 })).toBe(true);
    expect(state.handle({ kind: 'pointerup', nowMs: 2_100 })).toBe(true);
    expect(state.handle({ kind: 'mouseup', nowMs: 2_101 })).toBe(true);
    expect(state.handle({ kind: 'click', nowMs: 2_110 })).toBe(true);

    expect(state.handle({ kind: 'pointerdown', nowMs: 3_000 })).toBe(false);
  });

  it('a fresh non-activation press clears a stuck held state (release seen off-window)', () => {
    const state = createSwallowActivationState();

    state.handle({ kind: 'blur', nowMs: 0 });
    state.handle({ kind: 'focus', nowMs: 100 });
    expect(state.handle({ kind: 'pointerdown', nowMs: 110 })).toBe(true);

    expect(state.handle({ kind: 'pointerdown', nowMs: 5_000 })).toBe(false);
    expect(state.handle({ kind: 'mousedown', nowMs: 5_001 })).toBe(false);
    expect(state.handle({ kind: 'click', nowMs: 5_020 })).toBe(false);
  });

  it('re-blur mid-armed re-arms cleanly on the second focus (one activation cycle)', () => {
    const state = createSwallowActivationState();

    state.handle({ kind: 'blur', nowMs: 0 });
    state.handle({ kind: 'focus', nowMs: 100 });
    state.handle({ kind: 'blur', nowMs: 200 });
    state.handle({ kind: 'focus', nowMs: 300 });
    expect(state.handle({ kind: 'pointerdown', nowMs: 310 })).toBe(true);
    expect(state.handle({ kind: 'click', nowMs: 340 })).toBe(true);
  });
});

describe('installSwallowActivationClick (DOM adapter)', () => {
  function makeWindow(): {
    addEventListener: ReturnType<typeof vi.fn>;
    removeEventListener: ReturnType<typeof vi.fn>;
    listeners: Map<string, EventListener>;
    captureByType: Map<string, boolean>;
  } {
    const listeners = new Map<string, EventListener>();
    const captureByType = new Map<string, boolean>();
    return {
      addEventListener: vi.fn((type: string, listener: EventListener, capture?: boolean) => {
        listeners.set(type, listener);
        captureByType.set(type, capture === true);
      }),
      removeEventListener: vi.fn(),
      listeners,
      captureByType,
    };
  }

  const CAPTURE_BY_TYPE: Record<string, boolean> = {
    focus: false,
    blur: false,
    pointerdown: true,
    mousedown: true,
    pointerup: true,
    mouseup: true,
    click: true,
  };

  it('is a no-op on platforms that do not use the DOM adapter — no listeners registered', () => {
    for (const platform of ['darwin', 'freebsd', '']) {
      const win = makeWindow();
      const dispose = installSwallowActivationClick({
        window: win,
        platform,
        performanceNow: () => 0,
      });
      expect(win.addEventListener).not.toHaveBeenCalled();
      dispose();
      expect(win.removeEventListener).not.toHaveBeenCalled();
    }
  });

  it.each(['win32', 'linux'] as const)(
    'on %s wires focus/blur (bubble) and the pointer/mouse family (capture) only',
    (platform) => {
      const win = makeWindow();
      installSwallowActivationClick({
        window: win,
        platform,
        performanceNow: () => 0,
      });

      const expectedTypes = Object.keys(CAPTURE_BY_TYPE);
      expect(win.addEventListener).toHaveBeenCalledTimes(expectedTypes.length);
      for (const type of expectedTypes) {
        expect(win.listeners.has(type)).toBe(true);
        expect(win.captureByType.get(type)).toBe(CAPTURE_BY_TYPE[type]);
      }
      for (const type of ['auxclick', 'dblclick', 'contextmenu']) {
        expect(win.listeners.has(type)).toBe(false);
      }
    },
  );

  it.each(['win32', 'linux'] as const)(
    'on %s swallows a primary-button activation click, passes through non-primary buttons',
    (platform) => {
      const win = makeWindow();
      let now = 0;
      installSwallowActivationClick({
        window: win,
        platform,
        performanceNow: () => now,
      });

      function fire(kind: SwallowEventKind, button = 0): {
        stopImmediatePropagation: ReturnType<typeof vi.fn>;
        preventDefault: ReturnType<typeof vi.fn>;
      } {
        const stopImmediatePropagation = vi.fn();
        const preventDefault = vi.fn();
        const event = { stopImmediatePropagation, preventDefault, button } as unknown as Event;
        const listener = win.listeners.get(kind);
        if (!listener) throw new Error(`no listener for ${kind}`);
        listener(event);
        return { stopImmediatePropagation, preventDefault };
      }

      now = 0;
      fire('blur');
      now = 1_000;
      fire('focus');

      now = 1_010;
      const down = fire('pointerdown', 0);
      expect(down.stopImmediatePropagation).toHaveBeenCalledTimes(1);
      expect(down.preventDefault).toHaveBeenCalledTimes(1);

      now = 1_050;
      const click = fire('click', 0);
      expect(click.stopImmediatePropagation).toHaveBeenCalledTimes(1);
      expect(click.preventDefault).toHaveBeenCalledTimes(1);

      now = 3_000;
      const passthrough = fire('click', 0);
      expect(passthrough.stopImmediatePropagation).not.toHaveBeenCalled();
      expect(passthrough.preventDefault).not.toHaveBeenCalled();
    },
  );

  it('does not swallow right-click or middle-click activation (button !== 0)', () => {
    const win = makeWindow();
    let now = 0;
    installSwallowActivationClick({
      window: win,
      platform: 'win32',
      performanceNow: () => now,
    });

    function fire(kind: SwallowEventKind, button: number): ReturnType<typeof vi.fn> {
      const stopImmediatePropagation = vi.fn();
      const preventDefault = vi.fn();
      const event = { stopImmediatePropagation, preventDefault, button } as unknown as Event;
      win.listeners.get(kind)?.(event);
      return preventDefault;
    }

    now = 0;
    fire('blur', 0);
    now = 1_000;
    fire('focus', 0);

    now = 1_010;
    expect(fire('mousedown', 1)).not.toHaveBeenCalled();
    expect(fire('pointerdown', 2)).not.toHaveBeenCalled();
    expect(fire('mouseup', 1)).not.toHaveBeenCalled();

    now = 1_200;
    expect(fire('click', 0)).not.toHaveBeenCalled();
  });

  it('isEnabled=false short-circuits every event — nothing is swallowed even in the activation window', () => {
    const win = makeWindow();
    let now = 0;
    let enabled = false;
    installSwallowActivationClick({
      window: win,
      platform: 'win32',
      performanceNow: () => now,
      isEnabled: () => enabled,
    });

    function fire(kind: SwallowEventKind, button = 0): ReturnType<typeof vi.fn> {
      const stopImmediatePropagation = vi.fn();
      const preventDefault = vi.fn();
      const event = { stopImmediatePropagation, preventDefault, button } as unknown as Event;
      win.listeners.get(kind)?.(event);
      return preventDefault;
    }

    now = 0;
    fire('blur');
    now = 1_000;
    fire('focus');
    now = 1_010;
    expect(fire('pointerdown', 0)).not.toHaveBeenCalled();
    expect(fire('click', 0)).not.toHaveBeenCalled();

    enabled = true;
    now = 2_000;
    expect(fire('pointerdown', 0)).not.toHaveBeenCalled();

    now = 2_500;
    fire('blur');
    now = 3_000;
    fire('focus');
    now = 3_010;
    expect(fire('pointerdown', 0)).toHaveBeenCalledTimes(1);
  });

  it('dispose removes every listener it registered (capture flag preserved)', () => {
    const win = makeWindow();
    const dispose = installSwallowActivationClick({
      window: win,
      platform: 'win32',
      performanceNow: () => 0,
    });
    const addedCount = win.addEventListener.mock.calls.length;

    dispose();
    expect(win.removeEventListener).toHaveBeenCalledTimes(addedCount);
    for (const call of win.removeEventListener.mock.calls) {
      const [type, , capture] = call;
      expect(capture).toBe(CAPTURE_BY_TYPE[type]);
    }

    dispose();
    expect(win.removeEventListener).toHaveBeenCalledTimes(addedCount);
  });
});
