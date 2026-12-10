import { findHostIpcEntry, matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { SettingsOwnerStamp } from '../../shared/hostSettings.js';
import type { PersonalizationWire } from '../../shared/personalizationStore.js';
import type { HostIpcProxy } from '../host-ipc-proxy.js';
import type { DelegatedPersonalization } from './personalization.js';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { deviceAccessProofPath } from '../device-link/deviceAccessFence.js';
import { getUserDataDir } from '../userDataPath.js';

export function createDelegatedPersonalization(
  proxy: Pick<HostIpcProxy, 'invoke'>,
  readOwner: () => { dataOwnerId: string | null; ownerGeneration: number },
  boundaryPending: () => boolean,
): DelegatedPersonalization {
  async function invoke(channel: 'personalization:get' | 'personalization:migrate' | 'personalization:device-save' | 'personalization:profile-proof', owner: SettingsOwnerStamp, tail: unknown[]) {
    const hostOwner = readOwner();
    const current = () => {
      if (boundaryPending() || !owner.dataOwnerId || hostOwner.dataOwnerId !== owner.dataOwnerId
        || !matchesHostIpcOwnerStamp(hostOwner, readOwner())) throw new Error('OWNER_CHANGED');
    };
    current();
    const entry = findHostIpcEntry(channel);
    if (!entry) throw new Error('PERSONALIZATION_UNAVAILABLE');
    const result = await proxy.invoke(entry, [hostOwner, ...tail]);
    current();
    return result;
  }
  return {
    inspect: async owner => await invoke('personalization:get', owner, []) as PersonalizationWire,
    migrate: async (owner, legacy) => await invoke('personalization:migrate', owner, [legacy]) as PersonalizationWire,
    async save(owner, value, revision, authority) {
      const nonce = randomBytes(16).toString('hex');
      const proof = randomBytes(32).toString('hex');
      const file = deviceAccessProofPath(getUserDataDir(), nonce);
      fs.writeFileSync(file, proof, { flag: 'wx', mode: 0o600 });
      try {
        const result = await invoke('personalization:profile-proof', owner, [nonce]) as { proof?: unknown };
        if (result.proof !== proof) throw new Error('PERSONALIZATION_PROFILE_MISMATCH');
        return await invoke('personalization:device-save', owner,
          [value, revision, authority.controller, authority.epoch, nonce]) as PersonalizationWire;
      } finally {
        try { fs.unlinkSync(file); } catch { /* preserve the request result */ }
      }
    },
  };
}
