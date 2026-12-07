import type { Maker } from '@cindy/maker-core';

import {
  createGitSnapshotCoordinator,
  type GitSnapshotCoordinatorHostDeps,
} from '../../../desktop/src/main/maker-host/gitSnapshotHostCore.js';

/**
 * The desktop Git snapshot coordinator (gitSnapshotHostCore.ts) for Host tasks:
 * same savepoint refs (refs/cindy/savepoints/<task id>), attempt journal,
 * deterministic after-edit labels, and settings.
 */
export function createHostGitSnapshot(maker: Pick<Maker, 'getSessionMeta'>, deps: GitSnapshotCoordinatorHostDeps = {}) {
  return createGitSnapshotCoordinator({
    getSessionMeta: id => maker.getSessionMeta(id),
  }, deps);
}

export type HostGitSnapshot = ReturnType<typeof createHostGitSnapshot>;
