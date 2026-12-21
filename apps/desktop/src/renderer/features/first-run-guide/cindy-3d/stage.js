import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { buildStage } from './scenes.js';
import { loadCatModel } from './cat.js';
import { disposeSceneResources, isolateSceneResources } from './resources.js';

export async function createStage(canvas, count, signal) {
  signal?.throwIfAborted();
  const context = canvas.getContext('webgl2', {
    alpha: true,
    antialias: true,
    powerPreference: 'high-performance',
  });
  if (!context) throw new Error('当前浏览器不支持 WebGL 2');
  await loadCatModel();
  signal?.throwIfAborted();
  const renderer = new THREE.WebGLRenderer({ canvas, context, alpha: true, antialias: true });
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.autoClear = false;
  const camera = new THREE.PerspectiveCamera(20, 1, 0.1, 80);
  const scene = new THREE.Scene();
  let environment;
  let disposed = false;
  function dispose() {
    if (disposed) return;
    disposed = true;
    disposeSceneResources(scene);
    environment?.dispose();
    renderer.dispose();
    if (!canvas.isConnected) renderer.forceContextLoss();
  }
  function panel(color, left, up, front) {
    const source = new THREE.DirectionalLight(color);
    source.position.set(left, up, front);
    scene.add(source);
    return source;
  }
  const key = panel(0xfff0e6, -3, 5, 4);
  const fill = panel(0xf7faff, 4, 1, 3);
  const edge = panel(0x1369ff, 4, 1, -4);
  const rim = panel(0xffe2f3, -2, 4, -4);
  const slides = [];
  try {
    const pmrem = new THREE.PMREMGenerator(renderer);
    const room = new RoomEnvironment();
    try {
      environment = pmrem.fromScene(room, 0.026);
      scene.environment = environment.texture;
    } finally {
      room.dispose();
      pmrem.dispose();
    }
    for (let index = 0; index < count; index++) slides.push(buildStage(scene, index));
    await Promise.all(slides.map((slide) => slide.ready));
    signal?.throwIfAborted();
    isolateSceneResources(scene);
    await renderer.compileAsync(scene, camera);
    signal?.throwIfAborted();
  } catch (error) {
    await Promise.allSettled(slides.map((slide) => slide.ready));
    dispose();
    throw error;
  }
  let width, height;

  function resize() {
    width = Math.max(1, canvas.clientWidth);
    height = Math.max(1, canvas.clientHeight);
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    const view = Math.max(4.88, 4.79 / camera.aspect);
    camera.position.z = view / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)));
    camera.updateProjectionMatrix();
  }
  function draw(position, time, dark, reduced) {
    renderer.setScissorTest(false);
    renderer.clear();
    renderer.setScissorTest(true);
    for (const [index, slide] of slides.entries()) {
      const offset = index - position;
      if (Math.abs(offset) >= 1) continue;
      const left = Math.round(offset * width);
      renderer.setViewport(left, 0, width, height);
      renderer.setScissor(left, 0, width, height);
      slide.anchor.visible = true;
      const phase = time * 1.71 + index * 1.66;
      const hover = reduced ? 0 : Math.sin(phase);
      const sway = reduced ? 0 : Math.sin(phase * 0.75 + 0.56);
      const turn = reduced ? 0 : THREE.MathUtils.clamp(-offset, -0.74, 0.74);
      const night = dark && index === 0;
      key.intensity = dark ? 1.61 : 2.06;
      key.position.x = -3.1 + sway * 0.97;
      fill.intensity = dark ? 0.38 : 0.73;
      edge.intensity = night ? 5.65 : dark ? 2.98 : 0.78;
      rim.intensity = night ? 3.47 : 2.59;
      scene.environmentIntensity = dark ? 0.39 : 0.54;
      scene.environmentRotation.y = 0.25 * sway + turn * 0.83;
      renderer.toneMappingExposure = dark ? 0.975 : 1.032;
      slide.move({ turn, hover, sway, dark, reduced, time });
      renderer.render(scene, camera);
      slide.anchor.visible = false;
    }
  }
  for (const slide of slides) slide.anchor.visible = false;
  return { resize, draw, dispose };
}
