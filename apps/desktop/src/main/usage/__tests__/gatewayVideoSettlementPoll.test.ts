import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchGatewayVideoSettlement, videoSettlementRetryDelay, videoSettlementNextRetryAt, VIDEO_SETTLEMENT_MAX_QUERY_AGE_MS } from '../gatewayVideoSettlementPoll.js';

const fetch = vi.hoisted(() => vi.fn());
vi.mock('../../maker-host/outbound-fetch.desktop.js', () => ({ outboundFetch: fetch }));
const binding = {
  baseUrl: 'https://gateway.example/v1',
  apiKey: 'not-a-real-key',
  path: '/v1/videos/video-one',
  assertCurrent: vi.fn(),
};

beforeEach(() => {
  fetch.mockReset();
  binding.assertCurrent.mockReset();
});

describe('read-only video settlement polling', () => {
  it('reads final headers even when video content expired and cancels the unused body', async () => {
    const cancel = vi.fn();
    fetch.mockResolvedValue(new Response(new ReadableStream({ cancel }), {
      status: 410,
      headers: {
        'X-Xindong-Billing-Mode': 'final',
        'X-Xindong-Settlement-Ref': 'ref',
        'X-Xindong-Settlement-State': 'complete',
        'X-Xindong-Currency': 'USD',
        'X-Xindong-Charged-Amount': '0.000000001',
        'X-Xindong-Settlement-Id': 'id',
        'X-Xindong-Settlement-Outcome': 'succeeded',
      },
    }));
    expect(await fetchGatewayVideoSettlement(binding)).toMatchObject({
      projection: { mode: 'final', settlement: { state: 'complete', chargedAmount: '0.000000001', currency: 'USD' } },
    });
    expect(fetch).toHaveBeenCalledExactlyOnceWith('https://gateway.example/v1/videos/video-one', expect.objectContaining({
      method: 'GET', redirect: 'error', headers: { Authorization: 'Bearer not-a-real-key', Accept: 'application/json' },
    }));
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each(['//outside.example/videos/one', '/\\outside.example/path', '/a/../videos/one', '/v1/videos/one?token=x'])(
    'rejects unsafe polling path %s before sending a credential', async (path) => {
      await expect(fetchGatewayVideoSettlement({ ...binding, path })).rejects.toThrow('Invalid video settlement');
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['/tasks?task_ids=video-one', 'video-one'],
    ['/tasks?task.id=a%2Fb%26c', 'a/b&c'],
  ])('polls the single-parameter route %s bound to its own task', async (path, taskId) => {
    fetch.mockResolvedValue(new Response(null, { status: 200 }));
    await expect(fetchGatewayVideoSettlement({ ...binding, path, taskId })).resolves.toEqual({ projection: { mode: 'unknown' } });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(`https://gateway.example${path}`, expect.objectContaining({ method: 'GET', redirect: 'error' }));
  });

  it.each([
    ['/v1/videos/one?token=x', 'one'],
    ['/tasks?task_ids=video-one', undefined],
    ['/tasks?task_ids=video-one', ''],
    ['/tasks?task_ids=video-two', 'video-one'],
    ['/tasks?task_ids=a/b', 'a/b'],
    ['/tasks?task_ids=', 'video-one'],
    ['/tasks?video-one', 'video-one'],
    ['/tasks?task_ids=video-one&token=x', 'video-one'],
    ['/tasks?token=x&task_ids=video-one', 'video-one'],
    ['/tasks?task_ids=video-one#part', 'video-one'],
    ['/tasks?task_ids=video-one?x=1', 'video-one'],
    ['/tasks#x?task_ids=video-one', 'video-one'],
    ['/a/../tasks?task_ids=video-one', 'video-one'],
    ['/\\outside.example?task_ids=video-one', 'video-one'],
    ['//outside.example/tasks?task_ids=video-one', 'video-one'],
  ])('rejects query route %s for task %s before sending a credential', async (path, taskId) => {
    await expect(fetchGatewayVideoSettlement({ ...binding, path, taskId })).rejects.toThrow('Invalid video settlement');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('drops a response when the owner changed during an in-flight lookup', async () => {
    const cancel = vi.fn();
    fetch.mockResolvedValue(new Response(new ReadableStream({ cancel }), { status: 403 }));
    binding.assertCurrent.mockImplementationOnce(() => undefined).mockImplementationOnce(() => { throw new Error('owner changed'); });
    await expect(fetchGatewayVideoSettlement(binding)).rejects.toThrow('owner changed');
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('preserves the gateway retry deadline rather than treating a refusal as zero', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-09T00:00:00Z'));
      fetch.mockResolvedValue(new Response(null, { status: 429, headers: { 'Retry-After': '900' } }));
      expect(await fetchGatewayVideoSettlement(binding)).toEqual({
        projection: { mode: 'unknown' }, retryAt: Date.now() + 900_000,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not schedule a retry beyond seven days from creation, including a long Retry-After', () => {
    const createdAt = 1_000_000;
    const deadline = createdAt + VIDEO_SETTLEMENT_MAX_QUERY_AGE_MS;
    expect(videoSettlementNextRetryAt({ createdAt, attempt: 0, now: deadline - 30_001 })).toBe(deadline - 1);
    expect(videoSettlementNextRetryAt({ createdAt, attempt: 0, now: deadline - 30_000 })).toBeNull();
    expect(videoSettlementNextRetryAt({ createdAt, attempt: 10, now: createdAt })).toBeNull();
    expect(videoSettlementNextRetryAt({ createdAt, attempt: 0, now: createdAt,
      retryAt: deadline })).toBeNull();
    expect(videoSettlementNextRetryAt({ createdAt, attempt: 0, now: createdAt,
      retryAt: createdAt + 600_000 })).toBe(createdAt + 600_000);
  });

  it('has a bounded 30-second exponential backoff with a five-minute cap', () => {
    expect(Array.from({ length: 11 }, (_, attempt) => videoSettlementRetryDelay(attempt))).toEqual([
      30_000, 60_000, 120_000, 240_000, 300_000, 300_000, 300_000, 300_000, 300_000, 300_000, null,
    ]);
  });
});
