import { expect, it, vi } from 'vitest';
import { createRealtimeVoiceGuides } from '../realtimeVoiceGuides.js';

const modelId = 'cindy/realtime';
const realtimeVoice = {
  voices: [{ id: 'example', name: 'Example' }], defaultVoiceId: 'example',
  tools: { supported: true }, inputTranscription: { supported: false },
};
const response = (kind = 'realtime_voice') => ({
  modelId, guide: { schemaVersion: 1, kind, realtimeVoice },
});

// Unit: overlapping settings/call reads share a single authenticated path.
// A retired HTTP response may not supply the voice for a newer catalog/account.
it('merges concurrent reads, caches the result and discards old scopes', async () => {
  let owner = 'first';
  let catalog = {};
  const old = Promise.withResolvers<unknown>();
  const fetch = vi.fn<(path: string, signal: AbortSignal) => Promise<unknown>>()
    .mockReturnValueOnce(old.promise).mockResolvedValue(response());
  const cache = createRealtimeVoiceGuides(() => ({ owner, catalog }), fetch);

  const first = cache.load(modelId);
  expect(cache.load(modelId)).toBe(first);
  await Promise.resolve();
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    '/api/model-access/invocation-guide?modelId=cindy%2Frealtime', expect.any(AbortSignal),
  );

  catalog = {};
  expect(cache.peek(modelId)).toBeUndefined();
  expect(fetch.mock.calls[0]![1].aborted).toBe(true);
  await expect(cache.load(modelId)).resolves.toEqual(realtimeVoice);
  old.resolve(response());
  await expect(first).resolves.toBeUndefined();
  expect(cache.peek(modelId)).toEqual(realtimeVoice);
  await expect(cache.load(modelId)).resolves.toEqual(realtimeVoice);
  expect(fetch).toHaveBeenCalledTimes(2);

  owner = 'second';
  expect(cache.peek(modelId)).toBeUndefined();
  await expect(cache.load(modelId)).resolves.toEqual(realtimeVoice);
  expect(fetch).toHaveBeenCalledTimes(3);
});

// Missing/network responses and other kinds all degrade once per snapshot.
it.each(['404', 'network', 'wrong kind', 'wrong model', 'invalid default'])('treats %s as no guide', async (failure) => {
  const fetch = vi.fn(async () => {
    if (failure === '404' || failure === 'network') throw new Error(failure);
    if (failure === 'wrong model') return { ...response(), modelId: 'other-model' };
    if (failure === 'invalid default') return {
      ...response(), guide: { ...response().guide, realtimeVoice: { ...realtimeVoice, defaultVoiceId: 'missing' } },
    };
    return response('image');
  });
  const catalog = {};
  const cache = createRealtimeVoiceGuides(() => ({ owner: 'current', catalog }), fetch);
  await expect(cache.load(modelId)).resolves.toBeUndefined();
  await expect(cache.load(modelId)).resolves.toBeUndefined();
  expect(cache.peek(modelId)).toBeUndefined();
  expect(fetch).toHaveBeenCalledOnce();
});

it('refreshes a cached guide and merges overlapping forced reads', async () => {
  const fresh = Promise.withResolvers<unknown>();
  const fetch = vi.fn<(path: string, signal: AbortSignal) => Promise<unknown>>()
    .mockResolvedValueOnce(response()).mockReturnValueOnce(fresh.promise);
  const catalog = {};
  const cache = createRealtimeVoiceGuides(() => ({ owner: 'current', catalog }), fetch);
  await expect(cache.load(modelId)).resolves.toEqual(realtimeVoice);
  const refresh = cache.load(modelId, true);
  expect(cache.load(modelId, true)).toBe(refresh);
  const next = { ...realtimeVoice, speed: { min: 0.5, max: 2, default: 1 } };
  fresh.resolve({ ...response(), guide: { ...response().guide, realtimeVoice: next } });
  await expect(refresh).resolves.toEqual(next);
  await expect(cache.load(modelId)).resolves.toEqual(next);
  expect(fetch).toHaveBeenCalledTimes(2);
});
