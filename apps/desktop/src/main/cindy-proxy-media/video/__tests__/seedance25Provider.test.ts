import { describe, it, expect, vi } from 'vitest';
import {
  createSeedance25Provider,
  createSeedanceProvider,
} from '../providers/seedance.js';
import { VideoProviderRegistry } from '../registry.js';
import { submitAndAwaitVideo } from '../run.js';
import type { VideoGenerationRequest } from '../types.js';

const BASE_URL = 'https://llm-proxy.example.test';
const SUBMIT_URL = `${BASE_URL}/volcengine/api/v3/contents/generations/tasks`;
const ALIAS = 'bytedance/seedance-2.5';
const MODEL = 'bytedance/seedance-2.5';

function makeProvider(fakeFetch: typeof fetch) {
  return createSeedance25Provider({
    baseUrl: BASE_URL,
    getApiKey: () => 'test-key',
    fetchImplementation: fakeFetch,
  });
}

interface SeedanceSubmitBody {
  model: string;
  content: Array<Record<string, unknown>>;
  duration: number;
  resolution: string;
  ratio: string;
  generate_audio?: boolean;
}

function makeSubmitMock(): {
  fetchMock: typeof fetch;
  bodyOf: (i?: number) => SeedanceSubmitBody;
} {
  const calls: RequestInit[] = [];
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    calls.push(init ?? {});
    return new Response(JSON.stringify({ id: 'cgt-25-FAKE' }), { status: 200 });
  }) as unknown as typeof fetch;
  return {
    fetchMock,
    bodyOf: (i = 0) => JSON.parse(calls[i].body as string),
  };
}

async function submitBodyOf(req: VideoGenerationRequest): Promise<SeedanceSubmitBody> {
  const { fetchMock, bodyOf } = makeSubmitMock();
  await makeProvider(fetchMock).submit(req, ALIAS);
  return bodyOf();
}

describe('seedance 2.5 · capabilities', () => {
  const p = makeProvider(vi.fn() as unknown as typeof fetch);

  it('alias 是插件契约名、provider.id 是内部名,内部 model 是网关映射名', () => {
    expect(p.capabilities.modelAliases).toHaveLength(1);
    expect(p.capabilities.modelAliases[0].alias).toBe(ALIAS);
    expect(p.capabilities.modelAliases[0].internalModel).toBe(MODEL);
    expect(p.id).toBe('seedance-2.5');
  });

  it('分辨率 480p / 720p / 1080p(方舟 2026-08-17 起开放 2.5 原生 1080p)', () => {
    expect(p.capabilities.supportedResolutions).toEqual(['480p', '720p', '1080p']);
  });

  it('时长覆盖 4–30 的每个整数秒,边界内含 4 与 30、外侧不含 3 与 31', () => {
    const d = p.capabilities.supportedDurations;
    expect(d).toHaveLength(27);
    expect(d).toContain(4);
    expect(d).toContain(30);
    expect(d).not.toContain(3);
    expect(d).not.toContain(31);
  });

  it('adaptive 是默认值但不在 supportedRatios 里(公布了插件也传不进来)', () => {
    expect(p.capabilities.defaults.ratio).toBe('adaptive');
    expect(p.capabilities.supportedRatios).not.toContain('adaptive');
    expect(p.capabilities.supportedRatios).toEqual([
      '16:9',
      '9:16',
      '1:1',
      '4:3',
      '3:4',
    ]);
  });

  it('有音频开关,上游默认出声(同 2.0 的原生音画同生)', () => {
    expect(p.capabilities.supportsAudio).toBe(true);
    expect(p.capabilities.audioDefault).toBe(true);
  });
});

