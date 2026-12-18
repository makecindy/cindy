// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { actions, mountTarara } from '../animation.mjs';

let pet: ReturnType<typeof mountTarara>;
let root: ShadowRoot;
const opacity = (id: string) => root.querySelector<SVGElement>('#' + id)?.style.opacity;
const send = (kind: string, state?: string) => pet.receive({ kind, state });

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  Object.defineProperty(SVGElement.prototype, 'getAnimations', { configurable: true, value: () => [] });
  const container = document.createElement('div');
  pet = mountTarara(container);
  root = container.firstElementChild!.shadowRoot!;
  pet.receive({ kind: 'layout', activity: 'idle' });
});

afterEach(() => {
  pet.dispose();
  Reflect.deleteProperty(SVGElement.prototype, 'getAnimations');
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('cycles typing and processing scenes and returns to idle', () => {
  send('typing');
  vi.advanceTimersByTime(1100);
  expect(opacity('floating')).toBe('0');
  expect(opacity('yarn')).toBe('0');
  vi.advanceTimersByTime(2100);
  expect(opacity('floating')).toBe('1');
  send('activity', 'running');
  expect(opacity('lamb')).toBe('1');
  expect(opacity('kit')).toBe('0');
  vi.advanceTimersByTime(4200);
  expect(opacity('yarn')).toBe('1');
  send('activity', 'waiting');
  expect(opacity('yarn')).toBe('1');
  send('activity', 'idle');
  expect(opacity('yarn')).toBe('0');
});

it('sleeps after a minute and wakes on pointer movement', () => {
  vi.advanceTimersByTime(59999);
  expect(opacity('sigh')).toBe('0');
  vi.advanceTimersByTime(4500);
  expect(opacity('sigh')).toBe('1');
  pet.receive({ kind: 'pointer', x: 14, y: 12 });
  vi.advanceTimersByTime(2500);
  expect(opacity('sigh')).toBe('0');
});

it('recognizes a fourth tap and cancels animation work on unmount', () => {
  for (const kind of ['tap', 'doubletap', 'tap', 'doubletap']) {
    send(kind);
    vi.advanceTimersByTime(90);
  }
  expect(opacity('ball6')).toBe('1');
  for (const id of actions) pet.receive({ kind: 'menu', id });
  pet.dispose();
  expect(root.host.parentNode).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});
