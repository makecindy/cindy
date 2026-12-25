import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createHookRequestLedger, HOOK_TERMINAL_DELIVERY_TTL_MS, type HookTerminalRecord } from '../requestLedger';
import { companionUnavailableSessionId } from '../companionDispatchFailure';

const warnings: string[] = [];
const log = { warn: (message: string) => warnings.push(message) };

let dir: string;
const filePath = (): string => path.join(dir, 'hook-request-ledger.json');

function record(requestId: string, connectionId = 'conn-1'): HookTerminalRecord {
  return {
    connectionId,
    requestId,
    ack: {
      requestId,
      result: 'accepted',
      reason: null,
      sessionId: `session-${requestId}`,
      queuePosition: null,
    },
    turnEnd: {
      requestId,
      externalKey: 'slack:C1:1.1',
      sessionId: `session-${requestId}`,
      status: 'ok',
      finalText: `answer-${requestId}`,
      errorMessage: null,
      usage: { durationMs: 12 },
    },
    delivery: 'sent',
    completedAt: Date.now(),
  };
}

function companionUnavailableRecord(requestId: string): HookTerminalRecord {
  const base = record(requestId);
  return {
    ...base,
    ack: { ...base.ack, sessionId: companionUnavailableSessionId(requestId) },
    turnEnd: { ...base.turnEnd!, sessionId: null, status: 'error', finalText: '', errorMessage: 'companion model unavailable' },
  };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-request-ledger-'));
  warnings.length = 0;
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('hook request ledger', () => {
  it('stores managed video references and drops them after receipt or expiry', () => {
    const saved = record('x-video');
    saved.delivery = 'pending';
    saved.media = [{ url: `cindy-media://blobs/${'a'.repeat(64)}.mp4`, refId: 'pin',
      name: 'clip.mp4', mimeType: 'video/mp4', bytes: 6 * 1024 * 1024 }];
    const released: unknown[] = [];
    let now = saved.completedAt;
    const open = () => createHookRequestLedger({ filePath: filePath(), log, now: () => now,
      releaseMedia: async (media) => { released.push(media); } });
    const first = open();
    expect(first.set(saved)).toBe(true);
    const restored = open();
    expect(restored.listPending('conn-1')[0]?.media).toEqual(saved.media);
    expect(restored.markSent('conn-1', 'x-video')).toBe(true);
    expect(restored.get('conn-1', 'x-video')?.media).toBeUndefined();
    expect(released).toEqual([saved.media]);
    expect(restored.set(saved)).toBe(true);
    now += HOOK_TERMINAL_DELIVERY_TTL_MS + 1;
    restored.prune!();
    expect(restored.get('conn-1', 'x-video')?.media).toBeUndefined();
    expect(released).toHaveLength(2);
    expect(fs.readFileSync(filePath(), 'utf8')).not.toContain('cindy-media://');
    saved.completedAt = now;
    saved.turnEnd!.attachments = [{ name: 'clip.mp4', mimeType: 'video/mp4', dataBase64: 'AAAA' }];
    expect(restored.set(saved)).toBe(false);
  });

  it('跨实例读回完整终态, 且按 connectionId + requestId 隔离', () => {
    const first = createHookRequestLedger({ filePath: filePath(), log });
    const saved = record('req-1');
    expect(first.set(saved)).toBe(true);

    const second = createHookRequestLedger({ filePath: filePath(), log });
    expect(second.get('conn-1', 'req-1')).toEqual(saved);
    expect(second.get('conn-2', 'req-1')).toBeNull();
  });

  it('损坏文件按空账本继续, 下次写入可重建', () => {
    fs.writeFileSync(filePath(), '{not-json', 'utf8');
    const ledger = createHookRequestLedger({ filePath: filePath(), log });

    expect(ledger.get('conn-1', 'missing')).toBeNull();
    expect(warnings).toContain('read hook request ledger failed (invalid-json)');
    expect(ledger.set(record('req-2'))).toBe(true);
    expect(ledger.get('conn-1', 'req-2')?.turnEnd?.finalText).toBe('answer-req-2');
  });

  it('按 FIFO 限制账本条数', () => {
    const ledger = createHookRequestLedger({ filePath: filePath(), log, maxEntries: 2 });
    expect(ledger.set(record('req-1'))).toBe(true);
    expect(ledger.set(record('req-2'))).toBe(true);
    expect(ledger.set(record('req-3'))).toBe(true);

    expect(ledger.get('conn-1', 'req-1')).toBeNull();
    expect(ledger.get('conn-1', 'req-2')).not.toBeNull();
    expect(ledger.get('conn-1', 'req-3')).not.toBeNull();
  });

  it('按文件总大小淘汰最老终态, 避免异常 ID 撑爆 owner 状态文件', () => {
    const ledger = createHookRequestLedger({
      filePath: filePath(),
      log,
      maxEntries: 10,
      maxFileBytes: 1_024,
    });
    const first = record('req-1');
    first.turnEnd!.finalText = 'a'.repeat(400);
    const second = record('req-2');
    second.turnEnd!.finalText = 'b'.repeat(400);

    expect(ledger.set(first)).toBe(true);
    expect(ledger.set(second)).toBe(true);
    expect(ledger.get('conn-1', 'req-1')).toBeNull();
    expect(ledger.get('conn-1', 'req-2')).not.toBeNull();
  });

  it('读取超大账本按空账本降级, 避免主线程解析异常大文件', () => {
    fs.writeFileSync(filePath(), '🙂'.repeat(600), 'utf8');
    const ledger = createHookRequestLedger({ filePath: filePath(), log, maxFileBytes: 1_024 });

    expect(ledger.get('conn-1', 'missing')).toBeNull();
    expect(warnings).toContain('read hook request ledger failed (file-too-large)');
  });

  it('pending outbox 按完成时间列出, markSent 后不再补发', () => {
    const ledger = createHookRequestLedger({ filePath: filePath(), log, now: () => 100 });
    const later = record('later');
    later.delivery = 'pending';
    later.completedAt = 20;
    const earlier = record('earlier');
    earlier.delivery = 'pending';
    earlier.completedAt = 10;
    expect(ledger.set(later)).toBe(true);
    expect(ledger.set(earlier)).toBe(true);

    expect(ledger.listPending('conn-1').map((entry) => entry.requestId)).toEqual([
      'earlier',
      'later',
    ]);
    expect(ledger.markSent('conn-1', 'earlier')).toBe(true);
    expect(ledger.listPending('conn-1').map((entry) => entry.requestId)).toEqual(['later']);
  });

  it('超过投递时效的 pending 不再补发, 时效内的照常补发', () => {
    let clock = 0;
    const ttl = 1_000;
    const ledger = createHookRequestLedger({
      filePath: filePath(),
      log,
      pendingTtlMs: ttl,
      now: () => clock,
    });
    const stale = record('stale');
    stale.delivery = 'pending';
    stale.completedAt = 0;
    const fresh = record('fresh');
    fresh.delivery = 'pending';
    fresh.completedAt = 500;
    expect(ledger.set(stale)).toBe(true);
    expect(ledger.set(fresh)).toBe(true);

    clock = ttl;
    expect(ledger.listPending('conn-1').map((entry) => entry.requestId)).toEqual([
      'stale',
      'fresh',
    ]);

    clock = ttl + 1;
    expect(ledger.listPending('conn-1').map((entry) => entry.requestId)).toEqual(['fresh']);

    expect(ledger.get('conn-1', 'stale')?.turnEnd?.finalText).toBe('answer-stale');
  });

  it('时钟回拨不会误判 pending 过期', () => {
    let clock = 10_000;
    const ledger = createHookRequestLedger({
      filePath: filePath(),
      log,
      pendingTtlMs: 1_000,
      now: () => clock,
    });
    const entry = record('req-1');
    entry.delivery = 'pending';
    entry.completedAt = 10_000;
    expect(ledger.set(entry)).toBe(true);

    clock = 0;
    expect(ledger.listPending('conn-1').map((item) => item.requestId)).toEqual(['req-1']);
  });

  it('过期 pending 可被淘汰腾位, 不再让整个账本写入失败', () => {
    let clock = 0;
    const ttl = 1_000;
    const ledger = createHookRequestLedger({
      filePath: filePath(),
      log,
      maxEntries: 2,
      pendingTtlMs: ttl,
      now: () => clock,
    });
    const newer = record('zombie-newer');
    newer.delivery = 'pending';
    newer.completedAt = 500;
    const older = record('zombie-older');
    older.delivery = 'pending';
    older.completedAt = 100;
    expect(ledger.set(newer)).toBe(true);
    expect(ledger.set(older)).toBe(true);

    clock = ttl + 501;
    expect(ledger.set(record('req-new'))).toBe(true);
    expect(warnings).not.toContain('write hook request ledger skipped (pending-outbox-limit)');
    expect(ledger.get('conn-1', 'req-new')).not.toBeNull();
    expect(ledger.get('conn-1', 'zombie-older')).toBeNull();
    expect(ledger.get('conn-1', 'zombie-newer')).not.toBeNull();
  });

  it('时效内的 pending 仍受保护, 宁可写入失败也不丢未送出的答案', () => {
    const ledger = createHookRequestLedger({
      filePath: filePath(),
      log,
      maxEntries: 1,
      pendingTtlMs: 1_000,
      now: () => 0,
    });
    const live = record('live');
    live.delivery = 'pending';
    live.completedAt = 0;
    expect(ledger.set(live)).toBe(true);

    expect(ledger.set(record('req-new'))).toBe(false);
    expect(warnings).toContain('write hook request ledger skipped (pending-outbox-limit)');
    expect(ledger.get('conn-1', 'live')).not.toBeNull();
  });

  it('伙伴不能接活的终态跨实例读回: ack 带合成会话、turn.end 无会话并以说明收尾', () => {
    const saved = companionUnavailableRecord('req-companion');
    expect(createHookRequestLedger({ filePath: filePath(), log }).set(saved)).toBe(true);
    expect(createHookRequestLedger({ filePath: filePath(), log }).get('conn-1', 'req-companion')).toEqual(saved);
    expect(warnings).toEqual([]);
  });

  it.each([
    { label: 'turn.end 带了别的会话', patch: { turnEnd: { sessionId: 'session-other' } } },
    { label: '合成会话属于别的请求', patch: { ack: { sessionId: companionUnavailableSessionId('req-other') } } },
    { label: '无会话却不是失败终态', patch: { turnEnd: { status: 'ok', errorMessage: null } } },
    { label: '普通会话配无会话终态', patch: { ack: { sessionId: 'session-req-companion' } } },
  ] as const)('会话不一致的其他组合仍拒存: $label', ({ patch }) => {
    const base = companionUnavailableRecord('req-companion');
    const invalid = {
      ...base,
      ack: { ...base.ack, ...('ack' in patch ? patch.ack : {}) },
      turnEnd: { ...base.turnEnd!, ...('turnEnd' in patch ? patch.turnEnd : {}) },
    } as HookTerminalRecord;
    expect(createHookRequestLedger({ filePath: filePath(), log }).set(invalid)).toBe(false);
    expect(createHookRequestLedger({ filePath: filePath(), log }).get('conn-1', 'req-companion')).toBeNull();
  });

  it('写入失败时返回 false, 不把磁盘错误升级成任务错误', () => {
    const unwritablePath = path.join(dir, 'ledger-directory');
    fs.mkdirSync(unwritablePath);
    const ledger = createHookRequestLedger({ filePath: unwritablePath, log });

    expect(ledger.set(record('req-fail'))).toBe(false);
    expect(
      warnings.some(
        (message) =>
          message.startsWith('read hook request ledger failed') ||
          message.startsWith('write hook request ledger failed'),
      ),
    ).toBe(true);
  });
});
