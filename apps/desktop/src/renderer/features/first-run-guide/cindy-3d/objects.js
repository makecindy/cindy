import * as THREE from 'three';
import {
  blue,
  box,
  chevron,
  ink,
  oval,
  place,
  pointer,
  polymer,
  red,
  shade,
  silver,
  solid,
  stroke,
  white,
} from './shapes.js';
import { sharedResources } from './resources.js';

const graphite = polymer(0x2a2b30, { roughness: 0.48 });
const muted = polymer(0x93969f);
const ceramic = polymer(0xf5f1ea, { roughness: 0.61 });
const trim = polymer(0xb3b4bd, { roughness: 0.22, metalness: 0.88 });
const glass = polymer(0x101013, { roughness: 0.26, clearcoat: 0.43 });
const scarlet = polymer(0xc40016, {
  roughness: 0.28,
  clearcoat: 0.48,
  clearcoatRoughness: 0.17,
  envMapIntensity: 0.44,
});

function tile(parent, material, width, height, radius, thick, bevel, ...position) {
  const right = width / 2 - bevel;
  const top = height / 2 - bevel;
  const corner = Math.min(right, top, radius);
  const shape = new THREE.Shape();
  shape.moveTo(-right + corner, -top);
  shape.lineTo(right - corner, -top);
  shape.quadraticCurveTo(right, -top, right, -top + corner);
  shape.lineTo(right, top - corner);
  shape.quadraticCurveTo(right, top, right - corner, top);
  shape.lineTo(-right + corner, top);
  shape.quadraticCurveTo(-right, top, -right, top - corner);
  shape.lineTo(-right, -top + corner);
  shape.quadraticCurveTo(-right, -top, -right + corner, -top);
  return solid(parent, material, shape, thick - 2 * bevel, bevel, ...position);
}

function bar(parent, material, length, height, ...position) {
  return tile(parent, material, length, height, height / 2, 0.044, 0.012, ...position);
}

function coin(parent, material, radius, depth, bevel, ...position) {
  const outline = new THREE.Shape();
  outline.absarc(0, 0, radius - bevel, 0, Math.PI * 2);
  return solid(parent, material, outline, depth - bevel * 2, bevel, ...position);
}

const enamel = polymer(0x171923, { roughness: 0.41, clearcoat: 0.38, clearcoatRoughness: 0.32 });
const pearl = polymer(0xedeef3, { roughness: 0.32, metalness: 0.22 });
const satin = polymer(0x787d92, { roughness: 0.45, metalness: 0.17 });
for (const material of [graphite, muted, ceramic, trim, glass, scarlet, enamel, pearl, satin]) {
  sharedResources.add(material);
}

function check(parent, size, material, ...position) {
  const group = place(parent, new THREE.Group(), ...position);
  const points = [
    [-0.32, 0.045, 0],
    [-0.112, -0.165, 0],
    [0.323, 0.251, 0],
  ];
  const thickness = 0.081;
  for (const [index, point] of points.entries()) {
    oval(group, material, [thickness, thickness, thickness], ...point);
    if (index) stroke(group, material, [points[index - 1], point], thickness);
  }
  group.scale.setScalar(size);
  return group;
}

function badge(parent, size, ...position) {
  const group = place(parent, new THREE.Group(), ...position);
  group.scale.setScalar(size);
  coin(group, scarlet, 0.654, 0.27, 0.08);
  coin(group, red, 0.619, 0.104, 0.05, 0, 0, 0.109);
  check(group, 0.982, white, 0.004, -0.047, 0.21);
  return group;
}

