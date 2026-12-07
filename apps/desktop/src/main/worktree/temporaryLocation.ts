import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/**
 * Folders the operating system purges on its own schedule (macOS tmp_cleaner deletes files
 * not used for a few days, systemd-tmpfiles ages out /tmp and /var/tmp, Windows Storage Sense
 * empties %TEMP%). A repository there can lose its files, and a worktree with them.
 */
function systemTemporaryRoots(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  const roots = [os.tmpdir()];
  if (platform === 'darwin') roots.push('/tmp', '/private/tmp', '/var/folders', '/private/var/folders');
  else if (platform === 'win32') {
    if (env.SystemRoot) roots.push(path.win32.join(env.SystemRoot, 'Temp'));
  } else roots.push('/tmp', '/var/tmp');
  return roots;
}

/** Both spellings: a folder that does not exist yet cannot resolve links such as /tmp → /private/tmp. */
async function spellings(value: string, pathApi: typeof path.posix): Promise<string[]> {
  const lexical = pathApi.resolve(value);
  try {
    return [lexical, await fs.realpath(value)];
  } catch {
    return [lexical];
  }
}

function isSameOrInside(root: string, target: string, platform: NodeJS.Platform): boolean {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const relative = platform === 'win32'
    ? pathApi.relative(root.toLowerCase(), target.toLowerCase())
    : pathApi.relative(root, target);
  return relative === ''
    || (relative !== '..' && !relative.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(relative));
}

/** True when `target` (or the folder it resolves to) lies inside a system temporary folder. */
export async function isInSystemTemporaryDirectory(
  target: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const targets = await spellings(target, pathApi);
  const roots = (await Promise.all(systemTemporaryRoots(platform, env).map((root) => spellings(root, pathApi)))).flat();
  return roots.some((root) => targets.some((candidate) => isSameOrInside(root, candidate, platform)));
}
