import { afterEach, expect, it, vi } from 'vitest';
import type { WinterSnowMessage } from '../winterSnow.worker';

afterEach(() => {
  vi.unstubAllGlobals();
});

it('limits idle snowfall, responds on the next frame and stops when hidden', async () => {
  const clearRect = vi.fn();
  const context = { clearRect, setTransform: vi.fn(), drawImage: vi.fn() };
  const canvas = { getContext: () => context } as unknown as OffscreenCanvas;
  let receive!: (event: { data: WinterSnowMessage }) => void;
  let frame!: FrameRequestCallback;
  const cancel = vi.fn();
  vi.stubGlobal('OffscreenCanvas', class { getContext() { return null; } });
  vi.stubGlobal('self', { addEventListener: (_name: string, listener: typeof receive) => { receive = listener; } });
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frame = callback;
    return 1;
  });
  vi.stubGlobal('cancelAnimationFrame', cancel);
  await import('../winterSnow.worker');
  receive({ data: { type: 'init', canvas, width: 800, height: 600, running: true } });
  clearRect.mockClear();
  frame(100);
  frame(117);
  expect(clearRect).toHaveBeenCalledTimes(1);
  frame(133);
  expect(clearRect).toHaveBeenCalledTimes(2);
  receive({ data: { type: 'pointer', x: 80, y: 60 } });
  frame(150);
  expect(clearRect).toHaveBeenCalledTimes(3);
  frame(167);
  expect(clearRect).toHaveBeenCalledTimes(3);
  receive({ data: { type: 'running', running: false } });
  expect(cancel).toHaveBeenCalledWith(1);
  receive({ data: { type: 'running', running: true } });
  frame(170);
  expect(clearRect).toHaveBeenCalledTimes(4);
});
