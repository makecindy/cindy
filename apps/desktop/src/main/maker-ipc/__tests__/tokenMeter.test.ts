import { describe, expect, it } from 'vitest';

import {
  measureRetained,
  meterRouteFor,
  scheduleTokenMeterRecord,
  shouldMeterRequest,
  warmRetainedCounts,
} from '../tokenMeter/attach.js';
import { tokenMeterTurnUsageOf } from '../tokenMeter/collect.js';
import { rehydrateModelRequestPayload } from '@cindy/maker-core/tool-lifecycle';
import {
  addEstimationSample,
  createEstimatorState,
  estimateTokens,
  estimateWithFit,
  fitEstimator,
} from '../tokenMeter/estimator.js';
import {
  countFeatureChars,
  countsTotalOf,
  emptyFeatureCounts,
  featureCountsOfRequestBody,
  featureCountsOfRequestBodyAsync,
  serializeUnknownValueAsync,
  TOKEN_METER_RENDER_VERSION,
  type FeatureCounts,
} from '../tokenMeter/features.js';
import { RESIDUAL_GATE, TokenMeterLedger, type TokenMeterRouteKey } from '../tokenMeter/ledger.js';
import { resetTokenMeter, tokenMeter } from '../tokenMeter/index.js';

const ROUTE: TokenMeterRouteKey = {
  agentKind: 'pi',
  providerId: 'provider-test',
  model: 'model-test',
};

/** 计量入账走 setImmediate 旁路：等两拍确保回调已跑完。 */
async function waitForMeterBypass(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));
}
import type { ToolResultRetention } from '../../cindy-brain/toolResultRetention.js';
import { FEATURE_PRIOR, MIN_FIT_SAMPLES } from '../tokenMeter/priors.js';

/** A route whose real tokens follow a fixed composition, so a fitted model can be checked
 *  against a known answer instead of against its own output. */
function sampleFor(counts: FeatureCounts): number {
  return (
    1_000 +
    counts.han * 1.0 +
    counts.kana * 0.6 +
    counts.hangul * 0.8 +
    counts.latin * 0.25 +
    counts.digits * 1.2 +
    counts.ws * 0.05 +
    counts.punct * 0.35 +
    counts.other * 1.5
  );
}

