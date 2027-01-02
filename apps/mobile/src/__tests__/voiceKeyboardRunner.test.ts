import { describe, expect, it, vi } from 'vitest';

vi.mock('expo-constants', () => ({
  default: {
    nativeAppVersion: '1.2.3',
    expoConfig: { version: '1.2.3' },
  },
}));
vi.mock('@/config/env', () => ({
  AUTH_REGION: 'global',
  VOICE_API_BASE_URL: 'https://voice.example.com/',
}));
vi.mock('@/auth/secureStorage', () => ({
  getSecureItem: vi.fn(async () => null),
  setSecureItem: vi.fn(async () => undefined),
  deleteSecureItem: vi.fn(async () => undefined),
}));
vi.mock('@/session/mobileVoiceDictionaryCache', () => ({
  readCachedMobileVoiceDictionary: vi.fn(() => []),
}));
vi.mock('@/session/mobileRealtimeAudio', () => ({
  startMobileRealtimeAudio: vi.fn(async () => async () => undefined),
}));

import type { MobileVoiceControllerSession } from '@/session/mobileVoiceController';
import { setMobileDebugSink } from '@/debug/mobileDebugLog';
import {
  consumePendingVoiceKeyboardArm,
  isVoiceKeyboardArmDeepLink,
  parseVoiceKeyboardCommand,
  receiveVoiceKeyboardArmDeepLink,
  type VoiceKeyboardState,
} from '@/voice-keyboard/protocol';
import {
  buildVoiceKeyboardTranslationPrompt,
  SwitchableVoiceKeyboardRefiner,
} from '@/voice-keyboard/translationPrompt';
import {
  VoiceKeyboardRunner,
  type VoiceKeyboardNativeBridge,
} from '@/voice-keyboard/voiceKeyboardRunner';

function createFakeNative(): {
  native: VoiceKeyboardNativeBridge;
  states: VoiceKeyboardState[];
  setArmedUntil: (value: number) => void;
  captureEvents: boolean[];
} {
  let armedUntil = 0;
  const states: VoiceKeyboardState[] = [];
  const captureEvents: boolean[] = [];
  const native: VoiceKeyboardNativeBridge = {
    armBackgroundAudio: vi.fn((seconds: number) => {
      armedUntil = 1_000_000 + seconds * 1000;
      return armedUntil;
    }),
    disarmBackgroundAudio: vi.fn(() => {
      armedUntil = 0;
    }),
    getArmedUntilMs: vi.fn(() => armedUntil),
    setAudioCaptureActive: vi.fn((active: boolean) => {
      captureEvents.push(active);
    }),
    publishState: vi.fn((json: string) => {
      states.push(JSON.parse(json) as VoiceKeyboardState);
      return true;
    }),
  };
  return {
    native,
    states,
    setArmedUntil: (value: number) => {
      armedUntil = value;
    },
    captureEvents,
  };
}

describe('voice-keyboard protocol', () => {
  it('parses valid commands and rejects malformed payloads', () => {
    expect(parseVoiceKeyboardCommand('not-json')).toBeNull();
    expect(parseVoiceKeyboardCommand(JSON.stringify({ id: '', action: 'start' }))).toBeNull();
    expect(parseVoiceKeyboardCommand(JSON.stringify({ id: '1', action: 'unknown' }))).toBeNull();

    const parsed = parseVoiceKeyboardCommand(JSON.stringify({
      id: 'cmd-1',
      action: 'stop',
      deliveryMode: 'translate',
      targetLanguage: 'en',
      contextBefore: 'Hello team',
      sentAtMs: 12345,
    }));
    expect(parsed).toEqual({
      id: 'cmd-1',
      action: 'stop',
      deliveryMode: 'translate',
      targetLanguage: 'en',
      contextBefore: 'Hello team',
      sentAtMs: 12345,
    });
  });

  it('recognizes CN, Global, and Dev arm deep links and buffers pending arm state', () => {
    expect(isVoiceKeyboardArmDeepLink('cindycn://voice-keyboard/arm')).toBe(true);
    expect(isVoiceKeyboardArmDeepLink('cindy://voice-keyboard/arm')).toBe(true);
    expect(isVoiceKeyboardArmDeepLink('cindydev://voice-keyboard/arm?src=kb')).toBe(true);
    expect(isVoiceKeyboardArmDeepLink('cindy://session/abc')).toBe(false);

    expect(receiveVoiceKeyboardArmDeepLink('cindycn://voice-keyboard/arm')).toBe(true);
    expect(consumePendingVoiceKeyboardArm()).toBe(true);
    expect(consumePendingVoiceKeyboardArm()).toBe(false);
  });
});

