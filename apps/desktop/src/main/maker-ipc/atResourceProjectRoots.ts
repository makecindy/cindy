import { listRegisteredProjectPaths } from '../localDb/ipc/recentWorkdirsCore.js';
import { readAtResourceRootIdentities } from '../projectDirectoryStore.js';

export async function listAtResourceProjectRoots() {
  return readAtResourceRootIdentities(await listRegisteredProjectPaths());
}