describe('token meter features', () => {
  it('classifies every character class the offline prior was fitted on', () => {
    const counts = emptyFeatureCounts();
    countFeatureChars(counts, '中文あア한글ab12 \t\n,.;');

    expect(counts.han).toBe(2);
    expect(counts.kana).toBe(2);
    expect(counts.hangul).toBe(2);
    expect(counts.latin).toBe(2);
    expect(counts.digits).toBe(2);
    expect(counts.ws).toBe(3);
    expect(counts.punct).toBe(3);
  });

  it('resolves retained placeholders to the same counts as the rehydrated body', () => {
    // 占位符按计数还原（attach.ts）必须与按文本还原（rehydrate）逐类一致；
    // 否则折叠前后两边的口径不同，saved 会被占位符的 35 字符污染。
    const body = {
      messages: [
        { role: 'user', content: '__cindy_retained__:0123456789abcdef' },
        { role: 'assistant', content: '总结：中文八个字符' },
      ],
    };
    const retention = new Map([
      ['0123456789abcdef', ' detained tool output, ascii words plus 12345 digits! '],
    ]);
    const rehydrated = rehydrateModelRequestPayload(body, (token) => retention.get(token));
    const expected = featureCountsOfRequestBody(rehydrated as Record<string, unknown>);
    const actual = featureCountsOfRequestBody(body, (value) => {
      if (!value.startsWith('__cindy_retained__:')) return undefined;
      const text = retention.get(value.slice('__cindy_retained__:'.length));
      // 还原不全返回 null：占位符不还原成 35 字符错计，样本稍后按 unfilled 丢弃。
      if (text === undefined) return null;
      const counts = emptyFeatureCounts();
      countFeatureChars(counts, text);
      return counts;
    });
    expect(actual).toEqual(expected);
    expect(actual.han).toBe(8);
    expect(actual.latin).toBeGreaterThan(20);
  });

  it('counts only failed placeholder lookups as unfilled', async () => {
    const hit = '__cindy_retained__:0123456789abcdef';
    const miss = '__cindy_retained__:ffffffffffffffff';
    const plain = '普通文本不计入还原失败 plain ascii 12345';
    const body = {
      messages: [
        { role: 'user', content: hit },
        { role: 'assistant', content: plain },
        { role: 'tool', content: miss },
      ],
    };
    const retention = {
      // 第 26 轮语义：unfilled 只来自「条目存活但读失败」——meta 必须在场；
      // 条目剪除的占位符按字面量计数（见 stale-echo 用例），不再算 unfilled。
      meta: (token: string) => ({ token, ownerId: 'owner-1', sessionId: 'session-1' }) as never,
      readFull: (token: string) =>
        token === '0123456789abcdef'
          ? ' detained tool output, ascii words plus 12345 digits! '
          : undefined,
    } as unknown as ToolResultRetention;
    const result = await measureRetained(body as Record<string, unknown>, retention, undefined);
    // 只有还原失败的占位符算 unfilled；普通 role/文本串不算。
    expect(result.unfilled).toBe(1);
    // 等价性对照只用可还原的体（不可还原的样本整体丢弃，计数无意义）。
    const resolvable = {
      messages: [body.messages[0], body.messages[1]],
    };
    const expected = featureCountsOfRequestBody(
      rehydrateModelRequestPayload(resolvable, (token) =>
        retention.readFull(token, 'owner-1'),
      ) as Record<string, unknown>,
    );
    const actual = await measureRetained(
      resolvable as Record<string, unknown>,
      retention,
      undefined,
    );
    expect(actual.counts).toEqual(expected);
  });

  it('resolves retained tokens nested inside unknown blocks before serialization', async () => {
    // Gemini functionResponse 的嵌套结果串被替换成整串占位符后，容器对象
    // 走 countUnknown 序列化；深扫必须先还原原文，而不是把 JSON 字面量当正文。
    const token = '__cindy_retained__:fedcba9876543210';
    const body = {
      contents: [
        {
          role: 'user',
          parts: [{ functionResponse: { name: 'read', response: { output: token } } }],
        },
      ],
    };
    const retainedText = ' retained chinese 汉字内容 plus ascii tail ';
    const retention = {
      meta: (t: string) =>
        t === 'fedcba9876543210'
          ? ({ token: t, ownerId: 'owner-1', sessionId: 'session-1' } as never)
          : undefined,
      readFull: (t: string) => (t === 'fedcba9876543210' ? retainedText : undefined),
    } as unknown as ToolResultRetention;
    const result = await measureRetained(body as Record<string, unknown>, retention, undefined);
    expect(result.unfilled).toBe(0);
    expect(result.counts.latin).toBeGreaterThan(0);
    expect(result.counts.han).toBeGreaterThan(0);
    // 与文本还原口径严格相等：同一原文、同一特征计数。
    const expected = featureCountsOfRequestBody(
      rehydrateModelRequestPayload(body, (t) => retention.readFull(t, 'owner-1')) as Record<
        string,
        unknown
      >,
    );
    expect(result.counts).toEqual(expected);
  });

  it('warms first-seen retained tokens up front; the formal walk never reads the store', async () => {
    // Codex 第 18 轮：读盘与计数都在预热阶段完成，正式走查只查缓存。最小失败输入：
    // 同一体第二次计量时换成关掉读盘的 store——若正式走查还在读盘，还原失败
    // （unfilled=1）→ 红；只查缓存则计数与首次逐字节相等。
    const text = (t: string): string => ` retained 汉字正文 ${t} plus ascii tail `;
    const retention = {
      meta: (t: string) => ({ token: t, ownerId: 'owner-1', sessionId: 'session-1' }) as never,
      readFull: (t: string) => text(t),
    } as unknown as ToolResultRetention;
    const body = {
      messages: [{ role: 'tool', content: '__cindy_retained__:aaaa111122223333' }],
    };
    const first = await measureRetained(body as Record<string, unknown>, retention, undefined);
    expect(first.unfilled).toBe(0);
    const expected = featureCountsOfRequestBody(
      rehydrateModelRequestPayload(body, (t) => text(t)) as Record<string, unknown>,
    );
    expect(first.counts).toEqual(expected);

    const closedStore = {
      meta: () => undefined,
      readFull: () => undefined,
    } as unknown as ToolResultRetention;
    const second = await measureRetained(body as Record<string, unknown>, closedStore, undefined);
    // Codex 第 26 轮语义：条目全部剪除 → 桥接侧不会还原，线上是字面占位符文本。
    // 计数按字面量进行（不再回退全局缓存拿旧请求的计数），也不 fail-closed。
    expect(second.unfilled).toBe(0);
    expect(second.counts).toEqual(featureCountsOfRequestBody(body as Record<string, unknown>));
  });

  it('prefers the async retention read when the store provides one', async () => {
    // Codex 第 20 轮：retention 文件可达数百 MB，同步 readFull 会在主循环上冻结；
    // 预热必须走 readFullAsync。判别：store 两个读法都提供，同步读投毒并计数，
    // 预热仍拿到正确文本且同步读从未被调用。
    const text = (t: string): string => ` retained 汉字正文 ${t} plus ascii tail `;
    let syncReads = 0;
    const retention = {
      meta: (t: string) => ({ token: t, ownerId: 'owner-1', sessionId: 'session-1' }) as never,
      readFull: (t: string) => {
        syncReads += 1;
        return ` poison ${t} `;
      },
      readFullAsync: async (t: string) => text(t),
    } as unknown as ToolResultRetention;
    const body = {
      messages: [{ role: 'tool', content: '__cindy_retained__:eeee111122223333' }],
    };
    const result = await measureRetained(body as Record<string, unknown>, retention, undefined);
    expect(result.unfilled).toBe(0);
    const expected = featureCountsOfRequestBody(
      rehydrateModelRequestPayload(body, text) as Record<string, unknown>,
    );
    expect(result.counts).toEqual(expected);
    expect(syncReads).toBe(0);
  });

  it('pins every token of the current request while warming beyond the cache capacity', async () => {
    // Codex 第 22 轮：单个请求可见的 token 数可能超过全局缓存容量（1024）。
    // 逐出若波及当前请求，最早预热的 token 在正式走查时失配 → unfilled →
    // 整轮样本被误弃。本地表把本请求的计数钉住后不再可能发生：旧形态下
    // 本用例 unfilled=1（第 1 个 token 被逐出），新形态必须为 0。
    const retention = {
      meta: (t: string) => ({ token: t, ownerId: 'owner-1', sessionId: 'session-1' }) as never,
      readFull: (t: string) => ` payload ${t} 汉字 `,
    } as unknown as ToolResultRetention;
    const tokens = Array.from({ length: 1025 }, (_, i) => i.toString(16).padStart(16, '0'));
    const body = {
      messages: [{ role: 'tool', content: tokens.map((t) => `__cindy_retained__:${t}`) }],
    };
    const result = await measureRetained(body as Record<string, unknown>, retention, undefined);
    expect(result.unfilled).toBe(0);
    const expected = featureCountsOfRequestBody(
      rehydrateModelRequestPayload(body, (t) => ` payload ${t} 汉字 `) as Record<string, unknown>,
    );
    expect(result.counts).toEqual(expected);
  });

  it('rejects partial retained-text counts when the chunked read fails mid-stream', async () => {
    // Codex 第 23 轮：readChunkedAsync 先交付分块、后读失败 resolve false 时，
    // 已计入的分块只是残片。旧形态残片仍进本地表与全局缓存 → unfilled=0、
    // 低计特征拿真实用量训练错误路由系数；新形态必须按未命中 fail-closed。
    const retention = {
      meta: (t: string) => ({ token: t, ownerId: 'owner-1', sessionId: 'session-1' }) as never,
      readChunkedAsync: async (
        _t: string,
        _o: string | undefined,
        onChunk: (chunk: string) => Promise<void> | void,
      ) => {
        await onChunk(' 残片汉字 '); // 第一块成功交付
        return false; // 后续读失败
      },
    } as unknown as ToolResultRetention;
    const body = {
      messages: [{ role: 'tool', content: '__cindy_retained__:ffff111122223333' }],
    };
    const first = await measureRetained(body as Record<string, unknown>, retention, undefined);
    expect(first.unfilled).toBe(1);
    // 未写缓存：第二次预热仍按未命中处理（残片绝不能被后续请求复用）。
    const second = await measureRetained(body as Record<string, unknown>, retention, undefined);
    expect(second.unfilled).toBe(1);
  });

  it('binds retained-count cache hits to the owning session', async () => {
    // Codex 第 24 轮：插件可能把 A 会话保留清单里的 token 回显进 B 会话请求，
    // 纯 token 键的全局缓存命中会绕过读路径的归属校验，把 A 的特征算进 B 的配对。
    // 旧形态：owner-1 预热后 owner-2 直接命中缓存（han>0、unfilled=0）→ 红；
    // 新形态：B 按未预热处理（unfilled=1、han=0），且不污染 A 的缓存命中。
    let reads = 0;
    const retention = {
      meta: (t: string) => ({ token: t, ownerId: 'owner-1', sessionId: 'session-1' }) as never,
      readChunkedAsync: async (
        t: string,
        ownerId: string | undefined,
        onChunk: (chunk: string) => Promise<void> | void,
      ) => {
        if (t !== 'abcd111122223333' || ownerId !== 'owner-1') return false;
        reads += 1;
        await onChunk(' 汉字载荷 ');
        return true;
      },
    } as unknown as ToolResultRetention;
    const body = {
      messages: [{ role: 'tool', content: '__cindy_retained__:abcd111122223333' }],
    };
    const ownerA = await measureRetained(body as Record<string, unknown>, retention, 'owner-1');
    expect(ownerA.unfilled).toBe(0);
    expect(ownerA.counts.han).toBeGreaterThan(0);
    const ownerB = await measureRetained(body as Record<string, unknown>, retention, 'owner-2');
    expect(ownerB.unfilled).toBe(1);
    expect(ownerB.counts.han).toBe(0);
    // B 的未命中不读写 A 的条目：A 第二次仍命中缓存（不再碰盘）。
    const ownerAagain = await measureRetained(
      body as Record<string, unknown>,
      retention,
      'owner-1',
    );
    expect(ownerAagain.unfilled).toBe(0);
    expect(ownerAagain.counts.han).toBeGreaterThan(0);
    expect(reads).toBe(1);
  });

  it('keeps data-URI retention content excluded from retained counts', async () => {
    // Codex 第 24 轮：保留值本身是大 data URI 时，旧形态把 base64 正文全量计数，
    // 内联同值却被 SKIP_REPLACER 排除 → 折叠该字段虚报几千节省；
    // 新形态预热判定首块为 data URI 后按 0 计（unfilled=0、全类计数为 0），
    // 且零计数入缓存：第二次测量不再读盘。
    let reads = 0;
    const uri = 'data:image/png;base64,' + 'Q'.repeat(100_000);
    const retention = {
      meta: (t: string) => ({ token: t, ownerId: 'owner-1', sessionId: 'session-1' }) as never,
      readFull: (t: string) => {
        reads += 1;
        return t === 'beef111122223333' ? uri : ' 普通 汉字 ';
      },
    } as unknown as ToolResultRetention;
    const body = {
      messages: [
        { role: 'tool', content: '__cindy_retained__:beef111122223333' },
        { role: 'tool', content: '__cindy_retained__:cafe111122223333' },
      ],
    };
    const first = await measureRetained(body as Record<string, unknown>, retention, 'owner-1');
    expect(first.unfilled).toBe(0);
    expect(first.counts.han).toBe(4); // 仅普通文本 token 的汉字；data URI 贡献 0
    expect(first.counts.latin).toBe(8); // 仅正文框架（两条 tool role）的拉丁字符；base64 全体被排除
    const second = await measureRetained(body as Record<string, unknown>, retention, 'owner-1');
    expect(second.counts.han).toBe(4);
    expect(reads).toBe(2); // 零计数已入缓存，第二次不重读
  });

  it('skips prewarming placeholders inside media blocks and SKIP_KEYS', async () => {
    // Codex 第 25 轮：计量走查在媒体块容器处分流（MEDIA_BLOCK_TYPES 与
    // Gemini inlineData/fileData 形态），里面的占位符永远不会被解析；SKIP_KEYS
    // 下的字段同样不进计数。预热却仍去读它们的保留文件（可达数百 MB）纯屑白耗。
    // 预热走查镜像同一组排除分支；毒化读证明媒体块/SKIP_KEYS 的 token 没被读，
    // 普通文本 token 照常预热（unfilled=0）。
    const seen: string[] = [];
    const retention = {
      meta: (t: string) => ({ token: t, ownerId: 'owner-1', sessionId: 'session-1' }) as never,
      readFull: (t: string) => {
        seen.push(t);
        if (t !== 'feed111122223333') {
          throw new Error('excluded token must not be prewarmed: ' + t);
        }
        return ' 普通汉字 ';
      },
    } as unknown as ToolResultRetention;
    const body = {
      messages: [
        {
          role: 'user',
          content: [
            { type: 'input_image', image_url: { url: '__cindy_retained__:beef111122223333' } },
            { inlineData: { mimeType: 'image/png', data: '__cindy_retained__:cafe111122223333' } },
            {
              type: 'text',
              text: '__cindy_retained__:feed111122223333',
              signature: '__cindy_retained__:dead111122223333',
            },
          ],
        },
      ],
    };
    const first = await measureRetained(body as Record<string, unknown>, retention, 'owner-1');
    expect(first.unfilled).toBe(0); // 被排除的占位符走查从不询问；文本占位符已预热
    expect(seen).toEqual(['feed111122223333']);
    expect(first.counts.han).toBe(4); // 普通文本 token 的汉字
  });

  it('counts a stale echoed token as its literal text instead of failing the sample', async () => {
    // Codex 第 26 轮：同 owner 的有状态插件把上一请求的 token 回声进新请求，
    // 旧保留条目已剪除、桥接侧不会还原——线上是 35 字符的字面占位符文本。
    // 旧形态：全局缓存回退把上一请求的旧计数塞进来（配对上从未发出的特征）；
    // 新形态：存活判定前置，剪除条目不读、不命中缓存，按字面量计数，样本存活。
    let prune = false;
    const reads: string[] = [];
    const retention = {
      meta: (t: string) =>
        prune && t === 'aaaa111122223333'
          ? undefined
          : ({ token: t, ownerId: 'owner-1', sessionId: 'session-1' } as never),
      readFull: (t: string) => {
        reads.push(t);
        if (prune && t === 'aaaa111122223333') throw new Error('pruned entry must not be read');
        return ` 保留正文 ${t} 汉字 `;
      },
    } as unknown as ToolResultRetention;
    const firstBody = {
      messages: [{ role: 'tool', content: '__cindy_retained__:aaaa111122223333' }],
    };
    // 第一跑：条目存活，预热并写全局缓存（模拟上一请求留下的缓存）。
    const first = await measureRetained(firstBody as Record<string, unknown>, retention, 'owner-1');
    expect(first.unfilled).toBe(0);
    expect(reads).toEqual(['aaaa111122223333']);

    // 第二跑：条目已剪除 + 同 owner 回声进新请求，旁边有正常存活的 token。
    prune = true;
    const secondBody = {
      messages: [
        { role: 'user', content: '__cindy_retained__:aaaa111122223333' },
        { role: 'tool', content: '__cindy_retained__:bbbb222233334444' },
      ],
    };
    const second = await measureRetained(
      secondBody as Record<string, unknown>,
      retention,
      'owner-1',
    );
    expect(second.unfilled).toBe(0); // 剪除条目按字面量计数，样本不弃
    expect(reads).toEqual(['aaaa111122223333', 'bbbb222233334444']); // 剪除 token 从未被读
    // 对照体 = 桥接侧的真实线上形态：存活 token 还原原文，剪除 token 保持字面量。
    const literal = featureCountsOfRequestBody({
      messages: [
        { role: 'user', content: '__cindy_retained__:aaaa111122223333' },
        { role: 'tool', content: ' 保留正文 bbbb222233334444 汉字 ' },
      ],
    } as Record<string, unknown>);
    expect(second.counts).toEqual(literal);
  });

  it('keeps unknown blocks alive when an excluded key holds a placeholder', async () => {
    // Codex 第 26 轮：unknown 块（Gemini functionResponse）的预处理递归此前
    // 不跳 SKIP_KEYS——signature 下的占位符被解析、未预热即 unfilled，整块
    // 被 fail-closed 丢弃，而该字段本来就排除在计数外。同口径跳过后块存活。
    const retention = {
      meta: (t: string) =>
        t === 'cccc333344445555'
          ? ({ token: t, ownerId: 'owner-1', sessionId: 'session-1' } as never)
          : undefined,
      readFull: (t: string) => (t === 'cccc333344445555' ? ' 工具结果 汉字 ' : undefined),
    } as unknown as ToolResultRetention;
    const body = {
      messages: [
        {
          role: 'tool',
          content: [
            {
              functionResponse: {
                name: 'search',
                response: {
                  signature: '__cindy_retained__:dddd444455556666', // 排除键 + 从未预热
                  result: '__cindy_retained__:cccc333344445555', // unknown 块内的正常占位符
                },
              },
            },
          ],
        },
      ],
    };
    const result = await measureRetained(body as Record<string, unknown>, retention, 'owner-1');
    expect(result.unfilled).toBe(0); // 排除键不再毒化整块；正常占位符已还原
    expect(result.counts.han).toBe(6); // 工具结果(4) + 还原的 汉字(2)
  });

  it('resolves exactly the tokens the estimator walk can reach (mirror parity)', async () => {
    // 失败族收口（rounds 22–26 全部源自遍历镜像漂移）：同一探针体埋满各类位置，
    // 预热收集的 token 集合必须与计量走查实际询问的集合完全一致。任何一侧
    // 新增/漏掉一个可达性分支，这条测试即红——镜像不再靠人工维护。
    const PH = (hex: string): string => `__cindy_retained__:${hex}`;
    const retention = {
      meta: (t: string) => ({ token: t, ownerId: 'owner-1', sessionId: 'session-1' }) as never,
      readFull: (t: string) => ` 正文 ${t} `,
    } as unknown as ToolResultRetention;
    const body = {
      messages: [
        { role: 'user', content: PH('e111111111111111') }, // 纯文本整串
        {
          role: 'assistant',
          content: [
            { type: 'text', text: PH('e222222222222222') }, // TEXT 块
            {
              type: 'tool_use',
              name: 'f',
              input: { q: PH('e333333333333333') }, // CALL 参数叶子
            },
            { type: 'tool_result', content: PH('e444444444444444') }, // RESULT 内容
            { type: 'input_image', image_url: { url: PH('a666666666666666') } }, // 媒体块：不可达
            { signature: PH('a777777777777777') }, // SKIP_KEYS：不可达
          ],
        },
      ],
    };
    // unknown 块只有 Gemini contents 形态会走到 countUnknown，且消息系互斥分流
    // ——探针拆成独立体，两体合并集合。
    const geminiBody = {
      contents: [
        {
          role: 'tool',
          parts: [
            {
              functionResponse: {
                name: 'g',
                response: { args: [PH('e555555555555555')] }, // unknown 块数组叶子
              },
            },
          ],
        },
      ],
    };
    const local = await warmRetainedCounts(body as Record<string, unknown>, retention, 'owner-1');
    const geminiLocal = await warmRetainedCounts(
      geminiBody as Record<string, unknown>,
      retention,
      'owner-1',
    );
    const fired = new Set<string>();
    const record = (value: unknown): undefined => {
      if (typeof value === 'string' && value.startsWith('__cindy_retained__:')) {
        fired.add(value.slice('__cindy_retained__:'.length));
      }
      return undefined;
    };
    await featureCountsOfRequestBodyAsync(body as Record<string, unknown>, record);
    await featureCountsOfRequestBodyAsync(geminiBody as Record<string, unknown>, record);
    const allLocal = [...local.keys(), ...geminiLocal.keys()].sort();
    expect(allLocal).toEqual([...fired].sort());
    expect([...fired].sort()).toEqual([
      'e111111111111111',
      'e222222222222222',
      'e333333333333333',
      'e444444444444444',
      'e555555555555555',
    ]);
  });

  it('fails closed for unpersisted preRetained tokens (round 27)', async () => {
    // Codex round-27：桥接持久化失败也保留内存 keptTexts，派发前用内存把占位
    // 符还原回全文——清单内无条目的占位符，线上是原文不是字面量，必须
    // fail-closed；不在清单内的陈旧回声线上就是字面量，按字面量计。
    const token = 'a1b2c3d4e5f60718';
    const body = {
      messages: [{ role: 'user', content: `__cindy_retained__:${token}` }],
    } as Record<string, unknown>;
    const bareStore = {
      meta: () => undefined,
      readFull: () => undefined,
    } as unknown as ToolResultRetention;
    const inSet = await measureRetained(body, bareStore, 'owner-1', new Set([token]));
    expect(inSet.unfilled).toBe(1); // 清单内：线上会还原全文，读不到 → 弃样
    const stale = await measureRetained(body, bareStore, 'owner-1');
    expect(stale.unfilled).toBe(0); // 清单外：陈旧回声按字面量计，样本存活
  });

  it('yields while preparing unknown-block placeholders (round 27)', async () => {
    // Codex round-27：unknown 块的同步预处理递归在第一个 await 前独占主循环。
    // 2 万个短字符串叶子（远超 2048 节点预算）：旧同步预处理全程不让步；
    // 新让步版必须在预处理阶段交出至少多次事件循环。字符串都很短，切片级
    // 让步（512k）不会触发——计数里的让步全部来自预处理阶段，判别力足够。
    const token = 'b2c3d4e5f6071809';
    const ph = `__cindy_retained__:${token}`;
    const retention = {
      meta: (t: string) => ({ token: t, ownerId: 'owner-1', sessionId: 'session-1' }) as never,
      readFull: () => ' hello retained ',
    } as unknown as ToolResultRetention;
    const args: string[] = [];
    for (let i = 0; i < 20000; i += 1) args.push(`x${i}`);
    const body = {
      contents: [
        {
          role: 'tool',
          parts: [
            {
              functionResponse: { name: 'g', response: { output: ph, args } },
            },
          ],
        },
      ],
    } as Record<string, unknown>;
    await warmRetainedCounts(body, retention, 'owner-1');
    // setImmediate 自续链计时：预处理每交出一次事件循环，链就跳一格。短字符
    // 串下切片级让步（512k 阈值）不会触发，tick 全部来自预处理硬让步——
    // 旧同步预处理 ≈1，新形态 ≥ ceil(20000/2048) ≈ 10，判别力足够。
    let ticks = 0;
    let ticking = true;
    const tick = (): void => {
      ticks += 1;
      if (ticking) setImmediate(tick);
    };
    setImmediate(tick);
    // resolver 必须在场：无 resolver 时 unknown 块走快速序列化路径，预处理
    // 递归不发生（镜像一致性测试同一机制）——探针要测的正是预处理让步。
    const record = (): undefined => undefined;
    const counts = await featureCountsOfRequestBodyAsync(body, record);
    ticking = false;
    expect(countsTotalOf(counts)).toBeGreaterThan(0);
    expect(ticks).toBeGreaterThanOrEqual(6);
  });

  it('meters companion-only hooks the same as payload hooks', () => {
    // Codex 第 23 轮：companionPayloadTargets 是唯一挂载来源时，runtimeControl
    // 会把 payload 域 companion 改写回写主请求，折叠真实发生，必须计量。
    // 旧形态 targets 为空即不计量 → 整轮丢 usage.requests[]；新形态四象限：
    expect(shouldMeterRequest(undefined, undefined)).toBe(false);
    expect(shouldMeterRequest([], [])).toBe(false);
    expect(shouldMeterRequest([], [{ pluginId: 'c' }])).toBe(true);
    expect(shouldMeterRequest([{ pluginId: 'p' }], undefined)).toBe(true);
    expect(shouldMeterRequest([{ pluginId: 'p' }], [{ pluginId: 'c' }])).toBe(true);
  });

  it('yields the event loop while warming multi-megabyte retained texts', async () => {
    // 预热读到的保留文本按 512k 分片计数、片间让步。宏任务计数器判别真让步：
    // 两个 1.5M 文本 → ≥6 次片间让步加走查自身让步 ≥8；退化成同步整串计数
    // （第 17 轮形态）时计数只来自走查自身的条目让步（≤5）→ 红。
    const retention = {
      meta: (t: string) => ({ token: t, ownerId: 'owner-1', sessionId: 'session-1' }) as never,
      readFull: (t: string) => `a${'y'.repeat(1_500_000)}z${t}`,
    } as unknown as ToolResultRetention;
    const body = {
      messages: [
        {
          role: 'tool',
          content: ['__cindy_retained__:cccc111122223333', '__cindy_retained__:dddd111122223333'],
        },
      ],
    };
    let macrotasks = 0;
    let ticking = true;
    const tick = (): void => {
      if (!ticking) return;
      macrotasks += 1;
      setImmediate(tick);
    };
    setImmediate(tick);
    const result = await measureRetained(body as Record<string, unknown>, retention, undefined);
    ticking = false;
    expect(result.unfilled).toBe(0);
    expect(result.counts.latin).toBeGreaterThan(2_000_000);
    expect(macrotasks).toBeGreaterThanOrEqual(8);
  });

  it('fails the sample closed when an unknown block holds an unresolvable token', async () => {
    const token = '__cindy_retained__:0f0f0f0f0f0f0f0f';
    const body = {
      contents: [{ parts: [{ functionResponse: { response: { output: token } } }] }],
    };
    // 第 26 轮活性语义：fail-closed 只属于「条目存活但读失败」——meta 在场、
    // 读不出原文，线上是还原后的原文，字面计数会失真 → unfilled 弃样。
    // 条目剪除的占位符按字面量计数（见 stale-echo 用例），不算 unfilled。
    const retention = {
      meta: (t: string) => ({ token: t, ownerId: 'owner-1', sessionId: 'session-1' }) as never,
      readFull: () => undefined,
    } as unknown as ToolResultRetention;
    const result = await measureRetained(body as Record<string, unknown>, retention, undefined);
    expect(result.unfilled).toBe(1);
  });

  it('skips metering when the request body is unavailable', async () => {
    // request-too-large 等路径下 input.request 缺失：宁可不计，不能记零特征样本。
    resetTokenMeter();
    const retention = {
      meta: () => undefined,
      readFull: () => undefined,
    } as unknown as ToolResultRetention;
    scheduleTokenMeterRecord({
      sessionId: 'session-1',
      route: ROUTE,
      origBody: undefined,
      sentBody: undefined,
      restorePlaceholders: false,
      retention,
      readOwnerId: () => undefined,
      bodyOnly: false,
    });
    await waitForMeterBypass();
    expect(tokenMeter().inspect(ROUTE).samples).toBe(0);
    expect(tokenMeter().inspect(ROUTE).pending).toBe(0);

    // 正向对照：同一路由有请求体时照常入账（进 pending 等配对）。
    scheduleTokenMeterRecord({
      sessionId: 'session-1',
      route: ROUTE,
      origBody: { messages: [{ role: 'user', content: 'hello world' }] },
      sentBody: undefined,
      restorePlaceholders: false,
      retention,
      readOwnerId: () => undefined,
      bodyOnly: false,
    });
    await waitForMeterBypass();
    expect(tokenMeter().inspect(ROUTE).pending).toBe(1);
  });

  it('puts DEL and astral pairs in "other" instead of punctuation or latin', () => {
    // The offline prior counted printable ASCII as punct/latin only; U+007F is outside that
    // range, and a surrogate pair must count once rather than twice.
    const counts = emptyFeatureCounts();
    countFeatureChars(counts, '\u007f\u{1f600}');

    expect(counts.other).toBe(2);
    expect(counts.punct).toBe(0);
    expect(counts.latin).toBe(0);
  });

  it('counts message framing and tool payloads of a request body', () => {
    const counts = featureCountsOfRequestBody({
      model: 'm',
      messages: [
        { role: 'user', content: '你好' },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', name: 'bash', input: { command: 'ls' } }],
        },
        { role: 'tool', content: 'ok' },
      ],
    });

    expect(counts.han).toBe(2);
    expect(counts.latin).toBeGreaterThan(10);
  });

  it('counts the text a Responses or Gemini body actually carries', () => {
    // Codex sends `instructions` + `input` items, Gemini sends `contents` + `systemInstruction`.
    // Reading only `system`/`messages` would score those harnesses as empty.
    const responses = featureCountsOfRequestBody({
      instructions: 'sys',
      input: [
        { type: 'function_call_output', call_id: 'call_1', output: 'tool output text' },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
      ],
    });
    expect(responses.latin).toBeGreaterThanOrEqual(
      'sys'.length + 'tool output text'.length + 'hi'.length,
    );

    const gemini = featureCountsOfRequestBody({
      systemInstruction: { parts: [{ text: 'sys' }] },
      contents: [{ role: 'user', parts: [{ text: '\u4e2d\u6587\u5185\u5bb9' }] }],
    });
    expect(gemini.han).toBe(4);
  });

  it('counts a Responses request whose input is a bare string', () => {
    // Codex 允许 `input` 直接给字符串，不给数组；漏读会把整轮请求当空正文。
    const counts = featureCountsOfRequestBody({ model: 'm', input: 'hello world' });
    expect(counts.latin).toBe(10);
    expect(counts.ws).toBe(1);
  });

  it('leaves image payloads out of the character counts', () => {
    // Base64 image data is a per-turn constant that no character ratio explains; counting it
    // would swamp every real text feature.
    const counts = featureCountsOfRequestBody({
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'describe' },
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo'.repeat(500) },
            },
          ],
        },
      ],
    });

    expect(counts.latin).toBe('describe'.length + 'user'.length);
  });

  it('counts tool arguments that use a "data" key, while still dropping inline media', () => {
    // terminal_write sends the terminal input as `data`; dropping every `data` key would
    // silently skip the very payload this meter exists to measure.
    const withInput = featureCountsOfRequestBody({
      messages: [
        {
          role: 'assistant',
          content: [{ type: 'tool_use', name: 'terminal_write', input: { data: 'ls -la /tmp' } }],
        },
      ],
    });
    const emptyInput = featureCountsOfRequestBody({
      messages: [
        {
          role: 'assistant',
          content: [{ type: 'tool_use', name: 'terminal_write', input: { data: '' } }],
        },
      ],
    });
    const total = (counts: FeatureCounts): number =>
      counts.han +
      counts.kana +
      counts.hangul +
      counts.latin +
      counts.digits +
      counts.ws +
      counts.punct +
      counts.other;
    expect(total(withInput) - total(emptyInput)).toBe('ls -la /tmp'.length);

    // Gemini hangs images off a typeless part instead of an "image" block.
    const gemini = featureCountsOfRequestBody({
      contents: [
        {
          role: 'user',
          parts: [
            { text: 'describe' },
            { inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo'.repeat(500) } },
          ],
        },
      ],
    });
    expect(gemini.latin).toBe('describe'.length + 'user'.length);
  });

  it('chunks oversized strings identically in the async walker', async () => {
    // 单条超过两个分片的字符串：同步与异步走查必须逐类一致。
    const long =
      '工具输出正文带中文与 ascii mix '.repeat(36_000) + 'trailing ascii tail\n'.repeat(12_000);
    const body = {
      system: '你是助手。',
      messages: [
        { role: 'user', content: [{ type: 'tool_result', content: long }] },
        { role: 'assistant', content: [{ type: 'text', text: long }] },
      ],
    };
    const syncCounts = featureCountsOfRequestBody(body);
    const asyncCounts = await featureCountsOfRequestBodyAsync(body);
    expect(asyncCounts).toEqual(syncCounts);
    expect(syncCounts.han + syncCounts.latin).toBeGreaterThan(400_000);
  });

  it('serializes large unknown blocks chunk by chunk with identical output', async () => {
    // 大型 Gemini functionResponse 这类未知块：序列化本身也要分块让步，
    // 且输出必须与同步 JSON.stringify(…, replacer) 逐字节一致（特征相等）。
    const nestedList: unknown[] = [];
    for (let i = 0; i < 300; i += 1) {
      nestedList.push({
        id: i,
        tag: `行${i}，标点。，`,
        payload: 'x'.repeat(900 + i),
        dataUri: i % 50 === 0 ? 'data:image/png;base64,AAAA' : undefined,
        signature: i % 7 === 0 ? 'should-be-skipped' : undefined,
      });
    }
    const bigResult = {
      ok: true,
      count: 0,
      empty: '',
      ratio: null,
      note: '负数与转义 \"引号\" 和换行\n和制表\t与中文',
      dataUri: 'data:image/png;base64,AAAA'.repeat(40),
      signature: 'should-be-skipped',
      nestedList,
      // 单个超大字符串叶子（接近请求上限的工具结果）也必须分片序列化。
      hugeLeaf: '长'.repeat(300_000),
      deep: { deeper: { deepest: [{ leaf: 1 }, null, { leaf: '终' }] } },
    };
    const value = { functionResponse: { name: 'terminal', response: { output: bigResult } } };
    const body = { messages: [{ role: 'tool', content: [value] }] };

    const syncCounts = featureCountsOfRequestBody(body);
    const asyncCounts = await featureCountsOfRequestBodyAsync(body);
    expect(asyncCounts).toEqual(syncCounts);
    expect(syncCounts.digits).toBeGreaterThan(1_000);
  });

  it('skips only strict data URIs; prose that opens with "data:" stays counted', () => {
    // Codex 第 18 轮：旧判定 startsWith('data:') 会把未知块里以 data: 开头的普通
    // 讨论文本整串跳过。严格判定只认 RFC 2397 形态：逗号在 256 字符内、逗号前全为
    // 媒体类型字符集。最小失败输入：'data: not a uri, just prose' —— 旧实现整串
    // 计 0，新实现与把前缀改拼的控制组逐字符相等。
    const prose = (prefix: string): Record<string, unknown> => ({
      messages: [
        { role: 'tool', content: { output: `${prefix} 这是讨论前缀 not a uri, just prose` } },
      ],
    });
    expect(featureCountsOfRequestBody(prose('data:'))).toEqual(
      featureCountsOfRequestBody(prose('datx:')),
    );
    // 真 data URI 仍然整串跳过：8000 个 base64 字符不能出现在计数里。
    const uri = {
      messages: [
        { role: 'tool', content: { output: `data:image/png;base64,${'Q'.repeat(8_000)}` } },
      ],
    };
    expect(featureCountsOfRequestBody(uri).latin).toBeLessThan(100);
  });

  it('yields the event loop while assembling a large unknown block', async () => {
    // 序列化装配阶段的让步判据用自身输出计数。宏任务计数器判别真让步：
    // 有让步 → 计数 ≥3；若装配全程只靠微任务推进（旧缺陷），计数恒为 1。
    const big = { chunk: '字'.repeat(700_000), pad: 'y'.repeat(700_000) };
    const body = {
      messages: [
        { role: 'tool', content: [{ functionResponse: { name: 't', response: { output: big } } }] },
      ],
    };
    let macrotasks = 0;
    let ticking = true;
    const tick = (): void => {
      if (!ticking) return;
      macrotasks += 1;
      setImmediate(tick);
    };
    setImmediate(tick);
    await featureCountsOfRequestBodyAsync(body);
    ticking = false;
    expect(macrotasks).toBeGreaterThanOrEqual(3);
  });

  it('escapes an oversized string leaf slice by slice instead of in one pass', async () => {
    // 单个多 MB 字符串叶子：JSON.stringify(整串) 本身就是一次同步全串扫描，
    // 转义后再切片等于没有让步（Codex 第 17 轮）。这里不套对象，单独钉叶子路径。
    // 代理对落在切点附近：切片必须避开，否则逐片转义产出孤立代理、与整串转义不等价。
    const leaf = `${'a"\\'.repeat(1_100_000)}😀${'中"'.repeat(1_100_000)}`;
    // 叶子要落在未知块里：序列化器只服务未知块，已知消息走查不经过它。
    const value = { output: leaf, n: null, ok: true };
    expect(await serializeUnknownValueAsync(value)).toBe(JSON.stringify(value));
  });

  it('yields between string leaf slices while serializing', async () => {
    // 直接探序列化器（不含计数阶段）。序列化器每片之间 await 一次 setImmediate；
    // 调用它之后同步排入的一次性宏任务，必然在首次让步的同一轮 check 阶段得到运行。
    // 因此确定性的判别是：该宏任务运行时序列化仍未结束（settled 仍为 false）。
    // 输入用字符串本身作根值：路径上只有叶子切片这一处让步，对象/数组层的让步不会掩盖判别。
    // 叶子循环退化成微任务让步时，函数返回前不让出 check 阶段，宏任务只会在序列化完成之后跑到 → 红。
    const leaf = 'a'.repeat(4_400_000);
    let settled = false;
    const done = serializeUnknownValueAsync(leaf).then((text) => {
      settled = true;
      return text;
    });
    let ranMidSerialization: boolean | undefined;
    await new Promise<void>((resolve) => {
      setImmediate(() => {
        ranMidSerialization = !settled;
        resolve();
      });
    });
    expect(ranMidSerialization).toBe(true);
    expect(await done).toBe(JSON.stringify(leaf));
  });

  it('counts the extra fields a text block carries alongside its text', () => {
    // 文本块常带 pid/element_token 等周边字段：只计 text 会漏计（Greptile 第 10 轮）。
    const body = {
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: 'hello world', pid: 12345, element_token: 'abc-def' }],
        },
      ],
    };
    const counts = featureCountsOfRequestBody(body);
    // 文本本尊 11 个字母 + pid 的 5 位数字都要计入。
    expect(counts.latin).toBeGreaterThanOrEqual(11);
    expect(counts.digits).toBeGreaterThanOrEqual(5);
  });

  it('skips protocol control fields beside text block payloads', async () => {
    // signature/thinking_signature/cache_control 是协议控制字段（SKIP_KEYS）：
    // 同块字段补计不得把它们计成正文（同步与异步孪生一致）。
    const body = {
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: 'hello',
              signature: 'SKIPME'.repeat(2000),
              thinking_signature: 'SKIPPED'.repeat(2000),
              cache_control: { type: 'ephemeral' },
              note: 'kept',
            },
          ],
        },
      ],
    };
    const syncCounts = featureCountsOfRequestBody(body);
    const asyncCounts = await featureCountsOfRequestBodyAsync(body);
    expect(asyncCounts).toEqual(syncCounts);
    expect(syncCounts.latin).toBeLessThan(40);
    expect(syncCounts.latin).toBeGreaterThanOrEqual(9);
  });
});

