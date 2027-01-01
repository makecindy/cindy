import access from '@ohos.abilityAccessCtrl';

const MICROPHONE_PERMISSION = 'ohos.permission.MICROPHONE';
const SETTINGS_FAILURE_OPERATION = 'audioAccess.requestPermissionOnSetting';
const SETTINGS_FAILURE_THROTTLE_MS = 60000;
const SETTINGS_FAILURE_TRACKED_LIMIT = 16;
const CONTROLLED_ERROR_CODE = /^[A-Za-z0-9_.-]{1,40}$/;

const settingsFailureLoggedAt = new Map();

function controlledErrorCode(error) {
  const code = error && typeof error === 'object' ? error.code : undefined;
  if (typeof code === 'number' && Number.isFinite(code)) return String(Math.trunc(code));
  if (typeof code === 'string' && CONTROLLED_ERROR_CODE.test(code)) return code;
  return 'UNKNOWN';
}

function reportSettingsPermissionFailure(error) {
  const code = controlledErrorCode(error);
  const now = Date.now();
  const previous = settingsFailureLoggedAt.get(code);
  if (previous !== undefined && now >= previous && now - previous < SETTINGS_FAILURE_THROTTLE_MS) return;
  if (!settingsFailureLoggedAt.has(code) && settingsFailureLoggedAt.size >= SETTINGS_FAILURE_TRACKED_LIMIT) {
    settingsFailureLoggedAt.clear();
  }
  settingsFailureLoggedAt.set(code, now);
  if (typeof console?.warn === 'function') {
    console.warn(`[${SETTINGS_FAILURE_OPERATION}] code=${code}`);
  }
}

export async function requestMicrophonePermission(context, shouldContinue = () => true) {
  const manager = access.createAtManager();
  const result = await manager.requestPermissionsFromUser(context, [MICROPHONE_PERMISSION]);
  if (result?.authResults?.[0] === 0) return 'granted';
  if (!shouldContinue()) return 'denied';
  if (result?.dialogShownResults?.[0] === false && typeof manager.requestPermissionOnSetting === 'function') {
    try {
      const updated = await manager.requestPermissionOnSetting(context, [MICROPHONE_PERMISSION]);
      if (Array.isArray(updated) && updated[0] === 0) return 'granted';
    } catch (error) {
      reportSettingsPermissionFailure(error);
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
