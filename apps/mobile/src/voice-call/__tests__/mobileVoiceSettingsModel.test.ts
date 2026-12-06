import { describe, expect, it } from 'vitest';
import {
  REMOTE_CINDY_REALTIME_MODEL_ID,
  REMOTE_CINDY_REALTIME_PRO_MODEL_ID,
  type RemoteVoiceCallModelOption,
  parseRemoteVoiceCallRequest,
  voiceModelKey,
} from '@cindy/device-link';
import {
  buildSelectionForModel,
  buildSpeechSelectionForModel,
  classifyRemoteVoiceSettingsError,
  findRecommendedRemoteTierModel,
  findRemoteSpeechModel,
  findRemoteVoiceModel,
  isCindyGatewayAlias,
  isRemoteVoiceSettingsV2,
  isRemoteVoiceSettingsV3,
  parseRemoteVoiceSettingsResult,
  parseRemoteVoiceVoicesResult,
  resolveCompanionOverrideVoice,
  resolveRemoteVoiceOptions,
  speechModelCompatibilityKey,
  supportsRealtimeSpeed,
  visibleRemoteSpeechModels,
  visibleRemoteVoiceModels,
} from '../mobileVoiceSettingsModel';
import {
  clampFloatingY,
  resolveCollapsedPillSnapX,
  shouldSnapFloatingBarToDock,
} from '../mobileVoiceFloatingGeometry';
import { mobileVoiceCallStore } from '../mobileVoiceCallStore';

const cindyStandard: RemoteVoiceCallModelOption = {
  id: REMOTE_CINDY_REALTIME_MODEL_ID,
  name: 'Cindy Realtime',
  providerId: 'xd',
  providerName: 'Cindy AI',
  protocol: 'openai-realtime',
  protocolLocked: true,
  pickerVisible: true,
  systemVoices: [
    { id: 'marin', name: 'marin' },
    { id: 'cedar', name: 'cedar' },
  ],
};

const cindyPro: RemoteVoiceCallModelOption = {
  id: REMOTE_CINDY_REALTIME_PRO_MODEL_ID,
  name: 'Cindy Realtime Pro',
  providerId: 'xd',
  providerName: 'Cindy AI',
  protocol: 'openai-realtime',
  protocolLocked: true,
  pickerVisible: true,
  systemVoices: [
    { id: 'marin', name: 'marin' },
    { id: 'cedar', name: 'cedar' },
  ],
};

const byokOpenAi: RemoteVoiceCallModelOption = {
  id: 'gpt-realtime-2',
  name: 'gpt-realtime-2',
  providerId: 'openai-byok',
  providerName: 'OpenAI API',
  agent: 'codex',
  protocol: 'openai-realtime',
  protocolLocked: true,
  pickerVisible: true,
  systemVoices: [
    { id: 'marin', name: 'marin' },
    { id: 'alloy', name: 'alloy' },
  ],
};

