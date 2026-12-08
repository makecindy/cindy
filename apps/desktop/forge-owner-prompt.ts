import * as fs from 'node:fs';
import * as path from 'node:path';

export const OWNER_PROMPT_BUNDLE = 'CindyOwnerPrompt.app';
export const OWNER_PROMPT_EXECUTABLE = 'cindy-owner-prompt';

export function stageMacOwnerPromptBundle(options: {
  buildPath: string;
  sourceRoot: string;
  platform: string;
  hostPlatform?: NodeJS.Platform;
}): string[] {
  const { buildPath, sourceRoot, platform, hostPlatform = process.platform } = options;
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
