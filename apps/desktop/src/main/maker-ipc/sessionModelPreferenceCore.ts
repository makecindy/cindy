import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import { parseSessionModelPreference, type SessionModelPreference } from '../../shared/sessionModelPreference.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export type PreferenceCaller = {
  owner: DataOwnerPushStamp;
  signal: AbortSignal;
  assertAccess?: () => void;
};
export type PreferenceWindowOperation =
  | { method: 'preference.prepareSessionModel'; owner: DataOwnerPushStamp; pref: SessionModelPreference }
  | { method: 'preference.applySessionModel'; owner: DataOwnerPushStamp; ticket: string };

export function createSessionPreferenceWriter(
  captureWrite: (caller: PreferenceCaller) => () => void,
  windowCall: (operation: PreferenceWindowOperation, signal: AbortSignal) => Promise<unknown>,
  publish: (pref: SessionModelPreference, owner: DataOwnerPushStamp) => void,
  assertOwner: (owner: DataOwnerPushStamp) => void,
) {
  let tail = Promise.resolve();
  return async (raw: unknown, caller: PreferenceCaller): Promise<void> => {
    const pref = parseSessionModelPreference(raw);
    if (!pref) throwIpcError('INVALID_PARAMS', 'Invalid session model preference');
    const database = getCurrentDbClientSnapshot();
    if (!database || database.userId !== caller.owner.dataOwnerId) throwIpcError('OWNER_CHANGED', 'Session account changed');
    const assertWrite = captureWrite(caller);
    const current = () => {
      caller.assertAccess?.();
      if (database !== getCurrentDbClientSnapshot())
        throwIpcError('OWNER_CHANGED', 'Session account changed');
    };
    const admit = () => {
      caller.signal.throwIfAborted();
      assertWrite();
      current();
    };
    admit();
    const run = tail.then(async () => {
      admit();
      const row = await database.client.queryOne('SELECT id FROM sessions WHERE id = ?', [pref.sessionId]);
      admit();
      if (!row) throwIpcError('NOT_FOUND', 'Session unavailable');
      const signal = AbortSignal.any([caller.signal, AbortSignal.timeout(8_000)]);
      const ticket = await windowCall({ method: 'preference.prepareSessionModel', owner: caller.owner, pref }, signal);
      if (typeof ticket !== 'string' || !ticket) throwIpcError('PRECONDITION_FAILED', 'Preference window unavailable');
      signal.throwIfAborted();
      admit();
      const saved = await windowCall({ method: 'preference.applySessionModel', owner: caller.owner, ticket }, signal);
      current();
      assertOwner(caller.owner);
      if (saved !== ticket) throwIpcError('PRECONDITION_FAILED', 'Preference was not saved');
      publish(pref, caller.owner);
    });
    tail = run.catch(() => {});
    return run;
  };
}
