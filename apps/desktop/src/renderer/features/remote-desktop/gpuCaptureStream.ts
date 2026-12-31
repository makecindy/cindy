import {
  DESKTOP_GPU_CAPTURE_CANVAS,
  DESKTOP_GPU_CAPTURE_FRAME,
} from '../../../shared/remoteDesktop';

export const GPU_CAPTURE_FIRST_FRAME_MS = 1500;

export interface GpuCaptureStream {
  stream: MediaStream;
  stop(): void;
  refresh(): void;
  hold(): void;
  resume(timeoutMs?: number): Promise<boolean>;
}

export async function gpuCaptureStream(
  start: () => Promise<boolean>,
  alive: () => boolean,
  firstFrameMs = GPU_CAPTURE_FIRST_FRAME_MS,
): Promise<GpuCaptureStream> {
  document.getElementById(DESKTOP_GPU_CAPTURE_CANVAS)?.remove();
  const canvas = document.createElement('canvas');
  canvas.id = DESKTOP_GPU_CAPTURE_CANVAS;
  canvas.width = 2;
  canvas.height = 2;
  canvas.style.cssText =
    'position:fixed;left:0;top:0;width:1px;height:1px;opacity:0;pointer-events:none';
  document.body.appendChild(canvas);
  const stream = canvas.captureStream();
  const [track] = stream.getTracks() as CanvasCaptureMediaStreamTrack[];
  let stopped = false;
  let frameCount = 0;
  let heldFrameCount = -1;
  let swapGeneration = 0;
  let swapWaiter: (() => void) | null = null;
  const settleSwapWaiter = () => {
    const resolve = swapWaiter;
    swapWaiter = null;
    resolve?.();
  };
  const onFrame = () => {
    frameCount++;
    if (heldFrameCount >= 0 && frameCount > heldFrameCount && swapWaiter) {
      settleSwapWaiter();
    }
  };
  canvas.addEventListener(DESKTOP_GPU_CAPTURE_FRAME, onFrame);
  const stop = () => {
    if (stopped) return;
    stopped = true;
    canvas.removeEventListener(DESKTOP_GPU_CAPTURE_FRAME, onFrame);
    swapGeneration++;
    settleSwapWaiter();
    track?.stop();
    canvas.remove();
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const drawn = new Promise<void>((resolve) => {
      canvas.addEventListener(DESKTOP_GPU_CAPTURE_FRAME, () => resolve(), { once: true });
    });
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('DESKTOP_VIDEO_TIMEOUT')), firstFrameMs);
    });
    const started = start().then((ok) => {
      if (!ok) throw new Error('DESKTOP_VIDEO_UNAVAILABLE');
      if (!alive()) throw new Error('DESKTOP_VIDEO_STOPPED');
    });
    await Promise.race([Promise.all([started, drawn]), deadline]);
    if (!alive()) throw new Error('DESKTOP_VIDEO_STOPPED');
  } catch (error) {
    stop();
    throw error;
  } finally {
    clearTimeout(timer);
  }
  const refresh = () => {
    if (stopped || !alive() || !canvas.isConnected) return;
    if (!track || track.readyState === 'ended') return;
    const context = canvas.getContext('2d', { alpha: false, desynchronized: true });
    if (!context) return;
    context.drawImage(canvas, 0, 0, 1, 1, 0, 0, 1, 1);
    track.requestFrame?.();
  };
  const hold = () => {
    swapGeneration++;
    settleSwapWaiter();
    heldFrameCount = frameCount;
  };
  const resume = async (timeoutMs = 500): Promise<boolean> => {
    const active = () =>
      !stopped && alive() && canvas.isConnected && Boolean(track) && track.readyState !== 'ended';
    if (!active() || heldFrameCount < 0) return false;
    const waitGeneration = ++swapGeneration;
    settleSwapWaiter();
    let receivedFrame = frameCount > heldFrameCount;
    if (!receivedFrame) {
      receivedFrame = await new Promise<boolean>((resolve) => {
        let timerId: ReturnType<typeof setTimeout> | undefined;
        const finish = () => {
          if (timerId !== undefined) clearTimeout(timerId);
          if (swapWaiter === finish) swapWaiter = null;
          resolve(frameCount > heldFrameCount);
        };
        swapWaiter = finish;
        timerId = setTimeout(finish, timeoutMs);
      });
    }
    if (waitGeneration !== swapGeneration) return false;
    heldFrameCount = -1;
    return receivedFrame && active();
  };
  return { stream, stop, refresh, hold, resume };
}