describe('token meter estimator', () => {
  it('falls back to the frozen prior before enough samples exist', () => {
    const state = createEstimatorState(TOKEN_METER_RENDER_VERSION);
    for (let i = 0; i < MIN_FIT_SAMPLES - 1; i += 1) {
      const counts = emptyFeatureCounts();
      counts.han = 100 + i;
      addEstimationSample(state, counts, sampleFor(counts));
    }

    expect(fitEstimator(state, TOKEN_METER_RENDER_VERSION)).toBeNull();

    const counts = emptyFeatureCounts();
    counts.han = 50;
    expect(estimateWithFit(null, counts)).toBe(estimateTokens(counts));
    expect(estimateWithFit(null, counts)).toBeCloseTo(50 * FEATURE_PRIOR.han, 6);
  });

  it('calibrates a route toward the prior without ever being worse than it', () => {
    // Real tokenizers differ from the universal prior by a family-level factor; that factor
    // is what route fitting is for. A route is fitted at 1.3x the prior here.
    const state = createEstimatorState(TOKEN_METER_RENDER_VERSION);
    for (let i = 0; i < 240; i += 1) {
      const counts = emptyFeatureCounts();
      counts.han = 200 + i * 7;
      counts.latin = 400 + i * 3;
      counts.ws = 150 + i;
      counts.punct = 40 + (i % 13);
      counts.digits = i % 17;
      addEstimationSample(state, counts, estimateTokens(counts) * 1.3);
    }

    const fit = fitEstimator(state, TOKEN_METER_RENDER_VERSION);
    expect(fit).not.toBeNull();

    const held = emptyFeatureCounts();
    held.han = 420;
    held.latin = 520;
    held.ws = 175;
    held.punct = 46;
    const priorOnly = estimateTokens(held);
    const actual = priorOnly * 1.3;
    const fitted = estimateWithFit(fit, held);

    // Never worse than the frozen prior, and the coefficient stays inside the fitted range:
    // a strong ridge may only nudge it, which is the intended failure mode.
    expect(Math.abs(fitted - actual)).toBeLessThanOrEqual(Math.abs(priorOnly - actual));
    expect(fit!.weights.han).toBeLessThan(FEATURE_PRIOR.han * 1.3);
  });

  it('shrinks toward the prior when a feature never varies', () => {
    // No sample carries kana, so nothing in the data identifies its coefficient.
    const state = createEstimatorState(TOKEN_METER_RENDER_VERSION);
    for (let i = 0; i < 40; i += 1) {
      const counts = emptyFeatureCounts();
      counts.han = 300 + i * 5;
      counts.latin = 500 + i * 2;
      addEstimationSample(state, counts, sampleFor(counts));
    }

    const fit = fitEstimator(state, TOKEN_METER_RENDER_VERSION);
    expect(fit).not.toBeNull();
    expect(fit!.weights.kana).toBeCloseTo(FEATURE_PRIOR.kana, 6);
  });

  it('does not count a feature twice once it drops out of the fit', () => {
    // `ws` never varies, so its weight stays at the prior and the intercept has to absorb
    // it. Leaving that term out of the intercept double-counts the fixed text and biases
    // every estimate high, which keeps the residual gate shut for good.
    const state = createEstimatorState(TOKEN_METER_RENDER_VERSION);
    const sample = (i: number): FeatureCounts => {
      const counts = emptyFeatureCounts();
      counts.ws = 4_000;
      counts.han = 300 + i * 5;
      counts.latin = 500 + i * 2;
      return counts;
    };
    for (let i = 0; i < 40; i += 1) addEstimationSample(state, sample(i), sampleFor(sample(i)));

    const fit = fitEstimator(state, TOKEN_METER_RENDER_VERSION);
    expect(fit).not.toBeNull();
    expect(fit!.weights.ws).toBeCloseTo(FEATURE_PRIOR.ws, 6);
    expect(estimateWithFit(fit, sample(0))).toBeCloseTo(sampleFor(sample(0)), -2);
  });

  it('ignores samples fitted under a different renderer', () => {
    const state = createEstimatorState(TOKEN_METER_RENDER_VERSION);
    for (let i = 0; i < 40; i += 1) {
      const counts = emptyFeatureCounts();
      counts.han = 100 + i;
      addEstimationSample(state, counts, sampleFor(counts));
    }

    expect(fitEstimator(state, TOKEN_METER_RENDER_VERSION + 1)).toBeNull();
  });
});

