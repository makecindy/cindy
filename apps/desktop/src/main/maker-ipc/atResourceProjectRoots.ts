import {
  assertProjectRoot,
  assertProjectRootSync,
  resolvePersistedProjectRoot,
  sameProjectRootIdentity,
  type ProjectRootIdentity,
} from '@cindy/maker-core/at-resources';
import { listRegisteredProjectPaths } from '../localDb/ipc/recentWorkdirsCore.js';
import { readAtResourceRootGrants, resolveAtResourceRoot, withProjectRootLock } from '../projectDirectoryStore.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import path from 'node:path';

async function findGrant(projects: readonly string[], requested: string) {
  const grant = readAtResourceRootGrants(projects).find(({ root }) => path.relative(root.path, requested) === '');
  if (!grant) return [];
  const liveRoot: ProjectRootIdentity = await resolvePersistedProjectRoot(grant.root).catch(() => grant.root);
  return [{
    ...liveRoot,
    async prepareReply(check: () => void) {
      check();
      let projects: string[];
      try {
        await assertProjectRoot(liveRoot);
        projects = await listRegisteredProjectPaths();
      } catch {
        check();
        throwIpcError('PERMISSION_DENIED', 'Project registration is unavailable');
      }
      return () => {
        check();
        let stillGranted = false;
        try {
          stillGranted = readAtResourceRootGrants(projects).some(current => current.project === grant.project
            && current.attachmentScope === grant.attachmentScope && sameProjectRootIdentity(current.root, grant.root));
        } catch {
        }
        if (!stillGranted) throwIpcError('PERMISSION_DENIED', 'Project registration changed');
        try {
          assertProjectRootSync(liveRoot);
        } catch {
          throwIpcError('PERMISSION_DENIED', 'Project directory changed');
        }
      };
    },
  }];
}

export async function listAtResourceProjectRoots(requested: string, check: () => void, checkMigration = check) {
  const registered = await listRegisteredProjectPaths();
  check();
  const found = await findGrant(registered, requested);
  check();
  if (found.length) return found;
  const write = () => { check(); checkMigration(); };
  return withProjectRootLock(write, async () => {
    const current = await listRegisteredProjectPaths();
    check();
    await resolveAtResourceRoot(current, requested, write);
    check();
    const migrated = await findGrant(current, requested);
    check();
    return migrated;
  });
}
