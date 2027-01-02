import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { RemoteVoiceCallMode, RemoteVoiceCallSettingsResult } from '@cindy/device-link';
import type { CindyRealtimeCurrency } from '@cindy/maker-shared';
import { useSpeechVoiceCatalog } from './voiceSettingsStore';
import {
  companionModeOverride,
  companionVoiceOverride,
  companionVoicePreview,
  companionVoiceView,
} from './companionVoiceSettingsView';
import { voiceChoicesWithCurrent } from './globalVoiceSettingsView';
import {
  isRemoteVoiceSettingsV2,
  type CompanionVoicePatch,
} from './mobileVoiceSettingsModel';
import { useVoicePickers, type VoicePicker } from './useVoicePickers';
import { useVoicePreviewContent } from './useVoicePreviewContent';

const FOLLOW_GLOBAL = '';
const FOLLOW_GLOBAL_MODE = 'follow-global';

export type CompanionVoicePickerId = 'mode' | 'voice' | 'model' | 'protocol';
export type CompanionVoicePickers = Partial<Record<CompanionVoicePickerId, VoicePicker>>;

export function useCompanionVoicePickers({
  currency,
  deviceId,
  deviceName,
  online,
  openId,
  save,
  settings,
}: {
  currency: CindyRealtimeCurrency;
  deviceId: string;
  deviceName: string;
  online: boolean;
  openId: CompanionVoicePickerId | null;
  save(patch: CompanionVoicePatch): void;
  settings: RemoteVoiceCallSettingsResult | null;
}): {
  fellBack: boolean;
  globalSummary: string | null;
  modelReady: boolean;
  overridden: boolean;
  pickers: CompanionVoicePickers;
} {
  const { t } = useTranslation();
  const legacy = settings !== null && !isRemoteVoiceSettingsV2(settings);
  const legacySettings = useMemo(
    () => legacy && settings ? { ...settings, globalRealtimeSelection: settings.selection } : null,
    [legacy, settings],
  );
  const { pickers: legacyPickers } = useVoicePickers({
    currency,
    deviceId,
    deviceName,
    online,
    openId: null,
    save: ({ realtimeSelection }) => save({ selection: realtimeSelection ?? null }),
    settings: legacySettings,
  });
  const view = useMemo(
    () => settings && !legacy ? companionVoiceView(settings) : null,
    [legacy, settings],
  );
  const voicePreview = useVoicePreviewContent({ deviceId, online, supported: settings?.voicePreview });
  const speaking = view?.mode === 'speech';
  const speech = view?.speech;
  const catalogRequest = speaking && speech?.selection && speech.protocol
    ? {
        providerId: speech.selection.providerId,
        agent: speech.selection.agent,
        modelId: speech.selection.modelId,
        protocol: speech.protocol,
      }
    : null;
  const named = [view?.voiceOverride, view?.globalVoice].every((voice) =>
    !voice || view?.voices.some((option) => option.id === voice));
  const catalog = useSpeechVoiceCatalog(
    deviceId,
    catalogRequest,
    online && (openId === 'voice' || !named),
  );

  if (!settings || !view) {
    const model = legacyPickers['realtime.model'];
    const protocol = legacyPickers['realtime.protocol'];
    const voice = legacyPickers['realtime.voice'];
    return {
      fellBack: false,
      globalSummary: null,
      modelReady: !legacy || settings.models.length > 0,
      overridden: false,
      pickers: {
        ...(model ? { model } : {}),
        ...(protocol ? { protocol } : {}),
        ...(voice ? { voice } : {}),
      },
    };
  }

  const followGlobal = t('message.voiceCall.settings.followGlobal');
  const modeName = (mode: RemoteVoiceCallMode) => t(mode === 'speech'
    ? 'message.voiceCall.settings.modeSpeech'
    : 'message.voiceCall.settings.modeRealtime');
  const modeLabel = t('settings.voice.modeLabel');
  const voiceLabel = t('settings.voice.voiceLabel');
  const pickers: CompanionVoicePickers = {};
  pickers.mode = {
    label: modeLabel,
    value: view.modeOverride ? modeName(view.modeOverride) : followGlobal,
    menu: true,
    content: {
      id: 'mode',
      title: modeLabel,
      selectedId: view.modeOverride ?? FOLLOW_GLOBAL_MODE,
      sections: [{
        key: 'mode',
        choices: [
          { id: FOLLOW_GLOBAL_MODE, title: followGlobal, detail: modeName(view.globalMode) },
          ...(settings.models.length > 0 ? [{
            id: 'realtime', title: modeName('realtime'), detail: t('settings.voice.modeRealtimeHint'),
          }] : []),
          { id: 'speech', title: modeName('speech'), detail: t('settings.voice.modeSpeechHint') },
        ],
      }],
      onSelect: (id) => save({
        override: companionModeOverride(settings, id === 'realtime' || id === 'speech' ? id : null),
      }),
    },
  };

  if (view.voiceAvailable) {
    const listed = speaking && catalog.voices?.length ? catalog.voices : view.voices;
    const choices = voiceChoicesWithCurrent(listed, view.voiceOverride ?? undefined);
    const globalVoice = voiceChoicesWithCurrent(listed, view.globalVoice || undefined)
      .find((choice) => choice.id === view.globalVoice)?.title;
    pickers.voice = {
      label: voiceLabel,
      value: choices.find((choice) => choice.id === view.voiceOverride)?.title ?? followGlobal,
      content: {
        id: 'voice',
        title: voiceLabel,
        sections: [
          { key: 'follow', choices: [{ id: FOLLOW_GLOBAL, title: followGlobal, detail: globalVoice }] },
          { key: 'voices', choices },
        ],
        selectedId: view.voiceOverride ?? FOLLOW_GLOBAL,
        loading: speaking && !catalog.settled && choices.length === 0,
        searchable: true,
        acceptsCustomId: view.customVoiceAllowed,
        ...voicePreview((id) => companionVoicePreview(view, id || null)),
        onSelect: (id) => {
          const override = companionVoiceOverride(settings, view, id || null);
          if (override !== undefined) save({ override });
        },
      },
    };
  }

  return {
    fellBack: view.fellBack,
    globalSummary: modeName(view.globalMode),
    modelReady: view.modelReady,
    overridden: view.overridden,
    pickers,
  };
}
