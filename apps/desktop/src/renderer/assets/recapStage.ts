import * as T from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import type { YearRecap } from '../components/settings/usage/yearRecap';

const tau = Math.PI * 2;
const red = 0xff092c;
const ice = 0x78baff;
const white = 0xfff3ec;
const rand = (n: number) => (((Math.sin(n * 173.41 + 7.2) * 2718.28) % 1) + 1) % 1;
const ease = (v: number) => {
  const t = Math.min(1, Math.max(0, v));
  return t * t * (3 - 2 * t);
};

function studio() {
  const panel = document.createElement('canvas');
  panel.width = 1024;
  panel.height = 512;
  const ctx = panel.getContext('2d')!;
  const wall = ctx.createLinearGradient(0, 0, 0, 512);
  for (const [at, color] of [
    [0, '#828897'],
    [0.38, '#232539'],
    [0.5, '#080812'],
    [0.6, '#354362'],
    [0.7, '#0f0f16'],
    [1, '#181323'],
  ] as const)
    wall.addColorStop(at, color);
  ctx.fillStyle = wall;
  ctx.fillRect(0, 0, 1024, 512);
  for (const [x, y, w, h, c] of [
    [30, 142, 120, 135, '#ff1133'],
    [230, 110, 202, 32, '#ffffff'],
    [232, 147, 199, 3, '#fffaff'],
    [450, 138, 42, 180, '#507dff'],
    [500, 138, 3, 180, '#87baff'],
    [583, 85, 115, 101, '#f3f8ff'],
    [717, 225, 22, 100, '#4e6da9'],
    [807, 148, 8, 170, '#dae8ff'],
    [845, 124, 96, 160, '#ff0726'],
    [0, 330, 1024, 5, '#ff304a'],
    [645, 265, 93, 3, '#fffaff'],
  ] as const) {
    ctx.fillStyle = c;
    ctx.fillRect(x, y, w, h);
  }
  const env = new T.CanvasTexture(panel);
  env.mapping = T.EquirectangularReflectionMapping;
  env.colorSpace = T.SRGBColorSpace;
  return env;
}

function bevel(points: number[][], depth: number, edge: number) {
  const shape = new T.Shape(points.map(([x, y]) => new T.Vector2(x, y)));
  shape.closePath();
  const g = new T.ExtrudeGeometry(shape, {
    depth,
    bevelEnabled: true,
    bevelSegments: 4,
    bevelThickness: edge,
    bevelSize: edge,
  });
  g.translate(0, 0, -depth / 2);
  return g;
}

function group(parent: T.Object3D, x = 0, y = 0, z = 0) {
  const g = new T.Group();
  g.position.set(x, y, z);
  parent.add(g);
  return g;
}

function mesh(parent: T.Object3D, geom: T.BufferGeometry, material: T.Material, x = 0, y = 0, z = 0) {
  const item = new T.Mesh(geom, material);
  item.position.set(x, y, z);
  parent.add(item);
  return item;
}

function metal(color: number, metalness = 0.82, roughness = 0.23) {
  return new T.MeshStandardMaterial({ color, metalness, roughness });
}

function lit(color: number) {
  return new T.MeshBasicMaterial({ color });
}

function ring(parent: T.Object3D, radius: number, tube: number, mat: T.Material, arc = tau) {
  return mesh(parent, new T.TorusGeometry(radius, tube, 10, 144, arc), mat);
}

function chevron(parent: T.Object3D, size: number, mat: T.Material) {
  const item = mesh(
    parent,
    bevel(
      [
        [-0.52, 0.8],
        [0.55, 0.09],
        [0.55, -0.09],
        [-0.52, -0.8],
        [-0.52, -0.35],
        [-0.02, 0],
        [-0.52, 0.35],
      ],
      0.18,
      0.038,
    ),
    mat,
  );
  item.scale.setScalar(size);
  return item;
}

function glowTexture() {
  const plate = document.createElement('canvas');
  plate.width = plate.height = 96;
  const c = plate.getContext('2d')!;
  const gradient = c.createRadialGradient(48, 48, 0, 48, 48, 48);
  gradient.addColorStop(0, '#ffffff');
  gradient.addColorStop(0.19, '#ffffff85');
  gradient.addColorStop(0.5, '#ffffff28');
  gradient.addColorStop(1, '#ffffff00');
  c.fillStyle = gradient;
  c.fillRect(0, 0, 96, 96);
  return new T.CanvasTexture(plate);
}