describe('mobileVoiceSettingsModel', () => {
  it('distinguishes Cindy AI standard and pro hidden aliases from BYOK models', () => {
    expect(isCindyGatewayAlias('xd', REMOTE_CINDY_REALTIME_MODEL_ID)).toBe('standard');
    expect(isCindyGatewayAlias('xd', REMOTE_CINDY_REALTIME_PRO_MODEL_ID)).toBe('pro');
    expect(isCindyGatewayAlias('openai-byok', 'gpt-realtime-2')).toBeNull();
  });

  it('builds selections preserving compatible previous voice and agent ownership', () => {
    const proSelection = buildSelectionForModel(cindyPro, {
      mode: 'realtime',
      providerId: 'xd',
      modelId: REMOTE_CINDY_REALTIME_PRO_MODEL_ID,
      protocol: 'openai-realtime',
      voice: 'cedar',
    });
    expect(proSelection).toEqual({
      mode: 'realtime',
      providerId: 'xd',
      modelId: REMOTE_CINDY_REALTIME_PRO_MODEL_ID,
      protocol: 'openai-realtime',
      voice: 'cedar',
    });

    const byokSelection = buildSelectionForModel(byokOpenAi, null);
    expect(byokSelection).toEqual({
      mode: 'realtime',
      providerId: 'openai-byok',
      agent: 'codex',
      modelId: 'gpt-realtime-2',
      protocol: 'openai-realtime',
      voice: 'marin',
    });
  });

  it('filters hidden models unless currently selected and resolves voices cleanly', () => {
    const hiddenModel: RemoteVoiceCallModelOption = {
      ...byokOpenAi,
      id: 'gpt-realtime-mini',
      pickerVisible: false,
    };
    expect(visibleRemoteVoiceModels([cindyStandard, cindyPro, hiddenModel], null, null).map((m) => m.id)).toEqual([
      REMOTE_CINDY_REALTIME_MODEL_ID,
      REMOTE_CINDY_REALTIME_PRO_MODEL_ID,
    ]);
    const savedHidden = buildSelectionForModel(hiddenModel, null);
    expect(visibleRemoteVoiceModels([cindyStandard, cindyPro, hiddenModel], savedHidden, null).map((m) => m.id)).toEqual([
      REMOTE_CINDY_REALTIME_MODEL_ID,
      REMOTE_CINDY_REALTIME_PRO_MODEL_ID,
      'gpt-realtime-mini',
    ]);
    expect(findRemoteVoiceModel([cindyStandard, cindyPro, byokOpenAi], buildSelectionForModel(byokOpenAi, null))?.id).toBe(
      'gpt-realtime-2',
    );
    expect(resolveRemoteVoiceOptions(undefined, 'openai-realtime').map((v) => v.id)).toContain('marin');
    expect(resolveRemoteVoiceOptions(undefined, 'glm-realtime').map((v) => v.id)).toContain('tongtong');
  });

  it('classifies legacy desktop host errors and parses valid settings payloads', () => {
    expect(classifyRemoteVoiceSettingsError({ code: 'CHANNEL_NOT_ALLOWED' })).toBe('unsupported_host');
    expect(classifyRemoteVoiceSettingsError(new Error('invalid_request'))).toBe('unsupported_host');
    expect(classifyRemoteVoiceSettingsError({ code: 'DEVICE_OFFLINE' })).toBe('offline');
    expect(classifyRemoteVoiceSettingsError(new Error('boom'))).toBe('failed');
    expect(parseRemoteVoiceSettingsResult(null)).toBeNull();
    expect(
      parseRemoteVoiceSettingsResult({
        models: [cindyStandard, cindyPro],
        selection: null,
        previousSelection: null,
        resolvedDefault: buildSelectionForModel(cindyStandard, null),
      })?.models,
    ).toHaveLength(2);
  });

  it('parses v2 global/speech settings, speech voice catalogs, and builds speech selections', () => {
    const speechModel = {
      id: 'gpt-4o-mini-tts',
      name: 'GPT-4o Mini TTS',
      providerId: 'openai',
      providerName: 'OpenAI',
      protocol: 'openai' as const,
      protocolLocked: true,
      pickerVisible: true,
      defaultVoice: 'coral',
      speedRange: { min: 0.25, max: 4 },
    };
    const v2 = parseRemoteVoiceSettingsResult({
      models: [cindyStandard],
      speechModels: [speechModel],
      selection: null,
      previousSelection: null,
      resolvedDefault: buildSelectionForModel(cindyStandard, null),
      globalMode: 'speech',
      globalModeCustomized: true,
      globalRealtimeSelection: null,
      globalSpeechSelection: buildSpeechSelectionForModel(speechModel, null),
      resolvedSpeechDefault: buildSpeechSelectionForModel(speechModel, null),
      sentencePlayback: false,
      sentencePlaybackCustomized: true,
      companionOverride: { mode: 'speech', speechVoice: 'nova' },
      effectiveMode: 'speech',
      voiceOverrideFallback: true,
    });
    expect(v2).not.toBeNull();
    expect(isRemoteVoiceSettingsV2(v2!)).toBe(true);
    expect(v2?.globalMode).toBe('speech');
    expect(v2?.sentencePlayback).toBe(false);
    expect(v2?.companionOverride).toEqual({ mode: 'speech', speechVoice: 'nova' });
    expect(v2?.voiceOverrideFallback).toBe(true);
    expect(visibleRemoteSpeechModels([speechModel], null)).toHaveLength(1);
    expect(findRemoteSpeechModel([speechModel], v2!.globalSpeechSelection!)?.id).toBe('gpt-4o-mini-tts');
    expect(supportsRealtimeSpeed({ protocol: 'openai-realtime' })).toBe(true);
    expect(supportsRealtimeSpeed({ protocol: 'glm-realtime' })).toBe(false);
    expect(
      parseRemoteVoiceVoicesResult({
        voices: [{ id: 'alloy', name: 'Alloy' }],
        source: 'reference',
      })?.voices,
    ).toEqual([{ id: 'alloy', name: 'Alloy' }]);
  });

  it('keeps an empty voice on a new BYOK route until a voice is supplied', () => {
    const model = { id: 'proxy-tts', name: 'Proxy', providerId: 'custom', providerName: 'Proxy',
      agent: 'codex' as const, protocol: 'openai' as const, protocolLocked: false };
    const saved = { modelId: 'tts-1', providerId: 'openai', voice: 'alloy' };
    expect(buildSpeechSelectionForModel(model, saved)).toMatchObject({
      modelId: model.id, protocol: 'openai', voice: '',
    });
    const selected = { ...buildSpeechSelectionForModel(model, saved), voice: 'provider-voice', speed: 1.1 };
    expect(buildSpeechSelectionForModel(model, selected)).toEqual(selected);
    expect(buildSpeechSelectionForModel(model, selected, 'elevenlabs')).toMatchObject({
      modelId: model.id, protocol: 'elevenlabs', voice: '',
    });
    expect(buildSpeechSelectionForModel({ ...model, protocol: undefined }, saved)).not.toHaveProperty('protocol');
  });

  it('clamps and snaps top-docked floating bar and collapsed edge-snapped pill coordinates', () => {
    expect(clampFloatingY(40, 100, 600)).toBe(100);
    expect(clampFloatingY(720, 100, 600)).toBe(600);
    expect(shouldSnapFloatingBarToDock(125, 100, 0)).toBe(true);
    expect(shouldSnapFloatingBarToDock(160, 100, 0)).toBe(false);
    expect(shouldSnapFloatingBarToDock(180, 100, -0.9)).toBe(true);
    expect(resolveCollapsedPillSnapX(30, 120, 390, 12, 0)).toEqual({ edge: 'left', x: 12 });
    expect(resolveCollapsedPillSnapX(240, 120, 390, 12, 0)).toEqual({ edge: 'right', x: 258 });
    expect(resolveCollapsedPillSnapX(240, 120, 390, 12, -0.8)).toEqual({ edge: 'left', x: 12 });

    mobileVoiceCallStore.setFloatingDockTopInset(72);
    expect(mobileVoiceCallStore.getState().floatingDockTopInset).toBe(72);
    mobileVoiceCallStore.setFloatingDockTopInset(0);
    expect(mobileVoiceCallStore.getState().floatingDockTopInset).toBe(0);
  });
});

