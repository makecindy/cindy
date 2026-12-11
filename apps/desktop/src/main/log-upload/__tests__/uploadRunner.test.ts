import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AUTO_UPLOAD_MIN_INTERVAL_MS, MAX_LOGS_PER_BATCH } from '../limits';
import { sendLogs } from '../logSink';
import type { ClaimedMarker, PendingMarkerStore } from '../pendingMarkers';
import type { CollectResult, LogUploadTarget, UploadRecord } from '../types';
import {
  resetThrottleForTests,
  runUpload,
  type UploadRunnerDeps,
} from '../uploadRunner';

const TARGET: LogUploadTarget = { project: 'p', logstore: 'l', endpointHost: 'h.example.com' };

function record(msg = 'infra line'): UploadRecord {
  return {
    ts: '2026-08-04T10:00:00.000+08:00',
    level: 'info',
    src: 'main',
    scope: 'lifecycle',
    msg,
  };
}

function collected(records: UploadRecord[], coveredAnchors = [1_775_000_000_000]): CollectResult {
  return {
    records,
    coveredAnchors,
    stats: {
      filesRead: 1,
      bytesRead: 100,
      filesSkippedLegacyFormat: 0,
      mainFilesStoppedAtViolation: 0,
      linesScanned: records.length,
      kept: records.length,
      droppedBySource: 0,
      droppedByCap: 0,
      lookbackDays: 2,
    },
  };
}

function claim(token: string, crashAtMs = 1_775_000_000_000): ClaimedMarker {
  return {
    marker: {
      v: 1,
      token,
      kind: 'crash',
      crashAtMs,
      appVersion: '1.2.3',
      pid: 1,
      createdAt: '2026-08-04T10:00:00.000Z',
    },
    claimPath: `/tmp/pending-x-${token}.json.claim.1.run`,
    originalPath: `/tmp/pending-x-${token}.json`,
  };
}

interface Harness {
  deps: UploadRunnerDeps;
  markers: {
    resolveClaimed: ReturnType<typeof vi.fn>;
    releaseClaimed: ReturnType<typeof vi.fn>;
    clearAll: ReturnType<typeof vi.fn>;
  };
  send: ReturnType<typeof vi.fn>;
  collect: ReturnType<typeof vi.fn>;
  nowRef: { value: number };
}

function harness(overrides: Partial<UploadRunnerDeps> = {}): Harness {
  const markers = {
    resolveClaimed: vi.fn(),
    releaseClaimed: vi.fn(),
    clearAll: vi.fn(() => 0),
  };
  const collect = vi.fn(async () => collected([record()]));
  const send = vi.fn(async () => ({ ok: true as const, batches: 1, records: 1 }));
  const nowRef = { value: 1_775_000_000_000 };
  const deps: UploadRunnerDeps = {
    gate: {
      isTargetConfigured: () => true,
      refreshFromDisk: () => undefined,
      readPrivacyConsentAccepted: () => true,
      readCrashAutoUploadEnabled: () => true,
    },
    resolveTarget: () => TARGET,
    collect,
    send,
    buildMeta: ({ uploadCode, reason, crashToken, crashAtMs }) => ({
      uploadCode,
      userId: '',
      deviceId: 'd',
      appVersion: '1.2.3',
      region: 'cn',
      platform: 'darwin',
      arch: 'arm64',
      osVersion: '24.6.0',
      uiLanguage: 'zh-CN',
      reason,
      crashToken,
      crashAtMs,
    }),
    generateUploadCode: () => 'ABCD-2345',
    markers: markers as unknown as PendingMarkerStore,
    now: () => nowRef.value,
    log: { info: () => undefined, warn: () => undefined },
    ...overrides,
  };
  return { deps, markers, send, collect, nowRef };
}

beforeEach(() => {
  resetThrottleForTests();
});

