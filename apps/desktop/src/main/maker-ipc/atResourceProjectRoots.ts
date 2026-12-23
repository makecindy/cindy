import { assertProjectRoot, assertProjectRootSync, type ProjectRootIdentity } from '@cindy/maker-core/at-resources';
import { listRegisteredProjectPaths } from '../localDb/ipc/recentWorkdirsCore.js';
import { readAtResourceRootGrants, refreshPersistedProjectRoots, resolveAtResourceRoot, withProjectRootLock } from '../projectDirectoryStore.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import path from 'node:path';

function sameRoot(left: ProjectRootIdentity, right: ProjectRootIdentity) {
  return left.path === right.path && left.canonical === right.canonical && left.ancestors.length === right.ancestors.length
    && left.ancestors.every((identity, index) => identity === right.ancestors[index]);
}

function findGrant(projects: readonly string[], requested: string) {
  const grant = readAtResourceRootGrants(projects).find(({ root }) => path.relative(root.path, requested) === '');
  if (!grant) return [];
  return [{
    ...grant.root,
    async prepareReply(check: () => void) {
      check();
      let projects: string[];
      try {
        await assertProjectRoot(grant.root);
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
            && current.attachmentScope === grant.attachmentScope && sameRoot(current.root, grant.root));
        } catch {
        }
        if (!stillGranted) throwIpcError('PERMISSION_DENIED', 'Project registration changed');
        try {
          assertProjectRootSync(grant.root);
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
  await refreshPersistedProjectRoots(registered, check);
  check();
  const found = findGrant(registered, requested);
  if (found.length) return found;
  const write = () => { check(); checkMigration(); };
  return withProjectRootLock(write, async () => {
    const current = await listRegisteredProjectPaths();
    check();
    await resolveAtResourceRoot(current, requested, write);
    check();
    return findGrant(current, requested);
  });
}
