import { createHmac, randomBytes } from 'node:crypto';
import { isAppSessionBoundaryPending, peekCommittedAppSession } from '../appSessionState.js';
import type { OverrideSettingsCommitOptions, OverrideSettingsMutation } from '../maker-host/override-settings-file.js';
import { manageAppPreferences } from '../app-settings/preferences.js';
import type { PersonalizationSettings, SettingsOwnerStamp, HostSettingState } from '../../shared/hostSettings.js';
import { HostSettingsError } from './operations.js';
import { getInstanceConfig } from '../instance-runtime/config.js';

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

const revisionKey = randomBytes(32);
function state(userPrompt: string): HostSettingState<PersonalizationSettings> & { status: 'ready' } {
  const customizedKeys = userPrompt ? ['userPrompt'] : [];
  return { status: 'ready', revision: createHmac('sha256', revisionKey).update(userPrompt).digest('base64url'), value: { userPrompt },
    defaults: { userPrompt: '' }, customizedKeys, isCustomized: customizedKeys.length > 0 };
}

export async function readPersonalization(): Promise<HostSettingState<PersonalizationSettings>> {
  if (!isManagedCloudInstance() || !currentSettingsOwner()) return { status: 'unavailable', revision: null };
  try {
    const { userPrompt } = await manageAppPreferences('user-prompt');
    if (typeof userPrompt === 'string') return state(userPrompt);
    return { status: 'unreadable', revision: null };
  }
  catch { return { status: 'unreadable', revision: null }; }
}

export async function windowUserPrompt(attempts = 3, pause = (ms: number) => new Promise<void>(done => setTimeout(done, ms))): Promise<string> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const { userPrompt } = await manageAppPreferences('user-prompt');
      if (typeof userPrompt === 'string') return userPrompt;
    } catch { }
    if (attempt >= attempts) throw new HostSettingsError('UNREADABLE');
    await pause(1000);
  }
}

export async function commitPersonalization(mutation: OverrideSettingsMutation<PersonalizationSettings>, options: OverrideSettingsCommitOptions = {}) {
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
  let saved: string | undefined;
  assertCurrent();
  try { saved = (await manageAppPreferences('user-prompt', undefined, undefined, { userPrompt: next, expectedUserPrompt: before.value.userPrompt })).userPrompt; }
  catch (error) {
    if (error instanceof Error && error.message.startsWith('[CONFLICT]')) throw new HostSettingsError('CONFLICT');
    throw new HostSettingsError('SAVE_FAILED');
  }
  assertCurrent();
  if (saved !== next) throw new HostSettingsError('SAVE_FAILED');
  return state(saved);
}
