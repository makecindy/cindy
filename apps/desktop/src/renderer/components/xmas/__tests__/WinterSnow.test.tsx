// @vitest-environment jsdom

import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WinterSnow } from '../WinterDecor';

const worker = vi.hoisted(() => ({ postMessage: vi.fn(), terminate: vi.fn() }));
vi.mock('../winterSnow.worker?worker', () => ({ default: class {
  postMessage = worker.postMessage;
  terminate = worker.terminate;
} }));

let resize: () => void;
let width: number;
const canvasPrototype = HTMLCanvasElement.prototype;
const original = Object.getOwnPropertyDescriptor(canvasPrototype, 'transferControlToOffscreen');

beforeEach(() => {
  width = 800;
  vi.stubGlobal('Worker', class {});
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { resize = callback; }
    observe() {}
    disconnect() {}
  });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, width, 600));
  Object.defineProperty(canvasPrototype, 'transferControlToOffscreen', { configurable: true, value: () => ({}) });
});

afterEach(() => {
  cleanup();
  if (original) Object.defineProperty(canvasPrototype, 'transferControlToOffscreen', original);
  else Reflect.deleteProperty(canvasPrototype, 'transferControlToOffscreen');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it('preserves motion when no compositing signal is available', () => {
  render(<WinterSnow />);
  expect(worker.postMessage.mock.calls[0][0]).toMatchObject({ type: 'init', running: true });
});

it('keeps one static surface until compositing, visibility, motion and size all allow animation', () => {
  let change!: (software: boolean) => void;
  let hide!: (hidden: boolean) => void;
  let motion = 1;
  let syncMotion!: () => void;
  const unsubscribe = vi.fn();
  vi.stubGlobal('electronAPI', {
    onSoftwareCompositingChanged(callback: typeof change) {
      change = callback;
      callback(true);
      return unsubscribe;
    },
    onWindowHiddenChange(callback: typeof hide) { hide = callback; },
    appearanceSettings: {
      getSync: () => ({ motion }),
      onChanged(callback: () => void) { syncMotion = callback; },
    },
  });
  const { container, unmount } = render(<WinterSnow />);
  const last = () => worker.postMessage.mock.calls.at(-1)?.[0];
  expect(worker.postMessage).toHaveBeenCalledTimes(1);
  expect(last()).toMatchObject({ type: 'init', running: false });
  hide(true);
  change(false);
  expect(last().running).toBe(false);
  motion = 0;
  syncMotion();
  hide(false);
  expect(last().running).toBe(false);
  width = 0;
  resize();
  motion = 1;
  syncMotion();
  expect(last().running).toBe(false);
  width = 800;
  resize();
  expect(last().running).toBe(true);
  change(true);
  expect(last().running).toBe(false);
  change(false);
  expect(last().running).toBe(true);
  expect(container.querySelectorAll('canvas')).toHaveLength(1);
  unmount();
  expect(unsubscribe).toHaveBeenCalledOnce();
  expect(worker.terminate).toHaveBeenCalledOnce();
});
