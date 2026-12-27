import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { place } from './shapes.js';
import { markSharedSceneResources } from './resources.js';

function pivot(parent, pieces, ...origin) {
  const joint = place(parent, new THREE.Group(), ...origin);
  for (const piece of pieces) {
    piece.position.sub(joint.position);
    joint.add(piece);
  }
  return joint;
}

function portrait(material, blink, gleam) {
  material.onBeforeCompile = (shader) => {
    shader.uniforms.blink = blink;
    shader.uniforms.gleam = gleam;
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <map_pars_fragment>',
      `
      #include <map_pars_fragment>
      uniform float blink;
      uniform float gleam;
      vec3 eyelid(vec3 color, vec2 pixel, vec2 center, float size) {
        vec2 delta = (pixel - center) / size;
        float height = 1.07 * (1. - blink);
        float line = delta.y + (delta.x * delta.x - .25)*.17;
        float cover = smoothstep(height - .06, height + .04, abs(line));
        float mask = 1. - smoothstep(.94,1.16,length(delta));
        vec3 fur = texture2D(map, (vec2(211.,176.) + delta * 27.) / vec2(680.,580.)).rgb;
        float lid = smoothstep(.025, .105, abs(abs(line)-height));
        vec3 light = vec3(.33,.47,.64) * exp(-205. * pow(length(delta - vec2(.24 + gleam*.10,-.41)), 2.));
        float closed = smoothstep(.83,.991,blink);
        float edge = mix(cover,1.,closed) * mask * smoothstep(0.,.14,blink);
        return mix(color + light, fur * (.02+.94*lid),edge);
      }
      `,
    );
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <map_fragment>',
      `
      #include <map_fragment>
      vec2 pixel = vMapUv * vec2(680.,580.);
      diffuseColor.rgb = eyelid(diffuseColor.rgb, pixel, vec2(174.,253.), 34.);
      diffuseColor.rgb = eyelid(diffuseColor.rgb, pixel, vec2(294.,212.), 31.);
    `,
    );
  };
}

function blueRim(piece, intensity) {
  piece.geometry = piece.geometry.clone();
  piece.geometry.computeVertexNormals();
  const material = piece.material;
  const baseShader = material.onBeforeCompile;
  const key = material.customProgramCacheKey();
  material.customProgramCacheKey = () => 'rest-rim:' + key;
  material.onBeforeCompile = (shader, renderer) => {
    baseShader.call(material, shader, renderer);
    shader.uniforms.rimStrength = intensity;
    shader.vertexShader =
      'varying vec3 furNormal;\n' +
      shader.vertexShader.replace(
        '#include <begin_vertex>',
        '#include <begin_vertex>\nfurNormal = normalMatrix * normal;',
      );
    shader.fragmentShader =
      'varying vec3 furNormal; uniform float rimStrength;\n' +
      shader.fragmentShader.replace(
        '#include <opaque_fragment>',
        'vec3 surface = normalize(furNormal);\n' +
          'float rim = pow(max(1.0 - abs(surface.z),0.0), 3.4);\n' +
          'float backlight = smoothstep(-.55, .83, -surface.x + .45 * surface.y);\n' +
          'outgoingLight += vec3(.006,.185,.95) * rimStrength * rim * (.15 + .85*backlight);\n' +
          '#include <opaque_fragment>',
      );
  };
}

const modelUrl = new URL('./assets/kitten.glb', import.meta.url).href;

export function createCatModelLoader(load = () => new GLTFLoader().loadAsync(modelUrl)) {
  let model;
  return () => {
    model ??= load()
      .then((loaded) => {
        markSharedSceneResources(loaded.scene);
        return loaded;
      })
      .catch((error) => {
        model = undefined;
        throw error;
      });
    return model;
  };
}

export const loadCatModel = createCatModelLoader();

export function makeCat(parent, pose, model) {
  const scene = model.scene.clone();
  const face = scene.getObjectByName('Head');
  const body = scene.getObjectByName('Body');
  const threads = scene.getObjectByName('Whiskers');
  const tail = scene.getObjectByName('Tail');
  const blink = { value: 0 };
  const gleam = { value: 0 };
  for (const piece of [face, body, threads, tail]) {
    piece.material = piece.material.clone();
    piece.material.toneMapped = false;
    if (piece.material.map) piece.material.map.anisotropy = 4;
  }
  portrait(face.material, blink, gleam);
  const head = pivot(scene, [face, threads], -0.44, -0.28, 0.44);
  const curl = pivot(scene, [tail], 1.16, -0.14, -0.56);
  const resting = pose === 'rest';
  const intensity = { value: 0 };
  if (resting) {
    for (const piece of [face, body, tail]) blueRim(piece, intensity);
    const scale = 0.2625;
    scene.scale.set(-scale, scale, scale);
    scene.position.set(0.002, 0.345, 0.015);
    scene.rotation.z = 0.058;
  } else {
    scene.position.set(-0.05, -0.48, 0.04);
  }
  parent.add(scene);
  return ({ time, hover, sway, turn, dark }) => {
    intensity.value = dark ? 0.66 : 0;
    const pulse = Math.max(0, 1 - Math.abs(((time + 2.57) % 4.2) - 3.6) / 0.127);
    blink.value = THREE.MathUtils.smootherstep(pulse, 0, 1);
    gleam.value = sway;
    head.rotation.set(0.016 * hover, 0.046 * sway + turn * 0.049, 0.052 * hover - 0.014 * sway);
    curl.rotation.set(0.048 * sway, 0.073 * hover, -0.13 * hover - turn * 0.08);
    if (resting) {
      head.rotation.x -= 0.113;
      head.rotation.y -= 0.371;
      head.rotation.z -= 0.154;
      curl.rotation.z -= 0.173;
    }
    body.scale.y = 1 + 0.008 * hover;
    body.position.y = 0.011 * hover;
    threads.material.color.setHex(dark ? 0xf4f4ff : 0xc9c3bf);
  };
}
