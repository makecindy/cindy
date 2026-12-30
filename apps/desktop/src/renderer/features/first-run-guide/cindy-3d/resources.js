export const sharedResources = new WeakSet();

function visitResources(scene, visit) {
  scene.traverse((object) => {
    if (!object.isMesh) return;
    object.geometry = visit(object.geometry);
    const visitMaterial = (material) => {
      material = visit(material);
      for (const key of Object.keys(material)) {
        if (material[key]?.isTexture) material[key] = visit(material[key]);
      }
      return material;
    };
    object.material = Array.isArray(object.material)
      ? object.material.map(visitMaterial)
      : visitMaterial(object.material);
  });
}

export function markSharedSceneResources(scene) {
  visitResources(scene, (resource) => {
    sharedResources.add(resource);
    return resource;
  });
}

export function isolateSceneResources(scene) {
  const clones = new Map();
  visitResources(scene, (resource) => {
    if (!sharedResources.has(resource)) return resource;
    if (!clones.has(resource)) {
      const clone = resource.clone();
      if (resource.isMaterial) {
        clone.onBeforeCompile = resource.onBeforeCompile;
        clone.customProgramCacheKey = resource.customProgramCacheKey;
      }
      clones.set(resource, clone);
    }
    return clones.get(resource);
  });
}

export function disposeSceneResources(scene) {
  const resources = new Set();
  visitResources(scene, (resource) => {
    if (!sharedResources.has(resource)) resources.add(resource);
    return resource;
  });
  scene.traverse((object) => {
    if (object.isInstancedMesh) object.dispose();
  });
  for (const resource of resources) resource.dispose();
}
