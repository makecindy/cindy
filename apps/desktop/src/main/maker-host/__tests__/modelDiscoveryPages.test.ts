import { describe, expect, it, vi } from 'vitest';
import { collectModelDiscoveryPages, collectModelDiscoveryPagesWithStatus } from '../model-discovery-pages.js';

const endpoint = 'https://models.example/v1/models';
describe('model list pagination', () => {
  it('merges later metadata for repeated IDs without dropping earlier fields', async () => {
    const models = await collectModelDiscoveryPages({ data: [{ id: 'one', name: 'Named model',
      supports_fast_mode: true, max_output_tokens: 4000 }], next: '?page=2' }, endpoint,
      async () => ({ data: [{ id: 'one', context_window: 64000, supports_fast_mode: false,
        efforts: [], defaultEffort: null }] }));
    expect(models).toHaveLength(1);
    expect(models?.[0]).toMatchObject({ name: 'Named model', contextWindow: 64000,
      discoveredMetadata: { contextWindow: 64000, maxOutputTokens: 4000,
        supportsFastMode: false, efforts: [], defaultEffort: null } });
  });

  it.each([
    [{ has_more: true, last_id: 'one' }, 'after_id=one'],
    [{ nextPageToken: 'two' }, 'pageToken=two'],
    [{ next_page_token: 'two' }, 'page_token=two'],
    [{ next_cursor: 'two' }, 'cursor=two'],
    [{ next: '?page=2' }, 'page=2'],
  ])('follows cursors without losing metadata: %j', async (pagination, query) => {
    const fetch = vi.fn(async (url: string) => {
      expect(url).toBe(`${endpoint}?${query}`);
      return { data: [{ id: 'one' }, { id: 'two', native_api: 'openai-responses', supports_fast_mode: false }] };
    });
    const models = await collectModelDiscoveryPages({ data: [{ id: 'one', context_window: 128000 }], ...pagination }, endpoint, fetch);
    expect(models?.map(model => model.id)).toEqual(['one', 'two']);
    expect(models?.[0]?.discoveredMetadata?.contextWindow).toBe(128000);
    expect(models?.[1]?.discoveredMetadata?.nativeApi).toBe('openai-responses');
  });

  it.each(['https://attacker.example/v1/models?page=2', '/other?page=2', 'https://user:pass@models.example/v1/models'])('never sends credentials to an untrusted next link: %s', async next => {
    const fetch = vi.fn();
    expect(await collectModelDiscoveryPages({ data: ['one'], next }, endpoint, fetch)).toHaveLength(1);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('retains completed pages on failure and stops repeated cursors', async () => {
    const page = { data: ['one'], next_cursor: 'repeat' };
    const fetch = vi.fn(async () => page);
    expect(await collectModelDiscoveryPages(page, endpoint, fetch)).toHaveLength(1);
    expect(fetch).toHaveBeenCalledOnce();
    expect(await collectModelDiscoveryPages(page, endpoint, async () => { throw new Error('offline'); })).toHaveLength(1);
  });

  it.each([
    ['single page', { data: ['one'] }, async () => ({}), true],
    ['all pages read', { data: ['one'], next_cursor: 'two' }, async () => ({ data: ['two'] }), true],
    ['later page fails', { data: ['one'], next_cursor: 'two' }, async () => { throw new Error('offline'); }, false],
    ['later page unparseable', { data: ['one'], next_cursor: 'two' }, async () => ({ error: 'busy' }), false],
    ['untrusted next link', { data: ['one'], next: 'https://attacker.example/v1/models?page=2' }, async () => ({}), false],
    ['repeated cursor', { data: ['one'], next_cursor: 'repeat' }, async () => ({ data: ['one'], next_cursor: 'repeat' }), false],
    ['has_more without cursor', { data: ['one'], has_more: true }, async () => ({}), false],
    ['camelCase hasMore', { data: ['one'], hasMore: true, nextCursor: 'two' }, async () => ({}), false],
    ['nested pagination.next', { data: ['one'], pagination: { next: '/v1/models?page=2' } }, async () => ({}), false],
    ['meta.next_cursor', { data: ['one'], meta: { next_cursor: 'two' } }, async () => ({}), false],
    ['total above the collected count', { data: ['one'], total: 3 }, async () => ({}), false],
    ['links.next object', { data: ['one'], links: { next: { href: '/v1/models?page=2' } } }, async () => ({}), false],
    ['pageInfo.hasNextPage', { data: ['one'], pageInfo: { hasNextPage: true } }, async () => ({}), false],
    ['pagination.has_next', { data: ['one'], pagination: { has_next: true } }, async () => ({}), false],
    ['total_pages above one', { data: ['one'], pagination: { total_pages: 3 } }, async () => ({}), false],
    ['nested meta.total', { data: ['one'], meta: { total: 300 } }, async () => ({}), false],
    ['numeric next page', { data: ['one'], next: 2 }, async () => ({}), false],
    ['last_page above current_page', { data: ['one'], current_page: 1, last_page: 4 }, async () => ({}), false],
    ['last page of a page-number catalog', { data: ['one'], current_page: 4, last_page: 4, has_more: false }, async () => ({}), true],
    ['empty pagination fields', { data: ['one'], meta: { next_cursor: null }, total: 1 }, async () => ({}), true],
  ] as const)('reports catalog completeness: %s', async (_name, first, fetchPage, complete) => {
    const result = await collectModelDiscoveryPagesWithStatus(first, endpoint, fetchPage);
    expect(result.models?.length).toBeGreaterThan(0);
    expect(result.complete).toBe(complete);
  });

  const openRouter = 'https://openrouter.ai/api/v1/models';
  const batch = { id: 'fast:batch', endpoints: ['/api/v1/batches'] };

  describe.each(['next', 'links.next'])('OpenRouter supplement pagination via %s', field => {
    const link = (next: string) => field === 'next' ? { next } : { links: { next } };
    const speech = openRouter + '?output_modalities=speech';
    const image = openRouter + '?output_modalities=image';
    const row = (id: string, output: string) => ({ id, architecture: { input_modalities: ['text'], output_modalities: [output] } });
    const ordinary = { data: [row('both', 'text')] };

    it.each(['?page=2', '?page=2&output_modalities=image'])('keeps the requested modality for %s', async next => {
      const read = vi.fn(async (url: string) => {
        if (url === speech) return { data: [], ...link('?page=2') };
        if (url === image) return { data: [], ...link(next) };
        const output = new URL(url).searchParams.get('output_modalities') ?? 'text';
        return { data: [row(output === 'speech' ? 'voice' : 'both', output)] };
      });
      const result = await collectModelDiscoveryPagesWithStatus(ordinary, openRouter, read);
      expect(read.mock.calls.flat()).toEqual([
        speech, openRouter + '?page=2&output_modalities=speech', image, openRouter + '?page=2&output_modalities=image',
      ]);
      expect(result).toMatchObject({ complete: true, models: [
        { id: 'both', discoveredMetadata: { modalities: { output: ['text', 'image'] } } },
        { id: 'voice', discoveredMetadata: { mode: 'audio_speech' } },
      ] });
    });

    it.each([
      '?page=2&output_modalities=speech', '?output_modalities=', '?output_modalities=image&output_modalities=speech',
      'https://other.example/api/v1/models?page=2', '/other?page=2', 'https://user@openrouter.ai/api/v1/models?page=2',
      '?output_modalities=image',
    ])('stops before fetching an unsafe, ambiguous or repeated image link %s', async next => {
      const read = vi.fn(async (url: string) => url === image ? { data: [], ...link(next) } : { data: [] });
      const result = await collectModelDiscoveryPagesWithStatus(ordinary, openRouter, read);
      expect(read.mock.calls.flat()).toEqual([speech, image]);
      expect(result.complete).toBe(false);
      expect(result.models?.[0]).not.toHaveProperty('openRouterTextOnly');
    });

    it.each(['timeout', 'repeat'])('keeps a partial result on a later %s', async failure => {
      const read = vi.fn(async (url: string) => {
        if (url === speech) return { data: [] };
        if (url !== image && failure === 'timeout') throw new Error('timeout');
        return { data: [], ...link('?page=2') };
      });
      const result = await collectModelDiscoveryPagesWithStatus(ordinary, openRouter, read);
      expect(read.mock.calls.flat()).toEqual([speech, image, openRouter + '?page=2&output_modalities=image']);
      expect(result.complete).toBe(false);
      expect(result.models?.[0]).not.toHaveProperty('openRouterTextOnly');
    });
  });

  it('counts filtered OpenRouter IDs towards the upstream total without offering batch models', async () => {
    const page = { data: [{ id: 'fast' }, batch], total_count: 2, links: { next: null } };
    const result = await collectModelDiscoveryPagesWithStatus(page, openRouter, async () => ({ data: [] }));
    expect(result.models?.map(model => model.id)).toEqual(['fast']);
    expect(result.complete).toBe(true);
  });

  it.each([
    ['distinct IDs across pages', { id: 'other' }, 3, true, ['fast', 'other']],
    ['a missing model', { id: 'other' }, 4, false, ['fast', 'other']],
    ['a repeated batch ID', batch, 3, false, ['fast']],
    ['an ID also listed for chat', { id: batch.id }, 3, false, ['fast', batch.id]],
    ['a whitespace-only batch ID', { ...batch, id: ' ' }, 3, false, ['fast']],
    ['an invalid record', { endpoints: batch.endpoints }, 3, false, ['fast']],
  ] as const)('checks the OpenRouter total against unique catalog IDs: %s', async (_name, entry, total, complete, ids) => {
    const first = { data: [{ id: 'fast' }, batch], next_cursor: 'page-two' };
    const result = await collectModelDiscoveryPagesWithStatus(first, openRouter, async url =>
      new URL(url).searchParams.has('cursor') ? { data: [entry], total_count: total } : { data: [] });
    expect(result.complete).toBe(complete);
    expect(result.models?.map(model => model.id)).toEqual(ids);
  });

  it('counts a batch-only first page without making its models available', async () => {
    const mixed = { id: 'chat', endpoints: ['/api/v1/batches', '/api/v1/chat/completions'] };
    const result = await collectModelDiscoveryPagesWithStatus({ data: [batch], next: '?page=2' },
      openRouter, async url => url.endsWith('?page=2')
        ? { data: [mixed, { slug: 'other', endpoints: batch.endpoints }], total_count: 3 }
        : { data: [] });
    expect(result).toMatchObject({ complete: true, models: [{ id: 'chat' }] });
  });

  it('merges only declared OpenRouter image outputs and keeps the ordinary text quote', async () => {
    const entry = (id: string, output: string[], prompt: string) => ({
      id, architecture: { input_modalities: ['text', 'image'], output_modalities: output }, pricing: { prompt },
    });
    const read = vi.fn(async (url: string) => {
      if (url.endsWith('=speech')) return { data: [entry('voice', ['speech'], '0')] };
      if (url.endsWith('=image')) return { data: [entry('both', ['image'], '0')], next_cursor: 'next' };
      return { data: [entry('pure', ['image'], '0'), entry('image-reader', ['text'], '0.000003')] };
    });
    const result = await collectModelDiscoveryPagesWithStatus({ data: [
      entry('both', ['text'], '0.000002'), entry('image-reader', ['text'], '0.000003'),
    ] }, openRouter, read);
    expect(result.complete).toBe(true);
    expect(read.mock.calls.map(([url]) => url)).toEqual([
      openRouter + '?output_modalities=speech', openRouter + '?output_modalities=image',
      openRouter + '?output_modalities=image&cursor=next',
    ]);
    expect(result.models?.map(model => model.id)).toEqual(['both', 'image-reader', 'voice', 'pure']);
    expect(result.models?.[0]).toMatchObject({ discoveredCost: { input: 2 },
      discoveredMetadata: { mode: 'image_generation', modalities: { output: ['text', 'image'] } } });
    expect(result.models?.[1]).toMatchObject({ discoveredCost: { input: 3 }, discoveredMetadata: { modalities: { output: ['text'] } } });
    expect(result.models?.[2]?.discoveredMetadata?.mode).toBe('audio_speech');
    expect(result.models?.[3]?.discoveredMetadata?.mode).toBe('image_generation');
    expect(result.models?.[3]?.discoveredCost).toBeUndefined();
  });

  it('keeps the ordinary and speech results when the image supplement fails', async () => {
    const result = await collectModelDiscoveryPagesWithStatus({ data: ['ordinary'] },
      'https://openrouter.ai/api/v1/models', async url => {
        if (url.endsWith('=image')) throw new Error('offline');
        return { data: [{ id: 'voice', architecture: { input_modalities: ['text'], output_modalities: ['speech'] } }] };
      });
    expect(result).toMatchObject({ complete: false, models: [{ id: 'ordinary' }, { id: 'voice' }] });
  });

  it.each(['https://openrouter.ai/api/v1/models?tenant=example', 'https://mirror.example/api/v1/models'])(
    'keeps an explicitly scoped catalog at its configured endpoint: %s', async url => {
      const fetch = vi.fn();
      expect(await collectModelDiscoveryPages({ data: ['ordinary'] }, url, fetch)).toHaveLength(1);
      expect(fetch).not.toHaveBeenCalled();
    });

  it('leaves pagination of a user-configured OpenRouter query to the supplied link', async () => {
    const read = vi.fn(async () => ({ data: ['two'] }));
    const result = await collectModelDiscoveryPagesWithStatus({ data: ['one'], next: '?page=2' },
      openRouter + '?output_modalities=speech&tenant=example', read);
    expect(read).toHaveBeenCalledExactlyOnceWith(openRouter + '?page=2');
    expect(result.complete).toBe(true);
  });

  it('treats a failed OpenRouter speech catalog as incomplete', async () => {
    const result = await collectModelDiscoveryPagesWithStatus({ data: ['one'] },
      'https://openrouter.ai/api/v1/models', async () => { throw new Error('offline'); });
    expect(result).toMatchObject({ complete: false, models: [{ id: 'one' }] });
  });
});
