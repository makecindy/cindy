// @vitest-environment jsdom
import { act, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { miniKey } from '../../cc-agent/sidebar/miniRowStatus';
import {
  desktopCatHome,
  ensureDesktopCatKey,
  pickDesktopCatKey,
  preferDesktopCatKey,
  resetDesktopCatHomeForTests,
  setDesktopCatAway,
  useDesktopCatAway,
} from '../desktopCatHome';

function placeCat(key: string, rect: { left: number; top: number; size: number }) {
  const slot = document.createElement('span');
  slot.dataset.miniCatKey = key;
  const pet = document.createElement('div');
  slot.append(pet);
  const box = () =>
    ({
      left: rect.left,
      top: rect.top,
      right: rect.left + rect.size,
      bottom: rect.top + rect.size,
      width: rect.size,
      height: rect.size,
      x: rect.left,
      y: rect.top,
      toJSON() {},
    }) as DOMRect;
  slot.getBoundingClientRect = box;
  pet.getBoundingClientRect = box;
  document.body.append(slot);
  return slot;
}
function Probe({ k }: { k: string }) {
  return <i data-away={String(useDesktopCatAway(k))} />;
}

afterEach(() => {
  document.body.innerHTML = '';
  resetDesktopCatHomeForTests();
});

describe('one cat between the chat column and the desktop', () => {
  const nova = miniKey('nova');
  const kit = miniKey('kit');
  it('prefers the cat of the companion being viewed, then the first visible one', () => {
    placeCat(kit, { left: 10, top: 40, size: 28 });
    placeCat(nova, { left: 10, top: 90, size: 28 });
    expect(pickDesktopCatKey('nova')).toBe(nova);
    expect(pickDesktopCatKey('other')).toBe(kit);
  });
  it('flies out from the companion chosen in its own menu, once', () => {
    placeCat(kit, { left: 10, top: 40, size: 28 });
    placeCat(nova, { left: 10, top: 90, size: 28 });
    preferDesktopCatKey(nova);
    expect(pickDesktopCatKey('kit')).toBe(nova);
    setDesktopCatAway(true, 'kit');
    expect(render(<Probe k={nova} />).container.querySelector('i')?.dataset.away).toBe('true');
    setDesktopCatAway(false);
    expect(pickDesktopCatKey('kit')).toBe(kit);
  });
  it('reports the cat centre and size so the desktop cat can start exactly over it', () => {
    placeCat(nova, { left: 20, top: 100, size: 32 });
    expect(desktopCatHome('nova')).toEqual({
      key: nova,
      rect: { x: 36, y: 116, size: 32 },
    });
  });
  it('has no start point when the cat is scrolled away (the desktop cat condenses in place)', () => {
    placeCat(nova, { left: 20, top: -200, size: 32 });
    expect(desktopCatHome('nova').rect).toBeNull();
  });
  it('hides only the cat that left, and shows it again when it returns', () => {
    placeCat(nova, { left: 20, top: 100, size: 32 });
    placeCat(kit, { left: 20, top: 150, size: 32 });
    const view = render(
      <>
        <Probe k={nova} />
        <Probe k={kit} />
      </>,
    );
    const states = () => [...view.container.querySelectorAll('i')].map((el) => el.dataset.away);
    expect(states()).toEqual(['false', 'false']);
    act(() => {
      desktopCatHome('nova');
      setDesktopCatAway(true, 'nova');
    });
    expect(states()).toEqual(['true', 'false']);
    act(() => setDesktopCatAway(true, 'kit'));
    expect(states()).toEqual(['true', 'false']);
    act(() => setDesktopCatAway(false));
    expect(states()).toEqual(['false', 'false']);
  });
  it('hides the right cat once the chat column draws, when the desktop cat was restored at launch', () => {
    const view = render(<Probe k={nova} />);
    const state = () => view.container.querySelector('i')?.dataset.away;
    act(() => setDesktopCatAway(true, 'nova'));
    expect(state()).toBe('false');
    placeCat(nova, { left: 20, top: 100, size: 32 });
    act(() => ensureDesktopCatKey('nova'));
    expect(state()).toBe('true');
  });
});
