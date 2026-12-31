import { afterEach, expect, it, vi } from 'vitest';
import { buildUserProvider, BUNDLED_CATALOG } from '@cindy/model-providers';
import type { InstalledGhostTargetFacts } from '../GhostManager.js';
import type { GhostInstallReceipt } from '../ghostInstallReceipt.js';
import { PluginRetirement } from '../pluginRetirement.js';
import { handlePluginSpeech, PluginSpeech, registerPluginSpeech } from '../pluginSpeechCore.js';

const request = { type: 'cindy-request', kind: 'speech_synthesis', operation: 'synthesize', requestId: 'one', text: 'Hello' };
const cancel = { type: request.type, kind: request.kind, requestId: request.requestId, operation: 'cancel' };
const current = () => true;
const id = 'qwen-audio-3.0-tts-plus';
const audio = (data = 'AQIDBA==') => new Response(
  'data: ' + JSON.stringify({ output: { audio: { data }, finish_reason: 'stop' } }) + '\n\n',
  { headers: { 'content-type': 'text/event-stream' } },
);
function setup() {
  const provider = buildUserProvider({
    id: 'example', name: 'Example',
    runtimes: { pi: { baseUrl: 'https://dashscope.aliyuncs.com/api/v1', wireProtocol: 'openai-chat',
      models: [{ id, name: id, mode: 'audio_speech' }] } },
  }, { modelRegistry: BUNDLED_CATALOG.modelRegistry });
  const catalog = {
    catalog: { ...BUNDLED_CATALOG, providers: [provider] },
    gatewayAllowed: false, gatewayConnection: vi.fn(() => { throw new Error('unexpected gateway'); }),
    disabled: () => false, readKey: () => 'fixture-only',
  };
  const selection = { providerId: provider.id, agent: 'pi', modelId: id, voice: 'longanlingxin', protocol: 'dashscope-tts' };
  const send = vi.fn<typeof fetch>(async () => audio());
  const sources = { selection: (): unknown => selection, catalog: () => catalog, fetch: send };
  const service = new PluginSpeech(sources);
  return { service, send, selection, sources, catalog };
}
afterEach(() => { vi.useRealTimers(); });

it('uses the saved explicit protocol and voice, returning only mono PCM', async () => {
  const { service, send, catalog } = setup();
  expect(await service.handle('a', request, current)).toEqual({
    ok: true, format: 'pcm_s16le', sampleRate: 24000, audioBase64: 'AQIDBA==',
  });
  expect(send).toHaveBeenCalledTimes(1);
  const [url, init] = send.mock.calls[0];
  expect(String(url)).toBe('https://dashscope.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer');
  expect(JSON.parse(String(init?.body))).toEqual({
    model: id, input: { voice: 'longanlingxin', text: 'Hello', format: 'pcm', sample_rate: 24000 },
  });
  expect(init?.redirect).toBe('error');
  expect(catalog.gatewayConnection).not.toHaveBeenCalled();
});

it('rejects unapproved, oversized, malformed and route-selecting requests before fetch', async () => {
  const { service, send } = setup();
  expect(await service.handle('a', request, () => false)).toMatchObject({ errorCode: 'PERMISSION_DENIED' });
  for (const added of [{ text: ' ' }, { text: 'x'.repeat(501) }, { requestId: '../' }, { botId: 'other' },
    { headers: {} }, { voice: 'other' }, { providerId: 'xd' }, { url: 'https://example.invalid' }]) {
    expect(await service.handle('a', { ...request, ...added }, current)).toMatchObject({ errorCode: 'INVALID_INPUT' });
  }
  expect(send).not.toHaveBeenCalled();
});

it('does not fall back when the local API key route is missing or disabled', async () => {
  const { service, selection, sources, catalog, send } = setup();
  for (const value of [null, { ...selection, providerId: 'xd' }, { ...selection, agent: 'codex' }]) {
    sources.selection = () => value;
    expect(await service.handle('a', request, current)).toMatchObject({ errorCode: 'UNAVAILABLE' });
  }
  sources.selection = () => selection;
  catalog.disabled = () => true;
  expect(await service.handle('a', request, current)).toMatchObject({ errorCode: 'UNAVAILABLE' });
  expect(send).not.toHaveBeenCalled();
  expect(catalog.gatewayConnection).not.toHaveBeenCalled();
});