export function welcome(hero) {
  const card = place(hero, new THREE.Group(), 0.62, 1.34, -0.54);
  tile(card, enamel, 2.02, 1.11, 0.2, 0.22, 0.081);
  bar(card, satin, 0.997, 0.164, -0.292, 0.171, 0.115);
  bar(card, satin, 0.666, 0.149, -0.459, -0.095, 0.115);
  shade(card, 1.15, 1.09, 0.79, 0.715, 0.261, 0.13);
  const stamp = badge(card, 0.574, 0.799, 0.42, 0.235);
  const cursor = pointer(hero, red, 0.309, -0.987, 1.902, -0.36);
  cursor.rotation.set(0.11, -0.2, 2.34);
  const accent = place(hero, new THREE.Group(), -1.77, -0.047, 0.24);
  const azure = polymer(0x008cff);
  for (const sign of [-1, 1]) {
    const slash = bar(accent, azure, 0.227, 0.049, 0.051 * sign, 0.076 * sign, 0.03);
    slash.rotation.z = -0.61 - sign * 0.265;
  }
  return ({ hover, sway, turn }) => {
    card.rotation.set(
      0.07 + sway * 0.055,
      -0.211 + sway * 0.18 + turn * 0.51,
      0.139 + hover * 0.022,
    );
    card.position.x = 0.62 - turn * 0.54;
    card.position.y = 1.32 + hover * 0.071;
    stamp.position.z = 0.235 + 0.051 * sway;
    cursor.position.set(-0.987 + 0.066 * sway + turn * 0.45, 1.88 - 0.072 * hover, -0.36);
    cursor.rotation.y = -0.24 + 0.27 * sway;
    accent.rotation.z = 0.11 * hover;
  };
}

export function tasks(hero) {
  const stack = place(hero, new THREE.Group(), -0.152, 0.072, -0.15);
  stack.rotation.set(0.135, -0.365, 0.145);
  const rear = tile(stack, red, 2.882, 2.405, 0.245, 0.264, 0.073, 0.249, 0.235, -0.374);
  const card = place(stack, new THREE.Group(), -0.107, -0.035, 0);
  tile(card, pearl, 3.04, 2.415, 0.239, 0.258, 0.083);
  tile(card, enamel, 2.97, 2.34, 0.213, 0.172, 0.061, 0, 0, 0.101);
  bar(card, white, 1.21, 0.129, -0.422, 0.797, 0.204);
  chevron(card, red, 0.151, -1.19, 0.792, 0.239);
  for (let index = 0; index < 3; index++)
    oval(card, satin, [0.04, 0.04, 0.03], 0.865 + index * 0.143, 0.801, 0.201);
  bar(card, graphite, 2.617, 0.025, 0, 0.52, 0.178);
  for (let index = 0; index < 3; index++) {
    const level = 0.193 - index * 0.477;
    const length = [1.729, 1.332, 0.895][index];
    const portrait = index === 1 ? graphite : white;
    coin(card, [blue, pearl, red][index], 0.162, 0.091, 0.032, -1.11, level, 0.21);
    oval(card, portrait, [0.05, 0.05, 0.019], -1.11, level + 0.049, 0.255);
    oval(card, portrait, [0.088, 0.047, 0.018], -1.11, level - 0.064, 0.255);
    bar(card, index === 0 ? pearl : satin, length, 0.111, -0.77 + length / 2, level, 0.193);
  }
  shade(card, 1.96, 1.832, 0.77, 0.823, -0.877, 0.279);
  const stamp = badge(hero, 1.088, 0.99, -0.754, 0.743);
  return ({ hover, turn, sway }) => {
    stamp.position.x = 0.99 + turn * 0.37;
    stamp.position.y = -0.754 + hover * 0.065;
    stamp.rotation.set(-0.061, -0.35 + sway * 0.184 + turn * 0.43, -0.092 + hover * 0.066);
    rear.rotation.z = -0.12 - turn * 0.209 + hover * 0.039;
    rear.position.y = 0.235 + sway * 0.045;
  };
}

