/**
 * 免签写入客户端的锁。
 *
 * 重点两条：
 *  - **URL / 载荷形状**：project 走子域、logstore 走路径、原始时间戳作为普通字段携带
 *    （不依赖服务端的 `__time__`，否则崩溃时间线会被上报时刻覆盖）。
 *  - **部分成功算失败**：调用方靠「确实传成功且非空」才清除待补传标记，部分成功当成功会让
 *    剩下的记录永远补不上。
 */
import { describe, expect, it, vi } from 'vitest';

import { MAX_BATCH_BYTES, MAX_LOGS_PER_BATCH } from '../limits';
import { buildTrackUrl, sendLogs, splitBatches, toWireTags } from '../logSink';
import type { LogUploadMeta, LogUploadTarget, UploadRecord } from '../types';

const TARGET: LogUploadTarget = {
  project: 'cindy-client',
  logstore: 'client-log',
  endpointHost: 'cn-hangzhou.log.example.com',
};

const META: LogUploadMeta = {
  uploadCode: 'CN-ABCD-2345',
  userId: 'user-1',
  deviceId: 'device-1',
  appVersion: '1.2.3',
  region: 'cn',
  platform: 'darwin',
  arch: 'arm64',
  osVersion: '24.6.0',
  uiLanguage: 'zh-CN',
  reason: 'manual',
};

function record(i: number, msg = `line ${i}`): UploadRecord {
  return {
    ts: `2026-08-04T10:00:${String(i % 60).padStart(2, '0')}.000+08:00`,
    level: 'info',
    src: 'main',
    scope: 'lifecycle',
    msg,
  };
}

function okResponse(status = 200): Response {
  return { status } as Response;
}

describe('buildTrackUrl', () => {
  it('project 走子域、logstore 走路径', () => {
    expect(buildTrackUrl(TARGET)).toBe(
      'https://cindy-client.cn-hangzhou.log.example.com/logstores/client-log/track',
    );
  });
});

describe('toWireTags', () => {
  it('带上后台检索需要的全部维度', () => {
    expect(toWireTags(META)).toMatchObject({
      uploadCode: 'CN-ABCD-2345',
      userId: 'user-1',
      deviceId: 'device-1',
      appVersion: '1.2.3',
      region: 'cn',
      platform: 'darwin',
      arch: 'arm64',
      osVersion: '24.6.0',
      uiLanguage: 'zh-CN',
      reason: 'manual',
    });
  });

  it('未登录时不写 userId（显式空串会让后台的有值/无值判断变复杂）', () => {
    expect(toWireTags({ ...META, userId: '' })).not.toHaveProperty('userId');
  });

  it('崩溃路径带 crashToken 与 crashAtMs（把即时与补传两次归组）', () => {
    const tags = toWireTags({
      ...META,
      reason: 'crash-backfill',
      crashToken: 'deadbeef',
      crashAtMs: 1_775_000_000_000,
    });
    expect(tags.crashToken).toBe('deadbeef');
    expect(tags.crashAtMs).toBe('1775000000000');
  });

  it('全部值都是字符串（web tracking 只接受字符串字段）', () => {
    for (const value of Object.values(toWireTags({ ...META, crashAtMs: 1 }))) {
      expect(typeof value).toBe('string');
    }
  });
});

