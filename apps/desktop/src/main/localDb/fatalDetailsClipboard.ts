import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import { rememberIssuedClipboardText } from '../textClipboard.js';
import { localDbFatalDetailsText } from '../../shared/localDbFatalDetails.js';

export function issueLocalDbFatalDetails(result: { ready: boolean; error?: { code?: string; message?: string } }): void {
  if (!result.ready) rememberIssuedClipboardText(localDbFatalDetailsText(result.error));
}

export function notifyRuntimeDbCorruption(stamp: DataOwnerPushStamp, notify: (stamp: DataOwnerPushStamp) => void): void {
  issueLocalDbFatalDetails({ ready: false, error: { code: 'DB_RUNTIME_CORRUPT' } });
  notify(stamp);
}
