import type { RemoteDesktopCursor } from '@cindy/device-link';
import type { NativeCaptureFrame, NativeUnchangedFrame } from '../../../shared/remoteDesktop';
import { DESKTOP_MOTION, desktopFrameChange } from '../../../shared/remoteDesktopQuality';

type NativeFrame = string | NativeCaptureFrame | NativeUnchangedFrame | null;

// Window-only streams can mark the whole picture dirty on each update. For those
// and older backends, sample the JPEG decoder's reduced CPU image off the paint
// path. JPEG supports decoding at 1/8 size in each dimension.
const MOTION_SAMPLE_MS = 150;
async function jpegMotionSample(bytes: Uint8Array<ArrayBuffer>, width: number, height: number) {
  const desiredWidth = Math.ceil(width / 8);
  const desiredHeight = Math.ceil(height / 8);
  const decoder = new ImageDecoder({
    type: 'image/jpeg',
    data: bytes,
    desiredWidth,
    desiredHeight,
  });
  try {
    const { image } = await decoder.decode();
    try {
      if (image.codedWidth !== desiredWidth || image.codedHeight !== desiredHeight) return null;
      const pixels = new Uint8ClampedArray(desiredWidth * desiredHeight * 4);
      await image.copyTo(pixels, { format: 'RGBA' });
      return pixels;
    } finally {
      image.close();
    }
  } finally {
    decoder.close();
  }
}

