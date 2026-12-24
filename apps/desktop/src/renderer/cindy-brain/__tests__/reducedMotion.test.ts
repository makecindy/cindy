// @vitest-environment jsdom

import { afterEach, expect, it, vi } from 'vitest';
import { watchReducedMotion } from '../reducedMotion';

afterEach(() => {
  vi.unstubAllGlobals();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

it('combines system and application motion preferences and releases both subscriptions', () => {
  const system = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal('matchMedia', () => system);
  let motion = 0;
  let changed = () => {};
  const offAppearance = vi.fn();
  Object.assign(window, { electronAPI: { appearanceSettings: {
    getSync: () => ({ motion }),
    onChanged: (listener: () => void) => { changed = listener; return offAppearance; },
  } } });
  const onChange = vi.fn();
  const watch = watchReducedMotion(onChange);
  expect(watch.reduced()).toBe(true);

  motion = 1;
  changed();
  changed();
  expect(watch.reduced()).toBe(false);
  expect(onChange).toHaveBeenCalledOnce();

  system.matches = true;
  system.dispatchEvent(new Event('change'));
  expect(watch.reduced()).toBe(true);
  expect(onChange).toHaveBeenCalledTimes(2);

  watch.dispose();
  system.matches = false;
  system.dispatchEvent(new Event('change'));
  expect(onChange).toHaveBeenCalledTimes(2);
  expect(offAppearance).toHaveBeenCalledOnce();
});
