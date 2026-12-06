import * as fs from 'node:fs';
import * as path from 'node:path';

export const OWNER_PROMPT_BUNDLE = 'CindyOwnerPrompt.app';
export const OWNER_PROMPT_EXECUTABLE = 'cindy-owner-prompt';

/**
 * macOS packaged builds read the owner's Touch ID bundle from
 * `<Cindy.app>/Contents/CindyOwnerPrompt.app`: the helper's own caller check walks five
 * levels up, so the bundle must sit directly under Contents (a `resources/` copy would
 * resolve to the wrapper instead). `prePackage` builds it in the source tree, and
 * `extraResource` only copies `resources/`, so the packaged app must receive it here —
 * before the signing scripts look for it. A missing bundle must fail the package instead of
 * silently falling back to the capturable system sheet on every owner check.
 */
export function stageMacOwnerPromptBundle(options: {
  buildPath: string;
  sourceRoot: string;
  platform: string;
  hostPlatform?: NodeJS.Platform;
}): string[] {
  const { buildPath, sourceRoot, platform, hostPlatform = process.platform } = options;
  // `mas` is a macOS target too (forge's isMacForgePlatform): the MAS package ships the
  // same Contents/ layout, so skipping it there silently downgraded every owner check.
  if ((platform !== 'darwin' && platform !== 'mas') || hostPlatform !== 'darwin') return [];
  const source = path.join(sourceRoot, OWNER_PROMPT_BUNDLE);
  if (!fs.existsSync(path.join(source, 'Contents', 'MacOS', OWNER_PROMPT_EXECUTABLE))) {
    throw new Error('[forge:postPackage] prePackage did not build CindyOwnerPrompt.app');
  }
  const staged: string[] = [];
  for (const appDir of fs.readdirSync(buildPath).filter((name) => name.endsWith('.app'))) {
    const dest = path.join(buildPath, appDir, 'Contents', OWNER_PROMPT_BUNDLE);
    fs.rmSync(dest, { recursive: true, force: true });
    fs.cpSync(source, dest, { recursive: true });
    staged.push(dest);
  }
  return staged;
}
