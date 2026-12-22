import { describe, it, expect, vi } from 'vitest';

import { EmbeddingClient, EmbeddingError } from '@cindy/embedding-client';

function harness(dim = 4) {
  const bodies: Array<Record<string, unknown>> = [];
  const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    const inputs = body.input as string[];
    const width = typeof body.dimensions === 'number' ? body.dimensions : dim;
    return new Response(
      JSON.stringify({
        object: 'list',
        model: String(body.model),
        data: inputs.map((_t, index) => ({
          object: 'embedding',
          index,
          embedding: Array.from({ length: width }, (_v, i) => i),
        })),
        usage: { prompt_tokens: 3 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  });
  const client = new EmbeddingClient({
    baseUrl: 'https://gateway.invalid',
    getApiKey: () => 'test-key',
    fetchImpl: fetchImpl as unknown as typeof fetch,
  });
  return { client, bodies, fetchImpl };
}

describe('EmbeddingClient · input_type 按 provider 翻译', () => {
  it('voyage 发小写 query / document(它对大写枚举回 500)', async () => {
    const { client, bodies } = harness();
    await client.embed({ texts: ['a'], model: 'voyage/voyage-4', inputType: 'query' });
    await client.embed({ texts: ['b'], model: 'voyage/voyage-4', inputType: 'document' });
    expect(bodies[0].input_type).toBe('query');
    expect(bodies[1].input_type).toBe('document');
  });

  it('google 发 Vertex 大写枚举(它对小写回 400)', async () => {
    const { client, bodies } = harness();
    await client.embed({
      texts: ['a'],
      model: 'gemini-embedding-2-preview',
      inputType: 'query',
    });
    await client.embed({
      texts: ['b'],
      model: 'gemini-embedding-2-preview',
      inputType: 'document',
    });
    expect(bodies[0].input_type).toBe('RETRIEVAL_QUERY');
    expect(bodies[1].input_type).toBe('RETRIEVAL_DOCUMENT');
  });

  it('openai 根本不发这个字段(该 API 没有此参数,发了只是无意义字段)', async () => {
    const { client, bodies } = harness();
    await client.embed({ texts: ['a'], model: 'text-embedding-3-small', inputType: 'query' });
    expect(bodies[0]).not.toHaveProperty('input_type');
  });

  it('不传 inputType 时任何家都不发该字段', async () => {
    const { client, bodies } = harness();
    await client.embed({ texts: ['a'], model: 'voyage/voyage-4' });
    expect(bodies[0]).not.toHaveProperty('input_type');
  });
});

describe('EmbeddingClient · 维度参数', () => {
  it('统一发 OpenAI 的 dimensions,不发 voyage 的 output_dimension', async () => {
    const { client, bodies } = harness();
    await client.embed({ texts: ['a'], model: 'voyage/voyage-4', dimensions: 512 });
    expect(bodies[0].dimensions).toBe(512);
    expect(bodies[0]).not.toHaveProperty('output_dimension');
  });

  it('返回长度与请求维度不符 → 抛 INVALID_MODEL,不把错长度交出去', async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        JSON.stringify({
          object: 'list',
          model: 'text-embedding-3-small',
          data: [{ object: 'embedding', index: 0, embedding: [1, 2, 3] }],
          usage: { prompt_tokens: 1 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const client = new EmbeddingClient({
      baseUrl: 'https://gateway.invalid',
      getApiKey: () => 'k',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(
      client.embed({ texts: ['a'], model: 'text-embedding-3-small', dimensions: 512 }),
    ).rejects.toMatchObject({ code: 'INVALID_MODEL' });
  });
});

describe('EmbeddingClient · 缓存 key 隔离', () => {
  it('同文本不同 inputType 各自打网络(不能互相串味)', async () => {
    const { client, fetchImpl } = harness();
    await client.embed({ texts: ['同一段话'], model: 'voyage/voyage-4', inputType: 'document' });
    await client.embed({ texts: ['同一段话'], model: 'voyage/voyage-4', inputType: 'query' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('同文本不同 dimensions 各自打网络', async () => {
    const { client, fetchImpl } = harness();
    await client.embed({ texts: ['x'], model: 'voyage/voyage-4', dimensions: 512 });
    await client.embed({ texts: ['x'], model: 'voyage/voyage-4', dimensions: 256 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('同文本同参数第二次走缓存,不打网络', async () => {
    const { client, fetchImpl } = harness();
    const first = await client.embed({
      texts: ['x'],
      model: 'voyage/voyage-4',
      inputType: 'query',
    });
    const second = await client.embed({
      texts: ['x'],
      model: 'voyage/voyage-4',
      inputType: 'query',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(second.cacheHits).toBe(1);
    expect(second.embeddings).toEqual(first.embeddings);
  });

  it('两者都不传时的 key 与旧行为一致(仍然命中同一条缓存)', async () => {
    const { client, fetchImpl } = harness();
    await client.embed({ texts: ['x'], model: 'voyage/voyage-4' });
    await client.embed({ texts: ['x'], model: 'voyage/voyage-4' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('EmbeddingClient · 既有契约不回归', () => {
  it('未知模型本地早拒(不出网)', async () => {
    const { client, fetchImpl } = harness();
    await expect(
      client.embed({ texts: ['x'], model: 'not-a-model' as never }),
    ).rejects.toBeInstanceOf(EmbeddingError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('空 texts 直接返空,不出网', async () => {
    const { client, fetchImpl } = harness();
    const r = await client.embed({ texts: [], model: 'voyage/voyage-4' });
    expect(r.embeddings).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

function respond(body: unknown) {
  return vi.fn(
    async () =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  );
}

function clientWith(fetchImpl: ReturnType<typeof vi.fn>) {
  return new EmbeddingClient({
    baseUrl: 'https://gateway.invalid',
    getApiKey: () => 'k',
    fetchImpl: fetchImpl as unknown as typeof fetch,
  });
}

describe('EmbeddingClient · 响应形态', () => {
  it('一层 flat(普通型号):按 index 定位,顺序错乱也能对上', async () => {
    const fetchImpl = respond({
      data: [
        { object: 'embedding', index: 1, embedding: [0.4, 0.5, 0.6] },
        { object: 'embedding', index: 0, embedding: [0.1, 0.2, 0.3] },
      ],
      model: 'voyage/voyage-4-large',
      usage: { prompt_tokens: 10 },
    });
    const r = await clientWith(fetchImpl).embed({
      texts: ['文本A', '文本B'],
      model: 'voyage/voyage-4-large',
    });
    expect(r.embeddings).toEqual([
      [0.1, 0.2, 0.3],
      [0.4, 0.5, 0.6],
    ]);
  });

  it('两层嵌套 + 一维请求(context 查询侧):摊平回一维,不报错', async () => {
    const fetchImpl = respond({
      model: 'voyage/voyage-context-4',
      data: [{ data: [{ embedding: [0.1, 0.2] }] }],
      usage: { prompt_tokens: 5 },
    });
    const r = await clientWith(fetchImpl).embed({
      texts: ['法国的首都是哪里？'],
      model: 'voyage/voyage-context-4',
      inputType: 'query',
    });
    expect(r.embeddings).toEqual([[0.1, 0.2]]);
  });

  it('两层嵌套 + 二维请求(context 索引侧):按文档分组返回', async () => {
    const fetchImpl = respond({
      model: 'voyage/voyage-context-4',
      data: [
        {
          object: 'list',
          index: 0,
          data: [
            { object: 'embedding', index: 0, embedding: [0.1, 0.2] },
            { object: 'embedding', index: 1, embedding: [0.3, 0.4] },
          ],
        },
      ],
      usage: { prompt_tokens: 20, total_tokens: 20 },
    });
    const r = await clientWith(fetchImpl).embedDocuments({
      documents: [['chunk1', 'chunk2']],
      model: 'voyage/voyage-context-4',
      inputType: 'document',
    });
    expect(r.embeddings).toEqual([[[0.1, 0.2], [0.3, 0.4]]]);
    expect(r.tokensUsed).toBe(20);
  });

  it('二维请求发出的 wire body:input 保持二维,input_type 按 voyage 翻译', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (_u: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          model: 'voyage/voyage-context-4',
          data: [{ data: [{ embedding: [1, 2] }, { embedding: [3, 4] }] }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    await clientWith(fetchImpl as unknown as ReturnType<typeof vi.fn>).embedDocuments({
      documents: [['a', 'b']],
      model: 'voyage/voyage-context-4',
      inputType: 'document',
      dimensions: 2,
    });
    expect(bodies[0].input).toEqual([['a', 'b']]);
    expect(bodies[0].input_type).toBe('document');
    expect(bodies[0].dimensions).toBe(2);
  });

  it('分组条数与请求不符 → 抛错而不是给半个结果', async () => {
    const fetchImpl = respond({
      model: 'voyage/voyage-context-4',
      data: [{ data: [{ embedding: [0.1, 0.2] }] }],
    });
    await expect(
      clientWith(fetchImpl).embedDocuments({
        documents: [['a', 'b']],
        model: 'voyage/voyage-context-4',
      }),
    ).rejects.toMatchObject({ code: 'SERVER_ERROR' });
  });

  it('data 形状不认识 → 明确报错,不静默返空', async () => {
    const fetchImpl = respond({ model: 'voyage/voyage-4', data: [{ nope: true }] });
    await expect(
      clientWith(fetchImpl).embed({ texts: ['x'], model: 'voyage/voyage-4' }),
    ).rejects.toMatchObject({ code: 'SERVER_ERROR' });
  });

  it('上下文化不走缓存:同 chunk 第二次仍出网(向量取决于所在文档)', async () => {
    const fetchImpl = respond({
      model: 'voyage/voyage-context-4',
      data: [{ data: [{ embedding: [0.1, 0.2] }] }],
    });
    const client = clientWith(fetchImpl);
    const req = {
      documents: [['同一段文字']],
      model: 'voyage/voyage-context-4' as const,
    };
    await client.embedDocuments(req);
    await client.embedDocuments(req);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('空 documents 直接返空,不出网', async () => {
    const fetchImpl = respond({});
    const r = await clientWith(fetchImpl).embedDocuments({
      documents: [],
      model: 'voyage/voyage-context-4',
    });
    expect(r.embeddings).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('EmbeddingClient · 时间预算', () => {
  it('timeoutMs 到点 abort 在途请求,抛 TIMEOUT 而不是挂死', async () => {
    const fetchImpl = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        }),
    );
    await expect(
      clientWith(fetchImpl as unknown as ReturnType<typeof vi.fn>).embed({
        texts: ['x'],
        model: 'voyage/voyage-4',
        timeoutMs: 30,
      }),
    ).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('不传 timeoutMs 时不带 signal(不给未声明预算的调方强加超时)', async () => {
    const inits: Array<RequestInit | undefined> = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      inits.push(init);
      return new Response(
        JSON.stringify({ model: 'voyage/voyage-4', data: [{ index: 0, embedding: [1, 2] }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    await clientWith(fetchImpl as unknown as ReturnType<typeof vi.fn>).embed({
      texts: ['x'],
      model: 'voyage/voyage-4',
    });
    expect(inits[0]?.signal).toBeUndefined();
  });

  it('预算是整条链的:重试不会把最坏等待放大成 n 倍预算', async () => {
    const fetchImpl = vi.fn(async () => new Response('boom', { status: 500 }));
    const started = Date.now();
    await expect(
      clientWith(fetchImpl as unknown as ReturnType<typeof vi.fn>).embed({
        texts: ['x'],
        model: 'voyage/voyage-4',
        timeoutMs: 60,
      }),
    ).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it('上下文化路径同样受预算约束', async () => {
    const fetchImpl = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        }),
    );
    await expect(
      clientWith(fetchImpl as unknown as ReturnType<typeof vi.fn>).embedDocuments({
        documents: [['a', 'b']],
        model: 'voyage/voyage-context-4',
        timeoutMs: 30,
      }),
    ).rejects.toMatchObject({ code: 'TIMEOUT' });
  });
});

describe('EmbeddingClient · 非法响应不入缓存', () => {
  it('维度不符抛错后缓存为空:第二次同参请求仍出网并仍然抛错', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            model: 'text-embedding-3-small',
            data: [{ object: 'embedding', index: 0, embedding: [1, 2, 3] }],
            usage: { prompt_tokens: 1 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    );
    const client = clientWith(fetchImpl as unknown as ReturnType<typeof vi.fn>);
    const req = { texts: ['a'], model: 'text-embedding-3-small' as const, dimensions: 512 };
    await expect(client.embed(req)).rejects.toMatchObject({ code: 'INVALID_MODEL' });
    await expect(client.embed(req)).rejects.toMatchObject({ code: 'INVALID_MODEL' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('维度相符时照常入缓存(自检不该顺手废掉缓存)', async () => {
    const { client, fetchImpl } = harness();
    const req = { texts: ['a'], model: 'voyage/voyage-4' as const, dimensions: 8 };
    await client.embed(req);
    const second = await client.embed(req);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(second.cacheHits).toBe(1);
  });
});

describe('EmbeddingClient · 维度自检覆盖批内每一条', () => {
  it('首条对、后续某条错 → 归主机(SERVER_ERROR)并指出位置,不入缓存', async () => {
    const fetchImpl = respond({
      model: 'text-embedding-3-small',
      data: [
        { object: 'embedding', index: 0, embedding: [1, 2] },
        { object: 'embedding', index: 1, embedding: [1, 2, 3] },
      ],
      usage: { prompt_tokens: 2 },
    });
    const client = clientWith(fetchImpl);
    const req = { texts: ['a', 'b'], model: 'text-embedding-3-small' as const, dimensions: 2 };
    await expect(client.embed(req)).rejects.toMatchObject({ code: 'SERVER_ERROR' });
    await expect(client.embed(req)).rejects.toThrow(/index 1.*requested dimensions=2/);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('上下文化:非首篇非首块的错长度同样被抓出,报文带分组下标', async () => {
    const fetchImpl = respond({
      model: 'voyage/voyage-context-4',
      data: [
        { data: [{ embedding: [1, 2] }, { embedding: [3, 4] }] },
        { data: [{ embedding: [5, 6] }, { embedding: [7, 8, 9] }] },
      ],
    });
    await expect(
      clientWith(fetchImpl).embedDocuments({
        documents: [['a', 'b'], ['c', 'd']],
        model: 'voyage/voyage-context-4',
        dimensions: 2,
      }),
    ).rejects.toThrow(/group 1 index 1/);
  });

  it('全批都对时照常返回(自检不能把合法批判错)', async () => {
    const { client } = harness();
    const r = await client.embed({
      texts: ['a', 'b'],
      model: 'voyage/voyage-4',
      dimensions: 8,
    });
    expect(r.embeddings.every((v) => v.length === 8)).toBe(true);
  });
});

describe('EmbeddingClient · 响应位次必须是双射', () => {
  it('上下文化:外层文档 index 重复 → 拒绝,不静默用最后一组覆盖', async () => {
    const fetchImpl = respond({
      model: 'voyage/voyage-context-4',
      data: [
        { index: 0, data: [{ index: 0, embedding: [1, 1] }] },
        { index: 1, data: [{ index: 0, embedding: [2, 2] }] },
        { index: 1, data: [{ index: 0, embedding: [9, 9] }] },
      ],
    });
    await expect(
      clientWith(fetchImpl).embedDocuments({
        documents: [['a'], ['b']],
        model: 'voyage/voyage-context-4',
      }),
    ).rejects.toMatchObject({ code: 'SERVER_ERROR' });
  });

  it('上下文化:外层项数多于请求文档数 → 拒绝(即使覆盖了全部期望位次)', async () => {
    const fetchImpl = respond({
      model: 'voyage/voyage-context-4',
      data: [
        { index: 0, data: [{ index: 0, embedding: [1, 1] }] },
        { index: 1, data: [{ index: 0, embedding: [2, 2] }] },
      ],
    });
    await expect(
      clientWith(fetchImpl).embedDocuments({
        documents: [['only-one-doc']],
        model: 'voyage/voyage-context-4',
      }),
    ).rejects.toThrow(/document entries, expected 1/);
  });

  it('上下文化:内层 chunk index 重复 → 拒绝(条数对但位次错)', async () => {
    const fetchImpl = respond({
      model: 'voyage/voyage-context-4',
      data: [
        {
          index: 0,
          data: [
            { index: 0, embedding: [1, 1] },
            { index: 0, embedding: [2, 2] },
          ],
        },
      ],
    });
    await expect(
      clientWith(fetchImpl).embedDocuments({
        documents: [['a', 'b']],
        model: 'voyage/voyage-context-4',
      }),
    ).rejects.toThrow(/duplicate document 0 chunk index 0/);
  });

  it('上下文化:外层 index 越界 → 拒绝', async () => {
    const fetchImpl = respond({
      model: 'voyage/voyage-context-4',
      data: [{ index: 7, data: [{ index: 0, embedding: [1, 1] }] }],
    });
    await expect(
      clientWith(fetchImpl).embedDocuments({
        documents: [['a']],
        model: 'voyage/voyage-context-4',
      }),
    ).rejects.toThrow(/out of range/);
  });

  it('扁平形态:index 重复 → 拒绝(旧实现排序后条数对得上就放过了)', async () => {
    const fetchImpl = respond({
      model: 'voyage/voyage-4',
      data: [
        { object: 'embedding', index: 0, embedding: [1, 1] },
        { object: 'embedding', index: 0, embedding: [2, 2] },
      ],
      usage: { prompt_tokens: 2 },
    });
    await expect(
      clientWith(fetchImpl).embed({ texts: ['a', 'b'], model: 'voyage/voyage-4' }),
    ).rejects.toThrow(/duplicate embedding index 0/);
  });

  it('条数对上的坏形态仍报"形状不认识",不被位次校验抢先带偏', async () => {
    const fetchImpl = respond({
      model: 'voyage/voyage-4',
      data: [{ object: 'embedding', index: 0, vector: [1, 1] }],
    });
    await expect(
      clientWith(fetchImpl).embed({ texts: ['a'], model: 'voyage/voyage-4' }),
    ).rejects.toThrow(/unrecognized data shape/);
  });

  it('index 全缺省时退回数组序,照常可用(不能因为收紧把正常响应判错)', async () => {
    const fetchImpl = respond({
      model: 'voyage/voyage-context-4',
      data: [{ data: [{ embedding: [1, 1] }, { embedding: [2, 2] }] }],
    });
    const r = await clientWith(fetchImpl).embedDocuments({
      documents: [['a', 'b']],
      model: 'voyage/voyage-context-4',
    });
    expect(r.embeddings).toEqual([[[1, 1], [2, 2]]]);
  });
});

describe('EmbeddingClient · 默认维度路径也校验批内一致', () => {
  it('不传 dimensions 时,批内长度不一致仍然抛错、不入缓存', async () => {
    const fetchImpl = respond({
      model: 'voyage/voyage-4',
      data: [
        { object: 'embedding', index: 0, embedding: [1, 2, 3, 4] },
        { object: 'embedding', index: 1, embedding: [1, 2] },
      ],
      usage: { prompt_tokens: 2 },
    });
    const client = clientWith(fetchImpl);
    const req = { texts: ['a', 'b'], model: 'voyage/voyage-4' as const };
    await expect(client.embed(req)).rejects.toMatchObject({ code: 'SERVER_ERROR' });
    await expect(client.embed(req)).rejects.toThrow(/mixed vector lengths \(4 then 2\)/);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('不传 dimensions 且全批等长 → 照常返回(不拿 catalog 的 dim 硬判)', async () => {
    const fetchImpl = respond({
      model: 'voyage/voyage-4',
      data: [
        { object: 'embedding', index: 0, embedding: [1, 2, 3] },
        { object: 'embedding', index: 1, embedding: [4, 5, 6] },
      ],
      usage: { prompt_tokens: 2 },
    });
    const r = await clientWith(fetchImpl).embed({
      texts: ['a', 'b'],
      model: 'voyage/voyage-4',
    });
    expect(r.embeddings.map((v) => v.length)).toEqual([3, 3]);
  });

  it('上下文化的默认维度路径同样受约束', async () => {
    const fetchImpl = respond({
      model: 'voyage/voyage-context-4',
      data: [{ data: [{ embedding: [1, 2] }, { embedding: [3, 4, 5] }] }],
    });
    await expect(
      clientWith(fetchImpl).embedDocuments({
        documents: [['a', 'b']],
        model: 'voyage/voyage-context-4',
      }),
    ).rejects.toThrow(/mixed vector lengths/);
  });
});

describe('EmbeddingClient · 缓存命中与新取回混合时的自洽', () => {
  it('上游改默认维度后:清缓存整批重取,交付的向量等长', async () => {
    let width = 2;
    const calls: string[][] = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { input: string[] };
      calls.push(body.input);
      return new Response(
        JSON.stringify({
          model: 'voyage/voyage-4',
          data: body.input.map((_t, index) => ({
            object: 'embedding',
            index,
            embedding: Array.from({ length: width }, (_v, i) => i),
          })),
          usage: { prompt_tokens: 1 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    const client = clientWith(fetchImpl as unknown as ReturnType<typeof vi.fn>);

    const first = await client.embed({ texts: ['a'], model: 'voyage/voyage-4' });
    expect(first.embeddings[0]).toHaveLength(2);

    width = 4;
    const mixed = await client.embed({ texts: ['a', 'b'], model: 'voyage/voyage-4' });

    expect(mixed.embeddings.map((v) => v.length)).toEqual([4, 4]);
    expect(calls[calls.length - 1]).toEqual(['a', 'b']);
    expect(mixed.cacheHits).toBe(0);
  });

  it('维度稳定时不触发重取(复查不能顺手废掉缓存)', async () => {
    const { client, fetchImpl } = harness();
    await client.embed({ texts: ['a'], model: 'voyage/voyage-4' });
    const second = await client.embed({ texts: ['a', 'b'], model: 'voyage/voyage-4' });
    expect(second.cacheHits).toBe(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe('EmbeddingClient · 错误归属与重取的预算', () => {
  it('三种坏法的错误归属:一致地不符归调方,批内矛盾与默认路径都归主机', async () => {
    await expect(
      clientWith(
        respond({
          model: 'voyage/voyage-4',
          data: [
            { object: 'embedding', index: 0, embedding: [1, 2] },
            { object: 'embedding', index: 1, embedding: [3, 4] },
          ],
          usage: { prompt_tokens: 2 },
        }),
      ).embed({ texts: ['a', 'b'], model: 'voyage/voyage-4', dimensions: 4 }),
    ).rejects.toMatchObject({ code: 'INVALID_MODEL' });

    const ragged = () =>
      respond({
        model: 'voyage/voyage-4',
        data: [
          { object: 'embedding', index: 0, embedding: [1, 2, 3, 4] },
          { object: 'embedding', index: 1, embedding: [1, 2] },
        ],
        usage: { prompt_tokens: 2 },
      });
    await expect(
      clientWith(ragged()).embed({
        texts: ['a', 'b'],
        model: 'voyage/voyage-4',
        dimensions: 4,
      }),
    ).rejects.toMatchObject({ code: 'SERVER_ERROR' });
    await expect(
      clientWith(ragged()).embed({ texts: ['a', 'b'], model: 'voyage/voyage-4' }),
    ).rejects.toMatchObject({ code: 'SERVER_ERROR' });
  });

  it('清缓存重取吃同一份预算的剩余量:预算已耗尽时抛 TIMEOUT 而不是再等一轮', async () => {
    let width = 2;
    let calls = 0;
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      calls += 1;
      const body = JSON.parse(String(init?.body)) as { input: string[] };
      if (calls > 1) await new Promise((r) => setTimeout(r, 80));
      return new Response(
        JSON.stringify({
          model: 'voyage/voyage-4',
          data: body.input.map((_t, index) => ({
            object: 'embedding',
            index,
            embedding: Array.from({ length: width }, (_v, i) => i),
          })),
          usage: { prompt_tokens: 1 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    const client = clientWith(fetchImpl as unknown as ReturnType<typeof vi.fn>);
    await client.embed({ texts: ['a'], model: 'voyage/voyage-4' });
    width = 4;
    await expect(
      client.embed({ texts: ['a', 'b'], model: 'voyage/voyage-4', timeoutMs: 60 }),
    ).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(calls).toBe(2);
  });
});

describe('EmbeddingClient · 全命中批次同样复查自洽', () => {
  it('缓存里混着两种维度时,全命中请求也清缓存重取,交付等长', async () => {
    let width = 2;
    const calls: string[][] = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { input: string[] };
      calls.push(body.input);
      return new Response(
        JSON.stringify({
          model: 'voyage/voyage-4',
          data: body.input.map((_t, index) => ({
            object: 'embedding',
            index,
            embedding: Array.from({ length: width }, (_v, i) => i),
          })),
          usage: { prompt_tokens: 1 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    const client = clientWith(fetchImpl as unknown as ReturnType<typeof vi.fn>);

    await client.embed({ texts: ['a'], model: 'voyage/voyage-4' });
    width = 4;
    await client.embed({ texts: ['b'], model: 'voyage/voyage-4' });
    const both = await client.embed({ texts: ['a', 'b'], model: 'voyage/voyage-4' });

    expect(both.embeddings.map((v) => v.length)).toEqual([4, 4]);
    expect(calls[calls.length - 1]).toEqual(['a', 'b']);
    expect(both.cacheHits).toBe(0);
  });

  it('全命中且维度一致时不打网络(复查不能把正常的全命中变成一次请求)', async () => {
    const { client, fetchImpl } = harness();
    await client.embed({ texts: ['a', 'b'], model: 'voyage/voyage-4' });
    const again = await client.embed({ texts: ['a', 'b'], model: 'voyage/voyage-4' });
    expect(again.cacheHits).toBe(2);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('EmbeddingClient · 空向量一律拒绝', () => {
  it('不传 dimensions 且上游 200 回空数组 → SERVER_ERROR,且一条都不入缓存', async () => {
    const fetchImpl = respond({
      model: 'voyage/voyage-4',
      data: [
        { object: 'embedding', index: 0, embedding: [] },
        { object: 'embedding', index: 1, embedding: [] },
      ],
      usage: { prompt_tokens: 2 },
    });
    const client = clientWith(fetchImpl);
    const req = { texts: ['a', 'b'], model: 'voyage/voyage-4' as const };

    await expect(client.embed(req)).rejects.toMatchObject({ code: 'SERVER_ERROR' });
    await expect(client.embed(req)).rejects.toThrow(/empty embedding at index 0/);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('只有其中一条为空也要拒绝(首条正常时不能被首条基准放过)', async () => {
    const fetchImpl = respond({
      model: 'voyage/voyage-4',
      data: [
        { object: 'embedding', index: 0, embedding: [1, 2] },
        { object: 'embedding', index: 1, embedding: [] },
      ],
    });
    await expect(
      clientWith(fetchImpl).embed({ texts: ['a', 'b'], model: 'voyage/voyage-4' }),
    ).rejects.toThrow(/empty embedding at index 1/);
  });

  it('上下文化路径同样拒绝空向量', async () => {
    const fetchImpl = respond({
      model: 'voyage/voyage-context-4',
      data: [{ data: [{ embedding: [1, 2] }, { embedding: [] }] }],
    });
    await expect(
      clientWith(fetchImpl).embedDocuments({
        documents: [['a', 'b']],
        model: 'voyage/voyage-context-4',
      }),
    ).rejects.toThrow(/empty embedding at group 0 index 1/);
  });
});

describe('EmbeddingClient · 缓存项记住上游实际型号', () => {
  function switchableGateway(state: { model: string; width: number }) {
    const inputs: string[][] = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { input: string[] };
      inputs.push(body.input);
      return new Response(
        JSON.stringify({
          object: 'list',
          model: state.model,
          data: body.input.map((_t, index) => ({
            object: 'embedding',
            index,
            embedding: Array.from({ length: state.width }, (_v, i) => i),
          })),
          usage: { prompt_tokens: 1 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    return { fetchImpl, inputs };
  }

  it('全命中时回缓存里记的实际型号,不回请求别名', async () => {
    const state = { model: 'voyage/voyage-4-20250101', width: 2 };
    const { fetchImpl } = switchableGateway(state);
    const client = clientWith(fetchImpl as unknown as ReturnType<typeof vi.fn>);

    const first = await client.embed({ texts: ['a'], model: 'voyage/voyage-4' });
    const second = await client.embed({ texts: ['a'], model: 'voyage/voyage-4' });

    expect(first.modelUsed).toBe('voyage/voyage-4-20250101');
    expect(second.cacheHits).toBe(1);
    expect(second.modelUsed).toBe(first.modelUsed);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('别名换了后端(维度相同)→ 清缓存整批重取,交付的一批同源', async () => {
    const state = { model: 'voyage/voyage-4-20250101', width: 2 };
    const { fetchImpl, inputs } = switchableGateway(state);
    const client = clientWith(fetchImpl as unknown as ReturnType<typeof vi.fn>);

    await client.embed({ texts: ['a'], model: 'voyage/voyage-4' });
    state.model = 'voyage/voyage-4-20260801';
    const mixed = await client.embed({ texts: ['a', 'b'], model: 'voyage/voyage-4' });

    expect(mixed.modelUsed).toBe('voyage/voyage-4-20260801');
    expect(mixed.cacheHits).toBe(0);
    expect(inputs[inputs.length - 1]).toEqual(['a', 'b']);
    expect(mixed.embeddings.map((v) => v.length)).toEqual([2, 2]);
  });

  it('全命中但缓存跨两个型号 → 同样重取(不打网络就交付混合结果是不行的)', async () => {
    const state = { model: 'voyage/voyage-4-20250101', width: 2 };
    const { fetchImpl, inputs } = switchableGateway(state);
    const client = clientWith(fetchImpl as unknown as ReturnType<typeof vi.fn>);

    await client.embed({ texts: ['a'], model: 'voyage/voyage-4' });
    state.model = 'voyage/voyage-4-20260801';
    await client.embed({ texts: ['b'], model: 'voyage/voyage-4' });
    const both = await client.embed({ texts: ['a', 'b'], model: 'voyage/voyage-4' });

    expect(both.cacheHits).toBe(0);
    expect(inputs[inputs.length - 1]).toEqual(['a', 'b']);
    expect(both.modelUsed).toBe('voyage/voyage-4-20260801');
  });

  it('上游不回 model 字段时退回请求别名,且不会因此反复重取', async () => {
    const fetchImpl = respond({
      data: [{ object: 'embedding', index: 0, embedding: [1, 2] }],
      usage: { prompt_tokens: 1 },
    });
    const client = clientWith(fetchImpl);

    const first = await client.embed({ texts: ['a'], model: 'voyage/voyage-4' });
    const second = await client.embed({ texts: ['a'], model: 'voyage/voyage-4' });

    expect(first.modelUsed).toBe('voyage/voyage-4');
    expect(second.modelUsed).toBe('voyage/voyage-4');
    expect(second.cacheHits).toBe(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('EmbeddingClient · 坐标必须是有限数字', () => {
  it('扁平路径:元素是字符串 → SERVER_ERROR,不入缓存', async () => {
    const fetchImpl = respond({
      model: 'voyage/voyage-4',
      data: [{ object: 'embedding', index: 0, embedding: ['0.1', '0.2'] }],
    });
    const client = clientWith(fetchImpl);
    const req = { texts: ['a'], model: 'voyage/voyage-4' as const };

    await expect(client.embed(req)).rejects.toMatchObject({ code: 'SERVER_ERROR' });
    await expect(client.embed(req)).rejects.toThrow(/coordinate 0 is not a finite number/);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('扁平路径:null / 对象混在中间也拒(不是只看首个元素)', async () => {
    const fetchImpl = respond({
      model: 'voyage/voyage-4',
      data: [{ object: 'embedding', index: 0, embedding: [0.1, null, 0.3] }],
    });
    await expect(
      clientWith(fetchImpl).embed({ texts: ['a'], model: 'voyage/voyage-4' }),
    ).rejects.toThrow(/coordinate 1 is not a finite number \(got object\)/);
  });

  it('NaN / Infinity 也拒(会让余弦相似度整列变成 NaN)', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response('{"model":"voyage/voyage-4","data":[{"index":0,"embedding":[1e999,2]}]}', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    await expect(
      clientWith(fetchImpl).embed({ texts: ['a'], model: 'voyage/voyage-4' }),
    ).rejects.toThrow(/coordinate 0 is not a finite number \(got Infinity\)/);
  });

  it('上下文化路径:嵌套形态同样逐坐标校验', async () => {
    const fetchImpl = respond({
      model: 'voyage/voyage-context-4',
      data: [{ data: [{ embedding: [1, 2] }, { embedding: [3, '4'] }] }],
    });
    await expect(
      clientWith(fetchImpl).embedDocuments({
        documents: [['a', 'b']],
        model: 'voyage/voyage-context-4',
      }),
    ).rejects.toThrow(/document 0 chunk 1 embedding coordinate 1 is not a finite number/);
  });

  it('嵌套形态里 embedding 是字符串 → 明确报"不是数组",不被 .length 蒙过去', async () => {
    const fetchImpl = respond({
      model: 'voyage/voyage-context-4',
      data: [{ data: [{ embedding: 'abcd' }] }],
    });
    await expect(
      clientWith(fetchImpl).embedDocuments({
        documents: [['a']],
        model: 'voyage/voyage-context-4',
      }),
    ).rejects.toThrow(/document 0 chunk 0 embedding is not an array \(got string\)/);
  });
});

it('records every paid response before vector validation and skips full cache hits', async () => {
  const observe = vi.fn(async (_body: unknown) => {});
  const close = vi.fn();
  const createUsageRecorder = vi.fn(() => ({ observe, close }));
  let valid = true;
  const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ model: 'actual-embedding',
    usage: { prompt_tokens: 5 }, data: valid ? [{ index: 0, embedding: [1, 2, 3, 4] }] : [],
  }), { status: 200 }));
  const client = new EmbeddingClient({ baseUrl: 'https://gateway.invalid', getApiKey: () => 'test-key',
    fetchImpl, createUsageRecorder });
  await client.embed({ model: 'text-embedding-3-small', texts: ['same'] });
  await client.embed({ model: 'text-embedding-3-small', texts: ['same'] });
  expect(fetchImpl).toHaveBeenCalledOnce();
  expect(observe).toHaveBeenCalledOnce();
  valid = false;
  await expect(client.embed({ model: 'text-embedding-3-small', texts: ['new'] })).rejects.toThrow();
  expect(observe).toHaveBeenCalledTimes(2);
  expect(close).toHaveBeenCalledTimes(2);
});
