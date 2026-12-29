import { PROVIDER_GROUP_RELOCATE_SOURCE_NOTES } from '../../agent/wave4/providerGroup/relocateSourceCore.js';
import type { HostProviderGroupOwner } from '../provider-group-owner.js';
import { registerHostOwnerLifecycle } from './owner-lifecycle.js';

export const HOST_PROVIDER_GROUP_OWNER_LIFECYCLE_NOTES = {
  unsettled: 'A relocation that never returned after it was given up does not fail the owner retirement. The switch is already aborted, its commit is refused by the fence and its task stays refused until it returns, so the owner change is safe to finish; the retirement logs it and resolves, so the account switch, logout, local-mode cutover and deletion paths that treat a retirement failure as fatal neither stop half way nor retry. Any other retirement failure is still thrown, and close still reports the unsettled relocation through the close error handler.',
} as const;

type Log = { warn(message: string, meta?: Record<string, unknown>): void };

function onlyUnsettled(error: unknown): boolean {
  if (error instanceof AggregateError) return error.errors.length > 0 && error.errors.every(onlyUnsettled);
  return error instanceof Error && error.message.includes(PROVIDER_GROUP_RELOCATE_SOURCE_NOTES.unsettled);
}

const owners = new WeakMap<object, HostProviderGroupOwner>();

export function registerHostProviderGroupOwner(host: object, owner: HostProviderGroupOwner, log?: Log): () => void {
  owners.set(host, owner);
  const retire = async () => {
    try { await owner.retireOwner(); }
    catch (error) {
      if (!onlyUnsettled(error)) throw error;
      log?.warn('provider group relocation still out at owner retirement', { code: 'PRECONDITION_FAILED' });
    }
  };
  const offLifecycle = registerHostOwnerLifecycle(host, { retire, close: () => owner.close() });
  return () => {
    offLifecycle();
    if (owners.get(host) === owner) owners.delete(host);
  };
}

export function wireProviderGroupFamily(host: object) {
  return {
    providerGroupCommand: () => owners.get(host)?.providerGroupCommand() ?? null,
    providerGroup: () => owners.get(host)?.providerGroup() ?? null,
  };
}
