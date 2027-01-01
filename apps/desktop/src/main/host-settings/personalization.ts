import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, peekCommittedAppSession } from '../appSessionState.js';
import { manageAppPreferences } from '../app-settings/preferences.js';
import type { OverrideSettingsCommitOptions, OverrideSettingsMutation } from '../maker-host/override-settings-file.js';
import type { PersonalizationSettings, SettingsOwnerStamp, HostSettingState } from '../../shared/hostSettings.js';
import { HostSettingsError } from './operations.js';
import { getInstanceConfig } from '../instance-runtime/config.js';
import { personalizationService } from './personalization-ipc.js';
import type { PersonalizationOwner } from './personalization-service.js';
import type { PersonalizationWire } from '../../shared/personalizationStore.js';
import { readDeviceAccessEpoch, withDeviceAccessFence } from '../device-link/deviceAccessFence.js';
import { getUserDataDir } from '../userDataPath.js';

export interface DelegatedPersonalization {
  inspect(owner: SettingsOwnerStamp): Promise<PersonalizationWire>;
  migrate(owner: SettingsOwnerStamp, legacy: string | null): Promise<PersonalizationWire>;
  save(owner: SettingsOwnerStamp, value: string, revision: string, authority: PersonalizationAuthority): Promise<PersonalizationWire>;
}
export interface RemotePersonalizationAuthority { controller: string; epoch: string }
export interface WebPersonalizationAuthority { expiresAtMs: number; assertCurrent(): void }
export type PersonalizationAuthority = RemotePersonalizationAuthority | WebPersonalizationAuthority;

let delegatedPersonalization: DelegatedPersonalization | null = null;
export function configureDelegatedPersonalization(value: DelegatedPersonalization | null): void {
  delegatedPersonalization = value;
}

export function isManagedCloudInstance(): boolean {
  return getInstanceConfig() !== null;
}

export function currentSettingsOwner(): SettingsOwnerStamp | null {
  const session = peekCommittedAppSession();
  if (!session || !session.dataOwnerId || isAppSessionBoundaryPending()) return null;
  return { dataOwnerId: session.dataOwnerId, ownerGeneration: session.generation };
}
export function settingsOwnerKey(stamp: SettingsOwnerStamp): string {
  return `${stamp.dataOwnerId ?? 'none'}:${stamp.ownerGeneration}`;
}
export function assertSettingsOwner(stamp: SettingsOwnerStamp): void {
  const current = currentSettingsOwner();
  if (!current || settingsOwnerKey(current) !== settingsOwnerKey(stamp)) throw new HostSettingsError('OWNER_CHANGED');
}

function state(userPrompt: string, revision: string): HostSettingState<PersonalizationSettings> & { status: 'ready' } {
  const customizedKeys = userPrompt ? ['userPrompt'] : [];
  return { status: 'ready', revision, value: { userPrompt },
    defaults: { userPrompt: '' }, customizedKeys, isCustomized: customizedKeys.length > 0 };
}

export async function readPersonalization(): Promise<HostSettingState<PersonalizationSettings>> {
  const stamp = currentSettingsOwner();
  if (!isManagedCloudInstance() || !stamp?.dataOwnerId) return { status: 'unavailable', revision: null };
  const owner: PersonalizationOwner = { dataOwnerId: stamp.dataOwnerId, ownerGeneration: stamp.ownerGeneration };
  const assertCurrent = () => assertSettingsOwner(stamp);
  try {
    if (delegatedPersonalization) {
      const snapshot = await delegatedPersonalization.inspect(stamp);
      assertCurrent();
      return state(snapshot.userPrompt, snapshot.revision);
    }
    const snapshot = personalizationService.inspect(owner, assertCurrent);
    if (snapshot.status !== 'ready') return { status: 'unreadable', revision: null };
    assertCurrent();
    return state(snapshot.value.userPrompt, snapshot.revision);
  }
  catch { return { status: 'unreadable', revision: null }; }
}

export interface PersonalizationSnapshot { userPrompt: string; revision: string }

export function currentPersonalizationRevision(): string | null {
  if (delegatedPersonalization) return null;
  try {
    const stamp = getActiveDataOwnerPushStamp();
    if (isAppSessionBoundaryPending()) return null;
    const state = personalizationService.inspect(stamp, () => {});
    return state.status === 'ready' ? state.revision : null;
  } catch {
    return null;
  }
}

