import { TAB_LABEL_KEY } from '@/lib/tabLabels';
import { SPEAKER_GATE_STRICTNESS_VALUES } from '@cindy/voice-input-core';
import { VOICE_INPUT_EXTRA_LANGUAGES } from '../../../shared/voiceInputData';
import { defineSettings, type SettingsSearchContext, type SettingsSearchModule } from './settingsSearchTypes';

const isByokVisible = ({ mode, voiceInput }: SettingsSearchContext) =>
  Boolean(voiceInput && (mode === 'local' || voiceInput.serviceMode === 'byok'));
const isCustomAsrVisible = (context: SettingsSearchContext) =>
  isByokVisible(context) && context.voiceInput?.asrProvider === 'custom-realtime-asr';

export const voiceInputSettings = defineSettings({
  voiceInput: {
    id: 'voiceInput',
    tab: 'voice-input',
    targetId: 'settings-panel-voice-input',
    titleKey: TAB_LABEL_KEY['voice-input'],
    sectionKey: 'settings.sections.voiceInput',
  },
  conversationMode: {
    id: 'settings.voiceInput.conversation.mode.label',
    fallbackTargetId: 'settings-panel-voice-input',
    tab: 'voice-input',
    targetId: 'settings-search-voice-conversation-mode',
    titleKey: 'settings.voiceInput.conversation.mode.label',
    sectionKey: 'settings.tabs.voiceInput',
    descriptionKey: 'settings.voiceInput.conversation.mode.hint',
    options: [
      { value: 'realtime', labelKey: 'settings.voiceInput.conversation.mode.realtime' },
      { value: 'speech', labelKey: 'settings.voiceInput.conversation.mode.speech' },
    ],
  },
  conversationRealtimeModel: {
    id: 'settings.voiceInput.conversation.realtimeModel.label',
    fallbackTargetId: 'settings-panel-voice-input',
    tab: 'voice-input',
    targetId: 'settings-search-voice-conversation-realtime-model',
    titleKey: 'settings.voiceInput.conversation.realtimeModel.label',
    sectionKey: 'settings.tabs.voiceInput',
    descriptionKey: 'settings.voiceInput.conversation.realtimeModel.hint',
    keywordKeys: [
      'settings.voiceInput.conversation.realtimeModel.tierActiveHint',
      'settings.voiceInput.conversation.realtimeModel.tierActiveHintWithPrice',
      'settings.voiceInput.conversation.realtimeModel.tierOptionWithPrice',
      'settings.voiceInput.conversation.realtimeModel.byokGroup',
    ],
    options: [
      { value: 'tier:standard', labelKey: 'settings.voiceInput.conversation.realtimeModel.tiers.standard' },
      { value: 'tier:pro', labelKey: 'settings.voiceInput.conversation.realtimeModel.tiers.pro' },
      {
        value: 'custom',
        labelKey: 'settings.voiceInput.conversation.realtimeModel.tiers.custom',
        descriptionKey: 'settings.voiceInput.conversation.realtimeModel.tiers.customHint',
      },
    ],
  },
  conversationRealtimeCustomModel: {
    id: 'settings.voiceInput.conversation.realtimeModel.customModelLabel',
    fallbackTargetId: 'settings-search-voice-conversation-realtime-model',
    tab: 'voice-input',
    targetId: 'settings-search-voice-conversation-realtime-custom-model',
    titleKey: 'settings.voiceInput.conversation.realtimeModel.customModelLabel',
    sectionKey: 'settings.tabs.voiceInput',
    descriptionKey: 'settings.voiceInput.conversation.realtimeModel.customModelHint',
  },
  conversationSpeechModel: {
    id: 'settings.voiceInput.conversation.speechModel.label',
    fallbackTargetId: 'settings-panel-voice-input',
    tab: 'voice-input',
    targetId: 'settings-search-voice-conversation-speech-model',
    titleKey: 'settings.voiceInput.conversation.speechModel.label',
    sectionKey: 'settings.tabs.voiceInput',
    descriptionKey: 'settings.voiceInput.conversation.speechModel.hint',
  },
  conversationVoice: {
    id: 'settings.voiceInput.conversation.voice.label',
    fallbackTargetId: 'settings-panel-voice-input',
    tab: 'voice-input',
    targetId: 'settings-search-voice-conversation-voice',
    titleKey: 'settings.voiceInput.conversation.voice.label',
    sectionKey: 'settings.tabs.voiceInput',
    descriptionKey: 'settings.voiceInput.conversation.voice.hint',
  },
  conversationSentencePlayback: {
    id: 'settings.voiceInput.conversation.sentencePlayback.label',
    fallbackTargetId: 'settings-panel-voice-input',
    tab: 'voice-input',
    targetId: 'settings-search-voice-conversation-sentence-playback',
    titleKey: 'bots.voiceMode.sentencePlayback',
    sectionKey: 'settings.tabs.voiceInput',
    descriptionKey: 'bots.voiceMode.sentencePlaybackHint',
  },
  conversationOpeningGreeting: {
    id: 'settings.voiceInput.conversation.openingGreeting.label',
    fallbackTargetId: 'settings-panel-voice-input',
    tab: 'voice-input',
    targetId: 'settings-search-voice-conversation-opening-greeting',
    titleKey: 'settings.voiceInput.conversation.openingGreeting.label',
    sectionKey: 'settings.tabs.voiceInput',
    descriptionKey: 'settings.voiceInput.conversation.openingGreeting.hint',
  },
  conversationByok: {
    id: 'settings.voiceInput.conversation.byok.label',
    fallbackTargetId: 'settings-panel-voice-input',
    tab: 'voice-input',
    targetId: 'settings-search-voice-conversation-byok',
    titleKey: 'settings.voiceInput.conversation.byok.label',
    sectionKey: 'settings.tabs.voiceInput',
    descriptionKey: 'bots.voiceMode.realtime.byokHint',
  },
  languageLabel: {
    id: 'settings.voiceInput.language.label',
    fallbackTargetId: 'settings-panel-voice-input',
    tab: 'voice-input',
    targetId: 'settings-search-settings-voiceInput-language-label',
    titleKey: 'settings.voiceInput.language.label',
    sectionKey: 'settings.tabs.voiceInput',
    descriptionKey: 'settings.voiceInput.language.hint',
    options: (
      ['auto', 'zh-CN', 'zh-TW', 'en', 'ja', 'ko', ...VOICE_INPUT_EXTRA_LANGUAGES] as const
    ).map((value) => ({
      value,
      labelKey:
        value === 'auto' || (VOICE_INPUT_EXTRA_LANGUAGES as readonly string[]).includes(value)
          ? `settings.voiceInput.language.options.${value}`
          : `settings.language.options.${value}`,
      descriptionKey: `settings.voiceInput.language.optionDescriptions.${value}`,
    })),
  },
  microphoneLabel: {
    id: 'settings.voiceInput.microphone.label',
    fallbackTargetId: 'settings-panel-voice-input',
    tab: 'voice-input',
    targetId: 'settings-search-settings-voiceInput-microphone-label',
    titleKey: 'settings.voiceInput.microphone.label',
    sectionKey: 'settings.tabs.voiceInput',
    descriptionKey: 'settings.voiceInput.microphone.hint',
  },
  refinementEnabledLabel: {
    id: 'settings.voiceInput.refinement.enabled.label',
    fallbackTargetId: 'settings-panel-voice-input',
    tab: 'voice-input',
    targetId: 'settings-search-settings-voiceInput-refinement-enabled-label',
    titleKey: 'settings.voiceInput.refinement.enabled.label',
    sectionKey: 'settings.tabs.voiceInput',
    descriptionKey: 'settings.voiceInput.refinement.enabled.hint',
  },
  refinementInstructionsLabel: {
    isVisible: ({ voiceRefinementEnabled }) => voiceRefinementEnabled === true,
    id: 'settings.voiceInput.refinement.instructions.label',
    fallbackTargetId: 'settings-search-settings-voiceInput-refinement-enabled-label',
    tab: 'voice-input',
    targetId: 'settings-search-settings-voiceInput-refinement-instructions-label',
    titleKey: 'settings.voiceInput.refinement.instructions.label',
    sectionKey: 'settings.tabs.voiceInput',
    descriptionKey: 'settings.voiceInput.refinement.instructions.hint',
  },
  refinementDictionaryLabel: {
    id: 'settings.voiceInput.refinement.dictionary.label',
    fallbackTargetId: 'settings-panel-voice-input',
    tab: 'voice-input',
    targetId: 'settings-search-settings-voiceInput-refinement-dictionary-label',
    titleKey: 'settings.voiceInput.refinement.dictionary.label',
    sectionKey: 'settings.tabs.voiceInput',
    descriptionKey: 'settings.voiceInput.refinement.dictionary.hint',
    keywordKeys: [
      'settings.voiceInput.refinement.dictionary.candidates.hint',
    ],
  },
  muteSystemAudioLabel: {
    id: 'settings.voiceInput.muteSystemAudio.label',
    fallbackTargetId: 'settings-panel-voice-input',
    tab: 'voice-input',
    targetId: 'settings-search-settings-voiceInput-muteSystemAudio-label',
    titleKey: 'settings.voiceInput.muteSystemAudio.label',
    sectionKey: 'settings.tabs.voiceInput',
    descriptionKey: 'settings.voiceInput.muteSystemAudio.hint',
    isVisible: ({ platform }) => platform === 'darwin' || platform === 'win32' || platform === 'linux',
  },
  interactionSoundLabel: {
    id: 'settings.voiceInput.interactionSound.label',
    fallbackTargetId: 'settings-panel-voice-input',
    tab: 'voice-input',
    targetId: 'settings-search-settings-voiceInput-interactionSound-label',
    titleKey: 'settings.voiceInput.interactionSound.label',
    sectionKey: 'settings.tabs.voiceInput',
    descriptionKey: 'settings.voiceInput.interactionSound.hint',
  },
  historyLabel: {
    id: 'settings.voiceInput.history.label',
    fallbackTargetId: 'settings-panel-voice-input',
    tab: 'voice-input',
    targetId: 'settings-search-settings-voiceInput-history-label',
    titleKey: 'settings.voiceInput.history.label',
    sectionKey: 'settings.tabs.voiceInput',
    keywordKeys: [
      'settings.voiceInput.history.searchAriaLabel',
      'settings.voiceInput.history.rawLabel',
      'settings.voiceInput.history.refinedLabel',
    ],
  },
  sectionsUsageData: {
    id: 'settings.voiceInput.sections.usageData',
    fallbackTargetId: 'settings-panel-voice-input',
    tab: 'voice-input',
    targetId: 'settings-search-voice-usage-data',
    titleKey: 'settings.voiceInput.sections.usageData',
    sectionKey: 'settings.tabs.voiceInput',
  },
  fastActivationLabel: {
    id: 'settings.voiceInput.fastActivation.label',
    fallbackTargetId: 'settings-panel-voice-input',
    tab: 'voice-input',
    targetId: 'settings-search-settings-voiceInput-fastActivation-label',
    titleKey: 'settings.voiceInput.fastActivation.label',
    sectionKey: 'settings.tabs.voiceInput',
    descriptionKey: 'settings.voiceInput.fastActivation.hint',
  },
  offlineAsrLabel: {
    id: 'settings.voiceInput.offlineAsr.label',
    fallbackTargetId: 'settings-panel-voice-input',
    tab: 'voice-input',
    targetId: 'settings-search-settings-voiceInput-offlineAsr-label',
    titleKey: 'settings.voiceInput.offlineAsr.label',
    sectionKey: 'settings.tabs.voiceInput',
    descriptionKey: 'settings.voiceInput.offlineAsr.hint',
    keywordKeys: [
      'settings.voiceInput.offlineAsr.ariaLabel',
      'settings.voiceInput.offlineAsr.alwaysLocal.label',
      'settings.voiceInput.offlineAsr.alwaysLocal.hint',
      'settings.voiceInput.offlineAsr.alwaysLocal.ariaLabel',
    ],
  },
  wakeWordLabel: {
    id: 'settings.voiceInput.wakeWord.label',
    fallbackTargetId: 'settings-panel-voice-input',
    tab: 'voice-input',
    targetId: 'settings-search-settings-voiceInput-wakeWord-label',
    titleKey: 'settings.voiceInput.wakeWord.label',
    sectionKey: 'settings.tabs.voiceInput',
    descriptionKey: 'settings.voiceInput.wakeWord.hint',
    keywordKeys: [
      'settings.voiceInput.wakeWord.ariaLabel',
      'settings.voiceInput.wakeWord.sensitivity.label',
      'settings.voiceInput.wakeWord.sensitivity.hint',
      'settings.voiceInput.wakeWord.continuous.label',
      'settings.voiceInput.wakeWord.continuous.hint',
      'settings.voiceInput.wakeWord.continuous.ariaLabel',
      'settings.voiceInput.wakeWord.status.label',
      'settings.voiceInput.wakeWord.status.hint',
      'settings.voiceInput.wakeWord.phrases.label',
      'settings.voiceInput.wakeWord.phrases.hint',
    ],
  },
  wakeWordSensitivity: {
    id: 'settings.voiceInput.wakeWord.sensitivity.label',
    fallbackTargetId: 'settings-search-settings-voiceInput-wakeWord-label',
    tab: 'voice-input',
    targetId: 'settings-search-settings-voiceInput-wakeWord-sensitivity',
    titleKey: 'settings.voiceInput.wakeWord.sensitivity.label',
    sectionKey: 'settings.tabs.voiceInput',
    descriptionKey: 'settings.voiceInput.wakeWord.sensitivity.hint',
    options: [
      { value: 'low', labelKey: 'settings.voiceInput.wakeWord.sensitivity.low' },
      { value: 'balanced', labelKey: 'settings.voiceInput.wakeWord.sensitivity.balanced' },
      { value: 'high', labelKey: 'settings.voiceInput.wakeWord.sensitivity.high' },
    ],
  },
  wakeWordContinuousMode: {
    id: 'settings.voiceInput.wakeWord.continuous.label',
    fallbackTargetId: 'settings-search-settings-voiceInput-wakeWord-label',
    tab: 'voice-input',
    targetId: 'settings-search-settings-voiceInput-wakeWord-continuous',
    titleKey: 'settings.voiceInput.wakeWord.continuous.label',
    sectionKey: 'settings.tabs.voiceInput',
    descriptionKey: 'settings.voiceInput.wakeWord.continuous.hint',
  },
  speakerFilterLabel: {
    id: 'settings.voiceInput.speakerFilter.label',
    fallbackTargetId: 'settings-panel-voice-input',
    tab: 'voice-input',
    targetId: 'settings-search-settings-voiceInput-speakerFilter-label',
    titleKey: 'settings.voiceInput.speakerFilter.label',
    sectionKey: 'settings.tabs.voiceInput',
    descriptionKey: 'settings.voiceInput.speakerFilter.hint',
    descriptionKeyForContext: ({ speakerFilter }) => speakerFilter?.supported === false
      ? 'settings.voiceInput.speakerFilter.unsupported' : undefined,
    options: [
      {
        value: 'strictness',
        labelKey: 'settings.voiceInput.speakerFilter.strictness.label',
        descriptionKey: 'settings.voiceInput.speakerFilter.strictness.hint',
      },
      ...SPEAKER_GATE_STRICTNESS_VALUES.map((value) => ({
        value, labelKey: `settings.voiceInput.speakerFilter.strictness.options.${value}`,
      })),
    ].map((option) => ({
      ...option,
      isVisible: ({ speakerFilter }: SettingsSearchContext) => speakerFilter?.supported === true && speakerFilter.enrolled,
    })),
  },
  shortcutLabel: {
    id: 'settings.voiceInput.shortcut.label',
    fallbackTargetId: 'settings-panel-voice-input',
    tab: 'voice-input',
    targetId: 'settings-search-settings-voiceInput-shortcut-label',
    titleKey: 'settings.voiceInput.shortcut.label',
    sectionKey: 'settings.tabs.voiceInput',
    descriptionKey: 'settings.voiceInput.shortcut.hint',
    keywordKeys: [
      'settings.voiceInput.shortcut.waylandPortalHyprlandHint',
    ],
    descriptionKeyForContext: ({ platform, voiceGlobalShortcutSupported, waylandGlobalShortcuts }) => {
      const supported = voiceGlobalShortcutSupported ?? (platform !== 'linux');
      if (supported) return undefined;
      if (waylandGlobalShortcuts?.isWayland) {
        if (waylandGlobalShortcuts.portalAvailable) {
          return waylandGlobalShortcuts.isHyprland
            ? 'settings.voiceInput.shortcut.waylandPortalHyprlandAvailable'
            : 'settings.voiceInput.shortcut.waylandPortalAvailable';
        }
        if (waylandGlobalShortcuts.unavailableReason === 'app-id-required') {
          return 'settings.voiceInput.shortcut.waylandPortalAppIdRequired';
        }
        if (waylandGlobalShortcuts.unavailableReason === 'helper-dependency-missing') {
          return 'settings.voiceInput.shortcut.waylandPortalHelperDependencyMissing';
        }
        return 'settings.voiceInput.shortcut.waylandPortalUnavailable';
      }
      return 'settings.voiceInput.shortcut.linuxUnsupported';
    },
  },
  serviceSource: {
    id: 'voiceInput.serviceSource',
    tab: 'voice-input',
    targetId: 'settings-voice-serviceSource',
    fallbackTargetId: 'settings-panel-voice-input',
    titleKey: 'settings.voiceInput.serviceSource.label',
    descriptionKey: 'settings.voiceInput.serviceSource.hint',
    descriptionKeyForContext: ({ mode }) => mode === 'local'
      ? 'settings.voiceInput.serviceSource.localHint' : undefined,
    keywordKeys: [
      'settings.voiceInput.serviceSource.activeDefaultHint',
      'settings.voiceInput.serviceSource.optionDescriptions.cindyWithModel',
    ],
    sectionKey: 'settings.tabs.voiceInput',
    options: [
      {
        value: 'cindy',
        labelKey: 'settings.voiceInput.serviceSource.options.cindy',
        descriptionKey: 'settings.voiceInput.serviceSource.optionDescriptions.cindy',
        isVisible: ({ mode }) => mode !== 'local',
      },
      {
        value: 'byok',
        labelKey: 'settings.voiceInput.serviceSource.options.byok',
        descriptionKey: 'settings.voiceInput.serviceSource.optionDescriptions.byok',
      },
    ],
  },
  asr: {
    isVisible: isByokVisible,
    id: 'voiceInput.asr',
    tab: 'voice-input',
    targetId: 'settings-voice-asr',
    fallbackTargetId: 'settings-panel-voice-input',
    titleKey: 'settings.voiceInput.serviceSource.asr.label',
    descriptionKey: 'settings.voiceInput.serviceSource.asr.hint',
    keywordKeys: [
      'settings.voiceInput.serviceSource.asr.byokGroup',
      'settings.voiceInput.serviceSource.asr.cindyModel',
      'settings.voiceInput.serviceSource.asr.cindyModelWithPrice',
    ],
    sectionKey: 'settings.tabs.voiceInput',
  },
  customAsrProtocol: {
    isVisible: isCustomAsrVisible,
    id: 'voiceInput.customAsrProtocol',
    tab: 'voice-input',
    targetId: 'settings-voice-customAsrProtocol',
    fallbackTargetId: 'settings-panel-voice-input',
    titleKey: 'settings.voiceInput.serviceSource.customAsr.protocol.label',
    descriptionKey: 'settings.voiceInput.serviceSource.customAsr.protocol.hint',
    keywordKeys: [
      'settings.voiceInput.serviceSource.customAsr.providerSource.label',
      'settings.voiceInput.serviceSource.customAsr.providerSource.hint',
      'settings.voiceInput.serviceSource.customAsr.providerSource.ariaLabel',
      'settings.voiceInput.serviceSource.customAsr.providerSource.standalone',
      'settings.voiceInput.serviceSource.customAsr.providerSource.standaloneHint',
    ],
    sectionKey: 'settings.tabs.voiceInput',
    options: [
      {
        value: 'openai-realtime',
        labelKey: 'settings.voiceInput.serviceSource.customAsr.protocol.openai',
      },
      {
        value: 'qwen-realtime',
        labelKey: 'settings.voiceInput.serviceSource.customAsr.protocol.qwen',
      },
      {
        value: 'openai-http-batch',
        labelKey: 'settings.voiceInput.serviceSource.customAsr.protocol.openaiHttpBatch',
      },
    ],
  },
  customAsrWebsocketUrl: {
    isVisible: isCustomAsrVisible,
    id: 'voiceInput.customAsrWebsocketUrl',
    tab: 'voice-input',
    targetId: 'settings-voice-customAsrWebsocketUrl',
    fallbackTargetId: 'settings-panel-voice-input',
    titleKey: 'settings.voiceInput.serviceSource.customAsr.websocketUrl.label',
    descriptionKey: 'settings.voiceInput.serviceSource.customAsr.websocketUrl.hint',
    sectionKey: 'settings.tabs.voiceInput',
  },
  customAsrModel: {
    isVisible: isCustomAsrVisible,
    id: 'voiceInput.customAsrModel',
    tab: 'voice-input',
    targetId: 'settings-voice-customAsrModel',
    fallbackTargetId: 'settings-panel-voice-input',
    titleKey: 'settings.voiceInput.serviceSource.customAsr.model.label',
    descriptionKey: 'settings.voiceInput.serviceSource.customAsr.model.hint',
    sectionKey: 'settings.tabs.voiceInput',
  },
  customAsrApiKey: {
    isVisible: isCustomAsrVisible,
    id: 'voiceInput.customAsrApiKey',
    tab: 'voice-input',
    targetId: 'settings-voice-customAsrApiKey',
    fallbackTargetId: 'settings-panel-voice-input',
    titleKey: 'settings.voiceInput.serviceSource.customAsr.apiKey.label',
    descriptionKey: 'settings.voiceInput.serviceSource.customAsr.apiKey.hint',
    sectionKey: 'settings.tabs.voiceInput',
  },
});

export default {
  id: 'voice-input',
  order: 6,
  entries: Object.values(voiceInputSettings),
} satisfies SettingsSearchModule;
