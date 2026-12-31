import { describe, expect, it } from 'vitest';
import {
  bypassInvokeScheduling,
  DL_VOICE_CALL_CHANNEL,
  DL_VOICE_CALL_EVENT_CHANNEL,
  isInteractiveInvoke,
  parseRemoteVoiceCallPushPayload,
  parseRemoteVoiceCallRequest,
  REMOTE_INVOKE_ALLOWLIST,
  REMOTE_VOICE_CALL_AUDIO_MAX_BASE64_CHARS,
  REMOTE_VOICE_CALL_AUDIO_TIMEOUT_MS,
  REMOTE_VOICE_CALL_START_TIMEOUT_MS,
  resolveRemoteInvokeTimeoutMs,
} from '../index.js';

describe('remote voice call device-link contract', () => {
  it('registers DL_VOICE_CALL_CHANNEL in REMOTE_INVOKE_ALLOWLIST and marks live ops interactive', () => {
    expect(REMOTE_INVOKE_ALLOWLIST.has(DL_VOICE_CALL_CHANNEL)).toBe(true);
    expect(DL_VOICE_CALL_EVENT_CHANNEL).toBe('device-link:voice:call:event');
    expect(isInteractiveInvoke(DL_VOICE_CALL_CHANNEL, [{ op: 'start' }])).toBe(true);
    expect(isInteractiveInvoke(DL_VOICE_CALL_CHANNEL, [{ op: 'audio' }])).toBe(true);
    expect(isInteractiveInvoke(DL_VOICE_CALL_CHANNEL, [{ op: 'interrupt' }])).toBe(true);
    expect(isInteractiveInvoke(DL_VOICE_CALL_CHANNEL, [{ op: 'end' }])).toBe(true);
    expect(isInteractiveInvoke(DL_VOICE_CALL_CHANNEL, [{ op: 'probe' }])).toBe(false);
    expect(bypassInvokeScheduling({ channel: DL_VOICE_CALL_CHANNEL, args: [{ op: 'ping' }] })).toBe(true);
    expect(bypassInvokeScheduling({ channel: DL_VOICE_CALL_CHANNEL, args: [{ op: 'interrupt' }] })).toBe(true);
    expect(bypassInvokeScheduling({ channel: DL_VOICE_CALL_CHANNEL, args: [{ op: 'end' }] })).toBe(true);
    expect(bypassInvokeScheduling({ channel: DL_VOICE_CALL_CHANNEL, args: [{ op: 'audio' }] })).toBe(false);
  });

  it.each(['desktop', 'mobile'] as const)('resolves %s timeout budgets for voice call operations', (platform) => {
    expect(resolveRemoteInvokeTimeoutMs(DL_VOICE_CALL_CHANNEL, [{ op: 'start' }], platform)).toBe(
      REMOTE_VOICE_CALL_START_TIMEOUT_MS,
    );
    expect(resolveRemoteInvokeTimeoutMs(DL_VOICE_CALL_CHANNEL, [{ op: 'audio' }], platform)).toBe(
      REMOTE_VOICE_CALL_AUDIO_TIMEOUT_MS,
    );
    expect(resolveRemoteInvokeTimeoutMs(DL_VOICE_CALL_CHANNEL, [{ op: 'ping' }], platform)).toBe(
      REMOTE_VOICE_CALL_AUDIO_TIMEOUT_MS,
    );
    expect(resolveRemoteInvokeTimeoutMs(DL_VOICE_CALL_CHANNEL, [{ op: 'read-segment' }], platform)).toBe(45_000);
    expect(resolveRemoteInvokeTimeoutMs(DL_VOICE_CALL_CHANNEL, [{ op: 'preview-voice' }], platform)).toBe(45_000);
    expect(resolveRemoteInvokeTimeoutMs(DL_VOICE_CALL_CHANNEL, [{ op: 'probe' }], platform)).toBeUndefined();
  });

  it('accepts only bounded voice previews with a complete selection', () => {
    const speech = { mode: 'speech', providerId: 'xd', modelId: 'tts', protocol: 'openai', voice: 'alloy', speed: 1.25 };
    const realtime = {
      mode: 'realtime', providerId: 'relay', agent: 'pi', modelId: 'live', protocol: 'glm-realtime', voice: 'tongtong',
    };
    for (const selection of [speech, realtime]) {
      const request = { op: 'preview-voice', callId: 'p1', selection, text: '你好' };
      expect(parseRemoteVoiceCallRequest({ ...request, sessionId: 'task' })).toEqual(request);
      expect(parseRemoteVoiceCallRequest({ ...request, text: ' ' })).toBeNull();
      expect(parseRemoteVoiceCallRequest({ ...request, text: 'x'.repeat(257) })).toBeNull();
      expect(parseRemoteVoiceCallRequest({ ...request, callId: '' })).toBeNull();
      expect(parseRemoteVoiceCallRequest({ ...request, selection: { ...selection, modelId: '' } })).toBeNull();
      expect(parseRemoteVoiceCallRequest({ ...request, selection: { ...selection, voice: '' } })).toBeNull();
      expect(parseRemoteVoiceCallRequest({ ...request, selection: { ...selection, protocol: 'other' } })).toBeNull();
    }
    expect(parseRemoteVoiceCallRequest({ op: 'preview-voice', callId: 'p1', text: '你好' })).toBeNull();
  });

  it('validates and rejects malformed voice call requests', () => {
    const retained = { op: 'submit-turn', callId: 'c1', inputId: 'i1', text: '继续任务' };
    expect(parseRemoteVoiceCallRequest(retained)).toEqual(retained);
    expect(parseRemoteVoiceCallRequest({ ...retained, text: '' })).toBeNull();
    expect(parseRemoteVoiceCallRequest({ ...retained, text: 'x'.repeat(32_001) })).toBeNull();
    expect(parseRemoteVoiceCallRequest({ ...retained, inputId: '' })).toBeNull();
    expect(parseRemoteVoiceCallRequest({ op: 'probe', botId: 'bot-1', sessionId: 'sess-1' })).toEqual({
      op: 'probe',
      botId: 'bot-1',
      sessionId: 'sess-1',
    });
    expect(
      parseRemoteVoiceCallRequest({ op: 'start', callId: 'c1', botId: 'bot-1', sessionId: 'sess-1', locale: 'zh-CN' }),
    ).toEqual({
      op: 'start',
      callId: 'c1',
      botId: 'bot-1',
      sessionId: 'sess-1',
      locale: 'zh-CN',
    });
    expect(
      parseRemoteVoiceCallRequest({ op: 'audio', callId: 'c1', inputGeneration: 2, pcmBase64: 'AAAA' }),
    ).toEqual({
      op: 'audio',
      callId: 'c1',
      inputGeneration: 2,
      pcmBase64: 'AAAA',
    });
    expect(
      parseRemoteVoiceCallRequest({
        op: 'audio',
        callId: 'c1',
        inputGeneration: 0,
        pcmBase64: 'A'.repeat(REMOTE_VOICE_CALL_AUDIO_MAX_BASE64_CHARS + 1),
      }),
    ).toBeNull();
    expect(
      parseRemoteVoiceCallRequest({
        op: 'interrupt',
        callId: 'c1',
        position: { itemId: 'item-1', playedMs: 640 },
        throughResponse: 3,
      }),
    ).toEqual({
      op: 'interrupt',
      callId: 'c1',
      position: { itemId: 'item-1', playedMs: 640 },
      throughResponse: 3,
    });
    expect(parseRemoteVoiceCallRequest({ op: 'interrupt', callId: 'c1', position: { itemId: 'item-1', playedMs: -1 } })).toBeNull();
    expect(parseRemoteVoiceCallRequest({ op: 'get-settings', botId: 'bot-1' })).toEqual({
      op: 'get-settings',
      botId: 'bot-1',
    });
    expect(parseRemoteVoiceCallRequest({ op: 'get-settings', botId: '' })).toBeNull();
    expect(
      parseRemoteVoiceCallRequest({
        op: 'set-settings',
        botId: 'bot-1',
        selection: {
          mode: 'realtime',
          providerId: 'xd',
          modelId: 'cindy/realtime-pro',
          voice: 'cedar',
          protocol: 'openai-realtime',
        },
      }),
    ).toEqual({
      op: 'set-settings',
      botId: 'bot-1',
      selection: {
        mode: 'realtime',
        providerId: 'xd',
        modelId: 'cindy/realtime-pro',
        voice: 'cedar',
        protocol: 'openai-realtime',
      },
    });
    expect(
      parseRemoteVoiceCallRequest({
        op: 'set-settings',
        botId: 'bot-1',
        selection: {
          mode: 'realtime',
          providerId: 'openai-byok',
          agent: 'codex',
          modelId: 'gpt-realtime-2',
          voice: 'marin',
          protocol: 'openai-realtime',
        },
      }),
    ).toEqual({
      op: 'set-settings',
      botId: 'bot-1',
      selection: {
        mode: 'realtime',
        providerId: 'openai-byok',
        agent: 'codex',
        modelId: 'gpt-realtime-2',
        voice: 'marin',
        protocol: 'openai-realtime',
      },
    });
    expect(parseRemoteVoiceCallRequest({ op: 'set-settings', botId: 'bot-1', selection: null })).toEqual({
      op: 'set-settings',
      botId: 'bot-1',
      selection: null,
    });
    expect(
      parseRemoteVoiceCallRequest({
        op: 'set-settings',
        botId: 'bot-1',
        selection: {
          mode: 'realtime',
          providerId: 'xd',
          modelId: 'cindy/realtime-pro',
          voice: 'marin',
          protocol: 'openai-realtime',
          speed: 1.25,
        },
      }),
    ).toEqual({
      op: 'set-settings',
      botId: 'bot-1',
      selection: {
        mode: 'realtime',
        providerId: 'xd',
        modelId: 'cindy/realtime-pro',
        voice: 'marin',
        protocol: 'openai-realtime',
        speed: 1.25,
      },
    });
    const guided = {
      mode: 'realtime', providerId: 'xd', modelId: 'cindy/example',
      voice: '', protocol: 'openai-realtime', speed: 2,
    };
    expect(parseRemoteVoiceCallRequest({
      op: 'set-settings', botId: 'bot-1', selection: guided,
    })).toMatchObject({ selection: guided });
    expect(parseRemoteVoiceCallRequest({
      op: 'set-settings', botId: 'bot-1',
      selection: { ...guided, providerId: 'byok', agent: 'codex', voice: 'alloy' },
    })).toBeNull();
    expect(
      parseRemoteVoiceCallRequest({
        op: 'set-settings',
        botId: 'bot-1',
        selection: {
          mode: 'realtime',
          providerId: 'qwen-byok',
          agent: 'codex',
          modelId: 'qwen-audio-3.0-realtime-plus',
          voice: 'longanqian',
          protocol: 'qwen-audio-realtime',
          speed: 1.1,
        },
      }),
    ).toBeNull();
    expect(
      parseRemoteVoiceCallRequest({
        op: 'set-settings',
        botId: 'bot-1',
        selection: {
          mode: 'realtime',
          providerId: 'xd',
          agent: 'codex',
          modelId: 'cindy/realtime',
          voice: 'marin',
          protocol: 'openai-realtime',
        },
      }),
    ).toBeNull();
    expect(
      parseRemoteVoiceCallRequest({
        op: 'set-settings',
        botId: 'bot-1',
        selection: {
          mode: 'realtime',
          providerId: 'openai-byok',
          modelId: 'gpt-realtime-2',
          voice: 'marin',
          protocol: 'openai-realtime',
        },
      }),
    ).toBeNull();
    expect(parseRemoteVoiceCallRequest({ op: 'unknown', callId: 'c1' })).toBeNull();
  });

  it('validates push payloads including downlink audio chunks and reconnect notices', () => {
    expect(
      parseRemoteVoiceCallPushPayload({
        callId: 'c1',
        event: {
          type: 'realtime-audio-chunk',
          itemId: 'a1',
          seq: 0,
          pcmBase64: 'AAAA',
          sampleRate: 24000,
          done: false,
        },
      }),
    ).toEqual({
      callId: 'c1',
      event: {
        type: 'realtime-audio-chunk',
        itemId: 'a1',
        seq: 0,
        pcmBase64: 'AAAA',
        sampleRate: 24000,
        done: false,
      },
    });
    expect(
      parseRemoteVoiceCallPushPayload({
        callId: 'c1',
        event: { type: 'realtime-reconnecting', attempt: 1, maxAttempts: 3 },
      }),
    ).toEqual({
      callId: 'c1',
      event: { type: 'realtime-reconnecting', attempt: 1, maxAttempts: 3 },
    });
    expect(
      parseRemoteVoiceCallPushPayload({
        callId: 'c1',
        inputGeneration: 2,
        event: { type: 'realtime-model', serverModel: 'gpt-realtime-2-2026-09-01' },
      }),
    ).toEqual({
      callId: 'c1',
      inputGeneration: 2,
      event: { type: 'realtime-model', serverModel: 'gpt-realtime-2-2026-09-01' },
    });
    expect(
      parseRemoteVoiceCallPushPayload({ callId: 'c1', event: { type: 'realtime-model' } }),
    ).toEqual({ callId: 'c1', event: { type: 'realtime-model' } });
    expect(
      parseRemoteVoiceCallPushPayload({
        callId: 'c1',
        event: { type: 'realtime-model', serverModel: 5 },
      }),
    ).toBeNull();
    expect(parseRemoteVoiceCallPushPayload({ callId: '', event: { type: 'ended' } })).toBeNull();
    expect(
      parseRemoteVoiceCallPushPayload({
        callId: 'c1',
        event: { type: 'realtime-audio-chunk', itemId: 'a1', seq: -1, pcmBase64: '', sampleRate: 24000, done: true },
      }),
    ).toBeNull();
  });

  it('supports v2 ordinary-session calls, get-voices, finish-utterance, global settings, and companion overrides', () => {
    expect(parseRemoteVoiceCallRequest({ op: 'probe', sessionId: 'sess-1' })).toEqual({
      op: 'probe',
      sessionId: 'sess-1',
    });
    expect(parseRemoteVoiceCallRequest({ op: 'probe', botId: '', sessionId: 'sess-1' })).toBeNull();
    expect(parseRemoteVoiceCallRequest({ op: 'start', callId: 'c1', sessionId: 'sess-1' })).toEqual({
      op: 'start',
      callId: 'c1',
      sessionId: 'sess-1',
    });
    expect(parseRemoteVoiceCallRequest({ op: 'get-settings' })).toEqual({
      op: 'get-settings',
    });
    expect(parseRemoteVoiceCallRequest({ op: 'finish-utterance', callId: 'c1' })).toEqual({
      op: 'finish-utterance',
      callId: 'c1',
    });
    expect(isInteractiveInvoke(DL_VOICE_CALL_CHANNEL, [{ op: 'finish-utterance', callId: 'c1' }])).toBe(true);
    expect(
      parseRemoteVoiceCallRequest({
        op: 'get-voices',
        providerId: 'openai-byok',
        agent: 'codex',
        modelId: 'gpt-4o-mini-tts',
        protocol: 'openai',
      }),
    ).toEqual({
      op: 'get-voices',
      providerId: 'openai-byok',
      agent: 'codex',
      modelId: 'gpt-4o-mini-tts',
      protocol: 'openai',
    });
    expect(
      parseRemoteVoiceCallRequest({
        op: 'set-settings',
        scope: 'global',
        mode: 'speech',
        speechSelection: {
          mode: 'speech',
          providerId: 'openai-byok',
          agent: 'codex',
          modelId: 'gpt-4o-mini-tts',
          protocol: 'openai',
          voice: 'coral',
          speed: 1.1,
        },
        sentencePlayback: false,
      }),
    ).toEqual({
      op: 'set-settings',
      scope: 'global',
      mode: 'speech',
      speechSelection: {
        mode: 'speech',
        providerId: 'openai-byok',
        agent: 'codex',
        modelId: 'gpt-4o-mini-tts',
        protocol: 'openai',
        voice: 'coral',
        speed: 1.1,
      },
      sentencePlayback: false,
    });
    expect(
      parseRemoteVoiceCallRequest({
        op: 'set-settings',
        botId: 'bot-1',
        override: {
          mode: 'speech', speechVoice: 'nova', speechModelKey: 'openai-byok:gpt-4o-mini-tts',
          realtimeVoice: 'voice-1', realtimeProtocol: 'qwen-audio-realtime',
          realtimeModelKey: 'dashscope-qwen-realtime',
          speechProtocol: 'openai',
        },
      }),
    ).toEqual({
      op: 'set-settings',
      botId: 'bot-1',
      override: {
        mode: 'speech', speechVoice: 'nova', speechModelKey: 'openai-byok:gpt-4o-mini-tts',
        realtimeVoice: 'voice-1', realtimeProtocol: 'qwen-audio-realtime',
        realtimeModelKey: 'dashscope-qwen-realtime',
        speechProtocol: 'openai',
      },
    });
    expect(parseRemoteVoiceCallRequest({
      op: 'set-settings', botId: 'bot-1', override: { speechVoice: 'nova', speechProtocol: 'unknown' },
    })).toBeNull();
    expect(
      parseRemoteVoiceCallRequest({
        op: 'set-settings',
        botId: 'bot-1',
        override: null,
      }),
    ).toEqual({
      op: 'set-settings',
      botId: 'bot-1',
      override: null,
    });
    expect(
      parseRemoteVoiceCallRequest({
        op: 'set-settings',
        scope: 'global',
        openingGreeting: false,
        playInteractionSound: false,
      }),
    ).toEqual({
      op: 'set-settings',
      scope: 'global',
      openingGreeting: false,
      playInteractionSound: false,
    });
    expect(
      parseRemoteVoiceCallRequest({
        op: 'set-settings',
        scope: 'global',
        openingGreeting: null,
      }),
    ).toEqual({
      op: 'set-settings',
      scope: 'global',
      openingGreeting: null,
    });
    expect(
      parseRemoteVoiceCallRequest({
        op: 'set-settings',
        scope: 'global',
        playInteractionSound: null,
      }),
    ).toBeNull();
    expect(
      parseRemoteVoiceCallRequest({
        op: 'play-opening-greeting',
        callId: 'call-1',
      }),
    ).toEqual({
      op: 'play-opening-greeting',
      callId: 'call-1',
    });
    expect(
      parseRemoteVoiceCallRequest({
        op: 'play-opening-greeting',
        callId: '',
      }),
    ).toBeNull();
    expect(
      isInteractiveInvoke(DL_VOICE_CALL_CHANNEL, [{ op: 'play-opening-greeting', callId: 'call-1' }]),
    ).toBe(true);
  });
});