it('bounds concurrent requests and cancels only the caller’s matching request', async () => {
  const { service, send } = setup();
  const pending = Promise.withResolvers<Response>();
  send.mockReturnValueOnce(pending.promise);
  const first = service.handle('a', request, current);
  expect(await service.handle('a', request, current)).toMatchObject({ errorCode: 'BUSY' });
  const stop = { ...cancel };
  expect(await service.handle('b', stop, current)).toEqual({ ok: true, cancelled: false });
  expect(await service.handle('a', { ...stop, requestId: 'two' }, current)).toEqual({ ok: true, cancelled: false });
  expect(await service.handle('a', stop, current)).toEqual({ ok: true, cancelled: true });
  expect(await first).toMatchObject({ errorCode: 'CANCELLED' });
  expect(send.mock.calls[0][1]?.signal?.aborted).toBe(true);
  pending.resolve(audio());
  expect(await service.handle('a', request, current)).toMatchObject({ ok: true });
});

it.each(['timeout', 'revoked', 'retired', 'changed'])('cleans up a stalled transport on %s', async reason => {
  vi.useFakeTimers();
  const { service, send, selection } = setup();
  send.mockImplementationOnce((_, init) => new Promise((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  }));
  let valid = true;
  const result = service.handle('a', request, () => valid);
  if (reason === 'retired') service.invalidate('a');
  if (reason === 'revoked') valid = false;
  if (reason === 'changed') selection.voice = 'another';
  await vi.advanceTimersByTimeAsync(reason === 'timeout' ? 30000 : 500);
  expect(await result).toEqual({ ok: false, errorCode: reason === 'timeout' ? 'TIMEOUT'
    : reason === 'changed' ? 'UNAVAILABLE' : 'PERMISSION_DENIED' });
  expect(send.mock.calls[0][1]?.signal?.aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it('drops revoked responses, echoed credentials and raw errors without retrying', async () => {
  const { service, send } = setup();
  let valid = true;
  send.mockImplementationOnce(async () => { valid = false; return audio(); });
  expect(await service.handle('a', request, () => valid)).toEqual({ ok: false, errorCode: 'PERMISSION_DENIED' });
  send.mockRejectedValueOnce(new Error('fixture-only https://example.invalid'));
  send.mockResolvedValueOnce(audio(Buffer.from('fixture-only').toString('base64')));
  for (let i = 0; i < 2; i++)
    expect(await service.handle('a', request, current)).toEqual({ ok: false, errorCode: 'FAILED' });
  expect(send).toHaveBeenCalledTimes(3);
});

it('denies legacy receipts and checks the installed revision again before returning audio', async () => {
  const { sources, send } = setup();
  registerPluginSpeech(sources);
  const target = {
    enabled: true, instanceKey: 'a', manifest: { cindy: { models: ['speech_synthesis'] } },
    approval: { state: 'approved', revision: 'v1' },
  } as InstalledGhostTargetFacts;
  let granted = false;
  const manager = {
    readInstalledInstanceTarget: () => target,
    readApprovedInstallReceipt: vi.fn((key: string, revision?: string) => key === 'a' && revision === 'v1'
      ? { enabled: true, approvedCindyModelActions: granted ? ['speech_synthesis'] : ['media_request'] } as GhostInstallReceipt
      : null),
  };
  const lifecycle = new PluginRetirement({
    identity: () => ({ owner: 'device', revision: 'v1' }),
    invalidate: () => {}, revoke: async () => {}, log: { warn: vi.fn() },
  });
  const run = () => handlePluginSpeech('a', request, current, manager, lifecycle);
  expect(await run()).toEqual({ ok: false, errorCode: 'PERMISSION_DENIED' });
  expect(send).not.toHaveBeenCalled();
  granted = true;
  send.mockImplementationOnce(async () => { granted = false; return audio(); });
  expect(await run()).toEqual({ ok: false, errorCode: 'PERMISSION_DENIED' });
  expect(lifecycle.hasOperations('a')).toBe(false);
  granted = true;
  expect(await run()).toMatchObject({ ok: true });
  target.enabled = false;
  expect(await run()).toEqual({ ok: false, errorCode: 'PERMISSION_DENIED' });
  expect(send).toHaveBeenCalledTimes(2);
});

it('rejects accumulated audio above the plugin limit', async () => {
  const { service, send } = setup();
  const line = 'data: ' + JSON.stringify({ output: { audio: { data: Buffer.alloc(512 * 1024).toString('base64') } } }) + '\n\n';
  let count = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (++count <= 9) controller.enqueue(new TextEncoder().encode(line));
      else {
        controller.enqueue(new TextEncoder().encode('data: {"output":{"finish_reason":"stop"}}\n\n'));
        controller.close();
      }
    },
  });
  send.mockResolvedValueOnce(new Response(stream, { headers: { 'content-type': 'text/event-stream' } }));
  expect(await service.handle('a', request, current)).toEqual({ ok: false, errorCode: 'FAILED' });
  expect(count).toBeGreaterThanOrEqual(9);
});
