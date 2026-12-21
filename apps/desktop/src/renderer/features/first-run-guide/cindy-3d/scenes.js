import * as THREE from 'three';
import { MarchingCubes } from 'three/addons/objects/MarchingCubes.js';
import { box, mesh, place, polymer, red, shade, solid } from './shapes.js';
import { makeCat } from './cat.js';
import { tasks, devices, launch, welcome } from './objects.js';
import { sharedResources } from './resources.js';

function cloudShape() {
  const resolution = 42;
  const volume = new MarchingCubes(resolution, undefined, false, false, 18000);
  const lobes = [
    [-0.428, -0.071, 0.05, 0.304],
    [0.01, 0.107, -0.065, 0.445],
    [0.425, -0.065, 0.02, 0.335],
    [-0.012, -0.093, 0.117, 0.321],
  ];
  volume.isolation = 0;
  for (let depth = 0; depth < resolution; depth++) {
    for (let row = 0; row < resolution; row++) {
      for (let column = 0; column < resolution; column++) {
        const left = (column * 2) / resolution - 1;
        const up = (row * 2) / resolution - 1;
        const front = (depth * 2) / resolution - 1;
        let field = -1;
        for (const [horizontal, vertical, distance, radius] of lobes) {
          const delta = radius - Math.hypot(left - horizontal, up - vertical, front - distance);
          const blend = Math.max(0.102 - Math.abs(delta - field), 0);
          field = Math.max(delta, field) + (blend * blend) / (4 * 0.102);
        }
        volume.field[column + resolution * (row + depth * resolution)] = field;
      }
    }
  }
  volume.update();
  const geometry = new THREE.BufferGeometry();
  for (const name of ['position', 'normal']) {
    const data = volume.geometry.getAttribute(name).array.slice(0, volume.count * 3);
    geometry.setAttribute(name, new THREE.BufferAttribute(data, 3));
  }
  volume.geometry.dispose();
  return geometry;
}

const cloudGeometry = cloudShape();
const cloudFinish = polymer(0xfffaff, { roughness: 0.96, clearcoat: 0, specularIntensity: 0.063 });
sharedResources.add(cloudGeometry);
sharedResources.add(cloudFinish);
const blueLight = { value: 0 };
cloudFinish.onBeforeCompile = (shader) => {
  shader.uniforms.blueLight = blueLight;
  shader.fragmentShader =
    'uniform float blueLight;\n' +
    shader.fragmentShader.replace(
      '#include <opaque_fragment>',
      `
    float crown = smoothstep(-1.,1.,normal.y*.62 + normal.z*.21 - normal.x*.31);
    float rim = pow(1. - max(0.,dot(normal,normalize(vViewPosition))),2.);
    vec3 floorTint = mix(vec3(.036,.029,.058),vec3(.52,.50,.664),crown*crown);
    vec3 blue = vec3(.0,.32,1.96)*pow(max(normal.x+.38*normal.y,0.),2.7);
    vec3 reflected = vec3(.96,.68,.95)*smoothstep(.05,.88,-normal.x+normal.y);
    vec3 nightShade = floorTint + blue*(.37+rim) + reflected*rim;
    outgoingLight = mix(outgoingLight*(.56+.5*crown),nightShade,blueLight);
    #include <opaque_fragment>
  `,
    );
};
function cloud(parent, scale, ...position) {
  const puff = mesh(parent, cloudGeometry, cloudFinish, ...position);
  puff.scale.set(scale, scale * 0.89, scale);
  return puff;
}

function sparkle(parent, size, ...position) {
  const star = new THREE.Shape();
  star.moveTo(0, 1);
  star.quadraticCurveTo(0.12, 0.146, 0.96, 0);
  star.quadraticCurveTo(0.126, -0.138, 0, -1);
  star.quadraticCurveTo(-0.126, -0.138, -0.96, 0);
  star.quadraticCurveTo(-0.12, 0.146, 0, 1);
  const gleam = solid(parent, red, star, 0.043, 0.029, ...position);
  gleam.scale.setScalar(size);
  return gleam;
}