function laptop(parent) {
  const group = place(parent, new THREE.Group(), -0.408, -0.106, -0.16);
  group.rotation.set(0.27, 0.296, 0.057);
  const lid = place(group, new THREE.Group(), 0, 0.223, -0.52);
  lid.rotation.x = -0.14;
  tile(lid, trim, 2.75, 1.932, 0.16, 0.139, 0.032);
  tile(lid, glass, 2.689, 1.873, 0.146, 0.039, 0.015, 0, 0, 0.074);
  tile(lid, ceramic, 2.535, 1.702, 0.088, 0.017, 0.005, 0, 0, 0.099);
  tile(lid, graphite, 0.554, 1.69, 0.065, 0.019, 0.005, -0.988, 0, 0.113);
  chevron(lid, red, 0.17, -0.996, 0.594, 0.155);
  for (let row = 0; row < 4; row++)
    bar(lid, row === 0 ? white : muted, 0.287, 0.046, -0.992, 0.253 - row * 0.193, 0.124);
  bar(lid, graphite, 0.917, 0.108, -0.021, 0.505, 0.128);
  for (let row = 0; row < 3; row++) {
    const height = 0.131 - row * 0.305;
    tile(
      lid,
      row < 2 ? graphite : scarlet,
      0.142,
      0.142,
      0.04,
      0.045,
      0.012,
      -0.402,
      height,
      0.127,
    );
    bar(
      lid,
      row < 2 ? muted : scarlet,
      [0.984, 0.669, 0.844][row],
      0.071,
      [0.288, 0.13, 0.219][row],
      height,
      0.128,
    );
  }
  const base = place(group, new THREE.Group(), 0, -0.733, 0.271);
  base.rotation.x = -Math.PI / 2;
  tile(base, silver, 2.874, 1.77, 0.139, 0.136, 0.041);
  tile(base, graphite, 2.535, 0.774, 0.086, 0.041, 0.015, 0, 0.27, 0.077);
  const keyShape = new THREE.BoxGeometry(0.162, 0.106, 0.029);
  const keys = new THREE.InstancedMesh(keyShape, ink, 48);
  const transform = new THREE.Matrix4();
  for (let row = 0; row < 4; row++) {
    for (let column = 0; column < 12; column++) {
      keys.setMatrixAt(
        row * 12 + column,
        transform.makeTranslation(-1.081 + column * 0.196, 0.034 + row * 0.155, 0.109),
      );
    }
  }
  base.add(keys);
  tile(base, trim, 0.972, 0.457, 0.062, 0.024, 0.009, 0, -0.464, 0.074);
  tile(base, silver, 0.94, 0.425, 0.048, 0.016, 0.005, 0, -0.464, 0.086);
  tile(base, trim, 0.587, 0.121, 0.043, 0.019, 0.006, 0, -0.862, 0.07);
  return group;
}

function phone(parent) {
  const body = place(parent, new THREE.Group(), 1.041, -0.329, 1.003);
  body.rotation.set(-0.07, -0.319, -0.117);
  tile(body, trim, 1.053, 2.072, 0.174, 0.164, 0.037);
  tile(body, glass, 1.022, 2.052, 0.165, 0.074, 0.022, 0, 0, 0.069);
  tile(body, graphite, 0.921, 1.946, 0.132, 0.034, 0.013, 0, 0, 0.112);
  bar(body, glass, 0.328, 0.087, 0, 0.86, 0.132);
  box(body, silver, [0.043, 0.341, 0.079], 0.021, 0.529, 0.258, 0);
  for (const height of [0.279, 0.533])
    box(body, trim, [0.042, 0.176, 0.083], 0.019, -0.525, height, 0.011);
  coin(body, scarlet, 0.224, 0.086, 0.03, 0, 0.342, 0.162);
  check(body, 0.411, white, 0, 0.332, 0.233);
  bar(body, white, 0.651, 0.064, 0, -0.074, 0.142);
  bar(body, muted, 0.417, 0.048, 0, -0.233, 0.142);
  bar(body, red, 0.593, 0.12, 0, -0.6, 0.141);
  bar(body, white, 0.303, 0.026, 0, -0.87, 0.136);
  return body;
}

