import {
  DL_VOICE_CALL_EVENT_CHANNEL,
  type Envelope,
  type RemoteVoiceCallModelOption,
  type RemoteVoiceCallRequest,
  type RemoteVoiceCallSettingsResult,
  type RemoteVoiceCallSpeechModelOption,
  type RemoteVoiceCallVoiceOption,
} from '@cindy/device-link';
import { applyVoiceSettingsChange } from '@/voice-call/mobileVoiceSettingsModel';

const QWEN_VOICES: RemoteVoiceCallVoiceOption[] = [
  ['longanlingxin_v3.1', '龙安灵心_v3.1'], ['xunanchuan_v3.1', '许南川'],
  ['longanhuan_v3.1', '龙安欢_v3.1'], ['longanfengyue_v3.1', '龙安风悦_v3.1'],
  ['Cherry', '芊悦'], ['Serena', '苏瑶'], ['Ethan', '晨煦'], ['Chelsie', '千雪'],
  ['Momo', '茉兔'], ['Vivian', '十三'], ['Moon', '月白'], ['Maia', '四月'],
  ['Kai', '凯'], ['Nofish', '不吃鱼'], ['Bella', '萌宝'], ['Jennifer', '詹妮弗'],
  ['Ryan', '甜茶'], ['Katerina', '卡捷琳娜'], ['Aiden', '艾登'], ['Mia', '乖小妹'],
  ['Vincent', '田叔'], ['Neil', '阿闻'], ['Elias', '墨讲师'], ['Arthur', '徐大爷'],
  ['Jada', '上海-阿珍'], ['Dylan', '北京-晓东'], ['Li', '南京-老李'], ['Marcus', '陕西-秦川'],
  ['Roy', '闽南-阿杰'], ['Peter', '天津-李彼得'], ['Sunny', '四川-晴儿'], ['Rocky', '粤语-阿强'],
].map(([id, name]) => ({ id: id!, name: name! }));

const OPENAI_VOICES: RemoteVoiceCallVoiceOption[] = [
  'marin', 'cedar', 'alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse',
].map((id) => ({ id, name: id }));

const REALTIME_MODELS: RemoteVoiceCallModelOption[] = [
  {
    id: 'qwen/qwen-audio-3.1-realtime-flash', name: 'Qwen Audio 3.1 Realtime Flash',
    providerId: 'xd', providerName: 'Cindy AI', protocol: 'openai-realtime', protocolLocked: true,
    recommendedTier: 'standard', systemVoices: QWEN_VOICES,
    realtimeVoice: { defaultVoiceId: 'longanlingxin_v3.1', speed: { min: 0.5, max: 2, default: 1 } },
    estimatedPerMinute: { currency: 'CNY', min: 0.1, max: 0.2, rangeLabel: '¥0.10–0.20' },
  },
  {
    id: 'openai/gpt-realtime', name: 'GPT Realtime',
    providerId: 'xd', providerName: 'Cindy AI', protocol: 'openai-realtime', protocolLocked: true,
    recommendedTier: 'pro', systemVoices: OPENAI_VOICES,
    realtimeVoice: { defaultVoiceId: 'marin', speed: { min: 0.25, max: 1.5, default: 1 } },
    estimatedPerMinute: { currency: 'CNY', min: 0.6, max: 1.2, rangeLabel: '¥0.60–1.20' },
  },
  {
    id: 'gemini-live', name: 'Gemini Live', providerId: 'google', providerName: 'Google Gemini',
    agent: 'pi', protocol: 'gemini-live', protocolLocked: true, systemVoices: [],
  },
  {
    id: 'custom-realtime', name: 'custom-realtime', providerId: 'relay', providerName: 'My Relay',
    agent: 'pi', protocolLocked: false, systemVoices: [],
  },
];

const SPEECH_MODELS: RemoteVoiceCallSpeechModelOption[] = [
  {
    id: 'qwen/qwen-audio-3.1-tts-plus', name: 'Qwen Audio 3.1 TTS Plus',
    providerId: 'xd', providerName: 'Cindy AI', protocol: 'openai', protocolLocked: true,
    defaultVoice: 'longanlingxin_v3.1', speedRange: { min: 0.5, max: 2 }, voices: QWEN_VOICES.slice(0, 4),
  },
  {
    id: 'elevenlabs/eleven_v3', name: 'Eleven v3',
    providerId: 'xd', providerName: 'Cindy AI', protocol: 'openai', protocolLocked: true,
    defaultVoice: 'OZ0L6eISlOejga3XjDFt', speedRange: null,
    voices: [
      { id: 'OZ0L6eISlOejga3XjDFt', name: 'Talia - Warm Soft Guide' },
      { id: 'gOupLcAkjEnguROwi4oS', name: 'Darian - Warm Grounded Storyteller' },
      { id: '6WwXjDDEMyNmFG95zycZ', name: 'Eldrin - Crisp British Baritone' },
      { id: 'dvbL7qkNGZY1IqPGZAjM', name: 'Elowen - Upbeat Modern Narrator' },
    ],
  },
  {
    id: 'my-tts', name: 'my-tts', providerId: 'relay', providerName: 'My Relay',
    agent: 'pi', protocolLocked: false, speedRange: { min: 0.5, max: 2 },
  },
];

