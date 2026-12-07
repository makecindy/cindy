import { describe, expect, it } from 'vitest';
import type { Envelope } from '../protocol.js';
import {
  DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
  MAX_TRANSPORT_CHUNK_BYTES,
  byteLength,
  decodeTransportJson,
  encodeReliableFrames,
  makeTransportAck,
  parseTransportAck,
  parseTransportPayload,
  reliableRetryDelayMs,
  retransmitBaseMs,
  TRANSPORT_ADAPTIVE_RETRY_MAX_MS,
  updateRetransmitEstimate,
  updateDeliveryEstimate,
  type RetransmitEstimate,
} from '../transport.js';

describe('device-link reliable transport codec', () => {
  it('UTF-8 字节计数不依赖 TextEncoder，兼容 Hermes', () => {
    expect(byteLength('ascii')).toBe(5);
    expect(byteLength('弱网')).toBe(6);
    expect(byteLength('😀')).toBe(4);
    expect(byteLength('\ud800')).toBe(3);
  });

  it('小 payload 保持一个逻辑帧并可还原', () => {
    const env: Envelope = {
      v: 1,
      kind: 'invoke-result',
      id: 'req-1',
      dst: 'controller',
      payload: { ok: true, result: ['hello'] },
    };
    const frames = encodeReliableFrames(env, 'stream-1', 1);
    expect(frames).toHaveLength(1);
    const parsed = parseTransportPayload(frames[0].payload);
    expect(parsed?.meta).toMatchObject({ streamId: 'stream-1', seq: 1 });
    expect(parsed?.meta.segment).toBeUndefined();
    expect(decodeTransportJson(parsed!.data)).toEqual(env.payload);
  });

  it('baseSeq 可随重放基线编码，并拒绝越过当前 seq', () => {
    const env: Envelope = {
      v: 1,
      kind: 'push',
      dst: 'controller',
      payload: { channel: 'maker:event', payload: { ok: true } },
    };
    const [frame] = encodeReliableFrames(env, 'stream-1', 101, 100);
    expect(parseTransportPayload(frame.payload)?.meta).toMatchObject({
      streamId: 'stream-1',
      seq: 101,
      baseSeq: 100,
    });
    expect(() => encodeReliableFrames(env, 'stream-1', 101, 102)).toThrow(
      'invalid transport stream metadata',
    );
  });

  it('大 CJK payload 按 UTF-8 字节切片且完整重组', () => {
    const payload = { text: '弱'.repeat(MAX_TRANSPORT_CHUNK_BYTES) };
    const frames = encodeReliableFrames(
      { v: 1, kind: 'push', dst: 'controller', payload },
      'stream-2',
      8,
    );
    expect(frames.length).toBeGreaterThan(1);
    const parsed = frames.map((frame) => parseTransportPayload(frame.payload)!);
    expect(parsed.every((part) => part.meta.segment?.total === frames.length)).toBe(true);
    const json = parsed
      .sort((a, b) => a.meta.segment!.index - b.meta.segment!.index)
      .map((part) => part.data)
      .join('');
    expect(decodeTransportJson(json, parsed[0].meta.segment!.totalBytes)).toEqual(payload);
  });

  it('拒绝越界 segment 元数据', () => {
    expect(parseTransportPayload({
      __cindyDeviceLinkTransport: {
        version: 1,
        streamId: 'stream',
        seq: 1,
        segment: { index: 2, total: 2, totalBytes: 1 },
      },
      data: '{}',
    })).toBeNull();
  });

  it('ACK 是普通 push 且可解析', () => {
    const ack = makeTransportAck('desktop', 'stream-1', 7, 'link-open-1');
    expect(ack).toMatchObject({
      kind: 'push',
      dst: 'desktop',
      payload: { channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL },
    });
    expect(parseTransportAck({ ...ack, src: 'mobile' })).toEqual({
      streamId: 'stream-1',
      ackSeq: 7,
      linkRequestId: 'link-open-1',
    });
  });
});

