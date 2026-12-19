import { ownerScopedPath } from '../dataOwnerPath.js';
import path from 'node:path';
import { createPersonalizationStore } from './personalization-store.js';

export interface PersonalizationOwner {
  dataOwnerId: string | null;
  ownerGeneration: number;
}

export function createPersonalizationService(deps: {
  userDataDir: () => string;
  assertOwner: (owner: PersonalizationOwner) => void;
  changed: (owner: PersonalizationOwner, revision: string | null) => void;
}) {
  function capture(owner: PersonalizationOwner, assertCaller: () => void) {
    const stamp = { ...owner };
    const assertCurrent = () => { deps.assertOwner(stamp); assertCaller(); };
    assertCurrent();
    const file = stamp.dataOwnerId === null
      ? path.join(deps.userDataDir(), 'personalization-signed-out.json')
      : ownerScopedPath(deps.userDataDir(), stamp.dataOwnerId, 'personalization.json');
    const store = createPersonalizationStore(() => file, () => `${stamp.dataOwnerId}:${stamp.ownerGeneration}`);
    store.onChanged(() => {
      let revision: string | null = null;
      try {
        const state = store.inspect();
        revision = state.status === 'ready' ? state.revision : null;
      } catch {}
      try { deps.changed(stamp, revision); } catch {}
    });
    return { store, assertCurrent, stamp };
  }

  return {
    inspect(owner: PersonalizationOwner, assertCaller: () => void) {
      const { store, assertCurrent } = capture(owner, assertCaller);
      const result = store.inspect();
      assertCurrent();
      return result;
    },
    async migrate(owner: PersonalizationOwner, legacy: string | null, assertCaller: () => void) {
      const { store, assertCurrent } = capture(owner, assertCaller);
      const before = store.inspect();
      if (before.status !== 'ready') throw new Error('PERSONALIZATION_UNREADABLE');
      return store.migrate(legacy, { assertCurrent });
    },
    async save(owner: PersonalizationOwner, value: string, expectedRevision: string, assertCaller: () => void, publishFence?: <T>(publish: () => T) => T) {
      const { store, assertCurrent } = capture(owner, assertCaller);
      return store.save(value, { expectedRevision, assertCurrent, publishFence });
    },
  };
}
