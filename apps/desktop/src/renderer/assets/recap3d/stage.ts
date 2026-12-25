import { chartSpace } from '../recapPalette';
import * as T from 'three';
import { pulse } from './pulse';
import { prism } from './prism';
import { lanterns } from './lanterns';
import { compose } from './type';
import type { YearRecap, RecapScene } from '../../components/settings/usage/yearRecap';

let renderer: T.WebGLRenderer | undefined;
let clients = 0;
let releaseTimer: ReturnType<typeof setTimeout> | undefined;
function acquire() {
  clearTimeout(releaseTimer);
  if (!renderer) {
    renderer = new T.WebGLRenderer({ alpha: true, antialias: true });
    renderer.setClearColor(0, 0);
  }
  clients++;
  return renderer;
}
function release() {
  if (--clients > 0) return;
  releaseTimer = setTimeout(() => {
    renderer?.dispose();
    renderer?.forceContextLoss();
    renderer = undefined;
  }, 500);
}

export function createThreeMovie(
  theme: 'pulse' | 'prism' | 'lanterns',
  data: YearRecap,
  canvas: HTMLCanvasElement,
  narrow: boolean,
  logo: HTMLImageElement,
  thumbnail: boolean,
  overlay: (frame: RecapScene, page: number, ms: number, source: string) => void,
) {
  const gpu = acquire();
  const scene = new T.Scene();
  const c = canvas.getContext('2d')!;
  const w = narrow ? 400 : 800;
  const scale = thumbnail ? 0.8 : narrow ? 2.4 : 1.6;
  const camera = new T.PerspectiveCamera(45, w / 500, 0.07, 160);
  const motion: { update: (t: number) => void; release?: () => void } = { pulse, prism, lanterns }[theme](
    scene,
    camera,
    data.days.map((d) => Math.sqrt(d.tokens / data.peak.tokens)),
  );
  let disposed = false;
  function draw(frame: RecapScene, page: number, ms: number, source: string, pages = 5) {
    if (disposed) return;
    const chapter = frame.chapter;
    const seconds = ((chapter?.startMs ?? page * 4000) + ms) / 1000;
    const t = chapter && theme === 'lanterns' ? (seconds * 20000) / (chapter.totalMs ?? 20000) : seconds;
    if (canvas.width !== w * scale || canvas.height !== 500 * scale) {
      canvas.width = w * scale;
      canvas.height = 500 * scale;
    }
    if (gpu.domElement.width !== canvas.width || gpu.domElement.height !== canvas.height)
      gpu.setSize(canvas.width, canvas.height, false);
    if (gpu.getContext().isContextLost()) throw new Error('WebGL unavailable');
    motion.update(t);
    gpu.render(scene, camera);
    c.save();
    c.setTransform(scale, 0, 0, scale, 0, 0);
    if (theme === 'prism') {
      const bg = c.createLinearGradient(0, 0, w, 500);
      bg.addColorStop(0, '#d6d4ff');
      bg.addColorStop(0.47, '#f9f6ff');
      bg.addColorStop(1, '#ffc9b3');
      c.fillStyle = bg;
      c.fillRect(0, 0, w, 500);
      c.save();
      c.translate(narrow ? 213 : 542, 355);
      c.scale(1, 0.18);
      const floorGlow = c.createRadialGradient(0, 0, 0, 0, 0, 180);
      floorGlow.addColorStop(0, '#5940bb41');
      floorGlow.addColorStop(1, '#694dff00');
      c.fillStyle = floorGlow;
      c.fillRect(-180, -180, 360, 360);
      c.restore();
    }
    const offset = chapter && narrow && theme === 'prism' ? 158 + 60 * chartSpace(chapter, ms) : 0;
    c.drawImage(gpu.domElement, 0, offset, w, 500);
    if (!thumbnail) {
      if (chapter) overlay(frame, page, ms, source);
      else compose(c, theme, frame, w, page, ms, source, logo, pages);
    }
    c.restore();
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    scene.traverse((obj) => {
      if (obj instanceof T.Mesh) {
        obj.geometry.dispose();
        obj.material.dispose();
        if (obj instanceof T.InstancedMesh) obj.dispose();
      }
    });
    motion.release?.();
    release();
  }
  return { draw, dispose };
}