function buildHead(parent: T.Group, flare: T.Texture) {
  const head = group(parent);
  const shell = metal(0x242942, 0.75, 0.28);
  const glass = metal(0x0a0c19, 0.64, 0.19);
  const rubber = metal(0x14101c, 0.18, 0.48);
  const titanium = metal(0x8393b0);
  const lacquer = metal(0xdb001c, 0.55, 0.22);
  const led = lit(red);
  const signal = lit(0xff592c);
  const orb = new T.SphereGeometry(1, 64, 48);
  function oval(
    root: T.Object3D,
    mat: T.Material,
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
  ) {
    const o = mesh(root, orb, mat, x, y, z);
    o.scale.set(w, h, d);
    return o;
  }
  const form = orb.clone();
  const pos = form.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const round = (v: number) => Math.sign(v) * Math.pow(Math.abs(v), 0.8);
    pos.setXYZ(i, round(pos.getX(i)), round(pos.getY(i)), round(pos.getZ(i)));
  }
  form.computeVertexNormals();
  mesh(head, form, shell).scale.set(1.34, 1.06, 1.02);
  mesh(head, form, titanium, 0, -0.096, 0.172).scale.set(1.301, 0.922, 1.016);
  mesh(head, form, glass, 0, -0.1, 0.2).scale.set(1.298, 0.908, 1.03);
  const eyes: T.Group[] = [];
  const ears: T.Group[] = [];
  const bezel = bevel(
    [
      [-0.46, -0.26],
      [0.39, -0.23],
      [0.46, 0.78],
      [0.37, 0.86],
    ],
    0.35,
    0.088,
  );
  const insert = bevel(
    [
      [-0.33, -0.23],
      [0.28, -0.21],
      [0.35, 0.65],
    ],
    0.08,
    0.036,
  );
  for (const side of [-1, 1]) {
    const ear = group(head, 0.79 * side, 0.83, -0.08);
    ears.push(ear);
    ear.scale.x = side;
    ear.rotation.y = -side * 0.11;
    mesh(ear, bezel, shell);
    mesh(ear, insert, lacquer, 0, 0, 0.244);
    mesh(ear, insert, rubber, 0.044, -0.03, 0.31).scale.set(0.78, 0.84, 1);
    for (let i = 0; i < 3; i++) {
      const size = 0.32 - i * 0.073;
      mesh(
        ear,
        new T.BoxGeometry(size, 0.027, 0.015),
        i === 0 ? led : titanium,
        0.111 + i * 0.034,
        0.07 + i * 0.096,
        0.397,
      ).rotation.z = 0.13;
    }
    const hub = group(head, side * 1.26, -0.07, -0.03);
    hub.rotation.y = (side * Math.PI) / 2;
    oval(hub, rubber, 0, 0, 0, 0.64, 0.66, 0.22);
    ring(hub, 0.51, 0.06, titanium).position.z = 0.13;
    ring(hub, 0.43, 0.027, led).position.z = 0.19;
    oval(hub, shell, 0, 0, 0.18, 0.38, 0.38, 0.09);
    chevron(hub, 0.23, lit(white)).position.z = 0.27;
    const eye = group(head, side * 0.535, 0.025, 1.163);
    eyes.push(eye);
    eye.rotation.y = 0.234 * side;
    eye.rotation.z = side * 0.22;
    oval(eye, rubber, 0, 0, 0, 0.301, 0.343, 0.051);
    oval(eye, led, 0, 0, 0.031, 0.253, 0.295, 0.041);
    oval(eye, signal, 0, -0.024, 0.043, 0.223, 0.246, 0.045);
    oval(eye, lit(0xffbe60), 0, -0.058, 0.055, 0.193, 0.204, 0.037);
    oval(eye, glass, 0, 0.012, 0.091, 0.089, 0.263, 0.04);
    oval(eye, lit(white), -0.085, 0.115, 0.135, 0.058, 0.054, 0.008);
    oval(eye, lit(white), 0.094, -0.111, 0.124, 0.019, 0.022, 0.01);
    const halo = new T.Sprite(
      new T.SpriteMaterial({
        map: flare,
        color: red,
        blending: T.AdditiveBlending,
        opacity: 0.38,
        depthWrite: false,
      }),
    );
    halo.position.set(0, 0, 0.15);
    halo.scale.set(1.12, 1.12, 1);
    eye.add(halo);
    for (let i = 0; i < 3; i++) {
      const mark = mesh(
        head,
        new T.CapsuleGeometry(0.013, 0.26 - i * 0.023, 3, 6),
        i === 0 ? led : titanium,
        0.91 * side,
        -0.236 - 0.092 * i,
        1.016,
      );
      mark.rotation.set(0, side * 0.61, Math.PI / 2 + side * (0.18 - i * 0.18));
    }
  }
  mesh(
    head,
    bevel(
      [
        [-0.078, 0.026],
        [0.078, 0.026],
        [0, -0.053],
      ],
      0.024,
      0.018,
    ),
    titanium,
    0,
    -0.208,
    1.23,
  );
  for (const s of [-1, 1]) {
    const curve = new T.QuadraticBezierCurve3(
      new T.Vector3(0, -0.26, 1.24),
      new T.Vector3(s * 0.093, -0.39, 1.23),
      new T.Vector3(s * 0.19, -0.298, 1.22),
    );
    mesh(head, new T.TubeGeometry(curve, 14, 0.014, 6), titanium);
  }
  const collar = group(head, 0, -0.975, -0.06);
  mesh(collar, new T.CylinderGeometry(0.84, 0.72, 0.27, 80), lacquer);
  for (const y of [-0.1, 0.1]) {
    const edge = ring(collar, 0.79 + y * 0.4, 0.024, titanium);
    edge.rotation.x = Math.PI / 2;
    edge.position.y = y;
  }
  const badge = group(collar, 0, -0.16, 0.87);
  oval(badge, shell, 0, 0, 0, 0.29, 0.29, 0.088);
  ring(badge, 0.261, 0.029, titanium).position.z = 0.044;
  chevron(badge, 0.19, led).position.z = 0.1;
  return (t: number, turn: number) => {
    head.position.y = 0.068 * Math.sin(t * 2.7);
    head.rotation.set(0.035 + Math.cos(t * 2) * 0.055, turn, 0.067 * Math.sin(t * 1.9));
    const blink = Math.max(0, 1 - Math.abs(((t + 0.4) % 3.34) - 2.93) * 8);
    eyes.forEach((eye, i) => {
      eye.scale.y = 1 - 0.94 * blink;
      ears[i].rotation.z = (i ? 1 : -1) * (0.045 + 0.16 * blink);
    });
    badge.rotation.z = 0.14 * Math.sin(t * 3);
  };
}

