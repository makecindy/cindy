import type { RemoteDesktopCursor } from '@cindy/device-link';
import type { NativeVideoFrame } from '../../../shared/remoteDesktop';
import { DESKTOP_MOTION, desktopFrameChange } from '../../../shared/remoteDesktopQuality';

const MOTION_SAMPLE_MS = 150;
const STILL_UPDATE_MS = 80;
const ENCODER_CHECK_MS = 34;
const FRESH_ENCODER_STATS_MS = 54;
const MAX_STILL_REPAINTS = 6;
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
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  const binary = atob(jpeg);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export async function nativeCaptureStream(
  read: (keyframe: boolean) => Promise<NativeVideoFrame>,
  alive: () => boolean,
  failed: () => void,
  cursor: (value: RemoteDesktopCursor | null) => void = () => {},
  fps = 15,
  onMotion?: (moving: boolean) => void,
  encodedFrames?: (track: MediaStreamTrack) => Promise<number | undefined>,
  drawTexture?: (textureId: string, canvasId: string) => boolean,
  onResize?: () => void,
): Promise<{
  stream: MediaStream;
  readonly size: { width: number; height: number };
  readonly recentMacTexture: boolean;
  stop(): void;
  clear(): void;
  refresh(): void;
  setPortraitCrop?(notify: (width: number) => void): void;
  hold(): void;
  resume(): boolean;
  setPaused(paused: boolean): void;
}> {
  const mac = /^Mac/.test(navigator.platform) || /Macintosh/.test(navigator.userAgent);
  let notifyCrop: ((width: number) => void) | undefined;
  let sourceWidth = 0;
  let sourceHeight = 0;
  let sizeChanged = false;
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
  let needPicture = true;
  let sourcePaced = false;
  let held = false;
  let track: CanvasCaptureMediaStreamTrack | undefined;
  let pushFrame: () => void = () => {};
  let lastPicture = 0;
  let lastMacTexture = -Infinity;
  let pendingPicture: {
    before?: Promise<number | undefined>;
    checkAt?: number;
    remaining: number;
  } | null = null;
  const refresh = () => {
    if (!stopped && !paused && !held && !needPicture) {
      context.drawImage(canvas, 0, 0, 1, 1, 0, 0, 1, 1);
      pushFrame();
    }
  };
  let checkTimer: ReturnType<typeof setTimeout> | undefined;
  const cancelPicture = () => {
    if (checkTimer !== undefined) clearTimeout(checkTimer);
    checkTimer = undefined;
    pendingPicture = null;
  };
  const scheduleIsolatedCheck = () => {
    checkTimer = setTimeout(() => {
      checkTimer = undefined;
      void checkStillPicture();
    }, FRESH_ENCODER_STATS_MS);
  };
  const checkStillPicture = async () => {
    const picture = pendingPicture;
    if (!picture || !encodedFrames || !track || stopped || !alive()) return;
    const isolated = picture.checkAt === undefined;
    if (!isolated) picture.checkAt = Infinity;
    try {
      const [before, after] = await Promise.all([picture.before, encodedFrames(track)]);
      if (pendingPicture !== picture || stopped || !alive()) return;
      if (after === undefined || (picture.before && after !== before) || track.readyState === 'ended') {
        cancelPicture();
        return;
      }
      picture.before ??= Promise.resolve(after);
      refresh();
      if (--picture.remaining === 0) cancelPicture();
      else if (isolated) scheduleIsolatedCheck();
      else picture.checkAt = performance.now() + ENCODER_CHECK_MS;
    } catch {
      if (pendingPicture === picture) cancelPicture();
    }
  };
  const resize = (width: number, height: number) => {
    if (sourceWidth === width && sourceHeight === height) return;
    sourceWidth = width;
    sourceHeight = height;
    const portrait = mac && notifyCrop && width < height && width >= 64;
    canvas.width = portrait ? Math.ceil(width / 4) * 4 : width + (mac ? width % 2 : 0);
    notifyCrop?.(portrait && canvas.width !== width ? width : 0);
    canvas.height = height + (mac ? height % 2 : 0);
    sizeChanged = true;
  };
  const draw = async () => {
    const current = epoch;
    let frame = await read(needPicture);
    sourcePaced = !!(mac && frame && typeof frame === 'object' &&
      'pacedFps' in frame && frame.pacedFps === fps);
    if (!frame || stopped || !alive() || current !== epoch) return false;
    if (typeof frame === 'object' && 'unchanged' in frame) {
      if (needPicture) return false;
      const now = performance.now();
      cursor(frame.cursor);
      report(now, false);
      if (frame.coalescing) cancelPicture();
      else if (pendingPicture?.checkAt !== undefined && now >= pendingPicture.checkAt)
        void checkStillPicture();
      lastFrame = now;
      return true;
    }
    cancelPicture();
    const before =
      mac && !needPicture && !held && encodedFrames && track &&
      performance.now() - lastPicture >= STILL_UPDATE_MS
        ? encodedFrames(track).catch(() => undefined)
        : undefined;
    let bitmap: ImageBitmap | undefined;
    let bytes: Uint8Array<ArrayBuffer> | undefined;
    try {
      if (typeof frame === 'object' && 'textureId' in frame) {
        if (!canvas.id) {
          canvas.id = 'cindy-mac-texture-' + crypto.randomUUID();
          canvas.hidden = true;
          document.body.appendChild(canvas);
        }
        resize(frame.width, frame.height);
        if (!drawTexture?.(frame.textureId, canvas.id)) {
          frame = await read(true);
          if (!frame || stopped || !alive() || current !== epoch ||
              (typeof frame === 'object' && ('textureId' in frame || 'unchanged' in frame))) return false;
          sourcePaced = false;
        }
      }
      if (typeof frame === 'string' || !('textureId' in frame)) {
        const jpeg = typeof frame === 'string' ? frame : 'jpegBytes' in frame ? frame.jpegBytes : frame.jpeg;
        if (!jpeg?.length) return false;
        bytes = typeof jpeg === 'string' ? decodeFrameBytes(jpeg) : jpeg;
        bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
        if (stopped || !alive() || current !== epoch) return false;
        resize(bitmap.width, bitmap.height);
        context.drawImage(bitmap, 0, 0);
      }
      pushFrame();
      if (sizeChanged) {
        sizeChanged = false;
        if (track) onResize?.();
      }
      const now = performance.now();
      lastPicture = now;
      lastMacTexture = mac && typeof frame === 'object' && 'textureId' in frame ? now : -Infinity;
      if (before && !held) {
        pendingPicture = { before, remaining: MAX_STILL_REPAINTS };
        scheduleIsolatedCheck();
      } else if (typeof frame === 'object' && 'textureId' in frame &&
          !needPicture && !held && encodedFrames && track) {
        pendingPicture = {
          checkAt: now + Math.max(ENCODER_CHECK_MS, 2000 / fps),
          remaining: MAX_STILL_REPAINTS,
        };
      }
      const change = typeof frame === 'string' ? undefined : frame.change;
      if (typeof change === 'number') report(now, change > DESKTOP_MOTION.changedShare);
      else if (bytes && bitmap) sample(bytes, bitmap, now);
      cursor(typeof frame === 'string' ? null : frame.cursor);
      needPicture = false;
      lastFrame = now;
      return true;
    } finally {
      bitmap?.close();
    }
  };
  try {
    if (!(await draw())) throw new Error('DESKTOP_VIDEO_UNAVAILABLE');
  } catch (error) {
    if (canvas.id) canvas.remove();
    throw error;
  }
  const stream = canvas.captureStream(0);
  track = stream.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack | undefined;
  if (typeof track?.requestFrame === 'function') {
    pushFrame = track.requestFrame.bind(track);
    pushFrame();
  }
  const stop = () => {
    if (stopped) return;
    stopped = true;
    cancelPicture();
    lastThumb = null;
    if (timer) clearTimeout(timer);
    timer = null;
    track?.stop();
    if (canvas.id) canvas.remove();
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
          sourcePaced ? 0 : Math.max(0, 1000 / fps - (performance.now() - started)),
        );
    } catch {
      pulling = false;
      if (stopped) return;
      stop();
      if (alive()) failed();
    }
  };
  timer = setTimeout(() => void pull(), Math.round(1000 / fps));
  return {
    stream,
    get size() {
      return { width: canvas.width, height: canvas.height };
    },
    get recentMacTexture() {
      return !held && !paused && !stopped && !needPicture && performance.now() - lastMacTexture < 1000;
    },
    stop,
    refresh,
    setPortraitCrop(notify) {
      if (!mac) return;
      notifyCrop = notify;
      if (sourceWidth < sourceHeight && sourceWidth % 4 !== 0) {
        sourceWidth = 0;
        cancelPicture();
        needPicture = true;
      }
    },
    clear: () => {
      epoch++;
      cancelPicture();
      lastThumb = null;
      needPicture = true;
      context.clearRect(0, 0, canvas.width, canvas.height);
    },
    hold: () => {
      held = true;
      cancelPicture();
    },
    resume: () => {
      if (stopped || stream.getVideoTracks()[0]?.readyState !== 'live') return false;
      held = false;
      cancelPicture();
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
        cancelPicture();
        if (timer) clearTimeout(timer);
        timer = null;
        epoch++;
        return;
      }
      needPicture = true;
      lastFrame = performance.now();
      if (!timer && !pulling) timer = setTimeout(() => void pull(), 0);
    },
  };
}