/** 记一条请求样本：latin 正文、折叠 savedChars 个字符；派发时间递增，保证确定性。 */
let recordAt = 1_700_000_000_000;
function record(
  ledger: TokenMeterLedger,
  savedChars: number,
  bodyOnly = false,
  route: TokenMeterRouteKey = ROUTE,
): void {
  recordAt += 1_000;
  const orig = emptyFeatureCounts();
  orig.latin = 10_000;
  const sent = emptyFeatureCounts();
  sent.latin = 10_000 - savedChars;
  ledger.record(
    'session-1',
    route,
    {
      orig,
      sent,
      unchanged: savedChars === 0,
      bodyOnly,
    },
    recordAt,
  );
}

/** 逐边界增量用量行（null 键按序追加）。 */
function latinCounts(n: number) {
  const counts = emptyFeatureCounts();
  counts.latin = n;
  return counts;
}

function usageRows(...inputs: number[]): Array<{ key: string | null; input: number }> {
  return inputs.map((input) => ({ key: null, input, mode: 'window' as const }));
}

/** 累计快照用量行（同键后到者替换）。 */
function snapshotRows(...entries: Array<[string, number]>): Array<{ key: string; input: number }> {
  return entries.map(([key, input]) => ({ key, input, mode: 'snapshot' as const }));
}