describe('adaptive retransmit interval', () => {
  it('keeps the configured interval until the first round-trip sample', () => {
    const estimate: RetransmitEstimate = { srttMs: null, rttVarMs: 0 };
    expect(retransmitBaseMs(estimate, 2_000)).toBe(2_000);
  });

  it('never retries faster than configured on a fast link', () => {
    const estimate: RetransmitEstimate = { srttMs: null, rttVarMs: 0 };
    for (let i = 0; i < 10; i += 1) updateRetransmitEstimate(estimate, 40);
    expect(retransmitBaseMs(estimate, 2_000)).toBe(2_000);
  });

  it('widens to SRTT + 4·RTTVAR on a slow link and is capped', () => {
    const estimate: RetransmitEstimate = { srttMs: null, rttVarMs: 0 };
    updateRetransmitEstimate(estimate, 1_500);
    expect(retransmitBaseMs(estimate, 2_000)).toBe(1_500 + 4 * 750);
    updateRetransmitEstimate(estimate, 60_000);
    expect(retransmitBaseMs(estimate, 2_000)).toBe(TRANSPORT_ADAPTIVE_RETRY_MAX_MS);
  });

  it('recovers toward the configured interval once the link speeds up', () => {
    const estimate: RetransmitEstimate = { srttMs: null, rttVarMs: 0 };
    updateRetransmitEstimate(estimate, 6_000);
    for (let i = 0; i < 40; i += 1) updateRetransmitEstimate(estimate, 100);
    expect(retransmitBaseMs(estimate, 2_000)).toBe(2_000);
  });

  it('matches the fixed schedule until a round trip is measured', () => {
    const unknown: RetransmitEstimate = { srttMs: null, rttVarMs: 0 };
    expect([1, 2, 3, 4].map((attempts) => reliableRetryDelayMs(unknown, 2_000, 1, attempts)))
      .toEqual([2_000, 4_000, 8_000, 8_000]);
    expect(reliableRetryDelayMs(unknown, 2_000, 13, 1)).toBe(26_000);
  });

  it('paces large retries by confirmed goodput without stretching small requests', () => {
    const slow: RetransmitEstimate = { srttMs: null, rttVarMs: 0 };
    updateDeliveryEstimate(slow, 128 * 1024, 60_000);
    expect(reliableRetryDelayMs(slow, 2_000, 8, 1, 128 * 1024)).toBe(90_000);
    expect(reliableRetryDelayMs(slow, 2_000, 60, 4, 1_852_521)).toBe(120_000);
    expect(reliableRetryDelayMs(slow, 2_000, 1, 1, 100)).toBe(2_000);
    const prior = slow.deliveryBytesPerMs;
    updateDeliveryEstimate(slow, 100, 1);
    updateDeliveryEstimate(slow, 128 * 1024, 0);
    expect(slow.deliveryBytesPerMs).toBe(prior);
    updateDeliveryEstimate(slow, 128 * 1024, 1_000);
    expect(reliableRetryDelayMs(slow, 2_000, 8, 1, 128 * 1024)).toBeLessThan(90_000);
    const healthy: RetransmitEstimate = { srttMs: null, rttVarMs: 0 };
    expect(reliableRetryDelayMs(healthy, 2_000, 8, 1, 128 * 1024)).toBe(16_000);
  });

  it('does not multiply byte pacing by the slow round trip', () => {
    const slow: RetransmitEstimate = { srttMs: 4_000, rttVarMs: 1_000 };
    expect(reliableRetryDelayMs(slow, 2_000, 1, 1)).toBe(8_000);
    expect(reliableRetryDelayMs(slow, 2_000, 13, 1)).toBe(26_000);
    expect(reliableRetryDelayMs(slow, 2_000, 13, 3)).toBe(32_000);
  });

  it('clamps an outlier sample so one stalled ACK cannot pin the interval at the cap', () => {
    const estimate: RetransmitEstimate = { srttMs: null, rttVarMs: 0 };
    for (let i = 0; i < 10; i += 1) updateRetransmitEstimate(estimate, 300);
    updateRetransmitEstimate(estimate, 120_000);
    expect(estimate.srttMs).toBeLessThan(1_600);
    for (let i = 0; i < 20; i += 1) updateRetransmitEstimate(estimate, 300);
    expect(retransmitBaseMs(estimate, 2_000)).toBe(2_000);
  });

  // 测试价值
  // - 生产入口与可观察结果：updateDeliveryEstimate + reliableRetryDelayMs。慢链路大消息经历
  //   attempts > 1 后，仍保守吸收真实慢吞吐观测（冷启动立即学习、快→慢调和收敛、绝不借重传高估、
  //   极端断流有下限保护），避免估速器永久停在默认乐观档导致后续大包持续重传。
  // - Bug／规则依据：航班弱网（16–38 KB/s）首个大包重传后 deliveryBytesPerMs 永不更新的实测缺陷。
  // - 现有覆盖缺口：此前仅测 attempts === 1 样本，未覆盖 attempts > 1 的冷启动学习、调和收敛、不抬高与下限钳制。
  // - 最小失败输入：200 KiB 在 40s 确认且 attempts=2（冷启动 / 从 100 B/ms 降速 / 64 KiB 120s 极端断流）。
  // - tier：unit（纯函数计算，<5ms）。
  it('conservatively learns slow bandwidth from retransmitted deliveries without overestimating fast links', () => {
    // Cold start on a slow ~5 KiB/s flight link: first 200 KiB delivery took 40s across 2 attempts.
    const cold: RetransmitEstimate = { srttMs: null, rttVarMs: 0 };
    updateDeliveryEstimate(cold, 200 * 1024, 40_000, 2);
    expect(cold.deliveryBytesPerMs).toBeCloseTo((200 * 1024) / 40_000, 5);
    expect(reliableRetryDelayMs(cold, 2_000, 13, 1, 200 * 1024)).toBe(60_000);

    // Retransmitted samples must never raise an existing slower estimate.
    const slowBaseline = cold.deliveryBytesPerMs!;
    updateDeliveryEstimate(cold, 200 * 1024, 10_000, 2);
    expect(cold.deliveryBytesPerMs).toBe(slowBaseline);

    // Invalid attempts are ignored.
    updateDeliveryEstimate(cold, 200 * 1024, 50_000, 0);
    updateDeliveryEstimate(cold, 200 * 1024, 50_000, Number.NaN);
    expect(cold.deliveryBytesPerMs).toBe(slowBaseline);

    // Transition from a fast link (100 B/ms) to a slow link (5 KiB/s): harmonic blend converges
    // within 2 samples instead of staying pinned near 100 B/ms, while a single transient loss on
    // a fast link still recovers immediately on the next first-attempt ACK.
    const degraded: RetransmitEstimate = { srttMs: null, rttVarMs: 0, deliveryBytesPerMs: 100 };
    updateDeliveryEstimate(degraded, 200 * 1024, 40_000, 2);
    expect(degraded.deliveryBytesPerMs).toBeLessThan(12);
    expect(reliableRetryDelayMs(degraded, 2_000, 13, 1, 200 * 1024)).toBeGreaterThan(26_000);
    // First-attempt fast delivery recovers upward.
    const slowed = degraded.deliveryBytesPerMs!;
    updateDeliveryEstimate(degraded, 200 * 1024, 2_000, 1);
    expect(degraded.deliveryBytesPerMs).toBeGreaterThan(slowed);

    // Extreme outage outlier on attempts > 1 is floored so one stall cannot pin goodput near zero.
    const outage: RetransmitEstimate = { srttMs: null, rttVarMs: 0 };
    updateDeliveryEstimate(outage, 64 * 1024, 120_000, 4);
    expect(outage.deliveryBytesPerMs).toBe(2);
  });
});
