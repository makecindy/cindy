import type { ProviderShareOwned } from '@cindy/device-link';
import { isIpcError } from '../../../../desktop/src/shared/ipc-errors.js';
import { providerShareRosterMemberStatus } from '../../../../desktop/src/shared/providerShare.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { ProviderShareRosterSnapshot }
  from '../../../../desktop/src/main/host-window-adapters/providerShareRosterSaveCore.js';

export interface ShareRosterOwner {
  running(): boolean;
  refresh(reason: string): Promise<void>;
  complete(): readonly ProviderShareOwned[] | null;
}

export interface ShareRosterSources {
  owner(): ShareRosterOwner | null;
  generation(): string | null;
  selfDeviceId(): string | null;
  notes(): Promise<Readonly<Record<string, string>>>;
  capture(): () => void;
}

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'The current member roster is unavailable');
}

export function createShareRoster(sources: ShareRosterSources) {
  return {
    async read(rawProviderId: unknown, assertCaller: () => void = () => {}): Promise<ProviderShareRosterSnapshot> {
      if (typeof rawProviderId !== 'string' || !rawProviderId.trim() || rawProviderId.length > 256) {
        throwIpcError('INVALID_PARAMS', 'Invalid roster export request');
      }
      const providerId = rawProviderId.trim();
      assertCaller();
      const check = sources.capture();
      const owner = sources.owner(), generation = sources.generation();
      if (!owner || !generation) unavailable();
      const current = () => {
        assertCaller();
        check();
        if (sources.owner() !== owner || sources.generation() !== generation || !owner.running()) unavailable();
      };
      const settle = async <T>(work: Promise<T>): Promise<T> => {
        try { return await work; } catch (error) { if (isIpcError(error)) throw error; unavailable(); }
      };
      current();
      await settle(owner.refresh('roster-export'));
      current();
      const notes = await settle(sources.notes());
      current();
      const shares = owner.complete();
      if (!shares) unavailable();
      const deviceId = sources.selfDeviceId();
      const mine = shares.filter(share => share.providerId === providerId && share.hostDeviceId === deviceId && share.members.length > 0);
      if (!deviceId || !mine.length) throwIpcError('PRECONDITION_FAILED', 'The local member roster is unavailable');
      return {
        providerId,
        generation,
        rows: mine.flatMap(share => share.members.map(member => ({
          shareId: share.shareId, memberId: member.memberId, displayName: member.displayName,
          note: Object.hasOwn(notes, member.memberId) ? notes[member.memberId] : '', status: providerShareRosterMemberStatus(member),
        }))),
        membership: JSON.stringify(mine.map(share => ({
          shareId: share.shareId, members: share.members.map(member => [member.memberId, member.joinedAt]),
        }))),
      };
    },
  };
}

export type ShareRoster = ReturnType<typeof createShareRoster>;