describe('seedance 2.5 · submit body shape', () => {
  it('model 用网关映射名,URL 与 2.0 同一个 endpoint', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init: init ?? {} });
      return new Response(JSON.stringify({ id: 'cgt-25-1' }), { status: 200 });
    }) as unknown as typeof fetch;

    const handle = await makeProvider(fetchMock).submit(
      { prompt: '海浪拍打礁石', duration: 8, resolution: '720p' },
      'bytedance/seedance-2.5',
    );
    expect(handle.providerId).toBe('seedance-2.5');
    expect(handle.taskId).toBe('cgt-25-1');
    expect(handle.modelUsed).toBe(MODEL);
    expect(calls[0].url).toBe(SUBMIT_URL);
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer test-key');
    expect(JSON.parse(calls[0].init.body as string).model).toBe(MODEL);
  });

  it.each([{}, { ratio: 'adaptive' }])('显式发送默认时长、分辨率和 adaptive 画幅 %j', async params => {
    expect(await submitBodyOf({ prompt: '一只猫打哈欠', fps: 24, ...params })).toEqual({
      model: MODEL,
      content: [{ type: 'text', text: '一只猫打哈欠' }],
      duration: 5,
      resolution: '720p',
      ratio: 'adaptive',
    });
  });

  it('文生视频保留显式画幅、分辨率和时长', async () => {
    expect(await submitBodyOf({ prompt: 'p', duration: 4, resolution: '1080p', ratio: '16:9' }))
      .toMatchObject({ duration: 4, resolution: '1080p', ratio: '16:9' });
  });

  it('首帧或首尾帧场景保留显式画幅，由上游校验', async () => {
    for (const images of [
      ['data:image/png;base64,ONE'],
      ['data:image/png;base64,ONE', 'data:image/png;base64,TWO'],
    ]) {
      const body = await submitBodyOf({ prompt: 'p', ratio: '9:16', images });
      expect(body.ratio, `images=${images.length}`).toBe('9:16');
    }
  });

  it('参考图场景保留显式画幅', async () => {
    const body = await submitBodyOf({
      prompt: '[图片1] 的猫',
      ratio: '4:3',
      refMode: 'reference_image',
      images: ['data:image/png;base64,ONE'],
    });
    expect(body.ratio).toBe('4:3');
  });

  it('文生和图生都将 30 秒写入顶层 duration', async () => {
    expect((await submitBodyOf({ prompt: 'p', duration: 30 })).duration).toBe(30);
    expect((await submitBodyOf({
      prompt: 'p',
      duration: 30,
      images: ['data:image/png;base64,ONE'],
    })).duration).toBe(30);
  });

  it('音频开关走顶层 generate_audio,三态(不传就不写这个键)', async () => {
    const { fetchMock, bodyOf } = makeSubmitMock();
    const p = makeProvider(fetchMock);
    await p.submit({ prompt: 'p', duration: 5 }, 'bytedance/seedance-2.5');
    expect('generate_audio' in bodyOf(0)).toBe(false);

    for (const [i, audio] of [true, false].entries()) {
      await p.submit({ prompt: 'p', duration: 5, audio }, 'bytedance/seedance-2.5');
      const body = bodyOf(i + 1);
      expect(body.generate_audio, `audio=${audio}`).toBe(audio);
      expect(body.content[0].text as string).not.toContain('audio');
    }
  });

  it('参考图 role 与 2.0 同源:首尾帧分 first_frame / last_frame,参考图模式全 reference_image', async () => {
    const { fetchMock, bodyOf } = makeSubmitMock();
    const p = makeProvider(fetchMock);

    await p.submit(
      { prompt: 'p', images: ['data:image/png;base64,A', 'data:image/png;base64,B'] },
      'bytedance/seedance-2.5',
    );
    expect(bodyOf(0).content[1].role).toBe('first_frame');
    expect(bodyOf(0).content[2].role).toBe('last_frame');

    await p.submit(
      {
        prompt: 'p',
        refMode: 'reference_image',
        images: ['data:image/png;base64,A', 'data:image/png;base64,B'],
      },
      'bytedance/seedance-2.5',
    );
    expect(bodyOf(1).content.slice(1).map((c) => c.role)).toEqual([
      'reference_image',
      'reference_image',
    ]);
  });

  it('未知 alias 提交前就拒,话术带本 provider 的名字', async () => {
    const fetchMock = vi.fn(async () =>
      new Response('{}', { status: 200 }),
    ) as unknown as typeof fetch;
    const p = makeProvider(fetchMock);
    await expect(p.submit({ prompt: 'x' }, 'seedance-fast')).rejects.toThrow(
      /seedance-2\.5: unknown alias/,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('seedance 2.5 · poll / 错误话术', () => {
  const handle = {
    providerId: 'seedance-2.5',
    taskId: 'cgt-25-X',
    modelUsed: MODEL,
    submittedAt: 0,
  };

  it('succeeded → 带 video_url 与上游上报的 meta', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          id: 'cgt-25-X',
          status: 'succeeded',
          content: { video_url: 'https://tos.example/v25.mp4' },
          duration: 30,
          resolution: '720p',
          ratio: '9:16',
          framespersecond: 24,
        }),
        { status: 200 },
      ),
    ) as unknown as typeof fetch;
    const status = await makeProvider(fetchMock).poll(handle);
    expect(status.state).toBe('succeeded');
    if (status.state === 'succeeded') {
      expect(status.videoUrl).toBe('https://tos.example/v25.mp4');
      expect(status.meta).toMatchObject({ durationSec: 30, resolution: '720p', ratio: '9:16' });
    }
  });

  it('succeeded 但没有 video_url → failed,话术带 provider 名', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({ id: 'cgt-25-X', status: 'succeeded', content: {} }),
        { status: 200 },
      ),
    ) as unknown as typeof fetch;
    const status = await makeProvider(fetchMock).poll(handle);
    expect(status.state).toBe('failed');
    if (status.state === 'failed') {
      expect(status.error).toContain('seedance-2.5');
    }
  });

  it('failed 且上游没给 message → 兜底话术带 provider 名', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ id: 'cgt-25-X', status: 'failed' }), { status: 200 }),
    ) as unknown as typeof fetch;
    const status = await makeProvider(fetchMock).poll(handle);
    expect(status.state).toBe('failed');
    if (status.state === 'failed') {
      expect(status.error).toContain('seedance-2.5 task failed');
    }
  });
});

