import { createLifecycleDeletionHandlers, type AccountDeletionIpcDeps as LifecycleDeps } from './accountLifecycleMutationCore.js';
import { getDataOwnerLifetime, peekCommittedAppSession } from './appSessionState.js';

export type { AccountDeletionIpcHandlers } from './accountLifecycleMutationCore.js';
export type AccountDeletionIpcDeps = Omit<LifecycleDeps, 'scopeKey'>;

export function createAccountDeletionIpcHandlers(deps: AccountDeletionIpcDeps) {
  return createLifecycleDeletionHandlers({
    ...deps,
    scopeKey: () => {
      const session = peekCommittedAppSession();
      return JSON.stringify([session?.dataOwnerId, session?.generation, getDataOwnerLifetime()]);
    },
  });
}
