// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WINTER_CAT_IMPACT, winterCatCarry, type WinterCatImpact } from '../winterCatCarry';

let frames: FrameRequestCallback[] = [];
let clock = 0;

function advance(ms: number) {
  for (let t = 0; t < ms; t += 16) {
    clock += 16;
    const due = frames; frames = [];
    for (const run of due) run(clock);
  }
}

function mount() {
  const anchor = document.createElement('div');
  const cat = anchor.appendChild(document.createElement('span'));
  document.body.append(anchor);
  vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 400, 600, 80));
  Object.defineProperty(cat, 'offsetWidth', { value: 38 });
  Object.defineProperty(cat, 'offsetHeight', { value: 37 });
  Object.defineProperty(cat, 'offsetLeft', { get: () => parseFloat(cat.style.getPropertyValue('--perch') || '50') });
  Object.defineProperty(cat, 'offsetTop', { value: -37 });
  const impacts: WinterCatImpact[] = [];
  anchor.addEventListener(WINTER_CAT_IMPACT, event => impacts.push((event as CustomEvent<WinterCatImpact>).detail));
  const settled = vi.fn();
  const look = vi.fn();
  const carry = winterCatCarry(cat, {
    look,
    land: left => { const perch = left - 100; cat.style.setProperty('--perch', String(perch)); return perch; },
    reduced: () => false,
    onLift: () => {},
    onSettle: settled,
  });
  return { cat, carry, impacts, settled, look };
}

describe('winterCatCarry', () => {
  beforeEach(() => {
    frames = []; clock = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
    vi.stubGlobal('requestAnimationFrame', (run: FrameRequestCallback) => { frames.push(run); return frames.length; });
    vi.stubGlobal('cancelAnimationFrame', () => {});
  });
  afterEach(() => {
    document.body.replaceChildren();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('lifts the cat with a snow burst, lets it struggle, then drops it back onto the composer', () => {
    const { cat, carry, impacts, settled, look } = mount();
    carry.grab(169, 380, 169, 380);
    expect(impacts.map(i => i.kind)).toEqual(['lift']);
    for (let i = 0; i < 40; i++) { carry.point(300 + i * 4, 200); advance(16); }
    expect(cat.hasAttribute('data-held')).toBe(true);
    expect(cat.style.getPropertyValue('--tail-swish')).not.toBe('0.00deg');
    expect(cat.style.translate).toMatch(/px/);
    expect(Number(cat.style.getPropertyValue('--body-y'))).toBeGreaterThan(1.2);
    expect(Number(cat.style.getPropertyValue('--body-x'))).toBeLessThan(.9);
    const [, , down] = look.mock.lastCall!;
    expect(down).toBeGreaterThan(.8);
    expect(new Set(look.mock.calls.map(([, x]) => Math.sign(Math.round(x * 2))))).toEqual(new Set([-1, 0, 1]));

    carry.release();
    expect(cat.hasAttribute('data-falling')).toBe(true);
    advance(2500);
    expect(impacts.map(i => i.kind)).toEqual(['lift', 'land']);
    expect(settled).toHaveBeenCalledTimes(1);
    expect(carry.busy()).toBe(false);
    expect(cat.style.translate).toBe('');
    expect(cat.hasAttribute('data-carry')).toBe(false);
  });

  it('lands where the cat was let go, nudged by how it was thrown', () => {
    const { carry, impacts } = mount();
    carry.grab(169, 380, 169, 380);
    for (let i = 0; i < 30; i++) { carry.point(400 + i * 6, 250); advance(16); }
    carry.release();
    advance(2500);
    const landing = impacts.find(i => i.kind === 'land')!;
    expect(landing.clientX).toBeGreaterThan(400);
    expect(landing.clientX).toBeLessThan(700);
  });
});
