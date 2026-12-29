import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { WallpaperVideo } from '../../../src/renderer/components/layout/WallpaperVideo';
import {
  installHiddenAnimationGate,
  HIDDEN_ANIMATION_ATTR,
} from '../../../src/renderer/lib/hiddenAnimationGate';

installHiddenAnimationGate();
let wallpaperOccluded = false;
window.electronAPI.onWallpaperOcclusionChange?.((value) => {
  wallpaperOccluded = value;
});
const root = createRoot(document.getElementById('root'));
const video = HTMLVideoElement.prototype;
const canvas = CanvasRenderingContext2D.prototype;
const request = video.requestVideoFrameCallback;
const cancel = video.cancelVideoFrameCallback;
const draw = canvas.drawImage;
const load = video.load;
let pending = 0;
let highWater = 0;
let released = 0;
let callbacks = 0;
let paints = [];
let lastDraw = null;
const active = new WeakMap();

video.requestVideoFrameCallback = function (callback) {
  const ids = active.get(this) ?? new Set();
  active.set(this, ids);
  const id = request.call(this, (now, metadata) => {
    if (ids.delete(id)) pending--;
    callbacks++;
    callback(now, metadata);
  });
  ids.add(id);
  highWater = Math.max(highWater, ++pending);
  return id;
};
video.cancelVideoFrameCallback = function (id) {
  if (active.get(this)?.delete(id)) pending--;
  cancel.call(this, id);
};
video.load = function () {
  if (!this.hasAttribute('src') && this.paused) released++;
  load.call(this);
};
canvas.drawImage = function (...args) {
  const start = performance.now();
  draw.apply(this, args);
  lastDraw = performance.now();
  paints.push(lastDraw - start);
};

window.wallpaper = {
  render(motion, source) {
    flushSync(() =>
      root.render(
        <WallpaperVideo wallpaperId="cindy-studio" motion={motion} officialVideoUrl={source} />,
      ),
    );
  },
  snapshot() {
    const element = document.querySelector('video');
    const result = {
      time: performance.now(),
      lastDraw,
      paints,
      callbacks,
      pending,
      highWater,
      released,
      visible: !document.hidden,
      wallpaperOccluded,
      gated: document.documentElement.hasAttribute(HIDDEN_ANIMATION_ATTR),
      paused: element?.paused ?? null,
      decoded: element?.webkitDecodedFrameCount ?? null,
      dropped: element?.getVideoPlaybackQuality().droppedVideoFrames ?? null,
      sourceSize: element && [element.videoWidth, element.videoHeight],
      videos: document.querySelectorAll('video').length,
      canvases: document.querySelectorAll('canvas').length,
    };
    callbacks = 0;
    paints = [];
    highWater = pending;
    return result;
  },
};
