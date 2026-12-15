import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllGlobals();
});

it('draws every other 60 Hz frame only while software compositing is active', async () => {
  const context = {
    arc: vi.fn(),
    beginPath: vi.fn(),
    clearRect: vi.fn(),
    createRadialGradient: () => ({ addColorStop: vi.fn() }),
    drawImage: vi.fn(),
    fill: vi.fn(),
    setTransform: vi.fn(),
  };
  class Canvas {
    constructor(public width: number, public height: number) {}
    getContext() { return context; }
  }
  const target = new EventTarget();
  const pending = new Map<number, FrameRequestCallback>();
  let nextId = 0;
  vi.stubGlobal('self', target);
  vi.stubGlobal('OffscreenCanvas', Canvas);
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    const id = ++nextId;
    pending.set(id, callback);
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => pending.delete(id));
  await import('../winterSnow.worker');

  const send = (data: unknown) => target.dispatchEvent(new MessageEvent('message', { data }));
  const drawAt60Hz = (from: number, to: number) => {
    for (let tick = from; tick < to; tick += 1) {
      const callbacks = [...pending.values()];
      pending.clear();
      for (const callback of callbacks) callback(100 + tick * 1000 / 60);
    }
  };

  send({ type: 'init', canvas: new Canvas(300, 200), width: 300, height: 200, running: true });
  context.clearRect.mockClear();
  send({ type: 'software-compositing', active: true });
  drawAt60Hz(0, 6);
  expect(context.clearRect).toHaveBeenCalledTimes(3);

  context.clearRect.mockClear();
  send({ type: 'software-compositing', active: false });
  drawAt60Hz(6, 12);
  expect(context.clearRect).toHaveBeenCalledTimes(6);
});