describe('成功路径', () => {
  it('手动上传成功 ⇒ 返回上传编号与条数', async () => {
    const { deps } = harness();
    const outcome = await runUpload(deps, { reason: 'manual', anchors: [], claimed: [] });
    expect(outcome).toEqual({ kind: 'uploaded', uploadCode: 'ABCD-2345', recordCount: 1 });
  });

  it('补传成功且非空 ⇒ 清除已认领的标记', async () => {
    const { deps, markers } = harness();
    const claims = [claim('t1'), claim('t2')];

    await runUpload(deps, {
      reason: 'crash-backfill',
      anchors: [1_775_000_000_000],
      claimed: claims,
      crashToken: 't1',
    });

    expect(markers.resolveClaimed).toHaveBeenCalledTimes(2);
    expect(markers.releaseClaimed).not.toHaveBeenCalled();
  });

  it('⚠️ 只清覆盖到的标记：未覆盖的崩溃标记保留待补传', async () => {
    const coveredAt = 1_775_000_000_000;
    const missedAt = 1_775_000_500_000;
    const { deps, markers } = harness({
      collect: vi.fn(async () => collected([record()], [coveredAt])) as never,
    });
    const covered = claim('covered', coveredAt);
    const missed = claim('missed', missedAt);

    const outcome = await runUpload(deps, {
      reason: 'crash-backfill',
      anchors: [coveredAt, missedAt],
      claimed: [covered, missed],
      crashToken: 'covered',
    });

    expect(outcome.kind).toBe('uploaded');
    expect(markers.resolveClaimed).toHaveBeenCalledTimes(1);
    expect(markers.resolveClaimed).toHaveBeenCalledWith(covered);
    expect(markers.releaseClaimed).toHaveBeenCalledTimes(1);
    expect(markers.releaseClaimed).toHaveBeenCalledWith(missed);
  });

  it('崩溃归组令牌被带进元数据（即时与补传在后台能归成同一次崩溃）', async () => {
    const buildMeta = vi.fn(harness().deps.buildMeta);
    const { deps } = harness({ buildMeta });

    await runUpload(deps, {
      reason: 'crash-backfill',
      anchors: [1_775_000_000_000],
      claimed: [claim('t1')],
      crashToken: 't1',
      crashAtMs: 1_775_000_000_000,
    });

    expect(buildMeta).toHaveBeenCalledWith(
      expect.objectContaining({ crashToken: 't1', crashAtMs: 1_775_000_000_000 }),
    );
  });
});