describe('SwitchableVoiceKeyboardRefiner', () => {
  it('uses server-supported promptVersion with translation instructions and accepts ZH-to-EN length expansion', async () => {
    const calls: Array<{
      user: { promptVersion?: string; context?: { userRefinementInstructions?: string } };
    }> = [];
    const client = {
      async requestJson<T>(input: { user: unknown }): Promise<T> {
        calls.push({
          user: input.user as {
            promptVersion?: string;
            context?: { userRefinementInstructions?: string };
          },
        });
        return {
          text: 'Let us ship the TestFlight voice keyboard build today so we can test translation.',
        } as T;
      },
    };
    const refiner = new SwitchableVoiceKeyboardRefiner(
      { client, model: 'auto' },
      'refine',
      'auto',
    );
    refiner.setDelivery('translate', 'en');

    const result = await refiner.refine({
      text: '今天测翻译输入法效果',
      runId: 'run-1',
      segmentIds: ['seg-1'],
    });

    expect(result.accepted).toBe(true);
    expect(result.refinedText).toBe(
      'Let us ship the TestFlight voice keyboard build today so we can test translation.',
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.user.promptVersion).toBe('dictation-refinement.zh.v20');
    expect(calls[0]?.user.context?.userRefinementInstructions).toBe(
      buildVoiceKeyboardTranslationPrompt('en'),
    );
  });
});

