import { listRegisteredProjectPaths } from '../localDb/ipc/recentWorkdirsCore.js';
import { readAtResourceRootIdentities, resolveAtResourceRoot, withProjectRootLock } from '../projectDirectoryStore.js';
import path from 'node:path';

export async function listAtResourceProjectRoots(requested: string, check: () => void) {
  const registered = await listRegisteredProjectPaths();
  check();
  const found = readAtResourceRootIdentities(registered).find(root => path.relative(root.path, requested) === '');
  if (found) return [found];
  return withProjectRootLock(check, async () => {
    const current = await listRegisteredProjectPaths();
    check();
    return resolveAtResourceRoot(current, requested, check);
  });
}