it('uses the host model identity for custom speech voice overrides', () => {
  const selection = { providerId: 'elevenlabs', modelId: 'multilingual_v2', agent: 'codex' as const };
  expect(speechModelCompatibilityKey(selection)).toBe('["elevenlabs","codex","multilingual_v2"]');
  expect(speechModelCompatibilityKey({ ...selection, agent: 'claude-code' })).not.toBe(speechModelCompatibilityKey(selection));
});

it('falls back to follow-global on mobile when the host flags a realtime or speech override fallback', () => {
  const originalKey = '["dashscope","codex","qwen-audio-3.0-realtime-plus"]';
  const switchedKey = '["dashscope","codex","qwen-audio-3.1-realtime-flash"]';
  const qwenOverride = {
    realtimeVoice: 'clone-voice',
    realtimeProtocol: 'qwen-audio-realtime' as const,
    realtimeModelKey: originalKey,
  };
  expect(
    resolveCompanionOverrideVoice({
      companionOverride: qwenOverride,
      effectiveMode: 'realtime',
      hostEffectiveMode: 'realtime',
      voiceOverrideFallback: true,
      globalRealtimeProtocol: 'qwen-audio-realtime',
      activeRealtimeCompatKey: switchedKey,
    }),
  ).toBeNull();
  expect(
    resolveCompanionOverrideVoice({
      companionOverride: qwenOverride,
      effectiveMode: 'realtime',
      hostEffectiveMode: 'realtime',
      voiceOverrideFallback: false,
      globalRealtimeProtocol: 'qwen-audio-realtime',
      activeRealtimeCompatKey: originalKey,
    }),
  ).toBe('clone-voice');
  expect(
    resolveCompanionOverrideVoice({
      companionOverride: qwenOverride,
      effectiveMode: 'realtime',
      globalRealtimeProtocol: 'qwen-audio-realtime',
      activeRealtimeCompatKey: switchedKey,
      realtimeSystemVoices: [{ id: 'longanqian_v3.1', name: 'longanqian_v3.1' }],
    }),
  ).toBeNull();
  expect(
    resolveCompanionOverrideVoice({
      companionOverride: { ...qwenOverride, realtimeVoice: 'longanqian_v3.1' },
      effectiveMode: 'realtime',
      globalRealtimeProtocol: 'qwen-audio-realtime',
      activeRealtimeCompatKey: switchedKey,
      realtimeSystemVoices: [{ id: 'longanqian_v3.1', name: 'longanqian_v3.1' }],
    }),
  ).toBe('longanqian_v3.1');
});