describe('不该上传时：零请求 + 标记处置', () => {
  it('未同意隐私政策 ⇒ 不采集、不发送、清空全部标记', async () => {
    const { deps, markers, send, collect } = harness({
      gate: {
        isTargetConfigured: () => true,
        refreshFromDisk: () => undefined,
        readPrivacyConsentAccepted: () => false,
        readCrashAutoUploadEnabled: () => true,
      },
    });

    const outcome = await runUpload(deps, {
      reason: 'crash-backfill',
      anchors: [1],
      claimed: [claim('t1')],
    });

    expect(outcome).toEqual({ kind: 'skipped-no-consent' });
    expect(collect).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(markers.clearAll).toHaveBeenCalledTimes(1);
  });

  it('崩溃开关关闭 ⇒ 零请求 + 清空标记（不得在下次启动补传）', async () => {
    const { deps, markers, send } = harness({
      gate: {
        isTargetConfigured: () => true,
        refreshFromDisk: () => undefined,
        readPrivacyConsentAccepted: () => true,
        readCrashAutoUploadEnabled: () => false,
      },
    });

    const outcome = await runUpload(deps, {
      reason: 'crash-backfill',
      anchors: [1],
      claimed: [claim('t1')],
    });

    expect(outcome).toEqual({ kind: 'skipped-crash-auto-off' });
    expect(send).not.toHaveBeenCalled();
    expect(markers.clearAll).toHaveBeenCalledTimes(1);
  });

  it('未配置目标 ⇒ 零请求', async () => {
    const { deps, send, collect } = harness({
      gate: {
        isTargetConfigured: () => false,
        refreshFromDisk: () => undefined,
        readPrivacyConsentAccepted: () => true,
        readCrashAutoUploadEnabled: () => true,
      },
    });

    const outcome = await runUpload(deps, { reason: 'manual', anchors: [], claimed: [] });

    expect(outcome).toEqual({ kind: 'skipped-not-configured' });
    expect(collect).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('⚠️ 未配置目标 + 崩溃补传：保留标记，不清空（dev/正式版共享 userData）', async () => {
    const { deps, markers } = harness({
      gate: {
        isTargetConfigured: () => false,
        refreshFromDisk: () => undefined,
        readPrivacyConsentAccepted: () => true,
        readCrashAutoUploadEnabled: () => true,
      },
    });

    const outcome = await runUpload(deps, {
      reason: 'crash-backfill',
      anchors: [1_775_000_000_000],
      claimed: [claim('t1'), claim('t2')],
    });

    expect(outcome).toEqual({ kind: 'skipped-not-configured' });
    expect(markers.clearAll).not.toHaveBeenCalled();
    expect(markers.resolveClaimed).not.toHaveBeenCalled();
    expect(markers.releaseClaimed).toHaveBeenCalledTimes(2);
  });

  it('授权读不出来 ⇒ unknown：不上传但**还原**标记（不能用一次读取失败丢掉崩溃现场）', async () => {
    const { deps, markers, send } = harness({
      gate: {
        isTargetConfigured: () => true,
        refreshFromDisk: () => undefined,
        readPrivacyConsentAccepted: () => {
          throw new Error('not ready');
        },
        readCrashAutoUploadEnabled: () => true,
      },
    });

    const outcome = await runUpload(deps, {
      reason: 'crash-backfill',
      anchors: [1],
      claimed: [claim('t1')],
    });

    expect(outcome).toEqual({ kind: 'skipped-consent-unknown' });
    expect(send).not.toHaveBeenCalled();
    expect(markers.releaseClaimed).toHaveBeenCalledTimes(1);
    expect(markers.clearAll).not.toHaveBeenCalled();
  });
});

describe('失败与空结果：标记必须保留', () => {
  it('采到 0 条 ⇒ 还原标记，下次启动重试', async () => {
    const { deps, markers, send } = harness({ collect: vi.fn(async () => collected([])) });

    const outcome = await runUpload(deps, {
      reason: 'crash-backfill',
      anchors: [1],
      claimed: [claim('t1')],
    });

    expect(outcome).toEqual({ kind: 'empty' });
    expect(send).not.toHaveBeenCalled();
    expect(markers.releaseClaimed).toHaveBeenCalledTimes(1);
    expect(markers.resolveClaimed).not.toHaveBeenCalled();
  });

  it('上传失败（离线）⇒ 还原标记', async () => {
    const { deps, markers } = harness({
      send: vi.fn(async () => ({ ok: false as const, batches: 0, sentRecords: 0, status: 0, error: 'getaddrinfo ENOTFOUND' })),
      log: { info: vi.fn(), warn: vi.fn() },
    });

    const outcome = await runUpload(deps, {
      reason: 'crash-backfill',
      anchors: [1],
      claimed: [claim('t1')],
    });

    expect(outcome).toEqual({ kind: 'failed', status: 0 });
    expect(deps.log.warn).toHaveBeenCalledWith(expect.stringContaining('log upload failed'), 'getaddrinfo ENOTFOUND');
    expect(markers.releaseClaimed).toHaveBeenCalledTimes(1);
    expect(markers.resolveClaimed).not.toHaveBeenCalled();
  });

  it('采集抛异常 ⇒ 收敛成 error 并还原标记（全链路失败静默，不外抛）', async () => {
    const { deps, markers } = harness({
      collect: vi.fn(async () => {
        throw new Error('EIO');
      }),
    });

    const outcome = await runUpload(deps, {
      reason: 'crash-backfill',
      anchors: [1],
      claimed: [claim('t1')],
    });

    expect(outcome).toEqual({ kind: 'error' });
    expect(markers.releaseClaimed).toHaveBeenCalledTimes(1);
  });
});

describe('节流（崩溃-重启-崩溃循环）', () => {
  it('同一进程内两次自动上传：第二次被节流并还原标记', async () => {
    const { deps, markers } = harness();

    const first = await runUpload(deps, {
      reason: 'crash-backfill',
      anchors: [1],
      claimed: [claim('t1')],
    });
    const second = await runUpload(deps, {
      reason: 'crash-backfill',
      anchors: [1],
      claimed: [claim('t2')],
    });

    expect(first.kind).toBe('uploaded');
    expect(second).toEqual({ kind: 'skipped-throttled' });
    expect(markers.releaseClaimed).toHaveBeenCalledTimes(1);
  });

  it('超过最小间隔后自动上传恢复', async () => {
    const { deps, nowRef } = harness();

    await runUpload(deps, { reason: 'crash-backfill', anchors: [1], claimed: [] });
    nowRef.value += AUTO_UPLOAD_MIN_INTERVAL_MS + 1;
    const second = await runUpload(deps, { reason: 'crash-backfill', anchors: [1], claimed: [] });

    expect(second.kind).toBe('uploaded');
  });

  it('手动上传不受节流约束（用户点了就该传）', async () => {
    const { deps } = harness();

    await runUpload(deps, { reason: 'crash-backfill', anchors: [1], claimed: [] });
    const manual = await runUpload(deps, { reason: 'manual', anchors: [], claimed: [] });

    expect(manual.kind).toBe('uploaded');
  });
});

describe('锚点透传与真实 sendLogs 分批收尾', () => {
  it('多锚点 crash-backfill 第 2 批失败：第 1 批已送达两处崩溃现场，仍返回 failed 并保留全部标记；全成功后再清除', async () => {
    const baseMs = Date.parse('2026-12-04T00:00:00.000Z');
    const total = MAX_LOGS_PER_BATCH * 3;
    const crashA = baseMs + 200 * 10_000;
    const crashB = baseMs + 1450 * 10_000;
    const records: UploadRecord[] = Array.from({ length: total }, (_, i) => ({
      ts: new Date(baseMs + i * 10_000).toISOString(),
      level: 'info',
      src: 'main',
      scope: 'lifecycle',
      msg: i === 200 ? 'CRASH-A-FATAL' : i === 1450 ? 'CRASH-B-FATAL' : `line-${i}`,
    }));

    const failFetch = vi
      .fn<(input: string, init?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce({ status: 200 } as Response)
      .mockResolvedValueOnce({ status: 503 } as Response);
    const claims = [claim('tA', crashA), claim('tB', crashB)];
    const first = harness({
      collect: vi.fn(async () => collected(records, [crashA, crashB])),
      send: (target, meta, recs, options) => sendLogs({ fetchImpl: failFetch }, target, meta, recs, options),
    });

    const failOutcome = await runUpload(first.deps, {
      reason: 'crash-backfill',
      anchors: [crashA, crashB],
      claimed: claims,
      crashToken: 'tA',
      crashAtMs: crashA,
    });

    expect(failOutcome).toEqual({ kind: 'failed', status: 503 });
    expect(failFetch).toHaveBeenCalledTimes(2);
    const firstBatchLogs = (JSON.parse(failFetch.mock.calls[0][1]!.body as string) as {
      __logs__: Array<Record<string, string>>;
    }).__logs__;
    expect(firstBatchLogs.some((l) => l.msg === 'CRASH-A-FATAL')).toBe(true);
    expect(firstBatchLogs.some((l) => l.msg === 'CRASH-B-FATAL')).toBe(true);
    expect(first.markers.resolveClaimed).not.toHaveBeenCalled();
    expect(first.markers.releaseClaimed).toHaveBeenCalledTimes(2);

    resetThrottleForTests();
    const okFetch = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>(
      async () => ({ status: 200 } as Response),
    );
    const second = harness({
      collect: vi.fn(async () => collected(records, [crashA, crashB])),
      send: (target, meta, recs, options) => sendLogs({ fetchImpl: okFetch }, target, meta, recs, options),
    });

    const okOutcome = await runUpload(second.deps, {
      reason: 'crash-backfill',
      anchors: [crashA, crashB],
      claimed: claims,
      crashToken: 'tA',
      crashAtMs: crashA,
    });

    expect(okOutcome).toEqual({ kind: 'uploaded', uploadCode: 'ABCD-2345', recordCount: total });
    expect(okFetch).toHaveBeenCalledTimes(3);
    expect(second.markers.resolveClaimed).toHaveBeenCalledTimes(2);
    expect(second.markers.releaseClaimed).not.toHaveBeenCalled();
  });

  it('手动上传不向 send 传崩溃锚点', async () => {
    const { deps, send } = harness();
    await runUpload(deps, { reason: 'manual', anchors: [], claimed: [] });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]).toHaveLength(3);
  });
});

describe('throttle restore for crash backfill retries', () => {
  const backfill = { reason: 'crash-backfill' as const, anchors: [1_775_000_000_000], claimed: [] };

  it('does not consume the auto-upload window when nothing reached the server', async () => {
    const { deps, send, nowRef } = harness();
    send.mockResolvedValueOnce({ ok: false, batches: 0, sentRecords: 0, status: 0, error: 'network' });
    expect((await runUpload(deps, backfill)).kind).toBe('failed');

    nowRef.value += 15_000;
    expect((await runUpload(deps, backfill)).kind).toBe('uploaded');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('does not consume the window when collection was empty', async () => {
    const { deps, collect, nowRef } = harness();
    collect.mockResolvedValueOnce(collected([]));
    expect((await runUpload(deps, backfill)).kind).toBe('empty');
    nowRef.value += 1_000;
    expect((await runUpload(deps, backfill)).kind).toBe('uploaded');
  });

  it('keeps the window after a server rejection or partial send', async () => {
    const { deps, send, nowRef } = harness();
    send.mockResolvedValueOnce({ ok: false, batches: 0, sentRecords: 0, status: 503 });
    await runUpload(deps, backfill);
    nowRef.value += 15_000;
    expect((await runUpload(deps, backfill)).kind).toBe('skipped-throttled');

    resetThrottleForTests();
    send.mockResolvedValueOnce({ ok: false, batches: 1, sentRecords: 5, status: 0 });
    await runUpload(deps, backfill);
    nowRef.value += 15_000;
    expect((await runUpload(deps, backfill)).kind).toBe('skipped-throttled');
    nowRef.value += AUTO_UPLOAD_MIN_INTERVAL_MS;
    expect((await runUpload(deps, backfill)).kind).toBe('uploaded');
  });
});
