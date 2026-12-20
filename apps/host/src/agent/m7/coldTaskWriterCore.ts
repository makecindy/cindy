import type Database from 'better-sqlite3';
import type { ColdPluginTask } from './coldPluginTaskCore.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { invalidateSessionGetFlight } from '../../../../desktop/src/main/localDb/ipc/sessionGetSingleFlight.js';
import { tx } from '../../../../desktop/src/main/localDb/worker/opHandlers/tx.js';
import { assertMemberFence, memberWriter } from '../../../../desktop/src/main/device-link/memberWriteFence.js';

function deny(): never {
  throw new Error('[PERMISSION_DENIED] Unstarted plugin task changed');
}

export function bindColdTaskWriter(proof: ColdPluginTask) {
  proof.assertCurrent();
  const snapshot = getCurrentDbClientSnapshot();
  if (!snapshot || proof.ended.aborted) deny();
  const { receipt, invalidate, retire } = proof;
  const { client } = snapshot;
  function database<T>(fn: (db: Database.Database) => T) {
    if (getCurrentDbClientSnapshot() !== snapshot || !client.withMemberDatabase) deny();
    return client.withMemberDatabase(fn);
  }
  const initial = database(proof.inspect);
  let expected = initial;
  let attempted = false;
  function match(db: Database.Database) {
    const state = proof.inspect(db);
    if (state.mode !== expected.mode || state.revision !== expected.revision) deny();
  }
  return {
    client, invalidate, retire,
    assertCurrent() {
      try { database(match); }
      catch { invalidate(); deny(); }
    },
    persist(mode: string, undo: boolean, guard: () => void) {
      if (proof.ended.aborted || (undo ? expected === initial || mode !== initial.mode : attempted)) deny();
      attempted = true;
      invalidateSessionGetFlight();
      try {
        expected = database(db => db.transaction(() => {
          guard();
          const fence = memberWriter.getStore();
          if (fence) assertMemberFence(db, fence);
          match(db);
          const result = tx(db, { name: 'bots.persistSessionPermission', args: { sessionId: receipt.id, mode } });
          if (!result || typeof result !== 'object' || !('updated' in result) || result.updated !== true) deny();
          const next = proof.inspect(db);
          if (next.identity !== initial.identity || next.mode !== mode) deny();
          return next;
        }).immediate());
        return { updated: true };
      } catch (error) {
        invalidate();
        throw error;
      } finally {
        invalidateSessionGetFlight();
      }
    },
  };
}

export type ColdTaskWriter = ReturnType<typeof bindColdTaskWriter>;
