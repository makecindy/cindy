// @vitest-environment jsdom

import { act, cleanup, render } from '@testing-library/react';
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
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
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
  delete document.documentElement.dataset.wallpaperMotion;
  delete document.documentElement.dataset.wallpaperPlaying;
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

it('pauses snow while a wallpaper is playing without losing the compositing signal', async () => {
  render(<WinterSnow />);
  expect(worker.postMessage.mock.calls[0][0]).toMatchObject({ type: 'init', running: true });

  document.documentElement.dataset.wallpaperMotion = 'dynamic';
  expect(worker.postMessage).toHaveBeenCalledOnce();

  await act(async () => {
    document.documentElement.dataset.wallpaperPlaying = 'true';
  });
  expect(worker.postMessage.mock.calls.at(-1)?.[0]).toMatchObject({ type: 'running', running: false });

  await act(async () => {
    delete document.documentElement.dataset.wallpaperPlaying;
  });
  expect(worker.postMessage.mock.calls.at(-1)?.[0]).toMatchObject({ type: 'running', running: true });
});

it('stops a visible snow surface on blur and resumes only with focus and native visibility', () => {
  let hide!: (hidden: boolean) => void;
  vi.stubGlobal('electronAPI', {
    onWindowHiddenChange(callback: typeof hide) { hide = callback; },
  });
  const { unmount } = render(<WinterSnow />);
  const running = () => worker.postMessage.mock.calls.map(([message]) => message)
    .filter(message => message.type === 'running').map(message => message.running);

  vi.mocked(document.hasFocus).mockReturnValue(false);
  window.dispatchEvent(new Event('blur'));
  expect(running()).toEqual([false]);
  width = 900;
  resize();
  hide(true);
  vi.mocked(document.hasFocus).mockReturnValue(true);
  window.dispatchEvent(new Event('focus'));
  expect(running()).not.toContain(true);
  hide(false);
  expect(running().at(-1)).toBe(true);

  unmount();
  worker.postMessage.mockClear();
  window.dispatchEvent(new Event('blur'));
  window.dispatchEvent(new Event('focus'));
  expect(worker.postMessage).not.toHaveBeenCalled();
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
