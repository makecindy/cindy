import { describe, expect, it } from 'vitest';
import {
  REMOTE_CINDY_REALTIME_MODEL_ID,
  REMOTE_CINDY_REALTIME_PRO_MODEL_ID,
  type RemoteVoiceCallModelOption,
} from '@cindy/device-link';
import {
  buildSelectionForModel,
  classifyRemoteVoiceSettingsError,
  findRemoteVoiceModel,
  isCindyGatewayAlias,
  parseRemoteVoiceSettingsResult,
  resolveRemoteVoiceOptions,
  visibleRemoteVoiceModels,
} from '../mobileVoiceSettingsModel';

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
});
