import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AsrEvent } from '@cindy/voice-input-core';

const outboundFetchMock = vi.hoisted(() => vi.fn());
vi.mock('../../maker-host/outbound-fetch.desktop.js', () => ({
  outboundFetch: (...args: unknown[]) => outboundFetchMock(...args),
}));

const reportKeyRejectedMock = vi.hoisted(() => vi.fn());
vi.mock('../../model-access/gatewayKeyRejection.js', () => ({
  reportCindyGatewayKeyRejected: reportKeyRejectedMock,
}));

import {
  OpenAiCompatibleTranscriptionProvider,
  transcribeOpenAiCompatibleAudioFile,
} from '../OpenAiCompatibleTranscriptionProvider.js';
import {
  classifyVoiceInputConnectionTestError,
  runVoiceInputConnectionTest,
} from '../voiceInputConnectionTest.js';

describe('OpenAiCompatibleTranscriptionProvider', () => {
  afterEach(() => {
    outboundFetchMock.mockReset();
    reportKeyRejectedMock.mockReset();
  });

  it('sends WAV multipart audio with OpenAI language code and dictionary prompt, and emits stable text', async () => {
    let requestUrl = '';
    let requestInit: RequestInit | undefined;
    outboundFetchMock.mockImplementation(async (url: string | URL | Request, init?: RequestInit) => {
      requestUrl = String(url);
      requestInit = init;
      return new Response(JSON.stringify({ text: '  你好 PostgreSQL  ' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const events: AsrEvent[] = [];
    const provider = new OpenAiCompatibleTranscriptionProvider({
      endpointUrl: 'https://asr.example.test/proxy/v1/audio/transcriptions',
      apiKey: 'sk-byok-secret',
      model: 'whisper-1',
      sourceLanguage: 'zh-CN',
      recognitionHints: {
        hotwords: ['PostgreSQL', 'Speaches'],
        recentContext: ['should not leak full sentence'],
      },
    });
    provider.onEvent((event) => events.push(event));

    await provider.start();
    provider.appendAudio(new ArrayBuffer(3200));
    await provider.flushAudio();

    const form = requestInit?.body as FormData;
    expect(requestUrl).toBe('https://asr.example.test/proxy/v1/audio/transcriptions');
    expect(requestInit?.redirect).toBe('error');
    expect(requestInit?.method).toBe('POST');
    expect(requestInit?.headers).toEqual({ Authorization: 'Bearer sk-byok-secret' });
    expect(form.get('model')).toBe('whisper-1');
    expect(form.get('language')).toBe('zh');
    expect(form.get('prompt')).toBe('PostgreSQL, Speaches');
    const file = form.get('file') as File;
    expect(file).toBeInstanceOf(Blob);
    expect(file.name).toBe('dictation.wav');
    const wavHeader = Buffer.from(await file.arrayBuffer()).subarray(0, 4).toString('ascii');
    expect(wavHeader).toBe('RIFF');
    expect(events).toContainEqual(expect.objectContaining({ type: 'stable', text: '你好 PostgreSQL' }));
    expect(reportKeyRejectedMock).not.toHaveBeenCalled();
  });

  it('omits language field when sourceLanguage is auto', async () => {
    let requestInit: RequestInit | undefined;
    outboundFetchMock.mockImplementation(async (_url: string | URL | Request, init?: RequestInit) => {
      requestInit = init;
      return new Response(JSON.stringify({ text: 'hello' }), { status: 200 });
    });

    const text = await transcribeOpenAiCompatibleAudioFile({
      endpointUrl: 'https://asr.example.test/v1/audio/transcriptions',
      apiKey: 'sk-byok',
      model: 'gpt-4o-mini-transcribe',
      sourceLanguage: 'auto',
      bytes: Buffer.from('wav-bytes'),
      mimeType: 'audio/wav',
      fileName: 'dictation.wav',
    });

    const form = requestInit?.body as FormData;
    expect(text).toBe('hello');
    expect(form.get('language')).toBeNull();
    expect(form.get('prompt')).toBeNull();
  });

  it('allows unauthenticated requests only on loopback URLs and omits Authorization header', async () => {
    let requestInit: RequestInit | undefined;
    outboundFetchMock.mockImplementation(async (_url: string | URL | Request, init?: RequestInit) => {
      requestInit = init;
      return new Response(JSON.stringify({ text: 'local whisper' }), { status: 200 });
    });

    const text = await transcribeOpenAiCompatibleAudioFile({
      endpointUrl: 'http://127.0.0.1:8000/v1/audio/transcriptions',
      apiKey: null,
      allowUnauthenticated: true,
      model: 'Systran/faster-whisper-small',
      bytes: Buffer.from('wav-bytes'),
    });

    expect(text).toBe('local whisper');
    expect(requestInit?.headers).toEqual({});

    await expect(transcribeOpenAiCompatibleAudioFile({
      endpointUrl: 'https://remote.example.test/v1/audio/transcriptions',
      apiKey: null,
      allowUnauthenticated: true,
      model: 'whisper-1',
      bytes: Buffer.from('wav-bytes'),
    })).rejects.toThrow(/API key is required/i);
    expect(outboundFetchMock).toHaveBeenCalledTimes(1);
  });

  it('never reports Cindy gateway key rejection on HTTP 401 and redacts echoed key', async () => {
    outboundFetchMock.mockResolvedValue(new Response(
      JSON.stringify({ error: { message: 'Invalid key sk-byok-secret-value' } }),
      { status: 401 },
    ));

    let caught: unknown;
    try {
      await transcribeOpenAiCompatibleAudioFile({
        endpointUrl: 'https://asr.example.test/v1/audio/transcriptions',
        apiKey: 'sk-byok-secret-value',
        model: 'whisper-1',
        bytes: Buffer.from('wav-bytes'),
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).not.toContain('sk-byok-secret-value');
    expect(classifyVoiceInputConnectionTestError(caught)).toBe('authentication-failed');
    expect(reportKeyRejectedMock).not.toHaveBeenCalled();
  });

  it('keeps the request timeout active while reading the response body', async () => {
    vi.useFakeTimers();
    const body = Promise.withResolvers<string>();
    outboundFetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
      init.signal?.addEventListener('abort', () => body.reject(init.signal?.reason), { once: true });
      return { ok: true, text: () => body.promise };
    });
    try {
      const result = transcribeOpenAiCompatibleAudioFile({
        endpointUrl: 'https://asr.example.test/v1/audio/transcriptions',
        apiKey: 'sk-byok',
        model: 'whisper-1',
        bytes: Buffer.from('wav-bytes'),
        timeoutMs: 100,
      }).catch(classifyVoiceInputConnectionTestError);

      await vi.advanceTimersByTimeAsync(100);
      body.resolve(JSON.stringify({ text: 'late response' }));
      await expect(result).resolves.toBe('timeout');
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects 2xx responses that are not valid JSON with a string text field', async () => {
    outboundFetchMock.mockResolvedValueOnce(new Response('<html>ok</html>', { status: 200 }));
    await expect(transcribeOpenAiCompatibleAudioFile({
      endpointUrl: 'https://asr.example.test/v1/audio/transcriptions',
      apiKey: 'sk-byok',
      model: 'whisper-1',
      bytes: Buffer.from('wav-bytes'),
    })).rejects.toThrow(/text/i);

    outboundFetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ result: 'wrong' }), { status: 200 }));
    await expect(transcribeOpenAiCompatibleAudioFile({
      endpointUrl: 'https://asr.example.test/v1/audio/transcriptions',
      apiKey: 'sk-byok',
      model: 'whisper-1',
      bytes: Buffer.from('wav-bytes'),
    })).rejects.toThrow(/text/i);
  });

  it('probes the configured endpoint with short multipart WAV audio during connection tests', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    outboundFetchMock.mockImplementation(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ text: '' }), { status: 200 });
    });

    const result = await runVoiceInputConnectionTest({
      provider: 'custom-realtime-asr',
      providerModel: 'whisper-1',
      createProvider: async () => new OpenAiCompatibleTranscriptionProvider({
        endpointUrl: 'https://asr.example.test/v1/audio/transcriptions',
        apiKey: 'sk-probe',
        model: 'whisper-1',
      }),
      probe: async (provider) => {
        if (provider instanceof OpenAiCompatibleTranscriptionProvider) {
          await provider.probeConnection();
        }
      },
    });

    expect(result).toEqual({
      ok: true,
      provider: 'custom-realtime-asr',
      providerModel: 'whisper-1',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://asr.example.test/v1/audio/transcriptions');
    const form = calls[0]!.init?.body as FormData;
    expect(form.get('model')).toBe('whisper-1');
    expect(form.get('language')).toBeNull();
    expect(form.get('file')).toBeInstanceOf(Blob);
  });

  it('classifies HTTP 403, 404, 405, timeout, network, and missing credential failures accurately', async () => {
    outboundFetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ detail: 'forbidden' }), { status: 403 }));
    await expect(runVoiceInputConnectionTest({
      provider: 'custom-realtime-asr',
      providerModel: 'whisper-1',
      createProvider: async () => new OpenAiCompatibleTranscriptionProvider({
        endpointUrl: 'https://asr.example.test/v1/audio/transcriptions',
        apiKey: 'sk-probe',
        model: 'whisper-1',
      }),
      probe: async (p) => { await (p as OpenAiCompatibleTranscriptionProvider).probeConnection(); },
    })).resolves.toMatchObject({ ok: false, reason: 'authentication-failed' });

    outboundFetchMock.mockResolvedValueOnce(new Response('not found', { status: 404 }));
    await expect(runVoiceInputConnectionTest({
      provider: 'custom-realtime-asr',
      providerModel: 'whisper-1',
      createProvider: async () => new OpenAiCompatibleTranscriptionProvider({
        endpointUrl: 'https://asr.example.test/v1/audio/transcriptions',
        apiKey: 'sk-probe',
        model: 'whisper-1',
      }),
      probe: async (p) => { await (p as OpenAiCompatibleTranscriptionProvider).probeConnection(); },
    })).resolves.toMatchObject({ ok: false, reason: 'route-unavailable' });

    outboundFetchMock.mockResolvedValueOnce(new Response('method not allowed', { status: 405 }));
    await expect(runVoiceInputConnectionTest({
      provider: 'custom-realtime-asr',
      providerModel: 'whisper-1',
      createProvider: async () => new OpenAiCompatibleTranscriptionProvider({
        endpointUrl: 'https://asr.example.test/v1/audio/transcriptions',
        apiKey: 'sk-probe',
        model: 'whisper-1',
      }),
      probe: async (p) => { await (p as OpenAiCompatibleTranscriptionProvider).probeConnection(); },
    })).resolves.toMatchObject({ ok: false, reason: 'route-unavailable' });

    outboundFetchMock.mockRejectedValueOnce(new TypeError('fetch failed', {
      cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
    }));
    await expect(runVoiceInputConnectionTest({
      provider: 'custom-realtime-asr',
      providerModel: 'whisper-1',
      createProvider: async () => new OpenAiCompatibleTranscriptionProvider({
        endpointUrl: 'https://asr.example.test/v1/audio/transcriptions',
        apiKey: 'sk-probe',
        model: 'whisper-1',
      }),
      probe: async (p) => { await (p as OpenAiCompatibleTranscriptionProvider).probeConnection(); },
    })).resolves.toMatchObject({ ok: false, reason: 'network' });

    const abortErr = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
    outboundFetchMock.mockRejectedValueOnce(abortErr);
    await expect(runVoiceInputConnectionTest({
      provider: 'custom-realtime-asr',
      providerModel: 'whisper-1',
      createProvider: async () => new OpenAiCompatibleTranscriptionProvider({
        endpointUrl: 'https://asr.example.test/v1/audio/transcriptions',
        apiKey: 'sk-probe',
        model: 'whisper-1',
      }),
      probe: async (p) => { await (p as OpenAiCompatibleTranscriptionProvider).probeConnection(); },
    })).resolves.toMatchObject({ ok: false, reason: 'timeout' });

    await expect(runVoiceInputConnectionTest({
      provider: 'custom-realtime-asr',
      providerModel: 'whisper-1',
      createProvider: async () => new OpenAiCompatibleTranscriptionProvider({
        endpointUrl: 'https://asr.example.test/v1/audio/transcriptions',
        apiKey: null,
        model: 'whisper-1',
      }),
      probe: async (p) => { await (p as OpenAiCompatibleTranscriptionProvider).probeConnection(); },
    })).resolves.toMatchObject({ ok: false, reason: 'credentials-missing' });
  });
});