export function devices(hero) {
  const layout = place(hero, new THREE.Group(), 0, -0.151, 0);
  layout.scale.setScalar(0.941);
  const computer = laptop(layout);
  const handset = phone(layout);
  const island = place(layout, new THREE.Group(), -0.325, 1.514, 0.168);
  tile(island, glass, 2.19, 0.583, 0.28, 0.298, 0.085);
  bar(island, graphite, 1.033, 0.072, -0.024, 0, 0.165);
  const progress = bar(island, white, 0.91, 0.073, -0.087, 0, 0.181);
  const signal = badge(island, 0.269, 0.774, 0.006, 0.148);
  return ({ hover, turn, sway }) => {
    island.position.y = 1.514 + hover * 0.069;
    island.position.x = -0.325 - turn * 0.47;
    island.rotation.set(-0.08, -0.14 + hover * 0.102, 0.097 + sway * 0.027);
    signal.rotation.z = hover * 0.1;
    progress.scale.x = 0.787 + 0.167 * sway;
    progress.position.x = -0.542 + 0.455 * progress.scale.x;
    computer.rotation.y = 0.36 - turn * 0.157 + hover * 0.094;
    handset.position.x = 1.041 + turn * 0.293;
    handset.rotation.y = -0.37 + turn * 0.546 + sway * 0.189;
    handset.position.y = -0.329 - hover * 0.064;
  };
}

export function launch(hero, kittenAnchor) {
  const body = place(hero, new THREE.Group(), 0.354, 0.089, 0);
  const paint = polymer(0xe40019, {
    roughness: 0.277,
    clearcoat: 0.66,
    clearcoatRoughness: 0.177,
    envMapIntensity: 0.62,
  });
  const arrow = chevron(body, paint, 1.85, 0, 0, 0, true);
  kittenAnchor.position.set(-1.376, -0.619, -0.154);
  kittenAnchor.rotation.set(0.335, 0.082, 0.076);
  const blockHeight = 0.385;
  for (const side of [-1, 1]) {
    box(
      kittenAnchor,
      side === -1 ? scarlet : red,
      [0.434, blockHeight, 0.588],
      0.067,
      side * 0.228,
      -blockHeight / 2,
      0,
    );
  }
  const contacts = [
    [-0.022, 0.014, 0.97, 0.542, 0.73],
    [0.242, 0.087, 0.39, 0.28, 0.84],
    [-0.224, -0.057, 0.443, 0.287, 0.775],
  ];
  for (const [left, depth, width, reach, opacity] of contacts) {
    const patch = shade(kittenAnchor, width, reach, opacity, left, 0.004, depth);
    patch.rotation.x = -Math.PI / 2;
  }
  const gloss = { value: -1.76 };
  const sweep = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    depthWrite: false,
    toneMapped: false,
  });
  sweep.onBeforeCompile = (shader) => {
    shader.uniforms.gloss = gloss;
    shader.vertexShader =
      'varying vec3 localPoint;\n' +
      shader.vertexShader.replace(
        '#include <begin_vertex>',
        '#include <begin_vertex>\nlocalPoint = position;',
      );
    shader.fragmentShader =
      'varying vec3 localPoint; uniform float gloss;\n' +
      shader.fragmentShader.replace(
        '#include <opaque_fragment>',
        `
      float band = localPoint.x - localPoint.y*.41 - gloss;
      float specular = .47 * exp(-band*band*9.) + .14 * exp(-band*band*58.);
      diffuseColor.a *= smoothstep(.119, .18, localPoint.z)*specular;
      #include <opaque_fragment>
    `,
      );
  };
  const glaze = new THREE.Mesh(arrow.geometry, sweep);
  glaze.position.z = 0.001;
  arrow.add(glaze);
  return ({ hover, sway, turn, time, reduced }) => {
    body.position.set(0.354 + 0.041 * hover, 0.089 + 0.037 * hover, 0);
    body.rotation.set(0.304 + sway * 0.038, -0.106 + hover * 0.042, 0.04);
    gloss.value = reduced ? -0.89 : ((time + 1) % 4.1) * 1.7 - 2.56 + turn * 1.73;
  };
}
