import Store from 'electron-store';

import type { MyIssuesSnapshot } from '../../shared/myIssues.js';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { createLogger } from '../logger.js';
import { MAX_SNAPSHOT_ITEMS, normalizeSnapshot } from './myIssuesQueryCore.js';

export { normalizeSnapshot, normalizeSnapshotItems } from './myIssuesQueryCore.js';

const log = createLogger('github-issue/my-issues-snapshot');

interface SnapshotShape {
  snapshot: MyIssuesSnapshot | null;
}

let storeInstance: Store<SnapshotShape> | null = null;
let storePath: string | null = null;

function getStore(): Store<SnapshotShape> {
  const currentPath = ownerScopedUserDataPath();
  if (!storeInstance || storePath !== currentPath) {
    storeInstance = new Store<SnapshotShape>({
      name: 'my-issues-snapshot',
      cwd: currentPath,
      defaults: { snapshot: null },
      clearInvalidConfig: true,
    });
    storePath = currentPath;
  }
  return storeInstance;
}

export function readMyIssuesSnapshot(): MyIssuesSnapshot | null {
  try {
    return normalizeSnapshot(getStore().get('snapshot', null));
  } catch (err) {
    log.warn('reading the my-issues snapshot failed; treating it as absent', {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export function writeMyIssuesSnapshot(snapshot: MyIssuesSnapshot): void {
  getStore().set('snapshot', {
    items: snapshot.items.slice(0, MAX_SNAPSHOT_ITEMS),
    githubEnhancement: snapshot.githubEnhancement,
    cachedAt: snapshot.cachedAt,
  });
}

export const __testing = { MAX_SNAPSHOT_ITEMS };