function orbit(group, first) {
  const points = first
    ? [
        [-1.61, -0.714],
        [-2.284, -0.57],
        [-1.39, 0.04],
        [2.07, 0.864],
        [1.917, 1.315],
        [0.215, 2.103],
        [-0.484, 1.983],
        [-0.803, 1.437],
        [-0.196, 0.912],
      ]
    : [
        [-3.43, -1.359],
        [-1.78, -0.777],
        [-1.819, 0.024],
        [-2.111, -0.342],
        [-1.563, -1.04],
        [0.052, -1.129],
        [1.948, 0.031],
        [3.45, 0.819],
      ];
  const curve = new THREE.CatmullRomCurve3(
    points.map(([left, up]) => new THREE.Vector3(left, up, -1.76)),
  );
  const dash = first ? 0.114 : 0.05;
  const gap = first ? 0.084 : 0.061;
  const material = new THREE.MeshBasicMaterial({
    color: 0xf70121,
    transparent: true,
    depthWrite: false,
    toneMapped: false,
  });
  const radius = first ? 0.014 : 0.005;
  const length = curve.getLength();
  const count = Math.floor(length / (dash + gap));
  const line = new THREE.InstancedMesh(
    new THREE.CapsuleGeometry(radius, dash, 3, 6),
    material,
    count,
  );
  const dashPose = new THREE.Object3D();
  for (let index = 0; index < count; index++) {
    const along = (index + 0.5) / count;
    const tangent = curve.getTangentAt(along);
    dashPose.position.copy(curve.getPointAt(along));
    dashPose.rotation.z = Math.atan2(-tangent.x, tangent.y);
    dashPose.updateMatrix();
    line.setMatrixAt(index, dashPose.matrix);
  }
  group.add(line);
  return line;
}

function accents(near, far, first) {
  const line = orbit(far, first);
  if (first) {
    for (const [left, up] of [
      [1.953, 0.05],
      [-1.921, -0.921],
    ]) {
      const grid = place(near, new THREE.Group(), left, up, 0.36);
      grid.rotation.z = left > 0 ? -0.041 : 0.107;
      for (const side of [-1, 1])
        for (const row of [-1, 1])
          box(grid, red, [0.089, 0.089, 0.069], 0.019, 0.063 * side, 0.063 * row);
    }
    cloud(far, 0.589, 1.867, 0.655, -1.25);
    cloud(far, 0.55, -1.47, -1.646, -0.54);
    cloud(far, 0.584, 1.628, -1.484, -0.466);
  } else {
    sparkle(near, 0.133, 1.716, 1.27, 0.58);
    sparkle(near, 0.065, 1.961, 1.435, 0.612);
    sparkle(far, 0.11, -2.099, -1.14, -0.367);
  }
  const back = first
    ? cloud(far, 1.124, -1.431, 1.036, -1.18)
    : cloud(far, 0.91, -2.287, 0.994, -1.167);
  const front = first
    ? cloud(near, 0.794, 1.32, -1.655, 1.326)
    : cloud(near, 0.868, 1.921, -1.104, 1.37);
  if (first) shade(near, 1.362, 0.179, 0.66, 1.401, -2.018, 1.22);
  return ({ sway, hover, turn, dark }) => {
    blueLight.value = dark ? 1 : 0;
    near.position.set(-turn * 0.416, 0.043 * sway, 0);
    far.position.set(turn * 0.565, -0.04 * hover, 0);
    front.rotation.set(0.068 * sway, 0.09 + 0.186 * sway, -0.066 + 0.049 * hover);
    back.rotation.set(0.034 * hover, -0.113 * sway, 0.046 - 0.065 * sway);
    line.material.opacity = first ? (dark ? 0.95 : 0.54) : dark ? 0.74 : 0.49;
  };
}

export function buildStage(parent, index) {
  const first = index === 0;
  const anchor = place(parent, new THREE.Group());
  const hero = place(anchor, new THREE.Group());
  const near = place(anchor, new THREE.Group());
  const far = place(anchor, new THREE.Group());
  const decorate = accents(near, far, first);
  const shadow = shade(
    anchor,
    first ? 4.01 : 3.024,
    first ? 0.53 : 0.574,
    0.29,
    0,
    first ? -1.95 : -2.09,
    0.114,
  );
  if (first) {
    shade(hero, 3.69, 0.464, 0.81, -0.044, -1.83, -0.113).rotation.z = 0.084;
    shade(hero, 1.986, 0.201, 0.86, -0.767, -1.89, 0.648);
    shade(hero, 1.68, 0.246, 0.87, 0.888, -1.737, -0.25);
  }
  const kittenAnchor = index === 3 ? place(hero, new THREE.Group()) : null;
  const animate = [welcome, tasks, devices, launch][index](hero, kittenAnchor);
  let kitten;
  const ready =
    first || kittenAnchor
      ? makeCat(kittenAnchor || hero, first ? 'welcome' : 'rest').then((update) => {
          kitten = update;
        })
      : Promise.resolve();
  return {
    anchor,
    ready,
    move(state) {
      const { turn, hover, sway, dark } = state;
      if (first) {
        hero.rotation.set(0.008 * sway, 0.036 * sway + turn * 0.293, turn * 0.041);
        hero.position.y = 0.042;
      } else {
        hero.rotation.set(
          -0.031 + hover * 0.083,
          -0.056 + sway * 0.181 + turn * 1.015,
          hover * 0.044 - turn * 0.095,
        );
        hero.position.y = 0.122 + hover * 0.083;
      }
      shadow.material.opacity = (dark ? 0.75 : 0.236) - hover * 0.036;
      shadow.scale.x = 1 - 0.047 * hover;
      decorate(state);
      animate(state);
      kitten?.(state);
    },
  };
}