describe('splitBatches', () => {
  it('条数上限切批', () => {
    const records = Array.from({ length: MAX_LOGS_PER_BATCH * 2 + 3 }, (_, i) => record(i));
    const batches = splitBatches(records, META.uploadCode);
    expect(batches).toHaveLength(3);
    expect(batches[0]).toHaveLength(MAX_LOGS_PER_BATCH);
    expect(batches[2]).toHaveLength(3);
  });

  it('字节上限切批（单条很大时批变小）', () => {
    const big = 'x'.repeat(400 * 1024);
    const records = [record(1, big), record(2, big), record(3, big), record(4, big)];
    const batches = splitBatches(records, META.uploadCode);
    expect(batches.length).toBeGreaterThan(1);
  });

  it('每条记录都带 uploadCode（不依赖 __tags__ 的服务端索引配置）', () => {
    const batches = splitBatches([record(1)], META.uploadCode);
    expect(batches[0][0].uploadCode).toBe(META.uploadCode);
  });

  it('原始时间戳作为普通字段携带，不被上报时刻覆盖', () => {
    const batches = splitBatches([record(7)], META.uploadCode);
    expect(batches[0][0].ts).toBe('2026-08-04T10:00:07.000+08:00');
  });

  it('空输入 ⇒ 空批次列表', () => {
    expect(splitBatches([], META.uploadCode)).toEqual([]);
  });

  /**
   * 2026-08-04 review P2 的回归锁：原先按 `JSON.stringify(log).length`（UTF-16 码元数）算
   * 预算，中文一个字符算 1 而实际 3 字节——**低估**，会让批在编码后超过服务端上限被整批拒收。
   */
  it('⚠️ 中文正文按 UTF-8 字节算预算：编码后的真实 body 不超过上限', () => {
    // 30 万个中文字符 ≈ 90 万 UTF-8 字节,但只有 30 万 UTF-16 码元 —— 按码元算会判成一批。
    const cjk = '中'.repeat(300 * 1024);
    const batches = splitBatches([record(1, cjk), record(2, cjk)], META.uploadCode);
    for (const batch of batches) {
      const body = JSON.stringify({
        __topic__: 'cindy-client-log',
        __source__: 'darwin-arm64',
        __tags__: toWireTags(META),
        __logs__: batch,
      });
      expect(Buffer.byteLength(body, 'utf8')).toBeLessThanOrEqual(MAX_BATCH_BYTES);
    }
  });

  it('emoji（代理对）同样按字节算', () => {
    const emoji = '🙂'.repeat(200 * 1024); // 2 码元 / 4 字节
    const batches = splitBatches([record(1, emoji)], META.uploadCode);
    expect(batches).toHaveLength(1);
    expect(
      Buffer.byteLength(JSON.stringify(batches[0]), 'utf8'),
    ).toBeGreaterThan(JSON.stringify(batches[0]).length);
  });
});