describe('token meter ledger', () => {
  it('keeps a cold route intercept pool alive while alternating with a fitted route', () => {
    const ledger = new TokenMeterLedger();
    const fittedRoute: TokenMeterRouteKey = { ...ROUTE, model: 'model-fitted' };
    const coldRoute: TokenMeterRouteKey = { ...ROUTE, model: 'model-cold' };
    const countsFor = (seed: number) => {
      const counts = emptyFeatureCounts();
      counts.han = 200 + seed * 7;
      counts.latin = 400 + seed * 3;
      counts.ws = 150 + seed;
      counts.punct = 40 + (seed % 13);
      counts.digits = seed % 17;
      return counts;
    };
    // 预热 fittedRoute：多维方差样本，actual = 1.3×先验，拟合可成型。
    for (let n = 0; n < MIN_FIT_SAMPLES + 6; n += 1) {
      const counts = countsFor(n);
      ledger.record(
        'session-1',
        fittedRoute,
        { orig: counts, sent: counts, unchanged: true, bodyOnly: false },
        1_000 + n * 1_000,
      );
      ledger.noteTurnUsage('session-1', {
        inputTokens: usageRows(Math.round(estimateTokens(counts) * 1.3)),
      });
      ledger.takeSettlements('session-1');
    }
    expect(ledger.inspectRoute(fittedRoute).fit).not.toBeNull();
    // 交替派发：会话级基准标志会把冷路由的池每次都清空；按路由记账后冷路由能攒满窗口。
    for (let n = 0; n < 5; n += 1) {
      const coldCounts = countsFor(50 + n);
      const fittedCounts = countsFor(80 + n);
      ledger.record(
        'session-1',
        coldRoute,
        { orig: coldCounts, sent: coldCounts, unchanged: true, bodyOnly: false },
        2_000 + n * 2_000,
      );
      ledger.record(
        'session-1',
        fittedRoute,
        { orig: fittedCounts, sent: fittedCounts, unchanged: true, bodyOnly: false },
        2_100 + n * 2_000,
      );
      // 每条请求各自成单行用量桶（≥2 行窗口按 fail-closed 不进校准）。
      ledger.noteTurnUsage('session-1', {
        inputTokens: usageRows(Math.round(estimateTokens(coldCounts) * 0.9)),
      });
      ledger.noteTurnUsage('session-1', {
        inputTokens: usageRows(Math.round(estimateTokens(fittedCounts) * 1.3)),
      });
      ledger.takeSettlements('session-1');
    }
    expect(ledger.inspectInterceptPool('session-1', coldRoute)).toHaveLength(5);
    expect(ledger.inspectInterceptPool('session-1', fittedRoute).length).toBeGreaterThan(3);
  });

  it('bounds the per-session intercept route pools', () => {
    // 路由键取自插件改写后的发送侧 model：长期会话里反复改写会让每会话的
    // 截距池图无界增长（Codex 第 17 轮）。封顶后最老的路由池被逐出。
    const ledger = new TokenMeterLedger();
    const routeOf = (index: number): TokenMeterRouteKey => ({
      ...ROUTE,
      model: `rewritten-${index}`,
    });
    for (let index = 0; index < 20; index += 1) {
      const route = routeOf(index);
      // 用量桶在请求登记之后到达（会话已存在）；否则被当作孤立用量丢弃。
      record(ledger, 3_000, false, route);
      ledger.noteTurnUsage('session-1', { inputTokens: usageRows(40_000 + index) });
      ledger.takeSettlements('session-1');
    }
    expect(ledger.inspectInterceptPool('session-1', routeOf(0))).toHaveLength(0);
    expect(ledger.inspectInterceptPool('session-1', routeOf(19))).toHaveLength(1);
  });

  it('pairs each request with the usage segment of the same turn', () => {
    const ledger = new TokenMeterLedger();
    record(ledger, 4_000);
    record(ledger, 2_000);
    ledger.noteTurnUsage('session-1', { inputTokens: usageRows(40_000, 20_000) });

    const settlements = ledger.takeSettlements('session-1');
    expect(settlements).toHaveLength(2);
    expect(settlements[0]!.savedTokens).toBeGreaterThan(settlements[1]!.savedTokens);
    expect(settlements[0]!.scope).toBe('full');
  });

  it('estimates body-only follow-ups without the session intercept', () => {
    const ledger = new TokenMeterLedger();
    // 三条全量请求建立截距池（≥ MIN_INTERCEPT_SAMPLES）。
    record(ledger, 0);
    record(ledger, 0);
    record(ledger, 0);
    // body-only 续写体里没有会话常量。
    record(ledger, 0, true);
    // 带键累计快照（Pi 路径）才能校准：窗口行 ≥2 即不可证序，按设计不进训练。
    ledger.noteTurnUsage('session-1', {
      inputTokens: snapshotRows(['k1', 8_000], ['k2', 8_000], ['k3', 8_000], ['k4', 8_000]),
    });

    const settlements = ledger.takeSettlements('session-1');
    expect(settlements).toHaveLength(4);
    expect(settlements[3]!.scope).toBe('body-only');
    // 全量请求叠加正截距（真实用量高于先验估计）；body-only 只报特征增量。
    expect(settlements[0]!.origTokens).toBeGreaterThanOrEqual(7_000);
    expect(settlements[3]!.origTokens).toBeLessThan(5_000);
  });

  it('drops the turn when the segment count does not match the recorded requests', () => {
    const ledger = new TokenMeterLedger();
    record(ledger, 4_000);
    record(ledger, 2_000);
    ledger.noteTurnUsage('session-1', { inputTokens: usageRows(40_000) });

    expect(ledger.takeSettlements('session-1')).toEqual([]);
  });

  it('restarts cleanly after a turn that could not be paired', () => {
    // Routine and automation turns never reach the turn-end sink, so their requests stay
    // pending and the next user turn no longer matches 1:1. That turn is dropped, and the
    // one after it must pair normally again.
    const ledger = new TokenMeterLedger();
    record(ledger, 9_000);
    record(ledger, 8_000);
    record(ledger, 3_000);
    ledger.noteTurnUsage('session-1', { inputTokens: usageRows(30_000) });
    expect(ledger.takeSettlements('session-1')).toEqual([]);

    record(ledger, 4_000);
    ledger.noteTurnUsage('session-1', { inputTokens: usageRows(40_000) });
    const settlements = ledger.takeSettlements('session-1');
    expect(settlements).toHaveLength(1);
    expect(settlements[0]!.savedTokens).toBeGreaterThan(0);
  });

  it('keeps intercept pools route-specific when a session switches routes', () => {
    // 会话内切换 provider/模型：切换前路由的截距残差（含固定基线）不得泄漏进
    // 切换后路由的结算——两者的基线量级可以差一个数量级。
    const ledger = new TokenMeterLedger();
    const routeB: TokenMeterRouteKey = { ...ROUTE, providerId: 'p-2', model: 'm-2' };
    const offset = 30_000;
    // 路由 A：四条全量请求，真实用量恒高于先验估计 30_000（截距池蓄满正截距）。
    for (let i = 0; i < 4; i += 1) {
      recordAt += 1_000;
      const counts = latinCounts(10_000);
      ledger.record(
        'session-1',
        ROUTE,
        { orig: counts, sent: counts, unchanged: true, bodyOnly: false },
        recordAt,
      );
    }
    const priorA = estimateTokens(latinCounts(10_000));
    ledger.noteTurnUsage('session-1', {
      inputTokens: snapshotRows(
        ['a1', priorA + offset],
        ['a2', priorA + offset],
        ['a3', priorA + offset],
        ['a4', priorA + offset],
      ),
    });
    const settlementsA = ledger.takeSettlements('session-1');
    // 对照：截距池已蓄满，A 的结算含正截距。
    expect(settlementsA).toHaveLength(4);
    expect(settlementsA[0]!.origTokens).toBeGreaterThan(priorA + offset - 2_000);

    // 切换到路由 B：真实用量与先验估计持平，B 的结算不得再叠加 A 的截距。
    for (let i = 0; i < 4; i += 1) {
      recordAt += 1_000;
      const counts = latinCounts(8_000);
      ledger.record(
        'session-1',
        routeB,
        { orig: counts, sent: counts, unchanged: true, bodyOnly: false },
        recordAt,
      );
    }
    const priorB = estimateTokens(latinCounts(8_000));
    ledger.noteTurnUsage('session-1', {
      inputTokens: snapshotRows(['b1', priorB], ['b2', priorB], ['b3', priorB], ['b4', priorB]),
    });
    const settlementsB = ledger.takeSettlements('session-1');
    expect(settlementsB).toHaveLength(4);
    expect(settlementsB[0]!.origTokens).toBeLessThan(priorB + 2_000);
  });

  it('drops a scan that crosses a turn boundary before the session existed', async () => {
    // 首个大请求的旁路扫描还在让步让出时，回合边界（弃样/结算）先行换代；
    // 代次按会话独立存账，缺席会话也要推进，否则过期扫描会漏进下一回合。
    resetTokenMeter();
    const retention = {
      meta: () => undefined,
      readFull: () => undefined,
    } as unknown as ToolResultRetention;
    const base = {
      sessionId: 'session-epoch',
      route: ROUTE,
      restorePlaceholders: false,
      retention,
      readOwnerId: () => undefined,
      bodyOnly: false,
    };
    // 会话尚不存在时排程（捕获代次 0），随后 discardTurn 换代到 1。
    scheduleTokenMeterRecord({
      ...base,
      origBody: { messages: [{ role: 'user', content: 'hello' }] },
      sentBody: undefined,
    });
    tokenMeter().discardTurn('session-epoch');
    await waitForMeterBypass();
    expect(tokenMeter().inspect(ROUTE).pending).toBe(0);

    // 新回合的排程捕获换代后的代次，照常入账。
    scheduleTokenMeterRecord({
      ...base,
      origBody: { messages: [{ role: 'user', content: 'hello again' }] },
      sentBody: undefined,
    });
    await waitForMeterBypass();
    expect(tokenMeter().inspect(ROUTE).pending).toBe(1);
  });

  it('reports no error band until the rolling residual median clears the gate', () => {
    const ledger = new TokenMeterLedger();
    record(ledger, 4_000);
    ledger.noteTurnUsage('session-1', { inputTokens: usageRows(40_000) });

    const [first] = ledger.takeSettlements('session-1');
    expect(first!.errorPct).toBeNull();
    expect(RESIDUAL_GATE).toBeLessThan(0.02);
  });

  it('keeps body-only requests out of the fitted samples', () => {
    // A Codex request carrying previous_response_id re-sends only part of the context, so
    // its usage is not the token count of the body we measured.
    const ledger = new TokenMeterLedger();
    for (let i = 0; i < MIN_FIT_SAMPLES * 2; i += 1) {
      record(ledger, 1_000, true);
      ledger.noteTurnUsage('session-1', { inputTokens: usageRows(10_000) });
    }

    expect(ledger.takeSettlements('session-1').every((item) => item.scope === 'body-only')).toBe(
      true,
    );
    expect(ledger.inspectRoute(ROUTE).samples).toBe(0);
  });

  it('scores a request with the coefficients it was sent under, not the ones it trained', () => {
    const ledger = new TokenMeterLedger();
    for (let i = 0; i < MIN_FIT_SAMPLES * 3; i += 1) {
      record(ledger, 1_000 + i * 37);
      ledger.noteTurnUsage('session-1', { inputTokens: usageRows(10_000) });
      ledger.takeSettlements('session-1');
    }
    const trained = ledger.inspectRoute(ROUTE).fit;
    expect(trained).not.toBeNull();

    record(ledger, 5_000);
    ledger.noteTurnUsage('session-1', { inputTokens: usageRows(50_000) });
    const [settlement] = ledger.takeSettlements('session-1');

    expect(settlement!.origTokens).toBeGreaterThan(0);
    expect(settlement!.savedTokens).toBeGreaterThan(0);
  });

  it('calibrates on the body that was sent, not the one before folding', () => {
    // The provider counts the folded body. Pairing its usage with `orig` would teach the
    // model that thousands of folded characters cost nothing.
    const ledger = new TokenMeterLedger();
    let last = emptyFeatureCounts();
    for (let i = 0; i < MIN_FIT_SAMPLES * 2; i += 1) {
      const sent = emptyFeatureCounts();
      sent.latin = 4_000 + i * 60;
      sent.han = 700 + i * 20;
      const orig = emptyFeatureCounts();
      orig.latin = sent.latin + 9_000;
      orig.han = sent.han + 1_200;
      ledger.record(
        'session-1',
        ROUTE,
        { orig, sent, unchanged: false, bodyOnly: false },
        (recordAt += 1_000),
      );
      ledger.noteTurnUsage('session-1', { inputTokens: usageRows(sampleFor(sent)) });
      ledger.takeSettlements('session-1');
      last = sent;
    }

    const fit = ledger.inspectRoute(ROUTE).fit;
    expect(fit).not.toBeNull();
    const error = Math.abs(estimateWithFit(fit, last) - sampleFor(last)) / sampleFor(last);
    // 强收缩（alpha=30）在小样本上本来就留几个百分点的偏差；关键是不被折叠掉的那
    // 九千字符带偏。若拿 orig 校准，这里的误差会是数倍。
    expect(error).toBeLessThan(0.08);
  });

  it('clamps savings at zero when the sent body is bigger than the original', () => {
    // dash（#15610）：savedTokens 只表节省量，负差（折叠后反而更大）必须归 0，
    // 不能让插件端展示负「节省」；净变化由插件自行用两字段相减。最小失败输入：
    // savedChars=-2000（orig 10k latin、sent 12k latin）——无归零时 savedTokens
    // 会是负数 → 红。
    const ledger = new TokenMeterLedger();
    record(ledger, -2_000);
    ledger.noteTurnUsage('session-1', { inputTokens: usageRows(12_000) });
    const [settlement] = ledger.takeSettlements('session-1');
    expect(settlement!.origTokens).toBeGreaterThan(0);
    expect(settlement!.savedTokens).toBe(0);
  });

  it('omits the fitted intercept from body-only estimates', () => {
    const ledger = new TokenMeterLedger();
    // 30 个全量样本，真实用量 >> 先验：拟合出一个大的正截距。特征需跨样本变化，
    // 否则矩阵退化、拟合按设计退回先验。
    let at = 0;
    for (let i = 0; i < 30; i += 1) {
      const orig = emptyFeatureCounts();
      orig.latin = 400 + i * 20;
      ledger.record('session-1', ROUTE, { orig, unchanged: true, bodyOnly: false }, (at += 1_000));
      ledger.noteTurnUsage('session-1', {
        inputTokens: snapshotRows(['k', 60_000 + i * 100]),
      });
      ledger.takeSettlements('session-1');
    }
    const fit = ledger.inspectRoute(ROUTE).fit;
    expect(fit).not.toBeNull();
    expect(fit!.intercept).toBeGreaterThan(30_000);

    const delta = 240;
    ledger.record(
      'session-1',
      ROUTE,
      {
        orig: latinCounts(400),
        sent: latinCounts(400 + delta),
        unchanged: false,
        bodyOnly: true,
      },
      (at += 1_000),
    );
    ledger.noteTurnUsage('session-1', { inputTokens: snapshotRows(['k', 70_000]) });
    const bodyOnlySettlement = ledger.takeSettlements('session-1')[0]!;
    // body-only 只报特征增量（约 0.4 token/字符量级的小值），不得叠加约 6 万的拟合截距。
    expect(bodyOnlySettlement.sentTokens).toBeLessThan(5_000);
    expect(bodyOnlySettlement.origTokens).toBeLessThan(bodyOnlySettlement.sentTokens);

    // 全量对照：同一份 sent 特征，全量估计必须包含基线。
    ledger.record(
      'session-1',
      ROUTE,
      { orig: latinCounts(400), sent: latinCounts(400 + delta), unchanged: false, bodyOnly: false },
      (at += 1_000),
    );
    ledger.noteTurnUsage('session-1', { inputTokens: snapshotRows(['k', 70_000]) });
    const fullSettlement = ledger.takeSettlements('session-1')[0]!;
    expect(fullSettlement.sentTokens).toBeGreaterThan(30_000);
    // saved 只由特征差决定，两种 scope 一致（截距相减抵消）。
    expect(fullSettlement.savedTokens).toBe(bodyOnlySettlement.savedTokens);
  });

  it('drops requests whose deferred scan crosses the turn boundary', () => {
    const ledger = new TokenMeterLedger();
    ledger.record(
      'session-1',
      ROUTE,
      { orig: latinCounts(100), unchanged: true, bodyOnly: false },
      1_000,
      0,
    );
    ledger.noteTurnUsage('session-1', { inputTokens: usageRows(4_000) });
    ledger.takeSettlements('session-1');
    // 旁路扫描这时才提交：代次已换代，必须丢弃。
    ledger.record(
      'session-1',
      ROUTE,
      { orig: latinCounts(100), unchanged: true, bodyOnly: false },
      2_000,
      0,
    );
    ledger.noteTurnUsage('session-1', { inputTokens: usageRows(4_000) });
    expect(ledger.takeSettlements('session-1')).toEqual([]);
    // 新回合按当前代次登记：恢复正常。
    ledger.record(
      'session-1',
      ROUTE,
      { orig: latinCounts(100), unchanged: true, bodyOnly: false },
      3_000,
      1,
    );
  });

  it('reserves a dispatch-order slot and fills it when the scan completes in time', () => {
    const ledger = new TokenMeterLedger();
    const slot = ledger.reserve('session-1', ROUTE, 0);
    expect(slot).not.toBeNull();
    // 槽在、特征未回填：配对 fail-closed，不发布估计。
    ledger.noteTurnUsage('session-1', { inputTokens: usageRows(4_000) });
    expect(ledger.takeSettlements('session-1')).toEqual([]);
    // 下一回合：回填后正常配对（占位槽不留下毒样）。
    const slot2 = ledger.reserve('session-1', ROUTE, 1);
    expect(slot2).not.toBeNull();
    ledger.record(
      'session-1',
      ROUTE,
      { orig: latinCounts(100), unchanged: true, bodyOnly: false },
      2_000,
      1,
      slot2!,
    );
    ledger.noteTurnUsage('session-1', { inputTokens: usageRows(4_000) });
    expect(ledger.takeSettlements('session-1')).toHaveLength(1);
  });

  it('keeps dispatch order when concurrent scans complete out of order', () => {
    const ledger = new TokenMeterLedger();
    const slotA = ledger.reserve('session-1', ROUTE, 0);
    const slotB = ledger.reserve('session-1', ROUTE, 0);
    expect(slotA).not.toBeNull();
    expect(slotB).not.toBeNull();
    // B 的扫描先完成：按槽 id 回填，不占据 A 的派发位。
    ledger.record(
      'session-1',
      ROUTE,
      { orig: latinCounts(200), unchanged: true, bodyOnly: false },
      1_000,
      0,
      slotB!,
    );
    ledger.record(
      'session-1',
      ROUTE,
      { orig: latinCounts(100), unchanged: true, bodyOnly: false },
      1_100,
      0,
      slotA!,
    );
    ledger.noteTurnUsage('session-1', {
      inputTokens: usageRows(4_000, 8_000),
    });
    expect(ledger.takeSettlements('session-1')).toHaveLength(2);
  });

  it('rejects a slot fill whose epoch went stale mid-scan', () => {
    const ledger = new TokenMeterLedger();
    const slot = ledger.reserve('session-1', ROUTE, 0);
    expect(slot).not.toBeNull();
    ledger.noteTurnUsage('session-1', { inputTokens: usageRows(4_000) });
    ledger.takeSettlements('session-1');
    // 用错代次回填：不得落进新回合。
    expect(() =>
      ledger.record(
        'session-1',
        ROUTE,
        { orig: latinCounts(100), unchanged: true, bodyOnly: false },
        2_000,
        0,
        slot!,
      ),
    ).not.toThrow();
    const slot2 = ledger.reserve('session-1', ROUTE, ledger.epochOf('session-1'));
    expect(slot2).not.toBeNull();
    ledger.record(
      'session-1',
      ROUTE,
      { orig: latinCounts(100), unchanged: true, bodyOnly: false },
      3_000,
      ledger.epochOf('session-1'),
      slot2!,
    );
    ledger.noteTurnUsage('session-1', { inputTokens: usageRows(4_000) });
    expect(ledger.takeSettlements('session-1')).toHaveLength(1);
  });
});