export function createStage(data: YearRecap, width: number, height: number) {
  const renderer = new T.WebGLRenderer({ alpha: true, antialias: true, powerPreference: 'low-power' });
  renderer.setSize(width, height, false);
  const portrait = width < height;
  const scene = new T.Scene();
  const env = studio();
  scene.environment = env;
  scene.environmentIntensity = 1.68;
  const camera = new T.PerspectiveCamera(37, width / height, 0.08, 70);
  camera.setViewOffset(
    width,
    height,
    portrait ? 0 : -width * 0.204,
    portrait ? -height * 0.099 : 0,
    width,
    height,
  );
  const root = group(scene);
  const flare = glowTexture();
  const actor = group(root);
  const animateHead = buildHead(actor, flare);
  const steel = metal(0x8a9fbe, 0.87, 0.23);
  const dark = metal(0x22273a);
  const crimson = metal(0xf80426, 0.58, 0.19);
  const led = lit(red);
  const back = group(root, 0, 0, -1.65);
  ring(back, 2.22, 0.052, steel);
  ring(back, 2.135, 0.013, led);
  ring(back, 2.295, 0.009, lit(0x6d87bc));
  for (let i = 0; i < 3; i++)
    ring(back, 2.37, 0.039, i ? crimson : lit(white), 1.28).rotation.z = (i * tau) / 3;
  const dial = new T.InstancedMesh(new T.BoxGeometry(0.017, 0.113, 0.03), steel, 144);
  const stamp = new T.Object3D();
  for (let i = 0; i < dial.count; i++) {
    const a = (tau * i) / dial.count;
    stamp.position.set(2.016 * Math.sin(a), 2.016 * Math.cos(a), 0);
    stamp.rotation.z = -a;
    stamp.scale.y = i % 6 === 0 ? 1.55 : 0.49;
    stamp.updateMatrix();
    dial.setMatrixAt(i, stamp.matrix);
  }
  back.add(dial);
  const array = group(root);
  const bars = new T.InstancedMesh(
    new RoundedBoxGeometry(1, 1, 1, 1, 0.08),
    metal(0xffffff, 0.58, 0.27),
    data.days.length,
  );
  const tips = new T.InstancedMesh(new T.BoxGeometry(1, 1, 1), lit(white), data.days.length);
  array.add(bars, tips);
  const index = data.days.findIndex((d) => d.day === data.peak.day);
  const trophy = group(root);
  const crest = chevron(trophy, 0.41, crimson);
  crest.rotation.z = Math.PI / 2;
  const ridge = chevron(trophy, 0.42, steel);
  ridge.rotation.z = Math.PI / 2;
  ridge.position.z = -0.05;
  const lamp = new T.Sprite(
    new T.SpriteMaterial({
      map: flare,
      color: red,
      blending: T.AdditiveBlending,
      opacity: 0.95,
      depthWrite: false,
    }),
  );
  lamp.scale.set(2, 1, 1);
  lamp.position.set(0, -0.52, 0.27);
  trophy.add(lamp);
  const plates = group(root);
  const arrow = chevron(plates, 1.32, crimson);
  const trim = chevron(plates, 1.33, steel);
  trim.position.z = -0.084;
  const arc = group(plates);
  const ratio =
    data.cacheRead === undefined ? data.streak.length / data.days.length : data.cacheRead / data.total;
  ring(arc, 1.62, 0.128, dark);
  ring(arc, 1.62, 0.134, crimson, tau * ratio).rotation.z = Math.PI / 2;
  ring(arc, 1.62, 0.022, led, tau * ratio).position.z = 0.13;
  arc.children[2].rotation.z = Math.PI / 2;
  const gimbal = group(plates);
  ring(gimbal, 1.9, 0.039, steel);
  ring(gimbal, 1.93, 0.009, led);
  const particles = new T.BufferGeometry();
  const points = Array.from({ length: 450 }, (_, i) => [
    (rand(i) - 0.5) * 16,
    (rand(i + 500) - 0.5) * 11,
    rand(i + 1000) * 8 - 5,
  ]);
  particles.setAttribute('position', new T.Float32BufferAttribute(points.flat(), 3));
  const dust = new T.Points(
    particles,
    new T.PointsMaterial({
      color: 0xff5359,
      size: 0.055,
      map: flare,
      transparent: true,
      opacity: 0.85,
      depthWrite: false,
      blending: T.AdditiveBlending,
    }),
  );
  scene.add(dust);
  const light = (color: number, power: number, x: number, y: number, z: number) => {
    const l = new T.DirectionalLight(color, power);
    l.position.set(x, y, z);
    scene.add(l);
    return l;
  };
  light(ice, 3.8, -4, 4, -2);
  light(white, 2, 1, 5, 4);
  light(red, 5, 4, 1, -3);
  const beacon = new T.PointLight(red, 11, 7);
  scene.add(beacon);
  const heat = new T.Color();
  const bright = new T.Color();
  const count = data.days.length;
  const dayWidth = Math.min(0.36, 9 / count);
  const angle = (i: number) => (tau * (i - index)) / count;
  return {
    render(page: number, p: number, t: number) {
      const first = page === 0;
      const last = page === 4;
      const reveal = ease(p * 4.8);
      const exit = last ? 0 : ease((p - 0.83) * 5.88);
      const impulse = 1 - reveal + exit;
      const base = portrait ? (last ? 11.8 : 10.35) : page === 3 ? 9.17 : 8.11;
      if (portrait) camera.setViewOffset(width, height, 0, -height * (last ? 0.054 : 0.105), width, height);
      camera.position.set(
        0,
        0,
        base - (first ? 2.83 * (1 - ease(p * 1.6)) : impulse * 1.85) - 0.22 * Math.sin(t * 1.9),
      );
      root.rotation.z = (first ? -0.28 * (1 - reveal) : 0) - 0.06 - 0.081 * Math.sin(t * 1.45) + exit * 0.38;
      dust.rotation.z = 0.052 * t;
      beacon.position.set(3 * Math.sin(t * 2), -1.8, 2.66);
      back.rotation.set(0.15 * Math.cos(t), 0.32 * Math.sin(t * 0.79), 0.35 * t + exit * 1.2);
      back.scale.setScalar((portrait ? 0.94 : 1) * (1 + 0.13 * impulse));
      actor.visible = first || last || page === 1;
      actor.scale.setScalar(page === 1 ? 0.58 : 1);
      animateHead(
        t,
        first
          ? 1.18 * (1 - ease(p * 2.5)) - 0.39 * Math.sin(p * 4) + exit * 1.7
          : last
            ? -0.34 + 0.23 * Math.sin(t * 1.5) - 2.7 * (1 - reveal)
            : -0.42 * Math.sin(t * 1.7),
      );
      plates.visible = page === 2;
      plates.rotation.set(0.21 * Math.sin(t * 2), 0.6 * Math.cos(t * 1.7) + 3.8 * impulse, 0.03);
      arrow.rotation.y = trim.rotation.y = 2.6 * (1 - reveal);
      gimbal.rotation.set(t * 1.5, 0.57, t);
      trophy.visible = page === 3;
      trophy.position.y = -0.88 + 2.32 * ease((p - (0.27 * index) / count) * 4) + 0.072 * Math.sin(t * 5);
      trophy.rotation.y = 0.7 * Math.cos(t * 2);
      array.visible = page === 1 || page === 3;
      if (array.visible) {
        const peak = page === 3;
        array.rotation.set(
          peak ? 0.28 + 0.18 * Math.cos(t * 1.65) : 0.45 + 0.25 * Math.sin(t * 1.5),
          peak ? -0.45 + 0.77 * p + 2.7 * (1 - reveal) : t * 0.72 + impulse * 1.1,
          peak ? 0.03 : -0.24,
        );
        array.position.y = peak ? -0.08 : -0.11;
        for (let i = 0; i < count; i++) {
          const day = data.days[i];
          const weight = day.tokens / data.peak.tokens;
          const a = angle(i);
          const selected = peak && i === index;
          const r = selected ? 0 : 1.81;
          const h = peak ? (selected ? 2.3 : 0.17 + weight * 1.26) : 0.16 + Math.sqrt(weight) * 0.79;
          const y = h * (0.04 + 0.96 * ease((p - (0.27 * i) / count) * 4));
          const bottom = peak ? -1.31 : -0.73;
          stamp.position.set(r * Math.sin(a), bottom + y / 2, r * Math.cos(a));
          stamp.rotation.set(0, a, 0);
          const w = selected ? 0.54 : dayWidth;
          stamp.scale.set(w, y, selected ? 0.54 : 0.22);
          stamp.updateMatrix();
          bars.setMatrixAt(i, stamp.matrix);
          const hot = selected || (!peak && day.day >= data.streak.start && day.day <= data.streak.end);
          bars.setColorAt(i, heat.setHex(hot ? 0xfe0423 : 0x56658d));
          stamp.position.y = bottom + y;
          stamp.scale.y = selected ? 0.088 : 0.027;
          stamp.updateMatrix();
          tips.setMatrixAt(i, stamp.matrix);
          tips.setColorAt(i, bright.setHex(hot ? 0xffccad : ice));
        }
        for (const batch of [bars, tips]) {
          batch.instanceMatrix.needsUpdate = true;
          batch.instanceColor!.needsUpdate = true;
          batch.frustumCulled = false;
        }
      }
      renderer.render(scene, camera);
      return renderer.domElement;
    },
    dispose() {
      const used = new Set<T.BufferGeometry | T.Material>();
      scene.traverse((obj) => {
        if (obj instanceof T.InstancedMesh) obj.dispose();
        if (obj instanceof T.Mesh || obj instanceof T.Points) used.add(obj.geometry);
        if (obj instanceof T.Mesh || obj instanceof T.Points || obj instanceof T.Sprite)
          used.add(obj.material);
      });
      used.forEach((item) => item.dispose());
      env.dispose();
      flare.dispose();
      renderer.dispose();
    },
  };
}
