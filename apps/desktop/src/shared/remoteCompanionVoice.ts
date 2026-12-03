/** Capability of the teammate resource on its home computer. */
export const REMOTE_VOICE_ACTION = 'companion-realtime-v1';

export type RemoteVoiceEvent =
  | { kind: 'begin' | 'interrupt'; id: string }
  | { kind: 'turn'; id: string; role: 'assistant' | 'user'; text: string; complete: boolean };

export function remoteVoicePreferenceKey(deviceId: string, botId: string) {
  return 'remote-voice:' + encodeURIComponent(deviceId) + '/' + encodeURIComponent(botId);
}

export function voiceCallPageKey(sessionId: string, deviceId?: string) {
  return deviceId ? remoteVoicePreferenceKey(deviceId, sessionId) : sessionId;
}

export function isRemoteVoicePreferenceKey(key: string) {
  const match = /^remote-voice:([^/]+)\/([^/]+)$/.exec(key);
  if (!match || key.length > 1024) return false;
  try {
    const device = decodeURIComponent(match[1]);
    const bot = decodeURIComponent(match[2]);
    return device.length <= 128 && bot.length <= 256 && remoteVoicePreferenceKey(device, bot) === key;
  } catch {
    return false;
  }
}
