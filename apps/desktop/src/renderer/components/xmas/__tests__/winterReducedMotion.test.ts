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
});
