import { findHostIpcEntry, matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { SettingsOwnerStamp } from '../../shared/hostSettings.js';
import type { PersonalizationWire } from '../../shared/personalizationStore.js';
import type { HostIpcProxy } from '../host-ipc-proxy.js';
import type { DelegatedPersonalization } from './personalization.js';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { deviceAccessProofPath } from '../device-link/deviceAccessFence.js';
import { getUserDataDir } from '../userDataPath.js';
import { createWebGrantLiveness, withWebPersonalizationFence } from './web-personalization-fence.js';

const webGrantRevocations = new Set<() => void>();
export function revokeWebPersonalizationGrants(): void {
  for (const revoke of webGrantRevocations) revoke();
}

export function createDelegatedPersonalization(
  proxy: Pick<HostIpcProxy, 'invoke'>,
  readOwner: () => { dataOwnerId: string | null; ownerGeneration: number },
  boundaryPending: () => boolean,
): DelegatedPersonalization {
  async function invoke(channel: 'personalization:get' | 'personalization:migrate' | 'personalization:device-save' | 'personalization:web-save' | 'personalization:profile-proof', owner: SettingsOwnerStamp, tail: unknown[]) {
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
      const profile = getUserDataDir();
      const file = deviceAccessProofPath(profile, nonce);
      fs.writeFileSync(file, proof, { flag: 'wx', mode: 0o600 });
      const web = 'expiresAtMs' in authority;
      let closeLiveness: (() => void) | undefined;
      let revoked = false;
      try { if (web) closeLiveness = createWebGrantLiveness(profile, nonce); }
      catch (error) { fs.unlinkSync(file); throw error; }
      const revoke = () => {
        if (revoked) return;
        withWebPersonalizationFence(profile, () => {
          try { fs.unlinkSync(file); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
          closeLiveness?.();
        });
        revoked = true;
        webGrantRevocations.delete(revoke);
      };
      if (web) webGrantRevocations.add(revoke);
      try {
        if (web) authority.assertCurrent();
        const result = await invoke('personalization:profile-proof', owner, [nonce]) as { proof?: unknown };
        if (result.proof !== proof) throw new Error('PERSONALIZATION_PROFILE_MISMATCH');
        if (web) {
          authority.assertCurrent();
          return await invoke('personalization:web-save', owner, [value, revision, authority.expiresAtMs, nonce]) as PersonalizationWire;
        }
        return await invoke('personalization:device-save', owner, [value, revision, authority.controller, authority.epoch, nonce]) as PersonalizationWire;
      } finally {
        if (web) {
          revoke();
          webGrantRevocations.delete(revoke);
        } else {
          try { fs.unlinkSync(file); } catch {}
        }
      }
    },
  };
}
