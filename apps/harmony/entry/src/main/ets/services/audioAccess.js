import access from '@ohos.abilityAccessCtrl';

const MICROPHONE_PERMISSION = 'ohos.permission.MICROPHONE';

export async function requestMicrophonePermission(context, shouldContinue = () => true) {
  const manager = access.createAtManager();
  const result = await manager.requestPermissionsFromUser(context, [MICROPHONE_PERMISSION]);
  if (result?.authResults?.[0] === 0) return 'granted';
  if (!shouldContinue()) return 'denied';
  if (result?.dialogShownResults?.[0] === false && typeof manager.requestPermissionOnSetting === 'function') {
    try {
      const updated = await manager.requestPermissionOnSetting(context, [MICROPHONE_PERMISSION]);
      if (Array.isArray(updated) && updated[0] === 0) return 'granted';
    } catch {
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