describe('seedance 2.5 · 经执行器端到端', () => {
  function makeRegistry(fetchMock: typeof fetch): VideoProviderRegistry {
    const r = new VideoProviderRegistry();
    r.register(makeProvider(fetchMock));
    return r;
  }

  it('时长 30 秒走得通,而 31 秒被拒(4–30 的边界在执行器上生效)', async () => {
    const fetchMock = vi.fn() as unknown as typeof fetch;
    await expect(
      submitAndAwaitVideo(makeRegistry(fetchMock), {
        alias: 'bytedance/seedance-2.5',
        prompt: 'p',
        duration: 31,
      }),
    ).rejects.toThrow(/does not support duration 31/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('不传画面参数 → 请求和回执均使用默认 adaptive', async () => {
    const bodies: string[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        bodies.push(init.body as string);
        return new Response(JSON.stringify({ id: 'cgt-25-E2E' }), { status: 200 });
      }
      if (url.endsWith('/cgt-25-E2E')) {
        return new Response(
          JSON.stringify({
            id: 'cgt-25-E2E',
            status: 'succeeded',
            content: { video_url: 'https://tos.example/e2e.mp4' },
          }),
          { status: 200 },
        );
      }
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { 'content-type': 'video/mp4' },
      });
    }) as unknown as typeof fetch;

    const r = await submitAndAwaitVideo(makeRegistry(fetchMock), {
      alias: 'bytedance/seedance-2.5',
      prompt: '雨中的城市',
    });

    expect(JSON.parse(bodies[0])).toMatchObject({
      content: [{ type: 'text', text: '雨中的城市' }],
      duration: 5,
      resolution: '720p',
      ratio: 'adaptive',
    });
    expect(r.modelUsed).toBe(MODEL);
    expect(r.effectiveParams).toMatchObject({
      duration: 5,
      resolution: '720p',
      ratio: 'adaptive',
      audio: true,
    });
  });
});

describe('两代值域互不放宽(同一执行器下的隔离)', () => {
  function makeBothRegistry(fetchImplementation: typeof fetch): VideoProviderRegistry {
    const stub = { baseUrl: BASE_URL, getApiKey: () => 'k', fetchImplementation };
    const r = new VideoProviderRegistry();
    r.register(createSeedanceProvider(stub));
    r.register(createSeedance25Provider(stub));
    return r;
  }

  async function rejection(
    alias: string,
    params: { duration?: number; resolution?: string },
  ): Promise<{ message: string; fetched: boolean }> {
    const fetchMock = vi.fn(async () => {
      throw new Error('__submitted__');
    }) as unknown as typeof fetch;
    try {
      await submitAndAwaitVideo(makeBothRegistry(fetchMock), {
        alias,
        prompt: 'p',
        ...params,
      });
      return { message: '(未拒)', fetched: true };
    } catch (e) {
      return {
        message: (e as Error).message,
        fetched: (fetchMock as unknown as ReturnType<typeof vi.fn>).mock.calls.length > 0,
      };
    }
  }

  it('时长 30:2.5 放行,2.0 明拒(2.5 的宽值域没有替 2.0 放宽)', async () => {
    const v20 = await rejection('seedance-fast', { duration: 30 });
    expect(v20.message).toMatch(/does not support duration 30/);
    expect(v20.fetched).toBe(false);

    const v25 = await rejection('bytedance/seedance-2.5', { duration: 30 });
    expect(v25.message).not.toMatch(/does not support duration/);
    expect(v25.fetched).toBe(true);
  });

  it('1080p:两代都放行,走到提交', async () => {
    const v25 = await rejection('bytedance/seedance-2.5', { resolution: '1080p' });
    expect(v25.message).not.toMatch(/does not support resolution/);
    expect(v25.fetched).toBe(true);

    const v20 = await rejection('seedance-fast', { resolution: '1080p' });
    expect(v20.message).not.toMatch(/does not support resolution/);
    expect(v20.fetched).toBe(true);
  });
});
