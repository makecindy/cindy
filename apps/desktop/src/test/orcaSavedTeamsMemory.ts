import type { OrcaSavedTeamsMutation, OrcaSavedTeamsOwner } from '@cindy/maker-shared/orca-saved-teams';
import { createOrcaSavedTeamsService, emptyOrcaSavedTeamsSnapshot, type OrcaSavedTeamsRepository } from '../main/maker-ipc/orcaSavedTeamsCore';

export function createMemoryOrcaSavedTeamsRepository(): OrcaSavedTeamsRepository {
  let snapshot = emptyOrcaSavedTeamsSnapshot();
  let tail = Promise.resolve();
  return {
    read: async () => snapshot,
    transact(mutate) {
      const run = tail.then(() => {
        const change = mutate(snapshot);
        if (change.next) snapshot = structuredClone(change.next);
        return change.result;
      });
      tail = run.then(() => undefined, () => undefined);
      return run;
    },
  };
}

export function createMemoryOrcaSavedTeamsIpc(canImport = false) {
  const owners = new Map<string, OrcaSavedTeamsRepository>();
  const listeners = new Set<() => void>();
  const open = ({ scope }: OrcaSavedTeamsOwner) => {
    let repository = owners.get(scope);
    if (!repository) {
      repository = createMemoryOrcaSavedTeamsRepository();
      owners.set(scope, repository);
    }
    return createOrcaSavedTeamsService({ repository, current: () => true, canImport,
      onChange: () => listeners.forEach(listener => listener()) });
  };
  return {
    get: (owner: OrcaSavedTeamsOwner) => open(owner).get(),
    apply: (owner: OrcaSavedTeamsOwner, mutation: OrcaSavedTeamsMutation) => open(owner).apply(mutation),
    onChanged: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