it('preserves valid live per-minute estimates and drops malformed ones in settings payloads', () => {
  const validEstimate = {
    currency: 'CNY' as const,
    min: 0.13,
    max: 0.31,
    rangeLabel: '¥0.13–¥0.31',
    source: 'live' as const,
  };
  const parsed = parseRemoteVoiceSettingsResult({
    models: [
      { ...cindyStandard, estimatedPerMinute: validEstimate },
      { ...cindyPro, estimatedPerMinute: { currency: 'EUR', min: -1, max: 0, rangeLabel: '' } },
    ],
    selection: null,
    previousSelection: null,
    resolvedDefault: null,
  });
  expect(parsed?.models[0]?.estimatedPerMinute).toEqual(validEstimate);
  expect(parsed?.models[1]?.estimatedPerMinute).toBeUndefined();
});

it('parses append-only openingGreeting and playInteractionSound flags cleanly and tolerates older hosts', () => {
  const withPrompts = parseRemoteVoiceSettingsResult({
    models: [cindyStandard],
    selection: null,
    previousSelection: null,
    resolvedDefault: null,
    openingGreeting: false,
    openingGreetingCustomized: true,
    playInteractionSound: false,
  });
  expect(withPrompts).toMatchObject({
    openingGreeting: false,
    openingGreetingCustomized: true,
    playInteractionSound: false,
  });

  const olderHost = parseRemoteVoiceSettingsResult({
    models: [cindyStandard],
    selection: null,
    previousSelection: null,
    resolvedDefault: null,
  });
  expect(olderHost?.openingGreeting).toBeUndefined();
  expect(olderHost?.openingGreetingCustomized).toBeUndefined();
  expect(olderHost?.playInteractionSound).toBeUndefined();
});