function decodeFrameBytes(jpeg: string): Uint8Array<ArrayBuffer> {
  const decoder = Uint8Array as Uint8ArrayConstructor & {
    fromBase64?: (input: string) => Uint8Array<ArrayBuffer>;
  };
  if (typeof decoder.fromBase64 === 'function') {
    try {
      return decoder.fromBase64(jpeg);
    } catch (error) {
      // atob reports malformed frames with the renderer's original DOMException.
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  const binary = atob(jpeg);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Converts the bounded native fallback frames into the existing WebRTC video
 * transport. Serial pulls/decode keep both IPC and image memory bounded.
 * `read(keyframe)` may answer "unchanged" unless `keyframe` asks for the picture.
 */
export async function nativeCaptureStream(
  read: (keyframe: boolean) => Promise<NativeFrame>,
  alive: () => boolean,
  failed: () => void,
  cursor: (value: RemoteDesktopCursor | null) => void = () => {},
  fps = 15,
  onMotion?: (moving: boolean) => void,
): Promise<{
  stream: MediaStream;
  stop(): void;
  clear(): void;
  refresh(): void;
  hold(): void;
  resume(): boolean;
  /** Stops pulling frames while nobody watches; unpausing asks for a full picture. */
  setPaused(paused: boolean): void;
}> {
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  if (!context) throw new Error('DESKTOP_VIDEO_UNAVAILABLE');
  let lastThumb: Uint8ClampedArray | null = null;
  let sampling = false;
  let lastSample = -Infinity;
  let lastMotion = performance.now();
  let moving = true;
  const report = (now: number, moved: boolean) => {
    if (!onMotion) return;
    if (moved) lastMotion = now;
    const nextMoving = now - lastMotion < DESKTOP_MOTION.stillAfterMs;
    if (nextMoving !== moving) {
      moving = nextMoving;
      onMotion(moving);
    }
  };
  const sample = (bytes: Uint8Array<ArrayBuffer>, bitmap: ImageBitmap, now: number) => {
    if (!onMotion || sampling || now - lastSample < MOTION_SAMPLE_MS) return;
    lastSample = now;
    sampling = true;
    const current = epoch;
    void jpegMotionSample(bytes, bitmap.width, bitmap.height)
      .catch(() => null)
      .then((next) => {
        sampling = false;
        if (stopped || current !== epoch) return;
        const moved =
          !next || !lastThumb || desktopFrameChange(lastThumb, next) > DESKTOP_MOTION.changedShare;
        lastThumb = next;
        report(performance.now(), moved);
      });
  };
  let stopped = false;
  let paused = false;
  let pulling = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let epoch = 0;
  let lastFrame = performance.now();
  // The canvas holds no current picture: the next read must return one.
  let needPicture = true;
  // A display change yields no frames for a while; it must not end the stream.
  let held = false;
  // A late subscriber or a keyframe request needs a new canvas frame even if
  // the picture is static. Copy one pixel only on explicit transport feedback.
  const refresh = () => {
    if (!stopped && !paused && !held && !needPicture)
      context.drawImage(canvas, 0, 0, 1, 1, 0, 0, 1, 1);
  };
  const draw = async () => {
    const current = epoch;
    const frame = await read(needPicture);
    if (!frame || stopped || !alive() || current !== epoch) return false;
    if (typeof frame === 'object' && 'unchanged' in frame) {
      // Never accept "unchanged" for a canvas that was cleared meanwhile.
      if (needPicture) return false;
      const now = performance.now();
      cursor(frame.cursor);
      report(now, false);
      lastFrame = now;
      return true;
    }
    const jpeg = typeof frame === 'string' ? frame : frame.jpeg;
    if (!jpeg) return false;
    const bytes = decodeFrameBytes(jpeg);
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
    try {
      if (stopped || !alive() || current !== epoch) return false;
      if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
      }
      context.drawImage(bitmap, 0, 0);
      const now = performance.now();
      const change = typeof frame === 'string' ? undefined : frame.change;
      // The capture's own changed area replaces reading pixels back.
      if (typeof change === 'number') report(now, change > DESKTOP_MOTION.changedShare);
      else sample(bytes, bitmap, now);
      // A fallback frame includes the pointer in its pixels. Clear the last
      // independent cursor so switching backends cannot leave two pointers.
      cursor(typeof frame === 'string' ? null : frame.cursor);
      needPicture = false;
      lastFrame = now;
      return true;
    } finally {
      bitmap.close();
    }
  };
  if (!(await draw())) throw new Error('DESKTOP_VIDEO_UNAVAILABLE');
  const stream = canvas.captureStream(fps);
  const stop = () => {
    stopped = true;
    lastThumb = null;
    if (timer) clearTimeout(timer);
    timer = null;
    stream.getTracks().forEach((track) => track.stop());
    canvas.width = canvas.height = 1;
  };
  const pull = async () => {
    timer = null;
    if (stopped || !alive()) {
      stop();
      return;
    }
    if (paused) return;
    const started = performance.now();
    pulling = true;
    try {
      await draw();
      pulling = false;
      if (!held && !paused && performance.now() - lastFrame > 5000)
        throw new Error('DESKTOP_VIDEO_UNAVAILABLE');
      if (stopped || !alive()) stop();
      else if (!paused && !timer)
        timer = setTimeout(
          () => void pull(),
          Math.max(0, 1000 / fps - (performance.now() - started)),
        );
    } catch {
      pulling = false;
      stop();
      if (alive()) failed();
    }
  };
  timer = setTimeout(() => void pull(), Math.round(1000 / fps));
  return {
    stream,
    stop,
    refresh,
    clear: () => {
      epoch++;
      lastThumb = null;
      needPicture = true;
      context.clearRect(0, 0, canvas.width, canvas.height);
    },
    hold: () => {
      held = true;
    },
    // Drop frames already requested for the previous display; keep the picture.
    // False when the stream already ended, so the caller rebuilds instead.
    resume: () => {
      if (stopped || stream.getVideoTracks()[0]?.readyState !== 'live') return false;
      held = false;
      epoch++;
      lastThumb = null;
      needPicture = true;
      lastFrame = performance.now();
      return true;
    },
    setPaused: (next) => {
      if (stopped || next === paused) return;
      paused = next;
      if (paused) {
        if (timer) clearTimeout(timer);
        timer = null;
        // A frame still in flight belongs to the paused period.
        epoch++;
        return;
      }
      // The capture may have restarted while paused; start from a full picture.
      needPicture = true;
      lastFrame = performance.now();
      // A pull still in flight schedules the next one itself.
      if (!timer && !pulling) timer = setTimeout(() => void pull(), 0);
    },
  };
}