describe('VoiceKeyboardRunner', () => {
  it('switches from default refine to right-swipe translate on stop and commits final text', async () => {
    const { native, states, captureEvents } = createFakeNative();
    let capturedOptions: Parameters<typeof import('@/session/mobileVoiceController').createMobileVoiceControllerSession>[0] | undefined;

    let stopOptionsReceived: Parameters<MobileVoiceControllerSession['stop']>[0];
    const fakeSession: MobileVoiceControllerSession = {
      start: vi.fn(async () => {
        capturedOptions?.onLiveTranscript?.({ settled: '今天把翻译输入法', pending: '发测试版', source: 'cloud' });
        capturedOptions?.onAudioLevel?.(0.62);
      }),
      stop: vi.fn(async (stopOptions) => {
        stopOptionsReceived = stopOptions;
        capturedOptions?.onTimelineEvent?.({
          type: 'submitted',
          runId: 'run-1',
          at: 1_002_000,
          text: '今天把翻译输入法发测试版',
          source: 'stable',
        });
        const refiner = capturedOptions?.refiner as SwitchableVoiceKeyboardRefiner | undefined;
        expect(refiner?.getDeliveryMode()).toBe('translate');
        expect(refiner?.getTargetLanguage()).toBe('en');
        vi.spyOn(refiner!, 'refine').mockResolvedValueOnce({
          accepted: true,
          sourceSegmentIds: ['utt-1'],
          basedOnText: '今天把翻译输入法发测试版',
          refinedText: 'Ship the translation keyboard to TestFlight today.',
          elapsedMs: 120,
        });
        return '今天把翻译输入法发测试版。';
      }),
      cancel: vi.fn(async () => undefined),
      currentDraft: vi.fn(() => ''),
    };

    const runner = new VoiceKeyboardRunner({
      native,
      isAuthenticated: () => true,
      getAccessToken: async () => 'token',
      refreshAccessToken: async () => 'token',
      apiFetch: vi.fn(),
      createSession: (options) => {
        capturedOptions = options;
        return fakeSession;
      },
      now: () => 1_000_000,
    });

    await runner.handleCommand({
      id: 'utt-1',
      action: 'start',
      deliveryMode: 'refine',
      targetLanguage: 'auto',
      contextBefore: 'Hi team, ',
      sentAtMs: 1_000_000,
    });

    await runner.handleCommand({
      id: 'utt-1',
      action: 'stop',
      deliveryMode: 'translate',
      targetLanguage: 'en',
      sentAtMs: 1_002_000,
    });

    expect(stopOptionsReceived).toEqual({ refinementDeadlineMs: 0 });
    expect(captureEvents).toEqual([true, false]);
    expect(states.some((s) => s.phase === 'listening' && s.settled === '今天把翻译输入法')).toBe(true);
    expect(states.some((s) => s.phase === 'translating')).toBe(true);
    const committed = states.at(-1);
    expect(committed?.phase).toBe('committed');
    expect(committed?.finalText).toBe('Ship the translation keyboard to TestFlight today.');
    expect(committed?.finalMode).toBe('translate');
  });

  it('keeps live pause refinement intact when delivery mode and target language stay unchanged on stop', async () => {
    const { native, states } = createFakeNative();
    let stopArgsCount = -1;
    const fakeSession: MobileVoiceControllerSession = {
      start: vi.fn(async () => undefined),
      stop: vi.fn(async (...args) => {
        stopArgsCount = args.length;
        return 'Ship the translation keyboard to TestFlight today.';
      }),
      cancel: vi.fn(async () => undefined),
      currentDraft: vi.fn(() => ''),
    };

    const runner = new VoiceKeyboardRunner({
      native,
      isAuthenticated: () => true,
      getAccessToken: async () => 'token',
      refreshAccessToken: async () => 'token',
      apiFetch: vi.fn(),
      createSession: () => fakeSession,
      now: () => 1_000_000,
    });

    await runner.handleCommand({
      id: 'utt-keep',
      action: 'start',
      deliveryMode: 'translate',
      targetLanguage: 'en',
      sentAtMs: 1_000_000,
    });
    await runner.handleCommand({
      id: 'utt-keep',
      action: 'stop',
      deliveryMode: 'translate',
      targetLanguage: 'en',
      sentAtMs: 1_002_000,
    });

    expect(stopArgsCount).toBe(0);
    expect(states.at(-1)?.phase).toBe('committed');
    expect(states.at(-1)?.finalText).toBe('Ship the translation keyboard to TestFlight today.');
  });

  it('translates existing input text without starting microphone capture', async () => {
    const { native, states, captureEvents } = createFakeNative();
    const sseBody = [
      `data: ${JSON.stringify({ choices: [{ delta: { content: JSON.stringify({ text: 'Could we push the release to tomorrow?' }) } }] })}`,
      '',
      'data: [DONE]',
      '',
    ].join('\n');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(sseBody, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
    );
    try {
      const fakeContext = {
        createAsrConnection: vi.fn(async () => ({
          websocketUrl: 'wss://voice.example.com/asr',
          authorizationToken: 'ticket',
        })),
        createRefinerTarget: vi.fn(async () => ({
          url: 'https://voice.example.com/api/voice/sessions/s1/refine?provider=auto',
          authorization: 'Bearer token',
        })),
        refineRequestBudget: vi.fn(() => ({ sessionKey: 's1', limit: 6 })),
        maxSessionMs: vi.fn(() => 180_000),
      };
      const runner = new VoiceKeyboardRunner({
        native,
        isAuthenticated: () => true,
        getAccessToken: async () => 'token',
        refreshAccessToken: async () => 'token',
        apiFetch: vi.fn(),
        createVoiceContext: () => fakeContext as never,
        now: () => 1_000_000,
      });

      await runner.handleCommand({
        id: 'utt-text',
        action: 'translate_text',
        deliveryMode: 'translate',
        targetLanguage: 'en',
        textToTranslate: '我们能不能把发布推迟到明天',
        sentAtMs: 1_000_000,
      });

      expect(captureEvents).toEqual([]);
      expect(states.some((s) => s.phase === 'translating')).toBe(true);
      expect(states.at(-1)?.phase).toBe('committed');
      expect(states.at(-1)?.finalText).toBe('Could we push the release to tomorrow?');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('publishes error when user is signed out', async () => {
    const { native, states } = createFakeNative();
    const runner = new VoiceKeyboardRunner({
      native,
      isAuthenticated: () => false,
      getAccessToken: async () => null,
      refreshAccessToken: async () => null,
      apiFetch: vi.fn(),
      now: () => 1_000_000,
    });

    await runner.handleCommand({
      id: 'utt-unauth',
      action: 'start',
      deliveryMode: 'refine',
      targetLanguage: 'auto',
      sentAtMs: 1_000_000,
    });

    expect(states.at(-1)?.phase).toBe('error');
    expect(states.at(-1)?.errorMessage).toContain('sign in');
  });

  it('cancels active capture cleanly and disarms capture flag', async () => {
    const { native, states, captureEvents } = createFakeNative();
    const cancelSpy = vi.fn(async () => undefined);
    const fakeSession: MobileVoiceControllerSession = {
      start: vi.fn(async () => undefined),
      stop: vi.fn(async () => ''),
      cancel: cancelSpy,
      currentDraft: vi.fn(() => ''),
    };

    const runner = new VoiceKeyboardRunner({
      native,
      isAuthenticated: () => true,
      getAccessToken: async () => 'token',
      refreshAccessToken: async () => 'token',
      apiFetch: vi.fn(),
      createSession: () => fakeSession,
      now: () => 1_000_000,
    });

    await runner.handleCommand({
      id: 'utt-cancel',
      action: 'start',
      deliveryMode: 'refine',
      targetLanguage: 'auto',
      sentAtMs: 1_000_000,
    });
    await runner.handleCommand({
      id: 'utt-cancel',
      action: 'cancel',
      deliveryMode: 'refine',
      targetLanguage: 'auto',
      sentAtMs: 1_001_000,
    });

    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(captureEvents).toEqual([true, false]);
    expect(states.at(-1)?.phase).toBe('idle');
  });

  it('cancels the session handle when onError fires during an active capture', async () => {
    const { native, states, captureEvents } = createFakeNative();
    let onErrorCb: ((message: string) => void) | undefined;
    const cancelSpy = vi.fn(async () => undefined);
    const fakeSession: MobileVoiceControllerSession = {
      start: vi.fn(async () => undefined),
      stop: vi.fn(async () => ''),
      cancel: cancelSpy,
      currentDraft: vi.fn(() => ''),
    };

    const runner = new VoiceKeyboardRunner({
      native,
      isAuthenticated: () => true,
      getAccessToken: async () => 'token',
      refreshAccessToken: async () => 'token',
      apiFetch: vi.fn(),
      createSession: (options) => {
        onErrorCb = options.onError;
        return fakeSession;
      },
      now: () => 1_000_000,
    });

    await runner.handleCommand({
      id: 'utt-err',
      action: 'start',
      deliveryMode: 'refine',
      targetLanguage: 'auto',
      sentAtMs: 1_000_000,
    });
    onErrorCb?.('ASR connection failed');
    await Promise.resolve();
    await Promise.resolve();

    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(captureEvents).toEqual([true, false]);
    expect(states.at(-1)?.phase).toBe('error');
    expect(states.at(-1)?.errorMessage).toBe('ASR connection failed');
  });

  it('ignores stale stop completions after cancel and a new utterance start', async () => {
    const { native, states, captureEvents } = createFakeNative();
    let resolveSlowStop!: (text: string) => void;
    const firstCancelSpy = vi.fn(async () => undefined);
    const firstSession: MobileVoiceControllerSession = {
      start: vi.fn(async () => undefined),
      stop: vi.fn(() => new Promise<string>((resolve) => {
        resolveSlowStop = resolve;
      })),
      cancel: firstCancelSpy,
      currentDraft: vi.fn(() => ''),
    };
    const secondSession: MobileVoiceControllerSession = {
      start: vi.fn(async () => undefined),
      stop: vi.fn(async () => 'Second utterance'),
      cancel: vi.fn(async () => undefined),
      currentDraft: vi.fn(() => ''),
    };
    const sessions = [firstSession, secondSession];

    const runner = new VoiceKeyboardRunner({
      native,
      isAuthenticated: () => true,
      getAccessToken: async () => 'token',
      refreshAccessToken: async () => 'token',
      apiFetch: vi.fn(),
      createSession: () => sessions.shift()!,
      now: () => 1_000_000,
    });

    await runner.handleCommand({
      id: 'utt-slow',
      action: 'start',
      deliveryMode: 'refine',
      targetLanguage: 'auto',
      sentAtMs: 1_000_000,
    });
    const slowStopPromise = runner.handleCommand({
      id: 'utt-slow',
      action: 'stop',
      deliveryMode: 'refine',
      targetLanguage: 'auto',
      sentAtMs: 1_001_000,
    });
    await runner.handleCommand({
      id: 'utt-slow',
      action: 'cancel',
      deliveryMode: 'refine',
      targetLanguage: 'auto',
      sentAtMs: 1_002_000,
    });
    await runner.handleCommand({
      id: 'utt-next',
      action: 'start',
      deliveryMode: 'refine',
      targetLanguage: 'auto',
      sentAtMs: 1_003_000,
    });

    resolveSlowStop('Stale first utterance');
    await slowStopPromise;

    expect(firstCancelSpy).toHaveBeenCalledTimes(1);
    expect(captureEvents).toEqual([true, false, true]);
    expect(states.some((s) => s.commandId === 'utt-slow' && s.phase === 'committed')).toBe(false);
    expect(states.at(-1)?.commandId).toBe('utt-next');
    expect(states.at(-1)?.phase).toBe('listening');
  });

  it('resumes background keep-alive via onReadyForEndCue before slow refinement finishes', async () => {
    const { native, states, captureEvents } = createFakeNative();
    let onReadyForEndCue: (() => void) | undefined;
    let resolveStop!: (text: string) => void;
    const fakeSession: MobileVoiceControllerSession = {
      start: vi.fn(async () => undefined),
      stop: vi.fn(() => {
        onReadyForEndCue?.();
        return new Promise<string>((resolve) => {
          resolveStop = resolve;
        });
      }),
      cancel: vi.fn(async () => undefined),
      currentDraft: vi.fn(() => ''),
    };

    const runner = new VoiceKeyboardRunner({
      native,
      isAuthenticated: () => true,
      getAccessToken: async () => 'token',
      refreshAccessToken: async () => 'token',
      apiFetch: vi.fn(),
      createSession: (options) => {
        onReadyForEndCue = options.onReadyForEndCue;
        return fakeSession;
      },
      now: () => 1_000_000,
    });

    await runner.handleCommand({
      id: 'utt-keepalive',
      action: 'start',
      deliveryMode: 'refine',
      targetLanguage: 'auto',
      sentAtMs: 1_000_000,
    });
    const stopPromise = runner.handleCommand({
      id: 'utt-keepalive',
      action: 'stop',
      deliveryMode: 'refine',
      targetLanguage: 'auto',
      sentAtMs: 1_001_000,
    });

    expect(captureEvents).toEqual([true, false]);
    resolveStop('Done after slow refine');
    await stopPromise;

    expect(captureEvents).toEqual([true, false]);
    expect(states.at(-1)?.phase).toBe('committed');
    expect(states.at(-1)?.finalText).toBe('Done after slow refine');
  });

  it('falls back to raw transcript and logs controlled diagnostics when mode-switch refinement fails or times out', async () => {
    const { native, states } = createFakeNative();
    const debugEntries: Array<{ level: string; scope: string; args: unknown[] }> = [];
    setMobileDebugSink((level, scope, args) => {
      debugEntries.push({ level, scope, args });
    });
    let currentRefiner: SwitchableVoiceKeyboardRefiner | undefined;
    let mode: 'reject' | 'stall' = 'reject';
    const fakeSession: MobileVoiceControllerSession = {
      start: vi.fn(async () => undefined),
      stop: vi.fn(async () => {
        if (mode === 'reject') {
          vi.spyOn(currentRefiner!, 'refine').mockRejectedValueOnce(new Error('Refiner failed with status 503'));
        } else {
          vi.spyOn(currentRefiner!, 'refine').mockImplementationOnce(
            () => new Promise(() => undefined),
          );
        }
        return '今天把语音输入法发测试版';
      }),
      cancel: vi.fn(async () => undefined),
      currentDraft: vi.fn(() => ''),
    };

    try {
      const runner = new VoiceKeyboardRunner({
        native,
        isAuthenticated: () => true,
        getAccessToken: async () => 'token',
        refreshAccessToken: async () => 'token',
        apiFetch: vi.fn(),
        createSession: (options) => {
          currentRefiner = options.refiner as SwitchableVoiceKeyboardRefiner;
          return fakeSession;
        },
        refinementIdleTimeoutMs: 25,
        now: () => 1_000_000,
      });

      await runner.handleCommand({
        id: 'utt-503',
        action: 'start',
        deliveryMode: 'refine',
        targetLanguage: 'auto',
        sentAtMs: 1_000_000,
      });
      await runner.handleCommand({
        id: 'utt-503',
        action: 'stop',
        deliveryMode: 'translate',
        targetLanguage: 'en',
        sentAtMs: 1_001_000,
      });

      expect(states.at(-1)?.phase).toBe('committed');
      expect(states.at(-1)?.finalText).toBe('今天把语音输入法发测试版');

      mode = 'stall';
      await runner.handleCommand({
        id: 'utt-stall',
        action: 'start',
        deliveryMode: 'refine',
        targetLanguage: 'auto',
        sentAtMs: 1_002_000,
      });
      await runner.handleCommand({
        id: 'utt-stall',
        action: 'stop',
        deliveryMode: 'translate',
        targetLanguage: 'en',
        sentAtMs: 1_003_000,
      });

      expect(states.at(-1)?.phase).toBe('committed');
      expect(states.at(-1)?.finalText).toBe('今天把语音输入法发测试版');

      const fallbackLogs = debugEntries.filter(
        (entry) => entry.scope === 'voice' && entry.args[0] === 'voice_keyboard_mode_switch_refine_fallback',
      );
      expect(fallbackLogs).toHaveLength(2);
      expect(fallbackLogs[0]?.level).toBe('warn');
      expect(fallbackLogs[0]?.args[1]).toEqual({
        stage: 'mode_switch_refine',
        code: 'http_503',
        deliveryMode: 'translate',
        targetLanguage: 'en',
      });
      expect(fallbackLogs[1]?.args[1]).toEqual({
        stage: 'mode_switch_refine',
        code: 'refine_idle_timeout',
        deliveryMode: 'translate',
        targetLanguage: 'en',
      });
      expect(JSON.stringify(fallbackLogs)).not.toContain('今天把语音输入法发测试版');
    } finally {
      setMobileDebugSink(undefined);
    }
  });

  it('cancels an in-flight start while previous session cleanup is awaiting', async () => {
    const { native, states, captureEvents } = createFakeNative();
    let resolveFirstCancel!: () => void;
    const firstSession: MobileVoiceControllerSession = {
      start: vi.fn(async () => undefined),
      stop: vi.fn(async () => ''),
      cancel: vi.fn(() => new Promise<void>((resolve) => {
        resolveFirstCancel = resolve;
      })),
      currentDraft: vi.fn(() => ''),
    };
    const secondStartSpy = vi.fn(async () => undefined);
    const secondSession: MobileVoiceControllerSession = {
      start: secondStartSpy,
      stop: vi.fn(async () => ''),
      cancel: vi.fn(async () => undefined),
      currentDraft: vi.fn(() => ''),
    };
    const createSession = vi.fn()
      .mockReturnValueOnce(firstSession)
      .mockReturnValueOnce(secondSession);

    const runner = new VoiceKeyboardRunner({
      native,
      isAuthenticated: () => true,
      getAccessToken: async () => 'token',
      refreshAccessToken: async () => 'token',
      apiFetch: vi.fn(),
      createSession,
      now: () => 1_000_000,
    });

    await runner.handleCommand({
      id: 'utt-first',
      action: 'start',
      deliveryMode: 'refine',
      targetLanguage: 'auto',
      sentAtMs: 1_000_000,
    });
    const supersedingStart = runner.handleCommand({
      id: 'utt-second',
      action: 'start',
      deliveryMode: 'refine',
      targetLanguage: 'auto',
      sentAtMs: 1_001_000,
    });
    await runner.handleCommand({
      id: 'utt-second',
      action: 'cancel',
      deliveryMode: 'refine',
      targetLanguage: 'auto',
      sentAtMs: 1_002_000,
    });

    resolveFirstCancel();
    await supersedingStart;

    expect(createSession).toHaveBeenCalledTimes(1);
    expect(secondStartSpy).not.toHaveBeenCalled();
    expect(captureEvents).toEqual([true, false]);
    expect(states.at(-1)?.phase).toBe('idle');
  });

  it('aborts an in-flight superseding start when stop arrives during previous session cleanup', async () => {
    const { native, states, captureEvents } = createFakeNative();
    let resolveFirstCancel!: () => void;
    const firstSession: MobileVoiceControllerSession = {
      start: vi.fn(async () => undefined),
      stop: vi.fn(async () => ''),
      cancel: vi.fn(() => new Promise<void>((resolve) => {
        resolveFirstCancel = resolve;
      })),
      currentDraft: vi.fn(() => ''),
    };
    const secondStartSpy = vi.fn(async () => undefined);
    const secondSession: MobileVoiceControllerSession = {
      start: secondStartSpy,
      stop: vi.fn(async () => ''),
      cancel: vi.fn(async () => undefined),
      currentDraft: vi.fn(() => ''),
    };
    const createSession = vi.fn()
      .mockReturnValueOnce(firstSession)
      .mockReturnValueOnce(secondSession);

    const runner = new VoiceKeyboardRunner({
      native,
      isAuthenticated: () => true,
      getAccessToken: async () => 'token',
      refreshAccessToken: async () => 'token',
      apiFetch: vi.fn(),
      createSession,
      now: () => 1_000_000,
    });

    await runner.handleCommand({
      id: 'utt-first',
      action: 'start',
      deliveryMode: 'refine',
      targetLanguage: 'auto',
      sentAtMs: 1_000_000,
    });
    const supersedingStart = runner.handleCommand({
      id: 'utt-second',
      action: 'start',
      deliveryMode: 'refine',
      targetLanguage: 'auto',
      sentAtMs: 1_001_000,
    });
    await runner.handleCommand({
      id: 'utt-second',
      action: 'stop',
      deliveryMode: 'refine',
      targetLanguage: 'auto',
      sentAtMs: 1_002_000,
    });

    resolveFirstCancel();
    await supersedingStart;

    expect(createSession).toHaveBeenCalledTimes(1);
    expect(secondStartSpy).not.toHaveBeenCalled();
    expect(captureEvents).toEqual([true, false]);
    expect(states.at(-1)?.phase).toBe('idle');
    expect(states.at(-1)?.commandId).toBe('utt-second');
  });

  it('delivers salvaged transcript with notice when terminal ASR error occurs after recognition', async () => {
    const { native, states, captureEvents } = createFakeNative();
    let onDraftChangedCb: ((next: string) => void) | undefined;
    let onErrorCb: ((message: string) => void) | undefined;
    const cancelSpy = vi.fn(async () => undefined);
    const fakeSession: MobileVoiceControllerSession = {
      start: vi.fn(async () => undefined),
      stop: vi.fn(async () => ''),
      cancel: cancelSpy,
      currentDraft: vi.fn(() => ''),
    };

    const runner = new VoiceKeyboardRunner({
      native,
      isAuthenticated: () => true,
      getAccessToken: async () => 'token',
      refreshAccessToken: async () => 'token',
      apiFetch: vi.fn(),
      createSession: (options) => {
        onDraftChangedCb = options.onDraftChanged;
        onErrorCb = options.onError;
        return fakeSession;
      },
      now: () => 1_000_000,
    });

    await runner.handleCommand({
      id: 'utt-salvage',
      action: 'start',
      deliveryMode: 'refine',
      targetLanguage: 'auto',
      sentAtMs: 1_000_000,
    });
    onDraftChangedCb?.('今天下午三点开会');
    onErrorCb?.('语音连接中断，已保留识别内容');
    await Promise.resolve();
    await Promise.resolve();

    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(captureEvents).toEqual([true, false]);
    expect(states.at(-1)?.phase).toBe('committed');
    expect(states.at(-1)?.commandId).toBe('utt-salvage');
    expect(states.at(-1)?.finalText).toBe('今天下午三点开会');
    expect(states.at(-1)?.errorMessage).toBe('语音连接中断，已保留识别内容');

    await runner.handleCommand({
      id: 'utt-salvage',
      action: 'stop',
      deliveryMode: 'refine',
      targetLanguage: 'auto',
      sentAtMs: 1_001_000,
    });

    expect(states.at(-1)?.phase).toBe('committed');
    expect(states.at(-1)?.commandId).toBe('utt-salvage');
    expect(states.at(-1)?.finalText).toBe('今天下午三点开会');
    expect(states.at(-1)?.errorMessage).toBe('语音连接中断，已保留识别内容');
  });

  it('ignores stale stop and cancel commands for superseded utterances', async () => {
    const { native, states, captureEvents } = createFakeNative();
    const firstCancelSpy = vi.fn(async () => undefined);
    const secondCancelSpy = vi.fn(async () => undefined);
    const firstSession: MobileVoiceControllerSession = {
      start: vi.fn(async () => undefined),
      stop: vi.fn(async () => ''),
      cancel: firstCancelSpy,
      currentDraft: vi.fn(() => ''),
    };
    const secondSession: MobileVoiceControllerSession = {
      start: vi.fn(async () => undefined),
      stop: vi.fn(async () => 'Second utterance text'),
      cancel: secondCancelSpy,
      currentDraft: vi.fn(() => ''),
    };
    const createSession = vi.fn()
      .mockReturnValueOnce(firstSession)
      .mockReturnValueOnce(secondSession);

    const runner = new VoiceKeyboardRunner({
      native,
      isAuthenticated: () => true,
      getAccessToken: async () => 'token',
      refreshAccessToken: async () => 'token',
      apiFetch: vi.fn(),
      createSession,
      now: () => 1_000_000,
    });

    await runner.handleCommand({
      id: 'utt-old',
      action: 'start',
      deliveryMode: 'refine',
      targetLanguage: 'auto',
      sentAtMs: 1_000_000,
    });
    await runner.handleCommand({
      id: 'utt-new',
      action: 'start',
      deliveryMode: 'refine',
      targetLanguage: 'auto',
      sentAtMs: 1_001_000,
    });
    await runner.handleCommand({
      id: 'utt-old',
      action: 'stop',
      deliveryMode: 'refine',
      targetLanguage: 'auto',
      sentAtMs: 1_002_000,
    });
    await runner.handleCommand({
      id: 'utt-old',
      action: 'cancel',
      deliveryMode: 'refine',
      targetLanguage: 'auto',
      sentAtMs: 1_003_000,
    });

    expect(secondCancelSpy).not.toHaveBeenCalled();
    expect(states.at(-1)?.phase).toBe('listening');
    expect(states.at(-1)?.commandId).toBe('utt-new');

    await runner.handleCommand({
      id: 'utt-new',
      action: 'stop',
      deliveryMode: 'refine',
      targetLanguage: 'auto',
      sentAtMs: 1_004_000,
    });

    expect(captureEvents).toEqual([true, true, false]);
    expect(states.at(-1)?.phase).toBe('committed');
    expect(states.at(-1)?.finalText).toBe('Second utterance text');
  });

  it('cancels an orphaned listening capture when the keyboard lease expires', async () => {
    const { native, states, captureEvents, setArmedUntil } = createFakeNative();
    const cancelSpy = vi.fn(async () => undefined);
    const fakeSession: MobileVoiceControllerSession = {
      start: vi.fn(async () => undefined),
      stop: vi.fn(async () => ''),
      cancel: cancelSpy,
      currentDraft: vi.fn(() => ''),
    };

    const runner = new VoiceKeyboardRunner({
      native,
      isAuthenticated: () => true,
      getAccessToken: async () => 'token',
      refreshAccessToken: async () => 'token',
      apiFetch: vi.fn(),
      createSession: () => fakeSession,
      now: () => 1_000_000,
    });

    await runner.handleCommand({
      id: 'utt-orphan',
      action: 'start',
      deliveryMode: 'refine',
      targetLanguage: 'auto',
      sentAtMs: 1_000_000,
    });

    await runner.handleLeaseExpired();
    expect(cancelSpy).not.toHaveBeenCalled();
    expect(captureEvents).toEqual([true]);

    setArmedUntil(0);
    await runner.handleLeaseExpired();

    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(captureEvents).toEqual([true, false]);
    expect(states.at(-1)?.phase).toBe('idle');
    expect(states.at(-1)?.armedUntilMs).toBe(0);
  });

  it('requires microphone permission before arming and publishes unarmed state when denied', async () => {
    const { native, states } = createFakeNative();
    let granted = false;
    const ensureMicrophonePermission = vi.fn(async () => granted);

    const runner = new VoiceKeyboardRunner({
      native,
      isAuthenticated: () => true,
      getAccessToken: async () => 'token',
      refreshAccessToken: async () => 'token',
      apiFetch: vi.fn(),
      ensureMicrophonePermission,
      now: () => 1_000_000,
    });

    const deniedUntil = await runner.arm();
    expect(deniedUntil).toBe(0);
    expect(native.armBackgroundAudio).not.toHaveBeenCalled();
    expect(native.disarmBackgroundAudio).toHaveBeenCalledTimes(1);
    expect(states.at(-1)?.armedUntilMs).toBe(0);

    granted = true;
    const armedUntil = await runner.arm();
    expect(armedUntil).toBeGreaterThan(1_000_000);
    expect(native.armBackgroundAudio).toHaveBeenCalledTimes(1);
    expect(states.at(-1)?.armedUntilMs).toBe(armedUntil);
  });

  it('rejects expired queued start commands without arming or opening the microphone', async () => {
    const { native, states, captureEvents } = createFakeNative();
    const createSession = vi.fn();

    const runner = new VoiceKeyboardRunner({
      native,
      isAuthenticated: () => true,
      getAccessToken: async () => 'token',
      refreshAccessToken: async () => 'token',
      apiFetch: vi.fn(),
      createSession,
      maxStartCommandAgeMs: 5_000,
      now: () => 2_000_000,
    });

    await runner.handleCommand({
      id: 'utt-stale',
      action: 'start',
      deliveryMode: 'refine',
      targetLanguage: 'auto',
      sentAtMs: 1_900_000,
    });

    expect(createSession).not.toHaveBeenCalled();
    expect(native.armBackgroundAudio).not.toHaveBeenCalled();
    expect(captureEvents).toEqual([]);
    expect(states.at(-1)?.phase).toBe('idle');
    expect(states.at(-1)?.commandId).toBe('utt-stale');
  });

  it('aborts startup and retries undelivered terminal state with throttled diagnostics when publishState fails', async () => {
    const { native, states, captureEvents } = createFakeNative();
    const debugEntries: Array<{ level: string; scope: string; args: unknown[] }> = [];
    setMobileDebugSink((level, scope, args) => {
      debugEntries.push({ level, scope, args });
    });
    let allowPublish = false;
    (native.publishState as ReturnType<typeof vi.fn>).mockImplementation((json: string) => {
      if (!allowPublish) return false;
      states.push(JSON.parse(json) as VoiceKeyboardState);
      return true;
    });
    const startSpy = vi.fn(async () => undefined);
    const fakeSession: MobileVoiceControllerSession = {
      start: startSpy,
      stop: vi.fn(async () => '重要交付文本'),
      cancel: vi.fn(async () => undefined),
      currentDraft: vi.fn(() => ''),
    };
    let currentTime = 1_000_000;

    try {
      const runner = new VoiceKeyboardRunner({
        native,
        isAuthenticated: () => true,
        getAccessToken: async () => 'token',
        refreshAccessToken: async () => 'token',
        apiFetch: vi.fn(),
        createSession: () => fakeSession,
        now: () => currentTime,
      });

      await runner.handleCommand({
        id: 'utt-write-fail-start',
        action: 'start',
        deliveryMode: 'refine',
        targetLanguage: 'auto',
        sentAtMs: currentTime,
      });

      expect(startSpy).not.toHaveBeenCalled();
      expect(captureEvents).toEqual([true, false]);

      allowPublish = true;
      currentTime += 1_000;
      await runner.handleCommand({
        id: 'utt-retry-commit',
        action: 'start',
        deliveryMode: 'refine',
        targetLanguage: 'auto',
        sentAtMs: currentTime,
      });

      allowPublish = false;
      currentTime += 6_000;
      await runner.handleCommand({
        id: 'utt-retry-commit',
        action: 'stop',
        deliveryMode: 'refine',
        targetLanguage: 'auto',
        sentAtMs: currentTime,
      });

      expect(states.some((s) => s.phase === 'committed')).toBe(false);

      allowPublish = true;
      currentTime += 500;
      await runner.handleCommand({
        id: 'ping-recover',
        action: 'ping',
        deliveryMode: 'refine',
        targetLanguage: 'auto',
        sentAtMs: currentTime,
      });

      expect(states.at(-1)?.phase).toBe('committed');
      expect(states.at(-1)?.commandId).toBe('utt-retry-commit');
      expect(states.at(-1)?.finalText).toBe('重要交付文本');

      const publishLogs = debugEntries.filter(
        (entry) => entry.scope === 'voice' && entry.args[0] === 'voice_keyboard_state_publish_failed',
      );
      expect(publishLogs).toHaveLength(2);
      expect(JSON.stringify(publishLogs)).not.toContain('重要交付文本');
    } finally {
      setMobileDebugSink(undefined);
    }
  });

  it('cancels and awaits an active recording when disarming the voice channel', async () => {
    const { native, states, captureEvents } = createFakeNative();
    let resolveCancel!: () => void;
    let capturedOnDraftChanged: ((text: string) => void) | undefined;
    const cancelSpy = vi.fn(() => new Promise<void>((resolve) => {
      resolveCancel = resolve;
    }));
    const fakeSession: MobileVoiceControllerSession = {
      start: vi.fn(async () => undefined),
      stop: vi.fn(async () => ''),
      cancel: cancelSpy,
      currentDraft: vi.fn(() => '正在说的话'),
    };

    const runner = new VoiceKeyboardRunner({
      native,
      isAuthenticated: () => true,
      getAccessToken: async () => 'token',
      refreshAccessToken: async () => 'token',
      apiFetch: vi.fn(),
      createSession: (deps) => {
        capturedOnDraftChanged = deps.onDraftChanged;
        return fakeSession;
      },
      now: () => 1_000_000,
    });

    await runner.handleCommand({
      id: 'utt-disarm-active',
      action: 'start',
      deliveryMode: 'refine',
      targetLanguage: 'auto',
      sentAtMs: 1_000_000,
    });
    expect(captureEvents).toEqual([true]);

    const disarmPromise = runner.disarm();
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(native.disarmBackgroundAudio).toHaveBeenCalledTimes(1);
    expect(captureEvents).toEqual([true]);

    capturedOnDraftChanged?.('不应再广播的迟到草稿');
    expect(states.some((s) => s.pending === '不应再广播的迟到草稿')).toBe(false);

    resolveCancel();
    await disarmPromise;

    expect(captureEvents).toEqual([true, false]);
    expect(states.at(-1)?.phase).toBe('idle');
    expect(states.at(-1)?.commandId).toBe('utt-disarm-active');
    expect(states.at(-1)?.armedUntilMs).toBe(0);
  });
});