// Unit: the same full ID must survive a mobile settings response and both
// global/companion writes; an adjacent variant must not become selected.
it('matches colon-qualified models in mobile settings and sends their complete Device Link identities', () => {
  const first = { ...cindyStandard, id: 'example/realtime:one', name: 'Voice One' };
  const second = { ...cindyStandard, id: 'example/realtime:two', name: 'Voice Two' };
  const selection = { ...buildSelectionForModel(second, null), speed: 1.4 };
  const override = { realtimeVoice: selection.voice, realtimeProtocol: selection.protocol, realtimeModelKey: voiceModelKey(selection) };
  const settings = parseRemoteVoiceSettingsResult(JSON.parse(JSON.stringify({
    models: [first, second], resolvedDefault: buildSelectionForModel(first, null),
    globalRealtimeSelection: selection, companionOverride: override,
  })));
  expect(visibleRemoteVoiceModels(settings?.models ?? [], selection, null)).toEqual([first, second]);
  expect(findRemoteVoiceModel(settings?.models ?? [], settings?.globalRealtimeSelection ?? null)).toEqual(second);
  expect(settings?.resolvedDefault?.modelId).toBe(first.id);
  const global = { op: 'set-settings', scope: 'global', realtimeSelection: settings?.globalRealtimeSelection };
  const companion = { op: 'set-settings', botId: 'buddy', override: settings?.companionOverride };
  expect(parseRemoteVoiceCallRequest(global)).toEqual({ ...global, realtimeSelection: selection });
  expect(parseRemoteVoiceCallRequest(companion)).toEqual({ ...companion, override });
  expect(JSON.parse(override.realtimeModelKey)).toEqual(['xd', '', second.id]);
});

it('parses v3 recommendedTier and globalRealtimeTier fields while degrading cleanly on v2 hosts', () => {
  const flash: RemoteVoiceCallModelOption = {
    ...cindyStandard,
    id: 'qwen-audio-3.1-realtime-flash',
    name: 'Qwen 3.1 Flash',
    recommendedTier: 'standard',
  };
  const plus: RemoteVoiceCallModelOption = {
    ...cindyPro,
    id: 'qwen-audio-3.1-realtime-plus',
    name: 'Qwen 3.1 Plus',
    recommendedTier: 'pro',
  };
  const v3 = parseRemoteVoiceSettingsResult({
    models: [flash, plus, { ...cindyStandard, id: 'bad-tier', recommendedTier: 'ultra' as any }],
    selection: null,
    previousSelection: null,
    resolvedDefault: buildSelectionForModel(plus, null),
    globalMode: 'realtime',
    globalRealtimeTier: 'pro',
    globalRealtimeTierCustomized: true,
    globalRealtimeTierVoicePreferences: { pro: { voice: 'Cherry', speed: 1.1 } },
    globalRealtimeSelection: null,
  });
  expect(v3 && isRemoteVoiceSettingsV3(v3)).toBe(true);
  expect(v3?.models[0]?.recommendedTier).toBe('standard');
  expect(v3?.models[1]?.recommendedTier).toBe('pro');
  expect(v3?.models[2]?.recommendedTier).toBeUndefined();
  expect(findRecommendedRemoteTierModel(v3?.models ?? [], 'standard')?.id).toBe(
    'qwen-audio-3.1-realtime-flash',
  );
  expect(findRecommendedRemoteTierModel(v3?.models ?? [], 'pro')?.id).toBe(
    'qwen-audio-3.1-realtime-plus',
  );
  expect(v3?.globalRealtimeTierVoicePreferences).toEqual({
    pro: { voice: 'Cherry', speed: 1.1 },
  });

  const v2 = parseRemoteVoiceSettingsResult({
    models: [cindyStandard],
    selection: null,
    previousSelection: null,
    resolvedDefault: null,
    globalMode: 'realtime',
  });
  expect(v2 && isRemoteVoiceSettingsV2(v2)).toBe(true);
  expect(v2 && isRemoteVoiceSettingsV3(v2)).toBe(false);
  expect(
    parseRemoteVoiceCallRequest({
      op: 'set-settings',
      scope: 'global',
      realtimeTier: 'pro',
      realtimeTierVoice: { voice: 'Cherry' },
    }),
  ).toEqual({
    op: 'set-settings',
    scope: 'global',
    realtimeTier: 'pro',
    realtimeTierVoice: { voice: 'Cherry' },
  });
  expect(
    parseRemoteVoiceCallRequest({
      op: 'set-settings',
      scope: 'global',
      realtimeTier: 'invalid',
    }),
  ).toBeNull();
});
