import { homedir, hostname } from 'node:os';
import path from 'node:path';
import { assertInsideWorkdir, getSensitiveMediaBlocklist } from '@cindy/file-browser-core';
import {
  foldProfilePath, isProfileWorkspaceDir, matchInsidePaths, resolveKnownProfileDirs, resolveRealTarget,
} from './deviceProfileBoundary.js';

const SYSTEM_ALIASES = process.platform === 'darwin' ? ['/System/Volumes', '/.nofollow', '/.resolve', '/.vol'] : [];
const OWN_SHARE = process.platform === 'win32'
  ? new RegExp(`^\\\\\\\\(localhost|127\\.[\\d.]+|${hostname()}(\\.[^\\\\]+)?|[^\\\\]+\\.ipv6-literal\\.net)\\\\`, 'i') : null;

function deny(): never {
  throw new Error('[PERMISSION_DENIED] Path is not available to shared task guests');
}

export interface SharedTaskPathScope {
  readonly exclude: string[];
  hides(file: string): boolean;
  accepts(relPath: string): boolean;
  assertReachable(relPaths: readonly string[], write: boolean): Promise<void>;
}

export async function openSharedTaskPathScope(workdir: string): Promise<SharedTaskPathScope> {
  const sensitive = getSensitiveMediaBlocklist();
  const [root, home, profiles, real] = await Promise.all([
    resolveRealTarget(path.resolve(workdir.replace(/^~(?=$|[\\/])/, homedir()))), resolveRealTarget(homedir()), resolveKnownProfileDirs(),
    Promise.all(sensitive.map(entry => resolveRealTarget(entry).catch(() => entry))),
  ]);
  const homes = [homedir(), home].map(foldProfilePath);
  const always = [...new Set([...sensitive, ...real])].filter(entry => !homes.includes(foldProfilePath(entry))).concat(SYSTEM_ALIASES);
  const around = profiles.filter(profile => isProfileWorkspaceDir(profile, root));
  const kept = [...always, ...profiles.filter(profile => !around.includes(profile))];
  const inRoot = matchInsidePaths([root]);
  const inKept = matchInsidePaths(kept);
  const inAround = matchInsidePaths(around);
  const hides = (file: string) => OWN_SHARE?.test(file) === true || inKept(file) || (inAround(file) && !inRoot(file));
  return {
    hides,
    exclude: kept.filter(entry => inRoot(entry)).map(entry => path.relative(root, entry).split(path.sep).join('/')),
    accepts: relPath => !hides(path.resolve(root, relPath)),
    async assertReachable(relPaths, write) {
      for (const relPath of relPaths) {
        const file = path.join(workdir, assertInsideWorkdir(workdir, relPath));
        const places = [await resolveRealTarget(file)];
        if (write) places.push(path.join(await resolveRealTarget(path.dirname(file)), path.basename(file)));
        if (places.some(hides) || (write && kept.some(matchInsidePaths(places)))) deny();
      }
    },
  };
}

const watched = new Map<string, SharedTaskPathScope | null>();
const watchKey = (sessionId: string, workdir: string) => JSON.stringify([sessionId, workdir]);

export function rememberSharedTaskWatchScope(sessionId: string, workdir: string, scope: SharedTaskPathScope | null): void {
  watched.set(watchKey(sessionId, workdir), scope);
}

export function sharedTaskWatchAccepts(sessionId: string, workdir: string, relPath: unknown): boolean {
  const scope = watched.get(watchKey(sessionId, workdir));
  return scope === null || (scope !== undefined && typeof relPath === 'string' && scope.accepts(relPath));
}
