import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type {
  RemoteVoiceCallModelOption,
  RemoteVoiceCallProtocol,
  RemoteVoiceCallSettingsResult,
  RemoteVoiceCallSpeechModelOption,
  RemoteVoiceCallSpeechProtocol,
  RemoteVoiceCallSpeechSelection,
} from '@cindy/device-link';
import {
  resolveCindyRealtimePerMinuteRange,
  type CindyRealtimeCurrency,
} from '@cindy/maker-shared';
import { useSpeechVoiceCatalog } from './voiceSettingsStore';
import {
  realtimeModelPatch,
  realtimeProtocolPatch,
  realtimeVoicePatch,
  realtimeVoiceView,
  speechVoiceView,
  voiceChoicesWithCurrent,
  voiceConversationMode,
} from './globalVoiceSettingsView';
import {
  buildSpeechSelectionForModel,
  COMPATIBLE_REMOTE_REALTIME_PROTOCOLS,
  COMPATIBLE_REMOTE_SPEECH_PROTOCOLS,
  findRemoteSpeechModel,
  findRemoteVoiceModel,
  isCindyGatewayAlias,
  remoteSpeechModelKey,
  remoteVoiceModelKey,
  type RemoteVoiceSettingsPatch,
  type VoiceChoice,
} from './mobileVoiceSettingsModel';
import type { VoiceChoiceSection } from './voiceChoiceList';
import type { VoiceChoiceSheetContent } from './VoiceChoiceSheet';
import { useVoicePreviewContent } from './useVoicePreviewContent';

export const REALTIME_PICKERS = [
  'realtime.model', 'realtime.protocol', 'realtime.voice', 'realtime.speed',
] as const;
export const SPEECH_PICKERS = [
  'speech.model', 'speech.protocol', 'speech.voice', 'speech.speed',
] as const;

export type VoicePickerId =
  | 'host'
  | 'mode'
  | (typeof REALTIME_PICKERS)[number]
  | (typeof SPEECH_PICKERS)[number];

export interface VoicePicker {
  label: string;
  value: string;
  menu?: boolean;
  content: VoiceChoiceSheetContent;
}

export type VoicePickers = Partial<Record<VoicePickerId, VoicePicker>>;

const FOLLOW_DEFAULT = 'default';
const REALTIME_PROTOCOL_LABELS: Partial<Record<RemoteVoiceCallProtocol, string>> = {
  'openai-realtime': 'OpenAI Realtime',
  'qwen-audio-realtime': 'Qwen-Audio Realtime',
};
const SPEECH_PROTOCOL_LABELS: Record<RemoteVoiceCallSpeechProtocol, string> = {
  openai: 'OpenAI TTS',
  elevenlabs: 'ElevenLabs',
  minimax: 'MiniMax',
  'qwen-tts': 'Qwen3-TTS',
  'dashscope-tts': 'DashScope TTS',
};

function speedLabel(speed: number): string {
  return `${speed}x`;
}

