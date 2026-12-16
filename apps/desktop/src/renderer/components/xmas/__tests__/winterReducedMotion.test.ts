// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';
import { winterReducedMotion } from '../winterReducedMotion';

describe('winterReducedMotion', () => {
  it('combines system and application motion preferences', () => {
    let changed: (() => void) | undefined;
    const appearance = {
      getSync: () => ({ motion: 0 }),
      onChanged: (listener: () => void) => { changed = listener; return () => { changed = undefined; }; },
    };
    const win = {
      matchMedia: () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
      electronAPI: { appearanceSettings: appearance },
    } as unknown as Window;
    const query = winterReducedMotion(win);
    const listener = vi.fn();
    query.addEventListener('change', listener);
    expect(query.matches).toBe(true);
    appearance.getSync = () => ({ motion: 1 });
    changed?.();
    expect(query.matches).toBe(false);
    expect(listener).toHaveBeenCalledOnce();
    query.removeEventListener('change', listener);
  });

  it('releases system and application subscriptions when aborted', () => {
    const systemListener = vi.fn();
    const removeSystemListener = vi.fn();
    const stopAppearance = vi.fn();
    const system = {
      matches: false,
      addEventListener: vi.fn((_type: string, listener: () => void) => systemListener.mockImplementation(listener)),
      removeEventListener: removeSystemListener,
    };
    const appearance = {
      getSync: () => ({ motion: 1 }),
      onChanged: vi.fn(() => stopAppearance),
    };
    const win = {
      matchMedia: () => system,
      electronAPI: { appearanceSettings: appearance },
    } as unknown as Window;
    const query = winterReducedMotion(win);
    const controller = new AbortController();
    const listener = vi.fn();
    query.addEventListener('change', listener, { signal: controller.signal });

    controller.abort();
    systemListener();

    expect(stopAppearance).toHaveBeenCalledOnce();
    expect(removeSystemListener).toHaveBeenCalledOnce();
    expect(listener).not.toHaveBeenCalled();
    expect(query.matches).toBe(false);
  });
});
