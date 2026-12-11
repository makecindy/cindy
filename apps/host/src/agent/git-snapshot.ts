import type { Maker } from '@cindy/maker-core';

import {
  createGitSnapshotCoordinator,
  type GitSnapshotCoordinatorHostDeps,
} from '../../../desktop/src/main/maker-host/gitSnapshotHostCore.js';

export function createHostGitSnapshot(maker: Pick<Maker, 'getSessionMeta'>, deps: GitSnapshotCoordinatorHostDeps = {}) {
  return createGitSnapshotCoordinator({
    getSessionMeta: id => maker.getSessionMeta(id),
  }, deps);
}

export type HostGitSnapshot = ReturnType<typeof createHostGitSnapshot>;
