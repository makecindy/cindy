import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EmbeddingClient } from '@cindy/embedding-client';

const MODEL = 'voyage/voyage-4' as const;

interface Reply {
  status: number;
  model?: string;
}

function harness(replies: Reply[] = []) {
  const bodies: string[] = [];
  const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(String(init?.body));
    const { input } = JSON.parse(String(init?.body)) as { input: string[] };
    const reply = replies.shift() ?? { status: 200 };
    return new Response(
      JSON.stringify(
        reply.status === 200
          ? {
              model: reply.model ?? MODEL,
              data: input.map((_text, index) => ({ index, embedding: [0, 1] })),
            }
          : { error: { message: 'synthetic failure' } },
      ),
      { status: reply.status },
    );
  });
  const client = new EmbeddingClient({
    baseUrl: 'https://gateway.invalid',
    getApiKey: () => 'test-key',
    fetchImpl: fetchImpl as unknown as typeof fetch,
  });
  return { client, bodies, fetchImpl };
}

describe('EmbeddingClient · 发送前条件', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('首次发送前条件已失效:不出网', async () => {
    const { client, fetchImpl } = harness();

    await expect(client.embed({ texts: ['a'], model: MODEL }, () => false)).rejects.toThrow();

    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('请求失败时条件已失效:立即抛出原错误,不等待也不重试', async () => {
    const { client, fetchImpl } = harness([{ status: 500 }]);
    let allowed = true;
    const result = client.embed({ texts: ['a'], model: MODEL }, () => allowed);
    const rejected = expect(result).rejects.toMatchObject({ code: 'SERVER_ERROR', status: 500 });
    allowed = false;
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    await rejected;

    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('退避等待期间条件失效:不再重试', async () => {
    const { client, fetchImpl } = harness([{ status: 429 }]);
    let allowed = true;
    const result = client.embed({ texts: ['a'], model: MODEL }, () => allowed);
    const rejected = expect(result).rejects.toMatchObject({ code: 'RATE_LIMITED', status: 429 });
    await vi.advanceTimersByTimeAsync(500);
    allowed = false;
    await vi.advanceTimersByTimeAsync(30_000);
    await rejected;

    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('缓存重置后的重新请求也先核对条件', async () => {
    const { client, fetchImpl } = harness([
      { status: 200, model: 'backend-a' },
      { status: 200, model: 'backend-b' },
    ]);
    await client.embed({ texts: ['a'], model: MODEL });
    let allowed = true;
    const result = client.embed({ texts: ['a', 'b'], model: MODEL }, () => allowed);
    const rejected = expect(result).rejects.toThrow();
    allowed = false;
    await rejected;

    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('条件失效不影响已发出请求的成功结果', async () => {
    const { client } = harness();
    let allowed = true;
    const result = client.embed({ texts: ['a'], model: MODEL }, () => allowed);
    allowed = false;

    await expect(result).resolves.toMatchObject({ embeddings: [[0, 1]] });
  });

  it('条件成立或未传时重试节奏与请求体相同', async () => {
    const runs = [];
    for (const guard of [undefined, () => true]) {
      const { client, bodies, fetchImpl } = harness([{ status: 500 }, { status: 500 }, { status: 500 }]);
      const result = client.embed({ texts: ['a'], model: MODEL, inputType: 'document' }, guard);
      const counts: number[] = [];
      for (const delay of [0, 1_000, 5_000, 15_000]) {
        await vi.advanceTimersByTimeAsync(delay);
        counts.push(fetchImpl.mock.calls.length);
      }
      await expect(result).resolves.toMatchObject({ embeddings: [[0, 1]] });
      expect(counts).toEqual([1, 2, 3, 4]);
      runs.push(bodies);
    }

    expect(runs[1]).toEqual(runs[0]);
  });
});
