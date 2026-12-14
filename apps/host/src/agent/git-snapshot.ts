import type { Maker } from '@cindy/maker-core';

import {
  createGitSnapshotCoordinator,
  type GitSnapshotCoordinatorHostDeps,
} from '../../../desktop/src/main/maker-host/gitSnapshotHostCore.js';

export function createHostGitSnapshot(
  maker: Pick<Maker, 'getSessionMeta'> & Partial<Pick<Maker, 'getSession'>>,
  deps: GitSnapshotCoordinatorHostDeps = {},
) {
  return createGitSnapshotCoordinator({
    getSessionMeta: id => maker.getSessionMeta(id),
    ...(typeof maker.getSession === 'function' ? { getSession: id => maker.getSession!(id) } : {}),
  }, deps);
}

export type HostGitSnapshot = ReturnType<typeof createHostGitSnapshot>;
