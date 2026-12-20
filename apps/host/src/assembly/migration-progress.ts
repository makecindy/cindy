import type { IncomingMessage, ServerResponse } from 'node:http';
import { HOST_MIGRATION_PROGRESS as route } from '@cindy/maker-shared/host-channel-contract';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { captureDbMigrationStartupReader, subscribeDbMigrationStartupProgress } from '../../../desktop/src/main/localDb/dbMigrationStartupState.js';
import { createStartupProgressChannel, createWorkspaceStartupProgress } from '../agent/wave4/workspaceStartupProgressCore.js';

interface Scope { owner: string; realm: string | null; generation: number; ownerRoot?: string; userDataDir?: string }

export function createMigrationProgress() {
  const migration = createStartupProgressChannel({
    route,
    subscribe: listener => subscribeDbMigrationStartupProgress(() => listener()),
    captureReader: () => captureDbMigrationStartupReader(),
  });
  const workspace = createWorkspaceStartupProgress();
  function finish(notify = true) {
    migration.finish(notify);
    workspace.finish(notify);
  }
  return {
    finish,
    async open<T>(scope: Scope, current: () => boolean, openDb: () => Promise<T>) {
      const workspaceScope = {
        ...scope,
        ownerRoot: scope.ownerRoot ?? (scope.userDataDir ? ownerScopedPath(scope.userDataDir, scope.owner) : undefined),
      };
      const runWorkspace = () => workspace.open(workspaceScope, current, openDb);
      if (scope.realm === null) {
        migration.finish();
        return runWorkspace();
      }
      return migration.open({ owner: scope.owner, realm: scope.realm, generation: scope.generation }, current, runWorkspace);
    },
    get bindingCount() { return migration.bindingCount; },
    get workspaceBindingCount() { return workspace.bindingCount; },
    async serve(req: IncomingMessage, res: ServerResponse, path: string, startupSettled: () => boolean) {
      if (workspace.matches(path, req.headers)) {
        return workspace.serve(req, res, path, startupSettled);
      }
      return migration.serve(req, res, path, startupSettled);
    },
  };
}