export async function readStartupPersonalization(attempts = 3, pause = (ms: number) => new Promise<void>(done => setTimeout(done, ms))): Promise<PersonalizationSnapshot> {
  if (isAppSessionBoundaryPending()) throw new HostSettingsError('OWNER_CHANGED');
  const stamp = getActiveDataOwnerPushStamp();
  const check = () => {
    const current = getActiveDataOwnerPushStamp();
    if (isAppSessionBoundaryPending() || current.dataOwnerId !== stamp.dataOwnerId || current.ownerGeneration !== stamp.ownerGeneration)
      throw new HostSettingsError('OWNER_CHANGED');
  };
  for (let attempt = 1; ; attempt += 1) {
    try {
      check();
      const existing = delegatedPersonalization
        ? await delegatedPersonalization.inspect(stamp)
        : personalizationService.inspect(stamp, check);
      check();
      if ('status' in existing && existing.status !== 'ready') throw new Error('PERSONALIZATION_UNREADABLE');
      const initialized = 'status' in existing ? existing.value.initialized : existing.initialized;
      if (initialized) {
        return {
          userPrompt: 'status' in existing ? existing.value.userPrompt : existing.userPrompt,
          revision: existing.revision,
        };
      }
      let legacy: string | null = null;
      if (stamp.dataOwnerId) {
        try { legacy = (await manageAppPreferences('user-prompt')).userPrompt ?? null; }
        catch (error) {
          if (!(error instanceof Error) || error.message !== 'PREFERENCE_WINDOW_NOT_READY') throw error;
        }
      }
      check();
      const migrated = delegatedPersonalization
        ? await delegatedPersonalization.migrate(stamp, legacy)
        : await personalizationService.migrate(stamp, legacy, check);
      check();
      if ('status' in migrated && migrated.status !== 'ready') throw new Error('PERSONALIZATION_UNREADABLE');
      return {
        userPrompt: 'status' in migrated ? migrated.value.userPrompt : migrated.userPrompt,
        revision: migrated.revision,
      };
    } catch { check(); }
    if (attempt >= attempts) throw new HostSettingsError('UNREADABLE');
    await pause(1000);
    check();
  }
}

export async function windowUserPrompt(attempts = 3, pause = (ms: number) => new Promise<void>(done => setTimeout(done, ms))): Promise<string> {
  return (await readStartupPersonalization(attempts, pause)).userPrompt;
}

export async function commitPersonalization(mutation: OverrideSettingsMutation<PersonalizationSettings>, options: OverrideSettingsCommitOptions = {}, authority?: PersonalizationAuthority) {
  if (!isManagedCloudInstance()) throw new HostSettingsError('UNSUPPORTED_CAPABILITY');
  const owner = currentSettingsOwner();
  if (!owner) throw new HostSettingsError('OWNER_CHANGED');
  const assertCurrent = () => { assertSettingsOwner(owner); options.assertCurrent?.(); };
  const before = await readPersonalization();
  assertCurrent();
  if (before.status !== 'ready') throw new HostSettingsError('UNREADABLE');
  if (options.expectedRevision !== undefined && before.revision !== options.expectedRevision) throw new HostSettingsError('CONFLICT');
  const next = mutation.clear?.includes('userPrompt') ? '' : mutation.set?.userPrompt ?? before.value.userPrompt;
  if (typeof next !== 'string' || next.length > 8000) throw new HostSettingsError('INVALID_PARAMS');
  if (!owner.dataOwnerId) throw new HostSettingsError('OWNER_CHANGED');
  if (delegatedPersonalization) {
    if (!authority) throw new HostSettingsError('UNSUPPORTED_CAPABILITY');
    try {
      const saved = await delegatedPersonalization.save(owner, next, options.expectedRevision ?? before.revision, authority);
      assertCurrent();
      return state(saved.userPrompt, saved.revision);
    } catch (error) {
      if ((error as { code?: unknown })?.code === 'PRECONDITION_FAILED'
        && error instanceof Error && error.message.includes('Personalization changed; reload and retry'))
        throw new HostSettingsError('CONFLICT');
      if ((error as { code?: unknown })?.code === 'DEVICE_LINK_ACCESS_REVOKED')
        throw new Error('[ACCESS_REVOKED] remote control authorization changed');
      throw error;
    }
  }
  const commit = async () => {
    const check = () => {
      assertCurrent();
      if (authority && 'epoch' in authority && readDeviceAccessEpoch(getUserDataDir()) !== authority.epoch)
        throw new Error('[ACCESS_REVOKED] remote control authorization changed');
    };
    check();
    return personalizationService.save({ dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.ownerGeneration }, next,
      options.expectedRevision ?? before.revision, check);
  };
  const saved = authority && 'epoch' in authority ? await withDeviceAccessFence(getUserDataDir(), commit) : await commit();
  return state(saved.value.userPrompt, saved.revision);
}