describe('token meter usage collection', () => {
  it('reads per-request usage from a Pi done event', () => {
    const usage = tokenMeterTurnUsageOf({
      type: 'done',
      data: {
        usage: {
          segments: [
            { inputTokens: 1_000, cacheReadTokens: 20_000, cacheCreateTokens: 3 },
            { inputTokens: 2_000, cacheReadTokens: 25_000, cacheCreateTokens: 0 },
          ],
        },
      },
    });

    expect(usage?.inputTokens).toEqual([
      { key: null, input: 21_003 },
      { key: null, input: 27_000 },
    ]);
  });

  it('reads per-request usage from a Claude Code done event', () => {
    // Claude Code reports one row per request under the top-level `usageSegments`, while Pi
    // nests the same shape under `usage.segments`; both use these camelCase field names.
    const usage = tokenMeterTurnUsageOf({
      type: 'done',
      data: {
        usageSegments: [
          { inputTokens: 900, outputTokens: 10 },
          { inputTokens: 1_100, cacheReadTokens: 400, cacheCreationTokens: 100 },
        ],
      },
    });

    expect(usage?.inputTokens).toEqual([
      { key: null, input: 900 },
      { key: null, input: 1_600 },
    ]);
  });

  it('reads per-request usage from an ACP done event', () => {
    const usage = tokenMeterTurnUsageOf({
      type: 'done',
      data: {
        usageParts: [
          { usage: { inputTokens: 1_000, cacheReadTokens: 20_000, cacheCreationTokens: 7 } },
        ],
      },
    });

    expect(usage?.inputTokens).toEqual([{ key: null, input: 21_007 }]);
  });

  it('marks requestBoundaryUnknown rows as not calibratable', () => {
    // Codex 拆分累计增量失败时会只输出一条 requestBoundaryUnknown 的行：
    // 无法归属到具体请求 → 照常配对发布估计，但绝不进训练。
    const single = tokenMeterTurnUsageOf({
      type: 'done',
      data: {
        usage: { segments: [{ inputTokens: 5_000, requestBoundaryUnknown: true }] },
      },
    });
    expect(single?.calibratable).toBe(false);
    expect(single?.inputTokens).toEqual([{ key: null, input: 5_000 }]);

    const acp = tokenMeterTurnUsageOf({
      type: 'done',
      data: {
        usageParts: [{ usage: { inputTokens: 800, requestBoundaryUnknown: true } }],
      },
    });
    expect(acp?.calibratable).toBe(false);
  });

  it('keeps boundary-unknown rows out of route calibration but still publishes estimates', () => {
    const ledger = new TokenMeterLedger();
    ledger.record(
      'session-1',
      ROUTE,
      { orig: latinCounts(100), unchanged: true, bodyOnly: false },
      3_000,
    );
    ledger.noteTurnUsage('session-1', {
      inputTokens: usageRows(4_000),
      calibratable: false,
    });
    const settlements = ledger.takeSettlements('session-1');
    expect(settlements).toHaveLength(1);
    expect(ledger.inspectRoute(ROUTE)?.samples).toBe(0);
  });

  it('returns nothing when a turn reports no per-request usage', () => {
    expect(tokenMeterTurnUsageOf({ type: 'done', data: {} })).toBeNull();
    expect(tokenMeterTurnUsageOf({ type: 'done', data: { usage: { segments: [] } } })).toBeNull();
  });

  it('merges continuation boundaries within one reporting semantics', () => {
    // 一个产品回合可能跨多个 done：Pi 同一 settlementId 下报累计快照（同键替换），
    // Claude Code/ACP 逐边界报增量（null 键按序追加）。同回合内口径恒定，两种都能配对。
    const incremental = new TokenMeterLedger();
    record(incremental, 4_000);
    record(incremental, 2_000);
    record(incremental, 1_000);
    incremental.noteTurnUsage('session-1', {
      inputTokens: usageRows(40_000, 20_000),
    });
    incremental.noteTurnUsage('session-1', { inputTokens: usageRows(10_000) });

    const settlements = incremental.takeSettlements('session-1');
    expect(settlements).toHaveLength(3);
    expect(settlements[0]!.sentTokens).toBeLessThan(settlements[2]!.sentTokens);

    const cumulative = new TokenMeterLedger();
    record(cumulative, 4_000);
    record(cumulative, 2_000);
    record(cumulative, 1_000);
    cumulative.noteTurnUsage('session-1', {
      inputTokens: snapshotRows(['pi/s1/#0', 40_000], ['pi/s1/#1', 20_000]),
    });
    // 同一 settlementId 的累计快照：第二个 done 覆盖前两段并新增第三段。
    cumulative.noteTurnUsage('session-1', {
      inputTokens: snapshotRows(['pi/s1/#0', 40_000], ['pi/s1/#1', 20_000], ['pi/s1/#2', 10_000]),
    });

    expect(cumulative.takeSettlements('session-1')).toHaveLength(3);
  });

  it('skips calibration when the engine reports incomplete request usage', () => {
    // CC usageSegmentsComplete=false（终局聚合里有桶没归到逐请求行）是 fail-closed
    // 信号：照常配对发布估计，但低估的行不得进训练。
    const ledger = new TokenMeterLedger();
    record(ledger, 4_000);
    record(ledger, 2_000);
    ledger.noteTurnUsage('session-1', {
      inputTokens: usageRows(15_000, 25_000),
      calibratable: false,
    });
    const settlements = ledger.takeSettlements('session-1');
    expect(settlements).toHaveLength(2);
    expect(ledger.inspectRoute(ROUTE)?.samples).toBe(0);
  });

  it('ignores a stale paired done that arrives after a terminal error', () => {
    // Pi 重试耗尽：终态 error（带 usage）之后补发同结算的 done。error 已弃样并
    // 关门，这个迟到的快照不得并入下一个回合（否则数量核对会丢掉有效测量）。
    const ledger = new TokenMeterLedger();
    record(ledger, 4_000);
    ledger.discardTurn('session-1');
    ledger.noteTurnUsage('session-1', { inputTokens: usageRows(40_000) });
    record(ledger, 2_000);
    ledger.noteTurnUsage('session-1', { inputTokens: usageRows(20_000) });
    expect(ledger.takeSettlements('session-1')).toHaveLength(1);
  });

  it('drops samples but still publishes estimates when a window bucket holds several rows', () => {
    // CC 的用量行按响应事件序插入；并发子请求即使派发间隔很大（这里 2s），
    // 响应到达序也不可证：窗口桶 ≥2 行一律 fail-closed。估计仍可发布。
    const ledger = new TokenMeterLedger();
    const base = 1_700_000_000_000;
    for (let i = 0; i < 3; i += 1) {
      const orig = emptyFeatureCounts();
      orig.latin = 10_000;
      const sent = emptyFeatureCounts();
      sent.latin = 10_000 - (4_000 - i * 1_000);
      ledger.record(
        'session-1',
        ROUTE,
        { orig, sent, unchanged: false, bodyOnly: false },
        base + i * 2_000,
      );
    }
    ledger.noteTurnUsage('session-1', { inputTokens: usageRows(40_000, 20_000, 10_000) });

    const settlements = ledger.takeSettlements('session-1');
    expect(settlements).toHaveLength(3);
    expect(ledger.inspectRoute(ROUTE).samples).toBe(0);
    expect(ledger.inspectRoute(ROUTE).residuals).toBe(0);
  });

  it('still calibrates single-row window buckets emitted per boundary', () => {
    // 逐边界单行窗口（行序 = 桶序 = 响应序）可证相关：照常入账。
    const ledger = new TokenMeterLedger();
    record(ledger, 4_000);
    ledger.noteTurnUsage('session-1', { inputTokens: usageRows(40_000) });
    expect(ledger.takeSettlements('session-1')).toHaveLength(1);
    expect(ledger.inspectRoute(ROUTE).samples).toBeGreaterThan(0);
  });

  it('ignores turn-total fallbacks when pairing', () => {
    // 旧引擎只有回合总量，无法判断哪条请求对应哪段用量：不发布、不校准、不积累。
    const ledger = new TokenMeterLedger();
    record(ledger, 4_000);
    ledger.noteTurnUsage('session-1', {
      inputTokens: [{ key: 'total/x', input: 40_000, mode: 'unknown' }],
    });
    expect(ledger.takeSettlements('session-1')).toEqual([]);
    expect(ledger.inspectRoute(ROUTE).samples).toBe(0);
  });

  it('rebases the intercept window when the route fit becomes available', () => {
    // 冷路由的截距窗口按纯先验估出，含固定基线；路由拟合可用后若不清窗，
    // 拟合截距会与旧窗口叠加，把同一段常量计两遍。
    const ledger = new TokenMeterLedger();
    const settlements: number[] = [];
    for (let i = 0; i < MIN_FIT_SAMPLES + 4; i += 1) {
      record(ledger, 1_000 + (i % 20) * 37);
      // 真实用量 = 纯先验估计(sent) + 5_000 会话常量，保持精确线性以便断言。
      const priorEstimate = 3_250 - ((i % 20) * 37) / 4;
      ledger.noteTurnUsage('session-1', { inputTokens: usageRows(priorEstimate + 5_000) });
      const [settlement] = ledger.takeSettlements('session-1');
      settlements.push(settlement!.origTokens);
    }
    const lastActual = 3_250 - ((27 % 20) * 37) / 4 + 5_000;
    // 先验期：截距窗口吸收了会话常量。
    expect(settlements[10]!).toBeGreaterThan(7_000);
    // 拟合后：截距清窗重估，估计贴近真值，不再叠加旧基线。
    expect(settlements[settlements.length - 1]!).toBeLessThan(lastActual + 600);
    expect(settlements[settlements.length - 1]!).toBeGreaterThan(lastActual - 600);
  });

  it('yields the main loop between slices of a large body', async () => {
    const body = {
      messages: [
        { role: 'user', content: 'a'.repeat(600_000) },
        { role: 'user', content: 'b'.repeat(600_000) },
        { role: 'user', content: 'c'.repeat(600_000) },
      ],
    };
    let slices = 0;
    const counts = await featureCountsOfRequestBodyAsync(body, undefined, () => {
      slices += 1;
    });
    expect(counts).toEqual(featureCountsOfRequestBody(body));
    expect(countsTotalOf(counts)).toBe(1_800_012);
    expect(slices).toBeGreaterThanOrEqual(2);
  });
});

describe('meter route key', () => {
  const route = { agentKind: 'pi' as const, providerId: 'p', model: 'm-a' };

  it('keys calibration by the model actually sent', async () => {
    const { meterRouteFor } = await import('../tokenMeter/attach.js');
    // 插件改写 request.model：用量的分词器族跟着发送侧走，另立一池。
    expect(meterRouteFor(route, { model: 'm-b' })).toEqual({ ...route, model: 'm-b' });
    // 未改写、无发送体、或 model 不是字符串：保持原路由。
    expect(meterRouteFor(route, { model: 'm-a' })).toBe(route);
    expect(meterRouteFor(route, undefined)).toBe(route);
    expect(meterRouteFor(route, { model: 7 })).toBe(route);
    expect(meterRouteFor(route, { model: '' })).toBe(route);
  });
});