describe('sendLogs', () => {
  it('全部批次 2xx ⇒ ok', async () => {
    const fetchImpl = vi.fn(async () => okResponse());
    const records = Array.from({ length: MAX_LOGS_PER_BATCH + 1 }, (_, i) => record(i));

    const result = await sendLogs({ fetchImpl }, TARGET, META, records);

    expect(result).toEqual({ ok: true, batches: 2, records: MAX_LOGS_PER_BATCH + 1 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('POST 到 track 端点，带 JSON content-type 与 API 版本头', async () => {
    // 显式标注签名:否则 vi.fn 从无参实现推出 `[]` 参数元组,读 mock.calls 时无法断言。
    const fetchImpl = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>(
      async () => okResponse(),
    );
    await sendLogs({ fetchImpl }, TARGET, META, [record(1)]);

    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(buildTrackUrl(TARGET));
    expect(init).toBeDefined();
    const request = init!;
    expect(request.method).toBe('POST');
    const headers = request.headers as Record<string, string>;
    expect(headers['Content-Type']).toBe('application/json');
    expect(headers['x-log-apiversion']).toBe('0.6.0');
    const body = JSON.parse(request.body as string);
    expect(body.__logs__).toHaveLength(1);
    expect(body.__tags__.uploadCode).toBe(META.uploadCode);
    expect(body.__source__).toBe('darwin-arm64');
  });

  /**
   * 2026-08-04 review P1 的回归锁：PutWebtracking 的两个必选头之一是 `x-log-bodyrawsize`
   * （未压缩正文的字节数），缺它部分区域直接 400。且必须按 **UTF-8 字节**（不是 body.length
   * 的 UTF-16 码元），否则中文正文会报小、和真实 body 对不上。
   */
  it('⚠️ 带 x-log-bodyrawsize，且值 = body 的 UTF-8 字节数', async () => {
    const fetchImpl = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>(
      async () => okResponse(),
    );
    // 中文正文:UTF-8 字节数明显大于 UTF-16 码元数(body.length)。
    await sendLogs({ fetchImpl }, TARGET, META, [record(1, '中文日志正文占多字节')]);

    const init = fetchImpl.mock.calls[0][1]!;
    const headers = init.headers as Record<string, string>;
    const body = init.body as string;
    expect(headers['x-log-bodyrawsize']).toBe(String(Buffer.byteLength(body, 'utf8')));
    // 不压缩就不发 compresstype(发了服务端会按压缩解,反而坏)。
    expect(headers['x-log-compresstype']).toBeUndefined();
    // 证明确实按字节而非码元:两者对中文正文不相等。
    expect(Buffer.byteLength(body, 'utf8')).toBeGreaterThan(body.length);
    expect(headers['x-log-bodyrawsize']).not.toBe(String(body.length));
  });

  it('某一批非 2xx ⇒ 整次判失败，且停止后续批次', async () => {
    const fetchImpl = vi
      .fn<(input: string, init?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(okResponse())
      .mockResolvedValueOnce(okResponse(403))
      .mockResolvedValue(okResponse());
    const records = Array.from({ length: MAX_LOGS_PER_BATCH * 3 }, (_, i) => record(i));

    const result = await sendLogs({ fetchImpl }, TARGET, META, records);

    expect(result).toEqual({
      ok: false,
      batches: 1,
      sentRecords: MAX_LOGS_PER_BATCH,
      status: 403,
    });
    // 第三批不该被发出去。
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('网络层失败 ⇒ status 0（调用方据此保留待补传标记）', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('getaddrinfo ENOTFOUND');
    });

    const result = await sendLogs({ fetchImpl }, TARGET, META, [record(1)]);

    expect(result).toEqual({ ok: false, batches: 0, sentRecords: 0, status: 0,
      error: 'getaddrinfo ENOTFOUND' });
  });
});

/**
 * 测试价值（崩溃按锚点优先发批回归锁）
 * - 生产入口与可观察结果：经 `splitBatches` / `sendLogs` 构造并发送 SLS web-tracking 批次，
 *   验证崩溃上报第 1 批即送达崩溃现场且每批内部保持时间正序，中途失败仍判 `ok: false` 止步；
 *   手动无锚点路径与非法锚点／时间戳保持原有顺序不丢记录。
 * - Bug／规则依据：生产崩溃巡检（GLOBAL-5E3W-ZG6M / CN-PVNJ-RCKQ / GLOBAL-NFPC-VHPF 等）
 *   暴露旧实现按最旧时间正序发批导致 `crash-immediate` 退出前与 `crash-backfill` 中途失败时
 *   崩溃现场 0 条送达；同时锁住 `docs/dev-rules/log-upload-and-redaction.md` §1.3 部分成功仍判失败不变量。
 * - 现有覆盖缺口：相邻 `logSink.test.ts` 用例仅用 `reason: 'manual'`，未验证崩溃锚点优先发批、
 *   多锚点覆盖与末批仅 1 条崩溃记录时第 1 批是否带足崩溃现场。
 * - 最小失败输入：`MAX_LOGS_PER_BATCH * 2 + 1` 条时间正序日志（末条为崩溃现场），单锚点或双锚点，
 *   第 2 批返回 503；修复前第 1 批全是最早历史记录、崩溃现场 0 条。
 * - tier：unit（纯内存 `fetchImpl` fake，无 I/O 与真实等待，单文件 < 5s）。
 */
describe('崩溃锚点优先发批', () => {
  function recordAt(tsMs: number, msg: string): UploadRecord {
    return {
      ts: new Date(tsMs).toISOString(),
      level: 'info',
      src: 'main',
      scope: 'lifecycle',
      msg,
    };
  }

  function sentPayloads(fetchImpl: ReturnType<typeof vi.fn>): Array<{
    logs: Array<Record<string, string>>;
    rawBody: string;
    headers: Record<string, string>;
  }> {
    return fetchImpl.mock.calls.map(([, init]) => {
      const request = init as RequestInit;
      const rawBody = request.body as string;
      const parsed = JSON.parse(rawBody) as { __logs__: Array<Record<string, string>> };
      return {
        logs: parsed.__logs__,
        rawBody,
        headers: request.headers as Record<string, string>,
      };
    });
  }

  it('单锚点（crash-immediate / meta.crashAtMs）：第 1 批即装满最靠近崩溃的 500 条且批内保持时间正序', async () => {
    const baseMs = Date.parse('2026-12-04T00:00:00.000Z');
    const total = MAX_LOGS_PER_BATCH * 2 + 1; // 1001 条：旧逻辑末批仅 1 条、第 0 批全是 8h 前旧日志
    const records = Array.from({ length: total }, (_, i) =>
      recordAt(baseMs + i * 30_000, i === total - 1 ? 'CRASH-FATAL-LINE' : `rec-${i}`),
    );
    const crashAtMs = baseMs + (total - 1) * 30_000 + 500;
    const fetchImpl = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>(
      async () => okResponse(),
    );

    const result = await sendLogs(
      { fetchImpl },
      TARGET,
      { ...META, reason: 'crash-immediate', crashToken: '4516e779f7ac', crashAtMs },
      records,
    );

    expect(result).toEqual({ ok: true, batches: 3, records: total });
    const payloads = sentPayloads(fetchImpl);
    expect(payloads).toHaveLength(3);

    // 第 1 批必须满载最靠近崩溃的 500 条（索引 501..1000），包含 CRASH-FATAL-LINE，且批内时间正序
    expect(payloads[0].logs).toHaveLength(MAX_LOGS_PER_BATCH);
    expect(payloads[0].logs[0].msg).toBe('rec-501');
    expect(payloads[0].logs[MAX_LOGS_PER_BATCH - 1].msg).toBe('CRASH-FATAL-LINE');
    for (let i = 1; i < payloads[0].logs.length; i += 1) {
      expect(Date.parse(payloads[0].logs[i].ts)).toBeGreaterThanOrEqual(
        Date.parse(payloads[0].logs[i - 1].ts),
      );
    }

    // 第 2 批为次近的 500 条（索引 1..500），第 3 批为最远的 1 条（索引 0）
    expect(payloads[1].logs[0].msg).toBe('rec-1');
    expect(payloads[1].logs[MAX_LOGS_PER_BATCH - 1].msg).toBe('rec-500');
    expect(payloads[2].logs.map((l) => l.msg)).toEqual(['rec-0']);

    // 每批 x-log-bodyrawsize 仍精确等于 UTF-8 字节数
    for (const p of payloads) {
      expect(p.headers['x-log-bodyrawsize']).toBe(String(Buffer.byteLength(p.rawBody, 'utf8')));
    }
  });

  it('多锚点（crash-backfill）：第 1 批同时优先送达各崩溃锚点现场，不因 meta.crashAtMs 只含最早一次而遗漏', async () => {
    const baseMs = Date.parse('2026-12-04T00:00:00.000Z');
    const total = MAX_LOGS_PER_BATCH * 3; // 1500 条
    const crashAIdx = 250;
    const crashBIdx = 1250;
    const records = Array.from({ length: total }, (_, i) => {
      const msg =
        i === crashAIdx ? 'CRASH-A-SCENE' : i === crashBIdx ? 'CRASH-B-SCENE' : `rec-${i}`;
      return recordAt(baseMs + i * 10_000, msg);
    });
    const anchorA = baseMs + crashAIdx * 10_000;
    const anchorB = baseMs + crashBIdx * 10_000;
    const fetchImpl = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>(
      async () => okResponse(),
    );

    const result = await sendLogs(
      { fetchImpl },
      TARGET,
      { ...META, reason: 'crash-backfill', crashToken: 'tok-a', crashAtMs: anchorA },
      records,
      { anchors: [anchorA, anchorB] },
    );

    expect(result).toEqual({ ok: true, batches: 3, records: total });
    const payloads = sentPayloads(fetchImpl);
    const batch0Msgs = payloads[0].logs.map((l) => l.msg);
    expect(batch0Msgs).toContain('CRASH-A-SCENE');
    expect(batch0Msgs).toContain('CRASH-B-SCENE');
    // 批内仍维持时间正序（A 在 B 之前）
    expect(batch0Msgs.indexOf('CRASH-A-SCENE')).toBeLessThan(batch0Msgs.indexOf('CRASH-B-SCENE'));
    for (let i = 1; i < payloads[0].logs.length; i += 1) {
      expect(Date.parse(payloads[0].logs[i].ts)).toBeGreaterThanOrEqual(
        Date.parse(payloads[0].logs[i - 1].ts),
      );
    }
  });

  it('第 2 批中断（503）：第 1 批已送达崩溃现场，仍立刻止步并返回 ok: false 保留待补传标记', async () => {
    const baseMs = Date.parse('2026-12-04T00:00:00.000Z');
    const total = MAX_LOGS_PER_BATCH * 3;
    const records = Array.from({ length: total }, (_, i) =>
      recordAt(baseMs + i * 10_000, i === total - 1 ? 'CRASH-FATAL-LINE' : `rec-${i}`),
    );
    const crashAtMs = baseMs + (total - 1) * 10_000;
    const fetchImpl = vi
      .fn<(input: string, init?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(okResponse(200))
      .mockResolvedValueOnce(okResponse(503))
      .mockResolvedValue(okResponse(200));

    const result = await sendLogs(
      { fetchImpl },
      TARGET,
      { ...META, reason: 'crash-backfill', crashToken: 'tok-1', crashAtMs },
      records,
      { anchors: [crashAtMs] },
    );

    expect(result).toEqual({
      ok: false,
      batches: 1,
      sentRecords: MAX_LOGS_PER_BATCH,
      status: 503,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const payloads = sentPayloads(fetchImpl);
    expect(payloads[0].logs.some((l) => l.msg === 'CRASH-FATAL-LINE')).toBe(true);
  });

  it('无有效锚点（manual 或全 NaN/Infinity）与含无效时间戳记录：顺序清晰且不丢记录', () => {
    const baseMs = Date.parse('2026-12-04T00:00:00.000Z');
    const records = Array.from({ length: MAX_LOGS_PER_BATCH + 2 }, (_, i) =>
      recordAt(baseMs + i * 1000, `rec-${i}`),
    );

    // 无锚点（manual）与全非法锚点：严格保留输入顺序（最早批在前）
    const manualBatches = splitBatches(records, META.uploadCode);
    const invalidAnchorBatches = splitBatches(records, META.uploadCode, [
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]);
    expect(manualBatches[0][0].msg).toBe('rec-0');
    expect(manualBatches[1][0].msg).toBe(`rec-${MAX_LOGS_PER_BATCH}`);
    expect(invalidAnchorBatches).toEqual(manualBatches);

    // 混合无效 ts 记录：有效崩溃现场先发，无效 ts 排最后且不丢
    const mixed: UploadRecord[] = [
      { ts: 'not-a-timestamp', level: 'info', src: 'main', scope: 'lifecycle', msg: 'bad-ts-1' },
      ...Array.from({ length: MAX_LOGS_PER_BATCH }, (_, i) =>
        recordAt(baseMs + (i + 1) * 1000, `valid-${i}`),
      ),
      { ts: '', level: 'info', src: 'main', scope: 'lifecycle', msg: 'bad-ts-2' },
    ];
    const mixedBatches = splitBatches(mixed, META.uploadCode, [
      baseMs + MAX_LOGS_PER_BATCH * 1000,
    ]);
    expect(mixedBatches).toHaveLength(2);
    expect(mixedBatches[0]).toHaveLength(MAX_LOGS_PER_BATCH);
    expect(mixedBatches[0][MAX_LOGS_PER_BATCH - 1].msg).toBe(`valid-${MAX_LOGS_PER_BATCH - 1}`);
    expect(mixedBatches[1].map((l) => l.msg)).toEqual(['bad-ts-1', 'bad-ts-2']);
  });
});
