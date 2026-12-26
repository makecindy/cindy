let forgeGuidePromise: Promise<typeof import('./forgeGuide.js')> | undefined;

export function loadForgeGuide() {
  return forgeGuidePromise ??= readForgeGuide();
}

async function readForgeGuide() {
  try {
    return await import('./forgeGuide.js');
  } catch (error) {
    forgeGuidePromise = undefined;
    throw error;
  }
}
