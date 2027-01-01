import type { VoiceConversationApi } from '../../shared/voiceConversation';

export async function resetGlobalVoiceCallPreference(api: VoiceConversationApi) {
  await api.setGlobalMode!(null);
  if (api.setGlobalRealtimeTier) await api.setGlobalRealtimeTier(null);
  else await api.setGlobalRealtimePreference!(null);
  const updated = await api.setGlobalSpeechPreference!(null, null);
  return api.setGlobalOpeningGreeting ? api.setGlobalOpeningGreeting(null) : updated;
}
