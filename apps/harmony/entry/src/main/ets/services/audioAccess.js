import access from '@ohos.abilityAccessCtrl';

const MICROPHONE_PERMISSION = 'ohos.permission.MICROPHONE';
const REQUEST_FAILURE_OPERATION = 'audioAccess.requestPermissionsFromUser';
const SETTINGS_FAILURE_OPERATION = 'audioAccess.requestPermissionOnSetting';
const FAILURE_THROTTLE_MS = 60000;
const FAILURE_TRACKED_LIMIT = 16;
const CONTROLLED_ERROR_CODE = /^-?\d{1,12}$/;

const failureLoggedAt = new Map();

function controlledErrorCode(error) {
  const code = error && typeof error === 'object' ? error.code : undefined;
  if (typeof code === 'number' && Number.isInteger(code)) {
    const text = String(code);
    if (CONTROLLED_ERROR_CODE.test(text)) return text;
  }
  if (typeof code === 'string' && CONTROLLED_ERROR_CODE.test(code)) return code;
  return 'UNKNOWN';
}

function reportPermissionFailure(operation, error) {
  const code = controlledErrorCode(error);
  const key = `${operation}:${code}`;
  const now = Date.now();
  const previous = failureLoggedAt.get(key);
  if (previous !== undefined && now >= previous && now - previous < FAILURE_THROTTLE_MS) return;
  if (!failureLoggedAt.has(key) && failureLoggedAt.size >= FAILURE_TRACKED_LIMIT) {
    for (const [trackedKey, loggedAt] of failureLoggedAt) {
      if (now < loggedAt || now - loggedAt >= FAILURE_THROTTLE_MS) {
        failureLoggedAt.delete(trackedKey);
      }
    }
    if (failureLoggedAt.size >= FAILURE_TRACKED_LIMIT) {
      const oldestKey = failureLoggedAt.keys().next().value;
      if (oldestKey !== undefined) failureLoggedAt.delete(oldestKey);
    }
  }
  failureLoggedAt.delete(key);
  failureLoggedAt.set(key, now);
  if (typeof console?.warn === 'function') {
    console.warn(`[${operation}] code=${code}`);
  }
}

export async function requestMicrophonePermission(context, shouldContinue = () => true) {
  let manager;
  let result;
  try {
    manager = access.createAtManager();
    result = await manager.requestPermissionsFromUser(context, [MICROPHONE_PERMISSION]);
  } catch (error) {
    reportPermissionFailure(REQUEST_FAILURE_OPERATION, error);
    return 'denied';
  }
  if (result?.authResults?.[0] === 0) return 'granted';
  if (!shouldContinue()) return 'denied';
  if (
    result?.authResults?.[0] === -1 &&
    result?.dialogShownResults?.[0] === false &&
    typeof manager.requestPermissionOnSetting === 'function'
  ) {
    try {
      const updated = await manager.requestPermissionOnSetting(context, [MICROPHONE_PERMISSION]);
      if (Array.isArray(updated) && updated[0] === 0) return 'granted';
    } catch (error) {
      reportPermissionFailure(SETTINGS_FAILURE_OPERATION, error);
      return 'denied';
    }
  }
  return 'denied';
}

export function isAudioInterruption(audio, event) {
  const begin = audio?.InterruptType?.INTERRUPT_TYPE_BEGIN;
  if (begin === undefined || !event || event.eventType !== begin) return false;
  const hint = event.hintType;
  if (hint === undefined || hint === null) return true;
  const stopHint = audio.InterruptHint?.INTERRUPT_HINT_STOP;
  const pauseHint = audio.InterruptHint?.INTERRUPT_HINT_PAUSE;
  if (stopHint === undefined && pauseHint === undefined) return true;
  return hint === stopHint || hint === pauseHint;
}
