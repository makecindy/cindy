import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { sharedResources } from './resources.js';

export function polymer(color, options = {}) {
  return new THREE.MeshPhysicalMaterial({
    color,
    roughness: 0.43,
    metalness: 0,
    clearcoat: 0.26,
    clearcoatRoughness: 0.28,
    ...options,
  });
}

export const red = polymer(0xe60019, {
  roughness: 0.29,
  clearcoat: 0.53,
  clearcoatRoughness: 0.19,
  envMapIntensity: 0.56,
});
export const blue = polymer(0x0274fb);
export const white = polymer(0xfffaf1, { roughness: 0.34 });
export const ink = polymer(0x17181d, { roughness: 0.52 });
export const silver = polymer(0xdce1ea, { roughness: 0.31, metalness: 0.74 });

export function place(parent, object, left = 0, up = 0, front = 0) {
  object.position.set(left, up, front);
  parent.add(object);
  return object;
}

export function mesh(parent, shape, material, ...position) {
  return place(parent, new THREE.Mesh(shape, material), ...position);
}

const ball = new THREE.SphereGeometry(1, 36, 24);
export function oval(parent, material, sizes, ...position) {
  const item = mesh(parent, ball, material, ...position);
  item.scale.set(...sizes);
  return item;
}

export function box(parent, material, sizes, radius, ...position) {
  return mesh(parent, new RoundedBoxGeometry(...sizes, 5, radius), material, ...position);
}

export function solid(parent, material, shape, depth, bevel, ...position) {
  const extruded = new THREE.ExtrudeGeometry(shape, {
    depth,
    bevelEnabled: true,
    bevelThickness: bevel,
    bevelSize: bevel,
    bevelSegments: 7,
    curveSegments: 24,
  });
  extruded.translate(0, 0, -depth / 2);
  extruded.deleteAttribute('normal');
  extruded.deleteAttribute('uv');
  const smooth = mergeVertices(extruded);
  smooth.computeVertexNormals();
  return mesh(parent, smooth, material, ...position);
}

export function stroke(parent, material, points, radius) {
  const curve = new THREE.CatmullRomCurve3(points.map((point) => new THREE.Vector3(...point)));
  return mesh(parent, new THREE.TubeGeometry(curve, 20, radius, 8, false), material);
}

function softenCorners(outline, inset) {
  const points = outline.getPoints();
  if (points[0].equals(points.at(-1))) points.pop();
  const result = new THREE.Shape();
  const trim = (corner, neighbor) =>
    corner.clone().lerp(neighbor, Math.min(0.46, inset / corner.distanceTo(neighbor)));
  for (const [index, point] of points.entries()) {
    const before = trim(point, points.at(index - 1));
    const after = trim(point, points[(index + 1) % points.length]);
    if (index === 0) result.moveTo(before.x, before.y);
    else result.lineTo(before.x, before.y);
    result.quadraticCurveTo(point.x, point.y, after.x, after.y);
  }
  result.closePath();
  return result;
}

export function chevron(parent, material, size, left = 0, up = 0, front = 0, soft = false) {
  const shape = new THREE.Shape();
  shape.moveTo(-0.47, 0.76);
  shape.lineTo(0.52, 0.075);
  shape.lineTo(0.52, -0.075);
  shape.lineTo(-0.47, -0.76);
  shape.lineTo(-0.47, -0.33);
  shape.lineTo(0.015, 0);
  shape.lineTo(-0.47, 0.33);
  shape.closePath();
  const contour = soft ? softenCorners(shape, 0.084) : shape;
  const item = solid(parent, material, contour, 0.24, soft ? 0.06 : 0.042, left, up, front);
  item.scale.setScalar(size);
  return item;
}

export function pointer(parent, material, size, ...position) {
  const path = new THREE.Shape();
  path.moveTo(-0.82, -0.176);
  path.quadraticCurveTo(-0.9, -0.176, -0.9, -0.096);
  path.lineTo(-0.9, 0.096);
  path.quadraticCurveTo(-0.9, 0.176, -0.82, 0.176);
  path.lineTo(-0.132, 0.176);
  path.lineTo(-0.26, 0.585);
  path.quadraticCurveTo(-0.291, 0.698, -0.184, 0.643);
  path.lineTo(0.949, 0.063);
  path.quadraticCurveTo(1.074, 0, 0.949, -0.063);
  path.lineTo(-0.184, -0.643);
  path.quadraticCurveTo(-0.291, -0.698, -0.26, -0.585);
  path.lineTo(-0.132, -0.176);
  path.closePath();
  const arrow = solid(parent, material, path, 0.155, 0.045, ...position);
  arrow.scale.setScalar(size);
  return arrow;
}

function softTexture() {
  const buffer = document.createElement('canvas');
  buffer.width = buffer.height = 128;
  const context = buffer.getContext('2d');
  const falloff = context.createRadialGradient(64, 64, 0, 64, 64, 64);
  for (const [stop, alpha] of [
    [0, 1],
    [0.24, 0.86],
    [0.49, 0.46],
    [0.76, 0.1],
    [1, 0],
  ]) {
    falloff.addColorStop(stop, 'rgba(255,255,255,' + alpha + ')');
  }
  context.fillStyle = falloff;
  context.fillRect(0, 0, 128, 128);
  return new THREE.CanvasTexture(buffer);
}

const falloff = softTexture();
for (const resource of [red, blue, white, ink, silver, ball, falloff]) {
  sharedResources.add(resource);
}
export function shade(parent, width, height, opacity, ...position) {
  const material = new THREE.MeshBasicMaterial({
    color: 0x0c0713,
    map: falloff,
    transparent: true,
    opacity,
    depthWrite: false,
    toneMapped: false,
  });
  return mesh(parent, new THREE.PlaneGeometry(width, height), material, ...position);
}
