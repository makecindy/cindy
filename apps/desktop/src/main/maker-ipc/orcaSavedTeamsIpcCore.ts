import type {
  OrcaSavedTeamsApplyResult, OrcaSavedTeamsMutation, OrcaSavedTeamsOwner, OrcaSavedTeamsReadResult,
} from '@cindy/maker-shared/orca-saved-teams';
import { dataOwnerStorageKey } from '../dataOwnerPath.js';
import type { OrcaSavedTeamsService } from './orcaSavedTeamsCore.js';

export function createOrcaSavedTeamsIpc(options: {
  owner(): { dataOwnerId: string | null; ownerGeneration: number };
  service(): OrcaSavedTeamsService | undefined;
  allowImport: boolean;
}) {
  const ownerChanged = { ok: false, reason: 'owner-changed' } as const;
  const unavailable = { ok: false, reason: 'storage-unavailable' } as const;
  const matches = (owner: OrcaSavedTeamsOwner) => {
    const active = options.owner();
    return !!active.dataOwnerId && owner?.generation === active.ownerGeneration
      && owner.scope === dataOwnerStorageKey(active.dataOwnerId);
  };
  return {
    async get(owner: OrcaSavedTeamsOwner): Promise<OrcaSavedTeamsReadResult> {
      if (!matches(owner)) return ownerChanged;
      const result = await options.service()?.get() ?? unavailable;
      if (!matches(owner)) return ownerChanged;
      return result.ok ? { ...result, canImport: result.canImport && options.allowImport } : result;
    },
    async apply(owner: OrcaSavedTeamsOwner, operation: OrcaSavedTeamsMutation, assertWritable?: () => void): Promise<OrcaSavedTeamsApplyResult> {
      if (!matches(owner)) return ownerChanged;
      if (operation?.kind === 'import' && !options.allowImport) return { ok: false, reason: 'import-not-allowed' };
      const result = await options.service()?.apply(operation, assertWritable) ?? unavailable;
      return matches(owner) ? result : ownerChanged;
    },
  };
}
