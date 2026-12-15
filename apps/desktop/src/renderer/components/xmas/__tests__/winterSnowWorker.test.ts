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
    const positions: number[] = [];
    for (let tick = from; tick < to; tick += 1) {
      const callbacks = [...pending.values()];
      pending.clear();
      const transformsBeforeFrame = context.setTransform.mock.calls.length;
      for (const callback of callbacks) callback(100 + tick * 1000 / 60);
      const firstFlakeTransform = context.setTransform.mock.calls[transformsBeforeFrame + 1];
      if (firstFlakeTransform) positions.push(firstFlakeTransform[5] as number);
    }
    return positions;
  };

  send({ type: 'init', canvas: new Canvas(1600, 900), width: 1600, height: 900, running: true });
  context.clearRect.mockClear();
  send({ type: 'software-compositing', active: true });
  const softwarePositions = drawAt60Hz(0, 6);
  expect(context.clearRect).toHaveBeenCalledTimes(3);

  context.clearRect.mockClear();
  send({ type: 'software-compositing', active: false });
  const hardwarePositions = drawAt60Hz(6, 12);
  expect(context.clearRect).toHaveBeenCalledTimes(6);
  expect(softwarePositions[2]! - softwarePositions[0]!).toBeCloseTo(hardwarePositions[4]! - hardwarePositions[0]!);

  send({ type: 'running', running: false });
  expect(drawAt60Hz(12, 14)).toEqual([]);
  send({ type: 'software-compositing', active: true });
  send({ type: 'running', running: true });
  expect(drawAt60Hz(14, 18)).toHaveLength(2);
});
