export type VoiceInputRecoverySettingsTab = 'voice-input' | 'providers';

export type VoiceInputReadinessRecovery = {
  messageKey:
    | 'voiceInputOverlay.cindyServiceUnavailable'
    | 'settings.voiceInput.serviceSource.credentialError.codexMissing'
    | 'settings.voiceInput.serviceSource.credentialError.elevenlabsMissing'
    | 'settings.voiceInput.serviceSource.credentialError.gatewayMissing'
    | 'settings.voiceInput.serviceSource.credentialError.customAsrConfigMissing'
    | 'settings.voiceInput.serviceSource.credentialError.customAsrKeyMissing'
    | 'settings.voiceInput.serviceSource.credentialError.customAsrProviderUnavailable'
    | 'settings.voiceInput.serviceSource.credentialError.codexRealtimeUnsupported'
    | 'voiceInputOverlay.localModelUnavailable';
  settingsTab: VoiceInputRecoverySettingsTab;
};

type VoiceInputReadinessLike = {
  auth: 'api-key' | 'codex' | 'local';
  provider: string;
  failureReason?:
    | 'custom-asr-config-missing'
    | 'custom-asr-key-missing'
    | 'custom-asr-provider-unavailable'
    | 'codex-realtime-unsupported'
    | 'local-asr-model-unavailable';
};

export function resolveVoiceInputReadinessRecovery(
  readiness: VoiceInputReadinessLike,
  serviceMode: 'cindy' | 'byok',
): VoiceInputReadinessRecovery {
  if (readiness.failureReason === 'local-asr-model-unavailable') {
    return {
      messageKey: 'voiceInputOverlay.localModelUnavailable',
      settingsTab: 'voice-input',
    };
  }
  if (serviceMode === 'cindy') {
    return {
      messageKey: 'voiceInputOverlay.cindyServiceUnavailable',
      settingsTab: 'voice-input',
    };
  }
  if (readiness.failureReason === 'custom-asr-config-missing') {
    return {
      messageKey: 'settings.voiceInput.serviceSource.credentialError.customAsrConfigMissing',
      settingsTab: 'voice-input',
    };
  }
  if (readiness.failureReason === 'custom-asr-key-missing') {
    return {
      messageKey: 'settings.voiceInput.serviceSource.credentialError.customAsrKeyMissing',
      settingsTab: 'voice-input',
    };
  }
  if (readiness.failureReason === 'custom-asr-provider-unavailable') {
    return {
      messageKey: 'settings.voiceInput.serviceSource.credentialError.customAsrProviderUnavailable',
      settingsTab: 'voice-input',
    };
  }
  if (readiness.failureReason === 'codex-realtime-unsupported') {
    return {
      messageKey: 'settings.voiceInput.serviceSource.credentialError.codexRealtimeUnsupported',
      settingsTab: 'voice-input',
    };
  }
  if (readiness.auth === 'codex') {
    return {
      messageKey: 'settings.voiceInput.serviceSource.credentialError.codexMissing',
      settingsTab: 'providers',
    };
  }
  if (readiness.provider.startsWith('elevenlabs')) {
    return {
      messageKey: 'settings.voiceInput.serviceSource.credentialError.elevenlabsMissing',
      settingsTab: 'voice-input',
    };
  }
  return {
    messageKey: 'settings.voiceInput.serviceSource.credentialError.gatewayMissing',
    settingsTab: 'providers',
  };
}