export function useVoicePickers({
  currency,
  deviceId,
  deviceName,
  online,
  openId,
  save,
  settings,
}: {
  currency: CindyRealtimeCurrency;
  deviceId: string | undefined;
  deviceName: string;
  online: boolean;
  openId: VoicePickerId | null;
  save(patch: RemoteVoiceSettingsPatch): void;
  settings: RemoteVoiceCallSettingsResult | null;
}): { pickers: VoicePickers; speechDraftIncomplete: boolean; clearSpeechDraft(): void } {
  const { t } = useTranslation();
  const voicePreview = useVoicePreviewContent({ deviceId, online, supported: settings?.voicePreview });
  const [draft, setDraft] = useState<{
    deviceId: string;
    selection: RemoteVoiceCallSpeechSelection;
  } | null>(null);
  const speechDraft = draft && draft.deviceId === deviceId ? draft.selection : undefined;
  const realtime = useMemo(() => settings && realtimeVoiceView(settings), [settings]);
  const speech = useMemo(() => settings && speechVoiceView(settings, speechDraft), [settings, speechDraft]);

  const speechVoice = speech?.selection?.voice;
  const catalogRequest = speech?.selection && speech.protocol
    ? {
        providerId: speech.selection.providerId,
        agent: speech.selection.agent,
        modelId: speech.selection.modelId,
        protocol: speech.protocol,
      }
    : null;
  const nameKnown = !speechVoice || Boolean(speech?.referenceVoices.some((voice) => voice.id === speechVoice));
  const catalog = useSpeechVoiceCatalog(
    deviceId,
    catalogRequest,
    online && (openId === 'speech.voice' || !nameKnown),
  );

  if (!settings || !realtime || !speech) {
    return { pickers: {}, speechDraftIncomplete: false, clearSpeechDraft: () => setDraft(null) };
  }

  const saveIfAny = (patch: RemoteVoiceSettingsPatch | null) => {
    if (patch) save(patch);
  };
  const saveSpeech = (speechSelection: RemoteVoiceCallSpeechSelection | null) => {
    setDraft(null);
    save({ speechSelection });
  };
  const keepSpeech = (selection: RemoteVoiceCallSpeechSelection, protocol = selection.protocol) => {
    if (selection.voice && protocol) saveSpeech(selection);
    else if (deviceId) setDraft({ deviceId, selection });
  };

  const providerName = (model: { providerId: string; providerName?: string }) =>
    model.providerId === 'xd' ? t('message.voiceCall.settings.cindyProvider') : model.providerName;
  const realtimeTitle = (model: RemoteVoiceCallModelOption) => {
    const name = model.name?.trim();
    const alias = isCindyGatewayAlias(model.providerId, model.id);
    if (alias && (!name || /^cindy(?:\/|\s+)realtime(?:-pro|\s+pro)?$/i.test(name))) {
      return t(alias === 'pro'
        ? 'message.voiceCall.settings.cindyPro'
        : 'message.voiceCall.settings.cindyStandard');
    }
    return name || model.id;
  };
  const withPrice = (name: string, price: string | undefined) =>
    price ? t('settings.voice.realtimeTierOptionWithPrice', { model: name, price }) : name;
  const realtimeChoice = (model: RemoteVoiceCallModelOption): VoiceChoice => {
    const alias = isCindyGatewayAlias(model.providerId, model.id);
    const price = alias
      ? resolveCindyRealtimePerMinuteRange(model, alias, currency)
      : model.estimatedPerMinute?.rangeLabel;
    return {
      id: remoteVoiceModelKey(model),
      title: realtimeTitle(model),
      detail: withPrice(providerName(model) ?? '', price) || undefined,
    };
  };
  const followDefault = (model: string | undefined): VoiceChoice => ({
    id: FOLLOW_DEFAULT,
    title: t('message.voiceCall.settings.followDefault'),
    detail: model
      ? t('message.voiceCall.settings.followDefaultHint', { model })
      : t('message.voiceCall.settings.defaultNone'),
  });
  const moreModels = t('settings.voice.moreModelsHint', { device: deviceName });
  const modelLabel = t('settings.voice.modelLabel');
  const voiceLabel = t('settings.voice.voiceLabel');
  const speedTitle = t('settings.voice.speedTitle');
  const protocolLabel = t('settings.voice.protocolLabel');
  const choose = t('settings.voice.choose');

  const pickers: VoicePickers = {};
  const mode = voiceConversationMode(settings);
  if (settings.models.length > 0) {
    const label = t('settings.voice.modeLabel');
    pickers.mode = {
      label,
      value: t(mode === 'realtime'
        ? 'message.voiceCall.settings.modeRealtime'
        : 'message.voiceCall.settings.modeSpeech'),
      menu: true,
      content: {
        id: 'mode',
        title: label,
        selectedId: mode,
        sections: [{
          key: 'mode',
          choices: [
            {
              id: 'realtime',
              title: t('message.voiceCall.settings.modeRealtime'),
              detail: t('settings.voice.modeRealtimeHint'),
            },
            {
              id: 'speech',
              title: t('message.voiceCall.settings.modeSpeech'),
              detail: t('settings.voice.modeSpeechHint'),
            },
          ],
        }],
        onSelect: (id) => save({ mode: id === 'speech' ? 'speech' : 'realtime' }),
      },
    };

    const tierTitle = (tier: 'standard' | 'pro') =>
      t(tier === 'pro' ? 'settings.voice.realtimeTierPro' : 'settings.voice.realtimeTierStandard');
    const others = realtime.others.map(realtimeChoice);
    const defaultModel = findRemoteVoiceModel(settings.models, settings.resolvedDefault);
    const sections: VoiceChoiceSection[] = realtime.recommended.length > 0
      ? [
          {
            key: 'recommended',
            title: others.length > 0 ? t('settings.voice.recommendedModels') : undefined,
            choices: realtime.recommended.map(({ tier, model }) => ({
              id: tier,
              title: tierTitle(tier),
              detail: withPrice(realtimeTitle(model), model.estimatedPerMinute?.rangeLabel),
            })),
          },
          { key: 'others', title: t('settings.voice.otherModels'), choices: others },
        ]
      : [{
          key: 'all',
          choices: [
            followDefault(defaultModel ? realtimeTitle(defaultModel) : settings.resolvedDefault?.modelId),
            ...others,
          ],
        }];
    pickers['realtime.model'] = {
      label: modelLabel,
      value: realtime.activeTier
        ? tierTitle(realtime.activeTier)
        : realtime.model
          ? realtimeTitle(realtime.model)
          : realtime.selection?.modelId ?? t('message.voiceCall.settings.defaultNone'),
      content: {
        id: 'realtime.model',
        title: modelLabel,
        sections,
        selectedId: realtime.activeTier ?? realtime.selectedKey ?? FOLLOW_DEFAULT,
        footer: moreModels,
        onSelect: (id) => {
          const model = realtime.others.find((item) => remoteVoiceModelKey(item) === id);
          if (model) save(realtimeModelPatch(settings, model));
          else if (id === 'standard' || id === 'pro') save({ realtimeTier: id });
          else save({ realtimeSelection: null });
        },
      },
    };
    if (realtime.selection && realtime.model && !realtime.model.protocolLocked) {
      const { protocol } = realtime.selection;
      pickers['realtime.protocol'] = {
        label: protocolLabel,
        value: REALTIME_PROTOCOL_LABELS[protocol] ?? protocol,
        menu: true,
        content: {
          id: 'realtime.protocol',
          title: protocolLabel,
          selectedId: protocol,
          sections: [{
            key: 'protocol',
            choices: COMPATIBLE_REMOTE_REALTIME_PROTOCOLS.map((id) => ({
              id, title: REALTIME_PROTOCOL_LABELS[id] ?? id,
            })),
          }],
          onSelect: (id) => {
            const next = COMPATIBLE_REMOTE_REALTIME_PROTOCOLS.find((item) => item === id);
            if (next && next !== protocol) saveIfAny(realtimeProtocolPatch(realtime, next));
          },
        },
      };
    }
    if (realtime.voiceAvailable) {
      const { selection } = realtime;
      const current = selection?.voice;
      const choices = voiceChoicesWithCurrent(realtime.voices, current);
      pickers['realtime.voice'] = {
        label: voiceLabel,
        value: choices.find((choice) => choice.id === current)?.title ?? choose,
        content: {
          id: 'realtime.voice',
          title: voiceLabel,
          sections: [{ key: 'voices', choices }],
          selectedId: current ?? null,
          searchable: true,
          acceptsCustomId: realtime.customVoiceAllowed,
          ...voicePreview((voice) => selection && { ...selection, voice }),
          onSelect: (voice) => saveIfAny(realtimeVoicePatch(realtime, { voice })),
        },
      };
    }
    if (realtime.speeds.length > 0) {
      pickers['realtime.speed'] = speedPicker(
        'realtime.speed', speedTitle, realtime.speeds, realtime.speed,
        (speed) => saveIfAny(realtimeVoicePatch(realtime, { speed })),
      );
    }
  }

  const defaultSpeech = findRemoteSpeechModel(settings.speechModels ?? [], settings.resolvedSpeechDefault ?? null);
  const speechModels = speech.models;
  const selectSpeechModel = (
    model: RemoteVoiceCallSpeechModelOption,
    protocol?: RemoteVoiceCallSpeechProtocol,
  ) => keepSpeech(buildSpeechSelectionForModel(model, speech.selection, protocol));
  pickers['speech.model'] = {
    label: modelLabel,
    value: speech.model?.name ?? speech.selection?.modelId ?? t('message.voiceCall.settings.defaultNone'),
    content: {
      id: 'speech.model',
      title: modelLabel,
      sections: [{
        key: 'all',
        choices: [
          followDefault(defaultSpeech?.name ?? settings.resolvedSpeechDefault?.modelId),
          ...speechModels.map((model) => ({
            id: remoteSpeechModelKey(model), title: model.name, detail: providerName(model),
          })),
        ],
      }],
      selectedId: speech.selectedKey ?? FOLLOW_DEFAULT,
      footer: moreModels,
      onSelect: (id) => {
        const model = speechModels.find((item) => remoteSpeechModelKey(item) === id);
        if (model) selectSpeechModel(model);
        else saveSpeech(null);
      },
    },
  };
  if (speech.selection && speech.model && !speech.model.protocolLocked) {
    const { model, protocol } = speech;
    pickers['speech.protocol'] = {
      label: protocolLabel,
      value: protocol ? SPEECH_PROTOCOL_LABELS[protocol] : choose,
      menu: true,
      content: {
        id: 'speech.protocol',
        title: protocolLabel,
        selectedId: protocol ?? null,
        sections: [{
          key: 'protocol',
          choices: COMPATIBLE_REMOTE_SPEECH_PROTOCOLS.map((id) => ({
            id, title: SPEECH_PROTOCOL_LABELS[id],
          })),
        }],
        onSelect: (id) => {
          const next = COMPATIBLE_REMOTE_SPEECH_PROTOCOLS.find((item) => item === id);
          if (next && next !== protocol) selectSpeechModel(model, next);
        },
      },
    };
  }
  if (speech.selection && speech.protocol) {
    const { protocol, selection } = speech;
    const choices = voiceChoicesWithCurrent(
      catalog.voices?.length ? catalog.voices : speech.referenceVoices,
      selection.voice || undefined,
    );
    pickers['speech.voice'] = {
      label: voiceLabel,
      value: choices.find((choice) => choice.id === selection.voice)?.title ?? choose,
      content: {
        id: 'speech.voice',
        title: voiceLabel,
        sections: [{ key: 'voices', choices }],
        selectedId: selection.voice || null,
        loading: !catalog.settled && choices.length === 0,
        searchable: true,
        acceptsCustomId: true,
        ...voicePreview((voice) => ({ ...selection, mode: 'speech', protocol, voice })),
        onSelect: (voice) => saveSpeech({ ...selection, voice }),
      },
    };
    if (speech.speeds.length > 0) {
      pickers['speech.speed'] = speedPicker(
        'speech.speed', speedTitle, speech.speeds, speech.speed,
        (speed) => keepSpeech({ ...selection, speed }, protocol),
      );
    }
  }

  return {
    pickers,
    speechDraftIncomplete: speechDraft !== undefined,
    clearSpeechDraft: () => setDraft(null),
  };
}

function speedPicker(
  id: 'realtime.speed' | 'speech.speed',
  label: string,
  speeds: readonly number[],
  current: number,
  onSelect: (speed: number) => void,
): VoicePicker {
  return {
    label,
    value: speedLabel(current),
    menu: true,
    content: {
      id,
      title: label,
      selectedId: String(current),
      sections: [{
        key: 'speed',
        choices: speeds.map((speed) => ({ id: String(speed), title: speedLabel(speed) })),
      }],
      onSelect: (value) => onSelect(Number(value)),
    },
  };
}
