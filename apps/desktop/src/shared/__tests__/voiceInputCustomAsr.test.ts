import { describe, expect, it } from 'vitest';

import {
  resolveVoiceInputCustomAsrTranscriptionUrl,
  validateVoiceInputCustomAsrConfig,
  validateVoiceInputCustomAsrHttpUrl,
  validateVoiceInputCustomAsrWebsocketUrl,
} from '../voiceInputCustomAsr.js';

describe('custom ASR WebSocket URL validation', () => {
  it.each(['sig', 'signature', 'password', 'X-Amz-Signature'])(
    'rejects credential query parameter %s',
    (key) => {
      expect(validateVoiceInputCustomAsrWebsocketUrl(`wss://asr.example.test/stream?${key}=secret`))
        .toContain('unsupported query parameters');
    },
  );

  it('allows known non-secret protocol and tenant routing query parameters', () => {
    expect(validateVoiceInputCustomAsrWebsocketUrl(
      'wss://asr.example.test/stream?model=qwen3-asr-flash-realtime&intent=transcription&tenant=one',
    )).toBeNull();
  });

  it('rejects unknown and signed URL query parameters', () => {
    expect(validateVoiceInputCustomAsrWebsocketUrl(
      'wss://asr.example.test/stream?X-Goog-Signature=secret',
    )).toContain('unsupported query parameters');
    expect(validateVoiceInputCustomAsrWebsocketUrl(
      'wss://asr.example.test/stream?custom-routing=value',
    )).toContain('unsupported query parameters');
  });

  it('allows loopback ws IPv6 literals', () => {
    expect(validateVoiceInputCustomAsrWebsocketUrl('ws://[::1]/stream')).toBeNull();
  });

  it('allows valid loopback IPv4 and rejects out-of-range octets', () => {
    expect(validateVoiceInputCustomAsrWebsocketUrl('ws://127.0.0.1/stream')).toBeNull();
    expect(validateVoiceInputCustomAsrWebsocketUrl('ws://127.255.255.255/stream')).toBeNull();
    expect(validateVoiceInputCustomAsrWebsocketUrl('ws://127.999.999.999/stream')).not.toBeNull();
  });
});

describe('custom ASR HTTP batch URL validation and normalization', () => {
  it('accepts https URLs and loopback http URLs while rejecting insecure remote http and bad parts', () => {
    expect(validateVoiceInputCustomAsrHttpUrl('https://api.openai.com/v1')).toBeNull();
    expect(validateVoiceInputCustomAsrHttpUrl('http://127.0.0.1:8000/v1')).toBeNull();
    expect(validateVoiceInputCustomAsrHttpUrl('http://localhost:8000')).toBeNull();
    expect(validateVoiceInputCustomAsrHttpUrl('http://[::1]:8000/v1/audio/transcriptions')).toBeNull();
    expect(validateVoiceInputCustomAsrHttpUrl('http://remote.example.test/v1')).not.toBeNull();
    expect(validateVoiceInputCustomAsrHttpUrl('wss://asr.example.test/v1/realtime')).not.toBeNull();
    expect(validateVoiceInputCustomAsrHttpUrl('https://user:pass@asr.example.test/v1')).not.toBeNull();
    expect(validateVoiceInputCustomAsrHttpUrl('https://asr.example.test/v1#frag')).not.toBeNull();
    expect(validateVoiceInputCustomAsrHttpUrl('https://asr.example.test/v1?api_key=secret')).not.toBeNull();
  });

  it.each([
    ['https://api.openai.com', 'https://api.openai.com/v1/audio/transcriptions'],
    ['https://api.openai.com/', 'https://api.openai.com/v1/audio/transcriptions'],
    ['https://api.openai.com/v1', 'https://api.openai.com/v1/audio/transcriptions'],
    ['https://api.openai.com/v1/', 'https://api.openai.com/v1/audio/transcriptions'],
    ['https://proxy.example.test/sub/v1/', 'https://proxy.example.test/sub/v1/audio/transcriptions'],
    ['https://proxy.example.test/sub', 'https://proxy.example.test/sub/v1/audio/transcriptions'],
    ['https://proxy.example.test/v1/audio/transcriptions', 'https://proxy.example.test/v1/audio/transcriptions'],
    ['https://proxy.example.test/sub/v1/audio/transcriptions/', 'https://proxy.example.test/sub/v1/audio/transcriptions'],
    ['https://open.bigmodel.cn/api/paas/v4', 'https://open.bigmodel.cn/api/paas/v4/audio/transcriptions'],
    ['https://open.bigmodel.cn/api/paas/v4/', 'https://open.bigmodel.cn/api/paas/v4/audio/transcriptions'],
    ['https://generativelanguage.googleapis.com/v1beta/openai', 'https://generativelanguage.googleapis.com/v1beta/openai/audio/transcriptions'],
    ['http://127.0.0.1:8000/v1?tenant=one', 'http://127.0.0.1:8000/v1/audio/transcriptions?tenant=one'],
  ] as const)('normalizes %s -> %s', (input, expected) => {
    expect(resolveVoiceInputCustomAsrTranscriptionUrl(input)).toBe(expected);
  });

  it('discards a standalone endpoint from a provider-backed configuration', () => {
    expect(validateVoiceInputCustomAsrConfig({
      protocol: 'openai-http-batch',
      websocketUrl: 'https://old.example.test/v1',
      model: 'whisper-1',
      providerId: 'openai-api',
    })).toMatchObject({ ok: true, value: { providerId: 'openai-api', websocketUrl: '' } });
  });

  it('validates openai-http-batch configs for both standalone URL and reused providerId', () => {
    expect(validateVoiceInputCustomAsrConfig({
      protocol: 'openai-http-batch',
      websocketUrl: 'https://api.openai.com/v1',
      model: 'whisper-1',
    })).toEqual({
      ok: true,
      value: {
        protocol: 'openai-http-batch',
        websocketUrl: 'https://api.openai.com/v1',
        model: 'whisper-1',
      },
    });
    expect(validateVoiceInputCustomAsrConfig({
      protocol: 'openai-http-batch',
      websocketUrl: '',
      model: 'whisper-1',
      providerId: 'openai-api',
    })).toEqual({
      ok: true,
      value: {
        protocol: 'openai-http-batch',
        websocketUrl: '',
        model: 'whisper-1',
        providerId: 'openai-api',
      },
    });
    expect(validateVoiceInputCustomAsrConfig({
      protocol: 'openai-http-batch',
      websocketUrl: '',
      model: 'whisper-1',
    }).ok).toBe(false);
    expect(validateVoiceInputCustomAsrConfig({
      protocol: 'openai-realtime',
      websocketUrl: 'wss://asr.example.test/v1/realtime',
      model: 'gpt-realtime-whisper',
      providerId: 'openai-api',
    }).ok).toBe(false);
  });
});