const initial: RemoteVoiceCallSettingsResult = {
  models: REALTIME_MODELS,
  selection: null,
  previousSelection: null,
  resolvedDefault: {
    mode: 'realtime', providerId: 'xd', modelId: REALTIME_MODELS[0]!.id,
    protocol: 'openai-realtime', voice: 'longanlingxin_v3.1',
  },
  speechModels: SPEECH_MODELS,
  globalMode: 'realtime',
  globalRealtimeTier: 'standard',
  globalRealtimeSelection: null,
  globalSpeechSelection: null,
  resolvedSpeechDefault: {
    mode: 'speech', providerId: 'xd', modelId: SPEECH_MODELS[0]!.id,
    protocol: 'openai', voice: 'longanlingxin_v3.1',
  },
  sentencePlayback: true,
  openingGreeting: true,
  playInteractionSound: true,
  voicePreview: true,
};

const settingsByDevice = new Map<string, RemoteVoiceCallSettingsResult>();
const overrides = new Map<string, RemoteVoiceCallSettingsResult['companionOverride']>();
const PREVIEW_RATE = 24_000;

function companionSettings(deviceId: string, botId: string): RemoteVoiceCallSettingsResult {
  const global = settingsByDevice.get(deviceId) ?? initial;
  return {
    ...global,
    globalRealtimeSelection: global.globalRealtimeSelection ?? global.resolvedDefault,
    companionOverride: overrides.get(`${deviceId}:${botId}`) ?? null,
  };
}

async function playPreview(deviceId: string, callId: string, voice: string): Promise<{ ok: true }> {
  await new Promise((resolve) => setTimeout(resolve, 900));
  const pitch = 220 + [...voice].reduce((sum, char) => sum + char.charCodeAt(0), 0) % 330;
  const pcm = Int16Array.from({ length: PREVIEW_RATE * 2 }, (_value, index) =>
    Math.sin(2 * Math.PI * pitch * index / PREVIEW_RATE) * 6_000);
  const [{ routeFrame }, { encodeArrayBufferToBase64 }] = await Promise.all([
    import('@/device-link/DeviceLinkContext'),
    import('@/session/mobileOnDeviceAsrProvider'),
  ]);
  routeFrame({
    kind: 'push',
    src: deviceId,
    payload: {
      channel: DL_VOICE_CALL_EVENT_CHANNEL,
      payload: {
        callId,
        event: {
          type: 'realtime-audio-chunk', itemId: callId, seq: 0, sampleRate: PREVIEW_RATE, done: true,
          pcmBase64: encodeArrayBufferToBase64(pcm.buffer),
        },
      },
    },
  } as unknown as Envelope);
  return { ok: true };
}

export function visualMockVoiceSettings(deviceId: string, input: unknown): unknown {
  const request = input as RemoteVoiceCallRequest;
  const current = settingsByDevice.get(deviceId) ?? initial;
  switch (request.op) {
    case 'probe':
      return { available: true, mode: 'realtime', modelName: REALTIME_MODELS[0]!.name };
    case 'start':
      return {
        callId: request.callId, inputGeneration: 0, mode: 'realtime', protocol: 'openai-realtime',
        modelName: REALTIME_MODELS[0]!.name, voice: QWEN_VOICES[0]!.id, playInteractionSound: false,
      };
    case 'get-settings':
      return request.botId ? companionSettings(deviceId, request.botId) : current;
    case 'get-voices': {
      const voices = SPEECH_MODELS.find((model) => model.id === request.modelId)?.voices ?? [];
      return { voices, source: voices.length ? 'reference' : 'manual' };
    }
    case 'set-settings': {
      const { op: _op, ...change } = request;
      if ('scope' in change) {
        const next = applyVoiceSettingsChange(current, change);
        settingsByDevice.set(deviceId, next);
        return next;
      }
      if ('override' in change) overrides.set(`${deviceId}:${change.botId}`, change.override);
      return companionSettings(deviceId, change.botId);
    }
    case 'preview-voice':
      return playPreview(deviceId, request.callId, request.selection.voice);
    default:
      return { ok: true };
  }
}
