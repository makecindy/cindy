import { realpathSync } from 'node:fs';
import { acquireImAccountBoundary, ImAccountScopeClosedError, isImAccountGenerationCurrent } from '../../../../desktop/src/main/im/accountBoundary.js';

export function holdImAccountBoundary(profile: string, owner: { dataOwnerId: string | null; ownerGeneration: number }, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!owner.dataOwnerId) throw new ImAccountScopeClosedError();
  const key = JSON.stringify([realpathSync.native(profile), owner.dataOwnerId, owner.ownerGeneration]);
  const { generation, release } = acquireImAccountBoundary(key);
  let released = false;
  signal?.addEventListener('abort', release, { once: true });
  return {
    assertCurrent() {
      signal?.throwIfAborted();
      if (released || !isImAccountGenerationCurrent(generation)) throw new ImAccountScopeClosedError();
    },
    release() {
      released = true;
      release();
      return isImAccountGenerationCurrent(generation) ? null : generation;
    },
  };
}
